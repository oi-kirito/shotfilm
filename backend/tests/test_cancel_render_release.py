"""任务中心取消出片后，片段 / 分镜不再停在 rendering（「生成本片段」可以再点）。"""

from types import SimpleNamespace

import pytest
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.models import ProjectClip, ProjectFragment, TaskRun
from app.models.base import Base
from app.services.tasks import service as task_service


class _Session:
    def __init__(self, clips=(), frags=()):
        self.clips = {c.id: c for c in clips}
        self.frags = {f.id: f for f in frags}
        self.events = []

    async def get(self, model, key):
        if model is ProjectClip:
            return self.clips.get(key)
        if model is ProjectFragment:
            return self.frags.get(key)
        raise AssertionError(model)

    def add(self, value):
        self.events.append(value)

    async def scalars(self, statement):
        return [f for f in self.frags.values() if getattr(f, "clip_id", None) and f.status == "rendering"]

    async def flush(self):
        return None


def _task(tid, domain, task_type, payload=None, result=None):
    return SimpleNamespace(
        id=tid, user_id="u", domain=domain, task_type=task_type, status="awaiting_poll",
        progress=30, stage="出片中", finished_at=None, payload=payload or {}, result=result or {},
    )


def test_render_targets_reads_existing_fields():
    t = _task("e", "comic", "render_episode", {"fragment_ids": ["f1", "f1"]}, {"clip_id": "c1"})
    assert task_service.render_targets(t) == (["c1"], ["f1"])
    p = _task("p", "comic", "render_fragment", {"fragment_ids": ["f1"]}, {"render_children": {"c1": "e", "c2": "e2"}})
    assert task_service.render_targets(p) == (["c1", "c2"], ["f1"])
    g = _task("g", "comfyui", "generate", {"clip_id": "c3"})
    assert task_service.render_targets(g) == (["c3"], [])
    # 别的任务类型不碰片段
    assert task_service.render_targets(_task("x", "comic", "extract_assets", {"clip_id": "c1"})) == ([], [])


@pytest.mark.asyncio
async def test_release_restores_previous_state():
    with_old = SimpleNamespace(id="c1", video_status="rendering", video_url="/static/old.mp4", status="ready")
    fresh = SimpleNamespace(id="c2", video_status="rendering", video_url=None, status="rendering")
    done = SimpleNamespace(id="c3", video_status="ready", video_url="/static/x.mp4", status="ready")
    mine = SimpleNamespace(id="f1", status="rendering", task_id="e", video_url=None)
    other = SimpleNamespace(id="f2", status="rendering", task_id="someone-else", video_url=None)
    session = _Session([with_old, fresh, done], [mine, other])
    t = _task("e", "comic", "render_episode", {"fragment_ids": ["f1", "f2"]},
              {"render_children": {"c1": "x", "c2": "y", "c3": "z"}})
    t.domain, t.task_type = "comic", "render_fragment"
    released = await task_service.release_canceled_render(session, t)
    assert (with_old.video_status, with_old.status) == ("stale", "ready")
    assert (fresh.video_status, fresh.status) == ("pending", "pending")
    assert done.video_status == "ready"
    assert (mine.status, mine.task_id) == ("pending", None)
    assert other.status == "rendering"  # 别的任务在出这一镜，不动
    assert released == 3


@pytest.mark.asyncio
@pytest.mark.parametrize("target, other_clip", [
    ({"fragment_id": "f1"}, "c2"),
    ({"clip_id": "c1"}, "c2"),
    ({"clip_id": "c1"}, "c1"),
])
async def test_cancel_episode_releases_current_render_without_payload_ids(target, other_clip):
    engine = create_async_engine("sqlite+aiosqlite://")
    sessions = async_sessionmaker(engine, autoflush=False)
    try:
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all, tables=[ProjectClip.__table__, ProjectFragment.__table__])
        async with sessions.begin() as session:
            episode = {"project_id": "p", "episode_id": "ep"}
            session.add(ProjectClip(**episode, id="c1", video_status="rendering", video_url="/old.mp4"))
            for i, owner in enumerate(["t", "t", "new"], 1):
                session.add(ProjectFragment(
                    **episode, id=f"f{i}", index=i, clip_id=other_clip if owner == "new" else "c1",
                    status="rendering", task_id=owner, video_url="/old.mp4",
                ))
        async with sessions.begin() as session:
            task = _task("t", "comic", "render_episode", episode, target)
            await task_service.release_canceled_render(session, task)
        async with sessions() as session:
            first = await session.get(ProjectFragment, "f1")
            assert (first.status, first.task_id, first.video_url) == ("pending", None, "/old.mp4")
            if "clip_id" in target:
                second = await session.get(ProjectFragment, "f2")
                assert (second.status, second.task_id) == ("pending", None)
                clip = await session.get(ProjectClip, "c1")
                assert clip.video_status == ("rendering" if other_clip == "c1" else "stale")
                assert clip.video_url == "/old.mp4"
            other = await session.get(ProjectFragment, "f3")
            assert (other.status, other.task_id) == ("rendering", "new")
    finally:
        await engine.dispose()


@pytest.mark.asyncio
@pytest.mark.parametrize("cancel_id, owner", [("batch", "new"), ("comfy", "new"), ("batch", "old")])
async def test_cancel_only_releases_clips_still_owned_by_canceled_render(cancel_id, owner):
    engine = create_async_engine("sqlite+aiosqlite://")
    sessions = async_sessionmaker(engine, autoflush=False)
    try:
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)
        async with sessions.begin() as session:
            episode = {"project_id": "p", "episode_id": "ep"}
            session.add_all([
                TaskRun(id="batch", user_id="u", domain="comic", task_type="render_episode",
                        status="awaiting_poll", result={"render_children": {"c1": "old"}}),
                TaskRun(id="old", user_id="u", domain="comic", task_type="render_episode",
                        status="awaiting_poll", result={"clip_id": "c1", "comfy_child_task_id": "comfy"}),
                TaskRun(id="comfy", user_id="u", domain="comfyui", task_type="generate",
                        status="awaiting_poll", payload={"clip_id": "c1"}),
                ProjectClip(**episode, id="c1", video_status="rendering", video_url="/old.mp4"),
                ProjectFragment(**episode, id="f1", clip_id="c1", status="rendering", task_id=owner),
            ])
        async with sessions.begin() as session:
            await task_service.cancel_task(session, SimpleNamespace(id="u"), cancel_id)
        async with sessions() as session:
            assert (await session.get(TaskRun, "comfy")).status == "canceled"
            clip = await session.get(ProjectClip, "c1")
            fragment = await session.get(ProjectFragment, "f1")
            assert clip.video_url == "/old.mp4"
            if owner == "old":
                assert clip.video_status == "stale"
                assert (fragment.status, fragment.task_id) == ("pending", None)
            else:
                assert clip.video_status == "rendering"
                assert (fragment.status, fragment.task_id) == ("rendering", "new")
    finally:
        await engine.dispose()


@pytest.mark.asyncio
async def test_cancel_task_releases_clip_of_comfy_child(monkeypatch):
    clip = SimpleNamespace(id="c1", video_status="rendering", video_url=None, status="rendering")
    task = _task("g", "comfyui", "generate", {"clip_id": "c1"}, {})

    async def get_task(_session, _uid, _tid):
        return task

    monkeypatch.setattr(task_service, "get_task", get_task)
    session = _Session([clip])
    out = await task_service.cancel_task(session, SimpleNamespace(id="u"), "g")
    assert out.status == "canceled"
    assert clip.video_status == "pending"
