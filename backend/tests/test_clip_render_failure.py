from types import SimpleNamespace

import pytest

from app.services.ark.video import VideoTaskStatus
from app.services.tasks.handlers import comic


@pytest.mark.asyncio
@pytest.mark.parametrize("attempts", [0, comic.MAX_SHOT_ATTEMPTS])
@pytest.mark.parametrize("follow_chain", [False, True])
async def test_clip_poll_preserves_upstream_failure(monkeypatch, attempts, follow_chain):
    clip = SimpleNamespace(id="clip-8", index=8, video_status="rendering")
    member = SimpleNamespace(attempts=attempts, status="rendering")

    class Session:
        async def get(self, _model, _id):
            return clip

        async def flush(self):
            pass

    async def members(*_args):
        return [member]

    async def poll(*_args, **_kwargs):
        return VideoTaskStatus(
            "failed",
            error="internal_error: generation failed",
        )

    monkeypatch.setattr(comic, "_clip_members", members)
    monkeypatch.setattr(comic, "get_ark_client", lambda _key: object())
    monkeypatch.setattr("app.services.ark.poll_video_task", poll)
    task = SimpleNamespace(
        payload={"follow_chain": follow_chain},
        result={"model": "test-video", "video_failures": [{"clip_id": "clip-7"}]},
        progress=55,
        poll_count=1,
    )
    ctx = SimpleNamespace(session=Session(), task=task)

    outcome = await comic.ComicRenderEpisode()._poll_clip(ctx, clip.id, "upstream-8")

    if follow_chain:
        assert outcome.status == "failed" and outcome.retryable is False
        assert "generation failed" in outcome.error
    else:
        assert outcome.status == "requeued"
        assert "generation failed" in outcome.stage
    assert task.result["model"] == "test-video"
    assert task.result["video_failures"] == [
        {"clip_id": "clip-7"},
        {
            "clip_id": "clip-8",
            "clip_index": 8,
            "upstream_task_id": "upstream-8",
            "error": "internal_error: generation failed",
        },
    ]
    assert member.status == clip.video_status
