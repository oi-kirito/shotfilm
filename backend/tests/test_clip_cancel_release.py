from types import SimpleNamespace

import pytest

from app.api import projects as projects_api


@pytest.mark.asyncio
async def test_cancel_clip_render_releases_stale_rendering_state(monkeypatch):
    clip = SimpleNamespace(
        id="clip-1",
        episode_id="episode-1",
        video_status="rendering",
        video_url=None,
        status="rendering",
    )
    members = [
        SimpleNamespace(id="fragment-1", status="rendering", task_id="task-1"),
        SimpleNamespace(id="fragment-2", status="ready", task_id=None),
    ]

    class _Scalars:
        def __init__(self, rows):
            self.rows = rows

        def all(self):
            return self.rows

    class _Result:
        def __init__(self, rows):
            self.rows = rows

        def scalars(self):
            return _Scalars(self.rows)

    class _Session:
        flushed = False
        query_count = 0

        async def execute(self, _stmt):
            self.query_count += 1
            return _Result(members if self.query_count == 1 else [])

        async def flush(self):
            self.flushed = True

    async def own_project(_session, _user, project_id):
        assert project_id == "project-1"
        return SimpleNamespace(id=project_id)

    async def own_clip(_session, _project, clip_id):
        assert clip_id == "clip-1"
        return clip

    monkeypatch.setattr(projects_api, "_own", own_project)
    monkeypatch.setattr(projects_api, "_own_clip", own_clip)
    monkeypatch.setattr(
        projects_api,
        "clip_out",
        lambda value, ids: {"id": value.id, "member_ids": ids},
    )
    async def cancel_task(_session, _user, task_id):
        raise AssertionError(f"unexpected cancel: {task_id}")

    monkeypatch.setattr(projects_api.task_svc, "cancel_task", cancel_task)
    session = _Session()

    out = await projects_api.cancel_clip_render(
        "project-1",
        "clip-1",
        SimpleNamespace(id="user-1"),
        session,
    )

    assert members[0].status == "pending"
    assert members[0].task_id is None
    assert members[1].status == "ready"
    assert clip.video_status == "pending"
    assert clip.status == "pending"
    assert out["released"] == 1
    assert out["canceled_task_ids"] == []
    assert session.flushed


@pytest.mark.asyncio
async def test_cancel_clip_render_only_cancels_member_tasks(monkeypatch):
    clip = SimpleNamespace(
        id="clip-1",
        episode_id="episode-1",
        video_status="rendering",
        video_url=None,
        status="rendering",
    )
    members = [SimpleNamespace(id="fragment-1", status="rendering", task_id="task-1")]
    tasks = [
        SimpleNamespace(
            id="parent-task",
            task_type="auto_episode",
            payload={"project_id": "project-1", "episode_id": "episode-1"},
            result={},
        ),
        SimpleNamespace(
            id="other-episode",
            task_type="auto_episode",
            payload={"project_id": "project-1", "episode_id": "episode-2"},
            result={},
        ),
        SimpleNamespace(
            id="fragment-task",
            task_type="render_fragment",
            payload={"project_id": "project-1", "fragment_id": "fragment-1"},
            result={},
        ),
    ]

    class _Scalars:
        def __init__(self, rows):
            self.rows = rows

        def all(self):
            return self.rows

    class _Result:
        def __init__(self, rows):
            self.rows = rows

        def scalars(self):
            return _Scalars(self.rows)

    class _Session:
        query_count = 0

        async def execute(self, _stmt):
            self.query_count += 1
            return _Result(members if self.query_count == 1 else tasks)

        async def flush(self):
            return None

    async def own_project(_session, _user, project_id):
        return SimpleNamespace(id=project_id)

    async def own_clip(_session, _project, clip_id):
        return clip

    canceled = []

    async def cancel_task(_session, _user, task_id):
        canceled.append(task_id)
        return SimpleNamespace(id=task_id)

    monkeypatch.setattr(projects_api, "_own", own_project)
    monkeypatch.setattr(projects_api, "_own_clip", own_clip)
    monkeypatch.setattr(projects_api, "clip_out", lambda value, ids: {"id": value.id})
    monkeypatch.setattr(projects_api.task_svc, "cancel_task", cancel_task)
    session = _Session()

    out = await projects_api.cancel_clip_render(
        "project-1",
        "clip-1",
        SimpleNamespace(id="user-1"),
        session,
    )

    assert canceled == ["fragment-task"]
    assert out["canceled_task_ids"] == ["fragment-task"]
