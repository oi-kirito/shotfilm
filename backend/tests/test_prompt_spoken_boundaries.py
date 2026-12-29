"""按实际发声内容核对 H3 分镜卡、音色和画布提交稿。"""

import pytest

from app.services import h3_official as h3
from app.services.dialogue import fragment_speech_lines, split_inline_speech, voice_text
from app.services.tasks.handlers import video
from test_video_handler_continuity import _generate_prompt


@pytest.mark.parametrize("stage", [
    "【音效】车门关闭。", "【动作】他按住门把手。", "【听者反应】叶青：低头。", "[SFX] Door slam.",
    "【环境音】雨声渐远。", "【语气】压低声音。",
])
def test_stage_heading_without_a_full_stop_does_not_break_h3_audio_alignment(stage):
    script = f"林逸（心声）：别走{stage} 叶青：等一下！"
    names = {"林逸", "叶青"}
    assert split_inline_speech(script, names=names).splitlines() == [
        "林逸（心声）：别走", stage, "叶青：等一下！",
    ]
    assert h3.card_dialogue([script], names=names) == ["别走", "等一下！"]
    assert voice_text(script, fragment=True) == "别走\n等一下！"
    assert stage in h3.card_text([(4, script)], names=names)
    draft = (
        "Scene：车站\nCharacters：@叶青, @林逸\nintegrated_multimodal_description:\n"
        "[Shot 1] Exactly two people are visible: @叶青 and @林逸. "
        "@林逸 (S2) is the ACTIVE SPEAKER: <d>[Chinese]别走</d> "
        "@叶青 (S1) is the ACTIVE SPEAKER: <d>[Chinese]等一下！</d>\noverall_soundscape:\nRain."
    )
    refs = [("叶青", "a"), ("林逸", "b")]
    directed = h3.direct_voiceovers(draft, [script], refs)
    pictured = h3.bind_pictures(directed, [("叶青", "character", 2), ("林逸", "character", 1)])
    final = h3.pin_speaking_turns(h3.bind_voice_references(pictured, refs), refs)
    thought, reply = h3._shots(final)[0][1].split(h3.VOICEOVER_CLOSURE)
    assert "audio only using <Audio 2>" in thought and "ACTIVE SPEAKER" not in thought
    assert "Only <Picture 2> speaks and lip-syncs using <Audio 1>" in reply


@pytest.mark.parametrize("source", ["【画面】叶青：望向窗外。", "【动作】叶青：按住车门。", "【音效】叶青：敲门。"])
def test_named_action_in_a_visual_field_keeps_the_camera_direction_without_opening_a_mouth(monkeypatch, source):
    assert fragment_speech_lines(source, names={"叶青"}) == []
    prompt = _generate_prompt(monkeypatch, {
        "prompt": source, "characters": ["叶青"], "generate_audio": True, "audio_mode": "dialogue",
    })
    assert source in prompt and video.SILENT_MODE_RULE in prompt
    assert "只有叶青开口" not in prompt


def test_stage_only_dialogue_fields_do_not_fall_back_to_saying_an_empty_speaker_label(monkeypatch):
    for field in ("林逸：【音效】门响。", "林逸： 【动作】抬头。"):
        prompt = _generate_prompt(monkeypatch, {
            "prompt": "雨夜的站台。", "dialogue": field, "speaker": "林逸",
            "characters": ["林逸"], "generate_audio": True, "audio_mode": "dialogue",
        })
        assert video.SILENT_MODE_RULE in prompt and "本镜台词" not in prompt
    assert split_inline_speech("叶青：等等！ 【音效】车门关闭。").splitlines() == ["叶青：等等！", "【音效】车门关闭。"]


def test_quoted_effects_and_inline_notes_do_not_truncate_literal_dialogue():
    for words in ("他说‘等等！【音效】别读错了。’", "“注意【动作】后面的字。”", "「这就是[SFX]的意思。」"):
        assert voice_text("林逸：" + words, fragment=True) == words
    assert voice_text("林逸：等我【音效：关门】别走。", fragment=True) == "等我别走。"
    assert voice_text("【音效：广播】叶青：等等！", fragment=True) == "等等！"


def test_h3_authoring_and_repair_use_the_original_language_without_rewriting_a_saved_line():
    rules = h3.PLATFORM_RULES
    assert "<d>[English]" in rules and "原文语言" in rules
    source = "叶青：Please wait."
    draft = "Scene：车厢\nCharacters：@叶青\nintegrated_multimodal_description:\n[Shot 1] @叶青 waits."
    issues = h3.repair_issues(draft, source=source, lines=h3.card_dialogue([source]))
    repair = next(message for code, message in issues if code == "dialogue")
    assert "原文语言" in repair and "[Chinese]" not in repair
    tagged = "<d>[English]Please wait.</d>"
    saved = draft + " @叶青 (S2) is the ACTIVE SPEAKER: " + tagged
    directed = h3.direct_voiceovers(saved, [source], [("叶青", "sample")])
    assert h3.bind_pictures(directed, [("叶青", "character", 1)]).count(tagged) == 1


@pytest.mark.parametrize(("source", "dialogue", "words"), [
    ("站台上，林逸望向远处。", "Please wait for me.", "Please wait for me."),
    ("林逸：Wait!", "上次的台词。", "Wait!"),
    ("林逸：Please wait. 叶青：好！", "", "Please wait."),
    ("林逸：我说的是 please wait。", "", "please wait"),
    ("林逸开口：<d>[English]Please wait.</d>", "", "<d>[English]Please wait.</d>"),
])
def test_chinese_directions_do_not_force_english_dialogue_into_mandarin(monkeypatch, source, dialogue, words):
    prompt = _generate_prompt(monkeypatch, {
        "prompt": source, "characters": ["叶青", "林逸"], "dialogue": dialogue,
        "speaker": "林逸", "generate_audio": True, "audio_mode": "dialogue",
    })
    assert prompt.count(words) == 1
    assert "上次的台词" not in prompt and video.VOICE_RULE not in prompt
    assert "原文语言" in prompt


def test_english_camera_notes_or_stale_dialogue_do_not_cancel_the_mandarin_rule(monkeypatch):
    prompt = _generate_prompt(monkeypatch, {
        "prompt": "Slow Push In.\n林逸：等等。", "characters": ["林逸"], "dialogue": "Wait!",
        "speaker": "林逸", "generate_audio": True, "audio_mode": "dialogue",
    })
    assert video.VOICE_RULE in prompt and "Wait!" not in prompt
