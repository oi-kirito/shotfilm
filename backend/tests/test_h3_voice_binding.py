from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from app.services.tasks.context import HandlerError, TaskContext
from app.services.tasks.handlers import comic


PROMPT = "\n".join(f"{name}:\nOriginal content." for name in (
    "subject_definitions", "summary", "retention_analysis",
    "detailed_description", "overall_soundscape", "non_diegetic_music",
))


def test_h3_api_enables_voice_references_and_keeps_audio_numbering():
    from app.services.ark.video import _openai_media
    from app.services.video_prompt_profiles import H3

    assert H3.reference_audio
    refs = [("周雯", "female-sample"), ("何会计", "accountant-sample")]
    prompt = comic._bind_h3_voice_references(PROMPT, refs)
    mode, media = _openai_media(None, "first_frame", [], [url for _who, url in refs])
    assert mode == "reference"
    assert media["audios"] == ["female-sample", "accountant-sample"]
    assert "Only 周雯 speaks using <Audio 1>" in prompt
    assert "Only 何会计 speaks using <Audio 2>" in prompt


@pytest.mark.asyncio
async def test_h3_upload_order_matches_voice_bindings_even_when_dialogue_order_changes(monkeypatch):
    create = AsyncMock(return_value=SimpleNamespace(id="child"))
    monkeypatch.setattr(comic, "create_task_run", create)
    from app.services import production_prompts
    compile_prompt = AsyncMock(side_effect=lambda source, *_args, **_kwargs: source)
    monkeypatch.setattr(production_prompts, "compile_workbench_h3", compile_prompt)
    monkeypatch.setattr(comic, "pick_model", AsyncMock(return_value=SimpleNamespace(provider_key="text", upstream_model="planner")))
    monkeypatch.setattr(comic, "get_ark_client", lambda _key: object())
    session = SimpleNamespace(
        commit=AsyncMock(),
        scalars=AsyncMock(return_value=SimpleNamespace(first=lambda: None)),
        execute=AsyncMock(return_value=SimpleNamespace(
            scalars=lambda: SimpleNamespace(all=lambda: ['陈默', '许青']),
        )),
    )
    ctx = TaskContext(session, SimpleNamespace(user_id='user', result={}, payload={}), None)
    workflow = SimpleNamespace(id="workflow", workflow_json={
        "1": {"class_type": "MiniMaxH3AudioConditioningT8", "inputs": {}},
    }, field_map={})
    await comic.ComicRenderEpisode()._queue_comfy_video(
        ctx, project=SimpleNamespace(id="project", type="comic_v3", prod_style="3d", config_json={"h3_prompt_mode": "fast"}), workflow=workflow,
        prompt=PROMPT, first_frame_url=None, last_frame_url=None,
        reference_image_urls=[], duration=8, stage="submit",
        audio_refs=[("陈默", "male-sample"), ("许青", "female-sample")],
    )
    payload = create.call_args.kwargs["payload"]
    assert payload["ref_audio_urls"] == ["male-sample", "female-sample"]
    assert payload["voice_reference_speakers"] == ["陈默", "许青"]
    assert "<Audio 1> is the voice reference exclusively for 陈默" in payload["prompt"]
    assert "Only 许青 speaks using <Audio 2>" in payload["prompt"]
    assert payload["prompt"].count("subject_definitions:") == 1
    assert "<Audio 2>" not in compile_prompt.call_args.args[0]
    assert compile_prompt.call_args.kwargs['known_names'] == ['陈默', '许青']


def test_selected_voice_without_sample_cannot_silently_change(monkeypatch):
    monkeypatch.setattr(comic, "_voice_sample_path", lambda key: None)
    with pytest.raises(HandlerError, match="已选音色.*缺少参考样本"):
        comic._native_voice_sample(SimpleNamespace(name="角色甲", voice_key="chosen"))


def test_voice_binding_rejects_unstructured_prompt():
    with pytest.raises(HandlerError, match="六段提示词"):
        comic._bind_h3_voice_references("a story", [("角色甲", "sample")])


def test_voice_reference_without_reference_images_preserves_tagged_dialogue():
    from app.services.production_prompts import is_reference_prompt

    original = (
        "integrated_multimodal_description: 林安 says <d>[Chinese] 杯子在这儿。</d>\n"
        "overall_soundscape: Room ambience.\n"
        "non_diegetic_music: N/A"
    )
    bound = comic._bind_h3_voice_references(original, [("林安", "sample")])
    assert is_reference_prompt(bound, 0)
    assert "<Audio 1> is the voice reference exclusively for 林安." in bound
    assert bound.count("<d>[Chinese] 杯子在这儿。</d>") == 1


@pytest.mark.asyncio
async def test_inline_voice_sample_is_uploaded_as_bytes_without_http_get(monkeypatch):
    import base64
    from app.services.tasks.handlers import comfyui
    upload = AsyncMock(return_value="voice.mp3")
    monkeypatch.setattr(comfyui, "_upload_remote_image", upload)
    client = SimpleNamespace(get=AsyncMock(side_effect=AssertionError("data URL is not HTTP")))
    sample = b"voice sample"
    url = "data:audio/mpeg;base64," + base64.b64encode(sample).decode()
    assert await comfyui._upload_remote_audio_urls(client, "https://comfy", [url]) == ["voice.mp3"]
    assert upload.call_args.kwargs["data"] == sample
    assert upload.call_args.kwargs["mime"] == "audio/mpeg"


@pytest.mark.asyncio
async def test_scene_cut_queues_state_reference_without_locking_opening(monkeypatch):
    create = AsyncMock(return_value=SimpleNamespace(id="child"))
    monkeypatch.setattr(comic, "create_task_run", create)
    ctx = TaskContext(None, SimpleNamespace(result={}, payload={}), None)
    # Non-H3 test graph isolates transport from the compiler's separate tests.
    workflow = SimpleNamespace(id="w", workflow_json={}, field_map={})
    await comic.ComicRenderEpisode()._queue_comfy_video(
        ctx, project=SimpleNamespace(id="p", type="comic_v3", prod_style="3d", config_json={}), workflow=workflow,
        prompt=PROMPT, first_frame_url=None, last_frame_url=None,
        reference_image_urls=["identity.png"], scene_state_reference="previous.jpg",
        duration=5, stage="submit")
    payload = create.call_args.kwargs["payload"]
    assert payload["first_frame_url"] is None
    assert payload["reference_image_urls"] == ["identity.png", "previous.jpg"]
    assert '<Picture 2> is the actual final frame' in payload['prompt']
    assert 'Begin directly in the new shot composition' in payload['prompt']


@pytest.fixture(autouse=True)
def resolve_templates_for_transport(monkeypatch):
    monkeypatch.setattr(comic, 'resolve_system_prompt', AsyncMock(
        side_effect=lambda _session, **kwargs: kwargs['base']))
