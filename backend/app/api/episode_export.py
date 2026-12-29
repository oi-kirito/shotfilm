"""整集粗剪：导出预检 / 导出任务 / 整季导出。

- GET  /projects/{id}/episodes/{episode_id}/export-plan   每段能不能用 + 合计 + ffmpeg 是否可用
- POST /projects/{id}/episodes/{episode_id}/export-task   建后台任务（comic.export_episode）
- POST /projects/{id}/export-season-task                  每集各建一条导出任务（各出一个文件）

老的同步接口 POST /projects/{id}/episodes/{episode_id}/export（多选合并下载、
一键成片收尾在用）保持不动。
"""

from __future__ import annotations

from fastapi import APIRouter, HTTPException, status
from pydantic import BaseModel, Field
from sqlalchemy import select
from starlette.concurrency import run_in_threadpool

from app.api._ser import task_out
from app.api.projects import _lock_episode_render_submission, _own, _project_ratio
from app.deps import CurrentUser, SessionDep
from app.models import ProjectEpisode, TaskRun
from app.models.task import ACTIVE_STATUSES
from app.services import tasks as task_svc
from app.services.episode_export import collect_episode_segments, snapshot_segments, snapshot_version
from app.services.video_concat import (
    MissingSegmentsError,
    VideoConcatError,
    export_summary,
    ffmpeg_status,
    plan_segments,
)

router = APIRouter(prefix="/projects", tags=["整集导出"])

EXPORT_TASK_TYPE = "export_episode"


class EpisodeExportTaskIn(BaseModel):
    # 有未出片的段时必须显式确认跳过，否则 409
    skip_missing: bool = False
    plan_version: str | None = None


class SeasonExportTaskIn(BaseModel):
    episode_ids: list[str] = Field(default_factory=list)
    skip_missing: bool = True


async def _episode(session, project, episode_id: str) -> ProjectEpisode:
    ep = await session.get(ProjectEpisode, episode_id)
    if ep is None or ep.project_id != project.id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "分集不存在")
    return ep


async def _active_export(session, user_id: str, episode_id: str) -> TaskRun | None:
    return (
        await session.execute(
            select(TaskRun)
            .where(
                TaskRun.user_id == user_id,
                TaskRun.payload["episode_id"].as_string() == episode_id,
                TaskRun.domain == "comic",
                TaskRun.task_type == EXPORT_TASK_TYPE,
                TaskRun.status.in_(ACTIVE_STATUSES),
            )
            .order_by(TaskRun.created_at.desc()).limit(1)
        )
    ).scalars().first()


def check_export_reuse(running: TaskRun, segments: list[dict] | None, ratio: str | None) -> None:
    payload = running.payload or {}
    if payload.get("segments") != segments or payload.get("ratio") != ratio:
        raise HTTPException(status.HTTP_409_CONFLICT, "本集已有其他版本或画幅的导出任务，请等它完成后再提交")


async def _create_export(session, user, project, ep, segments, *, skip_missing: bool) -> tuple[TaskRun, bool]:
    await _lock_episode_render_submission(session, ep.id)
    running = await _active_export(session, user.id, ep.id)
    snapshot = snapshot_segments(segments)
    if running is not None:
        check_export_reuse(running, snapshot, _project_ratio(project.config_json))
        return running, True
    task = await task_svc.create_task(
        session,
        user,
        domain="comic",
        task_type=EXPORT_TASK_TYPE,
        payload={
            "segments": snapshot,
            "project_id": project.id,
            "episode_id": ep.id,
            "episode_index": ep.index,
            "skip_missing": skip_missing,
            "ratio": _project_ratio(project.config_json),
            # 不调用任何模型：任务卡不要显示模型行
            "models": {},
        },
        max_attempts=1,
    )
    return task, False


@router.get("/{project_id}/episodes/{episode_id}/export-plan", summary="整集导出预检")
async def export_plan(project_id: str, episode_id: str, user: CurrentUser, session: SessionDep) -> dict:
    p = await _own(session, user, project_id)
    ep = await _episode(session, p, episode_id)
    segments = await collect_episode_segments(session, ep)
    st = await run_in_threadpool(ffmpeg_status)
    running = await _active_export(session, user.id, ep.id)
    # 预览与提交共用一次选片结果。缺镜段可能仍有部分文件，整段跳过时不能拿来连播。
    snapshot = snapshot_segments(segments)
    summary = export_summary(segments, st)
    for row, saved in zip(summary["segments"], sorted(snapshot, key=lambda s: s["index"]), strict=True):
        row["preview_urls"] = saved["paths"] if row["ready"] else []
    return {
        **summary,
        "plan_version": snapshot_version(snapshot, ratio=_project_ratio(p.config_json)),
        "episode": {"id": ep.id, "index": ep.index, "title": getattr(ep, "title", "") or ""},
        "ratio": _project_ratio(p.config_json),
        "active_task": task_out(running) if running is not None else None,
    }


@router.post("/{project_id}/episodes/{episode_id}/export-task", summary="整集导出 mp4（建任务）")
async def create_export_task(
    project_id: str,
    episode_id: str,
    user: CurrentUser,
    session: SessionDep,
    body: EpisodeExportTaskIn | None = None,
) -> dict:
    """按片段顺序拼接本集各片段的当前版本，后台任务完成后在任务中心下载。

    - 一段都没出片：400；
    - 有未出片的段且没带 skip_missing：409（前端先弹窗确认再带 skip_missing=true 重发）；
    - 同一集已有导出在跑：直接返回那条任务（reused=true），不重复建。
    - ffmpeg 缺失不在这里拦：任务照建，执行时失败并提示安装（任务中心能看到原因）。
    """
    body = body or EpisodeExportTaskIn()
    p = await _own(session, user, project_id)
    ep = await _episode(session, p, episode_id)
    segments = await collect_episode_segments(session, ep)
    if body.plan_version and snapshot_version(snapshot_segments(segments), ratio=_project_ratio(p.config_json)) != body.plan_version:
        raise HTTPException(status.HTTP_409_CONFLICT, "片段版本、缺镜情况或画幅已变化，请重新预检并导出")
    try:
        plan_segments(segments, skip_missing=body.skip_missing)
    except MissingSegmentsError as exc:
        raise HTTPException(status.HTTP_409_CONFLICT, str(exc)) from exc
    except VideoConcatError as exc:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, str(exc)) from exc
    task, reused = await _create_export(session, user, p, ep, segments, skip_missing=body.skip_missing)
    st = await run_in_threadpool(ffmpeg_status)
    return {"task": task_out(task), "reused": reused, "plan": export_summary(segments, st)}


@router.post("/{project_id}/export-season-task", summary="整季导出（每集一个 mp4，各建一条任务）")
async def create_season_export_tasks(
    project_id: str,
    user: CurrentUser,
    session: SessionDep,
    body: SeasonExportTaskIn | None = None,
) -> dict:
    """按集号顺序给每一集建一条导出任务。一段都没出片的集跳过并说明原因。"""
    body = body or SeasonExportTaskIn()
    p = await _own(session, user, project_id)
    stmt = select(ProjectEpisode).where(ProjectEpisode.project_id == p.id)
    if body.episode_ids:
        stmt = stmt.where(ProjectEpisode.id.in_(body.episode_ids))
    episodes = (await session.execute(stmt.order_by(ProjectEpisode.index.asc()))).scalars().all()
    tasks: list[dict] = []
    skipped: list[dict] = []
    for ep in episodes:
        segments = await collect_episode_segments(session, ep)
        try:
            plan_segments(segments, skip_missing=body.skip_missing)
        except VideoConcatError as exc:
            skipped.append({"episode_id": ep.id, "index": ep.index, "reason": str(exc)})
            continue
        try:
            task, reused = await _create_export(session, user, p, ep, segments, skip_missing=body.skip_missing)
        except HTTPException as exc:
            if exc.status_code != status.HTTP_409_CONFLICT:
                raise
            skipped.append({"episode_id": ep.id, "index": ep.index, "reason": exc.detail})
            continue
        tasks.append({"episode_id": ep.id, "index": ep.index, "reused": reused, "task": task_out(task)})
    if not tasks and not skipped:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "这个项目还没有分集")
    return {"tasks": tasks, "skipped": skipped}
