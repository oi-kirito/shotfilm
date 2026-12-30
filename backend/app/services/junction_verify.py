"""衔接核验（数据库层）：把「上一镜尾帧 ↔ 本镜首帧」的比对结果写进项目配置。

存储位置：`project.config_json["clip_junctions"][clip_id]["verify"]`（和手动衔接类型 / 忽略
同一处，`GET /episodes/{id}/junctions` 原样读出，由 continuity.current_verify 判断是否还算数）。
不写进 clip.shots：那会改变机位规划指纹，多花一次模型调用。

- `verify_boundary`：代码核验（ffmpeg 抽帧 + PIL 比对，不调模型，不花钱）；
- `queue_verify` / `after_render`：出片完成后自动排队（后台任务 comic.junction_verify）；
- `review_availability` / `review_boundary`：可选的模型复核，只在用户点「让 AI 复核」时调用。
"""

from __future__ import annotations

import asyncio
import base64
import json
import logging
import os
import re
from datetime import datetime, timedelta, timezone

from starlette.concurrency import run_in_threadpool

from app.services import continuity
from app.services import junction_frames as jf

logger = logging.getLogger(__name__)

VERIFY_TASK_TYPE = "junction_verify"
AFTER_RENDER_DELAY_SEC = 4.0      # 子任务结束后等几秒再排队（让它先提交、片段先落库）
QUEUE_DELAY_SEC = 15.0            # 排进去的核验任务最早多久后跑
WAIT_ROUND_SEC = 20.0             # 片段还没落库时，每轮等多久
MAX_WAIT_ROUNDS = 45              # 最多等 15 分钟
SAME_URL_ROUNDS = 3               # 成片地址一直没变（质检没过 / 用了旧片）时，等 3 轮就按当前成片核验
_pending: set[asyncio.Task] = set()


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _abs(url) -> str:
    from app.services import storage

    text = str(url or "").strip()
    return storage.absolute_url(text) if text else ""


# ---------------------------------------------------------------- 边界输入
async def _episode_clips(session, episode_id: str) -> list:
    from sqlalchemy import select

    from app.models import ProjectClip

    return list((await session.execute(select(ProjectClip).where(
        ProjectClip.episode_id == episode_id,
    ).order_by(ProjectClip.index.asc()))).scalars().all())


async def _members(session, clip_ids: list[str]) -> dict[str, list]:
    from sqlalchemy import select

    from app.models import ProjectFragment

    if not clip_ids:
        return {}
    rows = (await session.execute(select(ProjectFragment).where(
        ProjectFragment.clip_id.in_(clip_ids),
    ).order_by(ProjectFragment.clip_index.asc(), ProjectFragment.index.asc()))).scalars().all()
    out: dict[str, list] = {}
    for row in rows:
        out.setdefault(row.clip_id, []).append(row)
    return out


def _entry(project, clip_id: str) -> dict:
    config = (getattr(project, "config_json", None) or {}).get("clip_junctions") or {}
    entry = config.get(clip_id) if isinstance(config, dict) else None
    return entry if isinstance(entry, dict) else {}


def prev_tail_of(prev, prev_members: list) -> str:
    """和 GET /junctions 同一口径的「上一镜尾帧」原始地址（片段级优先；没成片才退到末镜的）。"""
    return prev.last_frame_url or (prev_members[-1].last_frame_url if prev_members and not prev.video_url else "") or ""


async def boundary_inputs(session, project, clip) -> dict | None:
    """本片段和上一片段的边界：上一片段、衔接类型、两边的成片 / 尾帧。第一个片段返回 None。"""
    if not getattr(clip, "episode_id", None):
        return None
    clips = await _episode_clips(session, clip.episode_id)
    ids = [c.id for c in clips]
    if clip.id not in ids or ids.index(clip.id) == 0:
        return None
    prev = clips[ids.index(clip.id) - 1]
    members = await _members(session, [prev.id, clip.id])
    prev_members, cur_members = members.get(prev.id) or [], members.get(clip.id) or []
    try:
        from app.services.tasks.handlers.comic import official_auto_verdict
        auto = await official_auto_verdict(session, clip, prev)
    except Exception:  # noqa: BLE001
        auto = None
    verdict = continuity.boundary_kind(
        [s for s in (prev.shots or []) if isinstance(s, dict)],
        [s for s in (clip.shots or []) if isinstance(s, dict)],
        override=str(_entry(project, clip.id).get("override") or ""),
        prev_key=str(getattr(prev_members[-1], "continuity_key", "") or "") if prev_members else "",
        cur_key=str(getattr(cur_members[0], "continuity_key", "") or "") if cur_members else "",
        auto=auto,
        breakpoint=bool(_entry(project, clip.id).get("break")),  # p12：手动断点，和衔接标记 / 出片同一口径
    )
    tail_raw = prev_tail_of(prev, prev_members)
    return {
        "prev": prev, "clip": clip, "kind": verdict["kind"],
        "kind_label": continuity.KIND_LABELS.get(verdict["kind"], verdict["kind"]),
        "prev_tail_raw": tail_raw, "prev_tail": _abs(tail_raw),
        "prev_video": prev.video_url or "", "video": clip.video_url or "",
    }


def _same_target(verify: dict | None, base: dict) -> bool:
    return bool(isinstance(verify, dict) and all(verify.get(k) == base.get(k)
                                                 for k in ("video", "prev_video", "prev_tail", "kind")))


async def _store(session, project, clip_id: str, verify: dict) -> None:
    from sqlalchemy.orm.attributes import flag_modified

    from app.services.project_config import reload_config

    # p13：抽帧比对要几秒到几十秒，这期间用户可能刚在时间轴上设了断点 / 改了衔接类型（也存在 clip_junctions 里）。
    # 写之前从库里拿最新的一份，只改这一段的 verify，别拿旧快照把用户刚设的断点盖掉。
    # 不加行锁：整集核验一段接一段抽帧，拿着锁会把用户改设置的请求堵到整集核验完。
    config = await reload_config(session, project, lock=False)
    junctions = dict(config.get("clip_junctions") or {})
    entry = dict(junctions.get(clip_id) or {})
    entry["verify"] = verify
    junctions[clip_id] = entry
    config["clip_junctions"] = junctions
    project.config_json = config
    try:
        flag_modified(project, "config_json")
    except Exception:  # noqa: BLE001 —— 测试里的假对象没有 ORM 状态
        pass
    await session.flush()


def _grab_pair(prev_video: str, tail_raw: str, video: str) -> tuple:
    tail = jf.tail_frame(prev_video, tail_raw)
    head = jf.head_frame(video)
    return tail, head


def code_verdict(kind: str, frames: tuple | None = None, *, ffmpeg_error: str | None = None,
                 frame_error: str | None = None, comparer=None) -> dict:
    """代码核验的结论（纯函数部分，方便测试）。"""
    if kind in jf.SKIP_KINDS:
        return {**jf.judge(kind, None), "metrics": {}}
    if ffmpeg_error:
        return {"status": "unavailable", "message": ffmpeg_error, "metrics": {}}
    if frame_error:
        return {"status": "error", "message": frame_error, "metrics": {}}
    tail, head = frames
    return (comparer or jf.compare_files)(tail.path, head.path, kind)


async def verify_boundary(session, project, clip, *, force: bool = False) -> dict:
    """核验本片段和上一片段的衔接并写回项目配置。返回 verify 字典（含 status / message）。"""
    info = await boundary_inputs(session, project, clip)
    if info is None:
        return {"status": "skipped", "message": "第一个片段没有上一镜，不需要核验"}
    if not (info["prev_video"] and info["video"]):
        return {"status": "skipped", "message": "上一镜和本镜都出片后才能核验衔接"}
    base = {"video": info["video"], "prev_video": info["prev_video"], "prev_tail": info["prev_tail"],
            "kind": info["kind"]}
    existing = _entry(project, clip.id).get("verify")
    if not force and _same_target(existing, base) and existing.get("status") in ("passed", "warn", "failed"):
        return existing
    frames = None
    ffmpeg_error = frame_error = None
    if info["kind"] not in jf.SKIP_KINDS:
        ffmpeg_error = await run_in_threadpool(jf.ffmpeg_message)
        if not ffmpeg_error:
            try:
                frames = await run_in_threadpool(_grab_pair, info["prev_video"], info["prev_tail_raw"], info["video"])
            except jf.FfmpegMissing as exc:
                ffmpeg_error = str(exc)
            except jf.FrameError as exc:
                frame_error = str(exc)
    try:
        result = await run_in_threadpool(code_verdict, info["kind"], frames,
                                         ffmpeg_error=ffmpeg_error, frame_error=frame_error)
    except jf.FrameError as exc:
        result = {"status": "error", "message": str(exc), "metrics": {}}
    verify = {
        **base, **result, "method": "code", "checked_at": _now_iso(),
        "prev_frame_url": frames[0].url if frames else "", "cur_frame_url": frames[1].url if frames else "",
    }
    if _same_target(existing, base) and isinstance(existing.get("review"), dict):
        verify["review"] = existing["review"]
    await _store(session, project, clip.id, verify)
    return verify


async def verify_episode(session, project, episode_id: str, *, force: bool = False, limit: int = 40) -> dict:
    """一集里所有两边都出片的边界逐个核验（已有有效结果的跳过）。"""
    clips = await _episode_clips(session, episode_id)
    out: dict[str, dict] = {}
    for position, clip in enumerate(clips[1:limit + 1], start=1):
        if not (clip.video_url and clips[position - 1].video_url):
            continue
        out[clip.id] = await verify_boundary(session, project, clip, force=force)
    return out


def summary_stage(results: dict[str, dict]) -> str:
    counts = {"passed": 0, "warn": 0, "failed": 0}
    other = 0
    for verify in results.values():
        status = verify.get("status")
        if status in counts:
            counts[status] += 1
        elif status != "skipped":
            other += 1
    if not any(counts.values()) and not other:
        return "没有需要核验的衔接"
    parts = [f"{counts['passed']} 处通过"]
    if counts["warn"]:
        parts.append(f"{counts['warn']} 处提醒")
    if counts["failed"]:
        parts.append(f"{counts['failed']} 处没接上")
    if other:
        parts.append(f"{other} 处无法核验")
    return "衔接核验：" + "，".join(parts)


# ---------------------------------------------------------------- 后台排队
def merge_payload(payload: dict | None, *, project_id: str, clip_ids: list[str], wait: dict | None = None) -> dict:
    payload = dict(payload or {})
    ids = list(dict.fromkeys([*(payload.get("clip_ids") or []), *[c for c in clip_ids if c]]))
    merged_wait = dict(payload.get("wait") or {})
    merged_wait.update({k: v for k, v in (wait or {}).items() if k})
    return {"project_id": project_id, "clip_ids": ids[:60], "wait": merged_wait, "models": {}}


async def queue_verify(session, user, *, project_id: str, clip_ids: list[str], wait: dict | None = None,
                       delay_sec: float = QUEUE_DELAY_SEC):
    """排一条（或合并进已排队的）衔接核验任务。只抽帧 + 比对，不调模型。"""
    from sqlalchemy import select

    from app.models import TaskRun
    from app.services.tasks.service import create_task

    clip_ids = [str(c) for c in clip_ids if c]
    if not clip_ids:
        return None
    run_at = datetime.now(timezone.utc) + timedelta(seconds=max(0.0, delay_sec))
    rows = (await session.execute(select(TaskRun).where(
        TaskRun.user_id == user.id, TaskRun.domain == "comic", TaskRun.task_type == VERIFY_TASK_TYPE,
        TaskRun.status == "pending",
    ).order_by(TaskRun.created_at.desc()).limit(20))).scalars().all()
    for task in rows:
        if (task.payload or {}).get("project_id") == project_id:
            task.payload = merge_payload(task.payload, project_id=project_id, clip_ids=clip_ids, wait=wait)
            task.next_poll_at = run_at
            await session.flush()
            return task
    task = await create_task(
        session, user, domain="comic", task_type=VERIFY_TASK_TYPE,
        payload=merge_payload(None, project_id=project_id, clip_ids=clip_ids, wait=wait), max_attempts=1,
    )
    task.next_poll_at = run_at
    await session.flush()
    return task


async def _queue_after_render(user_id: str, project_id: str, clip_id: str, old_video: str) -> None:
    await asyncio.sleep(AFTER_RENDER_DELAY_SEC)
    from sqlalchemy import select

    from app.db import session_scope
    from app.models import ProjectClip, User

    try:
        async with session_scope() as session:
            user = await session.get(User, user_id)
            clip = await session.get(ProjectClip, clip_id)
            if user is None or clip is None or clip.project_id != project_id:
                return
            ids = [clip.id]
            if clip.episode_id:
                nxt = (await session.execute(select(ProjectClip.id).where(
                    ProjectClip.episode_id == clip.episode_id, ProjectClip.index > clip.index,
                ).order_by(ProjectClip.index.asc()).limit(1))).scalars().first()
                if nxt:
                    ids.append(nxt)
            await queue_verify(session, user, project_id=project_id, clip_ids=ids, wait={clip.id: old_video})
    except Exception as exc:  # noqa: BLE001 —— 核验排队失败不影响出片
        logger.warning("出片后排衔接核验失败 clip=%s：%s", clip_id, exc)


async def after_render(ctx) -> None:
    """出片子任务（comfyui / video）成片落库后调用：稍后排一次代码核验。任何异常只记日志。

    子任务结束时漫剧父任务还没把成片写进 clip，所以这里记下「旧成片地址」，
    核验任务会等到片段换上新成片（或等够几轮）再比对；本片段和下一片段的两个边界都核验。
    """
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
        logger.warning("出片后排衔接核验失败：%s", exc)
    # 12-09：人物一致性检查（只抽帧比对服装颜色）改成默认不自动跑：深色服装几乎全报「分辨不出」，
    # 交接记录「0 段一致、1 段分辨不出，没起作用」，每段出片多一条后台任务和噪音提醒。
    # 项目 config.character_check_auto=true 才自动跑；手动「整集检查」不受影响。
    try:
        from app.models import Project

        pid = str((getattr(ctx.task, "payload", None) or {}).get("project_id") or "")
        project = await ctx.session.get(Project, pid) if pid else None
        auto = ((getattr(project, "config_json", None) or {}).get("character_check_auto") is True)
    except Exception:  # noqa: BLE001
        auto = False
    if not auto:
        return
    try:  # 顺带排人物一致性检查（只抽帧比对服装颜色、不调模型）；失败不影响出片
        from app.services.character_check import after_render as character_after_render

        await character_after_render(ctx)
    except Exception as exc:  # noqa: BLE001
        logger.warning("出片后排人物一致性检查失败：%s", exc)


def landed(clip, old_video: str | None, rounds: int) -> bool:
    """片段的新成片是否已落库（核验任务等它）。"""
    if clip is None:
        return True
    status = getattr(clip, "video_status", "") or ""
    if status in ("failed", "failed_hard"):
        return True
    if status not in ("ready", "stale") or not clip.video_url:
        return False
    return clip.video_url != (old_video or "") or rounds >= SAME_URL_ROUNDS


# ---------------------------------------------------------------- 模型复核（手动触发）
NO_VISION_MESSAGE = ("没有可用的看图文本模型：在「设置 → 模型服务」里添加一个支持图片输入的文本模型"
                     "（能力里的输入格式要包含 image），再回来点「让 AI 复核」")
MOCK_MESSAGE = "当前文本模型渠道是演示模式（没接真实上游），AI 复核不可用"
NO_FFMPEG_REVIEW = "AI 复核要先抽帧，" + jf.FFMPEG_MISSING_MESSAGE


def accepts_image(entry) -> bool:
    caps = getattr(entry, "capabilities", None) or {}
    formats = caps.get("input_formats") if isinstance(caps, dict) else None
    return isinstance(formats, (list, tuple)) and "image" in formats


async def pick_review_model(session, project):
    """(模型条目, 不可用原因)。优先项目的文本模型，它不能看图就找场景里第一个能看图的。"""
    from sqlalchemy import select

    from app.models import ModelEntry
    from app.services import linked_models, model_catalog, providers

    preferred = await model_catalog.resolve(session, (project.config_json or {}).get("text_model"),
                                            scene="text_generation")
    if preferred is not None and accepts_image(preferred):
        return preferred, None
    if getattr(preferred, "provider_key", None) in linked_models.PROVIDERS:
        return None, "个人桌面模型不接收参考图，请手动选择支持看图的项目文本模型"
    usable = providers.usable_channel_keys()
    rows = (await session.execute(select(ModelEntry).where(
        ModelEntry.scene == "text_generation", ModelEntry.enabled.is_(True),
    ).order_by(ModelEntry.is_default.desc(), ModelEntry.sort_order.asc()))).scalars().all()
    for row in rows:
        if accepts_image(row) and (not usable or not row.provider_key or row.provider_key in usable):
            return row, None
    return None, NO_VISION_MESSAGE


async def review_availability(session, project) -> dict:
    entry, reason = await pick_review_model(session, project)
    if entry is None:
        return {"available": False, "reason": reason}
    from app.services.ark import get_ark_client

    if not getattr(get_ark_client(entry.provider_key), "enabled", False):
        return {"available": False, "reason": MOCK_MESSAGE}
    return {"available": True, "reason": "", "model": entry.model_str,
            "model_label": entry.display_name or entry.upstream_model}


REVIEW_FIELDS = ("服装", "持物", "左右关系", "姿态", "伤势", "道具", "其他")
_KIND_RULE = {
    "continuous": "同机位连续：本镜第一帧应当就是上一镜最后一帧的延续，人物位置、姿态、持物、服装都不该跳。",
    "cut": "同场切镜：构图、景别、机位可以变，正反打时人物在画面里的左右会按轴线规则互换；"
           "但服装、持物（左右手）、伤势、坐站姿态、人物之间的相对左右关系不能无因改变。",
    "scene_change": "换场：场景可以完全不同，只核对人物服装、伤势、道具损坏是否延续。",
    "time_jump": "时间跳跃：场景和姿态都可以变，服装和伤势只在明显矛盾时提醒（warn）。",
}


def review_prompt(kind: str, kind_label: str, brief: str) -> str:
    return (
        "你是漫剧剪辑的衔接核对员。接下来两张图依次是【上一镜最后一帧】和【本镜第一帧】。\n"
        f"本处衔接类型：{kind_label}。{_KIND_RULE.get(kind, '')}\n"
        "只核对这些会穿帮的点：人物服装 / 发型 / 妆造、手里的持物（哪只手拿着什么）、人物在画面中的左右关系与朝向、"
        "姿态（坐 / 站 / 躺 / 跪）、伤势、道具状态。光线和构图变化不算问题。\n"
        f"上一镜结束时台账（应保持的状态）：\n{(brief or '（无台账）')[:2500]}\n"
        "只输出 JSON："
        '{"ok": true或false, "summary": "一句话结论", "conflicts": [{"field": "服装|持物|左右关系|姿态|伤势|道具|其他", '
        '"subject": "哪个人物或道具", "previous": "上一镜是什么样", "current": "本镜是什么样", '
        '"severity": "error或warn", "suggestion": "怎么改"}]}\n'
        "确定穿帮才用 error；看不清、拿不准的用 warn，不要猜。没有问题时 conflicts 为空数组。全部用中文。"
    )


def parse_review(text: str) -> dict:
    """模型回复 → {status: ok|conflicts|error, summary, conflicts}（纯函数）。"""
    raw = (text or "").strip()
    match = re.search(r"\{.*\}", raw, re.S)
    try:
        data = json.loads(match.group(0) if match else raw)
    except (ValueError, TypeError):
        return {"status": "error", "summary": "AI 复核返回的不是有效结果，请稍后重试", "conflicts": []}
    if not isinstance(data, dict):
        return {"status": "error", "summary": "AI 复核返回的不是有效结果，请稍后重试", "conflicts": []}
    conflicts = []
    for item in data.get("conflicts") or []:
        if not isinstance(item, dict):
            continue
        field = str(item.get("field") or "其他").strip()
        conflicts.append({
            "field": field if field in REVIEW_FIELDS else "其他",
            "subject": str(item.get("subject") or "").strip()[:40],
            "previous": str(item.get("previous") or "").strip()[:120],
            "current": str(item.get("current") or "").strip()[:120],
            "severity": "error" if item.get("severity") == "error" else "warn",
            "suggestion": str(item.get("suggestion") or "").strip()[:160],
        })
    summary = str(data.get("summary") or "").strip()[:200]
    if conflicts:
        return {"status": "conflicts", "summary": summary or f"发现 {len(conflicts)} 处可能穿帮", "conflicts": conflicts[:12]}
    return {"status": "ok", "summary": summary or "没有发现穿帮", "conflicts": []}


def _data_url(path) -> str:
    with open(path, "rb") as fh:
        return "data:image/jpeg;base64," + base64.b64encode(fh.read()).decode("ascii")


class ReviewUnavailable(RuntimeError):
    pass


async def _ledger_brief(session, clip, kind: str) -> str:
    try:
        from app.services.tasks.handlers import comic as comic_handlers

        history = await comic_handlers._previous_clip_shots(session, clip.episode_id, int(clip.index))
        return continuity.brief(continuity.build_ledger(history), kind)
    except Exception as exc:  # noqa: BLE001
        logger.warning("AI 复核取台账失败：%s", exc)
        return ""


async def review_boundary(session, project, clip, *, client=None, entry=None, chat=None) -> dict:
    """让 AI 复核一处衔接（会产生一次多模态模型调用）。结果写进 verify.review 并返回。

    client / entry / chat 可注入（测试用假的，不打上游）。
    """
    info = await boundary_inputs(session, project, clip)
    if info is None or not (info["prev_video"] and info["video"]):
        raise ReviewUnavailable("上一镜和本镜都出片后才能复核")
    if entry is None:
        entry, reason = await pick_review_model(session, project)
        if entry is None:
            raise ReviewUnavailable(reason)
    if client is None:
        from app.services.ark import get_ark_client

        client = get_ark_client(entry.provider_key)
    if not getattr(client, "enabled", False):
        raise ReviewUnavailable(MOCK_MESSAGE)
    # 先确保有最新的代码核验（复用缓存帧）
    verify = await verify_boundary(session, project, clip)
    if verify.get("prev_frame_url") and verify.get("cur_frame_url"):
        from app.services import storage

        tail_path, head_path = storage.local_path(verify["prev_frame_url"]), storage.local_path(verify["cur_frame_url"])
    else:
        message = await run_in_threadpool(jf.ffmpeg_message)
        if message:
            raise ReviewUnavailable(NO_FFMPEG_REVIEW)
        try:
            tail, head = await run_in_threadpool(_grab_pair, info["prev_video"], info["prev_tail_raw"], info["video"])
        except jf.FrameError as exc:
            raise ReviewUnavailable(str(exc)) from exc
        tail_path, head_path = tail.path, head.path
        verify = {**verify, "prev_frame_url": tail.url, "cur_frame_url": head.url}
    brief = await _ledger_brief(session, clip, info["kind"])
    content = [
        {"type": "text", "text": review_prompt(info["kind"], info["kind_label"], brief)},
        {"type": "image_url", "image_url": {"url": _data_url(tail_path)}},
        {"type": "image_url", "image_url": {"url": _data_url(head_path)}},
    ]
    if chat is None:
        from app.services.ark import chat as chat  # noqa: PLW0127
    try:
        result = await chat(client, model=entry.upstream_model, messages=[{"role": "user", "content": content}],
                            temperature=0.1, json_mode=True, disable_thinking=True, timeout_sec=120)
        review = parse_review(getattr(result, "text", "") or "")
    except Exception as exc:  # noqa: BLE001
        review = {"status": "error", "summary": f"AI 复核调用失败：{str(exc)[:160]}", "conflicts": []}
    review.update({"model": getattr(entry, "model_str", ""), "model_label": getattr(entry, "display_name", "")
                   or getattr(entry, "upstream_model", ""), "checked_at": _now_iso()})
    verify = {**verify, "review": review}
    await _store(session, project, clip.id, verify)
    return verify
