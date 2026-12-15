import asyncio
from types import SimpleNamespace

import pytest

from app.services.ark.video import _openai_media
from app.services.tasks.handlers import comic


@pytest.mark.parametrize("opening", ["", "opening"])
def test_agnes_flash_numbers_only_unique_submitted_images(monkeypatch, opening):
    async def assets(*args, **kwargs):
        assert kwargs["crop_bust"] is False
        return [("a", "A", ""), ("a-alt", "A", ""), ("b", "B", ""), ("c", "C", "")]

    async def extras(*args, **kwargs):
        return [("c", "", ""), ("d", "D", ""), ("e", "E", "")]

    monkeypatch.setattr(comic, "_clip_asset_images_named", assets)
    monkeypatch.setattr(comic, "_fragment_ref_images_named", extras)
    monkeypatch.setattr(comic, "_upstream_image", lambda url: url)
    audio = [("A", "voice")]
    refs, notes = asyncio.run(comic._agnes_video_references(
        None, SimpleNamespace(id="clip"), entry=SimpleNamespace(upstream_model="agnes-flash"),
        first_frame=opening, scene_anchor="tail", audio_refs=audio,
        project_id="project", extra_urls=[], crop_bust=False,
    ))
    mode, media = _openai_media(opening, "first_frame", refs, ["voice"])
    assert mode == "reference"
    assert media["images"] == [opening or "tail", "a", "b", "c", "d"]
    assert "<Picture 2>：A" in notes and "<Picture 5>：D" in notes
    assert "<Picture 6>" not in notes


def test_agnes_keyframe_never_adds_reference_images():
    refs, notes = asyncio.run(comic._agnes_video_references(
        None, None, entry=None, first_frame="opening", scene_anchor="tail",
        audio_refs=[], project_id="project", extra_urls=[], crop_bust=False,
    ))
    assert not notes
    assert _openai_media("opening", "first_frame", refs) == (
        "keyframe", {"first_frame": "opening"},
    )


@pytest.mark.asyncio
async def test_episode_submission_guard_rejects_second_render_only_in_same_episode(tmp_path):
    from fastapi import HTTPException
    from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

    from app.api.projects import _ensure_episode_render_idle
    from app.models import ProjectEpisode, TaskRun
    from app.models.base import Base

    engine = create_async_engine(f"sqlite+aiosqlite:///{tmp_path / 'tasks.db'}")
    sessions = async_sessionmaker(engine)
    try:
        async with engine.begin() as connection:
            await connection.run_sync(Base.metadata.create_all)
        async with sessions.begin() as session:
            session.add_all([
                ProjectEpisode(id="ep1", project_id="project"),
                ProjectEpisode(id="ep2", project_id="project"),
            ])
        async with sessions.begin() as first, sessions.begin() as second:
            await _ensure_episode_render_idle(first, "user", "ep1")
            second_attempt = asyncio.create_task(
                _ensure_episode_render_idle(second, "user", "ep1")
            )
            session_task = TaskRun(
                user_id="user", domain="comic", task_type="auto_episode", status="pending",
                payload={"episode_id": "ep1", "mode": "video"},
            )
            first.add(session_task)
            await first.commit()
            with pytest.raises(HTTPException) as exc:
                await second_attempt
            assert exc.value.status_code == 409
            await _ensure_episode_render_idle(second, "user", "ep2")
    finally:
        await engine.dispose()

def test_agnes_keeps_scene_seating_when_cutting_to_a_single_character():
    from app.services.tasks.handlers.comic import _assemble_video_prompt, _qa_spec
    from app.services.video_prompt_profiles import AGNES

    shot = {
        "scene_name": "驾驶舱",
        "direction": {
            "scene_layout": "桐人在前座，罗妮耶在后座",
            "scene_axis": "沿机身纵轴",
            "camera_side": "A",
            "coverage": "single",
            "subject": "罗妮耶",
        },
        "start_state": {
            "characters": [
                {"character_name": "桐人", "position": "前座", "right_hand": "夜空之剑"},
                {"character_name": "罗妮耶", "position": "后座", "right_hand": "空手"},
            ],
        },
    }
    prompt = _assemble_video_prompt(
        AGNES, doc_prompt="罗妮耶近景", fallback_prompt="", shots=[shot],
        base_settings=None, project=None, speech="", dialogue=[], has_vo=False,
    )
    spec = _qa_spec("", [shot], None)
    for text in (prompt, spec):
        assert "桐人在前座，罗妮耶在后座" in text
        assert "夜空之剑" in text
        assert "本镜主体：罗妮耶" in text
        assert "不为展示空间关系把他们补入画面" in text

@pytest.mark.asyncio
async def test_structured_cast_restores_missing_visual_reference_bindings():
    from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
    from app.models import ProjectClip, ProjectAsset
    from app.models.base import Base

    engine = create_async_engine("sqlite+aiosqlite://")
    try:
        async with engine.begin() as connection:
            await connection.run_sync(Base.metadata.create_all)
        async with async_sessionmaker(engine)() as session:
            session.add_all([
                ProjectClip(id="clip", project_id="project", episode_id="ep",
                            referenced_asset_ids=[],
                            shots=[{"character_states": [{"character_name": "桐人", "state": "驾驶"}]}]),
                ProjectAsset(id="kirito", project_id="project", name="桐人",
                             kind="character", image_url="/static/kirito.png"),
                ProjectAsset(id="unrelated", project_id="project", name="路人",
                             kind="character", image_url="/static/other.png"),
                ProjectAsset(id="foreign", project_id="another", name="桐人",
                             kind="character", image_url="/static/foreign.png"),
            ])
            await session.flush()
            refs = await comic._clip_asset_images_named(session, "clip", crop_bust=False)
            assert len(refs) == 1 and refs[0][1] == "桐人"
            assert refs[0][0].endswith("/static/kirito.png")
            clip = await session.get(ProjectClip, "clip")
            clip.prompt_edited = True
            assert await comic._clip_asset_images_named(session, "clip") == []
            clip.referenced_asset_ids = None
            assert await comic._clip_asset_images_named(session, "clip") == refs
    finally:
        await engine.dispose()


@pytest.mark.parametrize("state", ["位于后座（画外），面向前方", "位于后座(画外)，保持警惕", "画外，坐着"])
def test_parenthesized_offscreen_character_is_not_a_visible_reference(state):
    shot = {"character_states": [
        {"character_name": "桐人", "state": "前座驾驶"},
        {"character_name": "罗妮耶", "state": state},
    ]}
    assert comic._shots_in_frame_names([shot]) == ["桐人"]


def test_character_entering_from_offscreen_remains_visible():
    assert comic._shot_state_in_frame({"character_name": "罗妮耶", "state": "从画外走入驾驶舱"})


def test_single_shot_reframes_the_shared_space_without_adding_offscreen_actor():
    shot = {
        "direction": {"coverage": "single", "subject": "桐人", "scene_layout": "前后串列座位"},
        "character_states": [
            {"character_name": "桐人", "state": "前座驾驶"},
            {"character_name": "罗妮耶", "state": "后座（画外）"},
        ],
    }
    block = comic._scene_space_block([shot])
    assert "单人取景：只拍桐人" in block
    assert "不得用全舱或双人构图替代" in block
