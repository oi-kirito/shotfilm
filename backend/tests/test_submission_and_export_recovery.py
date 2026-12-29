"""Exercise paid submission recovery and export locking with independent database connections."""

import asyncio
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
import pytest_asyncio
from fastapi import HTTPException
from sqlalchemy import event, func, inspect, select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.api.episode_export import _create_export
from app.models import ProjectEpisode, TaskRun
from app.models.base import Base
from app.services import storage
from app.services.episode_export import restore_segments
from app.services.tasks import runtime as runtime_module
from app.services.tasks.context import TaskContext
from app.services.tasks.runtime import TaskRuntime
from app.services.tasks.video_submission import UNCERTAIN, submission_context, video_create_request
from app.services.video_concat import Segment, VideoConcatError


@pytest_asyncio.fixture
async def sessions(tmp_path, monkeypatch):
    engine = create_async_engine(f"sqlite+aiosqlite:///{tmp_path / 'tasks.db'}")
    factory = async_sessionmaker(engine, expire_on_commit=False, autoflush=False)
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    @asynccontextmanager
    async def scope():
        async with factory() as session:
            yield session
            await session.commit()

    monkeypatch.setattr(runtime_module, "session_scope", scope)
    try:
        yield factory
    finally:
        await engine.dispose()


@pytest.mark.asyncio
@pytest.mark.parametrize("status", ["pending", "awaiting_poll"])
async def test_claim_skips_large_task_json_until_execution(sessions, status):
    worker = TaskRuntime()
    due = datetime.now(timezone.utc) - timedelta(seconds=1)
    async with sessions.begin() as session:
        session.add(TaskRun(id="t", user_id="u", domain="video", task_type="generate",
                            status=status, next_poll_at=due, payload={"prompt": "test"},
                            result={"upstream": "raw"}, asset_ids=["a"]))

    deferred = []

    def record_load(task, context):
        deferred.append(inspect(task).unloaded)

    event.listen(TaskRun, "load", record_load)
    try:
        claim = worker._claim_pending if status == "pending" else worker._claim_due_polls
        assert await claim(1) == ["t"]
        assert await claim(1) == []
    finally:
        event.remove(TaskRun, "load", record_load)
    assert len(deferred) == 1
    assert {"payload", "result", "asset_ids"} <= deferred[0]
    async with sessions() as session:
        task = await session.get(TaskRun, "t")
        assert task.worker_name == worker.name
        assert task.status == ("leased" if status == "pending" else "awaiting_poll")
        assert (task.payload, task.result, task.asset_ids) == ({"prompt": "test"}, {"upstream": "raw"}, ["a"])


@pytest.mark.asyncio
async def test_concurrent_exports_share_one_task_and_pin_version(sessions, tmp_path, monkeypatch):
    monkeypatch.setattr(storage, "public_url", lambda p: "/static/" + p.name)
    monkeypatch.setattr(storage, "local_path", lambda url: tmp_path / url.split("/")[-1])
    a, b = tmp_path / "a.mp4", tmp_path / "b.mp4"
    a.touch()
    b.touch()
    segments = [Segment(1, paths=[a])]
    async with sessions.begin() as session:
        session.add(ProjectEpisode(id="e", project_id="p"))
    async def submit():
        async with sessions.begin() as session:
            ep = await session.get(ProjectEpisode, "e")
            task, reused = await _create_export(session, SimpleNamespace(id="u"),
                SimpleNamespace(id="p", config_json={}), ep, segments, skip_missing=False)
            return task.id, reused
    first, second = await asyncio.gather(submit(), submit())
    assert first[0] == second[0] and first[1] != second[1]
    segments[0].paths = [b]
    with pytest.raises(HTTPException) as exc:
        await submit()
    assert exc.value.status_code == 409
    async with sessions() as session:
        assert await session.scalar(select(func.count()).select_from(TaskRun)) == 1
        task = await session.get(TaskRun, first[0])
        assert restore_segments(task.payload["segments"])[0].paths == [a]
        a.unlink()
        with pytest.raises(VideoConcatError, match="提交时选中"):
            restore_segments(task.payload["segments"])
    workers = [TaskRuntime(), TaskRuntime()]
    claims = await asyncio.gather(*(worker._claim_pending(1) for worker in workers))
    assert sorted(map(len, claims)) == [0, 1]


@pytest.mark.asyncio
async def test_concurrent_poll_claims_have_one_owner(sessions, monkeypatch):
    due = datetime.now(timezone.utc) - timedelta(seconds=1)
    async with sessions.begin() as session:
        session.add(TaskRun(id="t", user_id="u", domain="video", task_type="generate",
                            status="awaiting_poll", next_poll_at=due))

    workers = [TaskRuntime(), TaskRuntime()]
    workers[0].name, workers[1].name = "first", "second"
    # Both SQLite connections must see the same due row before either can claim it.
    read = asyncio.Barrier(2)
    execute = sessions.class_.execute

    async def simultaneous_read(session, stmt, *args, **kwargs):
        result = await execute(session, stmt, *args, **kwargs)
        if stmt.is_select:
            await asyncio.wait_for(read.wait(), timeout=5)
        return result

    with monkeypatch.context() as patch:
        patch.setattr(sessions.class_, "execute", simultaneous_read)
        claims = await asyncio.gather(*(worker._claim_due_polls(1) for worker in workers))
    assert sorted(claims) == [[], ["t"]]
    async with sessions() as session:
        task = await session.get(TaskRun, "t")
        assert task.worker_name == workers[claims.index(["t"])].name
        assert task.next_poll_at > datetime.now(timezone.utc).replace(tzinfo=None)


@pytest.mark.asyncio
async def test_interruption_after_upstream_acceptance_never_requeues(sessions):
    worker = TaskRuntime()
    async with sessions.begin() as session:
        session.add(TaskRun(id="t", domain="video", task_type="generate", status="running",
                            user_id="u", worker_name=worker.name, attempts=1, max_attempts=3,
                            lease_expires_at=datetime.now(timezone.utc) - timedelta(hours=1)))
    client = SimpleNamespace(request=AsyncMock(return_value={"id": "accepted"}))
    async with sessions() as session:
        task = await session.get(TaskRun, "t")
        token = submission_context.set(TaskContext(session, task, SimpleNamespace(id="u")))
        try:
            await video_create_request(client, "/videos", json_body={"prompt": "test"})
        finally:
            submission_context.reset(token)
        # Lose the in-memory reply before applying the outcome, as on process exit.
    await worker._recover_orphans(SimpleNamespace(task_recover_grace_sec=0))
    async with sessions() as session:
        task = await session.get(TaskRun, "t")
        assert task.status == "failed" and task.error == UNCERTAIN
    assert await worker._claim_pending(1) == []
    client.request.assert_awaited_once_with("POST", "/videos", retries=1, json_body={"prompt": "test"})


@pytest.mark.asyncio
@pytest.mark.parametrize(("reply", "expected"), [("accepted", "awaiting_poll"), ("lost", "failed"), ("limited", "pending")])
async def test_runtime_tracks_video_submission_outcome(sessions, monkeypatch, reply, expected):
    from app.models import User
    from app.services.ark.client import ArkError
    from app.services.tasks.context import TaskOutcome

    worker = TaskRuntime()
    async with sessions.begin() as session:
        session.add(User(id="u", email="test@example.test"))
        session.add(TaskRun(id="t", user_id="u", domain="video", task_type="generate",
                            status="leased", worker_name=worker.name, attempts=1, max_attempts=3))
    client = SimpleNamespace(request=AsyncMock(return_value={"id": "upstream"}))
    if reply == "lost":
        client.request.side_effect = ArkError("response lost")
    elif reply == "limited":
        client.request.side_effect = ArkError("rate limit", status_code=429)

    async def run(ctx):
        try:
            response = await video_create_request(client, "/videos", json_body={})
            return TaskOutcome.awaiting(response["id"])
        except ArkError as exc:
            return TaskOutcome.fail(str(exc))

    monkeypatch.setattr(runtime_module, "get_handler", lambda *args: SimpleNamespace(run=run))
    await worker._execute("t")
    async with sessions() as session:
        task = await session.get(TaskRun, "t")
        assert task.status == expected
        assert task.upstream_task_id == ("upstream" if reply == "accepted" else None)
        assert bool((task.result or {}).get("video_submission_pending")) == (reply == "lost")
    client.request.assert_awaited_once()


@pytest.mark.asyncio
async def test_preview_uses_the_export_snapshot_including_the_same_gaps(sessions, monkeypatch, tmp_path):
    from app.api import episode_export
    from app.models import Project
    from app.services.episode_export import snapshot_segments, snapshot_version

    segments = [
        Segment(1, clip_id="current", paths=[tmp_path / "v3.mp4"], stale=True),
        Segment(4, clip_id="gap", paths=[tmp_path / "partial.mp4"], reason="部分分镜未出片"),
        Segment(7, clip_id="shots", paths=[tmp_path / "b.mp4", tmp_path / "a.mp4"]),
    ]
    monkeypatch.setattr(storage, "public_url", lambda p: "/static/" + p.name)
    monkeypatch.setattr(episode_export, "collect_episode_segments", AsyncMock(return_value=segments))
    monkeypatch.setattr(episode_export, "ffmpeg_status", lambda: {"ok": True})
    async with sessions.begin() as session:
        session.add(Project(id="p", user_id="u", config_json={"ratio": "9:16"}))
        session.add(ProjectEpisode(id="e", project_id="p"))
    async with sessions.begin() as session:
        plan = await episode_export.export_plan("p", "e", SimpleNamespace(id="u"), session)
    assert plan["plan_version"] == snapshot_version(snapshot_segments(segments), ratio="9:16")
    assert [row["preview_urls"] for row in plan["segments"]] == [
        ["/static/v3.mp4"], [], ["/static/b.mp4", "/static/a.mp4"],
    ]
    assert plan["missing"] == [4] and plan["stale_count"] == 1


@pytest.mark.asyncio
async def test_export_rechecks_ratio_and_both_retry_routes(sessions, monkeypatch, tmp_path):
    from app.api import admin, episode_export, tasks
    from app.models import Project
    from app.services.episode_export import snapshot_segments

    user = SimpleNamespace(id="u")
    segments = [Segment(1, paths=[tmp_path / "original.mp4"])]
    monkeypatch.setattr(storage, "public_url", lambda p: "/static/" + p.name)
    monkeypatch.setattr(episode_export, "collect_episode_segments", AsyncMock(return_value=segments))
    async with sessions.begin() as session:
        session.add(Project(id="p", user_id="u", config_json={"ratio": "9:16"}))
        session.add(ProjectEpisode(id="e", project_id="p"))
    async with sessions.begin() as session:
        plan = await episode_export.export_plan("p", "e", user, session)
        project = await session.get(Project, "p")
        project.config_json = {"ratio": "16:9"}
    async with sessions.begin() as session:
        with pytest.raises(HTTPException, match="画幅") as err:
            await episode_export.create_export_task("p", "e", user, session,
                episode_export.EpisodeExportTaskIn(plan_version=plan["plan_version"]))
        assert err.value.status_code == 409
        for key, state, ratio in [("old", "failed", "9:16"), ("active", "running", "16:9")]:
            session.add(TaskRun(id=key, status=state, user_id="u", domain="comic", task_type="export_episode",
                                payload={"episode_id": "e", "ratio": ratio, "segments": snapshot_segments(segments)}))
    for retry in [tasks.retry_task, admin.retry_task]:
        async with sessions.begin() as session:
            with pytest.raises(HTTPException) as err:
                await retry("old", user, session)
            assert err.value.status_code == 409
    async with sessions.begin() as session:
        active = await session.get(TaskRun, "active")
        active.payload = {**active.payload, "ratio": "9:16"}
    for retry in [tasks.retry_task, admin.retry_task]:
        async with sessions.begin() as session:
            result = await retry("old", user, session)
            assert result["task"]["id"] == "active"

@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["render_fragment", "render_episode"])
async def test_retry_chain_starts_at_first_failed_clip_and_shares_submission(sessions, kind):
    from app.api import tasks
    from app.models import ProjectClip, ProjectFragment

    payload = {"project_id": "p", "episode_id": "e", "fragment_ids": ["f1"], "fragment_id": "f1",
               "follow_chain": True, "resolution": "720p", "models": {"video_generation": "selected"}}
    async with sessions.begin() as session:
        session.add(ProjectEpisode(id="e", project_id="p"))
        session.add(TaskRun(id="old", status="failed", user_id="u", domain="comic", task_type=kind,
                            payload=payload, result={"video_failures": [{"clip_id": "c6", "clip_index": 6},
                                                                     {"clip_id": "c3", "clip_index": 3}]}))
        for no in (1, 3, 6):
            session.add(ProjectClip(id=f"c{no}", project_id="p", episode_id="e", index=no,
                                    video_status="ready" if no == 1 else "failed", video_url="/old.mp4"))
        for i, no in enumerate([1, 3, 3, 6], 1):
            session.add(ProjectFragment(id=f"f{i}", project_id="p", episode_id="e", index=i,
                                        clip_id=f"c{no}", clip_index=no, attempts=3,
                                        status="ready" if no == 1 else "failed_hard"))

    async def retry():
        async with sessions.begin() as session:
            return await tasks.retry_task("old", SimpleNamespace(id="u"), session)

    first, second = await asyncio.gather(retry(), retry())
    assert first["task"]["id"] == second["task"]["id"]
    assert bool(first.get("duplicate")) != bool(second.get("duplicate"))
    assert first["task"]["payload"] == {**{k: v for k, v in payload.items() if k != "fragment_id"},
                                        "fragment_ids": ["f2", "f3"]}
    async with sessions() as session:
        assert (await session.get(TaskRun, "old")).payload == payload
        assert (await session.get(ProjectClip, "c1")).video_status == "ready"
        assert (await session.get(ProjectFragment, "f1")).attempts == 3
        assert (await session.get(ProjectFragment, "f2")).attempts == 0
        assert (await session.get(ProjectFragment, "f4")).attempts == 3


@pytest.mark.asyncio
@pytest.mark.parametrize("reason", ["ready", "uncertain", "busy", "missing"])
async def test_retry_chain_cannot_replay_old_or_unconfirmed_video(sessions, reason):
    from app.api import tasks
    from app.models import ProjectClip, ProjectFragment

    async with sessions.begin() as session:
        session.add(ProjectEpisode(id="e", project_id="p"))
        session.add(TaskRun(id="old", user_id="u", domain="comic", task_type="render_fragment", status="failed",
                            payload={"project_id": "p", "episode_id": "e", "follow_chain": True, "fragment_ids": ["f1"]},
                            result={"video_failures": [{"clip_id": "c3", "clip_index": 3}], "render_children": {"c3": "kid"}}))
        if reason != "missing":
            session.add(ProjectClip(id="c3", project_id="p", episode_id="e", index=3,
                                    video_status="ready" if reason == "ready" else "failed", video_url="/old.mp4"))
            session.add(ProjectFragment(id="f3", project_id="p", episode_id="e", clip_index=3, clip_id="c3"))
        if reason in ("busy", "uncertain"):
            session.add(TaskRun(id="kid", user_id="u", domain="comic", task_type="render_episode",
                                status="running" if reason == "busy" else "failed",
                                payload={"episode_id": "e", "fragment_ids": ["f3"], "render_parent_id": "old"},
                                result={"video_submission_pending": "kid"} if reason == "uncertain" else {}))
    async with sessions.begin() as session:
        with pytest.raises(HTTPException) as exc:
            await tasks.retry_task("old", SimpleNamespace(id="u"), session)
        assert exc.value.status_code == 409
        assert await session.scalar(select(func.count()).select_from(TaskRun).where(TaskRun.status == "pending")) == 0


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["render_fragment", "render_episode"])
async def test_retry_video_checks_other_active_scopes_and_reuses_a_matching_request(sessions, kind):
    from app.api import admin, tasks
    from app.models import ProjectClip, ProjectFragment

    user = SimpleNamespace(id="u", is_admin=True)
    payload = {"project_id": "p", "episode_id": "e", "fragment_ids": ["f2"], "follow_chain": False}
    async with sessions.begin() as session:
        session.add(ProjectEpisode(id="e", project_id="p"))
        for i in (1, 2, 3):
            session.add(ProjectClip(id=f"c{i}", project_id="p", episode_id="e", index=i))
            session.add(ProjectFragment(id=f"f{i}", project_id="p", episode_id="e", index=i,
                                        clip_id=f"c{i}", clip_index=i))
        session.add(TaskRun(id="old", status="failed", user_id="u", domain="comic", task_type=kind,
                            payload=payload))
        session.add(TaskRun(id="running", status="running", user_id="u", domain="comic", task_type=kind,
                            payload={**payload, "fragment_ids": ["f1", "f3"], "follow_chain": True}))
    for retry in (tasks.retry_task, admin.retry_task):
        async with sessions.begin() as session:
            with pytest.raises(HTTPException) as err:
                await retry("old", user, session)
            assert err.value.status_code == 409
            assert (await session.get(TaskRun, "old")).status == "failed"
    async with sessions.begin() as session:
        (await session.get(TaskRun, "running")).payload = payload
    for retry in (tasks.retry_task, admin.retry_task):
        async with sessions.begin() as session:
            out = await retry("old", user, session)
            assert out["task"]["id"] == "running"
            assert (await session.get(TaskRun, "old")).status == "failed"


@pytest.mark.asyncio
async def test_admin_chain_retry_also_resumes_at_failure_without_replaying_ready_clips(sessions):
    from app.api import admin
    from app.models import ProjectClip, ProjectFragment

    async with sessions.begin() as session:
        session.add(ProjectEpisode(id="e", project_id="p"))
        session.add(TaskRun(id="old", status="failed", user_id="u", domain="comic", task_type="render_fragment",
                            payload={"project_id": "p", "episode_id": "e", "follow_chain": True, "fragment_ids": ["f1"]},
                            result={"video_failures": [{"clip_id": "c2"}]}))
        for i in (1, 2):
            session.add(ProjectClip(id=f"c{i}", project_id="p", episode_id="e", index=i,
                                    video_status="ready" if i == 1 else "failed", video_url=f"/{i}.mp4"))
            session.add(ProjectFragment(id=f"f{i}", project_id="p", episode_id="e", index=i,
                                        clip_id=f"c{i}", clip_index=i, status="ready" if i == 1 else "failed_hard"))
    async with sessions.begin() as session:
        await admin.retry_task("old", SimpleNamespace(id="admin", is_admin=True), session)
        old = await session.get(TaskRun, "old")
        assert old.payload["fragment_ids"] == ["f2"] and old.status == "pending"
        assert (await session.get(ProjectClip, "c1")).video_status == "ready"
        assert (await session.get(ProjectClip, "c2")).video_status == "stale"


@pytest.mark.asyncio
async def test_uncertain_video_submission_cannot_be_retried(sessions):
    from app.api import tasks
    from app.models import User
    async with sessions.begin() as session:
        session.add(User(id="u2", email="retry@example.test"))
        session.add(TaskRun(id="uncertain", user_id="u2", domain="video", task_type="generate",
                            status="failed", result={"video_submission_pending": "uncertain"},
                            payload={"prompt": "same"}))
    async with sessions() as session:
        with pytest.raises(HTTPException, match="尚未确认"):
            await tasks.retry_task("uncertain", SimpleNamespace(id="u2"), session)
