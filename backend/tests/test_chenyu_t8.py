"""T8 must send the same resolved H3 prompt as U24 without starting a ComfyUI task."""

import subprocess
import sys
from types import SimpleNamespace as Row
from unittest.mock import AsyncMock

import pytest

from app.models import ModelEntry
from app.services.ark import chenyu
from app.services.model_catalog import entry_defaults, guess_scene
from app.services.tasks.context import TaskContext
from app.services.tasks.handlers import comic, h3_precompile, video
from app.services.tasks.handlers._shared import download_to_local


def t8_entry():
    return ModelEntry(provider_key="chenyu-t8", upstream_model=chenyu.MODEL, display_name="T8",
                      scene="video_generation", **entry_defaults("video_generation", chenyu.MODEL, "T8"))


def test_desktop_can_load_catalog_before_ark():
    # 桌面入口先加载管理接口。单测进程可能已经加载过 ark，需从干净的解释器验证。
    subprocess.run([sys.executable, "-c", "import app.services.model_catalog"], check=True)


@pytest.mark.asyncio
async def test_t8_uses_u24_prompt_and_preserves_audio_only_and_picture_order(monkeypatch):
    project = Row(id="p", config_json={"chenyu_t8_resolution": "608p"}, ratio="16:9")
    prompt = (
        "Scene：<Picture 2>\nCharacters：<Picture 1>\nH3 Mode：T2VA\nintegrated_multimodal_description:\n"
        "[Shot 1] Exactly one person is visible: <Picture 1>. He stays silent, lips closed. "
        "Internal voice-over (S1), audio only using <Audio 1> for timbre only: "
        "<d>[Chinese]怎么这么安静？</d> Lip-sync: None. No subtitles.\n\noverall_soundscape:\nRain."
    )
    refs = ["https://example.com/a.jpg", "https://example.com/scene.jpg"]
    audio = "data:audio/mpeg;base64,YWJj"
    args = dict(project=project, prompt=prompt, reference_image_urls=refs,
                audio_refs=[("林逸", audio)], first_frame_url=None, last_frame_url=None, duration=15,
                clip_id="clip", prompt_version=2, stage="已提交 ComfyUI")
    local = Row(id="local", workflow_json={
        "1": {"class_type": "MiniMaxH3AudioConditioningT8", "inputs": {}},
    }, field_map={})
    submit = AsyncMock(return_value=Row(id="child"))
    monkeypatch.setattr(comic, "create_task_run", submit)
    client = Row(enabled=True, protocol="openai", base_url=chenyu.BASE_URL,
                 request=AsyncMock(return_value={"id": "video-1"}))
    monkeypatch.setattr(comic, "get_ark_client", lambda k: client)
    handler = comic.ComicRenderEpisode()
    ctx = TaskContext(Row(), Row(user_id="u", result={}, payload={"ratio": "16:9"}), None)
    await handler._queue_comfy_video(ctx, workflow=local, **args)
    local_prompt = submit.await_args.kwargs["payload"]["prompt"]
    await handler._queue_comfy_video(ctx, workflow=t8_entry(), **args)
    submit.assert_awaited_once()
    client.request.assert_awaited_once()
    body = client.request.await_args.kwargs["json_body"]
    assert body["prompt"] == local_prompt == ctx.task.result["video_prompt"]
    assert body["resolution"] == "608P"
    assert "lips closed" in local_prompt and "怎么这么安静？" in local_prompt
    assert [item["url"] for item in body["inputs"]] == [*refs, audio]
    assert ctx.task.upstream_task_id == "video-1"
    assert ctx.task.result["provider_key"] == "chenyu-t8"
    assert "comfy_child_task_id" not in ctx.task.result
    assert ctx.task.result["clip_id"] == "clip" and ctx.task.result["prompt_version"] == 2


@pytest.mark.asyncio
async def test_t8_follows_episode_target_and_official_or_fast_mode(monkeypatch):
    entry = t8_entry()
    assert guess_scene(entry.upstream_model) == "video_generation"
    monkeypatch.setattr("app.services.model_catalog.resolve", AsyncMock(return_value=entry))
    monkeypatch.setattr(comic, "resolve_model_entry", AsyncMock(return_value=entry))
    project = Row(config_json={"episode_video_models": {"ep": entry.model_str}})
    ctx = TaskContext(None, Row(payload={}), None)
    assert await comic._official_h3_target(ctx, project, Row(id="ep"))
    assert await comic._clip_group_limit(ctx, project, Row(id="ep")) == 15
    assert await h3_precompile.u24_text_workflow(None, "u", project, "ep") is entry
    assert await h3_precompile.h3_text_workflow(None, "u", project, "ep") is None
    project.config_json["h3_prompt_mode"] = "fast"
    assert not await comic._official_h3_target(ctx, project, Row(id="ep"))
    assert await h3_precompile.h3_text_workflow(None, "u", project, "ep") is entry
    assert await h3_precompile.h3_text_workflow(None, "u", project, "other") is None


@pytest.mark.asyncio
async def test_canvas_t8_binds_labels_voices_and_separate_resolution(monkeypatch):
    entry = t8_entry()
    client = Row(provider_key=entry.provider_key, enabled=True, protocol="openai", base_url=chenyu.BASE_URL,
                 request=AsyncMock(return_value={"id": "video-2"}))
    pictures = ["https://example.com/face.jpg", "https://example.com/set.jpg"]
    voices = ["data:audio/mpeg;base64,YWJj", "data:audio/mpeg;base64,YWJk"]
    compiled = "Scene <Picture 2>, <Picture 1> speaks in <Audio 1>. Off-screen voice <Audio 2>."
    compiler = AsyncMock(return_value=compiled)
    monkeypatch.setattr(video, "pick_model", AsyncMock(return_value=entry))
    monkeypatch.setattr(video, "get_ark_client", lambda k: client)
    monkeypatch.setattr(video, "ref_urls", AsyncMock(return_value=pictures.copy()))
    monkeypatch.setattr(video, "_audio_inputs", lambda urls, **kw: urls)
    monkeypatch.setattr("app.services.model_catalog.resolve", AsyncMock(return_value=None))
    monkeypatch.setattr("app.services.production_prompts.compile_canvas_h3", compiler)
    actors = [{"name": "小李"}, {"name": "小王"}]
    payload = dict(prompt="小李问好，小王在画外回应。", model_str=entry.model_str, canvas_node_id="v",
                   resolution="1080p", chenyu_t8_resolution="672p", ref_asset_ids=["c", "s"],
                   ref_audio_urls=voices, canvas_voice_actors=actors, generate_audio=True,
                   canvas_reference_labels={"c": "小李", "s": "车站"})
    ctx = TaskContext(None, Row(payload=payload, result={}), None)
    await video.VideoGenerate()._run(ctx)
    assert compiler.await_args.kwargs["picture_names"] == {1: "小李", 2: "车站"}
    assert compiler.await_args.kwargs["voice_actors"] == actors
    assert compiler.await_args.kwargs["audio_count"] == 2
    body = client.request.await_args.kwargs["json_body"]
    assert body["prompt"] == ctx.task.result["h3_execution_prompt"] == compiled
    assert body["resolution"] == "672P" and ctx.task.result["resolution"] == "672p"
    assert [item["url"] for item in body["inputs"]] == [*pictures, *voices]


@pytest.mark.asyncio
async def test_t8_does_not_show_mock_english_preview(monkeypatch):
    from fastapi import HTTPException
    from app.api import generations
    from app.schemas import PromptPolishIn

    monkeypatch.setattr(generations, "resolve", AsyncMock(return_value=None))
    monkeypatch.setattr(generations, "get_ark_client", lambda *_: Row(enabled=False))
    body = PromptPolishIn(text="俯拍一只蓝色纸船", scene="video", target_model=t8_entry().model_str)
    with pytest.raises(HTTPException, match="请先配置可用的文本模型"):
        await generations.polish_prompt(body, Row(), Row())


@pytest.mark.asyncio
async def test_t8_authorizes_only_matching_content_route(monkeypatch):
    client = Row(base_url=chenyu.BASE_URL, protocol="openai", download=AsyncMock(return_value=b"video"),
                 _headers=lambda: {"Authorization": "Bearer test"})
    monkeypatch.setattr("app.services.tasks.handlers._shared.get_ark_client", lambda *args: client)
    monkeypatch.setattr("app.services.storage.save_bytes", lambda *a, **kw: (None, None))
    ctx = Row(task=Row(user_id="u", upstream_task_id="v", result={"model": chenyu.MODEL, "provider_key": "chenyu-t8"}))
    await download_to_local(ctx, chenyu.content_url("v"), ext=".mp4")
    client.download.assert_awaited_once_with(chenyu.content_url("v"), headers=client._headers())
    for url in ("https://media.chenyu.cn/r", chenyu.content_url("other")):
        await download_to_local(ctx, url, ext=".mp4")
        client.download.assert_awaited_with(url)


@pytest.mark.asyncio
async def test_missing_video_channel_never_switches_to_or_from_paid_t8(monkeypatch):
    from app.services import model_catalog

    def session(*entries):
        return Row(execute=AsyncMock(side_effect=[
            Row(scalar_one_or_none=lambda value=entry: value) for entry in entries
        ]))

    entry = t8_entry()
    scene = "video_generation"
    monkeypatch.setattr(model_catalog.providers, "usable_channel_keys", lambda: {entry.provider_key})
    assert await model_catalog.resolve(session(None, entry), "ms:muse-video", scene=scene) is None
    assert await model_catalog.resolve(session(entry), entry.model_str, scene=scene) is entry
    monkeypatch.setattr(model_catalog.providers, "usable_channel_keys", lambda: {"agnes"})
    assert await model_catalog.resolve(session(entry), entry.model_str, scene=scene) is None
    monkeypatch.setattr(model_catalog.providers, "usable_channel_keys", set)
    assert await model_catalog.resolve(session(entry), entry.model_str, scene=scene) is None
