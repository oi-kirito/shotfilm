import json
from types import SimpleNamespace

import pytest

from app.services import clip_qa
from app.services.ark.text import TextResult
from app.services.clip_prompt import continuity_issues
from app.services.tasks.handlers import comic


def _state(name="甲", **facts):
    return {"characters": [{"character_name": name, **facts}]}


@pytest.mark.parametrize("note", [
    "空手，支撑地面", "空手，抬起至胸前", "空手, 支撑地面",
    "空手；垂在身侧", "空手; 抬起至胸前", "空手（支撑地面）",
    "空手(抬起至胸前)", " 空手 ，支撑地面 ",
])
@pytest.mark.parametrize("reverse", [False, True])
def test_empty_hand_pose_annotations_do_not_change_the_held_prop(note, reverse):
    before, after = ("空手", note) if reverse else (note, "空手")
    previous = {"end_state": _state(left_hand=before, right_hand=before)}
    current = {"start_state": _state(left_hand=after, right_hand=after)}
    assert continuity_issues([current], [previous]) == []
    assert previous["end_state"]["characters"][0]["left_hand"] == before
    assert current["start_state"]["characters"][0]["right_hand"] == after


@pytest.mark.parametrize("held", ["血字纸", "乌黑药丸", "空手套", "血字纸，展开"])
@pytest.mark.parametrize("reverse", [False, True])
def test_hand_pose_normalization_still_rejects_actual_prop_changes(held, reverse):
    before, after = ("空手，支撑地面", held) if reverse else (held, "空手，支撑地面")
    assert any("左手持物" in issue for issue in continuity_issues(
        [{"start_state": _state(left_hand=after)}],
        [{"end_state": _state(left_hand=before)}],
    ))


def test_character_keeps_physical_facts_across_an_offscreen_reaction_shot():
    shots = [
        {"end_state": _state(right_hand="剑", costume="黑衣")},
        {"start_state": _state("乙", right_hand="空手"),
         "end_state": _state("乙", right_hand="空手")},
        {"start_state": _state(right_hand="空手", costume="白衣")},
    ]
    issues = continuity_issues(shots)
    assert any("右手持物" in issue for issue in issues)
    assert any("造型" in issue for issue in issues)


def test_partial_end_state_does_not_forget_an_unchanged_prop():
    assert continuity_issues([
        {"end_state": _state(right_hand="剑")},
        {"start_state": _state(right_hand="剑"),
         "end_state": _state(emotion="警惕")},
        {"start_state": _state(right_hand="空手")},
    ])


def test_offscreen_memory_also_includes_the_previous_clips_shots():
    issues = continuity_issues(
        [{"start_state": _state(right_hand="空手")}],
        [{"end_state": _state(right_hand="剑")},
         {"end_state": _state("乙", right_hand="空手")}],
    )
    assert issues


def test_explicit_action_result_updates_the_remembered_state():
    assert not continuity_issues([
        {"start_state": _state(right_hand="剑"),
         "end_state": _state(right_hand="空手")},
        {"end_state": _state("乙", right_hand="空手")},
        {"start_state": _state(right_hand="空手")},
    ])


def test_documented_time_jump_clears_old_physical_state():
    assert not continuity_issues([
        {"end_state": _state(right_hand="剑")},
        {"transition_type": "time_jump", "transition_reason": "次日清晨"},
        {"start_state": _state(right_hand="空手")},
    ])


def test_single_shot_keeps_the_visual_action_when_no_performance_steps_exist():
    prompt = comic._shot_video_prompt({
        "visual_content": "甲把信放在桌面，乙看清信后抬眼。",
        "sound_environment": ["先有纸张摩擦声", "随后窗外雨声持续"],
    })
    assert "甲把信放在桌面，乙看清信后抬眼。" in prompt
    assert "先有纸张摩擦声" in prompt
    assert "随后窗外雨声持续" in prompt


def test_single_shot_string_performance_and_sound_are_not_split_into_characters():
    prompt = comic._shot_video_prompt({
        "performance_flow": "抬眼看向对方",
        "sound_environment": "持续雨声",
    })
    assert "抬眼看向对方" in prompt
    assert "抬→眼" not in prompt
    assert "持续雨声" in prompt


def test_explicit_performance_steps_do_not_duplicate_the_visual_description():
    prompt = comic._shot_video_prompt({
        "visual_content": "重复描述",
        "performance_flow": ["先看信", "再抬眼"],
    })
    assert "先看信→再抬眼" in prompt
    assert "重复描述" not in prompt


def test_multi_shot_sampling_covers_every_shot_instead_of_only_three_points():
    shots = [{"start_sec": i * 2, "end_sec": (i + 1) * 2} for i in range(6)]
    fractions, complete = clip_qa._frame_sample_plan(shots, 12)
    assert complete
    assert len(fractions) == 6
    for index in range(6):
        assert any(index * 2 < fraction * 12 < (index + 1) * 2 for fraction in fractions)


def test_excess_shots_have_bounded_sampling_and_are_not_claimed_fully_reviewed():
    shots = [{"start_sec": i, "end_sec": i + 1} for i in range(12)]
    fractions, complete = clip_qa._frame_sample_plan(shots, 12)
    assert len(fractions) == 8
    assert not complete
    assert fractions[0] < 1 / 12 and fractions[-1] > 11 / 12


def test_sample_plan_uses_local_time_for_a_later_single_shot():
    fractions, complete = clip_qa._frame_sample_plan(
        [{"start_sec": 10, "end_sec": 15}], 5,
    )
    assert fractions == clip_qa.FRAME_FRACTIONS
    assert complete


@pytest.mark.asyncio
async def test_failed_mid_shot_sample_keeps_actual_times_and_pending_coverage(
    monkeypatch, tmp_path,
):
    seen = []

    def grab(source, dest, **kwargs):
        fraction = kwargs["fraction"]
        if 0.4 < fraction < 0.6:
            return False
        dest.write_bytes(b"image")
        return True

    async def chat(*args, **kwargs):
        seen.extend(kwargs["messages"][0]["content"])
        return TextResult(json.dumps({key: True for key in clip_qa._KEYS}))

    monkeypatch.setattr(clip_qa.storage, "grab_frame_at", grab)
    monkeypatch.setattr(clip_qa.storage, "probe_media", lambda _: {"duration_sec": 6})
    monkeypatch.setattr(clip_qa.storage, "motion_stats", lambda _: {})
    monkeypatch.setattr(clip_qa, "ark_chat", chat)
    result = await clip_qa.check_clip(
        client=SimpleNamespace(enabled=True), model="m", video_path=tmp_path / "v.mp4",
        out_dir=tmp_path, shots=[
            {"start_sec": i * 2, "end_sec": (i + 1) * 2} for i in range(3)
        ],
    )
    labels = [item["text"] for item in seen if item["type"] == "text"]
    assert any("成片抽帧" in text and "1.00秒" in text for text in labels)
    assert any("成片抽帧" in text and "5.00秒" in text for text in labels)
    assert not any("成片抽帧" in text and "3.00秒" in text for text in labels)
    assert result.verdict["frame_coverage_review"] == "unverified"
    assert not list(tmp_path.glob("qa_*"))
