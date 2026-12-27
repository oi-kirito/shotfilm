import asyncio
from contextlib import AsyncExitStack
from datetime import datetime, timezone

import pytest
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.models import ComfyInstance
from app.models.base import Base
from app.services import comfyui
from app.services.comfyui import choose_instance


@pytest.mark.asyncio
async def test_probe_retries_read_only_connection_failure(monkeypatch):
    import httpx

    attempts = 0
    def respond(request):
        nonlocal attempts
        if request.url.path == '/system_stats':
            attempts += 1
            if attempts == 1:
                raise httpx.ConnectError('temporary connection failure', request=request)
            return httpx.Response(200, json={'system': {'comfyui_version': 'test'}})
        return httpx.Response(200, json={'queue_running': [], 'queue_pending': []})
    client = httpx.AsyncClient(transport=httpx.MockTransport(respond))
    monkeypatch.setattr(comfyui.httpx, 'AsyncClient', lambda **kwargs: client)
    assert await comfyui.probe_instance('https://comfy.example') == (True, 0, {'version': 'test'})
    assert attempts == 2


async def _session_factory():
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    async with engine.begin() as connection:
        await connection.run_sync(Base.metadata.create_all)
    return engine, async_sessionmaker(engine, expire_on_commit=False)


@pytest.mark.asyncio
async def test_overlapping_submissions_pick_different_idle_cloud_machines(monkeypatch):
    engine, sessions = await _session_factory()

    async def online(_base_url):
        return True, 0, {}

    monkeypatch.setattr(comfyui, "probe_instance", online)
    try:
        async with sessions.begin() as session:
            session.add_all([
                ComfyInstance(id=name, user_id="u", name=name, scope="remote", base_url=f"https://{name}.test")
                for name in ("cloud-a", "cloud-b")
            ])
        async with AsyncExitStack() as first, AsyncExitStack() as second:
            async def select_cloud(submission):
                async with sessions() as session:
                    return await choose_instance(session, user_id="u", pool="remote", submission=submission)

            chosen = await asyncio.gather(select_cloud(first), select_cloud(second))
            assert {instance.id for instance in chosen} == {"cloud-a", "cloud-b"}
        assert (await select_cloud(None)).id == "cloud-a"
    finally:
        await engine.dispose()


@pytest.mark.asyncio
async def test_local_pool_accepts_loopback_server_direct_instance(monkeypatch) -> None:
    engine, session_factory = await _session_factory()

    async def online(_base_url: str):
        return True, 0, {}

    monkeypatch.setattr(comfyui, "probe_instance", online)
    async with session_factory() as session:
        instance = ComfyInstance(
            id="comfy-local-direct",
            user_id="user-1",
            name="本机 ComfyUI（服务端直连）",
            scope="remote",
            base_url="http://127.0.0.1:8188",
        )
        session.add(instance)
        await session.commit()

        chosen = await choose_instance(session, user_id="user-1", pool="local")

        assert chosen.id == instance.id
        assert chosen.scope == "remote"
        assert chosen.status == "online"

    await engine.dispose()


@pytest.mark.asyncio
async def test_local_pool_does_not_use_external_remote_instance(monkeypatch) -> None:
    engine, session_factory = await _session_factory()

    async def online(_base_url: str):
        return True, 0, {}

    monkeypatch.setattr(comfyui, "probe_instance", online)
    async with session_factory() as session:
        session.add(
            ComfyInstance(
                id="comfy-external",
                user_id="user-1",
                name="外部 ComfyUI",
                scope="remote",
                base_url="https://comfy.example.com",
            )
        )
        await session.commit()

        with pytest.raises(ValueError, match="没有在线且兼容的本机"):
            await choose_instance(session, user_id="user-1", pool="local")

    await engine.dispose()


@pytest.mark.asyncio
async def test_cloud_workflow_skips_local_when_models_do_not_match(monkeypatch) -> None:
    engine, session_factory = await _session_factory()

    async def online(_base_url: str):
        return True, 0, {}

    async def supports(instance, _workflow):
        return instance.id == "comfy-cloud"

    monkeypatch.setattr(comfyui, "probe_instance", online)
    monkeypatch.setattr(comfyui, "instance_supports_workflow_models", supports)
    async with session_factory() as session:
        session.add_all(
            [
                ComfyInstance(
                    id="comfy-local",
                    user_id="user-1",
                    name="本机",
                    scope="local",
                    base_url="http://127.0.0.1:8188",
                    status="online",
                    last_seen_at=datetime.now(timezone.utc),
                ),
                ComfyInstance(
                    id="comfy-cloud",
                    user_id="user-1",
                    name="仙宫云",
                    scope="remote",
                    base_url="https://comfy.example.com",
                    status="online",
                ),
            ]
        )
        await session.commit()

        chosen = await choose_instance(
            session,
            user_id="user-1",
            pool="local",
            workflow={"1": {"class_type": "UNETLoader", "inputs": {"unet_name": "cloud.safetensors"}}},
        )

        assert chosen.id == "comfy-cloud"

    await engine.dispose()


@pytest.mark.asyncio
async def test_sheet_is_isolated_from_cloud(monkeypatch):
    from app.services.krea_sheet import INSTANCE_TAG

    engine, sessions = await _session_factory()
    local = "http://127.0.0.1:8188"
    probes = []

    async def online(url):
        probes.append(url)
        return True, 0, {}

    monkeypatch.setattr(comfyui, "probe_instance", online)
    try:
        async with sessions.begin() as session:
            for url, tags in [(local, [INSTANCE_TAG]), ("https://cloud.test", [])]:
                session.add(ComfyInstance(user_id="u", name=url, scope="remote", base_url=url, tags=tags))
            await session.flush()
            chosen = await choose_instance(session, user_id="u", pool="remote", required_tags=[INSTANCE_TAG])
            assert chosen.base_url == local and probes == [local]
            assert (await choose_instance(session, user_id="u")).base_url == "https://cloud.test"
            chosen.base_url = "https://127.example.test"
            with pytest.raises(ValueError):
                await choose_instance(session, user_id="u", pool="remote", required_tags=[INSTANCE_TAG])
    finally:
        await engine.dispose()
