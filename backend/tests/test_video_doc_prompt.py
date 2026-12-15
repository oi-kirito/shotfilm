"""喂给视频模型的文档里不能带表演标注。

线上实测（2026-10-11）：一集成片的音轨 ASR 出来是
「…就不能换个存档点吗？平淡，略带无奈和调侃，声音不大」——
后半句是台词行尾巴上的 `｜表演标注`，模型把它当台词念了（用户报「旁白乱说」）。

界面上那份提示词文档要保留标注（人要看、配音要用），只是发上游前必须摘掉。
"""

import asyncio
from types import SimpleNamespace

import pytest

from app.services.clip_prompt import FIXED_CAMERA
from app.services.tasks.handlers.comic import _clip_video_prompt
from app.services.tasks.handlers.comic import _video_doc_prompt
from app.services.tasks.handlers.comic import VISUAL_RULE
from app.services.video_prompt_profiles import AGNES, GENERIC, MUSE, SEEDANCE

DOC = """# 片段描述

### 【片段时间轴】
#### 镜头1｜0.00-10.00秒
##### 台词
- [对白] 陈磊（8.44-10.00）：又是这里。就不能换个存档点吗。｜平淡，略带无奈和调侃，声音不大
##### 画外旁白（画外音，画面中人物不要口型）
- 画外旁白（0.30-8.44）：世界看了他一百零八遍。｜冷静、客观

### 【执行约束】
- 保持无字幕。
"""


def _dialogue_lines(doc: str) -> list[str]:
    return [ln for ln in doc.splitlines() if ln.startswith("- [对白]")]


def test_delivery_note_is_stripped_for_video_model():
    out = _video_doc_prompt(DOC, keep_dialogue=True)
    assert "又是这里。就不能换个存档点吗。" in out
    assert "平淡，略带无奈和调侃" not in out
    # 镜头标题里的「镜头1｜0.00-10.00秒」不算，只看台词行
    lines = _dialogue_lines(out)
    assert lines and all("｜" not in ln for ln in lines)


def test_vo_stays_when_caller_has_nothing_to_readd():
    # 结构化镜头没抽到旁白时，文档里的旁白必须留着，不能直接摘成静音。
    out = _video_doc_prompt(DOC, keep_dialogue=True)
    assert "世界看了他一百零八遍" in out


def test_vo_block_is_removed_when_caller_readds_it_for_tts():
    # 调用方已经把旁白重列到 TTS 队列时，文档里这份必须摘掉，避免模型再念一遍。
    out = _video_doc_prompt(DOC, keep_dialogue=True, strip_voiceover=True)
    assert "世界看了他一百零八遍" not in out


def test_ark_path_drops_dialogue_block_entirely():
    out = _video_doc_prompt(DOC, keep_dialogue=False)
    assert "又是这里" not in out
    assert "##### 台词" not in out


@pytest.mark.parametrize("profile", [SEEDANCE, AGNES, GENERIC, MUSE], ids=lambda p: p.name)
@pytest.mark.parametrize("heading", ["##### 台词\r\n", "##### 台词  \n"])
def test_pasted_dialogue_uses_only_the_profiles_delivery_channel(profile, heading):
    doc = "#### 镜头1\r\n" + heading + "- [对白] 陈磊：我到了。｜轻声\r\n### 约束\r\n保留路灯。"
    clip = SimpleNamespace(prompt=doc, prompt_edited=True, shots=[], base_settings={})
    member = SimpleNamespace(index=1, body="陈磊：我到了。", video_prompt="陈磊站在路边。")
    prompt, speech = asyncio.run(_clip_video_prompt(None, clip, [member], profile=profile))
    assert speech == "陈磊：我到了。"
    assert prompt.count("我到了。") == (0 if profile is SEEDANCE else 1)
    assert "轻声" not in prompt
    assert "保留路灯。" in prompt
    assert clip.prompt == doc


@pytest.mark.parametrize("heading", ["##### 台词", "##### 画外旁白"])
def test_removing_a_speech_section_preserves_following_user_notes(heading):
    doc = f"镜头1\n{heading}\n- 一句台词。\n## 手动补充\n第二秒转身，镜头向右摇。"
    out = _video_doc_prompt(doc, keep_dialogue=False, strip_voiceover=True)
    assert "一句台词。" not in out
    assert "## 手动补充\n第二秒转身，镜头向右摇。" in out


@pytest.mark.parametrize("profile", [GENERIC, MUSE], ids=lambda p: p.name)
def test_empty_pasted_dialogue_heading_does_not_restore_removed_speech(profile):
    doc = "镜头1\r\n##### 台词  \r\n## 手动补充\r\n全段无对白。"
    clip = SimpleNamespace(prompt=doc, prompt_edited=True, shots=[], base_settings={})
    member = SimpleNamespace(index=1, body="陈磊：我到了。", video_prompt="陈磊站在路边。")
    prompt, _ = asyncio.run(_clip_video_prompt(None, clip, [member], profile=profile))
    assert "##### 台词" not in prompt
    assert "全段无对白。" in prompt
    assert "我到了。" not in prompt


def test_doc_without_delivery_is_unchanged():
    plain = "# 片段描述\n\n##### 台词\n- [对白] 陈磊：走。\n"
    out = _video_doc_prompt(plain, keep_dialogue=True)
    assert "- [对白] 陈磊：走。" in out


def test_camera_line_is_rewritten_to_the_tripod_lock_canonical():
    """老文档的运镜行写着「固定镜头，轻微手持呼吸感」—— 模型会执行成手持晃动，
    画面质检把任何机位位移都判不过（2026-10-13 实测连卡三次）。出片时就地整改。"""
    doc = "# 片段描述\n\n#### 镜头1\n- 景别：中景\n- 运镜手法：固定镜头，轻微手持呼吸感\n"
    out = _video_doc_prompt(doc, keep_dialogue=True)
    assert "呼吸感" not in out
    assert f"- 运镜手法：{FIXED_CAMERA}" in out


def test_visual_rule_bounds_small_push_and_keeps_fixed_camera_composition():
    assert "尺寸变化不得超过约一成" in VISUAL_RULE
    assert "除运镜计划明确要求连续改变景别外" in VISUAL_RULE
    assert "固定机位从第一帧到最后一帧保持同一构图" in VISUAL_RULE
    assert "同一道具从第一帧到最后一帧保持相同大小" in VISUAL_RULE
    assert "明确安排的剖开、拆封" in VISUAL_RULE
