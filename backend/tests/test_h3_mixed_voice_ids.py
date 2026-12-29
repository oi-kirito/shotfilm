"""H3 的说话人编号跟随本人，独立于图位、音色样本和重复台词。"""

import re

import pytest

from app.services import h3_official as h3


def _draft(channel="Internal voice-over", number="S7"):
    return (
        "Scene：门口\nCharacters：@林逸, @叶青\nintegrated_multimodal_description:\n"
        "[Shot 1] Exactly two people are visible: @林逸 and @叶青. "
        "@林逸 (S7) is the ACTIVE SPEAKER; calmly: <d>[Chinese]好。</d> "
        f"{channel} ({number}), audio only, quietly: <d>[Chinese]好。</d>\n"
        "[Shot 2] At 00:03.000, cut. Exactly one person is visible: @叶青. "
        "@叶青 (S4) is the ACTIVE SPEAKER; firmly: <d>[Chinese]好。</d>\n"
        "overall_soundscape:\nRain."
    )


@pytest.mark.parametrize(("source", "channel"), [
    ("叶青（心声）", "Internal voice-over"),
    ("叶青（画外音）", "Off-screen voice"),
])
@pytest.mark.parametrize("refs", [[], [("叶青", "y"), ("林逸", "l")], [("林逸", "l"), ("叶青", "y")]])
def test_repeated_words_keep_the_audio_only_speakers_own_number_across_cuts(source, channel, refs):
    text = _draft(channel)
    script = [f"林逸：好。\n{source}：好。", "叶青：好。"]
    directed = h3.direct_voiceovers(text, script, refs)
    assert h3.direct_voiceovers(directed, script, refs) == directed
    pictured = h3.bind_pictures(directed, [("叶青", "character", 3), ("林逸", "character", 2)])
    final = h3.pin_speaking_turns(h3.bind_voice_references(pictured, refs), refs)
    (_, first), (_, reply) = h3._shots(final)
    speaker, thought = first.split("</d>", 1)
    assert "Only <Picture 2> speaks and lip-syncs" in speaker and "(S7, ACTIVE SPEAKER)" in speaker
    assert "Only <Picture 3> speaks and lip-syncs" in reply and "(S4, ACTIVE SPEAKER)" in reply
    assert f"{channel} (S4), audio only" in thought and "(S7)" not in thought
    assert "quietly" in thought and h3.VOICEOVER_CLOSURE in thought and "ACTIVE SPEAKER" not in thought
    assert re.findall(r"<d>.*?</d>", final) == ["<d>[Chinese]好。</d>"] * 3
    if refs:
        slot = 1 if refs[0][0] == "叶青" else 2
        assert f"using <Audio {slot}>" in thought and f"using <Audio {slot}>" in reply
        assert f"using <Audio {3 - slot}>" in speaker


def test_unrelated_broadcast_does_not_borrow_the_visible_speakers_number():
    text = _draft("PA announcement")
    script = ["林逸：好。\n列车广播：好。", "叶青：好。"]
    directed = h3.direct_voiceovers(text, script, [("旁白", "pa")])
    assert "PA announcement, audio only using <Audio 1>" in directed
    assert "@林逸 (S7) is the ACTIVE SPEAKER" in directed
    assert "PA announcement (S5)" in h3.direct_voiceovers(_draft("PA announcement", "S5"), script, [])


def test_known_inner_voice_keeps_its_number_when_a_sample_moves_or_is_removed():
    source = ["林逸：好。\n叶青（心声）：好。", "叶青：好。"]
    draft = _draft().replace("Internal voice-over (S7), audio only", "@叶青 is the ACTIVE SPEAKER")
    refs = [("叶青", "y"), ("林逸", "l")]
    first = h3.direct_voiceovers(draft, source, refs)
    assert "Internal voice-over (S4), audio only using <Audio 1>" in first
    rebound = h3.direct_voiceovers(first, source, refs[::-1])
    assert "Internal voice-over (S4), audio only using <Audio 2>" in rebound
    without_samples = h3.direct_voiceovers(rebound, source, [])
    assert "Internal voice-over (S4), audio only," in without_samples and "<Audio" not in without_samples


def test_ambiguous_or_edited_dialogue_is_not_used_to_guess_an_audio_only_id():
    source = ["林逸：好。\n叶青（心声）：好。", "叶青：好。"]
    edited = _draft().replace("firmly: <d>[Chinese]好。", "firmly: <d>[Chinese]等一下。")
    assert "Internal voice-over (S7)" in h3.direct_voiceovers(edited, source, [])
    shared_id = _draft(number="S9").replace("@叶青 (S4)", "@叶青 (S7)")
    assert "Internal voice-over (S9)" in h3.direct_voiceovers(shared_id, source, [])
