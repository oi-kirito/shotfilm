from types import SimpleNamespace
import json

import pytest

from app.services import clip_qa
from app.services.ark.text import TextResult
from app.services.tasks.handlers import comic


def _member(index, body="", duration=5):
    return SimpleNamespace(index=index, body=body, duration_sec=duration)


def test_body_only_narration_stays_inside_its_own_shot():
    cues = comic._voice_cues(
        None, [_member(2, "旁白：门开了。"), _member(1, "△ 他安静地等候。")],
    )
    assert len(cues) == 1
    assert 5 <= cues[0]["start"] < cues[0]["end"] < 10
    assert cues[0]["end"] - cues[0]["start"] < 2


def test_partial_structured_script_does_not_drop_the_next_shots_narration():
    clip = SimpleNamespace(shots=[{"speech": [{
        "speaker": "甲", "text": "谁？", "start_sec": 0.5, "end_sec": 1.5,
    }]}])
    cues = comic._voice_cues(
        clip, [_member(1, "甲：谁？"), _member(2, "旁白：门外无人。")],
    )
    assert [(cue["speaker"], cue["text"]) for cue in cues] == [
        ("甲", "谁？"), ("", "门外无人。"),
    ]
    assert cues[0]["start"] == 0.5
    assert cues[1]["start"] >= 5


def test_fallback_narration_keeps_turn_pauses_and_the_end_reaction():
    cues = comic._voice_cues(None, [_member(1, "旁白：来了。\n旁白：又走了。")])
    assert cues[1]["start"] - cues[0]["end"] >= 0.19
    assert cues[-1]["end"] <= 4.7


def _shot(scene, names, **extra):
    return {
        "scene_name": scene,
        "character_states": [{"character_name": name, "state": "站立"} for name in names],
        **extra,
    }


def test_continuity_uses_previous_last_scene_and_current_first_scene():
    previous = SimpleNamespace(shots=[_shot("屋内", ["甲"]), _shot("庭院", ["乙"])])
    current = SimpleNamespace(shots=[_shot("庭院", ["乙"]), _shot("街道", ["甲"])])
    assert comic.can_reuse_previous_frame(current, previous)


def test_same_whole_clip_cast_does_not_hide_a_boundary_cast_change():
    previous = SimpleNamespace(shots=[_shot("庭院", ["甲"]), _shot("庭院", ["乙"])])
    current = SimpleNamespace(shots=[_shot("庭院", ["甲"]), _shot("庭院", ["乙"])])
    assert not comic.can_reuse_previous_frame(current, previous)


def test_same_place_at_different_times_cannot_reuse_the_old_lighting():
    previous = SimpleNamespace(shots=[_shot("庭院", ["甲"], scene_time="深夜")])
    current = SimpleNamespace(shots=[_shot("庭院", ["甲"], scene_time="清晨")])
    assert not comic.can_reuse_previous_frame(current, previous)


@pytest.mark.asyncio
async def test_explicit_time_jump_never_uses_an_old_scene_frame():
    clip = SimpleNamespace(index=2, shots=[_shot(
        "庭院", ["甲"], transition_type="time_jump", transition_reason="次日",
    )])
    assert await comic._prev_clip_scene_frame(None, None, clip) is None


def test_offscreen_people_do_not_force_the_next_shots_cast_to_change():
    previous = SimpleNamespace(shots=[_shot("庭院", ["甲"])])
    current = SimpleNamespace(shots=[_shot("庭院", ["甲"])])
    current.shots[0]["character_states"].append({
        "character_name": "乙", "state": "画外，仅声音",
    })
    assert comic.can_reuse_previous_frame(current, previous)


@pytest.mark.asyncio
@pytest.mark.parametrize("lightweight", [False, True])
async def test_scene_reference_is_sampled_inside_the_previous_final_shot(monkeypatch, tmp_path, lightweight):
    previous = SimpleNamespace(
        shots=[
            _shot("屋内", ["甲"], start_sec=0, end_sec=4),
            _shot("庭院", ["甲"], start_sec=4, end_sec=10),
        ],
        video_url="/old.mp4",
    )
    current = SimpleNamespace(index=2, episode_id="e", shots=[_shot("庭院", ["甲"])])
    if lightweight:
        previous.shots = [{"scene_name": "屋内", "duration": 8}, {"scene_name": "庭院", "duration": 2}]
    source = tmp_path / "old.mp4"
    source.write_bytes(b"video")
    sampled = []

    async def execute(*args):
        return SimpleNamespace(scalars=lambda: SimpleNamespace(first=lambda: previous))

    def grab(src, dest, **kwargs):
        sampled.append(kwargs)
        return True

    monkeypatch.setattr(comic.storage, "local_path", lambda _: source)
    monkeypatch.setattr(comic.storage, "user_dir", lambda _: tmp_path)
    monkeypatch.setattr(comic.storage, "grab_frame_at", grab)
    monkeypatch.setattr(comic.storage, "public_url", lambda _: "/scene.jpg")
    result = await comic._prev_clip_scene_frame(
        SimpleNamespace(execute=execute),
        SimpleNamespace(task=SimpleNamespace(user_id="u")), current,
    )
    assert result == "/scene.jpg"
    assert sampled == ([{"fraction": 0.9}] if lightweight else [{"at_sec": 7.0}])


def test_multi_shot_quality_spec_uses_timed_cast_and_camera_not_a_cast_union():
    shots = [
        _shot("屋内", ["甲"], start_sec=0, end_sec=5, shot_size="中景", camera_movement="固定"),
        _shot("屋内", ["乙"], start_sec=5, end_sec=10, shot_size="近景", camera_movement="缓慢推近"),
    ]
    spec = comic._qa_spec("对白", shots, None)
    assert "0.00-5.00秒" in spec
    assert "5.00-10.00秒" in spec
    assert "缓慢推近" in spec
    assert "中景" in spec and "近景" in spec
    assert "有且只有 2 个角色：甲、乙" not in spec
    assert "正反打" in spec


def test_single_shot_quality_spec_is_local_to_the_rendered_video():
    spec = comic._qa_spec("", [
        _shot("屋内", ["甲"], start_sec=10, end_sec=15, camera_movement="固定"),
    ], None)
    assert "0.00-5.00秒" in spec
    assert "10.00-15.00秒" not in spec


@pytest.mark.asyncio
async def test_quality_request_labels_reference_and_each_actual_frame_time(monkeypatch, tmp_path):
    frames = [tmp_path / f"frame{i}.jpg" for i in range(3)]
    for frame in frames:
        frame.write_bytes(b"image")
    content = []

    async def extract(*args):
        return frames

    async def chat(*args, **kwargs):
        content.extend(kwargs["messages"][0]["content"])
        return TextResult(json.dumps({key: True for key in clip_qa._KEYS}))

    monkeypatch.setattr(clip_qa, "_extract_frames", extract)
    monkeypatch.setattr(clip_qa, "ark_chat", chat)
    monkeypatch.setattr(clip_qa.storage, "probe_media", lambda _: {"duration_sec": 10})
    monkeypatch.setattr(clip_qa.storage, "motion_stats", lambda _: {})
    await clip_qa.check_clip(
        client=SimpleNamespace(enabled=True), model="m", video_path=tmp_path / "v.mp4",
        ref_image_url="/reference.jpg", out_dir=tmp_path,
    )
    texts = [item["text"] for item in content if item["type"] == "text"]
    assert any("提交参考首帧" in text for text in texts)
    for seconds in ("1.00秒", "5.00秒", "9.00秒"):
        assert any("成片抽帧" in text and seconds in text for text in texts)


@pytest.mark.asyncio
@pytest.mark.parametrize("performance_ok", [True, False, None])
async def test_low_motion_is_judged_against_the_planned_performance(
    monkeypatch, tmp_path, performance_ok,
):
    frames = [tmp_path / f"f{i}.jpg" for i in range(3)]
    for frame in frames:
        frame.write_bytes(b"image")
    requests = []

    async def extract(*args):
        return frames

    async def chat(*args, **kwargs):
        requests.append(kwargs["messages"][0]["content"])
        verdict = {key: True for key in clip_qa._KEYS}
        if performance_ok is not None:
            verdict["performance_ok"] = performance_ok
        return TextResult(json.dumps(verdict))

    monkeypatch.setattr(clip_qa, "_extract_frames", extract)
    monkeypatch.setattr(clip_qa, "ark_chat", chat)
    monkeypatch.setattr(clip_qa.storage, "probe_media", lambda _: {"duration_sec": 5})
    monkeypatch.setattr(clip_qa.storage, "motion_stats", lambda _: {
        "full": {"samples": 20, "avg": 1, "p75": 1},
        "center": {"samples": 20, "avg": 1, "p75": 1},
    })
    result = await clip_qa.check_clip(
        client=SimpleNamespace(enabled=True), model="m", video_path=tmp_path / "v.mp4",
        spec_text="倾听对方，眼神由怀疑转为动摇，不做大幅动作", out_dir=tmp_path,
    )
    assert len(requests) == 1
    assert any(
        "performance_ok" in item.get("text", "") for item in requests[0]
    )
    assert result.ok is (performance_ok is not False)
    assert result.verdict["motion_review"] == (
        "passed" if performance_ok is True else "failed" if performance_ok is False else "unverified"
    )
