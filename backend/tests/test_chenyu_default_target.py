"""仅指定文本模型时，分镜、写稿和出片应识别同一个默认晨羽 T8。"""

import json
from types import SimpleNamespace as Row
from unittest.mock import AsyncMock

import pytest
import pytest_asyncio
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.models import Base, ModelEntry, Project, ProjectClip, ProjectEpisode, ProjectFragment
from app.services import model_catalog
from app.services.ark import chenyu
from app.services.tasks.context import TaskContext
from app.services.tasks.handlers import comic, h3_precompile

pytestmark = pytest.mark.asyncio


@pytest_asyncio.fixture
async def scene(monkeypatch):
    engine = create_async_engine("sqlite+aiosqlite://")
    try:
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)
        async with async_sessionmaker(engine, expire_on_commit=False)() as session:
            offline = ModelEntry(provider_key="muse", upstream_model="muse-video", scene="video_generation",
                                 display_name="Muse", is_default=True)
            entry = ModelEntry(provider_key="t8", upstream_model=chenyu.MODEL, scene="video_generation",
                               display_name="T8")
            project = Project(id="p", user_id="u", config_json={})
            episode = ProjectEpisode(id="e", project_id="p", index=1, script_text="△ 雨停了。")
            clip = ProjectClip(id="c", project_id="p", episode_id="e", index=1)
            member = ProjectFragment(id="f", project_id="p", episode_id="e", clip_id="c", index=1,
                                     duration_sec=4, body=episode.script_text)
            session.add_all([offline, entry, project, episode, clip, member])
            await session.commit()
            monkeypatch.setattr(model_catalog.providers, "usable_channel_keys", lambda: {"t8"})
            task = Row(user_id="u", result={}, payload={"project_id": "p", "episode_id": "e",
                                                       "models": {"text_generation": "writer:text"}})
            yield TaskContext(session, task, None), project, episode, entry
    finally:
        await engine.dispose()


async def test_default_t8_storyboard_uses_official_groups(scene, monkeypatch):
    ctx, project, episode, _ = scene
    save = AsyncMock(return_value=(1, []))
    monkeypatch.setattr(comic, "_save_episode_shots", save)
    monkeypatch.setattr(comic, "_marked_script_shots", lambda *a, **kw: [{"body": episode.script_text}])
    await comic._split_episode_shots(ctx.session, project, episode, ctx)
    assert save.await_args.kwargs["h3_groups"] is True
    assert await comic._official_h3_target(ctx, project, episode)
    assert await comic._clip_group_limit(ctx, project, episode) == 15


async def test_default_t8_clip_uses_official_writer(scene, monkeypatch):
    ctx, _, _, entry = scene
    writer = AsyncMock(return_value={"warnings": []})
    monkeypatch.setattr(comic, "_generate_official_h3", writer)
    monkeypatch.setattr(comic, "pick_model", AsyncMock(return_value=Row()))
    monkeypatch.setattr(comic, "_text_tracker", lambda *a, **kw: Row(last=0))
    monkeypatch.setattr(comic, "_ensure_episode_direction", AsyncMock(side_effect=AssertionError("误用通用写稿")))
    await comic.ComicGenerateClipPrompt()._run(ctx)
    assert writer.await_args.args[5] is entry


async def test_default_t8_precompiles_only_in_fast_mode(scene):
    ctx, project, episode, entry = scene
    args = ctx.session, "u", project, episode.id, ctx.param("models")
    assert await h3_precompile.u24_text_workflow(*args) is entry
    assert await h3_precompile.h3_text_workflow(*args) is None
    project.config_json = {"h3_prompt_mode": "fast"}
    assert not await comic._official_h3_target(ctx, project, episode)
    assert await h3_precompile.h3_text_workflow(*args) is entry


@pytest.mark.parametrize("source", ["task", "episode", "project", "other_default"])
async def test_non_t8_target_is_preserved(scene, source):
    ctx, project, episode, entry = scene
    other = "other:video"
    if source == "task":
        ctx.param("models")["video_generation"] = other
        project.config_json = {"episode_video_models": {"e": entry.model_str}}
    elif source == "episode":
        project.config_json = {"episode_video_models": {"e": other}, "video_model": entry.model_str}
    elif source == "project":
        project.config_json = {"video_model": other}
    else:
        entry.upstream_model = "other"
    assert not await comic._official_h3_target(ctx, project, episode)
    assert await h3_precompile.u24_text_workflow(ctx.session, "u", project, "e", ctx.param("models")) is None


@pytest.mark.parametrize("model,caps,explicit", [
    ("minimax-h3-next", {}, False),
    ("custom-video", {"prompt_profile": "h3"}, True),
    ("new-id", {"video_protocol": "media"}, False),
])
async def test_api_h3_shares_u24_pipeline(scene, model, caps, explicit):
    from app.api import projects

    ctx, project, episode, entry = scene
    entry.upstream_model, entry.capabilities = model, caps
    if explicit:
        project.config_json = {"video_model": entry.model_str}
    await ctx.session.flush()
    assert await comic._official_h3_target(ctx, project, episode)
    assert await h3_precompile.u24_text_workflow(ctx.session, "u", project, "e", ctx.param("models")) is entry
    assert await comic._clip_group_limit(ctx, project, episode) == 15
    assert await projects._split_mismatch_episode_ids(ctx.session, project, "u", {"e": 8, "ok": 5}) == {"e"}
    clip = await ctx.session.get(ProjectClip, "c")
    clip.prompt = "Scene：雨后\nintegrated_multimodal_description: After rain."
    ctx.task.payload.update(clip_id="c", h3_preview_workflow=entry.model_str)
    result = await comic.ComicGenerateClipPrompt()._run(ctx)
    assert result.result["english_prompt"] == clip.prompt


async def test_new_h3_inference_respects_explicit_override(scene):
    ctx, project, episode, entry = scene
    entry.upstream_model = "minimax-h3-next"
    assert model_catalog.guess_scene(entry.upstream_model) == "video_generation"
    entry.capabilities = {"prompt_profile": "generic"}
    await ctx.session.flush()
    assert not await comic._official_h3_target(ctx, project, episode)


async def test_unmarked_h3_rejects_legacy_eight_second_shot_before_saving(scene, monkeypatch):
    ctx, project, episode, entry = scene
    entry.upstream_model = "minimax-h3-next"
    await ctx.session.flush()
    chat = AsyncMock(return_value=Row(text=json.dumps({"shots": [{
        "body": episode.script_text, "frame_prompt": "窗前", "video_prompt": "雨停",
        "duration": 8, "production_group": 1,
    }]})))
    monkeypatch.setattr(comic, "pick_model", AsyncMock(return_value=Row(provider_key="p", upstream_model="writer")))
    monkeypatch.setattr(comic, "ark_chat", chat)
    with pytest.raises(comic.HandlerError, match="1–5 秒"):
        await comic._split_episode_shots(ctx.session, project, episode, ctx)
    assert chat.await_count == 2
    call = chat.await_args_list[0].kwargs
    assert call["stream"] is True
    system = call["messages"][0]["content"]
    assert "15 秒" in system and "production_group" in system
    assert "普通调度用 8 秒" not in system and "同一个片段里模型不会自己切镜" not in system
    assert (await ctx.session.get(ProjectFragment, "f")).clip_id == "c"
