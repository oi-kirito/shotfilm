"""上下镜衔接核验接口（抽帧比对 / AI 复核）。

- POST /projects/{pid}/clips/{cid}/junction/verify          手动重新核验这一处（代码比对，不调模型，同步返回）
- POST /projects/{pid}/episodes/{eid}/junctions/verify      整集补核验（只核验还没有有效结果的边界；force=true 全部重来）
- GET  /projects/{pid}/junction/review-availability          「让 AI 复核」能不能用（没有看图模型时说明原因）
- POST /projects/{pid}/clips/{cid}/junction/review          让 AI 复核（会产生一次多模态模型调用，只在用户点击时调用）

结果写进 project.config_json.clip_junctions[cid].verify，GET /episodes/{eid}/junctions 原样带出。
"""

from __future__ import annotations

from fastapi import APIRouter, HTTPException, status
from pydantic import BaseModel

from app.api.projects import _own, _own_clip
from app.deps import CurrentUser, SessionDep
from app.models import ProjectEpisode
from app.services import junction_verify as jv

router = APIRouter(prefix="/projects", tags=["上下镜衔接核验"])


class JunctionVerifyIn(BaseModel):
    force: bool = True


class EpisodeJunctionVerifyIn(BaseModel):
    force: bool = False


@router.post("/{project_id}/clips/{clip_id}/junction/verify", summary="重新核验衔接（抽帧比对，不调模型）")
async def verify_clip_junction(
    project_id: str, clip_id: str, user: CurrentUser, session: SessionDep,
    body: JunctionVerifyIn | None = None,
) -> dict:
    body = body or JunctionVerifyIn()
    p = await _own(session, user, project_id, lock=True)
    clip = await _own_clip(session, p, clip_id)
    verify = await jv.verify_boundary(session, p, clip, force=body.force)
    return {"clip_id": clip.id, "verify": verify}


@router.post("/{project_id}/episodes/{episode_id}/junctions/verify", summary="整集补核验衔接（抽帧比对，不调模型）")
async def verify_episode_junctions(
    project_id: str, episode_id: str, user: CurrentUser, session: SessionDep,
    body: EpisodeJunctionVerifyIn | None = None,
) -> dict:
    body = body or EpisodeJunctionVerifyIn()
    p = await _own(session, user, project_id, lock=True)
    ep = await session.get(ProjectEpisode, episode_id)
    if ep is None or ep.project_id != p.id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "分集不存在")
    items = await jv.verify_episode(session, p, ep.id, force=body.force)
    return {"items": items, "stage": jv.summary_stage(items)}


@router.get("/{project_id}/junction/review-availability", summary="「让 AI 复核」是否可用")
async def junction_review_availability(project_id: str, user: CurrentUser, session: SessionDep) -> dict:
    p = await _own(session, user, project_id)
    return await jv.review_availability(session, p)


@router.post("/{project_id}/clips/{clip_id}/junction/review", summary="让 AI 复核衔接（会调用一次多模态模型）")
async def review_clip_junction(project_id: str, clip_id: str, user: CurrentUser, session: SessionDep) -> dict:
    p = await _own(session, user, project_id, lock=True)
    clip = await _own_clip(session, p, clip_id)
    try:
        verify = await jv.review_boundary(session, p, clip)
    except jv.ReviewUnavailable as exc:
        raise HTTPException(status.HTTP_409_CONFLICT, str(exc)) from exc
    return {"clip_id": clip.id, "verify": verify}
