"""画面中的字只留在画面。旧发声设置不能给无对白镜头强行加口型。"""

import pytest

from app.services.dialogue import fragment_speech_lines, shot_speech_lines
from app.services.tasks.handlers import video
from test_video_handler_continuity import _generate_inputs


def _submitted(monkeypatch, prompt, **overrides):
    payload = {"prompt": prompt, "generate_audio": True, "audio_mode": "dialogue",
               "characters": ["林逸", "叶青"], **overrides}
    return _generate_inputs(monkeypatch, payload)["prompt"]


@pytest.mark.parametrize("label", ["站牌", "道具文字", "路牌", "招牌文字"])
def test_visual_labels_are_not_actors_even_if_saved_as_the_previous_speaker(monkeypatch, label):
    source = f"{label}：松山站。"
    assert fragment_speech_lines(source) == []
    prompt = _submitted(monkeypatch, source, speaker=label, dialogue="松山站。")
    assert prompt.count(source) == 1
    assert video.SILENT_MODE_RULE in prompt
    assert "的画外音" not in prompt and "本镜唯一主说话人" not in prompt


def test_signs_do_not_shift_turns_or_overwrite_the_real_broadcast_and_speakers(monkeypatch):
    source = ("站牌：松山站。\n林逸（心声）：终于到了。道具文字：检票口。\n"
              "列车广播：请收好车票。叶青：跟上！林逸：来了。")
    assert fragment_speech_lines(source) == [
        ("林逸", "终于到了。", "inner"), ("列车广播", "请收好车票。", "broadcast"),
        ("叶青", "跟上！", "dialogue"), ("林逸", "来了。", "dialogue"),
    ]
    prompt = _submitted(monkeypatch, source)
    assert "第1句，林逸的内心声" in prompt
    assert "第2句，广播声来自扬声器" in prompt
    assert "第3句，只有叶青开口，林逸闭口倾听" in prompt
    assert "第4句，只有林逸开口，叶青闭口倾听" in prompt
    assert "第5句" not in prompt
    assert prompt.count("检票口。") == prompt.count("松山站。") == 1


@pytest.mark.parametrize("field", ["无对白", "无台词。", "无人声", "台词：无", "对白: 无"])
def test_unspoken_field_is_not_read_back_as_words(monkeypatch, field):
    prompt = _submitted(monkeypatch, "林逸看着窗外。", speaker="林逸", dialogue=field)
    assert video.SILENT_MODE_RULE in prompt and video.DIALOGUE_MODE_RULE not in prompt
    assert "本镜台词" not in prompt and "只有林逸开口" not in prompt


def test_removed_dialogue_does_not_return_from_stale_parameters(monkeypatch):
    prompt = _submitted(monkeypatch, "林逸转身。\n台词：无", speaker="林逸", dialogue="上次的台词。")
    assert "上次的台词" not in prompt and "林逸转身。" in prompt
    assert video.SILENT_MODE_RULE in prompt


def test_no_dialogue_still_allows_explicit_narration_and_literal_words(monkeypatch):
    prompt = _submitted(monkeypatch, "对白：无\n旁白：夜深了。", speaker="林逸", dialogue="旧台词。")
    assert "画外旁白" in prompt and video.VOICEOVER_MODE_RULE in prompt
    assert "旧台词" not in prompt and prompt.count("夜深了。") == 1
    assert shot_speech_lines("林逸", "无", characters=["林逸"]) == [("林逸", "无", "dialogue")]
    assert fragment_speech_lines("叶青：无对白。") == [("叶青", "无对白。", "dialogue")]


def test_no_dialogue_keeps_a_separately_assigned_thought(monkeypatch):
    prompt = _submitted(monkeypatch, "林逸望着窗外。\n台词：无", speaker="林逸", dialogue="林逸（心声）：他走了吗？")
    assert "林逸的内心声" in prompt and prompt.count("他走了吗？") == 1
    assert video.VOICEOVER_MODE_RULE in prompt and video.SILENT_MODE_RULE not in prompt


@pytest.mark.parametrize("cast", [["无"], ["无人出镜"], ["无人物"]])
def test_empty_cast_keeps_unlabelled_offscreen_words_without_lip_sync(monkeypatch, cast):
    prompt = _submitted(monkeypatch, "列车远去。", dialogue="天亮了。", characters=cast)
    assert prompt.count("天亮了。") == 1 and "空镜" in prompt
    assert video.VOICEOVER_MODE_RULE in prompt and video.DIALOGUE_MODE_RULE not in prompt
    assert "本镜唯一主说话人" not in prompt


def test_empty_cast_with_only_an_old_speaker_does_not_invent_new_words(monkeypatch):
    prompt = _submitted(monkeypatch, "车窗外的雨点。", speaker="林逸", characters=["无"])
    assert video.SILENT_MODE_RULE in prompt
    assert "本镜唯一主说话人" not in prompt and "只有林逸开口" not in prompt
    assert shot_speech_lines("", "天亮了。", characters=[]) == [("", "天亮了。", "dialogue")]


def test_empty_cast_preserves_already_tagged_offscreen_words(monkeypatch):
    source = "[Shot 1] A station. Narration: <d>[Chinese]天亮了。</d>"
    prompt = _submitted(monkeypatch, source, speaker="林逸", characters=["无"])
    assert source in prompt and prompt.count("天亮了。") == 1
    assert video.VOICEOVER_MODE_RULE in prompt and video.SILENT_MODE_RULE not in prompt
