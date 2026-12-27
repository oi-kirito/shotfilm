from contextlib import asynccontextmanager
import importlib
from types import SimpleNamespace

import pytest
import pytest_asyncio
from sqlalchemy import event
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.models import Project, ProjectAsset, TaskRun
from app.models.base import Base
from app.services.tasks.context import HandlerError, TaskContext
from app.services.tasks.service import cancel_task
from app.services.tasks.handlers import comic


@pytest_asyncio.fixture
async def asset_sessions(tmp_path, monkeypatch):
    engine = create_async_engine(
        f"sqlite+aiosqlite:///{tmp_path / 'assets.db'}",
        connect_args={"timeout": 0.2},
    )

    @event.listens_for(engine.sync_engine, "connect")
    def wal(connection, _record):
        cursor = connection.cursor()
        cursor.execute("PRAGMA journal_mode=WAL")
        cursor.close()

    factory = async_sessionmaker(engine, expire_on_commit=False, autoflush=False)
    async with engine.begin() as connection:
        await connection.run_sync(Base.metadata.create_all)
    async with factory() as session:
        session.add_all([
            Project(id="p", user_id="u", title="test"),
            ProjectAsset(id="a", project_id="p", name="prop", kind="prop", status="pending"),
            TaskRun(id="t", user_id="u", domain="comic", task_type="extract_assets",
                    status="running", payload={"project_id": "p", "asset_ids": ["a"]}),
            TaskRun(id="other", user_id="u", domain="comic", task_type="render_episode"),
        ])
        await session.commit()

    async def model(*_args):
        return SimpleNamespace(provider_key="test", upstream_model="image", model_str="test:image", capabilities={})

    async def make_asset(*_args, **_kwargs):
        return SimpleNamespace(id="generated")

    monkeypatch.setattr(comic, "pick_model", model)
    monkeypatch.setattr(comic, "get_ark_client", lambda *_: None)
    monkeypatch.setattr(comic, "make_asset", make_asset)
    monkeypatch.setattr(comic.storage, "style_reference_url", lambda *_: None)
    monkeypatch.setattr(comic.storage, "save_bytes", lambda *_a, **_k: (
        tmp_path / "image.png", "/static/image.png",
    ))
    try:
        yield factory
    finally:
        await engine.dispose()


@pytest.mark.asyncio
@pytest.mark.parametrize("model", ["codex-local:codex-image", "__comfy_workflow__:" + comic.SHEET_ID, "__comfy_workflow__:missing"])
async def test_asset_model_unavailable_does_not_leave_a_generating_card(asset_sessions, monkeypatch, model):
    async def missing(*_):
        raise HandlerError("没有可用的图像模型")

    monkeypatch.setattr(comic, "pick_model", missing)
    async with asset_sessions() as session:
        task = await session.get(TaskRun, "t")
        task.payload = {**task.payload, "model_str": model}
        result = await comic.ComicExtractAssets().run(TaskContext(session, task, SimpleNamespace(id="u")))
        assert result.status == "failed"
        await session.commit()
    async with asset_sessions() as session:
        assert (await session.get(ProjectAsset, "a")).status == "failed"


@pytest.mark.asyncio
@pytest.mark.parametrize("wrong_client", [False, True])
async def test_asset_switch_never_sends_references_to_a_fallback_channel(asset_sessions, monkeypatch, wrong_client):
    calls = []

    async def generate(*args, **kwargs):
        calls.append(kwargs)
        return SimpleNamespace(data=b"test", remote_url=None)

    monkeypatch.setattr(comic, "generate_image", generate)
    if wrong_client:
        monkeypatch.setattr(comic, "get_ark_client", lambda *_: SimpleNamespace(
            enabled=True, provider_key="another",
        ))
    async with asset_sessions() as session:
        task = await session.get(TaskRun, "t")
        task.payload = {**task.payload, "model_str": "test:image" if wrong_client else "codex-local:codex-image"}
        asset = await session.get(ProjectAsset, "a")
        asset.image_url = "/static/old.png"
        result = await comic.ComicExtractAssets().run(TaskContext(session, task, SimpleNamespace(id="u")))
        assert not calls
        assert result.status == "failed" and "生图模型" in result.error
        assert asset.status == "failed" and asset.image_url == "/static/old.png"


@pytest.mark.asyncio
@pytest.mark.parametrize("resume", [False, True])
async def test_asset_network_wait_does_not_block_other_task_writes(asset_sessions, monkeypatch, resume):
    calls = 0

    async def generate(*_args, **_kwargs):
        nonlocal calls
        calls += 1
        async with asset_sessions() as other:
            claimed = await other.get(ProjectAsset, "a")
            task = await other.get(TaskRun, "other")
            task.stage = "video poll completed"
            await other.commit()
            assert claimed.status == "generating"
        return SimpleNamespace(data=b"test", remote_url=None)

    monkeypatch.setattr(comic, "generate_image", generate)
    async with asset_sessions() as session:
        task = await session.get(TaskRun, "t")
        if resume:
            asset = await session.get(ProjectAsset, "a")
            asset.status = "generating"
            task.result = {"project_asset_id": "a"}
            await session.commit()
        result = await comic.ComicExtractAssets().run(
            TaskContext(session, task, SimpleNamespace(id="u")),
        )
        assert result.status == "requeued", result.error
        await session.commit()
    async with asset_sessions() as session:
        assert (await session.get(ProjectAsset, "a")).status == "ready"
        assert (await session.get(TaskRun, "other")).stage == "video poll completed"
    assert calls == 1


@pytest.mark.asyncio
async def test_asset_flush_error_is_not_hidden_by_failed_session(asset_sessions, monkeypatch):
    async with asset_sessions() as session:
        task = await session.get(TaskRun, "t")
        flush = session.flush

        async def broken_flush(*args, **kwargs):
            session.add(TaskRun(id="other", user_id="u", domain="comic", task_type="extract_assets"))
            await flush(*args, **kwargs)

        monkeypatch.setattr(session, "flush", broken_flush)
        with pytest.raises(IntegrityError):
            await comic.ComicExtractAssets().run(
                TaskContext(session, task, SimpleNamespace(id="u")),
            )
        await session.rollback()


@pytest.mark.asyncio
async def test_upstream_failure_releases_asset_for_retry(asset_sessions, monkeypatch):
    async def generate(*_args, **_kwargs):
        raise HandlerError("upstream unavailable")

    monkeypatch.setattr(comic, "generate_image", generate)
    async with asset_sessions() as session:
        task = await session.get(TaskRun, "t")
        result = await comic.ComicExtractAssets().run(
            TaskContext(session, task, SimpleNamespace(id="u")),
        )
        assert result.status == "failed" and result.error == "upstream unavailable"
        await session.commit()
    async with asset_sessions() as session:
        assert (await session.get(ProjectAsset, "a")).status == "failed"


@pytest.mark.asyncio
async def test_cancel_clears_committed_asset_claim(asset_sessions):
    async with asset_sessions() as session:
        task = await session.get(TaskRun, "t")
        task.result = {"project_asset_id": "a"}
        (await session.get(ProjectAsset, "a")).status = "generating"
        await session.commit()
        await cancel_task(session, SimpleNamespace(id="u"), "t")
        await session.commit()
    async with asset_sessions() as session:
        assert (await session.get(ProjectAsset, "a")).status == "pending"
        assert (await session.get(TaskRun, "t")).status == "canceled"


@pytest.mark.asyncio
async def test_crash_clears_committed_asset_claim(asset_sessions, monkeypatch):
    runtime = importlib.import_module("app.services.tasks.runtime")

    @asynccontextmanager
    async def scope():
        async with asset_sessions() as session:
            yield session
            await session.commit()

    monkeypatch.setattr(runtime, "session_scope", scope)
    async with asset_sessions() as session:
        task = await session.get(TaskRun, "t")
        task.result = {"project_asset_id": "a"}
        (await session.get(ProjectAsset, "a")).status = "generating"
        await session.commit()
    await runtime.TaskRuntime()._mark_crashed("t", RuntimeError("write failed"))
    async with asset_sessions() as session:
        assert (await session.get(ProjectAsset, "a")).status == "failed"
        assert (await session.get(TaskRun, "t")).status == "failed"
