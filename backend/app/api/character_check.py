"""人物一致性检查接口（成片抽帧 ↔ 定妆图服装颜色；AI 复核可选）。

- GET  /projects/{pid}/episodes/{eid}/character-checks          一集各片段的检查结论（只读，不检查）
- POST /projects/{pid}/episodes/{eid}/character-checks/run      整集补检查（只检查还没有有效结论的；force 全部重来）
- POST /projects/{pid}/clips/{cid}/character-check              手动重新检查这一段（代码比对，不调模型，同步返回）
- POST /projects/{pid}/clips/{cid}/character-check/ignore       忽略这次提醒（成片或定妆图变了会重新提醒）
- POST /projects/{pid}/clips/{cid}/character-check/review       让 AI 复核（会产生一次多模态模型调用，只在用户点击时调用）

「AI 复核能不能用」复用衔接核验的 GET /projects/{pid}/junction/review-availability。
结果写进 project.config_json.clip_char_checks[cid]。
"""

from __future__ import annotations

from fastapi import APIRouter, HTTPException, status
from pydantic import BaseModel

from app.api.projects import _own, _own_clip
from app.deps import CurrentUser, SessionDep
from app.models import ProjectEpisode
from app.services import character_check as cc

router = APIRouter(prefix="/projects", tags=["人物一致性检查"])


class CheckIn(BaseModel):
    force: bool = True


class EpisodeCheckIn(BaseModel):
    force: bool = False


class IgnoreIn(BaseModel):
    signature: str


async def _episode(session, p, episode_id: str) -> ProjectEpisode:
    ep = await session.get(ProjectEpisode, episode_id)
    if ep is None or ep.project_id != p.id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "分集不存在")
    return ep


@router.get("/{project_id}/episodes/{episode_id}/character-checks", summary="一集的人物一致性检查结论")
async def list_character_checks(project_id: str, episode_id: str, user: CurrentUser, session: SessionDep) -> dict:
    p = await _own(session, user, project_id)
    ep = await _episode(session, p, episode_id)
    return {"items": await cc.episode_view(session, p, ep.id)}


@router.post("/{project_id}/episodes/{episode_id}/character-checks/run", summary="整集补检查人物一致性（抽帧比对，不调模型）")
async def run_episode_character_checks(
    project_id: str, episode_id: str, user: CurrentUser, session: SessionDep,
    body: EpisodeCheckIn | None = None,
) -> dict:
    body = body or EpisodeCheckIn()
    p = await _own(session, user, project_id, lock=True)
    ep = await _episode(session, p, episode_id)
    items = await cc.check_episode(session, p, ep.id, force=body.force)
    return {"items": items, "stage": cc.summary_stage(items)}


@router.post("/{project_id}/clips/{clip_id}/character-check", summary="重新检查人物一致性（抽帧比对，不调模型）")
async def check_clip_characters(
    project_id: str, clip_id: str, user: CurrentUser, session: SessionDep, body: CheckIn | None = None,
) -> dict:
    body = body or CheckIn()
    p = await _own(session, user, project_id, lock=True)
    clip = await _own_clip(session, p, clip_id)
    return {"clip_id": clip.id, "check": await cc.check_clip(session, p, clip, force=body.force)}


@router.post("/{project_id}/clips/{clip_id}/character-check/ignore", summary="忽略这次人物一致性提醒")
async def ignore_clip_characters(project_id: str, clip_id: str, body: IgnoreIn, user: CurrentUser, session: SessionDep) -> dict:
    p = await _own(session, user, project_id, lock=True)
    clip = await _own_clip(session, p, clip_id)
    return {"clip_id": clip.id, "check": await cc.ignore_clip(session, p, clip, body.signature)}


@router.post("/{project_id}/clips/{clip_id}/character-check/review", summary="让 AI 复核人物一致性（会调用一次多模态模型）")
async def review_clip_characters(project_id: str, clip_id: str, user: CurrentUser, session: SessionDep) -> dict:
    p = await _own(session, user, project_id, lock=True)
    clip = await _own_clip(session, p, clip_id)
    try:
        view = await cc.review_clip(session, p, clip)
    except cc.ReviewUnavailable as exc:
        raise HTTPException(status.HTTP_409_CONFLICT, str(exc)) from exc
    return {"clip_id": clip.id, "check": view}
