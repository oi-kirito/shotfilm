"""视频请求体/路径必须跟渠道协议走。

背景：视频这条路以前把方舟的 `/contents/generations/tasks` 写死了，
Agnes（OpenAI Videos 兼容）上的视频模型一调就是 404 `Invalid URL`。
这里把协议分叉钉住，跟 test_ark_image_request.py 一个思路。

Agnes 的口径以后台渠道文档为准：
    建任务  POST /videos          （mode / seconds / size / aspect_ratio 平铺）
    查任务  GET  /agnesapi?video_id=&model_name=
"""

import asyncio

import pytest

from app.services.ark import ArkError
from app.services.ark.video import (
    _STATUS_MAP,
    _is_media,
    _is_openai,
    _media_resolution,
    _openai_poll_path,
    _openai_task_id,
    _openai_video_payload,
    create_video_task,
    poll_video_task,
)


class FakeClient:
    enabled = True
    protocol = "openai"

    def __init__(self, response=None):
        self.calls: list[tuple[str, str, dict | None]] = []
        self.response = response if response is not None else {"video_id": "video-1"}

    async def request(self, method, path, *, json_body=None, **kwargs):
        self.calls.append((method, path, json_body))
        return self.response


def _create(client, **kwargs):
    params = {
        "model": "agnes-video-2.5-flash",
        "prompt": "一只白猫",
        "duration": 5,
        "resolution": "720p",
    }
    params.update(kwargs)
    return asyncio.run(create_video_task(client, **params))


T8 = "minimax-h3-comfyui-max-10021"


def _t8_client(response=None):
    client = FakeClient(response)
    client.base_url = "https://api.chenyu.cn/v1"
    return client


def test_chenyu_t8_preserves_h3_prompt_duration_and_independent_media_order():
    from app.services.ark.video import _openai_ref_limit
    from app.services.model_catalog import entry_defaults

    client = _t8_client({"id": "job-1"})
    prompt = '镜头 1：<Picture 9> 中的人听见 <Audio 1>，保持闭口。'
    images = [f"https://example.com/{n}.jpg" for n in range(9)]
    audio = ["https://example.com/voice.wav", "https://example.com/b.mp3"]
    task_id = _create(client, model=T8, prompt=prompt, duration=15, ratio="9:16",
                      image_url=images[0], image_role="reference_image",
                      extra_ref_urls=images[1:], ref_audio_urls=audio)
    assert task_id == "job-1"
    assert client.calls == [("POST", "/videos", {
        "model": T8, "prompt": prompt, "duration": 15, "resolution": "768P", "ratio": "9:16",
        "generation_category": "reference_to_video", "prompt_expansion": "disabled",
        "inputs": [{"role": "reference_image", "index": i, "url": url}
                   for i, url in enumerate(images, 1)] + [
            {"role": "reference_audio", "index": i, "url": url}
            for i, url in enumerate(audio, 1)],
    })]
    assert _openai_ref_limit(T8) == 9
    defaults = entry_defaults("video_generation", T8, "T8")
    assert defaults["capabilities"]["prompt_profile"] == "h3"
    assert defaults["specs"]["duration"] == list(range(3, 16))
    assert defaults["specs"]["ref_mode"] == ["reference_image"]


def test_chenyu_t8_text_video_and_authenticated_content_route():
    client = _t8_client()
    _create(client, model=T8, resolution="480p", duration=3)
    body = client.calls[0][2]
    assert body["inputs"] == [] and body["generation_category"] == "text_to_video"
    assert body["duration"] == 3 and body["resolution"] == "480P"
    client.response = {"status": "completed"}
    result = asyncio.run(poll_video_task(client, "video-1", model=T8))
    assert client.calls[-1] == ("GET", "/videos/video-1", None)
    assert result.status == "succeeded"
    assert result.video_url == client.base_url + "/videos/video-1/content"


@pytest.mark.parametrize("kwargs", [
    {"ref_video_urls": ["https://example.com/clip.mp4"]},
    {"ref_audio_urls": ["https://example.com/one.wav"]},
    {"extra_ref_urls": [f"https://example.com/{i}.png" for i in range(10)]},
    {"last_frame_url": "https://example.com/b.png"},
    {"prompt": "主角是 <Picture 2>", "image_url": "https://example.com/a.png"},
    {"image_url": "http://127.0.0.1/static/abc.jpg"},
    {"ratio": "1:1"}, {"duration": 16}, {"duration": 2},
])
def test_chenyu_t8_rejects_invalid_or_missing_inputs_before_billing(kwargs):
    client = _t8_client()
    with pytest.raises(ArkError, match="晨羽"):
        _create(client, model=T8, **kwargs)
    assert client.calls == []


def test_chenyu_t8_does_not_fall_back_to_another_provider():
    client = FakeClient()
    client.base_url = "https://api.other.example/v1"
    with pytest.raises(ArkError, match="晨羽"):
        _create(client, model=T8)
    with pytest.raises(ArkError, match="晨羽"):
        asyncio.run(poll_video_task(client, "video-1", model=T8))
    assert not client.calls


def test_openai_text_mode_posts_documented_fields():
    client = FakeClient()
    task_id = _create(client, ratio="16:9")
    method, path, body = client.calls[0]
    assert (method, path) == ("POST", "/videos")
    assert body["model"] == "agnes-video-2.5-flash"
    assert body["prompt"] == "一只白猫"
    assert body["mode"] == "text"
    assert body["seconds"] == "5"
    assert body["size"] == "720P"
    assert body["aspect_ratio"] == "16:9"
    # 方舟专有字段、旧字段名都不能带过去
    assert "content" not in body
    assert "duration" not in body
    assert "resolution" not in body
    assert "watermark" not in body
    assert task_id == "video-1"


@pytest.mark.parametrize("protocol", ["ark", "openai", "media", "muse2api"])
def test_seedance_profile_preserves_dialogue_once_across_video_transports(protocol):
    from app.services.tasks.handlers.comic import _assemble_video_prompt
    from app.services.video_prompt_profiles import SEEDANCE

    speech = "阿七：我回来了。"
    prompt = _assemble_video_prompt(
        SEEDANCE, doc_prompt=f"阿七开门。\n##### 台词\n- [对白] {speech}\n",
        fallback_prompt="", shots=[], base_settings=None, project=None,
        speech=speech, dialogue=[{"who": "阿七", "text": "我回来了。"}], has_vo=False,
    )
    assert speech not in prompt
    client = FakeClient(response={"id": "v1", "code": 200, "data": {"task_id": "v1"}})
    client.protocol = protocol
    _create(client, protocol=protocol, prompt=prompt, speech=speech, generate_audio=True)
    body = client.calls[0][2]
    if protocol == "ark":
        assert body["generate_audio"] is True
        assert body["content"][0]["text"] == prompt
        assert body["content"][1]["text"].count(speech) == 1
    else:
        assert body["prompt"].startswith(prompt)
        assert body["prompt"].count(speech) == 1
        assert "generate_audio" not in body


def test_openai_does_not_repeat_dialogue_already_in_the_prompt():
    client = FakeClient()
    _create(client, prompt="阿七开门。阿七：我回来了。", speech="阿七：我回来了。", generate_audio=True)
    assert client.calls[0][2]["prompt"] == "阿七开门。阿七：我回来了。"


def test_openai_flash_forces_720p_and_caps_seconds():
    client = FakeClient()
    _create(client, resolution="1080p", duration=30)
    body = client.calls[0][2]
    assert body["size"] == "720P"
    assert body["seconds"] == "12"


def test_openai_single_first_frame_uses_keyframe_mode():
    client = FakeClient()
    _create(client, image_url="https://cdn/a.png", image_role="first_frame")
    body = client.calls[0][2]
    assert body["mode"] == "keyframe"
    assert body["first_frame"] == "https://cdn/a.png"
    assert "images" not in body


def test_openai_single_last_frame_uses_last_frame_field():
    client = FakeClient()
    _create(client, image_url="https://cdn/z.png", image_role="last_frame")
    body = client.calls[0][2]
    assert body["mode"] == "keyframe"
    assert body["last_frame"] == "https://cdn/z.png"
    assert "first_frame" not in body


def test_openai_explicit_last_frame_uses_only_keyframe():
    client = FakeClient()
    _create(client, image_role="reference_image", last_frame_url="end.jpg")
    body = client.calls[0][2]
    assert body["mode"] == "keyframe"
    assert body["last_frame"] == "end.jpg"
    assert "first_frame" not in body and "images" not in body


@pytest.mark.parametrize("options", [
    {"image_url": "start.jpg"},
    {"extra_ref_urls": ["ref.jpg"]},
    {"ref_audio_urls": ["voice.mp3"]},
    {"ref_video_urls": ["clip.mp4"]},
    {"protocol": "media"},
    {"protocol": "muse2api"},
])
def test_unsupported_last_frame_combinations_fail_before_submission(options):
    client = FakeClient()
    with pytest.raises(ArkError, match="尾帧") as error:
        _create(client, last_frame_url="end.jpg", **options)
    assert error.value.status_code == 400
    assert client.calls == []


@pytest.mark.parametrize("channel", ["muse2api", "media", "unknown"])
def test_unsupported_channel_rejects_last_frame_before_submission(channel):
    client = FakeClient()
    client.protocol = channel
    with pytest.raises(ArkError, match="尾帧"):
        _create(client, last_frame_url="end.jpg")
    assert client.calls == []


def test_ark_assigns_opening_ending_and_reference_roles_separately():
    client = FakeClient(response={"id": "task-ark"})
    client.protocol = "ark"
    _create(client, image_url="start.jpg", last_frame_url="end.jpg", extra_ref_urls=["ref.jpg"])
    body = client.calls[0][2]
    assert [(item["role"], item["image_url"]["url"]) for item in body["content"][1:]] == [
        ("first_frame", "start.jpg"),
        ("last_frame", "end.jpg"),
        ("reference_image", "ref.jpg"),
    ]


def test_openai_reference_images_use_images_field_and_cap_at_five():
    client = FakeClient()
    _create(
        client,
        image_role="reference_image",
        extra_ref_urls=["u1", "u2", "u3", "u4", "u5", "u6"],
    )
    body = client.calls[0][2]
    assert body["mode"] == "reference"
    assert body["images"] == ["u1", "u2", "u3", "u4", "u5"]
    assert "first_frame" not in body


def test_ark_channel_passes_the_configured_thirty_second_duration():
    client = FakeClient(response={"id": "task-ark"})
    client.protocol = "ark"
    _create(client, model="doubao-seedance-2-5", duration=30)
    assert client.calls[0][2]["duration"] == 30


def test_ark_channel_keeps_the_seedance_endpoint():
    client = FakeClient(response={"id": "task-ark"})
    client.protocol = "ark"
    task_id = asyncio.run(
        create_video_task(client, model="doubao-seedance-2-5", prompt="p", duration=5)
    )
    method, path, body = client.calls[0]
    assert (method, path) == ("POST", "/contents/generations/tasks")
    assert body["content"] == [{"type": "text", "text": "p"}]
    assert body["duration"] == 5
    assert task_id == "task-ark"


def test_same_continuity_frame_is_sent_across_agnes_seedance_and_h3():
    """同一链切模型时，三个协议都收到完全相同的上一段末帧作为首帧。"""
    anchor = "data:image/jpeg;base64,CONTINUITY"

    agnes = FakeClient()
    _create(
        agnes,
        image_url=anchor,
        image_role="first_frame",
    )
    agnes_body = agnes.calls[0][2]
    assert agnes_body["mode"] == "keyframe"
    assert agnes_body["first_frame"] == anchor

    seedance = FakeClient(response={"id": "task-ark"})
    seedance.protocol = "ark"
    _create(
        seedance,
        model="doubao-seedance-2-5",
        image_url=anchor,
        image_role="first_frame",
    )
    seedance_content = seedance.calls[0][2]["content"]
    seedance_image = next(item for item in seedance_content if item["type"] == "image_url")
    assert seedance_image["image_url"]["url"] == anchor
    assert seedance_image["role"] == "first_frame"

    h3 = FakeClient(response={"code": 200, "data": {"task_id": "task-h3"}})
    _create(
        h3,
        model="minimax-h3",
        protocol="media",
        image_url=anchor,
        image_role="first_frame",
    )
    h3_params = h3.calls[0][2]["params"]
    assert h3_params["mode"] == "shouweizhen"
    assert h3_params["images"] == [anchor]


def test_qingyu_h3_keeps_15_seconds_and_polls_video_endpoint():
    client = FakeClient()
    client.base_url = "https://api.aigcqingyu.cn/v1"
    audio = "https://shotfilm.example/voice_samples/female_warm.mp3"
    _create(client, model="minimax-h3-720p", duration=15, ref_audio_urls=[audio])
    assert client.calls[0][2]["seconds"] == "15"
    assert client.calls[0][2]["audios"] == [audio]
    client.response = {"data": {"status": "completed", "url": "https://cdn.example/video.mp4"}}
    result = asyncio.run(poll_video_task(client, "video-1", model="minimax-h3-720p"))
    assert client.calls[1][:2] == ("GET", "/videos/video-1")
    assert result.status == "succeeded"
    assert result.video_url == "https://cdn.example/video.mp4"


def test_openai_poll_queries_agnesapi_with_model_name():
    client = FakeClient(
        response={
            "status": "completed",
            "progress": 100,
            "url": "https://cdn/v.mp4",
        }
    )
    status = asyncio.run(
        poll_video_task(client, "video-1", model="agnes-video-2.5-flash")
    )
    assert client.calls[0] == (
        "GET",
        "/agnesapi?video_id=video-1&model_name=agnes-video-2.5-flash",
        None,
    )
    assert status.status == "succeeded"
    assert status.video_url == "https://cdn/v.mp4"


def test_openai_poll_reports_upstream_failure_message():
    client = FakeClient(
        response={"status": "failed", "error": {"message": "审核没通过"}}
    )
    status = asyncio.run(poll_video_task(client, "video-1"))
    assert status.status == "failed"
    assert status.error == "审核没通过"


def test_openai_poll_uses_nested_video_status_and_progress_over_envelope():
    client = FakeClient(response={"status": "success", "data": {"state": "queued", "progress": 3}})
    status = asyncio.run(poll_video_task(client, "v1"))
    assert status.status == "pending" and not status.finished
    assert status.raw["progress"] == 3
    assert status.raw["status"] == "queued"

    client.response = {
        "url": "https://gateway/status/v1",
        "data": {"status": "completed", "outputs": [{"url": "https://cdn/v.mp4"}]},
    }
    status = asyncio.run(poll_video_task(client, "v1"))
    assert status.finished and status.video_url == "https://cdn/v.mp4"


def test_openai_poll_keeps_outer_status_when_data_only_contains_result():
    client = FakeClient(response={"status": "completed", "data": {"video_url": "https://cdn/v.mp4"}})
    status = asyncio.run(poll_video_task(client, "v1"))
    assert status.finished and status.video_url == "https://cdn/v.mp4"


def test_openai_poll_reports_wrapped_failure_instead_of_waiting():
    client = FakeClient(response={"data": {"status": "failed", "message": "参考图过大"}})
    status = asyncio.run(poll_video_task(client, "v1"))
    assert status.finished and status.status == "failed"
    assert status.error == "参考图过大"


@pytest.mark.parametrize("protocol", ["openai", "ark", "media", "muse2api"])
def test_cancelled_video_is_terminal_across_protocols(protocol):
    client = FakeClient(response={"status": " CANCELLED "})
    client.protocol = protocol
    status = asyncio.run(poll_video_task(client, "v1", protocol=protocol))
    assert status.finished and status.status == "canceled"


def test_openai_poll_path_omits_model_name_when_absent():
    assert _openai_poll_path("video-1", None) == "/agnesapi?video_id=video-1"


def test_ark_poll_keeps_querying_the_seedance_endpoint():
    client = FakeClient(response={"status": "succeeded", "content": {"video_url": "u"}})
    client.protocol = "ark"
    status = asyncio.run(poll_video_task(client, "task-9"))
    assert client.calls[0][:2] == ("GET", "/contents/generations/tasks/task-9")
    assert status.status == "succeeded"
    assert status.video_url == "u"


@pytest.mark.parametrize(
    "raw,expected",
    [
        ({"video_id": "v0"}, "v0"),
        ({"video_id": "v1", "data": {"id": "internal"}}, "v1"),
        ({"id": "request", "data": {"task_id": "t1"}}, "t1"),
        ({"id": "a"}, "a"),
        ({"task_id": "b"}, "b"),
        ({"data": {"video_id": "c"}}, "c"),
        ({"data": {"task_id": "d"}}, "d"),
        ({"data": "e"}, "e"),
    ],
)
def test_openai_task_id_prefers_video_id(raw, expected):
    assert _openai_task_id(raw) == expected


def test_protocol_flag_defaults_to_ark_when_missing():
    class Bare:
        enabled = True

    assert _is_openai(Bare()) is False
    assert _openai_video_payload({"data": {"status": "x"}}) == {"status": "x"}


class DisabledClient:
    enabled = False
    protocol = "openai"

    def offline_reason(self):
        return "没有可用的 API Key"

    def offline_fix(self):
        return "请检查视频渠道配置"


def test_disabled_video_client_fails_instead_of_creating_mock_task():
    with pytest.raises(ArkError, match="没有可用的 API Key"):
        _create(DisabledClient())


def test_disabled_video_client_fails_instead_of_polling_mock_video():
    with pytest.raises(ArkError, match="请检查视频渠道配置"):
        asyncio.run(poll_video_task(DisabledClient(), "video-1"))


def test_status_map_covers_openai_vocabulary():
    assert _STATUS_MAP["completed"] == "succeeded"
    assert _STATUS_MAP["pending"] == "pending"
    assert _STATUS_MAP["in_progress"] == "running"


# --------------------------------------------------------------- 本站媒体协议
# 聚合站（lk888 / 1k888 这类）的视频接口：POST /media/generate 建任务（{code,msg,data} 信封，
# HTTP 恒 200）、GET /media/status?task_id= 轮询（平铺对象）。
def test_media_protocol_posts_platform_endpoint():
    client = FakeClient(
        response={"code": 200, "msg": "任务创建成功", "data": {"task_id": 12345}}
    )
    task_id = _create(
        client,
        protocol="media",
        image_url="data:image/png;base64,AAA",
        duration=3,
        resolution="720p",
        ratio="16:9",
        video_version="Mini",
    )
    method, path, body = client.calls[0]
    assert (method, path) == ("POST", "/media/generate")
    assert body["prompt"] == "一只白猫"
    params = body["params"]
    # 这个协议只认 768P/1080P/2K/4K，内部 720p 要兑成 768P；时长下限是 4 秒
    # 修正：云云这条 media 端点只认 480p / 720p / 1080p（实测报文原话），
    # 标准档原样透传；长时下限是 4 秒。
    assert params["resolution"] == "720P"
    assert params["duration"] == "4"
    assert params["aspect_ratio"] == "16:9"
    assert params["version"] == "Mini"
    # 有首帧就走首尾帧模式，且复数参数必须传数组（文档明确）
    assert params["mode"] == "shouweizhen"
    assert params["images"] == ["data:image/png;base64,AAA"]
    # 方舟 / OpenAI 那套字段一个都不许带
    assert "content" not in body and "seconds" not in body and "size" not in body
    assert task_id == "12345"


def test_media_protocol_without_frame_stays_text_to_video():
    client = FakeClient(response={"code": 200, "data": {"task_id": 1}})
    _create(client, protocol="media", duration=8, resolution="1080P")
    params = client.calls[0][2]["params"]
    assert "mode" not in params and "images" not in params
    assert params["duration"] == "8"
    assert params["resolution"] == "1080P"


def test_media_protocol_accepts_numeric_zero_success_code():
    client = FakeClient(response={"code": 0, "data": {"task_id": "video-1"}})
    assert _create(client, protocol="media") == "video-1"
    assert len(client.calls) == 1


def test_media_protocol_surfaces_error_envelope():
    client = FakeClient(response={"code": 400, "msg": "请求参数有误"})
    with pytest.raises(ArkError) as exc:
        _create(client, protocol="media")
    assert "请求参数有误" in str(exc.value)


def test_media_poll_reads_flat_status():
    client = FakeClient(
        response={
            "state": "success",
            "is_final": True,
            "result_url": "https://cdn.example.com/a.mp4",
        }
    )
    status = asyncio.run(poll_video_task(client, "12345", protocol="media"))
    assert status.status == "succeeded"
    assert status.video_url == "https://cdn.example.com/a.mp4"
    method, path, _body = client.calls[0]
    assert method == "GET"
    assert path == "/media/status?task_id=12345"


def test_media_first_frame_wins_over_reference_images():
    """切换模型时，上一段末帧必须优先作为首帧，不能被定妆图降成普通参考。"""
    client = FakeClient(response={"code": 200, "data": {"task_id": 7}})
    _create(
        client,
        protocol="media",
        image_url="[composed first frame]",
        extra_ref_urls=["[ref a]", "[ref b]"],
    )
    params = client.calls[0][2]["params"]
    assert params["mode"] == "shouweizhen"
    assert params["images"] == ["[composed first frame]"]
    # 参考生与首尾帧互斥；接戏优先时不能悄悄切回参考生。
    assert "image_url" not in params


def test_media_without_first_frame_sends_custom_refs():
    """没有接戏锚点时才走参考生（cankaosheng），图放 `image_url` 数组。"""
    client = FakeClient(response={"code": 200, "data": {"task_id": 7}})
    _create(
        client,
        protocol="media",
        extra_ref_urls=["[ref a]", "[ref b]"],
    )
    params = client.calls[0][2]["params"]
    assert params["mode"] == "cankaosheng"
    assert params["image_url"] == ["[ref a]", "[ref b]"]
    assert "images" not in params


def test_media_reference_mode_caps_at_nine_images():
    client = FakeClient(response={"code": 200, "data": {"task_id": 7}})
    _create(client, protocol="media", extra_ref_urls=[f"r{i}" for i in range(12)])
    params = client.calls[0][2]["params"]
    assert len(params["image_url"]) == 9


def test_media_helpers():
    assert _is_media("media") is True and _is_media("Media ") is True
    assert _is_media("openai") is False and _is_media(None) is False
    # 标准档原样透传（云云这条端点只认 480p / 720p / 1080p）；旧口径继续按原样送。
    assert _media_resolution("720p") == "720P"
    assert _media_resolution("480p") == "480P"
    assert _media_resolution("1080p") == "1080P"
    assert _media_resolution("2K") == "2K"
def test_openai_audio_reference_uses_reference_mode_and_keeps_images():
    client = FakeClient()
    _create(
        client,
        image_url="u0",
        extra_ref_urls=["u1"],
        ref_audio_urls=["a1", "a2", "a3", "a4"],
    )
    body = client.calls[0][2]
    assert body["mode"] == "reference"
    assert body["images"] == ["u0", "u1"]
    assert body["audios"] == ["a1", "a2", "a3"]
    assert "first_frame" not in body
