"""剧本工作台右侧的「AI创作助手」。

- 对话历史复用 conversations / messages 两张表（scene = "ws_assist"，params 里记 project_id），
  不新增表、不改表结构。
- 回复用 SSE 流式返回（GZip 中间件默认不压缩 text/event-stream，不会被缓冲）。
- 助手只「提建议」：回复里的 :::change 块解析成结构化的修改建议，前端预览、用户确认后
  再调用现有保存接口（分集 / 人物小传）或这里的 /assistant/story 写回。助手本身不改剧本数据。
- 11-25 晚（打磨 12）：回复里还可以带 :::action 块 = 「动作建议」（去某一步、剧本分析、拆分镜、写英文稿、
  出素材图、出片、定位）。这里只解析 + 校验（集数 / 片段 / 素材真实存在、动作名合法），非法的丢掉并记一句日志；
  前端渲染成按钮，用户点了才由工作台用它现有的处理函数执行（花钱的照样先弹确认框）。助手自己不触发任何流程。
- 发给模型的上下文里带一段「项目进度」摘要（每集剧本 / 分镜 / 英文稿 / 成片、缺图素材、在跑的任务、云机），
  控制在 STATUS_LIMIT 字以内。
"""

from __future__ import annotations

import json
import logging
import re
import uuid
from collections.abc import AsyncGenerator
from typing import Any, Literal

import anyio
import httpx
from fastapi import APIRouter, HTTPException, status
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field
from sqlalchemy import select

from app.db import session_scope
from app.deps import CurrentUser, SessionDep
from app.models import (
    ComfyInstance,
    Conversation,
    Message,
    Project,
    ProjectAsset,
    ProjectClip,
    ProjectEpisode,
    ProjectFragment,
    ProjectScript,
    TaskRun,
)
from app.services import model_catalog
from app.services.ark import ArkError, get_ark_client
from app.services.ark.text import chat as ark_chat

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/projects", tags=["AI创作助手"])

SCENE = "ws_assist"
_HISTORY_TURNS = 10
# 正在生成的对话（进程内）：同一对话 / 同一项目同一句话不允许并发生成，避免重复提交、重复花钱
_ACTIVE: set[str] = set()


def _has_cjk(text: str) -> bool:
    return bool(re.search(r"[\u4e00-\u9fff]", text or ""))

_TAB_LABELS = {
    "story": "故事设定",
    "outline": "分集大纲",
    "body": "剧本正文",
    "assets": "素材设定",
    "video": "分镜脚本",
}


# ---------------------------------------------------------------- schemas


class AssistantIn(BaseModel):
    message: str = Field(min_length=1, max_length=8000)
    session_id: str | None = Field(default=None, max_length=36)
    tab: str | None = Field(default=None, max_length=16)
    episode_id: str | None = Field(default=None, max_length=36)
    selection: str | None = Field(default=None, max_length=6000)
    model_str: str | None = Field(default=None, max_length=128)
    # 「重试」：复用上一条同样内容的用户消息，不再重复写一条
    retry: bool = False


class StoryApplyIn(BaseModel):
    """故事设定原文 / 一句话故事的写回（其余目标走现有的分集、人物接口）。"""

    field: Literal["story", "logline"] = "story"
    text: str = Field(max_length=200_000)


class ProposalStateIn(BaseModel):
    proposal_id: str = Field(min_length=1, max_length=40)
    status: Literal["applied", "undone", "dismissed"]
    previous: str | None = Field(default=None, max_length=200_000)


class ActionStateIn(BaseModel):
    """动作按钮执行后的结果（只做记录：刷新后按钮显示「已执行」，不会被当成没点过再点一次）。"""

    action_id: str = Field(min_length=1, max_length=40)
    status: Literal["done", "failed"]
    note: str | None = Field(default=None, max_length=300)


# ---------------------------------------------------------------- helpers


async def _own_project(session, user, project_id: str, *, lock: bool = False) -> Project:
    project = await session.get(Project, project_id, with_for_update=lock)
    if project is None or project.user_id != user.id or project.status == "deleted":
        raise HTTPException(status.HTTP_404_NOT_FOUND, "项目不存在")
    return project


async def _own_session(session, user, project_id: str, session_id: str) -> Conversation:
    conv = await session.get(Conversation, session_id)
    if (
        conv is None
        or conv.user_id != user.id
        or conv.scene != SCENE
        or (conv.params or {}).get("project_id") != project_id
    ):
        raise HTTPException(status.HTTP_404_NOT_FOUND, "对话不存在")
    return conv


def _iso(value) -> str | None:
    return value.isoformat() if value else None


def _session_out(conv: Conversation) -> dict:
    return {
        "id": conv.id,
        "title": conv.title,
        "message_count": conv.message_count,
        "model_str": conv.model_str,
        "updated_at": _iso(conv.updated_at),
        "created_at": _iso(conv.created_at),
    }


def _message_out(msg: Message) -> dict:
    extra = msg.content_json if isinstance(msg.content_json, dict) else {}
    return {
        "id": msg.id,
        "role": msg.role,
        "content": msg.content,
        "proposals": extra.get("proposals") or [],
        "actions": extra.get("actions") or [],
        "error": extra.get("error"),
        "stopped": bool(extra.get("stopped")),
        "created_at": _iso(msg.created_at),
    }


def _clip(text: Any, limit: int) -> str:
    value = str(text or "").strip()
    if len(value) <= limit:
        return value
    return value[:limit] + f"……（后略，共 {len(value)} 字）"


async def _script_state(session, project: Project) -> dict:
    rows = (
        await session.execute(
            select(ProjectScript)
            .where(ProjectScript.project_id == project.id)
            .order_by(ProjectScript.created_at.desc())
        )
    ).scalars().all()
    summary = next((r for r in rows if r.kind == "summary"), None)
    characters_row = next((r for r in rows if r.kind == "characters"), None)
    episodes = (
        await session.execute(
            select(ProjectEpisode)
            .where(ProjectEpisode.project_id == project.id)
            .order_by(ProjectEpisode.index.asc())
        )
    ).scalars().all()
    cfg = project.config_json or {}
    draft = cfg.get("story_draft") or cfg.get("seed_text") or ""
    return {
        "summary_row": summary,
        "summary": (summary.content_json or {}) if summary else {},
        "raw_text": (summary.raw_text if summary and summary.raw_text else draft) or "",
        "characters": list(((characters_row.content_json or {}).get("characters") or []) if characters_row else []),
        "episodes": list(episodes),
        "analyzed": summary is not None,
    }


def _logline(summary: dict) -> str:
    return str(summary.get("one_sentence_story") or summary.get("logline") or "").strip()


def _character_text(char: dict) -> str:
    return str(char.get("appearance") or char.get("bio") or char.get("description") or "").strip()


def _build_context(project: Project, state: dict, body: AssistantIn, progress: str = "") -> str:
    cfg = project.config_json or {}
    episodes: list[ProjectEpisode] = state["episodes"]
    current = next((e for e in episodes if e.id == body.episode_id), None)
    parts: list[str] = [
        f"# 项目：{project.title}",
        f"- 剧本形式：{'旁白剧本（第三人称旁白为主线）' if cfg.get('script_mode') == 'narration' else '对白剧本'}",
        f"- 制作形态：{project.prod_style}；画幅：{cfg.get('aspect_ratio') or '16:9'}",
    ]
    if cfg.get("style_prompt"):
        parts.append(f"- 视觉风格：{_clip(cfg.get('style_prompt'), 200)}")
    parts.append(f"- 剧本分析状态：{'已分析，已有分集和人物' if state['analyzed'] else '还没分析，只有故事原文'}")
    parts.append(f"- 用户当前所在页：{_TAB_LABELS.get(body.tab or '', body.tab or '故事设定')}")
    if current:
        parts.append(f"- 用户当前选中的集：第{current.index}集「{current.title}」")
    if progress:
        parts.append("\n" + progress)

    summary = state["summary"]
    if summary:
        lines = [f"- 一句话故事：{_logline(summary) or '（暂无）'}"]
        for key, label in (("genre", "题材"), ("target_audience", "受众"), ("core_hooks", "核心梗")):
            if summary.get(key):
                lines.append(f"- {label}：{_clip(summary.get(key), 300)}")
        parts.append("\n## 剧本摘要\n" + "\n".join(lines))

    raw_budget = 3500 if episodes else 9000
    parts.append("\n## 故事设定原文\n" + (_clip(state["raw_text"], raw_budget) or "（空，还没写）"))

    chars = state["characters"]
    if chars:
        lines = []
        for i, c in enumerate(chars[:30]):
            lines.append(f"{i + 1}. {c.get('name') or '未命名'}（{c.get('role') or '角色'}）：{_clip(_character_text(c), 160)}")
        parts.append("\n## 人物小传\n" + "\n".join(lines))

    if episodes:
        lines = []
        for e in episodes[:80]:
            lines.append(f"- 第{e.index}集「{e.title}」：{_clip(e.synopsis, 180) or '（无梗概）'}")
        parts.append("\n## 分集大纲\n" + "\n".join(lines))
        # 正文：当前集给全文，相邻两集给片段，帮助续写和保持连贯
        focus = current or (episodes[-1] if body.tab == "body" else None)
        if focus:
            parts.append(f"\n## 第{focus.index}集正文（当前集）\n" + (_clip(focus.script_text, 6000) or "（这一集还没有正文）"))
            for e in episodes:
                if e.index in (focus.index - 1, focus.index + 1) and e.script_text:
                    parts.append(f"\n## 第{e.index}集正文（相邻集，节选）\n" + _clip(e.script_text, 1200))
    if body.selection and body.selection.strip():
        parts.append("\n## 用户在页面上选中的文字（用户说「这段」「这里」时指的就是它）\n" + _clip(body.selection, 3000))
    return "\n".join(parts)


# ---------------------------------------------------------------- 项目进度摘要（打磨 12）

# 摘要总长上限（字）：项目大了也不挤占剧本正文的预算
STATUS_LIMIT = 1800
_LIVE_TASK_STATUSES = ("pending", "leased", "running", "awaiting_poll", "requeued")
_COMFY_PREFIX = "__comfy_workflow__:"
_KIND_LABELS = {"character": "角色", "scene": "场景", "prop": "道具"}
_TASK_LABELS = {
    "analyze_script": "剧本分析",
    "generate_storyboard": "拆分镜",
    "generate_clip_prompt": "写英文稿",
    "precompile_h3": "编译英文稿",
    "extract_assets": "出素材图",
    "render_episode": "出片",
    "render_fragment": "出片",
    "auto_episode": "一键成片",
    "synthesize_voice": "配音",
    "episode_export": "导出",
    "export_episode": "导出",
}


def _short(text: Any, limit: int) -> str:
    value = str(text or "").strip()
    return value if len(value) <= limit else value[: max(1, limit - 1)] + "…"


def _nos(numbers: list[int]) -> str:
    """[1,2,3,5] → 「01–03、05」：片段号和工作台时间轴上的写法一致。"""
    out: list[str] = []
    nums = sorted(set(int(n) for n in numbers))
    i = 0
    while i < len(nums):
        j = i
        while j + 1 < len(nums) and nums[j + 1] == nums[j] + 1:
            j += 1
        a, b = f"{nums[i]:02d}", f"{nums[j]:02d}"
        out.append(a if i == j else (f"{a}、{b}" if j == i + 1 else f"{a}–{b}"))
        i = j + 1
    return "、".join(out)


def _episode_clips(frags: list, clips: list) -> list[dict]:
    """一集的片段，和工作台时间轴同一口径：分镜按 index 排好，按 clip_index 分组，片段号 = 出现顺序。"""
    clip_by_index: dict[int, Any] = {}
    for c in clips:
        clip_by_index.setdefault(int(c.index or 0), c)
    order: list[int] = []
    members: dict[int, list] = {}
    for f in sorted(frags, key=lambda x: int(x.index or 0)):
        key = f.clip_index if f.clip_index is not None else f.index
        if not key:
            continue
        key = int(key)
        if key not in members:
            members[key] = []
            order.append(key)
        members[key].append(f)
    out: list[dict] = []
    for no, key in enumerate(order, 1):
        clip = clip_by_index.get(key)
        group = members[key]
        status_value = str(getattr(clip, "video_status", "") or "") if clip is not None else ""
        # 和前端 clipOutputReady 一致：片段行不是 ready 就不算；单镜片段的成片挂在分镜上
        if clip is not None and status_value != "ready":
            ready = False
        else:
            ready = bool(getattr(clip, "video_url", None)) or (
                bool(group) and all(bool(f.video_url) and f.status == "ready" for f in group)
            )
        out.append({
            "no": no,
            "index": key,
            "id": getattr(clip, "id", None),
            "shots": len(group),
            "has_prompt": bool(clip is not None and str(getattr(clip, "prompt", "") or "").strip()),
            "ready": ready,
            "rendering": status_value == "rendering",
            "failed": status_value in ("failed", "failed_hard"),
        })
    return out


def build_status(
    *,
    analyzed: bool,
    has_raw_text: bool,
    episodes: list,
    fragments: list,
    clips: list,
    assets: list,
    tasks: list,
    cloud_total: int = 0,
    cloud_online: int = 0,
    video_model: str = "",
) -> dict:
    """项目进度（纯函数，好测）：上下文摘要和动作校验都用它。"""
    frags_by_ep: dict[str, list] = {}
    for f in fragments:
        frags_by_ep.setdefault(f.episode_id, []).append(f)
    clips_by_ep: dict[str, list] = {}
    for c in clips:
        clips_by_ep.setdefault(c.episode_id, []).append(c)
    ep_items = []
    index_of = {}
    for e in sorted(episodes, key=lambda x: int(x.index or 0)):
        index_of[e.id] = int(e.index or 0)
        ep_items.append({
            "id": e.id,
            "index": int(e.index or 0),
            "title": str(e.title or ""),
            "has_script": bool(str(e.script_text or "").strip()),
            "clips": _episode_clips(frags_by_ep.get(e.id, []), clips_by_ep.get(e.id, [])),
        })
    missing = [
        {"id": a.id, "name": str(a.name or ""), "kind": str(a.kind or ""), "failed": a.status == "failed"}
        for a in sorted(assets, key=lambda x: int(getattr(x, "sort_order", 0) or 0))
        if not a.image_url
    ]
    running: dict[tuple[str, int | None], int] = {}
    # 出片是父任务 + 每段子任务 + ComfyUI 任务，和前端 foldChildTasks 同一口径只数最上层
    child_ids: set[str] = set()
    for t in tasks:
        result = t.result if isinstance(getattr(t, "result", None), dict) else {}
        if isinstance(result.get("comfy_child_task_id"), str):
            child_ids.add(result["comfy_child_task_id"])
        children = result.get("render_children")
        if isinstance(children, dict):
            child_ids.update(v for v in children.values() if isinstance(v, str))
    for t in tasks:
        if t.status not in _LIVE_TASK_STATUSES:
            continue
        payload = t.payload if isinstance(t.payload, dict) else {}
        if (
            payload.get("render_parent_id")
            or getattr(t, "id", None) in child_ids
            or str(getattr(t, "domain", "") or "") == "comfyui"
        ):
            continue
        label = _TASK_LABELS.get(str(t.task_type or ""), str(t.task_type or "任务"))
        key = (label, index_of.get(str(payload.get("episode_id") or "")))
        running[key] = running.get(key, 0) + 1
    return {
        "analyzed": bool(analyzed),
        "has_raw_text": bool(has_raw_text),
        "episodes": ep_items,
        "assets_total": len(assets),
        "assets_missing": missing,
        "assets_all": [{"id": a.id, "name": str(a.name or ""), "kind": str(a.kind or "")} for a in assets],
        "tasks": [{"label": k[0], "episode_index": k[1], "count": n} for k, n in running.items()],
        "cloud_total": int(cloud_total or 0),
        "cloud_online": int(cloud_online or 0),
        "comfy_video": str(video_model or "").startswith(_COMFY_PREFIX),
    }


def _episode_line(ep: dict) -> str:
    head = f"- 第{ep['index']}集「{_short(ep['title'], 16)}」：正文{'✓' if ep['has_script'] else '✗（还没有正文）'}"
    clips = ep["clips"]
    if not clips:
        return head + "｜还没拆分镜"
    total = len(clips)
    shots = sum(c["shots"] for c in clips)
    no_prompt = [c["no"] for c in clips if not c["has_prompt"]]
    ready = [c["no"] for c in clips if c["ready"]]
    not_ready = [c["no"] for c in clips if not c["ready"]]
    rendering = [c["no"] for c in clips if c["rendering"]]
    failed = [c["no"] for c in clips if c["failed"]]
    parts = [head, f"分镜 {shots} 镜 / {total} 段（片段 01–{total:02d}）"]
    parts.append(f"英文稿 {total - len(no_prompt)}/{total}" + (f"（缺 {_short(_nos(no_prompt), 40)}）" if no_prompt and len(no_prompt) < total else ""))
    tail = f"成片 {len(ready)}/{total}"
    if not_ready and ready:
        tail += f"（没出：{_short(_nos(not_ready), 40)}）"
    if rendering:
        tail += f"，出片中 {_short(_nos(rendering), 30)}"
    if failed:
        tail += f"，失败 {_short(_nos(failed), 30)}"
    parts.append(tail)
    return "｜".join(parts)


def status_text(status: dict, limit: int = STATUS_LIMIT) -> str:
    """把项目进度压成给模型看的一小段（不超过 limit 字）。"""
    lines = ["## 项目进度（判断下一步以这里为准；集号、片段号、素材名只能用这里出现过的）"]
    eps = status["episodes"]
    lines.append(f"- 剧本：{'已分析，共 ' + str(len(eps)) + ' 集' if status['analyzed'] else ('还没分析（有故事原文）' if status['has_raw_text'] else '还没分析，故事原文也是空的')}")
    missing = status["assets_missing"]
    if status["assets_total"]:
        if missing:
            names = "、".join(f"{m['name']}（{_KIND_LABELS.get(m['kind'], '素材')}{'·出图失败' if m['failed'] else ''}）" for m in missing[:10])
            more = f" 等 {len(missing)} 个" if len(missing) > 10 else ""
            lines.append(f"- 素材：共 {status['assets_total']} 个，缺图 {len(missing)} 个：{names}{more}")
        else:
            lines.append(f"- 素材：共 {status['assets_total']} 个，都有图了")
    elif status["analyzed"]:
        lines.append("- 素材：还没有")
    if status["tasks"]:
        items = []
        for t in status["tasks"][:8]:
            where = f"（第{t['episode_index']}集）" if t["episode_index"] else ""
            items.append(f"{t['label']}{where}" + (f"×{t['count']}" if t["count"] > 1 else ""))
        lines.append("- 正在跑的任务：" + "、".join(items))
    else:
        lines.append("- 正在跑的任务：无")
    if status["cloud_total"]:
        lines.append(f"- 云机：{status['cloud_total']} 台，在线 {status['cloud_online']} 台" + ("（这个项目用 ComfyUI 工作流出片，云机不在线就出不了片）" if status["comfy_video"] and not status["cloud_online"] else ""))
    elif status["comfy_video"]:
        lines.append("- 云机：还没添加（这个项目用 ComfyUI 工作流出片）")
    fixed = "\n".join(lines)
    budget = max(200, limit - len(fixed) - 40)
    ep_lines: list[str] = []
    used = 0
    for i, ep in enumerate(eps):
        line = _short(_episode_line(ep), 240)
        if used + len(line) + 1 > budget:
            rest = eps[i:]
            split = sum(1 for e in rest if e["clips"])
            ep_lines.append(f"- 其余第{rest[0]['index']}–{rest[-1]['index']}集共 {len(rest)} 集：{split} 集已拆分镜（细节略）")
            break
        ep_lines.append(line)
        used += len(line) + 1
    text = fixed.replace(lines[1], lines[1] + ("\n" + "\n".join(ep_lines) if ep_lines else ""), 1)
    return text[:limit]


async def _project_status(session, project: Project, state: dict, user_id: str) -> dict:
    """查库拼项目进度；只读、不对账（不能调 _episode_fragments，那个会写库）。"""
    episodes: list[ProjectEpisode] = state["episodes"]
    fragments = (
        await session.execute(select(ProjectFragment).where(ProjectFragment.project_id == project.id))
    ).scalars().all()
    clips = (await session.execute(select(ProjectClip).where(ProjectClip.project_id == project.id))).scalars().all()
    assets = (await session.execute(select(ProjectAsset).where(ProjectAsset.project_id == project.id))).scalars().all()
    tasks: list = []
    try:
        from app.api.tasks import project_task_filter  # 和任务中心同一口径（payload / result 里的 project_id）

        tasks = (
            await session.execute(
                select(TaskRun)
                .where(
                    TaskRun.user_id == user_id,
                    TaskRun.status.in_(_LIVE_TASK_STATUSES),
                    project_task_filter(project.id),
                )
                .limit(200)
            )
        ).scalars().all()
    except Exception:  # noqa: BLE001 —— 查不到任务不影响聊天
        logger.warning("AI创作助手：读取项目任务失败", exc_info=True)
    cloud_total = cloud_online = 0
    try:
        from app.services.comfyui import instance_is_stale

        rows = (
            await session.execute(
                select(ComfyInstance).where(ComfyInstance.user_id == user_id, ComfyInstance.enabled.is_(True))
            )
        ).scalars().all()
        cloud_total = len(rows)
        cloud_online = sum(1 for r in rows if r.status == "online" and not instance_is_stale(r))
    except Exception:  # noqa: BLE001
        logger.warning("AI创作助手：读取云机状态失败", exc_info=True)
    cfg = project.config_json or {}
    return build_status(
        analyzed=state["analyzed"],
        has_raw_text=bool(str(state["raw_text"] or "").strip()),
        episodes=episodes,
        fragments=list(fragments),
        clips=list(clips),
        assets=list(assets),
        tasks=list(tasks),
        cloud_total=cloud_total,
        cloud_online=cloud_online,
        video_model=str(cfg.get("video_model") or ""),
    )


_SYSTEM = """你是「剧本工作台」里的 AI 创作助手，和编剧一起把想法做成能直接拆分镜、能交给视频模型拍出来的短剧剧本。你说话简洁、具体、像一个靠谱的编剧搭档。

# 你能做的事
1. 聊想法：帮用户理清题材、人物、冲突和看点，给 2–3 个可选方向，并说清各自的取舍。
2. 生成「创作方案」：题材定位、一句话故事、主要人物（姓名 / 身份 / 外貌要点 / 欲望与阻碍）、分集规划（每集一句话：谁、在哪、发生什么、结果）、关键看点。
3. 改写：按用户要求改某一段（用户选中的文字、某一集梗概、某一集正文、某个人物），只改被要求的部分，其余原文一字不动。
4. 续写：接着某一集正文往下写，或者新增下一集。

# 写剧本的硬规则
- 每场先写一行 `【场景：地点 / 时间 / 氛围】`。
- 画面行写成 `△ 谁做了什么、看得见的表情和变化`；台词写成 `角色名：台词` 或 `角色名（情绪）：台词`。
- 一切都要「看得见、拍得出」：用动作、视线、停顿、道具变化表现情绪，不写纯心理活动，不写「镜头1」「推拉摇移」这类分镜术语。
- 人物名字、外貌、服装、关键道具的样子前后一致；持物要交代在哪只手、何时放下，不能凭空出现或消失。
- 反转必须由前面出现过的事实支撑；每集结尾兑现这一集的主要冲突。
- 短剧节奏：每集开头几秒就进冲突，结尾留一个让人想看下一集的钩子；一集 1–3 场为宜，别把一集写成流水账。
- 台词不靠字幕和画外解释来交代信息：能用动作和道具交代的，就不用嘴说。
- 不能靠屏幕或纸上的大段文字推进剧情；台词口语化，一句话一口气能说完。
- 改写和续写时，保留原有的对白、人物关系和因果，不擅自删改；发现原文矛盾就指出来，由用户决定改不改。
- 旁白剧本时，旁白写成 `旁白（VO）：…`，每条一到两句，旁白前后要有 `△` 画面行。

# 怎么交付修改
当你要给出可以直接写回工作台的内容时，用下面的块包起来（块外是你对用户说的话，块内只放要写进去的正文，不要加解释）：

:::change target=story
（故事设定原文：完整的故事稿或创作方案正文）
:::

可用的 target：
- `story`：故事设定原文（分析剧本之前的故事稿，或者分析之后的剧本大纲原文）。生成创作方案时，把整份方案写成一个 story 块。
- `logline`：一句话故事（剧本已分析后才可用）。
- `outline episode=N`：第 N 集的梗概；可以加 `title="新标题"` 一起改标题。
- `episode episode=N`：第 N 集的剧本正文，整集替换；续写时加 `mode=append`，块内只写续写的新内容。
- `character name=角色名`：这个人物的外貌与小传描述。
- `new_episode title="标题"`：新增一集，块内写这一集完整正文。

规则：
- 只针对上面上下文里真实存在的集数和人物；剧本还没分析时，只能用 story。
- 一次回复可以有多个块，但每个块只改一个地方；用户只是聊天、没要你动手时不要输出块。
- 块的第一行就是 `:::change ...`，最后一行单独写 `:::`。
- 块外的说明控制在几句话内：说清你改了什么、为什么，以及下一步可以做什么。

# 怎么推进创作流程（动作按钮）
除了改文字，你还可以在回复末尾给出「动作按钮」。按钮只是建议：用户点了，工作台才会去做（花钱的还会再弹确认框）。格式：

:::action do=render episode=2 clips=1,3
（可选）一句话说明为什么建议做这一步
:::

可用的 do：
- `goto step=story|outline|body|assets|video`：去某一步（故事设定 / 分集大纲 / 剧本正文 / 素材设定 / 分镜脚本）；去分镜脚本时可以加 `episode=N` 直接进第 N 集。不花钱。
- `analyze`：剧本分析（把故事原文拆成分集和人物），会调用 1 次文本模型。已经分析过再分析会覆盖现有分集和分镜，只在用户明确要重新分析时给。
- `storyboard episode=N`：给第 N 集拆分镜，会调用 1 次文本模型。
- `prompts episode=N [clips=1,3]`：给第 N 集（或其中几个片段）写英文稿（发给视频模型的提示词）；不写 clips 就是给这一集还没有英文稿的片段写。会调用文本模型。
- `assets [kind=character|scene|prop]`：给还没有图的素材出图，会花出图额度。
- `render episode=N [clips=1,3]`：出第 N 集的片。不写 clips = 打开「一键成片」补齐这一集没出片的片段；写了就只出这几段。会花视频模型或云机的钱。
- `locate episode=N [clip=K]` 或 `locate asset="素材名"`：定位到某一集 / 某个片段 / 某个素材。不花钱。

规则：
- 只在用户要你动手（「帮我拆分镜」「出第 2 集」「下一步做什么」），或者看「项目进度」明显该推进下一步时才给动作；纯聊剧情、改文字时不要给。
- 一次回复最多 3 个动作，按建议的先后排。集号、片段号、素材名只能用「项目进度」里真实存在的，不编造；片段号就是工作台上显示的 01、02…（写 clips=1,3 即可）。
- 前提不满足就先给前一步（比如这一集还没拆分镜，就给拆分镜而不是出片；素材缺图会让人物前后不一致，出片前先提醒补图）。
- 花钱的动作在块外用一句话说清楚会花什么钱。你自己不能执行任何操作，不要说「已经帮你开始了」，要说「点下面的按钮开始」。
- 块的第一行是 `:::action ...`，最后一行单独写 `:::`；动作块不要放进 :::change 块里。
"""


_CHANGE_RE = re.compile(r"^:::change[ \t]+([^\n]*)\n(.*?)(?:\n:::[ \t]*$|\Z)", re.S | re.M)
_ATTR_RE = re.compile(r'(\w+)\s*=\s*("([^"]*)"|“([^”]*)”|\S+)')


def _parse_attrs(raw: str) -> dict[str, str]:
    out: dict[str, str] = {}
    for m in _ATTR_RE.finditer(raw):
        value = m.group(3) if m.group(3) is not None else m.group(4) if m.group(4) is not None else m.group(2)
        out[m.group(1).lower()] = value.strip()
    return out


def _to_int(value: str | None) -> int | None:
    if not value:
        return None
    m = re.search(r"\d+", value)
    return int(m.group()) if m else None


def parse_proposals(text: str, state: dict) -> list[dict]:
    """把回复里的 :::change 块解析成修改建议，并对照当前剧本校验目标是否存在。"""
    episodes: list[ProjectEpisode] = state["episodes"]
    chars: list[dict] = state["characters"]
    out: list[dict] = []
    for m in _CHANGE_RE.finditer(text or ""):
        attrs = _parse_attrs(m.group(1))
        content = m.group(2).strip("\n").rstrip()
        target = (attrs.get("target") or "").lower()
        mode = "append" if (attrs.get("mode") or "").lower() == "append" else "replace"
        item: dict[str, Any] = {
            "id": uuid.uuid4().hex[:12],
            "target": target,
            "mode": mode,
            "content": content,
            "status": "pending",
        }
        invalid = ""
        if not content.strip():
            invalid = "内容为空"
        if target == "story":
            item["label"] = "故事设定原文"
            item["original"] = state["raw_text"]
        elif target == "logline":
            item["label"] = "一句话故事"
            item["original"] = _logline(state["summary"])
            if not state["analyzed"]:
                invalid = invalid or "剧本还没分析，没有一句话故事可改"
        elif target in ("outline", "episode"):
            index = _to_int(attrs.get("episode"))
            ep = next((e for e in episodes if e.index == index), None)
            kind = "梗概" if target == "outline" else ("续写" if mode == "append" else "正文")
            item["label"] = f"第{index or '?'}集 · {kind}"
            if ep is None:
                invalid = invalid or f"第{index or '?'}集不存在"
            else:
                item["episode_id"] = ep.id
                item["episode_index"] = ep.index
                item["original"] = (ep.synopsis if target == "outline" else ep.script_text) or ""
                if target == "outline" and attrs.get("title"):
                    item["title"] = attrs["title"][:128]
                    item["original_title"] = ep.title
        elif target == "character":
            name = attrs.get("name") or ""
            index = next((i for i, c in enumerate(chars) if str(c.get("name") or "").strip() == name), None)
            if index is None and name:
                index = next((i for i, c in enumerate(chars) if name in str(c.get("name") or "")), None)
            item["label"] = f"人物 · {name or '?'}"
            if index is None:
                invalid = invalid or f"人物「{name or '?'}」不存在"
            else:
                item["character_index"] = index
                item["original"] = _character_text(chars[index])
        elif target == "new_episode":
            title = (attrs.get("title") or "").strip()[:128]
            next_index = (episodes[-1].index + 1) if episodes else 1
            item["label"] = f"新增第{next_index}集" + (f"「{title}」" if title else "")
            item["title"] = title or f"第{next_index}集"
            item["last_episode_id"] = episodes[-1].id if episodes else None
            item["original"] = ""
            if not episodes:
                invalid = invalid or "剧本还没分析，先在故事设定里开始分析"
        else:
            item["label"] = f"未知目标 {target or '?'}"
            invalid = invalid or "助手给出的目标无法识别"
        if invalid:
            item["invalid"] = invalid
            item["status"] = "invalid"
        item["original"] = str(item.get("original") or "")[:120_000]
        out.append(item)
    return out


# ---------------------------------------------------------------- 动作建议（打磨 12）

MAX_ACTIONS = 3
_ACTION_ALIASES = {
    "goto": "goto", "go": "goto", "open": "goto", "step": "goto",
    "analyze": "analyze", "analyse": "analyze", "analysis": "analyze",
    "storyboard": "storyboard", "split": "storyboard", "shots": "storyboard",
    "prompts": "prompts", "prompt": "prompts", "english": "prompts",
    "assets": "assets", "asset_images": "assets", "images": "assets",
    "render": "render", "video": "render", "film": "render",
    "locate": "locate", "focus": "locate", "find": "locate",
}
_STEP_ALIASES = {
    "story": "story", "故事设定": "story", "故事": "story",
    "outline": "outline", "分集大纲": "outline", "大纲": "outline",
    "body": "body", "剧本正文": "body", "正文": "body", "script": "body",
    "assets": "assets", "素材设定": "assets", "素材": "assets",
    "video": "video", "分镜脚本": "video", "分镜": "video", "storyboard": "video",
}
_ACTION_COST = {
    "goto": "free", "locate": "free",
    "analyze": "text", "storyboard": "text", "prompts": "text",
    "assets": "image", "render": "render",
}
_ACTION_HEAD_RE = re.compile(r"^\s*:::action\b(.*)$")
_INT_LIST_RE = re.compile(r"\d+\s*[-–~～]\s*\d+|\d+")


def _int_list(raw: str | None) -> list[int] | None:
    """「1,3」「01、02」「1-3」→ [1, 3] / [1, 2] / [1, 2, 3]；没写返回 None，写了但认不出返回 []。"""
    if raw is None or not str(raw).strip():
        return None
    out: list[int] = []
    for token in _INT_LIST_RE.findall(str(raw)):
        nums = [int(x) for x in re.findall(r"\d+", token)]
        if len(nums) == 2 and nums[1] >= nums[0] and nums[1] - nums[0] < 100:
            out.extend(range(nums[0], nums[1] + 1))
        else:
            out.append(nums[0])
    seen: list[int] = []
    for n in out:
        if n not in seen:
            seen.append(n)
    return seen[:60]


def iter_action_blocks(text: str):
    """逐行找 :::action 块，产出 (头部属性串, 块内说明, 是否闭合)。:::change 块里面的不算。"""
    lines = (text or "").split("\n")
    i = 0
    in_change = False
    while i < len(lines):
        line = lines[i]
        stripped = line.strip()
        if in_change:
            if stripped == ":::":
                in_change = False
            i += 1
            continue
        if stripped.startswith(":::change"):
            in_change = True
            i += 1
            continue
        m = _ACTION_HEAD_RE.match(line)
        if not m:
            i += 1
            continue
        head = m.group(1).strip()
        if head.endswith(":::"):  # 单行写法 `:::action do=goto step=assets :::`
            yield head[:-3].strip(), "", True
            i += 1
            continue
        body: list[str] = []
        closed = False
        i += 1
        while i < len(lines):
            if lines[i].strip() == ":::":
                closed = True
                i += 1
                break
            if _ACTION_HEAD_RE.match(lines[i]) or lines[i].strip().startswith(":::change"):
                break
            body.append(lines[i])
            i += 1
        yield head, "\n".join(body).strip(), closed


def _find_asset(missing_or_all: list[dict], name: str) -> dict | None:
    name = name.strip()
    if not name:
        return None
    hit = next((a for a in missing_or_all if a["name"].strip() == name), None)
    return hit or next((a for a in missing_or_all if name in a["name"] or (a["name"] and a["name"] in name)), None)


def parse_actions(text: str, status: dict, all_assets: list[dict] | None = None) -> list[dict]:
    """把回复里的 :::action 块解析成动作按钮，对照项目进度校验；非法的丢掉并记日志，最多 MAX_ACTIONS 个。

    all_assets：全部素材 [{id, name, kind}]（定位素材用；缺省用 status["assets_all"]）。
    """
    eps = {e["index"]: e for e in status.get("episodes") or []}
    assets_pool = all_assets if all_assets is not None else list(status.get("assets_all") or status.get("assets_missing") or [])
    out: list[dict] = []
    seen: set[str] = set()
    for head, note, closed in iter_action_blocks(text):
        raw_head = head
        attrs = _parse_attrs(head)
        bare = re.match(r"^([A-Za-z_]+)(?:\s|$)", head)
        name = (attrs.get("do") or attrs.get("action") or (bare.group(1) if bare else "")).strip().lower()
        do = _ACTION_ALIASES.get(name)

        def drop(why: str) -> None:
            logger.info("AI创作助手：丢弃非法动作「%s」：%s", _short(raw_head, 120), why)

        if not closed:
            drop("动作块没有闭合")
            continue
        if not do:
            drop(f"动作名不认识：{name or '空'}")
            continue
        item: dict[str, Any] = {
            "id": uuid.uuid4().hex[:12],
            "do": do,
            "cost": _ACTION_COST[do],
            "reason": _short(note.replace("\n", " "), 160),
            "status": "pending",
        }
        ep_no = _to_int(attrs.get("episode") or attrs.get("ep"))
        ep = eps.get(ep_no) if ep_no is not None else None
        if ep_no is not None and ep is None:
            drop(f"第{ep_no}集不存在")
            continue
        if ep is not None:
            item["episode_index"] = ep["index"]
            item["episode_id"] = ep["id"]
        clip_raw = attrs.get("clips") if attrs.get("clips") is not None else attrs.get("clip")
        clip_nos = _int_list(clip_raw)
        if clip_nos is not None:
            if do not in ("prompts", "render", "locate"):
                clip_nos = None  # 别的动作不认片段，忽略多写的参数
            elif not clip_nos:
                drop(f"片段号认不出：{clip_raw}")
                continue
            elif ep is None:
                drop("写了片段却没写第几集")
                continue
            else:
                by_no = {c["no"]: c for c in ep["clips"]}
                bad = [n for n in clip_nos if n not in by_no]
                if bad:
                    drop(f"第{ep['index']}集没有片段 {_nos(bad)}（共 {len(ep['clips'])} 段）")
                    continue
                if do == "locate":
                    clip_nos = clip_nos[:1]
                picked = [by_no[n] for n in clip_nos]
                item["clip_nos"] = clip_nos
                item["clip_indexes"] = [c["index"] for c in picked]
                item["clip_ids"] = [c["id"] for c in picked]
        nos_text = _nos(item.get("clip_nos") or [])
        if do == "goto":
            step = _STEP_ALIASES.get((attrs.get("step") or attrs.get("to") or "").strip().lower())
            if not step:
                drop(f"步骤不认识：{attrs.get('step') or attrs.get('to') or '空'}")
                continue
            item["step"] = step
            label = _TAB_LABELS[step]
            if step == "video" and ep is not None:
                item["label"] = f"去分镜脚本 · 第{ep['index']}集"
            else:
                # 只有分镜脚本按集进；别的步骤带了集号也忽略
                item.pop("episode_index", None)
                item.pop("episode_id", None)
                item["label"] = f"去「{label}」"
        elif do == "analyze":
            item["label"] = "重新分析剧本" if status.get("analyzed") else "开始剧本分析"
        elif do == "storyboard":
            if ep is None:
                drop("拆分镜没写第几集")
                continue
            item["label"] = f"{'重新拆' if ep['clips'] else '给'}第{ep['index']}集{'的分镜' if ep['clips'] else '拆分镜'}"
        elif do == "prompts":
            if ep is None:
                drop("写英文稿没写第几集")
                continue
            item["label"] = f"给第{ep['index']}集片段 {nos_text} 写英文稿" if nos_text else f"给第{ep['index']}集写英文稿"
        elif do == "assets":
            kind = (attrs.get("kind") or "").strip().lower()
            if kind and kind not in _KIND_LABELS:
                drop(f"素材类型不认识：{kind}")
                continue
            if kind:
                item["kind"] = kind
            todo = [a for a in status.get("assets_missing") or [] if not kind or a["kind"] == kind]
            what = _KIND_LABELS.get(kind, "素材")
            item["label"] = f"给缺图的{what}出图（{len(todo)} 个）" if todo else f"给缺图的{what}出图"
        elif do == "render":
            if ep is None:
                drop("出片没写第几集")
                continue
            item["label"] = f"出第{ep['index']}集片段 {nos_text}" if nos_text else f"出第{ep['index']}集的片（一键成片）"
        elif do == "locate":
            asset_name = (attrs.get("asset") or attrs.get("name") or "").strip()
            if asset_name and ep is None:
                hit = _find_asset(assets_pool, asset_name)
                if hit is None:
                    drop(f"素材「{asset_name}」不存在")
                    continue
                item["asset_id"] = hit["id"]
                item["asset_name"] = hit["name"]
                item["label"] = f"定位到素材「{_short(hit['name'], 12)}」"
            elif ep is not None:
                item["label"] = f"定位到第{ep['index']}集片段 {nos_text}" if nos_text else f"定位到第{ep['index']}集"
            else:
                drop("定位既没写第几集也没写素材名")
                continue
        key = json.dumps(
            [do, item.get("step"), item.get("episode_index"), item.get("clip_nos"), item.get("asset_id"), item.get("kind")],
            ensure_ascii=False,
        )
        if key in seen:
            drop("和前面的动作重复")
            continue
        if len(out) >= MAX_ACTIONS:
            drop(f"一次最多 {MAX_ACTIONS} 个动作")
            continue
        seen.add(key)
        out.append(item)
    return out


def _sse(event: dict) -> bytes:
    return f"data: {json.dumps(event, ensure_ascii=False)}\n\n".encode("utf-8")


async def _stream_completion(client, body: dict, read_sec: float = 240) -> AsyncGenerator[tuple[str, str], None]:
    """逐段产出 (kind, text)：kind = delta（正文增量）/ thinking（推理中，用来保活和显示动画）。

    OpenAI 兼容 / 方舟渠道走真流式；其他渠道（或演示模式）退回一次性返回。
    """
    protocol = getattr(client, "protocol", "ark")
    if not client.enabled or protocol not in ("openai", "ark"):
        result = await ark_chat(
            client,
            model=body["model"],
            messages=body["messages"],
            temperature=body.get("temperature", 0.8),
            timeout_sec=read_sec,
        )
        yield "delta", result.text or ""
        return
    from app.services.ark.client import _friendly_error  # 复用现有的中文错误文案
    from app.services.generation_stream import ThinkFilter, strip_thinking

    finish = None
    received = False
    # 11-25（生成过程动态 S14 ②）：有的模型把思考写进正文的 <think>…</think>，以前会原样露给用户
    think = ThinkFilter()
    try:
        async with httpx.AsyncClient(timeout=client._timeout(read_sec)) as http:
            async with http.stream(
                "POST",
                client._url("/chat/completions"),
                headers=client._headers(),
                json={**body, "stream": True},
            ) as response:
                if response.status_code >= 400:
                    await response.aread()
                    raise ArkError(
                        _friendly_error(response.status_code, response.text, body.get("model")),
                        status_code=response.status_code,
                        raw=response.text[:2000],
                    )
                if "application/json" in response.headers.get("content-type", ""):
                    await response.aread()
                    data = response.json()
                    choice = (data.get("choices") or [{}])[0]
                    yield "delta", strip_thinking((choice.get("message") or {}).get("content") or "")
                    return
                async for line in response.aiter_lines():
                    if not line.startswith("data:"):
                        continue
                    payload = line[5:].strip()
                    if payload == "[DONE]":
                        break
                    try:
                        chunk = json.loads(payload)
                    except ValueError:
                        continue
                    if chunk.get("error"):
                        err = chunk.get("error")
                        detail = str(err.get("message") if isinstance(err, dict) else err)[:300]
                        logger.warning("AI创作助手模型流内报错：%s", detail)
                        raise ArkError(
                            f"模型返回错误：{detail}" if _has_cjk(detail) else "模型服务返回了错误，请稍后重试或换一个模型"
                        )
                    for choice in chunk.get("choices") or []:
                        if choice.get("index", 0) != 0:
                            continue
                        delta = choice.get("delta") or {}
                        text = delta.get("content")
                        if isinstance(text, str) and text:
                            visible = think.feed(text)
                            if visible:
                                received = True
                                yield "delta", visible
                            elif think.inside:
                                yield "thinking", ""
                        elif delta.get("reasoning_content"):
                            yield "thinking", ""
                        finish = choice.get("finish_reason") or finish
                    if finish:
                        break
    except httpx.TimeoutException as exc:
        raise ArkError("模型响应超时了，请稍后重试；如果经常超时，可以在左下角换一个更快的模型") from exc
    except httpx.TransportError as exc:
        logger.warning("AI创作助手连接模型失败：%r", exc)
        raise ArkError("连接模型服务失败，请检查网络或「设置 → 模型服务API」里的地址后重试") from exc
    tail = think.flush()
    if tail:
        received = True
        yield "delta", tail
    if finish == "length":
        yield "delta", "\n\n（回复太长被截断了，可以说「继续」让我接着写。）"
    elif not received:
        raise ArkError("模型没有返回内容，请稍后重试或换一个模型")


# ---------------------------------------------------------------- routes


@router.get("/{project_id}/assistant/sessions", summary="AI创作助手：对话列表")
async def list_sessions(project_id: str, user: CurrentUser, session: SessionDep) -> dict:
    await _own_project(session, user, project_id)
    rows = (
        await session.execute(
            select(Conversation)
            .where(Conversation.user_id == user.id, Conversation.scene == SCENE)
            .order_by(Conversation.updated_at.desc())
            .limit(200)
        )
    ).scalars().all()
    items = [_session_out(c) for c in rows if (c.params or {}).get("project_id") == project_id]
    return {"items": items[:50]}


@router.get("/{project_id}/assistant/sessions/{session_id}", summary="AI创作助手：对话消息")
async def get_session(project_id: str, session_id: str, user: CurrentUser, session: SessionDep) -> dict:
    await _own_project(session, user, project_id)
    conv = await _own_session(session, user, project_id, session_id)
    messages = (
        await session.execute(
            select(Message)
            .where(Message.conversation_id == conv.id)
            .order_by(Message.created_at.asc())
            .limit(400)
        )
    ).scalars().all()
    return {"session": _session_out(conv), "messages": [_message_out(m) for m in messages]}


@router.delete("/{project_id}/assistant/sessions/{session_id}", summary="AI创作助手：删除对话")
async def delete_session(project_id: str, session_id: str, user: CurrentUser, session: SessionDep) -> dict:
    await _own_project(session, user, project_id)
    conv = await _own_session(session, user, project_id, session_id)
    rows = (await session.execute(select(Message).where(Message.conversation_id == conv.id))).scalars().all()
    for row in rows:
        await session.delete(row)
    await session.delete(conv)
    return {"ok": True}


@router.patch(
    "/{project_id}/assistant/messages/{message_id}",
    summary="AI创作助手：记录修改建议的应用 / 撤销状态",
)
async def patch_proposal_state(
    project_id: str, message_id: str, body: ProposalStateIn, user: CurrentUser, session: SessionDep
) -> dict:
    await _own_project(session, user, project_id)
    msg = await session.get(Message, message_id)
    if msg is None or msg.user_id != user.id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "消息不存在")
    await _own_session(session, user, project_id, msg.conversation_id)
    extra = dict(msg.content_json) if isinstance(msg.content_json, dict) else {}
    proposals = [dict(p) for p in (extra.get("proposals") or [])]
    target = next((p for p in proposals if p.get("id") == body.proposal_id), None)
    if target is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "修改建议不存在")
    target["status"] = body.status
    if body.previous is not None:
        target["previous"] = body.previous
    extra["proposals"] = proposals
    msg.content_json = extra
    return {"message": _message_out(msg)}


@router.patch(
    "/{project_id}/assistant/messages/{message_id}/actions",
    summary="AI创作助手：记录动作按钮的执行结果",
)
async def patch_action_state(
    project_id: str, message_id: str, body: ActionStateIn, user: CurrentUser, session: SessionDep
) -> dict:
    await _own_project(session, user, project_id)
    msg = await session.get(Message, message_id)
    if msg is None or msg.user_id != user.id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "消息不存在")
    await _own_session(session, user, project_id, msg.conversation_id)
    extra = dict(msg.content_json) if isinstance(msg.content_json, dict) else {}
    actions = [dict(a) for a in (extra.get("actions") or [])]
    target = next((a for a in actions if a.get("id") == body.action_id), None)
    if target is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "动作不存在")
    target["status"] = body.status
    target["note"] = (body.note or "").strip()[:300] or None
    extra["actions"] = actions
    msg.content_json = extra
    return {"message": _message_out(msg)}


@router.post("/{project_id}/assistant/story", summary="AI创作助手：写回故事设定原文 / 一句话故事")
async def apply_story(project_id: str, body: StoryApplyIn, user: CurrentUser, session: SessionDep) -> dict:
    """分析前写进 config.story_draft（工作台原文框读它）；分析后同时更新剧本摘要里的原文。"""
    project = await _own_project(session, user, project_id, lock=True)
    state = await _script_state(session, project)
    text = body.text.strip()
    row: ProjectScript | None = state["summary_row"]
    if body.field == "logline":
        if row is None:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, "剧本还没分析，没有一句话故事可改")
        previous = _logline(state["summary"])
        content = dict(row.content_json or {})
        content["one_sentence_story"] = text
        if "logline" in content:
            content["logline"] = text
        row.content_json = content
        return {"field": "logline", "text": text, "previous": previous}
    previous = state["raw_text"]
    cfg = dict(project.config_json or {})
    cfg["story_draft"] = text
    if not isinstance(cfg.get("seed_text"), str) or not cfg.get("seed_text"):
        # 工作台只在有 seed_text 时才读 story_draft 预填原文框
        cfg["seed_text"] = text[:5000]
        cfg.setdefault("seed_kind", "upload")
    project.config_json = cfg
    if row is not None:
        row.raw_text = text
    return {"field": "story", "text": text, "previous": previous, "analyzed": row is not None}


@router.post("/{project_id}/assistant", summary="AI创作助手：发消息（SSE 流式返回）")
async def chat_with_assistant(project_id: str, body: AssistantIn, user: CurrentUser, session: SessionDep):
    project = await _own_project(session, user, project_id)
    cfg = project.config_json or {}
    entry = await model_catalog.resolve(
        session, body.model_str or cfg.get("text_model"), scene="text_generation"
    )
    client = get_ark_client(entry.provider_key if entry else None)
    if entry is None or not client.enabled:
        raise HTTPException(
            status.HTTP_400_BAD_REQUEST, "还没有可用的文本模型，先去「设置 → 模型服务API」配一个"
        )

    message_text = body.message.strip()
    if not message_text:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "消息不能为空")
    # 防重复提交：同一对话（或同一项目里同一句话的新对话）正在生成时，直接拒绝第二次请求。
    # 检查和占位之间没有 await，同一进程内不会有两个请求同时通过。
    lock_key = (
        f"s:{body.session_id}" if body.session_id else f"n:{user.id}:{project_id}:{hash(message_text)}"
    )
    if lock_key in _ACTIVE:
        raise HTTPException(status.HTTP_409_CONFLICT, "上一条还在生成中，请等它完成，或先点「停止」再发")
    _ACTIVE.add(lock_key)
    lock_keys = {lock_key}
    try:
        if body.session_id:
            conv = await _own_session(session, user, project_id, body.session_id)
        else:
            conv = Conversation(
                user_id=user.id,
                scene=SCENE,
                title=_clip(message_text.replace("\n", " "), 28) or "新对话",
                model_str=body.model_str,
                params={"project_id": project_id},
            )
            session.add(conv)
            await session.flush()

        history_rows = (
            await session.execute(
                select(Message)
                .where(Message.conversation_id == conv.id)
                .order_by(Message.created_at.desc())
                .limit(_HISTORY_TURNS * 2)
            )
        ).scalars().all()

        # 「重试」：最新一轮如果就是同一句话 + 失败/空回复，复用那条用户消息，删掉失败的回复，避免历史里出现重复的话
        reuse_user: Message | None = None
        if body.retry and history_rows:
            latest = history_rows[0]
            if latest.role == "user" and (latest.content or "").strip() == message_text:
                reuse_user = latest
            elif (
                latest.role == "assistant"
                and len(history_rows) > 1
                and history_rows[1].role == "user"
                and (history_rows[1].content or "").strip() == message_text
                and (
                    not (latest.content or "").strip()
                    or (isinstance(latest.content_json, dict) and latest.content_json.get("error"))
                )
            ):
                reuse_user = history_rows[1]
                await session.delete(latest)
                conv.message_count = max(0, int(conv.message_count or 0) - 1)
                history_rows = history_rows[1:]
        if reuse_user is not None:
            history_rows = history_rows[1:]  # 这句话会作为本轮提问单独发，不放进历史

        history = [
            {"role": m.role, "content": _clip(m.content, 4000)}
            for m in reversed(history_rows)
            if m.role in ("user", "assistant") and (m.content or "").strip()
        ]

        state = await _script_state(session, project)
        progress = ""
        try:
            progress = status_text(await _project_status(session, project, state, user.id))
        except Exception:  # noqa: BLE001 —— 进度摘要拼不出来也照常聊
            logger.warning("AI创作助手：项目进度摘要生成失败", exc_info=True)
        context = _build_context(project, state, body, progress)
        if reuse_user is not None:
            user_msg = reuse_user
        else:
            user_msg = Message(conversation_id=conv.id, user_id=user.id, role="user", content=message_text)
            session.add(user_msg)
            conv.message_count = int(conv.message_count or 0) + 1
        if body.model_str:
            conv.model_str = body.model_str
        await session.flush()
        session_id = conv.id
        user_msg_id = user_msg.id
        user_id = user.id
        # 先提交：流式期间另开会话写回复，不能让请求会话一直占着写锁
        await session.commit()

        lock_keys.add(f"s:{session_id}")
        _ACTIVE.update(lock_keys)
    except BaseException:
        _ACTIVE.difference_update(lock_keys)
        raise

    messages = [
        {"role": "system", "content": _SYSTEM},
        {"role": "system", "content": "以下是项目当前内容，回答和修改都以它为准：\n\n" + context},
        *history,
        {"role": "user", "content": message_text},
    ]
    request_body = {"model": entry.upstream_model, "messages": messages, "temperature": 0.8}
    assistant_id = str(uuid.uuid4())

    async def events() -> AsyncGenerator[bytes, None]:
        yield _sse({"type": "meta", "session_id": session_id, "user_message_id": user_msg_id, "message_id": assistant_id})
        chunks: list[str] = []
        error = ""
        stopped = True  # 正常结束前被断开 = 用户点了停止（或网络断了）
        try:
            async for kind, text in _stream_completion(client, request_body):
                if kind == "thinking":
                    yield _sse({"type": "thinking"})
                    continue
                chunks.append(text)
                yield _sse({"type": "delta", "text": text})
            stopped = False
        except ArkError as exc:
            error = str(exc) or "模型调用失败"
            if not _has_cjk(error):
                logger.warning("AI创作助手模型报错（非中文）：%s", error[:500])
                error = "模型服务返回了错误，请稍后重试或换一个模型；仍不行请到「设置 → 模型服务API」检查密钥和地址"
            stopped = False
        except Exception:  # noqa: BLE001 —— 任何异常都要告诉前端，不能静默断流
            logger.exception("AI创作助手生成失败")
            error = "生成失败了，请点「重试」；如果反复失败，换一个模型试试（具体原因已记在后端日志里）"
            stopped = False
        finally:
            _ACTIVE.difference_update(lock_keys)
            content = "".join(chunks)
            proposals: list[dict] = []
            actions: list[dict] = []
            if content.strip() or error:
                # 用户点停止 = 连接被取消；保存已输出部分时屏蔽取消，否则停止后内容会丢
                with anyio.CancelScope(shield=True):
                    try:
                        async with session_scope() as db:
                            fresh_project = await db.get(Project, project_id)
                            if fresh_project is not None and not stopped:
                                fresh_state = await _script_state(db, fresh_project)
                                proposals = parse_proposals(content, fresh_state)
                                if ":::action" in content:
                                    try:
                                        fresh_status = await _project_status(db, fresh_project, fresh_state, user_id)
                                        actions = parse_actions(content, fresh_status)
                                    except Exception:  # noqa: BLE001 —— 动作校验失败就不给按钮，回复照常保存
                                        logger.warning("AI创作助手：动作建议校验失败", exc_info=True)
                            db.add(
                                Message(
                                    id=assistant_id,
                                    conversation_id=session_id,
                                    user_id=user_id,
                                    role="assistant",
                                    content=content,
                                    content_json={
                                        "proposals": proposals,
                                        "actions": actions,
                                        "error": error or None,
                                        "stopped": stopped,
                                    },
                                )
                            )
                            conv_row = await db.get(Conversation, session_id)
                            if conv_row is not None:
                                conv_row.message_count = int(conv_row.message_count or 0) + 1
                    except Exception:  # noqa: BLE001
                        logger.exception("AI创作助手保存回复失败")
        if error:
            yield _sse({"type": "error", "message": error, "message_id": assistant_id})
        else:
            yield _sse({
                "type": "done",
                "message_id": assistant_id,
                "proposals": proposals,
                "actions": actions,
                "content": content,
            })

    async def guarded() -> AsyncGenerator[bytes, None]:
        # 客户端在 meta 事件后立刻断开时 events() 的 finally 不一定执行，这里兜底释放占位
        try:
            async for chunk in events():
                yield chunk
        finally:
            _ACTIVE.difference_update(lock_keys)

    return StreamingResponse(
        guarded(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )
