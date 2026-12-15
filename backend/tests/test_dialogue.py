"""从「分镜正文」抽台词：只念对白与旁白，**不念说话人**。

纯文本函数，不打上游、不连库。
"""

import pytest

from app.services.dialogue import dialogue_lines, speech_lines, voice_text, voiceover_speaker


def test_extracts_speaker_and_line():
    body = "△ 林一推开门。\n林一（推眼镜）：是地砖松动，不是我的问题。"
    assert dialogue_lines(body) == [("林一", "是地砖松动，不是我的问题。")]
    assert voice_text(body) == "是地砖松动，不是我的问题。"


def test_narration_has_empty_speaker_but_is_read():
    body = "旁白（VO）：三年前的火灾旧案……"
    assert dialogue_lines(body) == [("", "三年前的火灾旧案……")]
    assert voice_text(body) == "三年前的火灾旧案……"


def test_inner_monologue_is_voiceover_not_spoken_dialogue():
    # 内心独白不开口 —— 当普通对白的话，画面里人物会真的张嘴念出来
    for note in ("内心", "独白", "心声", "画外音"):
        body = f"陈磊（{note}）：我又醒了。"
        assert dialogue_lines(body) == [("", "我又醒了。")], note
        assert voiceover_speaker(body) == "陈磊", note


@pytest.mark.parametrize("mark", [
    "（内心独白，急切）", "(惊讶、心声)", "[OS]", "【O.S.】", "（o.s. / 迟疑）", "（平静）（内心）", "（内心os）",
])
def test_inner_voice_preserves_owner_and_words_without_lip_sync(mark):
    body = f"镜头17：林逸{mark}：这怎么可能？"
    assert speech_lines(body) == [("林逸", "这怎么可能？", "inner")]
    assert dialogue_lines(body) == [("", "这怎么可能？")]
    assert voiceover_speaker(body) == "林逸"
    assert voice_text(body) == "这怎么可能？"


def test_mixed_voice_sources_keep_ownership_and_only_visible_dialogue_opens_mouth():
    body = (
        "火车广播（女声）：前方到站。\n旁白（VO）：天快亮了。\n"
        "林逸（画外音，低声）：再等等。\n林逸（心声）：再等等。\n"
        "陈磊（V.O.）：车停了。\n林逸：再等等。"
    )
    assert speech_lines(body) == [
        ("火车广播", "前方到站。", "broadcast"), ("", "天快亮了。", "narration"),
        ("林逸", "再等等。", "offscreen"), ("林逸", "再等等。", "inner"),
        ("陈磊", "车停了。", "offscreen"), ("林逸", "再等等。", "dialogue"),
    ]
    assert voiceover_speaker(body) == "林逸"
    assert [name for name, _ in dialogue_lines(body)] == ["", "", "", "", "", "林逸"]
    assert voice_text(body).splitlines() == ["前方到站。", "天快亮了。", "再等等。", "再等等。", "车停了。", "再等等。"]


@pytest.mark.parametrize("mark,kind", [
    ("旁白", "narration"), ("画外音", "offscreen"), ("O.S.", "inner"), ("内心独白", "inner"),
])
def test_unowned_speech_labels_are_never_character_names(mark, kind):
    body = f"{mark}：又下雨了。"
    assert speech_lines(body) == [("", "又下雨了。", kind)]
    assert voiceover_speaker(body) is None


def test_voice_markers_are_not_matched_in_names_actions_or_dialogue():
    body = "林心声（紧张）：我听到广播了。\nBOSS（看向广播员）：他说的是内心独白。\n广播员：您好！"
    assert dialogue_lines(body) == [
        ("林心声", "我听到广播了。"), ("BOSS", "他说的是内心独白。"), ("广播员", "您好！"),
    ]
    assert voiceover_speaker(body) is None


def test_plain_narration_has_no_owner():
    # 裸旁白（第三人称解说）不指定角色，配音那边会回退到主角的音色
    body = "旁白（VO）：世界看了他一百零八遍。"
    assert voiceover_speaker(body) is None
    assert dialogue_lines(body) == [("", "世界看了他一百零八遍。")]


def test_normal_dialogue_has_no_voiceover_owner():
    body = "陈磊（平淡）：又是这里。"
    assert voiceover_speaker(body) is None
    assert dialogue_lines(body) == [("陈磊", "又是这里。")]


def test_action_lines_are_not_read():
    assert voice_text("△ 镜头掠过空荡的走廊。") == ""
    assert dialogue_lines("▲ 门缝里透出一线光。") == []


def test_leading_marks_are_stripped():
    body = "**林一**：别动。\n### 场1-1\n【BGM：低沉的弦乐】\n林一：先走。"
    # 【BGM：…】那行剥掉标记后是空行，不当台词；`### 场1-1` 也不像「名字：台词」
    assert voice_text(body) == "别动。\n先走。"


def test_structural_labels_are_not_speakers():
    body = "出场人物：林一、苏晚\n场景：老宅客厅\n时间：深夜"
    assert dialogue_lines(body) == []


def test_long_labelled_description_is_not_a_speaker():
    """老台本字段回填进来的是 `标签：描述`，标签至少 6 字 —— 别当台词念。"""
    body = "教室门框位置：赵大勇双手抓着门板向外拽，林一坐在走廊地面。\n片头叠字依次浮现：第2集｜胶水门后的完美推理"
    assert dialogue_lines(body) == []


def test_short_shot_label_is_not_a_speaker():
    assert dialogue_lines("空镜：走廊尽头空无一人，只有风声。") == []


def test_at_asset_ref_is_not_a_speaker():
    # 导入的复合文本里有 `@asset:11（os）：…`，说话人位置是 @ 引用，不算台词
    assert dialogue_lines("@asset:11（os）：谁在那儿？") == []


def test_too_short_line_is_skipped():
    assert dialogue_lines("林一：嗯") == []
    assert dialogue_lines("林一：走") == []


def test_multiple_lines_joined_by_newline():
    body = "林一：你来了。\n苏晚：嗯。\n旁白：屋外起了风。"
    assert voice_text(body) == "你来了。\n嗯。\n屋外起了风。"


def test_empty_body():
    assert voice_text(None) == ""
    assert voice_text("") == ""


def test_numbered_shot_label_is_not_a_speaker():
    """拆镜模型把正文写成「镜头二：<原文>」—— 镜号不是说话人。

    漏掉这条时每镜的旁白 / 动作描写都被当台词念，配音整整多一大段
    （用户报「视频说话都飘了」）。
    """
    body = (
        "镜头二：江户川柯南蹲在沙发后，左手捏紧变声领结，压低嗓音。\n"
        "江户川柯南：所以，凶手就是你——田中先生。"
    )
    assert dialogue_lines(body) == [("江户川柯南", "所以，凶手就是你——田中先生。")]

    # 纯场景镜：剥掉镜号后没有「名字：台词」，一个字都不念
    assert dialogue_lines("镜头三：玄关传来拖鞋声，毛利兰端着两杯麦茶停在门口。") == []
    assert dialogue_lines("镜2：走廊尽头空无一人。") == []
    assert dialogue_lines("镜头 5：门外没有动静。") == []
