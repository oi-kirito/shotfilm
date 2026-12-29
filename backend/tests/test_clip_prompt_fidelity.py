"""非 H3 片段从结构稿到实际视频提示词的回归。"""

from types import SimpleNamespace

import pytest

from app.services.clip_prompt import (
    align_scene_time,
    assign_timings,
    continuity_issues,
    fill_prop_contract,
    render_clip_markdown,
)
from app.services.tasks.context import HandlerError
from app.services.tasks.handlers import comic
from app.services.video_prompt_profiles import AGNES, GENERIC, MUSE, SEEDANCE


def _draft(body, shot, *, duration=3, strict=True):
    member = SimpleNamespace(index=1, duration_sec=duration, body=body, frame_prompt="", video_prompt="", prompt="")
    clip = SimpleNamespace(index=1, title="拆信", referenced_asset_ids=[], shots=[], prompt="", base_settings={})
    data = comic._prepare_clip_prompt_update(
        SimpleNamespace(description=""), None, clip, [member], [], {"shots": [shot]}, strict=strict,
    )
    clip.shots, clip.prompt = data["shots"], data["prompt"]
    return clip, member, data["warnings"]


@pytest.mark.parametrize("profile", [GENERIC, MUSE, AGNES, SEEDANCE], ids=lambda p: p.name)
@pytest.mark.asyncio
async def test_video_keeps_the_first_frame_before_the_reveal(profile):
    opening = "左下角一封密封的信，右手还未碰到封口。"
    clip, member, _ = _draft("△ 林逸拆信。", {
        "opening_composition": opening + "人名条：林逸。",
        "composition": "桌面居中。",
        "visual_content": "林逸打开信封。",
    })
    frame = comic._shot_first_frame_prompt(clip.shots[0])
    member_video = comic._shot_video_prompt(clip.shots[0])
    prompt, _ = await comic._clip_video_prompt(None, clip, [member], profile=profile)
    assert opening in frame and "人名条" not in frame
    assert member_video.index(opening) < member_video.index("林逸打开信封。")
    assert prompt.count(opening) == 1 and "人名条" not in prompt
    assert prompt.index(opening) < prompt.index("林逸打开信封。")
    assert "桌面居中。" in prompt


def test_identical_compositions_are_not_sent_twice():
    opening = "左下角一封密封的信。"
    clip, _, _ = _draft("", {"opening_composition": opening, "composition": opening})
    assert clip.prompt.count(opening) == 1


@pytest.mark.parametrize("profile", [GENERIC, MUSE, AGNES, SEEDANCE], ids=lambda p: p.name)
@pytest.mark.asyncio
async def test_render_does_not_rewrite_the_saved_manual_document(profile):
    clip, member, _ = _draft("", {"opening_composition": "桌上有一张信纸。"})
    manual = "镜头先对准雨棚，再拍空桌。"
    clip.prompt, clip.prompt_edited = manual, True
    prompt, _ = await comic._clip_video_prompt(None, clip, [member], profile=profile)
    assert manual in prompt and clip.prompt == manual
    assert "桌上有一张信纸" not in prompt
    assert clip.shots[0]["opening_composition"] == "桌上有一张信纸。"


@pytest.mark.asyncio
async def test_missing_or_rebuilt_document_does_not_disable_the_automatic_opening():
    clip, member, _ = _draft("", {"opening_composition": "桌上有一张信纸。"})
    prepared = comic._prepare_clip_prompt_update(
        SimpleNamespace(description=""), None, clip, [member], [], {"shots": clip.shots},
    )
    clip.prompt_edited = True
    assert not await comic._apply_clip_prompt_update(None, clip, [member], prepared)
    assert clip.prompt_edited is False
    assert "桌上有一张信纸" in comic._clip_primary_shot(clip)
    clip.prompt_edited, clip.prompt = True, "   "
    assert "桌上有一张信纸" in comic._clip_primary_shot(clip)


@pytest.mark.parametrize("period,description", [
    ("夜", "木桌上放着旧日记和日历。"),
    ("夜", "节日的窗花贴在窗上。"),
    ("白天", "夜市的摊位还没摆出来。"),
])
def test_incidental_day_or_night_characters_do_not_change_the_light(period, description):
    shot = {"scene_time": period, "scene_description": description}
    assert align_scene_time([shot]) == 0
    assert shot["scene_time"] == period


def test_missing_description_only_uses_the_matching_scene_never_other_scenes_or_props():
    base = {
        "scenes": [{"name": "街道", "description": "傍晚，街灯亮起。"},
                   {"name": "书房", "description": "夜晚，台灯亮着。"}],
        "props": [{"name": "旧日记", "description": "封面有夕阳。"}],
    }
    shots = [{"scene_name": "书房", "scene_time": "白天"},
             {"scene_name": "小院", "scene_time": "清晨"}]
    assert align_scene_time(shots, base) == 1
    assert [shot["scene_time"] for shot in shots] == ["夜晚", "清晨"]


@pytest.mark.parametrize("description,period", [("客厅｜日｜内", "日"), ("窗外夜色深沉。", "夜")])
def test_explicit_scene_light_still_overrides_a_conflicting_label(description, period):
    shot = {"scene_time": "傍晚", "scene_description": description}
    assert align_scene_time([shot]) == 1
    assert shot["scene_time"] == period


@pytest.mark.parametrize("order", [(1, 0, 0), (0, 1), (0, 1, 0, 0)])
def test_new_drafts_must_keep_order_and_occurrence_count(order):
    lines = [{"speaker": "林逸", "text": "别动！"}, {"speaker": "叶青", "text": "怎么了？"}]
    body = "林逸：别动！\n叶青：怎么了？\n林逸：别动！"
    shot = {"speech": [lines[i] for i in order]}
    with pytest.raises(HandlerError, match="次数|顺序"):
        _draft(body, shot, duration=6)
    _, member, warnings = _draft(body, shot, duration=6, strict=False)
    assert warnings and member.body == body
    assert not _draft(body, {"speech": [lines[0], lines[1], lines[0]]}, duration=6)[2]


def test_repeated_words_can_alternate_between_inner_voice_and_spoken_dialogue():
    lines = [{"speaker": "林逸", "text": "等等！"}] * 2
    clip, _, warnings = _draft("林逸（心声）：等等！\n林逸：等等！", {"speech": lines})
    assert not warnings
    first, second = clip.shots[0]["speech"]
    assert (first["speech_type"], second["speech_type"]) == ("voice_over", "dialogue")
    assert first["end_sec"] < second["start_sec"]


def test_omitting_optional_pauses_does_not_hide_a_real_overrun():
    text = "这句话显然不可能在三秒之内念完，必须给演员留出足够时间。"
    clip, _, warnings = _draft(f"林逸：{text}", {"speech": [{"speaker": "林逸", "text": text}]})
    assert any("台词及停顿" in issue for issue in warnings)
    assert text in clip.prompt


def test_empty_turns_take_no_time_and_english_uses_word_rate():
    text = "Please come home tonight."
    shot = assign_timings([{"speech": [{}, {"text": "  "}, {"text": text}]}], [3])[0]
    assert shot["speech"] == [{"text": text, "start_sec": 0.3, "end_sec": 1.9}]
    assert "speech_timing_warning" not in shot


@pytest.mark.parametrize("profile", [GENERIC, MUSE, AGNES, SEEDANCE], ids=lambda p: p.name)
@pytest.mark.asyncio
async def test_string_steps_and_array_steps_produce_the_same_opening_and_video(profile):
    first, last = "林逸低头，右手按住信封", "林逸抬眼说「跟我来。」"
    body = "△ 林逸按住信封。\n林逸：跟我来。"
    line = {"speaker": "林逸", "text": "跟我来。"}
    clip, member, _ = _draft(body, {"performance_flow": f"{first} → {last}", "speech": [line]})
    reference, _, _ = _draft(body, {"performance_flow": [first, last], "speech": [line]})
    frame = comic._shot_first_frame_prompt(clip.shots[0])
    assert first in frame and "抬眼" not in frame
    assert clip.prompt == reference.prompt
    assert clip.prompt.count("跟我来。") == 1
    prompt, _ = await comic._clip_video_prompt(None, clip, [member], profile=profile)
    assert prompt.index(first) < prompt.index("林逸抬眼说这句台词")


def test_h3_keeps_complete_action_and_sound_without_leaking_a_filtered_voice():
    clip, _, _ = _draft("△ 许青收起雨伞。", {
        "performance_flow": "许青收起雨伞",
        "sound_environment": "屋檐雨声逐渐减弱",
    })

    def assemble():
        return comic._assemble_h3_prompt(
            shots=clip.shots, base_settings={}, project=None, duration=3, dialogue=[],
            voiceover=[], assets=[], doc_prompt=None, fallback_prompt="",
        )

    prompt = assemble()
    assert "许青收起雨伞" in prompt and "屋檐雨声逐渐减弱" in prompt
    clip.shots = assign_timings([{}], [3])
    silent = assemble()
    clip.shots = assign_timings([{"sound_environment": "路人低语"}], [3])
    assert assemble() == silent


def test_rerender_of_existing_string_steps_keeps_prop_names_and_opening_checks():
    flow = "许青双手托住录音机 → 许青再抬头"
    shot = {
        "shot_number": 1, "start_sec": 0, "end_sec": 3, "performance_flow": flow,
        "start_state": {"characters": [{"character_name": "许青", "left_hand": "空手"}]},
    }
    doc = render_clip_markdown(index=1, shots=[shot], asset_refs={"录音机": "recorder"})
    assert "许青双手托住录音机[creative-asset:recorder] → 许青再抬头" in doc
    assert shot["performance_flow"] == flow
    assert any("双手" in issue for issue in continuity_issues([shot]))
    assert fill_prop_contract([shot], {"props": [{"name": "录音机", "description": "铁壳"}]})
    shot["performance_flow"] = "许青抬头 → 许青双手托住录音机"
    assert not continuity_issues([shot])


@pytest.mark.parametrize("profile", [GENERIC, MUSE, AGNES], ids=lambda p: p.name)
@pytest.mark.asyncio
async def test_long_opening_action_delays_speech_when_the_full_plan_fits(profile):
    clip, member, warnings = _draft("△ 林逸沉默五秒。\n林逸：走！", {
        "speech_timing": {"lead_in_sec": 5, "tail_sec": 0.3},
        "speech": [{"speaker": "林逸", "text": "走！"}],
    }, duration=8)
    assert not warnings
    assert "（5.00-5.60）：走！" in clip.prompt
    prompt, _ = await comic._clip_video_prompt(None, clip, [member], profile=profile)
    assert "（5.00-5.60）" in prompt


def test_long_silent_reaction_between_turns_is_relative_to_the_current_shot():
    shot = {
        "speech_timing": {"lead_in_sec": 0.3, "turn_pause_sec": 3.5, "tail_sec": 0.5},
        "speech": [{"text": "走？"}, {"text": "走！"}],
    }
    _, timed = assign_timings([{}, shot], [2, 5.5])
    assert [(s["start_sec"], s["end_sec"]) for s in timed["speech"]] == [(2.3, 2.9), (6.4, 7.0)]
    assert timed["end_sec"] == 7.5


@pytest.mark.parametrize("lead", [9999, float("inf"), "无效"])
def test_invalid_or_impossible_lead_still_reserves_speech_time(lead):
    shot = {"speech_timing": {"lead_in_sec": lead}, "speech": [{"text": "走！"}]}
    line = assign_timings([shot], [3])[0]["speech"][0]
    assert 0 <= line["start_sec"] <= 1.2
    assert line["end_sec"] - line["start_sec"] == pytest.approx(0.6)
