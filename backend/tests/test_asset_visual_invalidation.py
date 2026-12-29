from types import SimpleNamespace

import pytest

from app.services import clip_versions


class Session:
    def __init__(self, rows):
        self.rows = iter(rows)

    async def execute(self, statement):
        rows = next(self.rows)
        return SimpleNamespace(scalars=lambda: SimpleNamespace(all=lambda: rows))


@pytest.mark.asyncio
@pytest.mark.parametrize("rendering", [False, True])
async def test_new_asset_image_invalidates_only_dependent_auto_frames(rendering):
    asset = SimpleNamespace(id="asset-1", project_id="project-1")
    clip = SimpleNamespace(
        id="clip-1", referenced_asset_ids=["asset-1"], prompt="", version=4,
        video_status="rendering" if rendering else "ready",
        video_url="/old-video.mp4", last_frame_url="/old-tail.png",
    )
    unrelated = SimpleNamespace(
        id="clip-2", referenced_asset_ids=["asset-2"], prompt="", version=3,
        video_status="ready",
    )
    auto = SimpleNamespace(
        clip_id=clip.id,
        first_frame_url="/old-auto.png", first_frame_origin="auto",
        video_url="/old-member.mp4", status="rendering" if rendering else "ready",
    )
    manual = SimpleNamespace(
        clip_id=clip.id,
        first_frame_url="/chosen.png", first_frame_origin="manual",
        video_url=None, status="pending",
    )
    disabled = SimpleNamespace(
        clip_id=clip.id,
        first_frame_url=None, first_frame_origin="none",
        video_url=None, status="pending",
    )
    session = Session([[clip, unrelated], [auto, manual, disabled]])

    await clip_versions.invalidate_asset_visuals(session, asset)

    assert clip.version == 5
    assert clip.video_status == ("rendering" if rendering else "stale")
    assert clip.video_url == "/old-video.mp4"
    assert clip.last_frame_url is None
    assert auto.first_frame_url is None
    assert auto.first_frame_origin == "auto"
    assert auto.status == ("rendering" if rendering else "stale")
    assert auto.video_url == "/old-member.mp4"
    assert manual.first_frame_url == "/chosen.png"
    assert disabled.first_frame_origin == "none"
    assert unrelated.version == 3
    assert unrelated.video_status == "ready"


@pytest.mark.asyncio
async def test_inline_asset_marker_invalidates_frame_without_a_video():
    asset = SimpleNamespace(id="asset-1", project_id="project-1")
    clip = SimpleNamespace(
        id="clip-1", referenced_asset_ids=[],
        prompt="reference [creative-asset:asset-1]", version=1,
        video_status="pending", video_url=None, last_frame_url=None,
    )
    fragment = SimpleNamespace(
        clip_id=clip.id,
        first_frame_url="/old-frame.png", first_frame_origin="auto",
        video_url=None, status="framed",
    )
    await clip_versions.invalidate_asset_visuals(Session([[clip], [fragment]]), asset)
    assert clip.version == 2
    assert fragment.first_frame_url is None
    assert fragment.status == "pending"
