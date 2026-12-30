import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from app.services import generation_stream as gs
from app.services.ark.client import ArkError
from app.services.tasks.handlers import comic


@pytest.mark.asyncio
async def test_truncated_outline_never_replaces_existing_episodes(monkeypatch):
    project = SimpleNamespace(id="p", type="lishi_gudai", prod_style="3d", config_json={})
    ctx = SimpleNamespace(
        session=SimpleNamespace(execute=AsyncMock()),
        task=SimpleNamespace(id="bad-outline", result={"started": True}, progress=6, stage=""),
        param=lambda key, default=None: "甲：信到了。" if key == "raw_text" else default,
    )
    entry = SimpleNamespace(provider_key="example", upstream_model="test")
    monkeypatch.setattr(comic, "_get_project", AsyncMock(return_value=project))
    monkeypatch.setattr(comic, "_load_progress", AsyncMock(return_value={}))
    monkeypatch.setattr(comic, "pick_model", AsyncMock(return_value=entry))
    monkeypatch.setattr(comic, "resolve_system_prompt", AsyncMock(return_value=""))
    monkeypatch.setattr(comic, "_production_rules", AsyncMock(return_value=""))
    monkeypatch.setattr(comic, "_official_h3_target", AsyncMock(return_value=False))
    malformed = '{"characters":[{"name":"甲"}],"episodes":[{"title":"半截'
    response = {"choices": [{"message": {"content": malformed}}]}
    client = SimpleNamespace(protocol="openai", enabled=True, stream_chat=AsyncMock(return_value=response))
    monkeypatch.setattr(comic, "get_ark_client", lambda _: client)
    with pytest.raises(comic.HandlerError, match="完整分集大纲"):
        await comic.ComicAnalyzeScript()._run(ctx)
    client.stream_chat.assert_awaited_once()
    ctx.session.execute.assert_not_called()


@pytest.mark.asyncio
async def test_analysis_publishes_before_completion_and_resets_on_retry(monkeypatch):
    ctx = SimpleNamespace(task=SimpleNamespace(id="live-analysis", progress=6))
    client = SimpleNamespace(protocol="openai", enabled=True)

    async def run(self, ctx):
        async def stream(body, *, on_delta, on_retry, on_thinking, **kwargs):
            board = gs.get_board(ctx.task.id)
            on_thinking(12)
            assert board.thinking
            on_delta('{"title":"废稿')
            assert board.text == '{"title":"废稿'
            on_retry(1, "timeout")
            assert board.text == ""
            on_delta('{"title":"新稿')
            on_delta('"}')
            return {"choices": [{"message": {"content": board.text}}]}

        client.stream_chat = stream
        result = await comic._analysis_chat(ctx, client, phase="analyze", model="example", messages=[], json_mode=True)
        return result.text

    monkeypatch.setattr(comic.ComicAnalyzeScript, "_run", run)
    assert await comic.ComicAnalyzeScript().run(ctx) == '{"title":"新稿"}'
    board = gs.get_board(ctx.task.id)
    assert board.status == "done" and board.text == '{"title":"新稿"}'


@pytest.mark.asyncio
@pytest.mark.parametrize("provider,model", [("codex-local", "codex-text"), ("gemini-desktop", "gemini-web")])
async def test_desktop_analysis_previews_are_replaced_not_appended(provider, model):
    ctx = SimpleNamespace(task=SimpleNamespace(id="preview-" + provider))
    client = SimpleNamespace(provider_key=provider, enabled=True, protocol="openai", desktop_preview=True)
    async with gs.live_board(ctx.task.id) as board:
        async def request(method, path, *, on_preview, **kwargs):
            assert kwargs["retry_on_timeout"] is False
            on_preview("")
            assert board.thinking and not board.text
            on_preview('{"script":"初')
            assert not board.thinking and board.text == '{"script":"初'
            on_preview('{"script":"新稿')
            assert board.text == '{"script":"新稿'
            return {"choices": [{"message": {"content": '{"script":"新稿。"}'}}]}

        client.request = request
        result = await comic._analysis_chat(ctx, client, phase="script", model=model, messages=[], json_mode=True)
        assert result.text == board.text == '{"script":"新稿。"}'


@pytest.mark.asyncio
async def test_desktop_preview_disconnect_never_completes_or_retries(monkeypatch):
    import httpx

    seen = []
    requests = []

    def handler(request):
        requests.append(request)
        assert json.loads(request.content)["preview"] is True
        assert request.headers["accept-encoding"] == "identity"
        return httpx.Response(200, content=b'{"delta":"a"}\n{"delta":"b"}\n')

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        with pytest.raises(ArkError) as err:
            await gs.desktop_completion(client, "http://127.0.0.1/test", {}, {}, seen.append)
    assert err.value.status_code == 409
    assert seen == ["a", "ab"] and len(requests) == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("protocol,model", [("openai", "gemini-web"), ("muse2api", "muse-spark"), ("openai", "codex-text")])
async def test_analysis_non_streaming_bridge_returns_once(protocol, model):
    ctx = SimpleNamespace(task=SimpleNamespace(id="bridge-analysis"))
    content = '{"script":"甲说话。"}'
    client = SimpleNamespace(
        provider_key="codex-local" if model == "codex-text" else "web", enabled=True, protocol=protocol,
        request=AsyncMock(return_value={"choices": [{"message": {"content": content}}]}),
        stream_chat=AsyncMock(),
    )
    async with gs.live_board(ctx.task.id) as board:
        result = await comic._analysis_chat(ctx, client, phase="script", model=model, messages=[], json_mode=True)
        assert result.text == board.text == content
        client.stream_chat.assert_not_called()
        client.request.assert_awaited_once()


@pytest.mark.asyncio
@pytest.mark.parametrize("reason,can_fallback", [
    ("Streaming is not supported by this model", True),
    ("不支持流式请求", True),
    ("Unsupported response_format", False),
])
async def test_analysis_only_retries_as_nonstream_on_explicit_stream_rejection(reason, can_fallback):
    ctx = SimpleNamespace(task=SimpleNamespace(id="stream-rejection"))
    content = '{"script":"写好的正文"}'
    client = SimpleNamespace(
        enabled=True, protocol="openai",
        request=AsyncMock(return_value={"choices": [{"message": {"content": content}}]}),
        stream_chat=AsyncMock(side_effect=ArkError("请求被拒绝", status_code=400, raw=reason)),
    )
    async with gs.live_board(ctx.task.id) as board:
        call = comic._analysis_chat(ctx, client, phase="script", model="same-model", messages=[], json_mode=True)
        if can_fallback:
            result = await call
            assert board.text == result.text == content
            assert client.request.await_args.kwargs["json_body"]["model"] == "same-model"
            assert client.request.await_count == 1
        else:
            with pytest.raises(ArkError):
                await call
            client.request.assert_not_called()


@pytest.mark.asyncio
async def test_reconnect_preserves_the_opening_of_long_script_json(monkeypatch):
    from app.api import tasks

    async with gs.live_board("long-analysis") as board:
        board.feed('{"script":"' + "甲" * (gs.SNAPSHOT_TAIL + 100))
        task = SimpleNamespace(id=board.task_id, task_type="analyze_script")
        monkeypatch.setattr(tasks.task_svc, "get_task", AsyncMock(return_value=task))
        response = await tasks.task_stream(board.task_id, SimpleNamespace(id="u"), SimpleNamespace(close=AsyncMock()))
        stream = response.body_iterator
        assert json.loads((await anext(stream))[5:])["text"] == board.text
        await stream.aclose()
