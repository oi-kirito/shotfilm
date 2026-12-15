"""画布分镜接戏：上一段末帧必须是唯一首帧，声音参考要压短后内联。"""

import asyncio
import subprocess
from pathlib import Path
from types import SimpleNamespace

import pytest

from app.services import storage
from app.services.tasks.handlers import video as video_handler


def _generate_inputs(monkeypatch, payload: dict, refs=()) -> dict:
    task = SimpleNamespace(payload=payload, upstream_task_id=None, result=None)
    ctx = SimpleNamespace(
        task=task,
        param=lambda key, default=None: payload.get(key, default),
    )
    entry = SimpleNamespace(
        provider_key="test",
        upstream_model="test-video",
        capabilities={},
    )
    captured = {}

    async def fake_pick_model(_ctx, _scene):
        return entry

    async def fake_ref_urls(_ctx):
        return list(refs)

    async def fake_create_video_task(_client, **kwargs):
        captured.update(kwargs)
        return "upstream-1"

    monkeypatch.setattr(video_handler, "pick_model", fake_pick_model)
    monkeypatch.setattr(video_handler, "ref_urls", fake_ref_urls)
    monkeypatch.setattr(video_handler, "get_ark_client", lambda _provider: object())
    monkeypatch.setattr(video_handler, "create_video_task", fake_create_video_task)
    monkeypatch.setattr(
        video_handler.storage,
        "absolute_url",
        lambda value: f"http://local/{value.lstrip('/')}",
    )
    monkeypatch.setattr(
        video_handler.storage,
        "inline_image",
        lambda value: f"inline:{value}",
    )

    asyncio.run(video_handler.VideoGenerate()._run(ctx))
    return captured


def _generate_prompt(monkeypatch, payload: dict) -> str:
    return _generate_inputs(monkeypatch, payload)["prompt"]


def test_explicit_last_frame_is_inlined_separately_from_the_opening_image(monkeypatch):
    inputs = _generate_inputs(
        monkeypatch,
        {"prompt": "夜色降临", "image_role": "first_frame", "last_frame_url": "/static/end.jpg"},
        refs=["opening", "character"],
    )
    assert inputs["image_url"] == "opening"
    assert inputs["extra_ref_urls"] == ["character"]
    assert inputs["last_frame_url"] == "inline:http://local/static/end.jpg"
    assert video_handler.FRAME_CONTINUITY_RULE not in inputs["prompt"]


def test_explicit_last_frame_never_promotes_a_reference_to_first_frame(monkeypatch):
    inputs = _generate_inputs(
        monkeypatch,
        {"prompt": "雨停了", "image_role": "reference_image", "last_frame_url": "/static/end.jpg"},
        refs=["character"],
    )
    assert inputs["image_url"] is None
    assert inputs["extra_ref_urls"] == ["character"]
    assert inputs["last_frame_url"] == "inline:http://local/static/end.jpg"


def test_transition_and_explicit_ending_keep_both_frame_roles(monkeypatch):
    inputs = _generate_inputs(monkeypatch, {
        "prompt": "接着上一个镜头",
        "image_role": "reference_image",
        "first_frame_url": "/static/previous.jpg",
        "last_frame_url": "/static/end.jpg",
    })
    assert inputs["image_url"] == "inline:http://local/static/previous.jpg"
    assert inputs["image_role"] == "first_frame"
    assert inputs["last_frame_url"] == "inline:http://local/static/end.jpg"
    assert video_handler.FRAME_CONTINUITY_RULE in inputs["prompt"]


def test_transition_frame_does_not_fall_back_to_reference_images(monkeypatch) -> None:
    monkeypatch.setattr(
        video_handler.storage,
        "absolute_url",
        lambda value: f"http://local/{value.lstrip('/')}",
    )
    monkeypatch.setattr(
        video_handler.storage,
        "inline_image",
        lambda value: f"inline:{value}",
    )

    first_frame, extra_refs = video_handler._video_inputs(
        ["old-character.png", "old-scene.png"],
        "first_frame",
        "/static/generated/tail.jpg",
    )

    assert first_frame == "inline:http://local/static/generated/tail.jpg"
    assert extra_refs == []


def test_local_video_is_shrunk_into_an_audio_data_url(monkeypatch, tmp_path) -> None:
    source = tmp_path / "previous.mp4"
    source.write_bytes(b"video")
    sample_calls = []
    monkeypatch.setattr(
        video_handler.storage,
        "local_path",
        lambda value: source if value.startswith("/static/") else None,
    )

    def fake_voice_sample(path, *, seconds, start_seconds):
        sample_calls.append((path, seconds, start_seconds))
        return "data:audio/mpeg;base64,AAAA"

    monkeypatch.setattr(
        video_handler.storage,
        "voice_sample_data_url",
        fake_voice_sample,
    )

    assert video_handler._audio_inputs(["/static/generated/previous.mp4"]) == [
        "data:audio/mpeg;base64,AAAA"
    ]
    assert sample_calls == [(source, 2.0, None)]
    assert video_handler._audio_inputs(["https://cdn.example.com/a.mp3"]) == [
        "https://cdn.example.com/a.mp3"
    ]


def test_connected_song_uses_the_requested_clip_duration_and_start(
    monkeypatch, tmp_path
) -> None:
    source = tmp_path / "song.mp3"
    source.write_bytes(b"audio")
    sample_calls = []
    monkeypatch.setattr(
        video_handler.storage,
        "local_path",
        lambda value: source if value.startswith("/static/") else None,
    )

    def fake_voice_sample(path, *, seconds, start_seconds):
        sample_calls.append((path, seconds, start_seconds))
        return "data:audio/mpeg;base64,AAAA"

    monkeypatch.setattr(
        video_handler.storage,
        "voice_sample_data_url",
        fake_voice_sample,
    )

    assert video_handler._audio_inputs(
        ["/static/generated/song.mp3"],
        seconds=5,
        start_seconds=0,
    ) == ["data:audio/mpeg;base64,AAAA"]
    assert sample_calls == [(source, 5, 0)]


def test_singing_rule_contains_lyrics_and_requires_lip_sync() -> None:
    rule = video_handler.audio_mode_rules(
        "singing",
        lyrics="剑来风起云飞扬",
        music_style="东方仙侠古风男声",
    )

    assert "参考演唱同步" in video_handler.SINGING_REFERENCE_RULE
    assert "开口" in video_handler.SINGING_REFERENCE_RULE
    assert "剑来风起云飞扬" in rule
    assert "演唱" in rule


def test_dialogue_transition_does_not_get_singing_continuity_rule(monkeypatch) -> None:
    prompt = _generate_prompt(
        monkeypatch,
        {
            "prompt": "人物继续说话。",
            "generate_audio": True,
            "audio_mode": "dialogue",
            "first_frame_url": "/static/generated/tail.jpg",
        },
    )

    assert video_handler.FRAME_CONTINUITY_RULE in prompt
    assert video_handler.SINGING_CONTINUITY_RULE not in prompt


def test_singing_transition_has_highest_priority_continuity_rule(monkeypatch) -> None:
    prompt = _generate_prompt(
        monkeypatch,
        {
            "prompt": "换机位硬切到侧面近景，换景后重新构图。人物继续演唱。",
            "generate_audio": True,
            "audio_mode": "singing",
            "first_frame_url": "/static/generated/tail.jpg",
            "scene_change": True,
        },
    )

    assert prompt.endswith(video_handler.SINGING_CONTINUITY_RULE)
    assert prompt.index("换场：本镜是新场景") < prompt.index(
        video_handler.SINGING_CONTINUITY_RULE
    )
    assert "同一人物、同一服装、同一空间、同一主体尺度和同一机位" in prompt
    assert "覆盖提示词中一切切镜、换机位、换景" in prompt


def test_first_singing_segment_is_one_uninterrupted_shot(monkeypatch) -> None:
    prompt = _generate_prompt(
        monkeypatch,
        {
            "prompt": "镜头从远景推进，然后切到近景，最后渐隐。人物开始演唱。",
            "generate_audio": True,
            "audio_mode": "singing",
        },
    )

    assert prompt.endswith(video_handler.SINGING_SEGMENT_RULE)
    assert "一镜到底" in prompt
    assert "淡出或渐隐" in prompt


def test_voice_sample_starts_in_a_non_silent_middle_region(
    monkeypatch, tmp_path
) -> None:
    source = tmp_path / "previous.mp4"
    source.write_bytes(b"video")
    monkeypatch.setattr(
        storage,
        "speech_regions",
        lambda _path: [(0.0, 3.0), (3.5, 7.5)],
    )

    assert storage._voice_sample_start(
        source,
        duration=10.0,
        seconds=2.0,
    ) == pytest.approx(3.5)


def test_voice_sample_falls_back_to_middle_when_detection_fails(
    monkeypatch, tmp_path
) -> None:
    source = tmp_path / "previous.mp4"
    source.write_bytes(b"video")

    def failed_detection(_path):
        raise OSError("ffmpeg unavailable")

    monkeypatch.setattr(storage, "speech_regions", failed_detection)

    assert storage._voice_sample_start(
        source,
        duration=10.0,
        seconds=2.0,
    ) == pytest.approx(4.0)


def test_voice_sample_data_url_honors_start_seconds(monkeypatch, tmp_path) -> None:
    source = tmp_path / "previous.mp4"
    source.write_bytes(b"video")
    commands = []

    def fake_run(command, **_kwargs):
        commands.append(command)
        source_path = Path(command[-1])
        source_path.write_bytes(b"ID3")
        return SimpleNamespace(returncode=0, stderr="")

    monkeypatch.setattr(storage, "probe_audio", lambda _path: {"duration_sec": 10.0})
    monkeypatch.setattr(subprocess, "run", fake_run)

    result = storage.voice_sample_data_url(
        source,
        seconds=2.0,
        start_seconds=3.25,
    )

    assert result == "data:audio/mpeg;base64,SUQz"
    assert commands[0][commands[0].index("-ss") + 1] == "3.250"
    assert commands[0][commands[0].index("-t") + 1] == "2.00"
