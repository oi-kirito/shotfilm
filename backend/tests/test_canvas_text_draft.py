from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException
from pydantic import ValidationError

from app.api import generations, project_canvas
from app.schemas import PromptPolishIn, TextDraftIn
from app.services import ark, model_catalog
from app.services.ark import text


MODEL = "codex-local:codex-text"


@pytest.mark.asyncio
async def test_desktop_gemini_reports_its_actionable_error_instead_of_generic_or_mock_result(route):
    from app.services.ark import ArkError
    key = "gemini-desktop"
    model = key + ":gemini-web"
    route.resolve.return_value = SimpleNamespace(model_str=model, provider_key=key, upstream_model="gemini-web")
    route.client.provider_key = key
    route.chat.side_effect = ArkError("Gemini 网页未确认收到请求。未自动重发。", status_code=400)
    with pytest.raises(HTTPException, match="未确认") as error:
        await generations.text_draft(TextDraftIn(instruction="写故事", model_str=model), object(), object())
    assert error.value.status_code == 502
    with pytest.raises(HTTPException, match="未确认"):
        await generations.polish_prompt(PromptPolishIn(text="雨夜", model_str=model), object(), object())
    assert route.chat.await_count == 2


@pytest.fixture
def route(monkeypatch):
    entry = SimpleNamespace(model_str=MODEL, provider_key="codex-local", upstream_model="codex-text")
    client = SimpleNamespace(enabled=True, provider_key="codex-local")
    resolve = AsyncMock(return_value=entry)
    chat = AsyncMock(return_value=text.TextResult("新的正文"))
    for module in (generations, model_catalog):
        monkeypatch.setattr(module, "resolve", resolve)
    for module in (generations, ark):
        monkeypatch.setattr(module, "get_ark_client", lambda key: client)
    monkeypatch.setattr(generations, "ark_chat", chat)
    monkeypatch.setattr(text, "chat", chat)
    monkeypatch.setattr(project_canvas, "_own_project", AsyncMock())
    return SimpleNamespace(client=client, resolve=resolve, chat=chat)


@pytest.mark.asyncio
@pytest.mark.parametrize("source", ["", "镜头 01\n@小林（内心）：她听见了吗？"])
async def test_text_node_writes_and_revises_with_chosen_model(route, source):
    body = TextDraftIn(instruction="写一段雨夜的独白", source=source, model_str=MODEL)
    result = await generations.text_draft(body, object(), "session")
    route.resolve.assert_awaited_once_with("session", MODEL, scene="text_generation")
    args = route.chat.await_args.kwargs
    assert args["model"] == "codex-text"
    system, user = [message["content"] for message in args["messages"]]
    assert "内心" in system and "旁白" in system and "镜头" in system
    assert body.instruction in user and source in user
    assert result == {"text": "新的正文", "model_str": MODEL}


@pytest.mark.asyncio
async def test_translation_preserves_references_and_breaks(route):
    body = TextDraftIn(mode="translate", source="@小林\n\n等我。")
    route.chat.return_value = text.TextResult("@小林\n\nWait for me.")
    result = await generations.text_draft(body, object(), "session")
    route.resolve.assert_awaited_once_with("session", None, scene="text_generation")
    system, user = [message["content"] for message in route.chat.await_args.kwargs["messages"]]
    assert "翻译" in system and "@" in system and "换行" in system
    assert user == body.source
    assert result["text"] == "@小林\n\nWait for me."


@pytest.mark.asyncio
@pytest.mark.parametrize("body", [dict(instruction="  ", source="旧稿"), dict(mode="translate", source="\n")])
async def test_text_draft_rejects_whitespace_before_resolving_a_model(route, body):
    with pytest.raises(HTTPException) as error:
        await generations.text_draft(TextDraftIn(**body), object(), object())
    assert error.value.status_code == 422
    route.resolve.assert_not_awaited()


def test_text_draft_validates_limits():
    TextDraftIn(instruction="a" * 4000, source="b" * 20000)
    for invalid in (dict(instruction="a" * 4001), dict(source="b" * 20001), dict(mode="invalid")):
        with pytest.raises(ValidationError):
            TextDraftIn(**invalid)


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["no_entry", "offline", "model_fallback", "channel_fallback"])
async def test_unavailable_model_never_sends_drafts_to_another_provider(route, mode):
    if mode == "no_entry":
        route.resolve.return_value = None
    elif mode == "offline":
        route.client.enabled = False
    elif mode == "model_fallback":
        route.resolve.return_value.model_str = "other:text"
    else:
        route.client.provider_key = "other"
    with pytest.raises(HTTPException) as error:
        await generations.text_draft(TextDraftIn(model_str=MODEL, instruction="写故事"), object(), object())
    assert error.value.status_code == 503
    route.chat.assert_not_awaited()


@pytest.mark.asyncio
async def test_explicit_polish_model_does_not_switch_channels(route):
    route.client.provider_key = "other"
    with pytest.raises(HTTPException) as error:
        await generations.polish_prompt(PromptPolishIn(text="车站", model_str=MODEL), object(), object())
    assert error.value.status_code == 503
    route.chat.assert_not_awaited()


@pytest.mark.asyncio
async def test_prompt_polish_rejects_truncated_output_instead_of_offering_it_for_adoption(route):
    route.chat.return_value = text.TextResult("未完成的优化稿", raw={"choices": [{"finish_reason": "length"}]})
    with pytest.raises(HTTPException) as error:
        await generations.polish_prompt(PromptPolishIn(text="车站", model_str=MODEL), object(), object())
    assert error.value.status_code == 502
    assert "不完整" in error.value.detail


@pytest.mark.asyncio
@pytest.mark.parametrize("result", [
    text.TextResult("  "), text.TextResult("未完成", raw={"choices": [{"finish_reason": "length"}]}),
    RuntimeError("private upstream details"),
])
async def test_unusable_model_response_does_not_become_a_draft(route, result):
    route.chat.side_effect = [result]
    with pytest.raises(HTTPException) as error:
        await generations.text_draft(TextDraftIn(instruction="写故事"), object(), object())
    assert error.value.status_code == 502
    assert "private upstream details" not in error.value.detail


@pytest.mark.asyncio
@pytest.mark.parametrize("model", [None, MODEL, "unavailable:text"])
async def test_describe_image_uses_selected_model_and_rejects_fallback(route, model):
    body = project_canvas.CanvasDescribeImageIn(url="https://example.org/test.png", model_str=model)
    route.chat.return_value = text.TextResult('{"prompt":"雨夜"}')
    if model and model != MODEL:
        with pytest.raises(HTTPException) as error:
            await project_canvas.describe_project_canvas_image("project", body, object(), "session")
        assert error.value.status_code == 503
        route.chat.assert_not_awaited()
    else:
        reply = await project_canvas.describe_project_canvas_image("project", body, object(), "session")
        assert reply["prompt"] == "雨夜"
    route.resolve.assert_awaited_once_with("session", model, scene="text_generation")


@pytest.mark.asyncio
async def test_describe_image_rejects_a_file_resolving_outside_static_root(route, tmp_path, monkeypatch):
    root = tmp_path / "static"
    root.mkdir()
    outside = tmp_path / "outside.png"
    outside.write_bytes(b"test")
    monkeypatch.setattr(project_canvas.storage, "static_root", lambda: root)
    monkeypatch.setattr(project_canvas.storage, "local_path", lambda _: outside)
    monkeypatch.setattr(project_canvas, "_image_data_url", lambda _: pytest.fail("unexpected image read"))
    body = project_canvas.CanvasDescribeImageIn(url="/static/reference.png")
    with pytest.raises(HTTPException) as error:
        await project_canvas.describe_project_canvas_image("project", body, object(), object())
    assert error.value.status_code == 422
    route.resolve.assert_not_awaited()
