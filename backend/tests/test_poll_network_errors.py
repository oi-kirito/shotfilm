from types import SimpleNamespace

import httpx
import pytest

from app.services.ark import ArkError
from app.services.tasks.handlers._shared import is_transient_error
from app.services.tasks.handlers.comic import ComicRenderEpisode


def wrapped_connection_error():
    try:
        raise httpx.ConnectError("All connection attempts failed")
    except httpx.ConnectError as cause:
        try:
            raise ArkError("upstream connection failed") from cause
        except ArkError as error:
            return error


def test_wrapped_transport_failure_remains_transient():
    assert is_transient_error(wrapped_connection_error())


@pytest.mark.parametrize("status", [400, 401, 402, 403, 404, 429, 500])
def test_explicit_provider_response_is_not_a_transport_failure(status):
    error = wrapped_connection_error()
    error.status_code = status
    assert not is_transient_error(error)


@pytest.mark.asyncio
async def test_comic_poll_keeps_same_upstream_job_on_wrapped_connection_failure(monkeypatch):
    async def disconnected(self, ctx):
        raise wrapped_connection_error()

    monkeypatch.setattr(ComicRenderEpisode, "_poll", disconnected)
    task = SimpleNamespace(
        progress=61, upstream_task_id="existing-paid-job",
        result={"clip_id": "c1"},
    )
    outcome = await ComicRenderEpisode().poll(SimpleNamespace(task=task))

    assert outcome.status == "running"
    assert outcome.progress == 61
    assert task.upstream_task_id == "existing-paid-job"
    assert task.result == {"clip_id": "c1", "render_poll_failures": 1}


@pytest.mark.asyncio
@pytest.mark.parametrize("owner", ["task-1", "new-task"])
async def test_terminal_poll_failure_only_unlocks_its_own_render(monkeypatch, owner):
    clip = SimpleNamespace(video_status="rendering", video_url="/previous.mp4")
    fragment = SimpleNamespace(status="rendering", task_id=owner)

    class Session:
        async def get(self, model, key):
            return clip

        async def flush(self):
            pass

    async def members(session, clip_id):
        return [fragment]

    async def denied(self, ctx):
        raise ArkError("permission denied", status_code=403)

    monkeypatch.setattr(ComicRenderEpisode, "_poll", denied)
    monkeypatch.setattr("app.services.tasks.handlers.comic._clip_members", members)
    ctx = SimpleNamespace(
        session=Session(),
        task=SimpleNamespace(id="task-1", result={"clip_id": "c1"}),
    )
    outcome = await ComicRenderEpisode().poll(ctx)
    assert outcome.status == "failed"
    expected = "failed" if owner == "task-1" else "rendering"
    assert fragment.status == expected
    assert clip.video_status == expected
    assert clip.video_url == "/previous.mp4"
