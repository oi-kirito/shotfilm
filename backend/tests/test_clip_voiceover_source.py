from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from app.services.h3_fast_compile import FastPlan
from app.services.production_prompts import requests_subtitles
from app.services.tasks.handlers import comic
from app.services.tasks.handlers.comic import _clip_video_prompt
from app.services.video_prompt_profiles import AGNES, GENERIC, H3, MUSE, SEEDANCE


def _member(body, index=1):
    return SimpleNamespace(index=index, body=body, duration_sec=5, video_prompt="林逸望向窗外。", prompt="")


def _clip(*lines_by_shot):
    shots = [{
        "start_sec": n * 5, "end_sec": n * 5 + 5,
        "character_states": [{"character_name": "林逸", "state": "坐在窗边"}],
        "speech": [{"speaker": who, "text": text, "speech_type": "dialogue", "start_sec": start, "end_sec": end}
                   for who, text, start, end in lines],
    } for n, lines in enumerate(lines_by_shot)]
    return SimpleNamespace(prompt="", base_settings={}, shots=shots, duration_sec=len(shots) * 5)


@pytest.mark.asyncio
async def test_source_turns_restore_stale_speakers_and_times_without_changing_the_document():
    member = _member("林逸（心声）：别动。女孩：别动。林逸：快走！")
    clip = _clip([("女孩", "别动。", 0.2, 1.2), ("林逸", "别动。", 1.4, 2.4), ("林逸", "快走！", 2.5, 3.8)])
    clip.shots[0]["speech"][-1]["speech_type"] = "voice_over"
    prompt, speech = await _clip_video_prompt(None, clip, [member], profile=H3)
    assert speech == "女孩：别动。；林逸：快走！"
    assert prompt.count("别动。") == 2 and prompt.count("快走！") == 1
    assert [(c["speaker"], c["start"]) for c in comic._voice_cues(clip, [member])] == [
        ("", 0.2), ("女孩", 1.4), ("林逸", 2.5)]
    assert comic._audio_speakers(clip, [member]) == ["女孩", "林逸"]
    assert clip.shots[0]["speech"][0]["speaker"] == "女孩"
    assert clip.shots[0]["speech"][-1]["speech_type"] == "voice_over"


def test_source_turns_do_not_reassign_an_unmatched_line_to_a_different_character():
    clip = _clip([("女孩", "明天见。", 0.2, 1.2)])
    members = [_member("林逸：再见。")]
    normalized = comic._normalize_shot_speech(clip.shots, members)
    assert normalized[0]["speech"][0]["speaker"] == "女孩"
    assert comic._shot_speech_source_issues(normalized, members)


@pytest.mark.asyncio
async def test_fast_h3_inner_voice_and_dialogue_of_same_visible_person_keep_their_windows():
    member = _member("林逸（内心）：怎么是她？\n林逸：早上好。")
    clip = _clip([("林逸", "怎么是她？", 0.2, 1.5), ("林逸", "早上好。", 2, 3)])
    prompt, speech = await _clip_video_prompt(None, clip, [member], profile=H3)
    assert speech == "林逸：早上好。"
    assert prompt.count("怎么是她？") == prompt.count("早上好。") == 1
    assert "the off-screen speaker 林逸 (S1) says in an off-screen voiceover" in prompt
    assert "林逸 stays visible but silent: lips closed, no lip-sync" in prompt
    assert "the on-screen speaker 林逸 (S1) says: <d>[Chinese] 早上好。</d>" in prompt
    assert "0.20-1.50 seconds" in prompt and "2.00-3.00 seconds" in prompt
    assert "Their face and body must never appear" not in prompt
    assert not requests_subtitles(prompt)
    bound = comic._bind_h3_voice_references(prompt, [("林逸", "ref")])
    assert "Only 林逸 speaks" not in bound
    assert "lip-sync only on-screen dialogue" in bound


@pytest.mark.asyncio
async def test_fast_h3_untimed_body_only_voiceover_keeps_the_shot_and_original_order():
    members = [_member("△ 林逸转身。"), _member("林逸（OS）：怎么是她？\n林逸：早上好。", 2)]
    prompt, speech = await _clip_video_prompt(None, _clip([], []), members, profile=H3)
    assert speech == "林逸：早上好。"
    assert prompt.index("[Shot 2]") < prompt.index("怎么是她？") < prompt.index("早上好。")
    assert "Their face and body must never appear" not in prompt


@pytest.mark.asyncio
async def test_fast_compiler_keeps_identical_thought_and_spoken_line_distinct(monkeypatch):
    asset = SimpleNamespace(id="actor", name="林逸", kind="character", description="", image_url="/lin.png")
    monkeypatch.setattr(comic, "_h3_reference_assets", AsyncMock(return_value=[asset]))
    clip = _clip([("林逸", "不可能。", 0.2, 1.5), ("林逸", "不可能。", 2, 3)])
    clip.shots[0]["visual_content"] = "林逸看着窗外。"
    member = _member("林逸（内心）：不可能。\n林逸：不可能。")
    prompt, speech = await _clip_video_prompt(None, clip, [member], profile=H3)
    assert speech == "林逸：不可能。"
    plan = FastPlan(prompt, known_names=["林逸"])
    result = plan.fill({uid: "A calm reaction." for uid in plan.units})
    assert result.count("<d>[Chinese] 不可能。</d>") == 2
    assert "off-screen voiceover: <d>[Chinese] 不可能。</d> while all visible lips remain completely closed. Speak only within 0.20-1.50" in result
    assert "(S1) says: <d>[Chinese] 不可能。</d> Speak only within 2.00-3.00" in result
    assert "lips closed, no lip-sync" in result and not requests_subtitles(result)


@pytest.mark.asyncio
async def test_reverse_shot_listeners_stay_silent_as_a_voice_is_heard_from_outside_frame():
    clip = _clip([("女孩", "等等我。", 1, 2), ("林逸", "怎么了？", 3, 4)])
    prompt, _ = await _clip_video_prompt(None, clip, [_member("女孩：等等我。\n林逸：怎么了？")], profile=H3)
    assert "the off-screen speaker 女孩 (S1) says in an off-screen voiceover" in prompt
    assert "等等我。</d> while all visible lips remain completely closed." in prompt
    assert "the on-screen speaker 林逸 (S2) says: <d>[Chinese] 怎么了？</d>" in prompt
    assert prompt.count("while all visible lips remain completely closed") == 1


@pytest.mark.asyncio
async def test_fast_h3_broadcast_is_audible_over_the_pa_with_no_lip_sync():
    member = _member("火车广播（系统播报）：前方到站松山站。")
    clip = _clip([("火车广播", "前方到站松山站。", 0.2, 2)])
    prompt, speech = await _clip_video_prompt(None, clip, [member], profile=H3)
    assert speech == "" and prompt.count("前方到站松山站。") == 1
    assert "off-screen speaker 旁白" in prompt and "PA loudspeaker" in prompt
    assert "lips closed" in prompt and "without subtitles" in prompt
    assert not requests_subtitles(prompt)


@pytest.mark.asyncio
@pytest.mark.parametrize("profile", [AGNES, GENERIC, SEEDANCE, MUSE], ids=lambda p: p.name)
async def test_other_profiles_do_not_send_thoughts_or_announcements_as_spoken_dialogue(profile):
    member = _member("火车广播（系统播报）：前方到站松山站。\n林逸（内心）：怎么是她？\n林逸：早上好。")
    prompt, speech = await _clip_video_prompt(None, None, [member], profile=profile)
    assert speech == "林逸：早上好。"
    assert prompt.count("前方到站松山站。") == prompt.count("怎么是她？") == 1
    assert "林逸的内心声" in prompt and "广播" in prompt
    assert "嘴唇闭合" in prompt and "不显示旁白字幕" in prompt
