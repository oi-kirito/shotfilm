from types import SimpleNamespace

import pytest

from app.services.tasks.handlers import comic


@pytest.mark.asyncio
@pytest.mark.parametrize("origin,expected", [
    ("auto", None),
    ("none", None),
    ("manual", "/old-frame.png"),
])
async def test_rerender_refreshes_auto_frame_once_and_keeps_manual(
    monkeypatch, origin, expected,
):
    fragment = SimpleNamespace(
        id="f1", clip_id="c1", first_frame_url="/old-frame.png",
        first_frame_origin=origin, body="角色：你好。",
        video_url="/old-video.mp4", status="ready", attempts=2, task_id="old-task",
    )
    clip = SimpleNamespace(video_url="/old-clip.mp4", video_status="ready")

    class Session:
        def __init__(self):
            self.results = iter([[fragment], [clip]])

        async def execute(self, stmt):
            rows = next(self.results)
            return SimpleNamespace(scalars=lambda: SimpleNamespace(all=lambda: rows))

        async def flush(self):
            pass

    async def parent_run(self, ctx):
        return "parent"

    monkeypatch.setattr(comic.ComicRenderEpisode, "_run", parent_run)
    ctx = SimpleNamespace(
        session=Session(), task=SimpleNamespace(result={}),
        param=lambda key, default=None: {"fragment_ids": ["f1"]}.get(key, default),
    )
    handler = comic.ComicRenderFragment()
    assert await handler._run(ctx) == "parent"
    assert fragment.first_frame_url == expected
    assert fragment.first_frame_origin == origin
    assert fragment.video_url == "/old-video.mp4"
    assert clip.video_url == "/old-clip.mp4"
    assert clip.video_status == "stale"
    assert fragment.attempts == 0
    fragment.first_frame_url = "/new-frame.png"
    assert await handler._run(ctx) == "parent"
    assert fragment.first_frame_url == "/new-frame.png"
