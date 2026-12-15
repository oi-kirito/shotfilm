"""启动时回收上次进程留下的任务（services/task_recovery.py）。

用独立的 SQLite 临时库，不碰 .env 里的真实库；不调用任何模型、不发网络请求。
"""

from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
import pytest_asyncio
from sqlalchemy import select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.models import ProjectAsset, TaskEvent, TaskRun
from app.models.base import Base
from app.services import task_recovery
from app.services.task_recovery import (
    INTERRUPTED_ERROR,
    RESUME_POLL_STAGE,
    recover_interrupted_tasks,
)
from app.services.tasks.video_submission import MARKER, UNCERTAIN

OLD = "old-host:1111"
NOW = datetime(2026, 11, 25, 12, 0, tzinfo=timezone.utc)


@pytest_asyncio.fixture
async def sessions(tmp_path, monkeypatch):
    engine = create_async_engine(f"sqlite+aiosqlite:///{tmp_path / 'recovery.db'}")
    factory = async_sessionmaker(engine, expire_on_commit=False, autoflush=False)
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    @asynccontextmanager
    async def scope():
        async with factory() as session:
            try:
                yield session
                await session.commit()
            except Exception:
                await session.rollback()
                raise

    monkeypatch.setattr(task_recovery, "session_scope", scope)
    try:
        yield factory
    finally:
        await engine.dispose()


def _task(task_id: str, **kw) -> TaskRun:
    base = dict(
        id=task_id,
        user_id="u",
        domain="comic",
        task_type="generate_clip_prompt",
        status="running",
        worker_name=OLD,
        attempts=1,
        max_attempts=3,
        progress=40,
        stage="正在写提示词",
        lease_expires_at=NOW + timedelta(seconds=120),
        heartbeat_at=NOW - timedelta(seconds=20),
    )
    base.update(kw)
    return TaskRun(**base)


async def _get(sessions, task_id: str) -> TaskRun:
    async with sessions() as session:
        return await session.get(TaskRun, task_id)


@pytest.mark.asyncio
async def test_single_process_restart_recovers_every_kind(sessions):
    async with sessions.begin() as session:
        session.add_all([
            # 普通任务跑到一半：判失败，可重试
            _task("leaf"),
            # 领了还没开始：放回队列，领取次数还回去
            _task("leased", status="leased", attempts=2, stage=None),
            # 已提交到云机 ComfyUI：凭 prompt_id 继续轮询
            _task("comfy", domain="comfyui", task_type="generate", result={
                "provider": "comfyui", "mode": "remote", "base_url": "https://gz14.example", "prompt_id": "p-123",
            }),
            # 云机还没提交（没有 prompt_id）：判失败
            _task("comfy-new", domain="comfyui", task_type="generate", result={"progress_plan": []}),
            # 付费视频已发出、回执没落库：提交结果待确认，不能直接重试
            _task("paid", domain="video", task_type="generate", result={MARKER: "paid"}),
            # 编排类：从断点继续
            _task("parent", task_type="render_episode", attempts=1, result={"render_children": {"c1": "x"}}),
            _task("auto", task_type="auto_episode", attempts=0, result={"phase": "prompts"}),
            # 轮询占位推后 6 分钟：改成立刻轮询
            _task("waiting", domain="comfyui", task_type="generate", status="awaiting_poll",
                  next_poll_at=NOW + timedelta(minutes=6), lease_expires_at=None,
                  result={"mode": "remote", "base_url": "https://gz14.example", "prompt_id": "p-9"}),
            # 结束的、排队的不动
            _task("done", status="succeeded"),
            _task("queued", status="pending", attempts=0, worker_name=None, lease_expires_at=None),
        ])

    summary = await recover_interrupted_tasks(single_process=True, runtime_name="new-host:2222", now=NOW)
    assert summary == {
        "failed": 2, "uncertain": 1, "resumed_poll": 1, "requeued": 1, "continued": 2, "poll_now": 1,
    }

    leaf = await _get(sessions, "leaf")
    assert leaf.status == "failed" and leaf.error == INTERRUPTED_ERROR
    assert leaf.finished_at is not None and leaf.lease_expires_at is None
    assert not (leaf.result or {}).get(MARKER), "带提交标记的任务不能重试，这里必须没有"
    assert (leaf.result or {}).get("interrupted_by_restart") is True

    leased = await _get(sessions, "leased")
    assert leased.status == "pending" and leased.attempts == 1 and leased.lease_expires_at is None

    comfy = await _get(sessions, "comfy")
    assert comfy.status == "awaiting_poll" and comfy.upstream_task_id == "p-123"
    assert comfy.stage == RESUME_POLL_STAGE and comfy.error is None
    assert comfy.result["prompt_id"] == "p-123"

    assert (await _get(sessions, "comfy-new")).status == "failed"

    paid = await _get(sessions, "paid")
    assert paid.status == "failed" and paid.error == UNCERTAIN

    parent = await _get(sessions, "parent")
    assert parent.status == "pending" and parent.result == {"render_children": {"c1": "x"}}
    auto = await _get(sessions, "auto")
    assert auto.status == "pending" and auto.stage == "从已保存的分镜进度继续"

    waiting = await _get(sessions, "waiting")
    assert waiting.status == "awaiting_poll"
    assert task_recovery._aware(waiting.next_poll_at) <= NOW

    assert (await _get(sessions, "done")).status == "succeeded"
    queued = await _get(sessions, "queued")
    assert queued.status == "pending" and queued.attempts == 0

    async with sessions() as session:
        events = (await session.execute(select(TaskEvent))).scalars().all()
    by_task = {e.task_id: e.event for e in events}
    assert by_task["leaf"] == "failed" and by_task["comfy"] == "recovered" and by_task["parent"] == "recovered"


@pytest.mark.asyncio
async def test_failed_extract_assets_releases_generating_asset(sessions):
    async with sessions.begin() as session:
        session.add(ProjectAsset(id="a1", project_id="p", name="老周", status="generating"))
        session.add(_task("extract", task_type="extract_assets", result={"project_asset_id": "a1"}))
    await recover_interrupted_tasks(single_process=True, runtime_name="new", now=NOW)
    async with sessions() as session:
        assert (await session.get(TaskRun, "extract")).status == "failed"
        assert (await session.get(ProjectAsset, "a1")).status == "failed"


@pytest.mark.asyncio
async def test_orchestrator_gives_up_after_repeated_restarts(sessions):
    async with sessions.begin() as session:
        session.add(_task("parent", task_type="render_fragment", attempts=3, max_attempts=3))
    await recover_interrupted_tasks(single_process=True, runtime_name="new", now=NOW)
    parent = await _get(sessions, "parent")
    assert parent.status == "failed" and parent.error == INTERRUPTED_ERROR


@pytest.mark.asyncio
async def test_multi_process_only_touches_certain_orphans(sessions):
    async with sessions.begin() as session:
        session.add_all([
            # 别的进程正在跑、租约还有效：不碰
            _task("alive", worker_name="other-host:3333"),
            _task("alive-poll", status="awaiting_poll", worker_name="other-host:3333",
                  next_poll_at=NOW + timedelta(minutes=6), lease_expires_at=None),
            # 和本进程同名：上一个同名进程留下的
            _task("same-name", worker_name="me:1"),
            # 租约早就过期
            _task("expired", worker_name="other-host:4444", lease_expires_at=NOW - timedelta(minutes=10)),
        ])
    summary = await recover_interrupted_tasks(single_process=False, runtime_name="me:1", now=NOW)
    assert summary["failed"] == 2
    assert (await _get(sessions, "alive")).status == "running"
    alive_poll = await _get(sessions, "alive-poll")
    assert task_recovery._aware(alive_poll.next_poll_at) > NOW
    assert (await _get(sessions, "same-name")).status == "failed"
    assert (await _get(sessions, "expired")).status == "failed"


@pytest.mark.asyncio
async def test_nothing_to_do_is_quiet(sessions):
    summary = await recover_interrupted_tasks(single_process=True, runtime_name="new", now=NOW)
    assert not any(summary.values())


def test_main_runs_recovery_before_runtime_starts():
    source = (Path(__file__).resolve().parents[1] / "app" / "main.py").read_text(encoding="utf-8")
    lifespan = source[source.index("async def lifespan"):]
    assert "await recover_interrupted_tasks()" in lifespan
    assert lifespan.index("await recover_interrupted_tasks()") < lifespan.index("await start_runtime()")


def test_sqlite_has_wal_and_busy_timeout():
    source = (Path(__file__).resolve().parents[1] / "app" / "db.py").read_text(encoding="utf-8")
    assert "PRAGMA journal_mode=WAL" in source
    assert "PRAGMA busy_timeout=" in source
