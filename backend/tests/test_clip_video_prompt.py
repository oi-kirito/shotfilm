"""片段级出片的提示词：成员动作按镜号拼一条，台词合并成 speech。

一个片段 = 一次生成 = 一条视频（2026-10-10 用户拍板）。这里只测纯函数
`_clip_video_prompt`，方舟走 speech 参数的分流由 `ComicRenderEpisode._run` 调用它。
"""

import asyncio
from types import SimpleNamespace

import pytest

from app.services.tasks.handlers.comic import (
    VISUAL_RULE,
    _audio_speakers,
    _clip_ending_state,
    _clip_video_prompt,
    _merge_body_speech,
    _voice_cues,
)
from app.services.clip_prompt import EXECUTION_CONSTRAINTS  # noqa: E402
from app.services.video_prompt_profiles import AGNES, GENERIC, H3, MUSE, SEEDANCE


def _frag(index, video_prompt="", body="", prompt=None) -> SimpleNamespace:
    return SimpleNamespace(
        index=index,
        video_prompt=video_prompt or None,
        prompt=prompt,
        frame_prompt=None,
        body=body or None,
        duration_sec=5.0,
    )


def _prompt(members, *, profile=AGNES) -> tuple[str, str]:
    return asyncio.run(_clip_video_prompt(None, None, members, profile=profile))


def test_no_invented_background_people_rule_is_in_the_prompt():
    """分镜没写人就不许画人 —— 实测背景会自己长出模糊人影（用户报「很多人影」）。"""
    assert "模糊人影" in VISUAL_RULE
    assert any("模糊人影" in line for line in EXECUTION_CONSTRAINTS)


def test_member_actions_are_joined_in_index_order():
    members = [
        _frag(2, "镜头二：她转身出门"),
        _frag(1, "镜头一：他推门进来"),
    ]
    prompt, speech = _prompt(members)
    assert prompt.startswith("镜头一：他推门进来。镜头二：她转身出门")
    assert speech == ""


def test_video_prompt_falls_back_to_legacy_prompt():
    members = [_frag(1, prompt="老字段里的画面")]
    prompt, _speech = _prompt(members)
    assert prompt.startswith("老字段里的画面")


def test_dialogue_lines_merge_into_speech():
    members = [
        _frag(1, "动作一", body="林一：第一句。\n△ 他低头。"),
        _frag(2, "动作二", body="旁白(VO)：第二句。"),
    ]
    _prompt_text, speech = _prompt(members)
    # 角色对白进 speech，画外旁白留给视频提示词。
    assert speech == "林一：第一句。"


@pytest.mark.parametrize("profile", [SEEDANCE, AGNES, GENERIC, MUSE, H3], ids=lambda p: p.name)
def test_asset_marks_do_not_hide_speakers_or_leak_into_spoken_words(profile):
    members = [_frag(1, "她拿起钥匙。", body=(
        "林一[creative-asset:role]（轻声）：找到了。\n"
        "林二：是那把钥匙[creative-asset:key]吗？\n"
        "旁白：门[creative-asset:door]开了。"
    ))]
    prompt, speech = _prompt(members, profile=profile)
    assert speech == "林一：找到了。；林二：是那把钥匙吗？"
    assert "creative-asset:" not in prompt
    assert prompt.count("门开了。") == 1
    assert prompt.count("找到了。") == (0 if profile is SEEDANCE else 1)


def test_marked_speaker_gets_audio_reference_and_clean_fallback_voice_cue():
    members = [_frag(1, body="林一[creative-asset:role]：找到钥匙[creative-asset:key]了。")]
    assert _audio_speakers(None, members, shot={}) == ["林一"]
    assert _audio_speakers(None, members) == ["林一"]
    assert _voice_cues(None, members)[0]["text"] == "找到钥匙了。"


def test_marked_structured_speech_matches_clean_source_without_losing_timing():
    line = {
        "speaker": "林一[creative-asset:role]", "text": "钥匙[creative-asset:key]呢？",
        "speech_type": "dialogue", "start_sec": 0.4, "end_sec": 1.3,
    }
    clip = SimpleNamespace(prompt=None, shots=[{"speech": [line]}], base_settings={})
    members = [_frag(1, "她转身。", body="林一：钥匙呢？")]
    prompt, speech = asyncio.run(_clip_video_prompt(None, clip, members, profile=AGNES))
    assert speech == "林一：钥匙呢？"
    assert "creative-asset:" not in prompt
    assert _voice_cues(clip, members) == [
        {"speaker": "林一", "text": "钥匙呢？", "start": 0.4, "end": 1.3}
    ]
    assert line["speaker"] == "林一[creative-asset:role]"


def test_spacing_variants_keep_source_words_and_structured_timing_once_per_occurrence():
    timed = [{"who": "林一", "text": "别动！", "start": t} for t in (1, 3)]
    spoken, _ = _merge_body_speech(timed, [], [_frag(1, body="林一：别 动！\n林一：别动！")])
    assert [(item["text"], item["start"]) for item in spoken] == [("别 动！", 1), ("别动！", 3)]


def test_member_without_dialogue_does_not_add_a_separator():
    members = [_frag(1, "动作一", body="△ 只有动作。"), _frag(2, "动作二", body="")]
    _prompt_text, speech = _prompt(members)
    assert speech == ""


def test_partial_structured_speech_keeps_remaining_body_dialogue():
    clip = SimpleNamespace(
        prompt=None,
        shots=[
            {
                "speech": [
                    {
                        "speaker": "林一",
                        "text": "第一句。",
                        "speech_type": "dialogue",
                    }
                ]
            }
        ],
        base_settings={},
    )
    members = [_frag(1, "动作一", body="林一：第一句。\n林二：第二句。")]
    prompt, speech = asyncio.run(
        _clip_video_prompt(None, clip, members, profile=AGNES)
    )
    assert speech == "林一：第一句。；林二：第二句。"
    assert prompt.count("第二句。") == 1


def test_merge_body_speech_deduplicates_structured_and_body_lines():
    dialogue, voiceover = _merge_body_speech(
        [{"who": "林一", "text": "第一句。"}],
        [{"who": "旁白", "text": "夜色渐深。"}],
        [_frag(1, body="林一：第一句。\n旁白：夜色渐深。\n林二：补一句。")],
    )
    assert [item["text"] for item in dialogue] == ["第一句。", "补一句。"]
    assert [item["text"] for item in voiceover] == ["夜色渐深。"]


def test_merge_body_speech_preserves_body_order_when_structured_is_partial():
    dialogue, _voiceover = _merge_body_speech(
        [{"who": "林二", "text": "第二句。"}],
        [],
        [_frag(1, body="林一：第一句。\n林二：第二句。")],
    )
    assert [item["text"] for item in dialogue] == ["第一句。", "第二句。"]


def test_single_shot_audio_speakers_ignore_other_shots_in_the_clip():
    clip = SimpleNamespace(
        shots=[
            {"speech": [{"speaker": "甲", "text": "一", "start_sec": 0, "end_sec": 1}]},
            {"speech": [{"speaker": "乙", "text": "二", "start_sec": 0, "end_sec": 1}]},
        ]
    )
    current = {
        "speech": [
            {"speaker": "丁", "text": "本镜", "start_sec": 0, "end_sec": 1}
        ]
    }
    members = [_frag(1, body="丁：本镜。\n戊：正文补出的第二人。")]
    assert _audio_speakers(clip, members, shot=current) == ["丁", "戊"]


def test_ark_keeps_dialogue_out_of_video_prompt():
    members = [_frag(1, "动作一", body="林一：第一句。")]
    prompt, speech = _prompt(members, profile=SEEDANCE)
    assert speech == "林一：第一句。"
    assert "林一：第一句。" not in prompt


def test_voice_over_gets_an_explicit_no_lip_sync_rule():
    """旁白是画外音：提示词里要写清楚，否则模型会让人物对着旁白做口型
    （用户报「旁白怎么是人在说话」）。"""
    members = [_frag(1, "动作一", body="旁白（VO）：夜色渐深。")]
    prompt, _speech = _prompt(members)
    assert "不让画内人物对旁白做口型" in prompt


def test_ark_keeps_narration_in_the_prompt_outside_dialogue():
    members = [_frag(1, "动作一", body="旁白（VO）：夜色渐深。")]
    prompt, speech = _prompt(members, profile=SEEDANCE)
    assert speech == ""
    assert prompt.count("【画外声音｜旁白】夜色渐深。") == 1
    assert "不让画内人物对旁白做口型" in prompt


def test_voice_cues_prefer_structured_shots():
    # 文档那份带时间码，是出片真正依据的稿；有它就按它排配音
    clip = SimpleNamespace(
        shots=[
            {
                "speech": [
                    {
                        "speech_type": "dialogue",
                        "speaker": "陈磊",
                        "text": "别念我",
                        "start_sec": 0.3,
                        "end_sec": 2.0,
                    }
                ]
            },
            {
                "speech": [
                    {
                        "speech_type": "voice_over",
                        "speaker": "旁白",
                        "text": "第一句旁白。",
                        "start_sec": 2.0,
                        "end_sec": 4.0,
                    }
                ]
            },
        ]
    )
    cues = _voice_cues(clip, [_frag(1, body="旁白：不该被用。")])
    assert [(c["speaker"], c["text"], c["start"], c["end"]) for c in cues] == [
        ("陈磊", "别念我", 0.3, 2.0),
        ("", "第一句旁白。", 2.0, 4.0),
    ]


def test_voice_cues_fall_back_to_member_body():
    # 没有结构化文档（逐镜老数据）：退回正文，按字数在窗口里摊开
    clip = SimpleNamespace(shots=None)
    members = [
        _frag(1, body="林一：你好。\n旁白：算这一句。"),
        _frag(2, body="△ 只有动作。"),
    ]
    cues = _voice_cues(clip, members)
    assert [c["text"] for c in cues] == ["你好。", "算这一句。"]
    assert [c["speaker"] for c in cues] == ["林一", ""]
    assert cues[0]["start"] < cues[1]["start"]


# 连戏：下一片段的提示词要能拿到「上一片段结尾是什么样」，否则正文只有旁白时
# 模型会自己给人物换姿势（实测片段1 站着、片段2 被写成坐着）。
def test_clip_ending_state_reads_only_the_last_shot():
    clip = SimpleNamespace(
        shots=[
            {"character_states": [{"character_name": "陈磊", "state": "站着"}]},
            {
                "character_states": [{"character_name": "陈磊", "state": "站立，低头看指环"}],
                "spatial_blocking": "陈磊独自站立在面馆门口",
                "scene_state_change": "镜头推进至右手铁指环",
            },
        ]
    )
    got = _clip_ending_state(clip)
    assert "站立，低头看指环" in got
    assert "站位：陈磊独自站立在面馆门口" in got
    assert "站着" not in got  # 只取最后一镜


# 配音的时间码：文档写「画外旁白（0.30-10.00）」，合成时要按这个起点/时长对齐
def test_voice_cues_read_structured_timing():
    clip = SimpleNamespace(
        shots=[
            {
                "speech": [
                    {
                        "speech_type": "voice_over",
                        "speaker": "旁白",
                        "text": "台词",
                        "start_sec": 0.3,
                        "end_sec": 10.0,
                    }
                ]
            }
        ]
    )
    assert _voice_cues(clip, []) == [
        {"speaker": "", "text": "台词", "start": 0.3, "end": 10.0}
    ]


def test_voice_cues_skip_lines_without_timing_or_text():
    clip = SimpleNamespace(
        shots=[{"speech": [{"speech_type": "voice_over", "text": "台词"}]}]
    )
    # 没有时间码、正文也没有台词 → 没有可配的音
    assert _voice_cues(clip, []) == []
    assert _voice_cues(SimpleNamespace(shots=None), [_frag(1, body="△ 只有动作。")]) == []
