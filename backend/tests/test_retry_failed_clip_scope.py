"""重试所选失败片段时，确认框打开后发生的变化不能导致整批重出。"""

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
import pytest_asyncio
from fastapi import HTTPException
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.api import projects
from app.models import Project, ProjectClip, ProjectEpisode, ProjectFragment, TaskRun
from app.schemas import RenderEpisodeIn


@pytest_asyncio.fixture
async def retry_db(monkeypatch):
    engine = create_async_engine("sqlite+aiosqlite://")
    try:
        async with engine.begin() as conn:
            for model in (Project, ProjectEpisode, ProjectClip, ProjectFragment, TaskRun):
                await conn.run_sync(model.__table__.create)
        async with async_sessionmaker(engine, expire_on_commit=False)() as db:
            db.add_all([Project(id="p", user_id="u", config_json={}),
                        ProjectEpisode(id="e", project_id="p", index=1)])
            for i in (1, 2, 3):
                db.add(ProjectClip(id=f"c{i}", project_id="p", episode_id="e", index=i, version=i,
                                   prompt="车站", video_status="ready" if i == 2 else "failed",
                                   video_url=f"/static/old{i}.mp4"))
                db.add(ProjectFragment(id=f"f{i}", project_id="p", episode_id="e", clip_id=f"c{i}",
                                       clip_index=i, index=i, attempts=3, task_id=f"old{i}",
                                       status="ready" if i == 2 else "failed_hard"))
            await db.flush()
            create = AsyncMock(return_value=SimpleNamespace(id="new"))
            monkeypatch.setattr(projects.task_svc, "create_task", create)
            monkeypatch.setattr(projects, "task_out", lambda task: {"id": task.id})
            yield db, create
    finally:
        await engine.dispose()


async def submit(db, **overrides):
    body = dict(fragment_ids=["f1", "f3"], mode="video", follow_chain=False, reset=True,
                failed_clip_versions={"c1": 1, "c3": 3})
    return await projects.render_episode("p", "e", RenderEpisodeIn(**{**body, **overrides}),
                                         SimpleNamespace(id="u"), db)


@pytest.mark.asyncio
async def test_retry_resets_only_confirmed_failures_and_keeps_the_old_video(retry_db):
    db, create = retry_db
    await submit(db)
    create.assert_awaited_once()
    task = create.await_args.kwargs
    assert task["task_type"] == "render_fragment"
    assert task["payload"]["fragment_ids"] == ["f1", "f3"] and not task["payload"]["follow_chain"]
    assert (await db.get(ProjectFragment, "f1")).attempts == 0
    assert (await db.get(ProjectClip, "c3")).video_url == "/static/old3.mp4"
    assert (await db.get(ProjectClip, "c2")).video_status == "ready"
    assert (await db.get(ProjectFragment, "f2")).task_id == "old2"


@pytest.mark.asyncio
@pytest.mark.parametrize("change", [
    "recovered", "active", "version", "stale", "missing_shot", "pending_receipt", "empty", "expanded", "chain",
])
async def test_retry_conflicts_never_reset_or_queue_even_the_first_failure(retry_db, change):
    db, create = retry_db
    last = await db.get(ProjectClip, "c3")
    args = {}
    if change == "recovered":
        last.video_status = "ready"
    elif change == "active":
        (await db.get(ProjectFragment, "f3")).status = "rendering"
    elif change == "version":
        last.version += 1
    elif change == "stale":
        last.prompt_stale = True
    elif change == "missing_shot":
        db.add(ProjectFragment(id="f4", project_id="p", episode_id="e", clip_id="c3", clip_index=3, index=4))
    elif change == "pending_receipt":
        db.add(TaskRun(id="old3", user_id="u", domain="comic", task_type="render_fragment", status="failed",
                       result={"video_submission_pending": "old3"}))
    elif change == "empty":
        args["fragment_ids"] = []
    elif change == "expanded":
        args["fragment_ids"] = ["f1", "f2", "f3"]
    else:
        args["follow_chain"] = True
    await db.flush()
    with pytest.raises(HTTPException) as exc:
        await submit(db, **args)
    assert exc.value.status_code in (409, 422)
    if change == "pending_receipt":
        assert "核对" in exc.value.detail
    first = await db.get(ProjectFragment, "f1")
    assert first.attempts == 3 and first.status == "failed_hard" and first.task_id == "old1"
    create.assert_not_awaited()
