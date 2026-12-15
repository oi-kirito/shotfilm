from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from app.models import Project, ProjectEpisode, TaskRun
from app.services.tasks.context import TaskContext
from app.services.tasks.handlers import comic


def context(assets, child=None, state=None):
    project = SimpleNamespace(id="project", user_id="user")
    episode = SimpleNamespace(id="episode", project_id="project")

    async def get(model, key):
        return {Project: project, ProjectEpisode: episode, TaskRun: child}[model]

    session = SimpleNamespace(
        get=get,
        execute=AsyncMock(return_value=SimpleNamespace(
            scalars=lambda: SimpleNamespace(all=lambda: assets))),
    )
    task = SimpleNamespace(user_id="user", result=state or {}, payload={
        "project_id": "project", "episode_id": "episode",
        "models": {"image_generation": "__comfy_workflow__:image"},
    })
    return TaskContext(session, task, SimpleNamespace(id="user"))


@pytest.mark.asyncio
@pytest.mark.parametrize("assets", [[], [SimpleNamespace(id="prop", name="收音机", image_url=None, status="pending")]])
async def test_missing_reference_does_not_block_storyboard(monkeypatch, assets):
    create = AsyncMock(return_value=SimpleNamespace(id="asset-job"))
    monkeypatch.setattr(comic, "create_task_run", create)
    ctx = context(assets)
    result = await comic.ComicAutoEpisode()._run(ctx)
    assert result.status == "requeued"
    assert ctx.task.result["phase"] == "storyboard"
    create.assert_not_awaited()
    ctx.session.execute.assert_not_awaited()


@pytest.mark.asyncio
async def test_ready_reference_is_reused_without_another_generation(monkeypatch):
    create = AsyncMock()
    monkeypatch.setattr(comic, "create_task_run", create)
    ctx = context([SimpleNamespace(id="prop", name="收音机", image_url="/static/prop.png", status="ready")])
    result = await comic.ComicAutoEpisode()._run(ctx)
    assert result.status == "requeued"
    assert ctx.task.result["phase"] == "storyboard"
    create.assert_not_awaited()


@pytest.mark.asyncio
async def test_old_failed_reference_checkpoint_continues_to_storyboard():
    ctx = context(
        [SimpleNamespace(id="prop", name="收音机", image_url=None, status="failed")],
        child=SimpleNamespace(status="failed", error="模型不可用"),
        state={"phase": "assets", "asset_children": {"prop": "asset-job"}},
    )
    result = await comic.ComicAutoEpisode().poll(ctx)
    assert result.status == "requeued"
    assert ctx.task.result["phase"] == "storyboard"
