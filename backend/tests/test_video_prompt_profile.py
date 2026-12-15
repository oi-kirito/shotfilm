"""Video prompt profile selection and minimal profile behavior."""

from types import SimpleNamespace

import pytest

from app.services.model_catalog import entry_defaults
from app.services.tasks.handlers.comic import (
    H3_NO_VISIBLE_TEXT_RULE,
    NO_SPEECH_RULE,
    VISUAL_RULE,
    _assemble_h3_prompt,
    _assemble_video_prompt,
)
from app.services.video_prompt_profiles import (
    AGNES,
    GENERIC,
    H3,
    MUSE,
    SEEDANCE,
    infer_video_prompt_profile,
    resolve_character_reference_mode,
    resolve_video_prompt_profile,
)


def _entry(**capabilities):
    return SimpleNamespace(
        upstream_model="model",
        capabilities=capabilities,
    )


def test_explicit_prompt_profile_wins_over_transport_protocol():
    entry = _entry(prompt_profile="seedance", video_protocol="openai")
    assert resolve_video_prompt_profile(entry, "openai") is SEEDANCE


def test_prompt_profile_falls_back_by_transport_protocol():
    assert resolve_video_prompt_profile(_entry(), "ark") is SEEDANCE
    assert resolve_video_prompt_profile(_entry(), "openai") is AGNES
    assert resolve_video_prompt_profile(_entry(), "media") is H3
    assert resolve_video_prompt_profile(_entry(), "muse2api") is MUSE


def test_legacy_muse_generic_profile_uses_muse_workflow():
    entry = _entry(prompt_profile="generic", video_protocol="muse2api")
    assert resolve_video_prompt_profile(entry) is MUSE
    assert resolve_video_prompt_profile(_entry(prompt_profile="generic"), "openai") is GENERIC


def test_muse_preserves_edited_document_and_removes_postproduction_voiceover():
    prompt = _assemble_video_prompt(
        MUSE,
        doc_prompt=(
            "# 片段描述\n\n#### 镜头1｜0.00-5.00秒\n"
            "- 运镜手法：缓慢推近，从中景到近景\n"
            "- 画面内容：小林用左手把信放在桌上。\n"
            "##### 台词\n- [对白] 小林：信在这里。｜低声\n"
            "##### 画外旁白\n- 画外旁白：事情终于有了转机。\n"
        ),
        fallback_prompt="不用这份旧稿",
        shots=[], base_settings=None, project=None,
        speech="小林：信在这里。",
        dialogue=[{"who": "小林", "text": "信在这里。"}],
        has_vo=True,
    )
    assert "【Muse镜头执行】" in prompt
    assert "缓慢推近" in prompt
    assert "左手把信" in prompt
    assert prompt.count("信在这里。") == 1
    assert "事情终于有了转机。" not in prompt
    assert "｜低声" not in prompt
    assert "不用这份旧稿" not in prompt
    assert "subject_definitions:" not in prompt


@pytest.mark.parametrize("camera", [
    "固定机位，三脚架锁定，全程5秒无位移、无变焦",
    "手持跟随人物穿过房间，保留轻微呼吸感",
    "0-2秒固定；2-5秒快速推近，从全景到特写",
    "镜头1向左摇；切镜后镜头2向右移动",
])
def test_muse_camera_rules_preserve_authored_camera_intervals(camera):
    doc = f"#### 镜头1｜0.00-5.00秒\n- 运镜手法：{camera}\n"
    prompt = _assemble_video_prompt(
        MUSE, doc_prompt=doc, fallback_prompt="", shots=[],
        base_settings=None, project=None, speech="", dialogue=[], has_vo=False,
    )
    assert camera in prompt
    assert "固定区间内，背景静止锚点在画面中的位置、大小与透视保持不变" in prompt
    assert "运动区间保留原定的方向、幅度、速度、停顿与落幅" in prompt
    assert "不把固定要求延伸到随后明确安排的运动或切镜" in prompt
    assert "禁止手持、抖动、呼吸感" not in prompt
    assert "中途不许反向" not in prompt
    assert "尺寸变化不得超过约一成" not in prompt


def test_generic_retains_existing_visual_rules():
    prompt = _assemble_video_prompt(
        GENERIC, doc_prompt="空镜。", fallback_prompt="", shots=[],
        base_settings=None, project=None, speech="", dialogue=[], has_vo=False,
    )
    assert VISUAL_RULE in prompt


def test_openai_transport_keeps_agnes_prompt_even_for_seedance_name():
    entry = _entry()
    entry.upstream_model = "doubao-seedance-2-5"
    assert resolve_video_prompt_profile(entry, "openai") is AGNES


def test_unknown_prompt_profile_falls_back_to_generic():
    entry = _entry(prompt_profile="unknown", video_protocol="unknown")
    assert resolve_video_prompt_profile(entry, "unknown") is GENERIC


def test_entry_defaults_leaves_prompt_profile_to_runtime_transport_resolution():
    caps = entry_defaults("video_generation", "custom-video", "Custom")["capabilities"]
    assert "prompt_profile" not in caps
    entry = SimpleNamespace(upstream_model="custom-video", capabilities=caps)
    assert resolve_video_prompt_profile(entry, "ark") is SEEDANCE
    assert resolve_video_prompt_profile(entry, "openai") is AGNES
    assert resolve_video_prompt_profile(entry, "media") is H3
    assert infer_video_prompt_profile("doubao-seedance-2-5", "openai") == "agnes"
    assert infer_video_prompt_profile("minimax-h3", "media") == "h3"


def test_character_reference_mode_defaults_to_safe_single_character_crop():
    assert resolve_character_reference_mode(_entry()) == "bust"
    assert resolve_character_reference_mode(None, {}) == "bust"


def test_character_reference_mode_can_keep_the_full_sheet():
    assert (
        resolve_character_reference_mode(
            _entry(character_reference_mode="sheet")
        )
        == "sheet"
    )
    assert (
        resolve_character_reference_mode(
            None, {"character_reference_mode": "multi_view"}
        )
        == "sheet"
    )


def test_generic_keeps_document_dialogue_once_and_does_not_add_a_tail_block():
    doc = "# 片段描述\n\n##### 台词\n- [对白] 林一：你好。\n"
    prompt = _assemble_video_prompt(
        GENERIC,
        doc_prompt=doc,
        fallback_prompt="",
        shots=[],
        base_settings=None,
        project=None,
        speech="林一：你好。",
        dialogue=[],
        has_vo=False,
    )
    assert prompt.count("林一：你好。") == 1
    assert "【台词｜必须按原文逐字说出】" not in prompt
    assert NO_SPEECH_RULE not in prompt


def test_generic_without_dialogue_adds_no_speech_rule():
    prompt = _assemble_video_prompt(
        GENERIC,
        doc_prompt="",
        fallback_prompt="空镜。",
        shots=[],
        base_settings=None,
        project=None,
        speech="",
        dialogue=[],
        has_vo=False,
    )
    assert NO_SPEECH_RULE in prompt


def _h3_asset(name: str, kind: str = "character"):
    return SimpleNamespace(
        name=name,
        kind=kind,
        description=f"{name}的固定外观",
        image_url=f"http://shotfilm/{name}.png",
    )


def test_h3_uses_six_sections_and_tagged_mandarin_dialogue():
    shot = {
        "shot_number": 1,
        "start_sec": 0.0,
        "end_sec": 5.0,
        "visual_content": "林一站在门口",
        "camera_movement": "固定",
        "speech": [
            {
                "speaker": "林一",
                "text": "你好。",
                "speech_type": "dialogue",
                "start_sec": 0.5,
                "end_sec": 2.0,
            }
        ],
    }

    prompt = _assemble_h3_prompt(
        shots=[shot],
        base_settings=None,
        project=None,
        duration=5.0,
        dialogue=[
            {
                "who": "林一",
                "text": "你好。",
                "start": 0.5,
                "end": 2.0,
            }
        ],
        voiceover=[],
        assets=[_h3_asset("林一")],
        doc_prompt=None,
        fallback_prompt="",
    )

    sections = [
        "subject_definitions:",
        "summary:",
        "retention_analysis:",
        "detailed_description:",
        "overall_soundscape:",
        "non_diegetic_music:",
    ]
    assert [prompt.index(section) for section in sections] == sorted(
        prompt.index(section) for section in sections
    )
    assert "<Subject 1> (林一) (S1) says: <d>[Chinese] 你好。</d>" in prompt
    assert "【本段声音】" not in prompt
    assert "No improvised speech, extra voices, unrequested narration" in prompt
    assert "严禁日语、英语、韩语、粤语、方言" in prompt
    assert "exactly one head, one torso, two arms, and two hands" in prompt
    assert "Never duplicate, mirror, clone, or merge body parts" in prompt
    assert "never render a third hand, duplicated limbs" in prompt
    assert "严禁第三只手、重复手臂、断手" in prompt
    assert H3_NO_VISIBLE_TEXT_RULE in prompt
    assert prompt.endswith("non_diegetic_music: N/A")


def test_h3_renders_voiceover_without_character_lip_sync():
    shot = {
        "shot_number": 1,
        "start_sec": 0.0,
        "end_sec": 4.0,
        "visual_content": "林一沉默地站着",
        "camera_movement": "固定",
    }
    prompt = _assemble_h3_prompt(
        shots=[shot],
        base_settings=None,
        project=None,
        duration=4.0,
        dialogue=[],
        voiceover=[
            {
                "who": "旁白",
                "text": "夜色渐深。",
                "start": 0.2,
                "end": 2.0,
            }
        ],
        assets=[_h3_asset("林一")],
        doc_prompt=None,
        fallback_prompt="",
    )

    assert prompt.count("<d>[Chinese] 夜色渐深。</d>") == 1
    assert "says in an off-screen voiceover" in prompt
    assert "On-screen characters do not lip-sync off-screen voiceover" in prompt


def test_h3_continuity_picture_shifts_subject_numbers():
    shot = {
        "shot_number": 1,
        "start_sec": 0.0,
        "end_sec": 4.0,
        "visual_content": "林一抬头",
        "camera_movement": "固定",
    }
    prompt = _assemble_h3_prompt(
        shots=[shot],
        base_settings=None,
        project=None,
        duration=4.0,
        dialogue=[],
        voiceover=[],
        assets=[_h3_asset("林一")],
        doc_prompt=None,
        fallback_prompt="",
        reference_offset=1,
    )

    assert "<Picture 1> is the continuity frame" in prompt
    assert "<Subject 1> is 林一, the person shown in <Picture 2>" in prompt
    assert "Shot 1 begins exactly from <Picture 1>" in prompt
