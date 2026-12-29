"""核对轻语母模板短写发言、闭口交接和正式提交的音色图位。"""

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.services import h3_official as h3


REFS = [("叶青", "y.mp3"), ("林逸", "l.mp3")]
CAST = "Exactly two people are visible: @林逸 and @叶青."


def _draft(lines, cast=CAST):
    return ("Scene: Station\nCharacters: @林逸, @叶青\nDuration: 5 seconds\n"
            "Scene Layout: Closed Cast Lock: Exactly two unique human beings.\n"
            "integrated_multimodal_description:\n[Shot 1] " + cast + " " + lines +
            "\noverall_soundscape: Rain.\nnon_diegetic_music: None.")


def _submitted(directed):
    pictures = h3.bind_pictures(directed, [("林逸", "character", 1), ("叶青", "character", 2)])
    return h3.pin_speaking_turns(h3.bind_voice_references(pictures, REFS), REFS)


@pytest.mark.parametrize("verb", ["says", "replies", "asks", "whispers", "answers"])
def test_explicit_short_turn_binds_the_person_in_the_script_without_losing_the_delivery(verb):
    draft = _draft(f"@林逸 nods. @林逸 (S7) {verb}: <d>[English]Wait!</d>")
    script = ["叶青：Wait!"]
    directed = h3.direct_voiceovers(draft, script, REFS)
    assert h3.direct_voiceovers(directed, script, REFS) == directed
    shot = h3._shots(_submitted(directed))[0][1]
    assert "Only <Picture 2> speaks and lip-syncs using <Audio 1>" in shot
    assert "<Picture 1>'s lips stay closed and jaw still" in shot
    assert "<Picture 1> nods." in shot and f"{verb}: <d>[English]Wait!</d>" in shot
    assert shot.count("Wait!") == 1


@pytest.mark.parametrize("close", [". His lips close.", "@林逸's lips close.", "@林逸’s lips close."])
def test_a_clear_handoff_keeps_both_voice_slots_even_with_sentence_punctuation(close):
    draft = _draft("@林逸 (S1) is the ACTIVE SPEAKER: <d>[Chinese]走？</d> "
                   + close + " @叶青 (S2) is the ACTIVE SPEAKER: <d>[Chinese]走。</d>")
    final = _submitted(draft)
    first, reply = h3._shots(final)[0][1].split("</d>", 1)
    assert "Only <Picture 1> speaks and lip-syncs using <Audio 2> for this line" in first
    assert "Only <Picture 2> speaks and lip-syncs using <Audio 1> for this line" in reply
    assert h3.pin_speaking_turns(final, REFS) == final


def test_the_listener_closing_instead_of_the_speaker_is_not_a_clear_handoff():
    draft = _draft("@林逸 (S1) is the ACTIVE SPEAKER: <d>[Chinese]走？</d> "
                   "@叶青's lips close. @叶青 (S2) is the ACTIVE SPEAKER: <d>[Chinese]走。</d>")
    assert "speaks and lip-syncs" not in _submitted(draft)


@pytest.mark.parametrize("marker", ["is the ACTIVE SPEAKER", "says"])
def test_correcting_a_swapped_speaker_also_reassigns_the_immediately_adjacent_listener_rule(marker):
    draft = _draft("@叶青 nods. @叶青's lips stay closed and jaw still. "
                   f"@林逸 (S7) {marker}: <d>[Chinese]等等。</d>")
    corrected = h3.direct_voiceovers(draft, ["叶青：等等。"], REFS)
    assert "@叶青 nods. @林逸's lips stay closed and jaw still." in corrected
    shot = h3._shots(_submitted(corrected))[0][1]
    assert "Only <Picture 2> speaks and lip-syncs using <Audio 1>" in shot
    assert "<Picture 2>'s lips stay closed" not in shot
    assert shot.count("<Picture 1>'s lips stay closed") == 1
    opening = draft.replace("@叶青 nods. ", "At first, ")
    assert "At first, @叶青's lips stay closed" in h3.direct_voiceovers(opening, ["叶青：等等。"], REFS)


def test_do_not_guess_from_offscreen_hidden_partial_or_user_edited_lines():
    line = "@林逸 (S1) says: <d>[Chinese]等等。</d>"
    for draft in (_draft("Off-screen, " + line), _draft(line, CAST.replace("two", "three")),
                  _draft(line, CAST.replace("@叶青.", "@叶青's shoulder.")),
                  _draft(line.replace("等等", "别走")), _draft(line.replace("says", "watches")),
                  _draft(line + " @叶青 (S2) says: <d>[Chinese]新增。</d>")):
        assert h3.direct_voiceovers(draft, ["叶青：等等。"], REFS) == draft


@pytest.mark.asyncio
async def test_official_writer_to_submission_keeps_the_actual_face_after_a_thought(monkeypatch):
    from app.models import Project, ProjectAsset, ProjectClip, ProjectEpisode, ProjectFragment
    from app.services.tasks.context import TaskContext
    from app.services.tasks.handlers import comic

    script = "林逸（心声）：糟了。\n叶青：快走！"
    draft = _draft("Internal voice-over (S1), audio only: <d>[Chinese]糟了。</d> "
                   "@林逸 (S2) whispers: <d>[Chinese]快走！</d>")
    chat = AsyncMock(return_value=SimpleNamespace(text=draft))
    submit = AsyncMock(return_value=SimpleNamespace(id="child"))
    monkeypatch.setattr(comic, "pick_model", AsyncMock(return_value=SimpleNamespace(provider_key="", upstream_model="mock")))
    monkeypatch.setattr(comic, "get_ark_client", lambda _: None)
    monkeypatch.setattr(comic, "ark_chat", chat)
    monkeypatch.setattr(comic, "create_task_run", submit)
    engine = create_async_engine("sqlite+aiosqlite://")
    try:
        async with engine.begin() as conn:
            for model in (Project, ProjectAsset, ProjectClip, ProjectEpisode, ProjectFragment):
                await conn.run_sync(model.__table__.create)
        async with async_sessionmaker(engine, expire_on_commit=False)() as db:
            project = Project(id="p", user_id="u", config_json={})
            people = [ProjectAsset(id="l", project_id="p", kind="character", name="林逸", image_url="/l.jpg"),
                      ProjectAsset(id="y", project_id="p", kind="character", name="叶青", image_url="/y.jpg")]
            clip = ProjectClip(id="c", project_id="p", episode_id="e", index=1, referenced_asset_ids=["l", "y"])
            db.add_all([project, ProjectEpisode(id="e", project_id="p", index=1), clip, *people])
            await db.flush()
            ctx = TaskContext(db, SimpleNamespace(payload={}, result={}, user_id="u"), SimpleNamespace(id="u"))
            workflow = SimpleNamespace(id="w", workflow_json={
                "1": {"class_type": "MiniMaxH3AudioConditioningT8", "inputs": {}},
            }, field_map={})
            members = [ProjectFragment(index=1, duration_sec=5, body=script, character_asset_ids=["l", "y"])]
            await comic._generate_official_h3_impl(ctx, project, clip, members, people, workflow)
            text, _ = await comic._clip_video_prompt(
                db, clip, members, project=project, profile=comic.H3, audio_refs=REFS)
            await comic.ComicRenderEpisode()._queue_comfy_video(
                ctx, project=project, workflow=workflow, prompt=text, first_frame_url=None, last_frame_url=None,
                reference_image_urls=["/l.jpg", "/y.jpg"], duration=5, audio_refs=REFS, stage="submit")
            payload = submit.call_args.kwargs["payload"]
            assert chat.await_count == 1 and clip.prompt == draft
            assert payload["voice_reference_speakers"] == ["叶青", "林逸"]
            assert payload["ref_audio_urls"] == ["y.mp3", "l.mp3"]
            first, reply = h3._shots(payload["prompt"])[0][1].split(h3.VOICEOVER_CLOSURE)
            assert "Internal voice-over (S1), audio only using <Audio 2>" in first and "ACTIVE SPEAKER" not in first
            assert "Only <Picture 2> speaks and lip-syncs using <Audio 1> for this line" in reply
            assert "whispers: <d>[Chinese]快走！</d>" in reply
    finally:
        await engine.dispose()
