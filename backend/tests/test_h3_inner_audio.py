from types import SimpleNamespace as Row
from unittest.mock import AsyncMock, Mock

import pytest

from app.models import ProjectAsset, ProjectClip, ProjectFragment
from app.services import h3_official as h3
from app.services.tasks.context import TaskContext
from app.services.tasks.handlers import comic


@pytest.mark.asyncio
@pytest.mark.parametrize("prefix", [
    "林逸（内心）：", "【心声】林逸：", "林逸：（内心独白）", "林逸：[O.S.]",
    "【林逸】（心声）：", "林逸（心里想）：", "林逸内心独白：",
    "【林逸·心声】", "[林逸 | O.S.] ", "【林逸】（心中暗道）", "心声（林逸）：",
    "林逸（心里嘀咕，苦笑）：", "【心声·林逸】", "（林逸OS）",
])
async def test_train_announcement_and_inner_voice_have_no_visible_speaker(monkeypatch, prefix):
    people = [
        ProjectAsset(id="a", project_id="p", name="林逸", kind="character", image_url="/1.jpg", voice_key="male_steady"),
        ProjectAsset(id="b", project_id="p", name="听歌女孩", kind="character", image_url="/2.jpg", aliases=["女孩"]),
    ]
    result = Mock()
    result.scalars.return_value.all.return_value = people
    session = Row(execute=AsyncMock(return_value=result), get=AsyncMock(return_value=None))
    monkeypatch.setattr(comic.storage, "public_voice_sample_url", lambda path: path.name)
    members = [
        ProjectFragment(index=1, duration_sec=4, body="林逸起身。\n火车广播（系统播报）：前方到站松山站。"),
        ProjectFragment(index=2, duration_sec=3, body=f"林逸看过去。\n{prefix}一米六五左右，身材高挑。"),
    ]
    clip = ProjectClip(project_id="p", referenced_asset_ids=["a", "b"], shots=[
        {"body": f.body, "duration": f.duration_sec} for f in members
    ], prompt=(
        "Scene：火车\nCharacters：@林逸, @听歌女孩\nH3 Mode：T2VA\nintegrated_multimodal_description:\n"
        "[Shot 1] Exactly one person is visible: @林逸. The train PA system (S1), audio-only: "
        "<d>[Chinese]前方到站松山站。</d>\n\n"
        "[Shot 2] At 00:04.000, cut. Exactly two people are visible: @林逸 and @听歌女孩. "
        "He glances up. @林逸 (S2), internal monologue, audio-only, quietly: "
        "<d>[Chinese]一米六五左右，身材高挑。</d> Lip-sync: None.\n\noverall_soundscape:\nTrain."
    ))
    refs = await comic._clip_audio_refs(session, clip, members, public_samples=True, include_narrator=True)
    assert [who for who, _ in refs] == ["林逸", "旁白"]
    assert refs[0][1] == "male_steady.mp3"
    text, speech = await comic._clip_video_prompt(
        session, clip, members, project=Row(id="p", config_json={}), profile=comic.H3, audio_refs=refs)
    submit = AsyncMock(return_value=Row(id="child"))
    monkeypatch.setattr(comic, "create_task_run", submit)
    ctx = TaskContext(session, Row(user_id="user", result={}, payload={}), None)
    workflow = Row(id="workflow", workflow_json={
        "1": {"class_type": "MiniMaxH3AudioConditioningT8", "inputs": {}},
    }, field_map={})
    await comic.ComicRenderEpisode()._queue_comfy_video(
        ctx, project=Row(id="p", config_json={}), workflow=workflow, prompt=text,
        first_frame_url=None, last_frame_url=None, reference_image_urls=["/1.jpg", "/2.jpg"],
        duration=7, audio_refs=refs, stage="submit")
    payload = submit.call_args.kwargs["payload"]
    assert payload["voice_reference_speakers"] == ["林逸", "旁白"]
    assert payload["ref_audio_urls"] == [url for _, url in refs]
    final = payload["prompt"]
    (_, pa), (_, thought) = h3._shots(final)
    assert not speech and "PA announcement (S1)" in pa and "<Audio 2>" in pa
    assert "Internal voice-over (S2)" in thought and "<Audio 1>" in thought
    assert "<Picture 1> (S2)" not in thought and "Only <Picture 1> speaks" not in final
    assert "He glances up." in thought and "lips closed" in thought and "subtitles" in thought
    assert "quietly" in thought
    assert "ACTIVE SPEAKER" not in final and final.count("<d>") == final.count("</d>") == 2
    assert "internal monologue, audio-only" in clip.prompt
    members[1].body = "女孩（OS）：怎么回事？"
    people[1].voice_key = "female_bright"
    refs = await comic._clip_audio_refs(session, clip, members[1:], public_samples=True, include_narrator=True)
    assert refs == [("女孩", "female_bright.mp3")]


@pytest.mark.asyncio
async def test_untimed_legacy_voiceover_does_not_drive_a_visible_face():
    clip = ProjectClip(project_id="p", shots=[{"speech": [
        {"speaker": "林逸", "speech_type": "voice_over", "text": "走错了。"},
    ]}], prompt=("integrated_multimodal_description:\n[Shot 1] Exactly one person is visible: @林逸. "
                 "@林逸 (S1) is the ACTIVE SPEAKER: <d>[Chinese]走错了。</d>\noverall_soundscape:\nRain."))
    text, speech = await comic._clip_video_prompt(
        None, clip, [], project=Row(config_json={"h3_prompt_mode": "official"}), profile=comic.H3,
        audio_refs=[("林逸", "/voice.mp3")])
    assert not speech and "ACTIVE SPEAKER" not in text
    assert "audio only using <Audio 1>" in text and text.count("走错了。") == 1
    assert h3.VOICEOVER_CLOSURE in text


def test_already_directed_audio_turns_rebind_the_latest_sample_order_without_touching_the_reply():
    draft = ("Scene：车厢\nCharacters：@林默, @叶青\nintegrated_multimodal_description:\n"
             "[Shot 1] Exactly one person is visible: @叶青. @叶青 (S2) is the ACTIVE SPEAKER: "
             "<d>[Chinese]听得见吗？</d> @林默 (S1) is the ACTIVE SPEAKER: "
             "<d>[Chinese]我在。</d> @叶青 (S2) is the ACTIVE SPEAKER: <d>[Chinese]别说话。</d>\n"
             "overall_soundscape:\nRain.")
    script = ["叶青：听得见吗？耳机里的林默：我在。叶青（心声）：别说话。"]
    voices = [("林默", "m"), ("叶青", "y")]
    first = h3.direct_voiceovers(draft, script, voices)
    for refs in (voices[::-1], voices[:1], voices[1:], [], voices):
        latest = h3.direct_voiceovers(first, script, refs)
        assert latest == h3.direct_voiceovers(draft, script, refs)
        assert latest.count("is the ACTIVE SPEAKER") == 1
        assert latest.count("using <Audio") == len(refs)
    assert "听得见吗？</d>\nFor the following audio-only line" in first
    assert first.count("For the following audio-only line") == 2
    assert first.count(h3.VOICEOVER_CLOSURE) == 2
    legacy = first.replace("\nFor the following audio-only line,", " During this line")
    assert h3.direct_voiceovers(legacy, script, voices[::-1]) == h3.direct_voiceovers(draft, script, voices[::-1])


def test_same_words_spoken_then_thought_preserve_only_real_lip_sync():
    draft = ("Scene：街道\nCharacters：@林逸, @阿林\nH3 Mode：T2VA\nintegrated_multimodal_description:\n"
             "[Shot 1] Exactly one person is visible: @林逸. @林逸 (S1) is the ACTIVE SPEAKER: "
             "<d>[Chinese]真的吗？</d>\n\n[Shot 2] At 00:03.000, cut. Exactly one person is visible: @林逸. "
             "@林逸 (S1) is the ACTIVE SPEAKER: <d>[Chinese]真的吗？</d>\n\noverall_soundscape:\nNone.")
    refs = [("林逸", "sample")]
    directed = h3.direct_voiceovers(draft, ["林逸：真的吗？", "林逸（OS，疑惑）：真的吗？"], refs)
    pictured = h3.bind_pictures(directed, [("林逸", "character", 1), ("阿林", "character", 2)])
    final = h3.pin_speaking_turns(h3.bind_voice_references(pictured, refs), refs)
    (_, spoken), (_, thought) = h3._shots(final)
    assert "Only <Picture 1> speaks and lip-syncs using <Audio 1>" in spoken
    assert "ACTIVE SPEAKER" not in thought and "Internal voice-over" in thought and "<Audio 1>" in thought
    assert final.count("<d>[Chinese]真的吗？</d>") == 2
    assert not comic.dialogue_reverse_cut("林逸（内心）：真的吗？", "阿林：当然了。")
    assert not comic._official_speakers("火车广播（系统播报）：松山站到了。")


def test_one_shot_changes_from_thought_to_real_dialogue_without_muting_it():
    draft = ("[Shot 1] Exactly one person is visible: @沈宁. Her eyes narrow. "
             "Internal voice-over (S1), audio only: <d>[Chinese]得冷静。</d> "
             "She raises her hand. @沈宁 (S1) is the ACTIVE SPEAKER: <d>[Chinese]等等。</d>")
    text = h3.direct_voiceovers(draft, ["沈宁（内心）：得冷静。\n沈宁：等等。"], [("沈宁", "sample")])
    thought, spoken = text.split("</d>", 1)
    assert "Internal voice-over (S1)" in thought and "<Audio 1>" in thought and "lips closed" in thought
    assert spoken.startswith(" while all visible lips remain completely closed. She raises her hand. @沈宁 (S1) is the ACTIVE SPEAKER:")
    assert "lips closed" not in spoken
    assert h3.direct_voiceovers(draft, ["沈宁（内心）：另一句话。\n沈宁：等等。"], []) == draft


def test_voiceover_survives_recut_without_turning_the_listener_into_the_speaker():
    draft = ("[Shot 1] The train slows. @林逸 (S1) opens his mouth and whispers: <d>[Chinese]到站了吗？</d> "
             "@女孩 (S2) is the ACTIVE SPEAKER: <d>[Chinese]到了。</d>")
    bodies = ["林逸（内心）：到站了吗？", "女孩：到了。"]
    text = h3.direct_voiceovers(draft, bodies, [("林逸", "/voice.wav")])
    assert "opens his mouth" not in text
    assert "says in an off-screen voiceover: <d>[Chinese]到站了吗？</d> while all visible lips remain completely closed." in text
    assert "Internal voice-over (S1), audio only using <Audio 1>" in text
    assert text.endswith("@女孩 (S2) is the ACTIVE SPEAKER: <d>[Chinese]到了。</d>")
    assert h3.direct_voiceovers(text, bodies, [("林逸", "/voice.wav")]) == text
    assert h3.direct_voiceovers(draft, bodies[::-1], []) == draft


def test_inner_voice_survives_punctuation_and_split_dialogue_tags_before_a_spoken_reply():
    draft = ("[Shot 1] Exactly two people are visible: @林逸 and @苏晚. "
             "@林逸 (S1) is the ACTIVE SPEAKER: <d>[Chinese]来不及了...</d> "
             "@林逸 (S1) whispers: <d>[Chinese]不能再等了!</d> "
             "@苏晚 (S2) is the ACTIVE SPEAKER: <d>[Chinese]你先走吧。</d>")
    source = ["林逸（心声）：来不及了……不能再等了！\n苏晚：你先走吧。"]
    refs = [("苏晚", "a"), ("林逸", "b")]
    text = h3.direct_voiceovers(draft, source, refs)
    assert text.count("Internal voice-over") == 2
    assert text.count(h3.VOICEOVER_CLOSURE) == text.count("<Audio 2>") == 2
    assert text.count("ACTIVE SPEAKER") == 1 and "@苏晚 (S2) is the ACTIVE SPEAKER" in text
    assert "来不及了..." in text and "不能再等了!" in text
    assert h3.direct_voiceovers(text, source, refs) == text


def test_merge_only_consecutive_lines_of_the_same_channel_and_person():
    draft = "[Shot 1] @林逸 (S1) whispers: <d>[Chinese]车来了，我该走吗？</d>"
    first = "林逸（内心）：车来了。"
    thought = h3.direct_voiceovers(draft, [first, "林逸（内心）：我该走吗？"], [])
    assert "Internal voice-over" in thought and thought.count("<d>") == 1
    for second in ("林逸：我该走吗？", "苏晚（内心）：我该走吗？", "林逸（内心）：你该走吗？"):
        assert h3.direct_voiceovers(draft, [first, second], []) == draft
    assert h3.direct_voiceovers(draft.replace("车来了", "3.14"), ["林逸（内心）：314，我该走吗？"], []) == draft.replace("车来了", "3.14")


def test_repair_finds_swapped_turns_or_a_single_tag_combining_thought_and_reply():
    draft = "Scene：@车站\nCharacters：@沈青, @小雪\nintegrated_multimodal_description:\n[Shot 1] "
    source = "沈青（心声）：来了吗？\n小雪：来了。"

    def turns(body, script=source):
        lines = h3.card_dialogue([script])
        return [msg for kind, msg in h3.repair_issues(draft + body, source=script, lines=lines) if kind == "turns"]

    merged = "<d>[Chinese]来了吗？来了。</d>"
    assert turns(merged)
    assert turns(merged, "沈青（心声）：来了吗？\n沈青：来了。")
    assert turns("<d>[Chinese]来了。</d><d>[Chinese]来了吗？</d>")
    assert not turns(merged, "沈青（心声）：来了吗？\n沈青（心声）：来了。")
    assert not turns("<d>[Chinese]来了吗？</d><d>[Chinese]来了。</d>")


def test_dialogue_audit_counts_repeated_words_and_excludes_language_labels():
    draft = "[Shot 1] <d>[Chinese]别走。</d>"
    assert h3.missing_dialogue(draft, ["别走。", "别走。"]) == ["别走。"]
    assert h3.missing_dialogue(draft, ["Chinese"]) == ["Chinese"]
    assert not h3.missing_dialogue(draft + "<d>[Chinese]别走。</d>", ["别走。", "别走。"])
    assert not h3.missing_dialogue("<d>[Chinese]等</d><d>[Chinese]一下。</d>", ["等一下。"])


def test_correct_only_an_explicit_wrong_visible_speaker_when_the_script_line_matches():
    draft = ("[Shot 1] Exactly two people are visible: @林逸 and @林老头. @林逸 watches. "
             "@林逸 (S2) is the ACTIVE SPEAKER; calmly: <d>[Chinese]坐下。</d>")
    text = h3.direct_voiceovers(draft, ["林老头：坐下。"], [])
    assert "@林逸 watches. @林老头 (S2) is the ACTIVE SPEAKER; calmly:" in text
    assert h3.direct_voiceovers(draft, ["林老头：走吧。"], []) == draft
    assert h3.direct_voiceovers(draft, ["小陈：坐下。"], []) == draft
    assert h3.direct_voiceovers(text, ["林老头：坐下。"], []) == text


def test_reaction_shot_keeps_the_others_line_offscreen_then_lip_syncs_only_the_reply():
    draft = ("Scene：车厢\nCharacters：@林逸, @女孩\nintegrated_multimodal_description:\n"
             "[Shot 1] Exactly one person is visible: @女孩. @女孩 raises her eyes. "
             "@女孩 (S2) is the ACTIVE SPEAKER; softly: <d>[Chinese]要下车吗？</d> "
             "@女孩 (S2) is the ACTIVE SPEAKER; briskly: <d>[Chinese]等一下。</d>\n"
             "overall_soundscape:\nRain.")
    refs = [("女孩", "b"), ("林逸", "a")]
    source = ["林逸：要下车吗？女孩：等一下。"]
    text = h3.direct_voiceovers(draft, source, refs)
    assert h3.direct_voiceovers(text, source, refs) == text
    assert "@女孩 raises her eyes." in text
    pictured = h3.bind_pictures(text, [("林逸", "character", 3), ("女孩", "character", 1)])
    final = h3.pin_speaking_turns(h3.bind_voice_references(pictured, refs), refs)
    question, answer = h3._shots(final)[0][1].split(h3.VOICEOVER_CLOSURE)
    assert "ACTIVE SPEAKER" not in question and "(S2)" not in question
    assert "Off-screen voice" in question and "using <Audio 2>" in question
    assert "Only <Picture 1> speaks and lip-syncs using <Audio 1> for this line" in answer
    assert final.count("要下车吗？") == final.count("等一下。") == 1


def test_inner_label_on_a_known_name_with_an_inline_action_preserves_the_visible_reply():
    prompt = ("Characters：@林逸, @小兰\nintegrated_multimodal_description:\n"
              "[Shot 1] @林逸 is the ACTIVE SPEAKER: <d>[Chinese]太晚了。</d> "
              "@小兰 is the ACTIVE SPEAKER: <d>[Chinese]快走！</d>\noverall_soundscape:\nStation.")
    text = h3.direct_voiceovers(prompt, ["林逸内心独白：太晚了。△车门关闭。小兰：快走！"], [("林逸", "a"), ("小兰", "b")])
    first, reply = text.split(h3.VOICEOVER_CLOSURE)
    assert "ACTIVE SPEAKER" not in first and "using <Audio 1>" in first
    assert "@小兰" in reply and "快走！" in reply


def test_reaction_shot_needs_a_complete_visible_cast_and_a_known_voice():
    body = ("[Shot 1] Exactly one person is visible: @女孩. "
            "@女孩 (S2) is the ACTIVE SPEAKER; softly: <d>[Chinese]要下车吗？</d>")
    draft = "Characters：@林逸, @女孩\n" + body
    assert "Off-screen voice" in h3.direct_voiceovers(draft, ["林逸：要下车吗？"], [])
    for original, source in [(draft.replace("one person is", "two people are"), "林逸：要下车吗？"),
                             (draft, "陌生人：要下车吗？"), (draft, "林逸：不要走。")]:
        assert h3.direct_voiceovers(original, [source], []) == original


def test_mixed_short_replies_and_named_thoughts_reach_the_same_voice_slots():
    body = "△ 车门关上。林默：等等。叶青（心声）：又晚了。\n林默：嗯\n叶青：走"
    member = Row(index=1, body=body)
    lines = comic._shot_script_lines(member, {})
    assert lines == [
        ("林默", "等等。", "dialogue"), ("叶青", "又晚了。", "inner"),
        ("林默", "嗯", "dialogue"), ("叶青", "走", "dialogue"),
    ]
    assert comic._audio_speakers(Row(shots=[]), [member], include_narrator=True) == ["林默", "叶青"]
    vo, spoken = comic._body_speech_maps([member])
    assert vo == {"又晚了。"} and ("林默", "嗯") in spoken and ("叶青", "走") in spoken


def test_known_long_owner_is_not_lost_beside_a_shorter_name():
    body = "教室门框位置：左侧\n林默：等一下。\nMary Jane（内心）：别回头。\n阿卜杜拉·穆罕默德：嗯"
    shot = {
        "character_states": [{"character_name": "Mary Jane"}],
        "speech": [{"speaker": "阿卜杜拉·穆罕默德", "text": "嗯"}],
    }
    assert comic._shot_script_lines(Row(body=body), shot) == [
        ("林默", "等一下。", "dialogue"), ("Mary Jane", "别回头。", "inner"), ("阿卜杜拉·穆罕默德", "嗯", "dialogue")
    ]


def test_missing_speaker_marker_requires_matching_single_visible_actor_and_reply():
    body = "[Shot 1] Exactly one person is visible: @叶青. She replies: <d>[Chinese]好</d>"
    source = ["叶青：好"]
    result = h3.direct_voiceovers(body, source, [])
    assert "@叶青 is the ACTIVE SPEAKER" in result
    assert h3.direct_voiceovers(result, source, []) == result
    assert h3.direct_voiceovers(body, ["陆云：好"], []) == body
    for text in [body.replace("one person is", "two people are").replace("@叶青.", "@叶青 and @林默."),
                 body.replace("@叶青.", "@叶青's back."), body.replace("好", "不行。"),
                 body.replace("She replies", "Off-screen, she replies"), body.replace("She replies", "She watches"),
                 body.replace("She replies", "The PA says")]:
        assert h3.direct_voiceovers(text, source, []) == text


def test_voice_and_visible_actor_accept_known_names_with_spaces():
    draft = ("Characters: @Mary Jane, @Anne Shirley\n[Shot 1] Exactly two people are visible: "
             "@Mary Jane and @Anne Shirley. @Mary Jane is the ACTIVE SPEAKER: <d>[Chinese]你是谁？</d>")
    result = h3.direct_voiceovers(draft, ["@Anne Shirley：你是谁？"], [])
    assert "@Anne Shirley is the ACTIVE SPEAKER" in result


def test_thought_only_clip_does_not_link_a_voice_id_to_a_face_in_the_preamble():
    draft = ("Characters：@沈宁\nintegrated_multimodal_description:\n"
             "All lines belong exclusively to @沈宁 (S1) as audio-only inner speech. "
             "@沈宁 turns to the window.\n[Shot 1] Exactly one person is visible: @沈宁. "
             "@沈宁 (S1), inner voice, audio-only: <d>[Chinese]真奇怪。</d>")
    text = h3.direct_voiceovers(draft, ["沈宁（心声）：真奇怪。"], [("沈宁", "sample")])
    assert "@沈宁 (S1)" not in text and "@沈宁 turns to the window." in text
    assert "Internal voice-over (S1)" in text and text.count("真奇怪。") == 1
