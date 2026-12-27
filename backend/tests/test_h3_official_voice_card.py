"""写稿时逐句区分角色开口和仅能听到的声音。"""

from app.services import h3_official as h3


def test_inner_voice_keeps_words_and_owner_without_visible_dialogue_instruction():
    body = "△ 林逸看向窗外。\n林逸（内心独白，急切）：这怎么可能？"
    card = h3.card_text([(3, body)])
    assert "第1句｜Internal voice-over｜音色：林逸" in card
    assert "【配音指令：林逸" not in card
    assert card.count("这怎么可能？") == 1
    assert h3.card_dialogue([body]) == ["这怎么可能？"]


def test_mixed_audio_keeps_line_order_and_broadcast_separate_from_characters():
    body = "林逸（低声）：等等。\n林逸[OS]：等等。\n火车广播（女声）：即将到站。"
    second = "旁白：天快亮了。\n林逸（画外音）：走吧。"
    card = h3.card_text([(5, body), (4, second)])
    assert "【配音指令：林逸｜状态：低声｜对白：见本镜原文，不重复】" in card
    assert "第2句｜Internal voice-over｜音色：林逸" in card
    assert "第3句｜PA announcement｜" in card
    assert "音色：火车广播" not in card and "【配音指令：火车广播" not in card
    assert "第1句｜Narration｜" in card and "第2句｜Off-screen voice｜音色：林逸" in card
    assert h3.card_dialogue([body, second]) == ["等等。", "等等。", "即将到站。", "天快亮了。", "走吧。"]


def test_multiple_turns_after_action_keep_the_actual_voice_owner_and_index():
    body = "△ 小满停步。阿泽（犹豫）：等等。小满（内心）：难道又来晚了？广播：即将到站。阿泽（轻声）：好"
    card = h3.card_text([(5, body)])
    assert "第2句｜Internal voice-over｜音色：小满" in card
    assert "第3句｜PA announcement" in card
    assert "配音指令：阿泽｜状态：犹豫" in card and "配音指令：阿泽｜状态：轻声" in card
    assert card.count("难道又来晚了？") == 1
    assert h3.card_dialogue([body]) == ["等等。", "难道又来晚了？", "即将到站。", "好"]


def test_audio_only_rules_keep_the_voice_separate_from_faces_and_text():
    rules = h3.PLATFORM_RULES
    assert "Internal voice-over (S2), audio only: <d>[Chinese]原句</d>" in rules
    assert "不写 @姓名" in rules and "闭口" in rules and "不出字幕" in rules
    assert "广播只从扬声器传出" in rules
