"""晨羽 T8 按最终提示词的 UTF-8 字节数限长。"""

from types import SimpleNamespace as Row
from unittest.mock import AsyncMock

import pytest

from app.services import h3_official as h3
from app.services.ark import ArkError, chenyu, create_video_task
from app.services.tasks.context import TaskContext
from app.services.tasks.handlers import video


def test_exact_byte_limit_preserves_the_original():
    prompt = "中文🌧" + "a" * 9990
    assert len(prompt.encode("utf-8")) == chenyu.MAX_PROMPT_BYTES == 10000
    assert chenyu.fit_prompt(prompt) == prompt


@pytest.mark.asyncio
@pytest.mark.parametrize("prompt", [
    pytest.param("", id="empty"),
    pytest.param(" \t\n", id="blank"),
    pytest.param("中" * 3333 + "ab", id="10001-bytes"),
    pytest.param("x" * 9999 + h3.SPOKEN_LINE_RULE, id="plain-text"),
    pytest.param("integrated_multimodal_description:\n[Shot 1] " + "中" * 3334 + h3.SPOKEN_LINE_RULE,
                 id="still-too-long"),
])
async def test_reject_invalid_prompt_before_submission(prompt):
    client = Row(enabled=True, protocol="openai", base_url=chenyu.BASE_URL, request=AsyncMock())
    with pytest.raises(ArkError) as error:
        await create_video_task(client, model=chenyu.MODEL, prompt=prompt)
    assert error.value.status_code == 400
    assert f"{len(prompt.encode('utf-8'))} 字节" in str(error.value)
    assert "10000 字节" in str(error.value)
    client.request.assert_not_awaited()


def test_shortening_protects_complete_dialogue_and_bindings():
    dialogue = f"<d>[Chinese]请保留这句话。\n{h3.SPOKEN_LINE_RULE}</d>"
    first = ("subject_definitions:\n<Subject 1> is <Picture 1>.\ndetailed_description:\n"
             "[Shot 1] At 00:00.000 <Subject 1> (S1) speaks using <Audio 1>: " + dialogue)
    second = "[Shot 2] At 00:03.000 Off-screen voice (S2). All lips closed. <d>[Chinese]听见了。</d>"
    tail = "\noverall_soundscape:\nRain.\nnon_diegetic_music:\nN/A"
    prompt = f"{first} {h3.SPOKEN_LINE_RULE}\n{second} {h3.SPOKEN_LINE_RULE}{tail}"
    prompt = prompt.replace("Rain.", "R" * (10010 - len(prompt.encode())) + "Rain.")
    fitted = chenyu.fit_prompt(prompt)
    assert len(fitted.encode()) <= 10000
    assert first in fitted and second in fitted
    assert fitted.split("overall_soundscape:")[1] == prompt.split("overall_soundscape:")[1]
    assert chenyu.fit_prompt(fitted) == fitted


@pytest.mark.asyncio
async def test_canvas_stores_the_exact_fitted_prompt(monkeypatch):
    entry = Row(provider_key="t8", upstream_model=chenyu.MODEL, model_str=f"t8:{chenyu.MODEL}", display_name="T8")
    client = Row(provider_key="t8", enabled=True, protocol="openai", base_url=chenyu.BASE_URL,
                 request=AsyncMock(return_value={"id": "v1"}))
    compiled = "integrated_multimodal_description:\n[Shot 1] " + "a" * 9820 + " " + h3.SPOKEN_LINE_RULE
    monkeypatch.setattr(video, "pick_model", AsyncMock(return_value=entry))
    monkeypatch.setattr(video, "get_ark_client", lambda key: client)
    monkeypatch.setattr(video, "ref_urls", AsyncMock(return_value=[]))
    monkeypatch.setattr(video, "_t8_canvas_prompt", AsyncMock(return_value=compiled))
    ctx = TaskContext(None, Row(payload={"prompt": "雨天", "canvas_node_id": "v"}, result={}), None)
    await video.VideoGenerate()._run(ctx)
    sent = client.request.await_args.kwargs["json_body"]["prompt"]
    assert sent == ctx.task.result["h3_execution_prompt"]
    assert len(sent.encode()) <= 10000 < len(compiled.encode())
