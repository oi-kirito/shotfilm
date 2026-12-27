"""画布的显式模型和连线不能因为排队期间渠道状态变化而交给其他服务。"""

from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest

from app.models import ModelEntry
from app.services.tasks.context import HandlerError, TaskContext
from app.services.tasks.handlers import _shared, audio, image, video


def context(model=None):
    session = SimpleNamespace(execute=AsyncMock(return_value=Mock(scalar=lambda: 0)))
    task = SimpleNamespace(id="task", payload={
        "canvas_node_id": "shot", "model_str": model, "prompt": "火车到站。", "duration": 5,
    }, result={}, progress=37, poll_count=2, created_at=None, started_at=None, upstream_task_id=None)
    return TaskContext(session, task, None)


@pytest.mark.asyncio
@pytest.mark.parametrize(("module", "handler"), [
    (image, image.ImageGenerate), (video, video.VideoGenerate), (audio, audio.AudioGenerate),
])
@pytest.mark.parametrize(("resolved", "connected"), [("cloud", "cloud"), ("local", "cloud"), ("local", None)])
async def test_explicit_canvas_provider_cannot_drift_before_media_is_read(monkeypatch, module, handler, resolved, connected):
    ctx = context("local:demo")
    entry = ModelEntry(provider_key=resolved, upstream_model="demo", capabilities={"audio_protocol": "acemusic"})
    monkeypatch.setattr(_shared, "resolve_model_entry", AsyncMock(return_value=entry))
    monkeypatch.setattr(module, "get_ark_client", lambda _: SimpleNamespace(provider_key=connected, enabled=True))
    if module is audio:
        use_input = AsyncMock(side_effect=AssertionError("不应发起生成"))
        monkeypatch.setattr(module, "generate_music", use_input)
    else:
        use_input = AsyncMock(side_effect=AssertionError("不应读取素材"))
        monkeypatch.setattr(module, "ref_urls", use_input)
    with pytest.raises(HandlerError, match="模型|渠道"):
        await handler()._run(ctx)
    use_input.assert_not_awaited()


@pytest.mark.asyncio
async def test_poll_waits_for_original_service_instead_of_sending_task_id_elsewhere(monkeypatch):
    ctx = context("local:demo")
    ctx.task.upstream_task_id = "old-job"
    ctx.task.result = {"provider_key": "local", "model": "demo"}
    client = SimpleNamespace(provider_key="cloud", enabled=True)
    poll = AsyncMock(return_value=SimpleNamespace(finished=False, status="pending", progress=0))
    monkeypatch.setattr(video, "get_ark_client", lambda _: client)
    monkeypatch.setattr(video, "poll_video_task", poll)
    result = await video.VideoGenerate()._poll(ctx)
    poll.assert_not_awaited()
    assert result.progress == 37 and "原渠道" in result.stage
    client.provider_key = "local"
    result = await video.VideoGenerate()._poll(ctx)
    assert result.status == "running"
    assert poll.await_args.args == (client, "old-job")


@pytest.mark.asyncio
async def test_completed_canvas_video_keeps_the_model_used_at_submit_after_defaults_change(monkeypatch):
    ctx = context()
    ctx.task.upstream_task_id = "old-job"
    ctx.task.result = {"provider_key": "local", "model": "demo", "model_label": "本机原模型"}
    monkeypatch.setattr(video, "get_ark_client", lambda _: SimpleNamespace(provider_key="local", enabled=True))
    monkeypatch.setattr(video, "poll_video_task", AsyncMock(return_value=SimpleNamespace(
        finished=True, status="succeeded", video_url="https://example.invalid/result.mp4", last_frame_url=None,
    )))
    monkeypatch.setattr(video, "pick_model", AsyncMock(side_effect=AssertionError("不能再按新默认选一次")))
    path = Mock()
    path.stat.return_value.st_size = video.MIN_VIDEO_BYTES + 1
    monkeypatch.setattr(video, "download_to_local", AsyncMock(return_value=(path, "/result.mp4")))
    monkeypatch.setattr(video.storage, "video_quality_issue", lambda *args, **kwargs: None)
    save = AsyncMock(return_value=SimpleNamespace(id="asset", cdn_url="/result.mp4"))
    monkeypatch.setattr(video, "make_asset", save)
    out = await video.VideoGenerate()._poll(ctx)
    assert out.result["model"] == "demo" and out.result["model_label"] == "本机原模型"
    assert out.result["provider_key"] == "local"
    assert save.await_args.kwargs["model"].model_str == "local:demo"
