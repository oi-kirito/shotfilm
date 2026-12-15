from types import SimpleNamespace as Row
from unittest.mock import AsyncMock, Mock

import pytest

from app.models import ProjectAsset, ProjectClip, ProjectFragment
from app.services import h3_official as h3
from app.services.tasks.context import TaskContext
from app.services.tasks.handlers import comic


@pytest.mark.asyncio
async def test_train_announcement_and_inner_voice_have_no_visible_speaker(monkeypatch):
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
        ProjectFragment(index=2, duration_sec=3, body="林逸看过去。\n林逸（内心）：一米六五左右，身材高挑。"),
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
    assert spoken.startswith(" She raises her hand. @沈宁 (S1) is the ACTIVE SPEAKER:")
    assert "lips closed" not in spoken
    assert h3.direct_voiceovers(draft, ["沈宁（内心）：另一句话。\n沈宁：等等。"], []) == draft


def test_thought_only_clip_does_not_link_a_voice_id_to_a_face_in_the_preamble():
    draft = ("Characters：@沈宁\nintegrated_multimodal_description:\n"
             "All lines belong exclusively to @沈宁 (S1) as audio-only inner speech. "
             "@沈宁 turns to the window.\n[Shot 1] Exactly one person is visible: @沈宁. "
             "@沈宁 (S1), inner voice, audio-only: <d>[Chinese]真奇怪。</d>")
    text = h3.direct_voiceovers(draft, ["沈宁（心声）：真奇怪。"], [("沈宁", "sample")])
    assert "@沈宁 (S1)" not in text and "@沈宁 turns to the window." in text
    assert "Internal voice-over (S1)" in text and text.count("真奇怪。") == 1
