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
    assert "off-screen voiceover: <d>[Chinese] 不可能。</d> Speak only within 0.20-1.50" in result
    assert "(S1) says: <d>[Chinese] 不可能。</d> Speak only within 2.00-3.00" in result
    assert "lips closed, no lip-sync" in result and not requests_subtitles(result)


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
