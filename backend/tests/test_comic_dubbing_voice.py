"""角色原生声音与旁白字幕的边界。"""

from __future__ import annotations

import asyncio
from types import SimpleNamespace

import pytest

import app.services.tasks.handlers.comic as comic
from app.services.tasks.handlers.comic import (
    _audio_reference_block,
    _attach_narration_subtitles,
    _cue_window,
    _dialogue_slots,
    _narration_cues,
    _shot_local_voice_cues,
    _voice_cues,
    _voice_sample_path,
    _usable_voice,
    _voiceover_voice,
)


class _Rows:
    def __init__(self, rows):
        self._rows = rows

    def all(self):
        return self._rows


class _Result:
    def __init__(self, rows):
        self._rows = rows

    def scalars(self):
        return _Rows(self._rows)

    def scalar_one_or_none(self):
        return self._rows[0] if self._rows else None


class _Session:
    def __init__(self, *results):
        self._results = list(results)
        self.statements = []

    async def execute(self, stmt):
        self.statements.append(stmt)
        return _Result(self._results.pop(0))


def _asset(name: str, voice: str):
    return SimpleNamespace(
        name=name,
        voice_key=voice,
        description="",
    )


def test_voiceover_voice_uses_the_speaking_characters_asset_voice():
    session = _Session([_asset("老兵", "male_deep"), _asset("陆青", "male_young")], [])
    assert asyncio.run(_voiceover_voice(session, "project-1", "老兵")) == "male_deep"


def test_voiceover_voice_falls_back_to_the_protagonist_voice_for_plain_narration():
    session = _Session(
        [_asset("老兵", "male_deep"), _asset("陆青", "male_young")],
        [SimpleNamespace(config_json={})],
        [SimpleNamespace(content_json={"characters": [{"name": "陆青", "role": "主角"}]})],
    )
    assert asyncio.run(_voiceover_voice(session, "project-1", "")) == "male_young"


def test_voiceover_voice_uses_the_project_narrator_voice_when_configured():
    session = _Session(
        [_asset("罗妮耶", "pack_0843")],
        [SimpleNamespace(config_json={"narrator_voice_key": "pack_0112"})],
    )
    assert asyncio.run(_voiceover_voice(session, "project-1", "")) == "pack_0112"


def test_usable_voice_keeps_a_registered_pack_clone(monkeypatch):
    monkeypatch.setitem(comic.VOICE_CLONES, "pack_0843", "speech:clone")
    assert _usable_voice(_asset("罗妮耶", "pack_0843")) == "pack_0843"


def test_voice_cues_treats_narration_names_as_off_screen_voiceover():
    clip = SimpleNamespace(
        shots=[
            {
                "speech": [
                    {"speaker": "陆青", "text": "开门。", "start_sec": 0.3, "end_sec": 2.0},
                    {
                        "speaker": "旁白",
                        "text": "风雪压住了城门。",
                        "speech_type": "dialogue",
                        "start_sec": 2.0,
                        "end_sec": 4.0,
                    },
                ]
            }
        ]
    )
    cues = _voice_cues(clip, [])
    assert cues[0]["speaker"] == "陆青"
    assert cues[1]["speaker"] == ""


def test_dialogue_slots_are_selected_by_length_but_played_in_time_order():
    regions = [(3.0, 4.0), (0.2, 3.0), (0.1, 0.4)]
    assert _dialogue_slots(regions, 2) == [(0.2, 3.0), (3.0, 4.0)]
def test_short_detected_speech_region_falls_back_to_the_authored_window():
    cue = {
        "text": "这句话需要两秒多才念得完，不能被塞进一个很短的误检窗口。",
        "start": 0.3,
        "end": 5.0,
    }
    assert _cue_window(cue, (1.8, 3.1)) == (0.3, 5.0)


def test_detected_speech_region_is_kept_when_it_fits_the_line():
    cue = {"text": "开门。", "start": 0.3, "end": 3.0}
    assert _cue_window(cue, (0.8, 2.6)) == (0.8, 2.6)
def test_audio_reference_block_names_each_speaker_and_requires_native_generation():
    block = _audio_reference_block([("沈砚", "data:a1"), ("胡德", "data:a2")])
    assert "<Audio 1> = 沈砚" in block
    assert "<Audio 2> = 胡德" in block
    assert "声音与口型来自同一次生成" in block
    assert "心声" in block and "闭口" in block and "不出字幕" in block


def test_voice_sample_path_resolves_pack_and_builtin_samples():
    assert _voice_sample_path("male_young").name == "male_young.mp3"
    assert _voice_sample_path("pack_0011").name == "pack_0011.mp3"
    assert _voice_sample_path("missing") is None


def test_voice_sample_works_when_frontend_and_uploads_are_separate(monkeypatch, tmp_path):
    dist = tmp_path / "release" / "web"
    sample = dist / "voice_samples" / "pack" / "pack_test.mp3"
    sample.parent.mkdir(parents=True)
    sample.write_bytes(b"ID3")
    (dist / "outside.mp3").write_bytes(b"other")
    monkeypatch.setattr(comic.storage, "get_settings", lambda: SimpleNamespace(
        static_dir=tmp_path / "uploads", frontend_dist=dist,
        voice_sample_public_base_url="https://media.example.com/",
    ))
    assert _voice_sample_path("pack_test") == sample
    assert comic.storage.public_voice_sample_url(sample) == "https://media.example.com/voice_samples/pack/pack_test.mp3"
    assert _voice_sample_path("../outside") is None
    with pytest.raises(ValueError):
        comic.storage.public_voice_sample_url(dist / "outside.mp3")


def test_native_voice_keeps_the_selected_pack_sample(monkeypatch):
    """配音接口不支持 pack_XXXX，不代表视频模型的音频参考也不能用。

    原生链路必须优先拿角色资产上真正选中的音色样本，不能被 `_usable_voice()`
    静默换成内置音色。
    """
    monkeypatch.setattr(
        comic,
        "_voice_sample_path",
        lambda key: SimpleNamespace(name=f"{key}.mp3") if key else None,
    )
    sample = comic._native_voice_sample(_asset("胡德", "pack_0012"))
    assert sample.name == "pack_0012.mp3"


def test_still_narration_burns_only_local_narration_subtitles(monkeypatch, tmp_path):
    """纯旁白静帧镜只烧本镜画外旁白，不再合成重复旁白语音。"""
    still = tmp_path / "still.png"
    still.write_bytes(b"png")
    captured = {}

    async def _fragment_clip_and_shot(session, fragment):
        shot = {
            "start_sec": 10.0,
            "end_sec": 14.0,
            "speech": [
                {"speaker": "陆青", "text": "开门。", "start_sec": 10.2, "end_sec": 11.0},
                {"speaker": "旁白", "text": "风雪压住了城门。", "start_sec": 11.2, "end_sec": 13.0},
            ],
        }
        return None, [fragment], shot

    def _still_video(still_path, out, **kwargs):
        captured["still"] = (still_path, out, kwargs)
        return True

    def _burn_subtitles(video, cues, dest):
        captured["subs"] = (video, cues, dest)
        return True

    async def _in_thread(fn, *args, **kwargs):
        return fn(*args, **kwargs)

    monkeypatch.setattr(comic, "_fragment_clip_and_shot", _fragment_clip_and_shot)
    monkeypatch.setattr(comic, "_in_thread", _in_thread)
    monkeypatch.setattr(comic.storage, "local_path", lambda url: still)
    monkeypatch.setattr(comic.storage, "user_dir", lambda user_id: tmp_path)
    monkeypatch.setattr(comic.storage, "still_video", _still_video)
    monkeypatch.setattr(comic.storage, "burn_subtitles", _burn_subtitles)
    monkeypatch.setattr(comic.storage, "public_url", lambda path: "/still.mp4")

    ctx = SimpleNamespace(
        task=SimpleNamespace(user_id="user-1"), param=lambda key, default=None: default
    )
    fragment = SimpleNamespace(
        first_frame_url="/still.png",
        body="旁白（VO）：风雪压住了城门。",
        duration_sec=4.0,
    )
    asyncio.run(
        comic.render_still_shot(
            ctx,
            _Session(),
            SimpleNamespace(id="project-1", config_json={"aspect_ratio": "16:9"}),
            fragment,
        )
    )

    assert captured["still"][0] == still
    assert captured["still"][2] == {"seconds": 4.0, "size": (1280, 720)}
    subs = captured["subs"][1]
    assert [(c["speaker"], c["text"]) for c in subs] == [
        ("", "风雪压住了城门。")
    ]
    assert subs[0]["start"] == pytest.approx(1.2)
    assert subs[0]["end"] == pytest.approx(3.0)


def test_shot_local_voice_cues_clamps_to_the_shot_window():
    shot = {
        "start_sec": 5.0,
        "end_sec": 8.0,
        "speech": [
            {"speaker": "旁白", "text": "前半句", "start_sec": 4.5, "end_sec": 6.0},
            {"speaker": "旁白", "text": "越界句", "start_sec": 7.5, "end_sec": 9.0},
        ],
    }
    cues = _narration_cues(_shot_local_voice_cues(shot))
    assert [(c["start"], c["end"]) for c in cues] == [(0.0, 1.0), (2.5, 3.0)]


def test_subtitle_failure_keeps_the_original_video(monkeypatch, tmp_path):
    video = tmp_path / "shot.mp4"
    video.write_bytes(b"video")

    async def _in_thread(fn, *args, **kwargs):
        return False

    monkeypatch.setattr(comic, "_in_thread", _in_thread)
    shot = {
        "start_sec": 0.0,
        "end_sec": 4.0,
        "speech": [
            {"speaker": "旁白", "text": "旁白", "start_sec": 0.5, "end_sec": 2.0}
        ],
    }
    path, url = asyncio.run(
        _attach_narration_subtitles(video, "/shot.mp4", shot=shot)
    )
    assert (path, url) == (video, "/shot.mp4")
