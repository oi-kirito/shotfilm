from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from app.api import projects
from app.services.media_quality import media_review


@pytest.fixture
def review_setup(monkeypatch, tmp_path):
    clip = SimpleNamespace(
        id="c", project_id="p", version=2, video_url="/clip.mp4", video_status="ready",
    )
    member = SimpleNamespace(id="f", clip_id="c", video_url="/fragment.mp4", status="ready")
    for name in ("clip.mp4", "fragment.mp4"):
        (tmp_path / name).write_bytes(b"video")

    async def own(*args):
        return SimpleNamespace(id="p")

    async def own_clip(*args):
        return clip

    async def execute(*args):
        if getattr(args[0], 'is_update', False):
            return SimpleNamespace(rowcount=1)
        return SimpleNamespace(scalars=lambda: SimpleNamespace(all=lambda: [member]))

    async def flush():
        pass

    monkeypatch.setattr(projects, "_own", own)
    monkeypatch.setattr(projects, "_own_clip", own_clip)
    monkeypatch.setattr(projects, "clip_out", lambda value, *args: {"id": value.id})
    monkeypatch.setattr(projects, "fragment_out", lambda value: {"id": value.id})
    monkeypatch.setattr(projects.storage, "local_path", lambda url: tmp_path / url.lstrip("/"))
    return SimpleNamespace(
        clip=clip, member=member, session=SimpleNamespace(execute=execute, flush=flush),
    )


@pytest.mark.asyncio
async def test_manual_acceptance_is_bound_to_the_current_video(review_setup):
    setup = review_setup
    await projects.review_clip(
        "p", "c", projects.ClipReviewIn(version=2, video_urls=["/clip.mp4"]),
        SimpleNamespace(id="u"), setup.session,
    )
    assert media_review(setup.clip)["status"] == "passed"
    assert setup.clip.quality_review["source"] == "manual"
    setup.clip.video_url = "/new.mp4"
    assert media_review(setup.clip)["status"] == "pending_review"


@pytest.mark.asyncio
@pytest.mark.parametrize("change", ["video", "version", "stale", "rendering", "missing"])
async def test_manual_acceptance_rejects_changed_or_unavailable_outputs(review_setup, change):
    setup = review_setup
    if change == "video":
        setup.clip.video_url = "/other.mp4"
    elif change == "version":
        setup.clip.version = 3
    elif change in ("stale", "rendering"):
        setup.clip.video_status = change
    else:
        setup.clip.video_url = "/missing.mp4"
    with pytest.raises(HTTPException) as error:
        await projects.review_clip(
            "p", "c", projects.ClipReviewIn(version=2, video_urls=["/clip.mp4"]),
            SimpleNamespace(id="u"), setup.session,
        )
    assert error.value.status_code == 409
    assert not getattr(setup.clip, "quality_review", None)


@pytest.mark.asyncio
async def test_manual_acceptance_supports_single_fragment_outputs(review_setup):
    setup = review_setup
    setup.clip.video_url = None
    await projects.review_clip(
        "p", "c", projects.ClipReviewIn(version=2, video_urls=["/fragment.mp4"]),
        SimpleNamespace(id="u"), setup.session,
    )
    assert media_review(setup.member)["status"] == "passed"


@pytest.mark.asyncio
async def test_manual_acceptance_cannot_accept_a_partial_fragment_group(review_setup):
    setup = review_setup
    setup.clip.video_url = None
    setup.member.video_url = None
    with pytest.raises(HTTPException):
        await projects.review_clip(
            "p", "c", projects.ClipReviewIn(version=2, video_urls=["/fragment.mp4"]),
            SimpleNamespace(id="u"), setup.session,
        )


@pytest.mark.asyncio
async def test_explicit_keep_old_video_restores_tail_and_allows_continuation(review_setup, monkeypatch):
    from unittest.mock import AsyncMock
    from app.services import clip_repair

    setup = review_setup
    setup.clip.video_status = 'stale'
    setup.member.status = 'stale'
    monkeypatch.setattr(clip_repair, 'extract_boundary', AsyncMock(return_value='/tail.jpg'))
    await projects.review_clip('p', 'c', projects.ClipReviewIn(
        version=2, video_urls=['/clip.mp4'], accept_existing=True,
    ), SimpleNamespace(id='u'), setup.session)
    assert setup.clip.video_status == setup.member.status == 'ready'
    assert setup.clip.last_frame_url == '/tail.jpg'
    assert media_review(setup.clip)['status'] == 'passed'


@pytest.mark.asyncio
async def test_keep_old_video_cannot_accept_inflight_output(review_setup):
    setup = review_setup
    setup.clip.video_status = 'rendering'
    with pytest.raises(HTTPException):
        await projects.review_clip('p', 'c', projects.ClipReviewIn(
            version=2, video_urls=['/clip.mp4'], accept_existing=True,
        ), SimpleNamespace(id='u'), setup.session)


@pytest.mark.asyncio
async def test_keep_old_video_rejects_a_change_during_frame_extraction(review_setup, monkeypatch):
    from unittest.mock import AsyncMock
    from app.services import clip_repair

    setup = review_setup
    setup.clip.video_status = 'stale'
    execute = setup.session.execute
    async def conflict(statement):
        if getattr(statement, 'is_update', False):
            return SimpleNamespace(rowcount=0)
        return await execute(statement)
    setup.session.execute = conflict
    monkeypatch.setattr(clip_repair, 'extract_boundary', AsyncMock(return_value='/tail.jpg'))
    with pytest.raises(HTTPException) as error:
        await projects.review_clip('p', 'c', projects.ClipReviewIn(
            version=2, video_urls=['/clip.mp4'], accept_existing=True,
        ), SimpleNamespace(id='u'), setup.session)
    assert error.value.status_code == 409
    assert setup.clip.video_status == 'stale'
