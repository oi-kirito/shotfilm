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


def test_audio_only_rules_keep_the_voice_separate_from_faces_and_text():
    rules = h3.PLATFORM_RULES
    assert "Internal voice-over (S2), audio only: <d>[Chinese]原句</d>" in rules
    assert "不写 @姓名" in rules and "闭口" in rules and "不出字幕" in rules
    assert "广播只从扬声器传出" in rules
