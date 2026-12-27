"""任务查询与取消。

前端用一个全局轮询打 `/tasks/active`：有任何任务在跑就继续轮，全空了就停。
这样「进度条 / 出片提示」不用每个页面各写一套。
"""

from fastapi import APIRouter, HTTPException, Query, status
from sqlalchemy import func, or_, select

from app.api._ser import _iso, task_out
from app.deps import CurrentUser, SessionDep
from app.models import Asset, TaskEvent, TaskRun
from app.services import tasks as task_svc
from app.services.tasks.registry import known_types
from app.services.tasks.runtime import runtime

router = APIRouter(prefix="/tasks", tags=["任务"])


@router.get("/active", summary="未完成任务（全局轮询）")
async def active(
    user: CurrentUser,
    session: SessionDep,
    limit: int = Query(20, ge=1, le=100),
) -> dict:
    rows = await task_svc.list_active(session, user.id, limit)
    return {"items": [task_out(t) for t in rows], "count": len(rows)}


# 任务记录页的状态分组：前端按这几组筛选，「进行中」包含排队 / 领取 / 运行 / 等上游 / 续跑
_STATUS_GROUPS: dict[str, tuple[str, ...]] = {
    "active": ("pending", "leased", "running", "awaiting_poll", "requeued"),
    "failed": ("failed",),
    "succeeded": ("succeeded",),
    "canceled": ("canceled",),
}


def family_status_counts(rows) -> dict[str, int]:
    """按状态计数，子任务不单独算（和前端 foldChildTasks 同一口径）。

    rows: (id, status, payload.render_parent_id, result.comfy_child_task_id)。
    子任务 = payload.render_parent_id 指向的父任务存在，或被某个任务的
    result.comfy_child_task_id 指着。父任务不存在（被删了）时子任务照常计数。
    （render_children 里的 render_episode 自己带 render_parent_id，已覆盖。）
    """
    rows = list(rows)
    ids = {str(r[0]) for r in rows}
    children: set[str] = set()
    for tid, _status, parent, comfy in rows:
        tid = str(tid)
        if parent and str(parent) != tid and str(parent) in ids:
            children.add(tid)
        if comfy and str(comfy) != tid:
            children.add(str(comfy))
    counts: dict[str, int] = {}
    for tid, st, _parent, _comfy in rows:
        if str(tid) in children:
            continue
        counts[st] = counts.get(st, 0) + 1
    return counts


def project_task_filter(project_id: str):
    """任务属于哪个项目：建任务时写在 payload.project_id；少数任务只在 result 里回填。"""
    return or_(
        TaskRun.payload["project_id"].as_string() == project_id,
        TaskRun.result["project_id"].as_string() == project_id,
    )


@router.get("", summary="任务列表")
async def list_tasks(
    user: CurrentUser,
    session: SessionDep,
    limit: int = Query(20, ge=1, le=100),
    offset: int = Query(0, ge=0),
    status_group: str | None = Query(None, alias="status", description="active / failed / succeeded / canceled"),
    with_counts: bool = False,
    project_id: str | None = Query(None, description="只看这个项目的任务"),
) -> dict:
    project_id = (project_id or "").strip() or None
    # 以前没有这个参数：FastAPI 直接忽略 ?project_id=，返回的是全部任务（11-23 实测）
    if status_group is None and offset == 0 and not with_counts and project_id is None:
        rows = await task_svc.list_recent(session, user.id, limit)
        return {"items": [task_out(t) for t in rows]}
    stmt = select(TaskRun).where(TaskRun.user_id == user.id)
    if project_id:
        stmt = stmt.where(project_task_filter(project_id))
    if status_group:
        group = _STATUS_GROUPS.get(status_group)
        if group is None:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, "不认识的任务状态筛选")
        stmt = stmt.where(TaskRun.status.in_(group))
    total = (await session.execute(select(func.count()).select_from(stmt.subquery()))).scalar() or 0
    rows = (
        await session.execute(stmt.order_by(TaskRun.created_at.desc()).limit(limit).offset(offset))
    ).scalars().all()
    out: dict = {"items": [task_out(t) for t in rows], "total": total}
    if with_counts:
        # 一次出片是一串父子任务（单镜出片 → render_episode → ComfyUI 生成），前端 lib/taskFamily.ts
        # 把父任务在场的子任务收起来；计数按同一口径只数「一家」一次，否则「失败」页签比列表多。
        # 只取 4 个小列（不取整份 payload / result），一次查询。
        family_rows = (
            await session.execute(
                select(
                    TaskRun.id,
                    TaskRun.status,
                    TaskRun.payload["render_parent_id"].as_string(),
                    TaskRun.result["comfy_child_task_id"].as_string(),
                ).where(
                    TaskRun.user_id == user.id,
                    *( [project_task_filter(project_id)] if project_id else [] ),
                )
            )
        ).all()
        by_status = family_status_counts(family_rows)
        out["counts"] = {
            key: sum(int(by_status.get(s, 0)) for s in group) for key, group in _STATUS_GROUPS.items()
        }
        out["counts"]["all"] = sum(int(v) for v in by_status.values())
    return out


@router.get("/types", summary="已注册的任务类型")
async def types(user: CurrentUser) -> dict:
    return {"items": known_types()}


@router.get("/{task_id}", summary="任务详情")
async def detail(task_id: str, user: CurrentUser, session: SessionDep) -> dict:
    task = await task_svc.get_task(session, user.id, task_id)
    if task is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "任务不存在")
    events = (
        await session.execute(
            select(TaskEvent)
            .where(TaskEvent.task_id == task.id)
            .order_by(TaskEvent.created_at.asc())
        )
    ).scalars().all()
    return {
        "task": task_out(task),
        "events": [
            {
                "event": e.event,
                "message": e.message,
                "created_at": _iso(e.created_at),
            }
            for e in events
        ],
    }


@router.get("/{task_id}/assets", summary="任务产出的素材")
async def task_assets(task_id: str, user: CurrentUser, session: SessionDep) -> dict:
    from app.api._ser import asset_out

    task = await task_svc.get_task(session, user.id, task_id)
    if task is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "任务不存在")
    rows = (
        await session.execute(
            select(Asset)
            .where(Asset.task_id == task.id, Asset.deleted_at.is_(None))
            .order_by(Asset.created_at.asc())
        )
    ).scalars().all()
    return {"items": [asset_out(a) for a in rows]}


# ---------------------------------------------------------------- 生成过程动态（11-25，只读）
# 方案见 docs/交接资料/打磨_生成过程动态.md S2：任务跑的时候把正文 / 阶段步骤 / 已出现的条目写进进程内的
# 「生成看板」（services/generation_stream.LiveBoard，不写库），前端用下面两个 GET 看。
# 看板只在任务运行期间（以及结束后 10 分钟）存在；后端重启过、任务还没开始时返回 404 / absent，
# 前端退回按 task.progress / stage 显示。


@router.get("/{task_id}/live", summary="生成看板快照（边生成边看）")
async def task_live(task_id: str, user: CurrentUser, session: SessionDep) -> dict:
    from app.services.generation_stream import get_board

    task = await task_svc.get_task(session, user.id, task_id)
    if task is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "任务不存在")
    board = get_board(task.id)
    if board is None:
        raise HTTPException(
            status.HTTP_404_NOT_FOUND,
            "这个任务现在没有实时生成内容（还没开始、已经结束较久或后端重启过），请看任务进度",
        )
    return {**board.snapshot(), "task_status": task.status, "stage": task.stage, "progress": task.progress}


@router.get("/{task_id}/stream", summary="生成看板实时推送（SSE，只读）")
async def task_stream(task_id: str, user: CurrentUser, session: SessionDep):
    from fastapi.responses import StreamingResponse

    from app.services.generation_stream import board_events

    task = await task_svc.get_task(session, user.id, task_id)
    if task is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "任务不存在")
    task_key = str(task.id)
    # 推送可能挂一个小时：先把数据库连接还回去（PostgreSQL 连接池有限），推送本身不读库
    await session.close()
    return StreamingResponse(
        board_events(task_key),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


async def _failed_chain_members(session: SessionDep, old: TaskRun) -> list[str]:
    """只重置第一段仍未成功的分镜，其余由连续生成按顺序接上。"""
    from app.models import ProjectClip, ProjectFragment

    result = old.result or {}
    children = result.get("render_children") or {}
    if children and await session.scalar(select(TaskRun.id).where(
        TaskRun.id.in_(children.values()), TaskRun.user_id == old.user_id,
        TaskRun.result["video_submission_pending"].as_string().is_not(None),
    ).limit(1)):
        raise HTTPException(409, "视频提交结果尚未确认，请先到模型渠道核对任务记录，确认未创建后再重新提交")

    failed = {item["clip_id"] for item in result.get("video_failures") or [] if item.get("clip_id")}
    clips = (await session.scalars(select(ProjectClip).where(
        ProjectClip.project_id == old.payload["project_id"], ProjectClip.episode_id == old.payload["episode_id"],
        ProjectClip.id.in_(failed), ProjectClip.is_current.is_(True),
    ).order_by(ProjectClip.index))).all()
    if len(clips) != len(failed):
        raise HTTPException(409, "失败片段已变更，请回到分镜脚本选择要生成的片段")
    for clip in clips:
        members = (await session.scalars(select(ProjectFragment).where(
            ProjectFragment.episode_id == clip.episode_id, ProjectFragment.clip_id == clip.id,
        ).order_by(ProjectFragment.index))).all()
        if not members:
            raise HTTPException(409, "失败片段已变更，请回到分镜脚本选择要生成的片段")
        # 重出失败时会保留旧视频，不能只凭地址判断本次已成功。
        if clip.video_status == "ready" and clip.video_url:
            continue
        if not clip.video_url and all(f.status == "ready" and f.video_url for f in members):
            continue
        return [f.id for f in members]
    raise HTTPException(409, "没有可重试的失败片段，请回到分镜脚本查看当前进度")


async def _prepare_retry(session: SessionDep, old: TaskRun) -> tuple[dict, TaskRun | None]:
    """任务中心和管理端共用出片范围、重试起点和防重检查。"""
    result = old.result or {}
    if result.get("video_submission_pending"):
        raise HTTPException(status.HTTP_409_CONFLICT, "视频提交结果尚未确认，请先到模型渠道核对任务记录，确认未创建后再重新提交")
    payload = dict(old.payload or {})
    video = (
        old.domain == "comic" and old.task_type in ("render_fragment", "render_episode", "auto_episode")
        and payload.get("mode") != "image" and bool(payload.get("episode_id"))
    )
    resume_chain = (
        video and old.status == "failed" and old.task_type != "auto_episode"
        and payload.get("follow_chain") is True and not payload.get("render_parent_id")
        and bool(result.get("video_failures") or result.get("render_children") or result.get("ready"))
    )
    if video:
        from app.api.projects import _ensure_episode_render_idle, _lock_episode_render_submission, _revive_failed_renders

        await _lock_episode_render_submission(session, payload["episode_id"])
        if resume_chain:
            payload["fragment_ids"] = await _failed_chain_members(session, old)
            payload.pop("fragment_id", None)
    if old.domain == "comic" and old.task_type == "export_episode":
        from app.api.episode_export import _active_export, check_export_reuse
        from app.api.projects import _lock_episode_render_submission

        episode_id = old.payload["episode_id"]
        await _lock_episode_render_submission(session, episode_id)
        running = await _active_export(session, old.user_id, episode_id)
        if running is not None:
            check_export_reuse(running, old.payload.get("segments"), old.payload.get("ratio"))
            return payload, running
    # 防重复提交：同样的任务（同类型、同参数）已经在排队或运行时，直接把那一个还回去，
    # 不再另起一份 —— 连点「重试」或两个页面同时点都只会跑一次。
    same = (
        await session.execute(
            select(TaskRun).where(
                TaskRun.user_id == old.user_id,
                TaskRun.domain == old.domain,
                TaskRun.task_type == old.task_type,
                TaskRun.status.in_(_STATUS_GROUPS["active"]),
            )
        )
    ).scalars().all()
    for running in same:
        if (running.payload or {}) == payload:
            return payload, running
    if video:
        ids = list(payload.get("fragment_ids") or [])
        if payload.get("fragment_id"):
            ids.append(payload["fragment_id"])
        await _ensure_episode_render_idle(
            session, old.user_id, payload["episode_id"], ids, follow_chain=payload.get("follow_chain") is True,
        )
        if resume_chain:
            await _revive_failed_renders(session, payload["project_id"], payload["episode_id"], ids)
    return payload, None


@router.post("/{task_id}/retry", summary="重试失败的任务")
async def retry_task(
    task_id: str, user: CurrentUser, session: SessionDep
) -> dict:
    """按原参数重新排队。连续生成从失败的片段续出。

    只允许重试**失败 / 已取消**的：成功过的重跑等于白花钱，正在跑的不该起第二份。
    """
    old = await session.get(TaskRun, task_id)
    if old is None or old.user_id != user.id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "任务不存在")
    if old.status not in ("failed", "canceled"):
        raise HTTPException(
            status.HTTP_400_BAD_REQUEST,
            "只有失败或已取消的任务能重试" + ("（这个已经成功过了）" if old.status == "succeeded" else ""),
        )
    payload, running = await _prepare_retry(session, old)
    if running is not None:
        return {"task": task_out(running), "retried_from": old.id, "duplicate": True}
    task = await task_svc.create_task(
        session,
        user,
        domain=old.domain,
        task_type=old.task_type,
        payload=payload,
        max_attempts=old.max_attempts or 3,
    )
    return {"task": task_out(task), "retried_from": old.id}


@router.post("/{task_id}/cancel", summary="取消任务")
async def cancel(task_id: str, user: CurrentUser, session: SessionDep) -> dict:
    try:
        task = await task_svc.cancel_task(session, user, task_id)
    except ValueError as exc:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, str(exc)) from exc
    if task is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "任务不存在")
    return {"task": task_out(task)}


@router.get("/_/runtime", summary="运行时自检（本进程是否在跑任务循环）")
async def runtime_info(user: CurrentUser) -> dict:
    return runtime.describe()


@router.get("/_/capabilities", summary="本机能力自检（ffmpeg 等），只读")
async def capabilities(user: CurrentUser) -> dict:
    """前端顶栏 / 出片按钮据此统一提示「本机没有 ffmpeg：接戏末帧、音色参考截取、字幕、质检、导出不可用」。

    用户定了本机不装 ffmpeg（11-25），所以这里只报状态和受影响的功能，不给安装指引。
    q1125d：ffmpeg 可以来自 .env（env）/ 系统 PATH（path）/ imageio-ffmpeg 自带（imageio），
    `source` 写来源；imageio-ffmpeg 不带 ffprobe，`ffprobe=false` 时 `probe_via="ffmpeg"`，
    取时长 / 分辨率改用 ffmpeg -i，功能不受影响。前端（lib/capabilities.ts）只读 ok / message / affected。
    """
    from starlette.concurrency import run_in_threadpool

    from app.services.video_concat import ffmpeg_status, no_ffmpeg_text

    try:
        # 第一次查找 imageio-ffmpeg 会起一次 `ffmpeg -version`，丢线程池别卡事件循环
        st = await run_in_threadpool(ffmpeg_status)
    except Exception:  # noqa: BLE001 - 自检出错不影响页面
        st = {"ok": None, "ffmpeg": None, "ffprobe": None}
    ok = st.get("ok")
    source = st.get("source") if st.get("ffmpeg") else None
    return {
        "ffmpeg": {
            "ok": ok,
            "ffmpeg": bool(st.get("ffmpeg")),
            "ffprobe": bool(st.get("ffprobe")),
            "source": source,
            "source_text": {
                "env": "backend\\.env 里的 FFMPEG_PATH",
                "path": "系统 PATH",
                "imageio": "Python 包 imageio-ffmpeg 自带",
            }.get(source or ""),
            "ffprobe_source": st.get("ffprobe_source") if st.get("ffprobe") else None,
            "probe_via": st.get("probe_via") or (("ffprobe" if st.get("ffprobe") else "ffmpeg") if ok else None),
            "note": st.get("note"),
            "message": None if ok or ok is None else no_ffmpeg_text("下面这些视频处理"),
            # p12：自检本身出错（ok=None，不知道有没有）时不报受影响清单，免得前端误以为缺组件
            "affected": [] if ok or ok is None else list(FFMPEG_AFFECTED),
        },
    }


# 没有 ffmpeg / ffprobe 时做不了或会降级的功能（docs/交接资料/打磨_后端链路.md B2 清单）
FFMPEG_AFFECTED = (
    "连续机位接戏（从上一段成片抽末帧）",
    "角色音色参考截取（出片时带的角色参考音频）",
    "整集拼接 / 导出整集 / 画布多段合并",
    "画布倒放、剪辑、提取音频、截取当前帧",
    "静帧旁白片和它的字幕",
    "配音合成、演唱视频人声合成",
    "衔接核验、人物一致性检查、出片后抽帧质检",
    "出片后首尾参考帧裁剪和时长校准（会跳过，原片照常交付）",
)
