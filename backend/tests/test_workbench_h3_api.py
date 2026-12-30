"""H3 工作台提交仅用内存分镜和模拟渠道请求。"""

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from app.models import ModelEntry, Project
from app.services import ark, storage
from app.services.tasks.handlers import comic
from test_clip_picture_review import render_context, shot


def api_entry(protocol="openai", model="new-video"):
    return ModelEntry(provider_key="example", upstream_model=model, scene="video_generation",
                      capabilities={"prompt_profile": "h3", "video_protocol": protocol, "video_version": "v2"},
                      specs={"duration": [5, 10, 15]})


@pytest.mark.parametrize("protocol,model,limit", [
    ("openai", "new-video", 8), ("openai", "new-flash", 5), ("media", "new-flash", 9), ("ark", "new-video", 9),
])
def test_api_picture_limit_follows_video_transport(monkeypatch, protocol, model, limit):
    client = SimpleNamespace(protocol="ark" if protocol == "ark" else "openai")
    monkeypatch.setattr(comic, "get_ark_client", lambda *_: client)
    monkeypatch.setattr(ark, "get_ark_client", lambda *_: client)
    assert comic.ComicRenderEpisode._comfy_reference_limit(api_entry(protocol, model)) == limit


def test_fifteen_second_h3_duration_inferred_from_provider(monkeypatch):
    entry = api_entry()
    entry.capabilities = {}
    entry.specs = {"duration": [5, 12]}
    client = SimpleNamespace(protocol="media")
    monkeypatch.setattr(ark, "get_ark_client", lambda *_: client)
    assert comic._video_duration(15, entry) == 15
    client.protocol = "openai"
    assert comic._video_duration(15, entry) == 12


@pytest.mark.asyncio
@pytest.mark.parametrize("retry,audio,opening,channel", [
    (False, False, True, "openai"), (True, True, True, "openai"), (False, True, False, "openai"),
    (False, False, True, "media"), (True, False, False, "media"),
    (True, False, True, "media-provider"),
    (True, True, False, "qingyu"), (False, True, True, "ark"),
])
async def test_h3_workbench_binds_official_prompt_to_actual_api_request(
        shot, monkeypatch, retry, audio, opening, channel):
    db, clip, frag, _ = shot
    protocol = {"qingyu": "openai", "media-provider": "media"}.get(channel, channel)
    entry = api_entry(protocol, "minimax-h3-720p" if channel == "qingyu" else "new-video")
    if channel == "media-provider":
        entry.capabilities = {"video_version": "v2"}
    (await db.get(Project, "p")).config_json = {"episode_video_models": {"e": entry.model_str}}
    clip.duration_sec = frag.duration_sec = 15
    clip.prompt = ("Scene：@车厢\nCharacters：@青禾\nObjects：@背包\nH3 Mode：T2VA\n"
                   "integrated_multimodal_description:\n[Shot 1] Slow push toward @青禾 on the train.")
    frag.character_asset_ids = ["green"]
    if opening:
        frag.first_frame_origin = "manual"
        frag.first_frame_url = "https://example.invalid/start.jpg"
    if retry:
        frag.video_url = "https://example.invalid/old.mp4"
    extra = "https://example.invalid/extra.jpg"
    frag.ref_image_urls = [extra]
    ctx = await render_context(db)
    base_url = "https://api.aigcqingyu.cn/v1" if channel == "qingyu" else "https://example.invalid/v1"
    client = SimpleNamespace(protocol="ark" if channel == "ark" else "openai", enabled=True, base_url=base_url,
                             request=AsyncMock(return_value={"id": "job", "code": 200, "data": {"task_id": "job"}}))
    monkeypatch.setattr(comic, "pick_model", AsyncMock(return_value=entry))
    if channel == "media-provider":
        client.protocol = "media"
    monkeypatch.setattr(comic, "get_ark_client", lambda key: client)
    monkeypatch.setattr(ark, "get_ark_client", lambda key: client)
    monkeypatch.setattr(comic, "_upstream_image", lambda url, **kwargs: url)
    monkeypatch.setattr(comic, "_ref_images", lambda *_: pytest.fail("H3 不应走普通模型的图片拼装"))
    monkeypatch.setattr(comic, "_synth_first_frame_gated", AsyncMock(side_effect=AssertionError("意外合成首帧")))
    monkeypatch.setattr(comic, "create_task_run", AsyncMock(side_effect=AssertionError("误发 ComfyUI")))
    voice = "data:audio/mpeg;base64,YWJj"
    audio_refs = AsyncMock(return_value=[("青禾", voice)] if audio else [])
    monkeypatch.setattr(comic, "_clip_audio_refs", audio_refs)
    await comic.ComicRenderEpisode()._run(ctx)
    client.request.assert_awaited_once()
    body = client.request.await_args.kwargs["json_body"]
    prompt = body["content"][0]["text"] if protocol == "ark" else body["prompt"]
    state = ctx.task.result
    assert state["video_prompt"] == prompt and state["h3_prompt_mode"] == "official"
    assert state["video_protocol"] == protocol and state["video_version"] == "v2"
    assert state["fragment_id" if retry else "clip_id"] == (frag.id if retry else clip.id)
    assert state["native_audio"] is audio and "comfy_child_task_id" not in state
    expected = [storage.absolute_url(url) for url in ("/coat.png", "/train.png", "/bag.png")] + [extra]
    if protocol == "media":
        audio_refs.assert_not_awaited()
        assert client.request.await_args.args[1] == "/media/generate"
        params = body["params"]
        assert params["duration"] == "15" and params["version"] == "v2"
        if opening:
            assert params["images"] == [frag.first_frame_url] and "<Picture 2>" not in prompt
            return
        assert params["image_url"] == expected
    elif protocol == "ark":
        assert client.request.await_args.args[1] == "/contents/generations/tasks"
        assert body["duration"] == 15
        assert [item["image_url"]["url"] for item in body["content"] if item["type"] == "image_url"] == [
            frag.first_frame_url, *expected]
        assert body["content"][-1]["audio_url"]["url"] == voice
    else:
        assert audio_refs.await_args.kwargs["public_samples"] is (channel == "qingyu")
        assert client.request.await_args.args[1] == "/videos"
        assert body["seconds"] == "15"
        assert body["images"] == ([frag.first_frame_url] if opening else []) + expected
        assert body.get("audios", []) == ([voice] if audio else [])
    assert ("<Audio 1>" in prompt) is audio
    assert f"Slow push toward <Picture {1 + opening}> on the train." in prompt
    assert f"<Picture {4 + opening}> 是用户附加参考图" in prompt
