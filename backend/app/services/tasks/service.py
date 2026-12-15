"""任务服务：创建、查询、取消。

创建任务只做一件事：写一条 `TaskRun(status=pending)` + 一条 created 事件，
剩下的交给 runtime 的调度 / 执行 / 轮询三个循环。

> 计费（积分冻结/结算）本轮先不做，字段保留在模型上，链路不接。
"""

import logging
from datetime import datetime, timedelta, timezone

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import ProjectAsset, ProjectClip, ProjectFragment, TaskEvent, TaskRun, User
from app.models.task import ACTIVE_STATUSES
from app.services.tasks.registry import get_handler

logger = logging.getLogger(__name__)


def _now() -> datetime:
    return datetime.now(timezone.utc)


async def create_task(
    session: AsyncSession,
    user: User,
    *,
    domain: str,
    task_type: str,
    payload: dict,
    max_attempts: int = 3,
) -> TaskRun:
    """建任务。未注册的类型直接抛错，避免任务卡死在 pending。"""
    if get_handler(domain, task_type) is None:
        raise ValueError(f"未注册的任务类型：{domain}/{task_type}")

    task = TaskRun(
        user_id=user.id,
        domain=domain,
        task_type=task_type,
        status="pending",
        payload=payload or {},
        max_attempts=max_attempts,
        next_poll_at=_now(),
    )
    session.add(task)
    await session.flush()
    session.add(TaskEvent(task_id=task.id, event="created", message="任务已创建"))
    await session.flush()
    logger.info("建任务 %s/%s id=%s user=%s", domain, task_type, task.id, user.id)
    return task


async def get_task(session: AsyncSession, user_id: str, task_id: str) -> TaskRun | None:
    task = await session.get(TaskRun, task_id)
    if task is None or task.user_id != user_id:
        return None
    return task


async def list_active(session: AsyncSession, user_id: str, limit: int = 20) -> list[TaskRun]:
    """`/tasks/active` —— 前端全局轮询用，返回未完成任务。"""
    rows = (
        await session.execute(
            select(TaskRun)
            .where(TaskRun.user_id == user_id, TaskRun.status.in_(ACTIVE_STATUSES))
            .order_by(TaskRun.created_at.desc())
            .limit(limit)
        )
    ).scalars().all()
    return list(rows)


async def list_recent(session: AsyncSession, user_id: str, limit: int = 20) -> list[TaskRun]:
    rows = (
        await session.execute(
            select(TaskRun)
            .where(TaskRun.user_id == user_id)
            .order_by(TaskRun.created_at.desc())
            .limit(limit)
        )
    ).scalars().all()
    return list(rows)


# 会把片段 / 分镜置成 rendering 的出片任务
_RENDER_TASKS = {("comic", "render_episode"), ("comic", "render_fragment"), ("comfyui", "generate")}


def render_targets(task) -> tuple[list[str], list[str]]:
    """纯函数：出片任务涉及的 (片段 id, 分镜 id)。只看任务自己 payload / result 里已有的字段。"""
    if (getattr(task, "domain", ""), getattr(task, "task_type", "")) not in _RENDER_TASKS:
        return [], []
    payload = getattr(task, "payload", None) or {}
    result = getattr(task, "result", None) or {}
    clips = [payload.get("clip_id"), result.get("clip_id"), *(result.get("render_children") or {}).keys()]
    frags = [payload.get("fragment_id"), result.get("fragment_id"), *(payload.get("fragment_ids") or [])]
    clean = lambda xs: [str(x) for x in dict.fromkeys(xs) if x]  # noqa: E731
    return clean(clips), clean(frags)


async def release_canceled_render(session: AsyncSession, task) -> int:
    """取消出片后把还挂在 rendering 的片段 / 分镜放回去，否则「生成本片段」一直是禁用的。

    和片段卡「取消」（api/projects.cancel_clip_render）同一口径：有旧成片 → stale（旧片还能播，
    提示要重出）；没有 → pending。分镜回 pending（旧片地址保留），只复位属于这条任务的（task_id 是它，或没记 task_id）。
    返回复位的条数。
    """
    clip_ids, frag_ids = render_targets(task)
    released = 0
    other_renders = set()
    if clip_ids:
        # 批次和 ComfyUI 子任务也可能指向已由新任务接管的片段。
        members = await session.scalars(
            select(ProjectFragment).where(
                ProjectFragment.clip_id.in_(clip_ids), ProjectFragment.status == "rendering",
            ).with_for_update()
        )
        for member in members:
            if member.task_id not in (None, task.id):
                other_renders.add(member.clip_id)
            elif member.task_id == task.id and member.id not in frag_ids:
                frag_ids.append(member.id)
    for clip_id in clip_ids:
        if clip_id in other_renders:
            continue
        clip = await session.get(ProjectClip, clip_id)
        if clip is not None and clip.video_status == "rendering":
            clip.video_status = "stale" if clip.video_url else "pending"
            if getattr(clip, "status", None) == "rendering":
                clip.status = clip.video_status
            released += 1
    for frag_id in frag_ids:
        frag = await session.get(ProjectFragment, frag_id)
        if frag is None or frag.status != "rendering":
            continue
        if frag.task_id not in (None, task.id):
            continue
        # 和 cancel_clip_render 一样回 pending；旧成片地址不动，出片选择器会把它当「有旧片待重出」
        frag.status = "pending"
        frag.task_id = None
        released += 1
    return released


async def cancel_task(session: AsyncSession, user: User, task_id: str) -> TaskRun | None:
    """取消任务。已结束的任务不可取消。"""
    task = await get_task(session, user.id, task_id)
    if task is None:
        return None
    if task.status not in ACTIVE_STATUSES:
        raise ValueError("任务已结束，无法取消")

    from app.services.tasks.runtime import runtime

    runtime.abort(task.id)
    result = getattr(task, "result", None) or {}
    child_ids = [
        result.get("comfy_child_task_id") or result.get("child_task_id"),
        (result.get('comfy_first_frame') or {}).get('child_id'),
        *(result.get("render_children") or {}).values(),
    ]
    for child_id in dict.fromkeys(child_ids):
        if not child_id or str(child_id) == task.id:
            continue
        try:
            await cancel_task(session, user, str(child_id))
        except ValueError:
            pass

    if (
        getattr(task, "domain", "") == "comfyui"
        and getattr(task, "task_type", "") == "generate"
        and result.get("mode") == "remote"
    ):
        try:
            from app.services.comfyui import cancel_remote_prompt

            await cancel_remote_prompt(
                str(result.get("base_url") or ""),
                str(result.get("prompt_id") or ""),
            )
        except Exception:  # noqa: BLE001
            logger.warning("取消远程 ComfyUI 任务失败 task=%s", task.id)

    task.status = "canceled"
    task.finished_at = _now()
    task.stage = "已取消"
    if (
        getattr(task, "domain", "") == "comic"
        and getattr(task, "task_type", "") == "extract_assets"
        and result.get("project_asset_id")
    ):
        asset = await session.get(ProjectAsset, result["project_asset_id"])
        if asset is not None and asset.status == "generating":
            asset.status = "pending"
    # 出片任务：片段 / 分镜别一直停在「生成中」（子任务上面已递归取消，各自复位自己的）
    try:
        await release_canceled_render(session, task)
    except Exception:  # noqa: BLE001 —— 复位失败不影响取消本身
        logger.warning("取消后复位片段状态失败 task=%s", task.id, exc_info=True)
    session.add(TaskEvent(task_id=task.id, event="canceled", message="用户已停止生成"))
    # 除了翻数据库状态，还要掐断本进程里正在跑的那条协程：不中断的话，在途请求
    # 不会断、socket 一直挂着、上游那条任务照跑，重试还会再开一条。
    # 局部 import：runtime 反依赖 service，放模块顶部会成环。
    # 先掐协程再 flush：执行事务可能已经锁住 task 行，若先等写库会把取消请求
    # 一起锁到任务结束；先中断执行会回滚并释放行锁，canceled 才能立刻落库。
    await session.flush()
    return task


def serialize(task: TaskRun) -> dict:
    """给前端的任务形态（/tasks/active 用）。"""
    return {
        "id": task.id,
        "domain": task.domain,
        "task_type": task.task_type,
        "status": task.status,
        "progress": task.progress,
        "stage": task.stage,
        "error": task.error,
        "result": task.result,
        "payload": task.payload,
        "asset_ids": task.asset_ids or [],
        "created_at": task.created_at.isoformat() if task.created_at else None,
        "finished_at": task.finished_at.isoformat() if task.finished_at else None,
    }


def lease_expiry(seconds: int = 300) -> datetime:
    return _now() + timedelta(seconds=seconds)
