from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from app.services.ark.text import chat


@pytest.mark.asyncio
async def test_gemini_web_storyboard_uses_nonstreaming_json_only_for_web_bridge():
    reply = {"choices": [{"message": {"content": '```json\n{"shots": []}\n```'}}]}
    client = SimpleNamespace(
        enabled=True, protocol="openai",
        request=AsyncMock(return_value=reply), stream_chat=AsyncMock(return_value=reply),
    )
    messages = [{"role": "user", "content": "拆分镜头"}]
    result = await chat(client, model="gemini-web", messages=messages, stream=True,
                        json_mode=True, disable_thinking=True, timeout_sec=60)
    assert result.text == '{"shots": []}'
    client.stream_chat.assert_not_awaited()
    options = client.request.await_args.kwargs
    assert not options["json_body"].get("stream")
    assert "JSON" in options["json_body"]["messages"][-1]["content"]
    assert not options["retry_on_timeout"] and options["read_sec"] >= 300
    await chat(client, model="other", messages=messages, stream=True)
    client.stream_chat.assert_awaited_once()
