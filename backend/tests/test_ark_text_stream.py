import json

import httpx
import pytest

from app.services.ark.client import ArkClient, ArkError
from app.services.ark.text import chat


@pytest.mark.asyncio
@pytest.mark.parametrize("complete", [True, False])
async def test_structured_chat_assembles_stream_before_returning(monkeypatch, complete):
    async def upstream(request):
        body = json.loads(request.content)
        assert request.url.path == "/v1/chat/completions"
        assert body["stream"] is True
        assert body["response_format"] == {"type": "json_object"}
        events = [
            {"choices": [{"delta": {"reasoning_content": "ignored"}}]},
            {"choices": [{"delta": {"content": '{"shots":'}}]},
            {"choices": [{"delta": {"content": "[1]}"}}]},
        ]
        if complete:
            events += [
                {"choices": [{"delta": {}, "finish_reason": "stop"}], "usage": {"total_tokens": 32}},
            ]
        class UpstreamStream(httpx.AsyncByteStream):
            async def __aiter__(self):
                for event in events:
                    yield f"data: {json.dumps(event)}\n\n".encode()
                if complete:
                    raise httpx.ReadTimeout("gateway kept the completed stream open")

        return httpx.Response(
            200, stream=UpstreamStream(), headers={"Content-Type": "text/event-stream"},
        )

    from app.services.ark import client as ark_client

    async def no_wait(_sec):
        return None

    monkeypatch.setattr(ark_client, "_retry_sleep", no_wait)  # 11-25：提前断流会在请求层重试 2 次，测试不真等
    real_client = httpx.AsyncClient
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kwargs: real_client(
        transport=httpx.MockTransport(upstream), **kwargs,
    ))
    client = ArkClient(base_url="https://provider.example/v1", api_key="test", mock=False)
    client.protocol = "openai"
    params = dict(model="test", messages=[], json_mode=True, stream=True)
    if not complete:
        with pytest.raises(ArkError, match="提前结束"):
            await chat(client, **params)
        return

    result = await chat(client, **params)
    assert json.loads(result.text) == {"shots": [1]}
    assert result.total_tokens == 32
