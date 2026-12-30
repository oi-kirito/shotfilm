"""AI 调整既要看见现稿，也不能把等待期间的手改稿覆盖。"""

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
import pytest_asyncio
from fastapi import HTTPException
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.api import projects, tasks
from app.models import Project, ProjectClip, ProjectEpisode, ProjectFragment, TaskRun
from app.models.base import Base
from app.models.project import ProjectClipVersion
from app.schemas import ClipPromptIn
from app.services.tasks.context import TaskContext
from app.services.tasks.handlers import comic


pytestmark = pytest.mark.asyncio
NOTE = "只改结尾构图，保留其他镜头。"
DRAFT = "车窗映出手写的倒影，保留右侧一束暖光。"
OUTPUT = ("Scene: Station\nCharacters: None\nDuration: 4 seconds\n"
          "Scene Layout: Empty station.\nintegrated_multimodal_description:\n"
          "[Shot 1] An empty platform, warm light at right, camera lowers at the end.\n"
          "overall_soundscape: Rain.\nnon_diegetic_music: None.")


@pytest_asyncio.fixture
async def scene(monkeypatch):
    engine = create_async_engine("sqlite+aiosqlite://")
    try:
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)
        async with async_sessionmaker(engine, expire_on_commit=False)() as db:
            project = Project(id="p", user_id="u", config_json={"official_auto_repair": False})
            clip = ProjectClip(id="c", project_id="p", episode_id="e", index=1, version=3,
                               prompt=DRAFT, prompt_edited=True, shots=[{"camera": "原手稿"}])
            member = ProjectFragment(id="f", project_id="p", episode_id="e", clip_id="c", index=1,
                                     duration_sec=4, body="空镜，站台上没有人。")
            db.add_all([project, ProjectEpisode(id="e", project_id="p", index=1), clip, member])
            await db.commit()
            monkeypatch.setattr(comic, "pick_model", AsyncMock(return_value=SimpleNamespace(provider_key="", upstream_model="demo")))
            monkeypatch.setattr(comic, "get_ark_client", lambda _: None)
            monkeypatch.setattr(comic, "ark_chat", AsyncMock(return_value=SimpleNamespace(text=OUTPUT)))
            yield db, project, clip, member
    finally:
        await engine.dispose()


async def _submit(scene, **kw):
    db, project, clip, _ = scene
    user = SimpleNamespace(id="u")
    data = dict(clip_ids=["c"], expected_version=3, use_current_prompt=True, instruction=NOTE)
    result = await projects.generate_clip_prompts(project.id, clip.episode_id, ClipPromptIn(**{**data, **kw}), user, db)
    task = await db.get(TaskRun, result["task"]["id"])
    return TaskContext(db, task, user)


@pytest.mark.parametrize("current", [True, False])
async def test_official_adjust_uses_only_selected_base_without_copying_the_draft_into_task_payload(scene, current):
    db, project, clip, member = scene
    ctx = await _submit(scene, use_current_prompt=current)
    assert DRAFT not in str(ctx.task.payload)
    await comic._generate_official_h3_impl(ctx, project, clip, [member], [], SimpleNamespace(workflow_json={}, field_map={}))
    sent = comic.ark_chat.await_args_list[0].kwargs["messages"][1]["content"]
    assert (DRAFT in sent) == current and NOTE in sent
    if current:
        assert sent.index(DRAFT) < sent.index(NOTE)
    assert ctx.param("expected_version") == 3
    assert clip.version == 4 and clip.prompt == OUTPUT
    assert (await db.scalar(select(ProjectClipVersion))).prompt == DRAFT


async def test_h3_models_send_identical_u24_writer_messages(scene):
    _, project, clip, member = scene
    ctx = await _submit(scene)
    # 拦在文本请求处，避免第一次写回改变后两个模型看到的底稿。
    comic.ark_chat.side_effect = RuntimeError("captured")
    for model in ("", comic.chenyu.MODEL, "minimax-h3-next"):
        workflow = SimpleNamespace(workflow_json={}, field_map={}, upstream_model=model, provider_key="t8",
                                   capabilities={"video_protocol": "openai"})
        with pytest.raises(RuntimeError, match="captured"):
            await comic._generate_official_h3_impl(ctx, project, clip, [member], [], workflow)
    u24, t8, added = [call.kwargs["messages"] for call in comic.ark_chat.await_args_list]
    assert u24 == t8 == added
    assert NOTE in u24[1]["content"] and DRAFT in u24[1]["content"]


@pytest.mark.parametrize("kw,code", [
    ({"expected_version": 1}, 409), ({"expected_version": None}, 422),
    ({"clip_ids": []}, 422), ({"clip_ids": ["c", "d"]}, 422), ({"h3_preview_workflow": "h3"}, 422),
])
async def test_adjustment_rejects_unverified_or_non_single_target(scene, kw, code):
    with pytest.raises(HTTPException) as exc:
        await _submit(scene, **kw)
    assert exc.value.status_code == code
    assert await scene[0].scalar(select(TaskRun)) is None


async def test_stale_or_empty_draft_requires_storyboard_rewrite(scene):
    db, _, clip, _ = scene
    for prompt, stale in [(DRAFT, True), ("  ", False)]:
        clip.prompt, clip.prompt_stale = prompt, stale
        await db.flush()
        with pytest.raises(HTTPException) as exc:
            await _submit(scene)
        assert exc.value.status_code == 409
    assert not (await _submit(scene, use_current_prompt=False)).param("use_current_prompt")


async def test_retry_of_adjustment_with_a_stale_source_requires_explicit_storyboard_choice(scene):
    db, _, clip, _ = scene
    ctx = await _submit(scene)
    ctx.task.status = "failed"
    clip.prompt_stale = True
    clip.version += 1
    await db.flush()
    plan = await tasks._prompt_retry_plan(db, ctx.task)
    assert not plan["items"][0]["can_use_current"]
    with pytest.raises(HTTPException) as stale:
        await tasks._prepare_retry(db, ctx.task, tasks.PromptRetryIn(prompt_versions={"c": 4}))
    assert stale.value.status_code == 409
    rewrite, _ = await tasks._prepare_retry(db, ctx.task, tasks.PromptRetryIn(
        prompt_versions={"c": 4}, use_current_prompt=False,
    ))
    assert rewrite["expected_version"] == 4 and not rewrite["use_current_prompt"]
    assert rewrite["instruction"] == NOTE


async def test_generation_cannot_replace_a_newer_draft_or_prewrite_temporary_shots(scene):
    db, project, clip, member = scene
    ctx = await _submit(scene)

    async def model(*args, **kwargs):
        assert await db.scalar(select(ProjectClip.shots)) == [{"camera": "原手稿"}]
        await db.execute(update(ProjectClip).where(ProjectClip.id == "c").values(version=4, prompt="另一窗口的修订")
                         .execution_options(synchronize_session=False))
        await db.commit()
        return SimpleNamespace(text=OUTPUT)

    comic.ark_chat.side_effect = model
    with pytest.raises(comic.HandlerError, match="更新"):
        await comic._generate_official_h3_impl(ctx, project, clip, [member], [], SimpleNamespace(workflow_json={}, field_map={}))
    assert await db.scalar(select(ProjectClip.prompt)) == "另一窗口的修订"
    assert await db.scalar(select(ProjectClipVersion)) is None


async def test_queued_task_checks_again_before_any_model_call_and_retry_requires_review(scene):
    db, _, clip, _ = scene
    ctx = await _submit(scene)
    clip.version = 4
    await db.flush()
    with pytest.raises(comic.HandlerError, match="更新"):
        await comic.ComicGenerateClipPrompt()._run(ctx)
    comic.ark_chat.assert_not_awaited()
    ctx.task.status = "failed"
    await db.flush()
    with pytest.raises(HTTPException):
        await tasks._prepare_retry(db, ctx.task)
    fresh, _ = await tasks._prepare_retry(db, ctx.task, tasks.PromptRetryIn(prompt_versions={"c": 4}))
    assert fresh["expected_version"] == 4 and fresh["use_current_prompt"]


async def test_structured_writer_gets_current_draft_and_keeps_constraints(scene, monkeypatch):
    ctx = await _submit(scene)
    monkeypatch.setattr(comic, "_ensure_episode_direction", AsyncMock(return_value={"shots": []}))
    monkeypatch.setattr(comic, "resolve_system_prompt", AsyncMock(return_value="按镜头输出 JSON"))
    monkeypatch.setattr(comic, "_text_tracker", lambda *args, **kwargs: None)
    comic.ark_chat.side_effect = RuntimeError("已捕捉请求")
    with pytest.raises(RuntimeError, match="已捕捉请求"):
        await comic.ComicGenerateClipPrompt()._run(ctx)
    sent = comic.ark_chat.await_args.kwargs["messages"][1]["content"]
    assert DRAFT in sent and sent.index(DRAFT) < sent.index(NOTE)
    assert scene[3].body in sent and "台词" in sent[sent.index(DRAFT):]


async def test_fast_writer_does_not_overwrite_an_edit_saved_while_the_model_runs(scene, monkeypatch):
    db, project, _, _ = scene
    project.config_json = {**project.config_json, "h3_prompt_mode": "fast"}
    ctx = await _submit(scene)
    monkeypatch.setattr(comic, "_ensure_episode_direction", AsyncMock(return_value={"scenes": [], "shots": []}))
    monkeypatch.setattr(comic, "resolve_system_prompt", AsyncMock(return_value="按镜头输出 JSON"))
    monkeypatch.setattr(comic, "_text_tracker", lambda *args, **kwargs: None)

    async def model(*args, **kwargs):
        # 绕过 ORM 的身份映射，让处理器仍持有发起请求时读到的第 3 版。
        await db.execute(update(ProjectClip).where(ProjectClip.id == "c").values(
            version=4, prompt="另一窗口的修订", shots=[{"camera": "手改构图"}], prompt_edited=True,
        ).execution_options(synchronize_session=False))
        await db.commit()
        return SimpleNamespace(text='{"shots":[{"scene_name":"站台","visual_content":"空站台，镜头缓缓降下。"}]}')

    comic.ark_chat.side_effect = model
    with pytest.raises(comic.HandlerError, match="更新"):
        await comic.ComicGenerateClipPrompt()._run(ctx)
    comic.ark_chat.assert_awaited_once()
    assert ctx.param("expected_version") == 3 and ctx.param("use_current_prompt") is True
    saved = (await db.execute(select(ProjectClip.version, ProjectClip.prompt, ProjectClip.shots, ProjectClip.prompt_edited)
                              .where(ProjectClip.id == "c"))).one()
    assert saved == (4, "另一窗口的修订", [{"camera": "手改构图"}], True)
    assert await db.scalar(select(ProjectClipVersion)) is None
