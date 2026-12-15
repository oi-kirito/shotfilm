"""人物一致性检查（数据库层）：成片抽帧，和片段出场角色的定妆图比服装颜色，结果写进项目配置。

存储：`project.config_json["clip_char_checks"][clip_id]`（和衔接核验 clip_junctions 同一种做法；
不写进 clip.shots，免得改变机位规划指纹）。是否还算数由 `current_check` 判断：
成片地址、出场角色的定妆图、场景图、算法版本任一变了，旧结论作废为「未检查」。

- `check_clip` / `check_episode`：代码比对（ffmpeg 抽帧 + PIL，不调模型，不花钱）；
- `queue_check` / `after_render`：出片后自动排队（后台任务 comic.character_check）；
- `review_clip`：可选的 AI 复核，只在用户点「让 AI 复核」时调用一次看图模型；
- `ignore_clip`：用户确认没问题，忽略这次提醒（成片或定妆图变了会重新提醒）。
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import io
import json
import logging
import os
import re
from datetime import datetime, timedelta, timezone

from starlette.concurrency import run_in_threadpool

from app.services import character_frames as cf
from app.services import junction_frames as jf

logger = logging.getLogger(__name__)

CHECK_TASK_TYPE = "character_check"
CONFIG_KEY = "clip_char_checks"
AFTER_RENDER_DELAY_SEC = 6.0      # 比衔接核验晚两秒排队，错开 SQLite 写锁
QUEUE_DELAY_SEC = 20.0
WAIT_ROUND_SEC = 20.0
MAX_WAIT_ROUNDS = 45              # 最多等 15 分钟成片落库
SAME_URL_ROUNDS = 3
MAX_CHARACTERS = 6
STATUS_LABELS = {
    "passed": "人物一致", "warn": "人物存疑", "unknown": "无法判断", "error": "检查出错",
    "unavailable": "无法检查", "unchecked": "未检查", "skipped": "不需要检查", "ignored": "已忽略",
}
_pending: set[asyncio.Task] = set()


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


# ---------------------------------------------------------------- 输入
def _asset_ids(clip) -> list[str]:
    raw = getattr(clip, "referenced_asset_ids", None)
    if isinstance(raw, str):
        try:
            raw = json.loads(raw)
        except ValueError:
            raw = []
    return [str(x) for x in (raw or []) if x]


async def clip_inputs(session, project, clip) -> dict:
    """片段出场的角色（有定妆图的）和场景图，按片段引用顺序。"""
    from sqlalchemy import select

    from app.models import ProjectAsset

    ids = _asset_ids(clip)
    rows = []
    if ids:
        rows = list((await session.execute(select(ProjectAsset).where(
            ProjectAsset.project_id == project.id, ProjectAsset.id.in_(ids),
        ))).scalars().all())
    order = {aid: i for i, aid in enumerate(ids)}
    rows.sort(key=lambda a: order.get(a.id, 999))
    from app.services.clip_looks import apply_clip_looks

    episode_index = None
    try:
        from app.models import ProjectEpisode

        if getattr(clip, "episode_id", None):
            episode_index = (await session.execute(
                select(ProjectEpisode.index).where(ProjectEpisode.id == clip.episode_id))).scalar_one_or_none()
    except Exception:  # noqa: BLE001
        episode_index = None
    rows = apply_clip_looks(rows, clip, episode_index)  # 11-28：按片段选的形象 / 形象规划
    chars = [a for a in rows if a.kind == "character" and a.image_url][:MAX_CHARACTERS]
    scenes = [a for a in rows if a.kind == "scene" and a.image_url][:2]
    return {
        "characters": [{"asset_id": a.id, "name": a.name or "角色", "image_url": a.image_url} for a in chars],
        "scenes": [{"asset_id": a.id, "name": a.name or "场景", "image_url": a.image_url} for a in scenes],
        "video": clip.video_url or "",
        "duration": float(getattr(clip, "duration_sec", 0) or 0),
    }


def target_of(inputs: dict) -> dict:
    """决定结论是否还算数的那几样东西。"""
    return {
        "video": inputs["video"],
        "refs": {c["asset_id"]: c["image_url"] for c in inputs["characters"]},
        "scene_refs": {s["asset_id"]: s["image_url"] for s in inputs["scenes"]},
        "algo": cf.ALGO_VERSION,
    }


def signature_of(target: dict) -> str:
    raw = json.dumps(target, sort_keys=True, ensure_ascii=False)
    return hashlib.sha1(raw.encode("utf-8")).hexdigest()[:16]


def _entry(project, clip_id: str) -> dict:
    data = (getattr(project, "config_json", None) or {}).get(CONFIG_KEY) or {}
    entry = data.get(clip_id) if isinstance(data, dict) else None
    return entry if isinstance(entry, dict) else {}


def same_target(check: dict | None, target: dict) -> bool:
    return bool(isinstance(check, dict) and all(check.get(k) == target.get(k) for k in ("video", "refs", "scene_refs", "algo")))


def effective(check: dict | None, target: dict | None) -> dict:
    """存下的结论 + 当前目标 → 给界面的视图（status 已合并 AI 复核 / 忽略 / 作废）。"""
    if target is None or not target.get("video"):
        return {"status": "skipped", "status_label": STATUS_LABELS["skipped"], "message": "还没有成片", "valid": False}
    if not target.get("refs"):
        return {"status": "skipped", "status_label": STATUS_LABELS["skipped"],
                "message": "这段没有带定妆图的角色，不需要检查", "valid": False, **{k: target[k] for k in ("video",)}}
    if not same_target(check, target):
        return {"status": "unchecked", "status_label": STATUS_LABELS["unchecked"],
                "message": "成片或定妆图变了，正在自动检查（只抽帧比对，不花钱）" if check else "出片后自动检查（只抽帧比对，不花钱）",
                "valid": False, "signature": signature_of(target)}
    view = {**check, "valid": True, "signature": signature_of(target), "code_status": check.get("status")}
    review = check.get("review") if isinstance(check.get("review"), dict) else None
    status = check.get("status") or "unknown"
    if review and review.get("status") == "conflicts":
        status = "warn"
        view["message"] = f"AI 复核：{review.get('summary') or '发现人物可能不一致'}"
    elif review and review.get("status") == "ok" and status in ("warn", "unknown"):
        status = "passed"
        view["message"] = f"AI 复核：{review.get('summary') or '人物和定妆图一致'}（代码比对：{check.get('message', '')}）"
    if status in ("warn", "unknown") and check.get("ignored") == view["signature"]:
        status = "ignored"
    view["status"] = status
    view["status_label"] = STATUS_LABELS.get(status, status)
    return view


# ---------------------------------------------------------------- 存储
async def _store(session, project, clip_id: str, check: dict) -> None:
    from sqlalchemy.orm.attributes import flag_modified

    from app.services.project_config import reload_config

    # 后台任务和接口都会写 config_json：写前拿一次最新的，少吃掉别人刚写的键
    # p13：改成统一的 reload_config（测试里的假对象照旧跳过）。不加行锁：整集检查一段接一段抽帧，
    # 拿着锁会把用户改设置的请求堵到整集查完；重读到写回只隔几毫秒，已经够用。
    config = await reload_config(session, project, lock=False)
    data = dict(config.get(CONFIG_KEY) or {})
    data[clip_id] = check
    config[CONFIG_KEY] = data
    project.config_json = config
    try:
        flag_modified(project, "config_json")
    except Exception:  # noqa: BLE001
        pass
    await session.flush()


# ---------------------------------------------------------------- 代码检查
def _open(url: str):
    from PIL import Image

    from app.services import storage

    path = storage.local_path(url)
    if path is None or not path.is_file():
        raise jf.FrameError("找不到图片文件（可能被删除或移动了）")
    with Image.open(path) as im:
        im.load()
        return im.convert("RGB")


def run_code_check(inputs: dict, *, grabber=None, opener=None) -> dict:
    """抽帧 + 比对（同步，跑在线程池里）。返回 status/message/characters/frames。"""
    opener = opener or _open
    message = None if grabber else jf.ffmpeg_message()
    if message:
        return {"status": "unavailable", "message": message.replace("抽帧核验衔接", "抽帧检查人物"),
                "characters": [], "frames": []}
    try:
        grabbed = (grabber or cf.grab_frames)(inputs["video"], inputs["duration"])
    except jf.FfmpegMissing as exc:
        return {"status": "unavailable", "message": str(exc), "characters": [], "frames": []}
    except jf.FrameError as exc:
        return {"status": "error", "message": str(exc), "characters": [], "frames": []}
    frame_images = [opener(g.url) for g in grabbed]
    chars, missing = [], []
    for c in inputs["characters"]:
        try:
            chars.append({**c, "image": opener(c["image_url"])})
        except jf.FrameError:
            missing.append(c["name"])
    scenes = []
    for s in inputs["scenes"]:
        try:
            scenes.append(opener(s["image_url"]))
        except jf.FrameError:
            pass
    result = cf.check_images(chars, frame_images, scenes)
    for info, g in zip(result["frames"], grabbed):
        info.update({"url": g.url, "at": g.at, "kind": g.kind})
    for c in result["characters"]:
        c["image_url"] = next((x["image_url"] for x in inputs["characters"] if x["asset_id"] == c["asset_id"]), "")
    if missing:
        result["message"] += f"；{'、'.join(missing)} 的定妆图文件找不到，没比"
    return result


async def check_clip(session, project, clip, *, force: bool = False, grabber=None, opener=None) -> dict:
    """检查一个片段并写回项目配置。返回 effective 视图。"""
    inputs = await clip_inputs(session, project, clip)
    target = target_of(inputs)
    existing = _entry(project, clip.id)
    if not inputs["video"] or not inputs["characters"]:
        return effective(existing or None, target)
    if not force and same_target(existing, target) and existing.get("status") in ("passed", "warn", "unknown"):
        return effective(existing, target)
    try:
        result = await run_in_threadpool(run_code_check, inputs, grabber=grabber, opener=opener)
    except Exception as exc:  # noqa: BLE001 —— 检查出错不影响别的
        logger.warning("人物一致性检查失败 clip=%s：%s", clip.id, exc)
        result = {"status": "error", "message": f"检查出错：{str(exc)[:160]}", "characters": [], "frames": []}
    check = {**target, **result, "method": "code", "checked_at": _now_iso(),
             "scenes": [s["name"] for s in inputs["scenes"]]}
    if same_target(existing, target):
        for key in ("review", "ignored"):
            if existing.get(key):
                check[key] = existing[key]
    await _store(session, project, clip.id, check)
    return effective(check, target)


async def _episode_clips(session, episode_id: str) -> list:
    from sqlalchemy import select

    from app.models import ProjectClip

    return list((await session.execute(select(ProjectClip).where(
        ProjectClip.episode_id == episode_id,
    ).order_by(ProjectClip.index.asc()))).scalars().all())


async def episode_view(session, project, episode_id: str) -> dict[str, dict]:
    """一集所有片段的检查视图（不做检查，只读）。"""
    out: dict[str, dict] = {}
    for clip in await _episode_clips(session, episode_id):
        if getattr(clip, "is_current", True) is False:
            continue
        inputs = await clip_inputs(session, project, clip)
        out[clip.id] = effective(_entry(project, clip.id) or None, target_of(inputs))
    return out


async def check_episode(session, project, episode_id: str, *, force: bool = False, limit: int = 40) -> dict[str, dict]:
    """一集里有成片的片段逐个检查（已有有效结论的跳过）。"""
    out: dict[str, dict] = {}
    for clip in (await _episode_clips(session, episode_id))[:limit]:
        if getattr(clip, "is_current", True) is False or not clip.video_url:
            continue
        out[clip.id] = await check_clip(session, project, clip, force=force)
    return out


def summary_stage(results: dict[str, dict]) -> str:
    counts = {"passed": 0, "warn": 0, "unknown": 0}
    other = 0
    for view in results.values():
        status = view.get("status")
        if status in counts:
            counts[status] += 1
        elif status in ("error", "unavailable"):
            other += 1
    if not any(counts.values()) and not other:
        return "没有需要检查人物的片段"
    parts = [f"{counts['passed']} 段一致"]
    if counts["warn"]:
        parts.append(f"{counts['warn']} 段存疑")
    if counts["unknown"]:
        parts.append(f"{counts['unknown']} 段分辨不出")
    if other:
        parts.append(f"{other} 段无法检查")
    return "人物一致性：" + "，".join(parts)


async def ignore_clip(session, project, clip, signature: str) -> dict:
    inputs = await clip_inputs(session, project, clip)
    target = target_of(inputs)
    existing = _entry(project, clip.id)
    if not same_target(existing, target) or signature != signature_of(target):
        return effective(existing or None, target)
    check = {**existing, "ignored": signature}
    await _store(session, project, clip.id, check)
    return effective(check, target)


# ---------------------------------------------------------------- 后台排队
def merge_payload(payload: dict | None, *, project_id: str, clip_ids: list[str], wait: dict | None = None) -> dict:
    payload = dict(payload or {})
    ids = list(dict.fromkeys([*(payload.get("clip_ids") or []), *[c for c in clip_ids if c]]))
    merged_wait = dict(payload.get("wait") or {})
    merged_wait.update({k: v for k, v in (wait or {}).items() if k})
    return {"project_id": project_id, "clip_ids": ids[:60], "wait": merged_wait}


async def queue_check(session, user, *, project_id: str, clip_ids: list[str], wait: dict | None = None,
                      delay_sec: float = QUEUE_DELAY_SEC):
    """排一条（或合并进已排队的）人物一致性检查任务。只抽帧 + 比对，不调模型。"""
    from sqlalchemy import select

    from app.models import TaskRun
    from app.services.tasks.service import create_task

    clip_ids = [str(c) for c in clip_ids if c]
    if not clip_ids:
        return None
    run_at = datetime.now(timezone.utc) + timedelta(seconds=max(0.0, delay_sec))
    rows = (await session.execute(select(TaskRun).where(
        TaskRun.user_id == user.id, TaskRun.domain == "comic", TaskRun.task_type == CHECK_TASK_TYPE,
        TaskRun.status == "pending",
    ).order_by(TaskRun.created_at.desc()).limit(20))).scalars().all()
    for task in rows:
        if (task.payload or {}).get("project_id") == project_id:
            task.payload = merge_payload(task.payload, project_id=project_id, clip_ids=clip_ids, wait=wait)
            task.next_poll_at = run_at
            await session.flush()
            return task
    task = await create_task(
        session, user, domain="comic", task_type=CHECK_TASK_TYPE,
        payload=merge_payload(None, project_id=project_id, clip_ids=clip_ids, wait=wait), max_attempts=1,
    )
    task.next_poll_at = run_at
    await session.flush()
    return task


async def _queue_after_render(user_id: str, project_id: str, clip_id: str, old_video: str) -> None:
    await asyncio.sleep(AFTER_RENDER_DELAY_SEC)
    from app.db import session_scope
    from app.models import ProjectClip, User

    try:
        async with session_scope() as session:
            user = await session.get(User, user_id)
            clip = await session.get(ProjectClip, clip_id)
            if user is None or clip is None or clip.project_id != project_id:
                return
            await queue_check(session, user, project_id=project_id, clip_ids=[clip.id], wait={clip.id: old_video})
    except Exception as exc:  # noqa: BLE001 —— 排队失败不影响出片
        logger.warning("出片后排人物一致性检查失败 clip=%s：%s", clip_id, exc)


async def after_render(ctx) -> None:
    """出片子任务成片落库后调用（由 junction_verify.after_render 顺带调用）：稍后排一次代码检查。"""
    try:
        payload = getattr(ctx.task, "payload", None) or {}
        clip_id = str(payload.get("clip_id") or "")
        project_id = str(payload.get("project_id") or "")
        if not clip_id or not project_id or os.environ.get("PYTEST_CURRENT_TEST"):
            return
        from app.models import ProjectClip

        clip = await ctx.session.get(ProjectClip, clip_id)
        old_video = (clip.video_url or "") if clip is not None else ""
        job = asyncio.get_running_loop().create_task(
            _queue_after_render(ctx.task.user_id, project_id, clip_id, old_video))
        _pending.add(job)
        job.add_done_callback(_pending.discard)
    except Exception as exc:  # noqa: BLE001
        logger.warning("出片后排人物一致性检查失败：%s", exc)


def landed(clip, old_video: str | None, rounds: int) -> bool:
    """片段的新成片是否已落库（检查任务等它）。和衔接核验同一口径。"""
    if clip is None:
        return True
    status = getattr(clip, "video_status", "") or ""
    if status in ("failed", "failed_hard"):
        return True
    if status not in ("ready", "stale") or not clip.video_url:
        return False
    return clip.video_url != (old_video or "") or rounds >= SAME_URL_ROUNDS


# ---------------------------------------------------------------- AI 复核（手动）
REVIEW_FIELDS = ("服装", "发型", "脸", "体型", "配饰", "其他")


def review_prompt(names: list[str], frame_count: int) -> str:
    return (
        "你是漫剧的人物一致性核对员。先给出每个角色的定妆图（白底设定图），依次是："
        + "、".join(f"【{n} 定妆图】" for n in names)
        + f"；之后是同一段成片里抽出的 {frame_count} 帧画面。\n"
        "逐个角色核对：画面里这个人的服装款式（上衣长短、是长袍还是短上衣、裤 / 裙）、服装颜色、发型、脸型、体型、"
        "明显的配饰是否和定妆图一致。光线、角度、景别、表情不同不算问题；画面里没出现这个角色就写 absent。\n"
        "只输出 JSON："
        '{"ok": true或false, "summary": "一句话结论", "characters": [{"name": "角色名", "present": true或false, '
        '"issues": [{"field": "服装|发型|脸|体型|配饰|其他", "expected": "定妆图是什么样", "actual": "画面里是什么样", '
        '"severity": "error或warn"}]}]}\n'
        "确定不一致才用 error；看不清、拿不准的用 warn，不要猜。全部用中文。"
    )


def parse_review(text: str) -> dict:
    """模型回复 → {status: ok|conflicts|error, summary, conflicts}（纯函数）。"""
    raw = (text or "").strip()
    match = re.search(r"\{.*\}", raw, re.S)
    try:
        data = json.loads(match.group(0) if match else raw)
    except (ValueError, TypeError):
        data = None
    if not isinstance(data, dict):
        return {"status": "error", "summary": "AI 复核返回的不是有效结果，请稍后重试", "conflicts": [], "absent": []}
    conflicts, absent = [], []
    for ch in data.get("characters") or []:
        if not isinstance(ch, dict):
            continue
        name = str(ch.get("name") or "").strip()[:20]
        if ch.get("present") is False:
            absent.append(name)
        for item in ch.get("issues") or []:
            if not isinstance(item, dict):
                continue
            field = str(item.get("field") or "其他").strip()
            conflicts.append({
                "subject": name, "field": field if field in REVIEW_FIELDS else "其他",
                "expected": str(item.get("expected") or "").strip()[:120],
                "actual": str(item.get("actual") or "").strip()[:120],
                "severity": "error" if item.get("severity") == "error" else "warn",
            })
    summary = str(data.get("summary") or "").strip()[:200]
    if conflicts:
        return {"status": "conflicts", "summary": summary or f"发现 {len(conflicts)} 处可能不一致",
                "conflicts": conflicts[:12], "absent": absent}
    return {"status": "ok", "summary": summary or "人物和定妆图一致", "conflicts": [], "absent": absent}


def _jpeg_data_url(url: str, max_side: int = 768, opener=None) -> str:
    im = (opener or _open)(url)
    im.thumbnail((max_side, max_side))
    buf = io.BytesIO()
    im.save(buf, "JPEG", quality=85)
    return "data:image/jpeg;base64," + base64.b64encode(buf.getvalue()).decode("ascii")


class ReviewUnavailable(RuntimeError):
    pass


async def review_clip(session, project, clip, *, client=None, entry=None, chat=None, opener=None) -> dict:
    """让 AI 复核（会产生一次多模态模型调用）。结果写进 check.review 并返回 effective 视图。"""
    from app.services import junction_verify as jv

    inputs = await clip_inputs(session, project, clip)
    if not inputs["video"]:
        raise ReviewUnavailable("出片后才能复核")
    if not inputs["characters"]:
        raise ReviewUnavailable("这段没有带定妆图的角色")
    if entry is None:
        entry, reason = await jv.pick_review_model(session, project)
        if entry is None:
            raise ReviewUnavailable(reason)
    if client is None:
        from app.services.ark import get_ark_client

        client = get_ark_client(entry.provider_key)
    if not getattr(client, "enabled", False):
        raise ReviewUnavailable(jv.MOCK_MESSAGE)
    view = await check_clip(session, project, clip, opener=opener)  # 先确保有最新的抽帧（复用缓存）
    frames = [f for f in (view.get("frames") or []) if f.get("usable") and f.get("url")][:4]
    if not frames:
        raise ReviewUnavailable("没有可用的抽帧画面（" + (view.get("message") or "抽帧失败") + "）")
    target = target_of(inputs)
    names = [c["name"] for c in inputs["characters"]]
    content = [{"type": "text", "text": review_prompt(names, len(frames))}]
    for c in inputs["characters"]:
        content.append({"type": "image_url", "image_url": {"url": await run_in_threadpool(_jpeg_data_url, c["image_url"], 768, opener)}})
    for f in frames:
        content.append({"type": "image_url", "image_url": {"url": await run_in_threadpool(_jpeg_data_url, f["url"], 640, opener)}})
    if chat is None:
        from app.services.ark import chat as chat  # noqa: PLW0127
    try:
        result = await chat(client, model=entry.upstream_model, messages=[{"role": "user", "content": content}],
                            temperature=0.1, json_mode=True, disable_thinking=True, timeout_sec=150)
        review = parse_review(getattr(result, "text", "") or "")
    except Exception as exc:  # noqa: BLE001
        review = {"status": "error", "summary": f"AI 复核调用失败：{str(exc)[:160]}", "conflicts": [], "absent": []}
    review.update({"model": getattr(entry, "model_str", ""), "model_label": getattr(entry, "display_name", "")
                   or getattr(entry, "upstream_model", ""), "checked_at": _now_iso()})
    stored = {**_entry(project, clip.id), "review": review}
    await _store(session, project, clip.id, stored)
    return effective(stored, target)
