"""同框对白只让当前发言者对口型，图片、音色按各自上传顺序。"""

import re

from app.services import h3_official as h3


def _bound(body):
    draft = ("Scene：堂屋\nCharacters：@林逸, @林老头\nH3 Mode：T2VA\n"
             "integrated_multimodal_description:\n" + body + "\noverall_soundscape:\nQuiet.")
    return h3.bind_pictures(draft, [("林逸", "character", 2), ("林老头", "character", 3)], opening_frame=True)


def test_two_shot_handoff_uses_actual_audio_order_and_keeps_dialogue():
    prompt = _bound(
        "[Shot 1] Exactly two people are visible: @林老头 and @林逸. "
        "@林逸's mouth closes, his jaw works once, his head tilts. "
        "@林老头 (S1) is the ACTIVE SPEAKER; solemn: <d>[Chinese]那你去吧。</d>\n\n"
        "[Shot 2] At 00:04.000, cut to a close-up. Exactly one person is visible: @林逸; "
        "@林老头 remains off-screen. @林逸 is the ACTIVE SPEAKER; puzzled: <d>[Chinese]为什么？</d>")
    refs = [("林老头", "old"), ("林逸", "young")]
    bound = h3.bind_voice_references(prompt, refs)
    result = h3.pin_speaking_turns(bound, refs)
    (_, first), (_, second) = h3._shots(result)
    assert "Only <Picture 3> speaks and lip-syncs using <Audio 1>" in first
    assert "<Picture 2>'s lips stay closed and jaw still" in first
    assert "jaw works" not in first and "his head tilts" in first
    assert "Only <Picture 2> speaks and lip-syncs using <Audio 2>" in second
    assert "jaw still" not in second
    assert re.findall(r"<d>.*?</d>", result) == re.findall(r"<d>.*?</d>", prompt)
    assert h3.pin_speaking_turns(result, refs) == result


def test_three_people_only_the_active_speaker_moves_their_lips_and_the_cup_action_stays():
    draft = ("integrated_multimodal_description:\n"
             "[Shot 1] Exactly three people are visible: @林逸, @叶青 and @林老头. "
             "@林逸 opens his mouth to speak, then raises the cup. @叶青's lips part, her eyes widen. "
             "@林老头 (S3) is the ACTIVE SPEAKER; gentle: <d>[Chinese]别急，慢点喝。</d>")
    bound = h3.bind_pictures(draft, [("林逸", "character", 4), ("林老头", "character", 2), ("叶青", "character", 3)])
    result = h3.pin_speaking_turns(bound, [("叶青", "girl"), ("林老头", "old")])
    assert "Only <Picture 2> speaks and lip-syncs using <Audio 2>" in result
    for n in (3, 4):
        assert f"<Picture {n}>'s lips stay closed and jaw still" in result
    assert "opens his mouth" not in result and "lips part" not in result
    assert "then raises the cup" in result and "her eyes widen" in result
    assert "<d>[Chinese]别急，慢点喝。</d>" in result
    assert h3.pin_speaking_turns(result, [("叶青", "girl"), ("林老头", "old")]) == result


def test_three_party_handoff_binds_listeners_per_line_and_leaves_an_occluded_or_unknown_cast_alone():
    draft = ("integrated_multimodal_description:\n"
             "[Shot 1] Exactly three people are visible: @阿青, @大海 and @小叶. "
             "@小叶 is the ACTIVE SPEAKER: <d>[Chinese]你也去？</d> Her lips close. "
             "@阿青 is the ACTIVE SPEAKER: <d>[Chinese]走吧。</d>")
    bound = h3.bind_pictures(draft, [("阿青", "character", 1), ("大海", "character", 2), ("小叶", "character", 3)])
    refs = [("小叶", "young"), ("阿青", "girl")]
    first, second = h3.pin_speaking_turns(bound, refs).split("Her lips close.")
    assert "Only <Picture 3> speaks and lip-syncs using <Audio 1> for this line" in first
    assert "Only <Picture 1> speaks and lip-syncs using <Audio 2> for this line" in second
    assert "<Picture 1> and <Picture 2> keep lips closed" in first
    assert "<Picture 2> and <Picture 3> keep lips closed" in second
    for replacement in ("a stranger", "<Picture 2>'s shoulder"):
        unclear = bound.replace("visible: <Picture 1>, <Picture 2>", "visible: <Picture 1>, " + replacement)
        assert h3.pin_speaking_turns(unclear, refs) == unclear


def test_visible_listener_without_a_voice_reference():
    prompt = _bound("[Shot 1] Exactly two people are visible: @林逸 and @林老头. "
                    "@林逸 clenches his fist. @林老头 (S1) is the ACTIVE SPEAKER; calm: <d>[Chinese]好了。</d>")
    result = h3.pin_speaking_turns(prompt, [])
    assert "<Picture 2>'s lips stay closed and jaw still" in result
    assert "Only <Picture 3> speaks and lip-syncs" in result and "<Audio" not in result


def test_solo_speech_keeps_the_face_above_the_action_while_silent_inserts_stay_intact():
    draft = (
        "Scene：@堂屋\nCharacters：@林逸, @林老头\nintegrated_multimodal_description:\n"
        "[Shot 1] Exactly one person is visible: @林老头. Slow Tilt Up from two notes to his raised brow. "
        "@林老头 (S1) is the ACTIVE SPEAKER: <d>[Chinese]这是酬劳。</d>\n"
        "[Shot 2] Exactly one person is visible: @林逸. Tilt Up as he counts. "
        "@林逸 (S2) is the ACTIVE SPEAKER: <d>[Chinese]两百？</d>\n"
        "[Shot 3] Hands only. Tilt Up from the table to the window.\n"
        "overall_soundscape:\nQuiet."
    )
    refs = [("林逸", "character", 1), ("林老头", "character", 2)]
    out = h3.pin_speaking_turns(h3.bind_pictures(draft, refs), [])
    assert out.count("Tilt Up") == 1 and "Tilt Up from the table to the window." in out
    assert "two notes" in out and "his raised brow" in out and "as he counts" in out
    assert "final syllable" in out and "hair" in out and "wardrobe" in out
    assert re.findall(r"<d>.*?</d>", out) == re.findall(r"<d>.*?</d>", draft)
    assert "Slow Tilt Up from two notes" in h3.pin_speaking_turns(h3.bind_pictures(draft, refs, opening_frame=True), [])


def test_two_speakers_in_one_shot_hand_off_after_closing_lips():
    prompt = h3.bind_pictures(
        "integrated_multimodal_description:\n[Shot 1] Exactly two people are visible: @小平头 and @麻子脸. "
        "@林逸 remains off-screen in place. @小平头 (S4) is the ACTIVE SPEAKER; brisk: "
        "<d>[Chinese]四万九除以二，就是两万四千五。</d> His lips close. @麻子脸 immediately nods. "
        "@麻子脸 (S3) is the ACTIVE SPEAKER; firm: <d>[Chinese]不少了，我同意了。</d>\n"
        "overall_soundscape:\nQuiet.",
        [("麻子脸", "character", 3), ("小平头", "character", 4)],
    )
    refs = [("小平头", "sample")]
    result = h3.pin_speaking_turns(prompt, refs)
    first, second = result.split("His lips close.")
    assert "Only <Picture 4> speaks and lip-syncs using <Audio 1> for this line" in first
    assert "<Picture 3>'s lips stay closed and jaw still" in first
    assert "<Picture 3> immediately nods." in second
    assert "Only <Picture 3> speaks and lip-syncs for this line" in second
    assert "<Picture 4>'s lips stay closed and jaw still" in second
    assert re.findall(r"<d>.*?</d>", result) == re.findall(r"<d>.*?</d>", prompt)
    assert h3.pin_speaking_turns(result, refs) == result


def test_three_clear_turns_in_one_take_each_use_the_right_face_and_timbre():
    prompt = _bound(
        "[Shot 1] Exactly two people are visible: @林逸 and @林老头. "
        "@林逸 (S1) is the ACTIVE SPEAKER: <d>[Chinese]我去？</d> His lips close. "
        "@林老头 (S2) is the ACTIVE SPEAKER: <d>[Chinese]就你。</d> His lips close. "
        "@林逸 (S1) is the ACTIVE SPEAKER: <d>[Chinese]好。</d>")
    refs = [("林老头", "old"), ("林逸", "young")]
    result = h3.pin_speaking_turns(prompt, refs)
    assert result.count("Only <Picture 2> speaks and lip-syncs using <Audio 2> for this line") == 2
    assert result.count("Only <Picture 3> speaks and lip-syncs using <Audio 1> for this line") == 1
    assert h3.pin_speaking_turns(result, refs) == result
    ambiguous = prompt.replace("</d> His lips close.", "</d>", 1)
    assert h3.pin_speaking_turns(ambiguous, refs) == ambiguous


def test_shared_model_speaker_number_does_not_override_distinct_visible_people():
    draft = ("[Shot 1] Exactly two people are visible: @林逸 and @林老头. "
             "@林逸 (S2) is the ACTIVE SPEAKER: <d>[Chinese]你去。</d>\n"
             "[Shot 2] Exactly two people are visible: @林逸 and @林老头. "
             "@林逸 (S2) is the ACTIVE SPEAKER: <d>[Chinese]我去？</d>")
    refs = [("林老头", "old"), ("林逸", "young")]
    directed = h3.direct_voiceovers(draft, ["林老头：你去。", "林逸：我去？"], refs)
    result = h3.pin_speaking_turns(_bound(directed), refs)
    assert "S2, ACTIVE SPEAKER" not in result
    assert "Only <Picture 3> speaks and lip-syncs using <Audio 1>" in result
    assert "Only <Picture 2> speaks and lip-syncs using <Audio 2>" in result


def test_handoff_requires_two_distinct_visible_speakers_and_no_voice_over():
    prompt = _bound(
        "[Shot 1] Exactly two people are visible: @林逸 and @林老头. "
        "@林逸 is the ACTIVE SPEAKER; eager: <d>[Chinese]我去！</d> His lips close. "
        "@林老头 is the ACTIVE SPEAKER; calm: <d>[Chinese]好。</d>")
    for bad in (
        prompt.replace("and <Picture 3>.", "and <Picture 3>'s shoulder."),
        prompt.replace("and <Picture 3>.", "and <Picture 3>, hands only."),
        prompt.replace("calm:", "off-screen:"),
        prompt.replace("eager:", "voice-over:"),
        prompt.replace("<Picture 3> is the ACTIVE", "<Picture 2> is the ACTIVE"),
    ):
        assert h3.pin_speaking_turns(bad, []) == bad


def test_two_thought_tags_do_not_prevent_the_visible_reply_from_being_bound():
    draft = ("[Shot 1] Exactly two people are visible: @林逸 and @林老头. "
             "@林逸 (S1) whispers: <d>[Chinese]怎么回事？</d> "
             "@林逸 (S1) whispers: <d>[Chinese]不能等了。</d> "
             "@林老头 (S2) is the ACTIVE SPEAKER: <d>[Chinese]坐下。</d>")
    refs = [("林老头", "old"), ("林逸", "young")]
    directed = h3.direct_voiceovers(draft, ["林逸（内心）：怎么回事？不能等了。\n林老头：坐下。"], refs)
    result = h3.pin_speaking_turns(_bound(directed), refs)
    before, answer = result.rsplit(h3.VOICEOVER_CLOSURE, 1)
    assert "lip-syncs" not in before
    assert "Only <Picture 3> speaks and lip-syncs using <Audio 1> for this line" in answer
    assert "<Picture 2>'s lips stay closed and jaw still" in answer
    assert h3.pin_speaking_turns(result, refs) == result


def test_announcement_then_dialogue_pins_only_the_visible_answer_in_the_same_shot():
    draft = ("[Shot 1] Exactly two people are visible: @林逸 and @林老头. "
             "PA announcement (S1), audio only: <d>[Chinese]即将到站。</d> "
             "@林逸 (S2) is the ACTIVE SPEAKER; eager: <d>[Chinese]准备下车。</d>")
    refs = [("林逸", "young"), ("旁白", "pa")]
    directed = h3.direct_voiceovers(draft, ["列车广播：即将到站。林逸：准备下车。"], refs)
    bound = h3.bind_voice_references(_bound(directed), refs)
    result = h3.pin_speaking_turns(bound, refs)
    pa, answer = result.split(h3.VOICEOVER_CLOSURE)
    assert "<Audio 2>" in pa and "speaks and lip-syncs" not in pa
    assert "Only <Picture 2> speaks and lip-syncs using <Audio 1> for this line" in answer
    assert "<Picture 3>'s lips stay closed and jaw still" in answer
    assert h3.pin_speaking_turns(result, refs) == result
    hidden = bound.replace("and <Picture 3>.", "and <Picture 3>, hands only.")
    assert h3.pin_speaking_turns(hidden, refs) == hidden


def test_one_visible_actor_has_separate_speech_and_thought_in_one_take():
    draft = ("integrated_multimodal_description:\n[Shot 1] Exactly one person is visible: @沈宁. "
             "@沈宁 (S1) is the ACTIVE SPEAKER; firm: <d>[Chinese]好。</d> "
             "Internal voice-over (S1): <d>[Chinese]好。</d>\noverall_soundscape:\nQuiet.")
    refs = [("沈宁", "sample")]
    directed = h3.direct_voiceovers(draft, ["沈宁：好。沈宁（心声）：好。"], refs)
    pictured = h3.bind_pictures(directed, [("沈宁", "character", 1)])
    result = h3.pin_speaking_turns(h3.bind_voice_references(pictured, refs), refs)
    spoken, thought, _ = result.split("<d>[Chinese]好。</d>")
    assert "Only <Picture 1> speaks and lip-syncs using <Audio 1> for this line" in spoken
    assert "audio only using <Audio 1>" in thought and "ACTIVE SPEAKER" not in thought


def test_no_assumed_lip_sync_for_narration_hidden_or_ambiguous_speakers():
    prompt = _bound(
        "[Shot 1] Exactly two people are visible: @林逸 and @林老头. Both wait.\n\n"
        "[Shot 2] Exactly one person is visible: @林逸. @林老头 is the ACTIVE SPEAKER; "
        "off-screen: <d>[Chinese]回来。</d>\n\n"
        "[Shot 3] Exactly one person is visible: @林逸. @林逸 is the ACTIVE SPEAKER; "
        "voice-over: <d>[Chinese]我该怎么办？</d>\n\n"
        "[Shot 4] Exactly two people are visible: @林逸 and @林老头. "
        "@林逸 is the ACTIVE SPEAKER; eager: <d>[Chinese]我去！</d> "
        "@林老头 is the ACTIVE SPEAKER; calm: <d>[Chinese]好。</d>")
    assert h3.pin_speaking_turns(prompt, []) == prompt
