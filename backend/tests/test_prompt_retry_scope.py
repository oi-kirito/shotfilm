from datetime import datetime, timedelta
from types import SimpleNamespace

import pytest
import pytest_asyncio
from fastapi import HTTPException
from pydantic import ValidationError
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.api import tasks
from app.models import Project, ProjectClip, ProjectEpisode, TaskRun
from app.models.base import Base

pytestmark = pytest.mark.asyncio


@pytest_asyncio.fixture
async def db():
    engine = create_async_engine("sqlite+aiosqlite://")
    try:
        async with engine.begin() as connection:
            await connection.run_sync(Base.metadata.create_all)
        async with async_sessionmaker(engine, expire_on_commit=False)() as session:
            now = datetime(2026, 1, 1)
            session.add_all([
                Project(id="p", user_id="u"),
                ProjectEpisode(id="e", project_id="p", index=4),
                TaskRun(id="old", status="failed", user_id="u", domain="comic", task_type="generate_clip_prompt",
                        created_at=now, payload={"project_id": "p", "episode_id": "e",
                            "clip_ids": ["a", "b", "c", "b"], "instruction": "保留口型，缩短停顿",
                            "ratio": "9:16", "model_str": "text:one", "models": {"text_generation": "text:one"}},
                        result={"done_ids": ["a", "b"], "prompt_failures": {"b": "对白有遗漏"}}),
            ])
            for i, key in enumerate("abcd", 1):
                session.add(ProjectClip(id=key, episode_id="e", project_id="p", index=i, version=i,
                                        created_at=now + timedelta(minutes=i - 4 if i < 4 else 10),
                                        title="片段" + key, prompt="旧稿", prompt_edited=False))
            await session.flush()
            yield session, await session.get(TaskRun, "old")
    finally:
        await engine.dispose()


async def test_resume_includes_failed_done_rows_and_pending_rows_without_changing_the_original(db):
    session, old = db
    payload, duplicate = await tasks._prepare_retry(session, old)
    assert payload == {**old.payload, "clip_ids": ["b", "c"]}
    assert duplicate is None
    assert old.payload["clip_ids"] == ["a", "b", "c", "b"]


async def test_finished_batch_keeps_only_failed_ids_within_the_original_episode(db):
    session, old = db
    old.result = {"done_ids": ["a", "b", "c"], "prompt_failures": {"b": "漏词", "d": "无关片段"}}
    payload, _ = await tasks._prepare_retry(session, old)
    assert payload["clip_ids"] == ["b"]


async def test_legacy_entire_episode_retry_excludes_new_and_removed_clips(db):
    session, old = db
    old.payload = {**old.payload, "clip_ids": []}
    (await session.get(ProjectClip, "c")).is_current = False
    await session.flush()
    payload, _ = await tasks._prepare_retry(session, old)
    assert payload["clip_ids"] == ["b"]


@pytest.mark.parametrize("ids", [None, ["missing"], [""], "a", ["a", 2], ["a"]])
async def test_an_empty_or_invalid_remaining_scope_never_means_rewrite_the_episode(db, ids):
    session, old = db
    old.payload = {**old.payload, "clip_ids": ids}
    with pytest.raises(HTTPException) as failure:
        await tasks._prepare_retry(session, old)
    assert failure.value.status_code == 409


async def test_prompt_retry_uses_the_reviewed_version_and_only_the_selected_rows(db):
    session, old = db
    (await session.get(ProjectClip, "b")).prompt_edited = True
    await session.flush()
    review = await tasks.prompt_retry_preview("old", SimpleNamespace(id="u"), session)
    assert review["completed"] == 1
    assert [row["id"] for row in review["items"]] == ["b", "c"]
    assert review["items"][0]["reason"] == "对白有遗漏"
    assert review["items"][0]["edited"]
    selected = tasks.PromptRetryIn(prompt_versions={"b": 2}, instruction="留出停顿")
    payload, _ = await tasks._prepare_retry(session, old, selected)
    assert payload["clip_ids"] == ["b"] and payload["instruction"] == "留出停顿"
    assert payload["ratio"] == "9:16" and old.payload["instruction"] == "保留口型，缩短停顿"
    for versions in ({"b": 1}, {"a": 1}, {"d": 4}):
        with pytest.raises(HTTPException) as failure:
            await tasks._prepare_retry(session, old, tasks.PromptRetryIn(prompt_versions=versions))
        assert failure.value.status_code == 409
    with pytest.raises(HTTPException) as other:
        await tasks.prompt_retry_preview("old", SimpleNamespace(id="someone-else"), session)
    assert other.value.status_code == 404


async def test_active_duplicate_reused_and_overlapping_task_rejected(db):
    session, old = db
    active = TaskRun(id="new", status="running", user_id="u", domain="comic", task_type=old.task_type,
                     payload={**old.payload, "clip_ids": ["b", "c"]})
    session.add(active)
    await session.flush()
    _, duplicate = await tasks._prepare_retry(session, old)
    assert duplicate is active
    active.payload = {**old.payload, "clip_ids": ["c"]}
    await session.flush()
    with pytest.raises(HTTPException) as overlapping:
        await tasks._prepare_retry(session, old)
    assert overlapping.value.status_code == 409


async def test_selected_retry_creates_one_task_and_keeps_unrelated_settings(db):
    from app.services.tasks.handlers import comic  # noqa: F401  注册处理器

    session, old = db
    user = SimpleNamespace(id="u")
    selected = tasks.PromptRetryIn(prompt_versions={"b": 2}, instruction="  保留环境音 ", model_str="text:new")
    first = await tasks.retry_prompt_selection(old.id, selected, user, session)
    new = await session.get(TaskRun, first["task"]["id"])
    assert new.status == "pending" and first["retried_from"] == old.id
    assert new.payload == {**old.payload, "clip_ids": ["b"], "instruction": "保留环境音",
                           "models": {"text_generation": "text:new"}, "model_str": "text:new"}
    again = await tasks.retry_prompt_selection(old.id, selected, user, session)
    assert again["duplicate"] and again["task"]["id"] == new.id
    with pytest.raises(HTTPException) as forbidden:
        await tasks.retry_prompt_selection(old.id, selected, SimpleNamespace(id="other"), session)
    assert forbidden.value.status_code == 404


async def test_unreviewed_retry_cannot_overwrite_manual_drafts(db):
    session, old = db
    (await session.get(ProjectClip, "b")).prompt_edited = True
    await session.flush()
    with pytest.raises(HTTPException) as rejected:
        await tasks.retry_task(old.id, SimpleNamespace(id="u"), session)
    assert rejected.value.status_code == 409
    assert "手改" in rejected.value.detail


async def test_old_terminal_snapshot_with_no_done_ids_can_only_retry_failures(db):
    session, old = db
    old.payload = {**old.payload, "clip_ids": []}
    old.result = {"clip_ids": ["a", "b", "c"], "prompt_failures": {"b": "片段 02：对白缺失"}}
    plan = await tasks._prompt_retry_plan(session, old)
    assert plan["completed"] == 2 and len(plan["items"]) == 1
    assert plan["items"][0]["id"] == "b" and plan["items"][0]["reason"] == "对白缺失"


async def test_legacy_single_clip_canceled_and_malformed_metadata(db):
    session, old = db
    old.status = "canceled"
    old.payload = {"project_id": "p", "episode_id": "e", "clip_id": "c"}
    payload, _ = await tasks._prepare_retry(session, old)
    assert payload == {"project_id": "p", "episode_id": "e", "clip_ids": ["c"]}
    old.result = {"prompt_failures": []}
    with pytest.raises(HTTPException) as rejected:
        await tasks._prepare_retry(session, old)
    assert rejected.value.status_code == 409


@pytest.mark.parametrize("data", [
    {"prompt_versions": {}}, {"prompt_versions": {"a": True}}, {"prompt_versions": {"a": 1.5}},
    {"prompt_versions": {"b": 0}}, {"prompt_versions": {"a": 1}, "instruction": "字" * 1001},
])
async def test_bad_retry_selection_is_rejected(data):
    with pytest.raises(ValidationError):
        tasks.PromptRetryIn(**data)
