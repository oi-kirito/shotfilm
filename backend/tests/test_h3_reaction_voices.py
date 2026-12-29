"""反打只拍听者时，不能让他代说画外人的台词。"""

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.services import h3_official as h3


REFS = [("女孩", "reply.mp3"), ("林逸", "question.mp3")]
SCRIPT = "林逸：要下车吗？\n女孩：等一下。"


def _draft(marker="asks"):
    return ("Scene: Station\nCharacters: @林逸, @女孩\nDuration: 5 seconds\n"
            "Scene Layout: Closed Cast Lock: Exactly two unique human beings.\n"
            "integrated_multimodal_description:\n[Shot 1] Exactly one person is visible: @女孩. "
            f"@女孩 raises her eyes. @女孩 (S2) {marker}: <d>[Chinese]要下车吗？</d> "
            "@女孩 (S2) replies: <d>[Chinese]等一下。</d>\noverall_soundscape: Rain.\nnon_diegetic_music: None.")


@pytest.mark.parametrize("verb", ["says", "asks", "answers", "replies", "whispers"])
def test_only_visible_listener_does_not_repeat_the_question(verb):
    directed = h3.direct_voiceovers(_draft(verb), [SCRIPT], REFS)
    assert h3.direct_voiceovers(directed, [SCRIPT], REFS) == directed
    question, reply = h3._shots(directed)[0][1].split(h3.VOICEOVER_CLOSURE)
    assert "@女孩 raises her eyes." in question
    assert "Off-screen voice, audio only using <Audio 2>" in question
    assert "(S2)" not in question and "ACTIVE SPEAKER" not in question
    delivery = "off camera, in a whisper" if verb == "whispers" else "off camera"
    assert f"{delivery}, says in an off-screen voiceover:" in question
    assert "@女孩 (S2) is the ACTIVE SPEAKER; replies:" in reply


def test_rebinding_existing_reaction_does_not_keep_the_old_audio_slot():
    first = h3.direct_voiceovers(_draft("is the ACTIVE SPEAKER; softly"), [SCRIPT], REFS)
    assert "Off-screen voice, audio only using <Audio 2>" in first
    moved = h3.direct_voiceovers(first, [SCRIPT], REFS[::-1])
    assert "audio only using <Audio 1>" in moved and "<Audio 2>" not in moved
    removed = h3.direct_voiceovers(moved, [SCRIPT], [])
    assert "Off-screen voice, audio only, off camera, softly" in removed and "<Audio" not in removed
    assert h3.direct_voiceovers(removed, [SCRIPT], REFS) == first
    legacy = first.replace("\nFor the following audio-only line,", " During this line")
    assert h3.direct_voiceovers(legacy, [SCRIPT], REFS[::-1]) == moved


@pytest.mark.parametrize("label", ["@女孩 asks:", "@女孩 replies:", "@女孩 answers:", "She replies:"])
def test_thought_does_not_keep_a_conflicting_visible_speech_label(label):
    source = SCRIPT.replace("林逸：", "女孩（心声）：")
    action = "@女孩 asks the conductor for help."
    draft = _draft().replace("@女孩 (S2) asks:", f"{action} {label}")
    directed = h3.direct_voiceovers(draft, [source], REFS)
    thought, reply = h3._shots(directed)[0][1].split(h3.VOICEOVER_CLOSURE)
    assert action in thought and label not in thought
    assert "Internal voice-over (S2), audio only using <Audio 1>" in thought
    assert "@女孩 (S2) is the ACTIVE SPEAKER; replies:" in reply
    edited = draft.replace("要下车吗？", "不用问了。")
    assert label in h3.direct_voiceovers(edited, [source], REFS)


def test_no_new_reaction_binding_if_the_speaker_cast_or_script_is_uncertain():
    for draft, script in [
        (_draft(), SCRIPT.replace("林逸", "陌生人")),
        (_draft().replace("one person is", "two people are"), SCRIPT),
        (_draft().replace("visible: @女孩.", "visible: @女孩's shoulder."), SCRIPT),
        (_draft().replace("等一下。", "手改回答。"), SCRIPT),
        (_draft().replace("raises her eyes. ", "raises her eyes. Off-screen, "), SCRIPT),
    ]:
        assert "Off-screen voice, audio only" not in h3.direct_voiceovers(draft, [script], REFS)


@pytest.mark.asyncio
async def test_final_h3_request_binds_the_question_and_visible_answer_separately(monkeypatch):
    from app.models import Project, ProjectAsset, ProjectClip, ProjectEpisode, ProjectFragment
    from app.services.tasks.context import TaskContext
    from app.services.tasks.handlers import comic

    submit = AsyncMock(return_value=SimpleNamespace(id="child"))
    monkeypatch.setattr(comic, "create_task_run", submit)
    engine = create_async_engine("sqlite+aiosqlite://")
    try:
        async with engine.begin() as conn:
            for model in (Project, ProjectAsset, ProjectClip, ProjectEpisode, ProjectFragment):
                await conn.run_sync(model.__table__.create)
        async with async_sessionmaker(engine, expire_on_commit=False)() as db:
            project = Project(id="p", user_id="u", config_json={})
            people = [ProjectAsset(id="l", project_id="p", kind="character", name="林逸", image_url="/l.jpg"),
                      ProjectAsset(id="g", project_id="p", kind="character", name="女孩", image_url="/g.jpg")]
            clip = ProjectClip(id="c", project_id="p", episode_id="e", index=1,
                               referenced_asset_ids=["l", "g"], prompt=_draft())
            db.add_all([project, ProjectEpisode(id="e", project_id="p", index=1), clip, *people])
            await db.flush()
            ctx = TaskContext(db, SimpleNamespace(payload={}, result={}, user_id="u"), SimpleNamespace(id="u"))
            workflow = SimpleNamespace(id="w", workflow_json={
                "1": {"class_type": "MiniMaxH3AudioConditioningT8", "inputs": {}},
            }, field_map={})
            members = [ProjectFragment(index=1, duration_sec=5, body=SCRIPT, character_asset_ids=["l", "g"])]
            text, _ = await comic._clip_video_prompt(
                db, clip, members, project=project, profile=comic.H3, audio_refs=REFS)
            await comic.ComicRenderEpisode()._queue_comfy_video(
                ctx, project=project, workflow=workflow, prompt=text, first_frame_url=None, last_frame_url=None,
                reference_image_urls=["/l.jpg", "/g.jpg"], duration=5, audio_refs=REFS, stage="submit")
            payload = submit.call_args.kwargs["payload"]
            assert clip.prompt == _draft() and payload["ref_audio_urls"] == ["reply.mp3", "question.mp3"]
            shot = h3._shots(payload["prompt"])[0][1]
            question, reply = shot.split(h3.VOICEOVER_CLOSURE)
            assert "Off-screen voice, audio only using <Audio 2>" in question and "(S2)" not in question
            assert "Only <Picture 2> speaks and lip-syncs using <Audio 1> for this line" in reply
            assert shot.count("要下车吗？") == shot.count("等一下。") == 1
    finally:
        await engine.dispose()
