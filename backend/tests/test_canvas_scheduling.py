"""用真实 WAL 数据库模拟调度期间另一条写入、坏记录和多个画布同时等待。"""

from datetime import datetime, timedelta

import pytest
import pytest_asyncio
from sqlalchemy import insert, update
from sqlalchemy.exc import StatementError
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app import db
from app.models import CanvasNodeRun, CanvasRun
from app.services import canvas_runtime as runtime


@pytest_asyncio.fixture
async def sessions(tmp_path, monkeypatch):
    engine = create_async_engine(f"sqlite+aiosqlite:///{tmp_path / 'scheduler.db'}", connect_args={"timeout": 1})
    factory = async_sessionmaker(engine, expire_on_commit=False)
    monkeypatch.setattr(db, "session_scope", factory.begin)
    try:
        async with engine.begin() as conn:
            await conn.exec_driver_sql("PRAGMA journal_mode=WAL")
            for model in (CanvasRun, CanvasNodeRun):
                await conn.run_sync(model.__table__.create)
        yield factory
    finally:
        await engine.dispose()


async def seed(sessions, count=2):
    async with sessions.begin() as session:
        await session.execute(insert(CanvasRun), [
            dict(id=str(i), user_id="u", project_id=str(i), status="running", target_node_id="video",
                 created_at=datetime(2026, 1, 1) + timedelta(seconds=i)) for i in range(count)
        ])
        session.add(CanvasNodeRun(id="node", run_id="0", node_id="video", node_type="video_generation"))


@pytest.mark.asyncio
async def test_broken_canvas_rolls_back_without_delaying_other_projects(sessions, monkeypatch):
    await seed(sessions)
    scheduler = runtime.CanvasRuntime()

    async def refresh(session, run):
        run.status = "succeeded"
        await session.flush()
        if run.id == "0":
            raise ValueError("invalid graph")

    monkeypatch.setattr(runtime, "refresh_run", refresh)
    await scheduler._tick()
    async with sessions() as session:
        assert (await session.get(CanvasRun, "0")).status == "running"
        assert (await session.get(CanvasRun, "1")).status == "succeeded"
    assert scheduler._run_errors["0"][0] == 1


@pytest.mark.asyncio
async def test_concurrent_save_cannot_fail_the_run_or_double_claim(sessions, monkeypatch):
    await seed(sessions)
    scheduler = runtime.CanvasRuntime()
    monkeypatch.setattr(runtime, "RUN_ERROR_LIMIT", 1)
    monkeypatch.setattr(runtime, "RUN_ERROR_GRACE_SEC", 0)
    saves = []
    claims = []

    async def refresh(session, run):
        if run.id == "1":
            run.status = "succeeded"
            return
        node = await session.get(CanvasNodeRun, "node")
        if not saves:
            async with sessions.begin() as writer:
                await writer.execute(update(CanvasRun).where(CanvasRun.id == "1").values(credits_spent=1))
            saves.append(True)
        if await runtime._claim_node_for_start(session, node):
            claims.append(run.id)
            node.status = "running"
            node.task_id = "queued"

    monkeypatch.setattr(runtime, "refresh_run", refresh)
    await scheduler._tick()
    async with sessions() as session:
        assert (await session.get(CanvasRun, "0")).status == "running"
        assert (await session.get(CanvasRun, "1")).status == "succeeded"
    for _ in range(2):
        await scheduler._tick()
    assert claims == ["0"]
    assert not scheduler._run_errors


@pytest.mark.asyncio
async def test_pending_runs_past_the_first_page_also_progress(sessions, monkeypatch):
    await seed(sessions, 25)
    scheduler = runtime.CanvasRuntime()
    seen = []

    async def refresh(session, run):
        seen.append(run.id)

    monkeypatch.setattr(runtime, "refresh_run", refresh)
    await scheduler._tick()
    assert len(seen) == 20
    await scheduler._tick()
    assert set(seen) == {str(i) for i in range(25)}


@pytest.mark.asyncio
async def test_persistent_failure_does_not_expose_sql_or_affect_healthy_run(sessions, monkeypatch):
    await seed(sessions)
    scheduler = runtime.CanvasRuntime()
    monkeypatch.setattr(runtime, "RUN_ERROR_LIMIT", 2)
    monkeypatch.setattr(runtime, "RUN_ERROR_GRACE_SEC", 0)

    async def refresh(session, run):
        if run.id == "0":
            raise StatementError("错误", "INSERT INTO tasks", {"body": "私有剧本"}, ValueError())

    monkeypatch.setattr(runtime, "refresh_run", refresh)
    await scheduler._tick()
    await scheduler._tick()
    async with sessions() as session:
        failed = await session.get(CanvasRun, "0")
        node = await session.get(CanvasNodeRun, "node")
        assert failed.status == node.status == "failed"
        assert "重试失败项" in failed.error and failed.error == node.error
        assert "私有剧本" not in node.error and "INSERT" not in node.error
        assert (await session.get(CanvasRun, "1")).status == "running"
    assert not scheduler._run_errors


@pytest.mark.asyncio
async def test_cancel_during_refresh_survives_the_old_snapshot(sessions, monkeypatch):
    await seed(sessions, 1)
    scheduler = runtime.CanvasRuntime()

    async def refresh(session, run):
        node = await session.get(CanvasNodeRun, "node")
        async with sessions.begin() as writer:
            await writer.execute(update(CanvasNodeRun).values(status="canceled"))
            await writer.execute(update(CanvasRun).values(status="canceled"))
        assert not await runtime._claim_node_for_start(session, node)
        run.status = "succeeded"

    monkeypatch.setattr(runtime, "refresh_run", refresh)
    await scheduler._tick()
    async with sessions() as session:
        assert (await session.get(CanvasRun, "0")).status == "canceled"
        assert (await session.get(CanvasNodeRun, "node")).status == "canceled"
    assert not scheduler._run_errors
