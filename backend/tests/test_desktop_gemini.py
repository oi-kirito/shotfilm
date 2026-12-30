import asyncio

import httpx
import pytest
import pytest_asyncio
from pydantic import ValidationError
from sqlalchemy import select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.api.catalog import GeminiDesktopAction, desktop_gemini_settings
from app.api.projects import _asset_parallelism
from app.config import get_settings
from app.models import ModelEntry, ModelProvider, TaskRun
from app.models.base import Base
from app.schemas import ImageGenIn
from app.services import desktop_gemini as gem, model_catalog, providers
from app.services.ark.client import ArkClient, ArkError
from app.services.ark.image import generate_image
from app.services.ark.text import chat
from app.services.tasks import runtime
from app.services.tasks.handlers._shared import upstream_retryable


@pytest_asyncio.fixture
async def database(monkeypatch):
    engine = create_async_engine("sqlite+aiosqlite://")
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    monkeypatch.setattr(providers, "_ACTIVE", None)
    monkeypatch.setattr(providers, "_CHANNELS", {})
    monkeypatch.setattr(gem, "slots", gem.GeminiSlots())
    settings = get_settings()
    monkeypatch.setattr(settings, "desktop_mode", True)
    monkeypatch.setattr(settings, "gemini_desktop_port", 1234)
    monkeypatch.setattr(settings, "gemini_desktop_token", "test-only")
    try:
        yield async_sessionmaker(engine, expire_on_commit=False)
    finally:
        await engine.dispose()


@pytest.mark.asyncio
async def test_login_persists_limit_and_routes_text_and_image_only_to_the_desktop(database, monkeypatch):
    state = "connected"
    calls = []

    async def request(path, body=None):
        calls.append(path)
        if path == "/chat/completions":
            assert body["model"] == "gemini-web" and body["messages"][-1]["content"].startswith("输出必须")
            return {"choices": [{"message": {"content": '{"result":1}'}}]}
        if path == "/images/generations":
            assert body["model"] == "gemini-web-image" and body["ratio"] == "16:9"
            return {"data": [{"b64_json": "cGl4ZWw="}]}
        assert path == "/status"
        return {"state": state, "detail": "", "browser": "Chrome"}

    monkeypatch.setattr(gem, "call", request)
    async with database() as session:
        await gem.ensure_provider(session, get_settings())
        await gem.ensure_provider(session, get_settings())
        rows = (await session.scalars(select(ModelEntry))).all()
        assert {row.model_str for row in rows} == {gem.TEXT, gem.IMAGE} and len(rows) == 2
        assert not any(row.is_default for row in rows)
        assert await model_catalog.resolve(session, gem.TEXT, scene="text_generation") is None
        assert _asset_parallelism(gem.IMAGE) == 5
        status = await desktop_gemini_settings(GeminiDesktopAction(limit=10), None, session)
        assert status["connected"] and status["limit"] == 10
        assert "test-only" not in str(status)
        client = ArkClient(provider_key=gem.KEY)
        assert client.enabled and not client.mock
        answer = await chat(client, model="gemini-web", messages=[{"role": "user", "content": "剧本"}],
                            stream=True, json_mode=True)
        assert answer.text == '{"result":1}'
        picture = await generate_image(client, model="gemini-web-image", prompt="山水", ratio="16:9")
        assert picture.data == b"pixel"
        assert calls == ["/status", "/chat/completions", "/images/generations"]
        assert await model_catalog.resolve(session, gem.IMAGE, scene="text_generation") is None
        assert _asset_parallelism("codex-local:img") == 1
        assert _asset_parallelism("other:gemini-web-image") == 4

    async with database() as session:
        monkeypatch.setattr(gem, "slots", gem.GeminiSlots())
        await gem.ensure_provider(session, get_settings())
        assert _asset_parallelism(gem.IMAGE) == 10
        state = "signed_out"
        assert not (await desktop_gemini_settings(GeminiDesktopAction(), None, session))["connected"]
        assert not (await providers.get_provider(session, gem.KEY)).api_key_enc
        monkeypatch.setattr(providers, "_ACTIVE", {"key": "another-service"})
        with pytest.raises(ArkError, match="登录"):
            ArkClient(provider_key=gem.KEY)
        with pytest.raises(ArkError, match="登录"):
            await client.request("POST", "/chat/completions", json_body={})


@pytest.mark.asyncio
async def test_setup_restores_managed_models_without_changing_limits_or_defaults(database, monkeypatch):
    calls = []
    async def request(path):
        calls.append(path)
        return {"state": "connected", "browser": "Edge", "detail": ""}

    monkeypatch.setattr(gem, "call", request)
    async with database() as session:
        info = await desktop_gemini_settings(GeminiDesktopAction(action="setup"), None, session)
        assert info["connected"] and info["limit"] == 5
        await gem.control(session, await providers.get_provider(session, gem.KEY), "status", 8)
        rows = (await session.scalars(select(ModelEntry))).all()
        rows[0].is_default = True
        await session.delete(rows[1])
        await session.commit()
        again = await desktop_gemini_settings(GeminiDesktopAction(action="setup"), None, session)
        assert calls == ["/setup", "/status", "/setup"]
        assert again["limit"] == 8
        assert rows[0].is_default
        restored = (await session.scalars(select(ModelEntry))).all()
        assert len(restored) == 2 and {m.model_str for m in restored} == {gem.TEXT, gem.IMAGE}


@pytest.mark.asyncio
async def test_saved_login_does_not_claim_idle_or_error_is_connected(database, monkeypatch):
    async with database() as session:
        await gem.ensure_provider(session, get_settings())
        row = await providers.get_provider(session, gem.KEY)
        row.api_key_enc = "desktop-managed"
        for state in ("idle", "checking", "error", "login"):
            async def request(path):
                return {"state": state, "browser": "Edge", "detail": ""}
            monkeypatch.setattr(gem, "call", request)
            info = await gem.control(session, row, "status", None)
            assert not info["connected"]
            assert row.api_key_enc == "desktop-managed"


@pytest.mark.asyncio
async def test_website_does_not_register_or_expose_desktop_bridge(database, monkeypatch):
    from fastapi import HTTPException

    monkeypatch.setattr(get_settings(), "desktop_mode", False)
    async with database() as session:
        await gem.ensure_provider(session, get_settings())
        assert not (await session.scalars(select(ModelProvider))).all()
        with pytest.raises(HTTPException) as exc:
            await desktop_gemini_settings(GeminiDesktopAction(), None, session)
        assert exc.value.status_code == 404


@pytest.mark.asyncio
async def test_uncertain_submission_is_not_retried_by_the_task_runner(database, monkeypatch):
    async def disconnected(self, url, **kwargs):
        assert url == "http://127.0.0.1:1234/chat/completions"
        assert kwargs["headers"]["Authorization"] == "Bearer test-only"
        raise httpx.ReadTimeout("disconnected")

    monkeypatch.setattr(httpx.AsyncClient, "post", disconnected)
    with pytest.raises(ArkError, match="未自动重发") as exc:
        await gem.call("/chat/completions", {})
    assert upstream_retryable(exc.value) is False


@pytest.mark.asyncio
async def test_text_and_images_share_limit_and_release_slots_on_cancellation(monkeypatch):
    slots = gem.GeminiSlots()
    monkeypatch.setattr(gem, "slots", slots)
    monkeypatch.setattr(providers, "usable_channel_keys", lambda: {gem.KEY})
    gate = asyncio.Event()
    started = asyncio.Queue()

    async def request(path, body):
        started.put_nowait(path)
        await gate.wait()
        return body

    monkeypatch.setattr(gem, "call", request)
    jobs = [asyncio.create_task(gem.generate("/chat/completions" if i % 2 else "/images/generations", {"i": i}))
            for i in range(12)]
    for _ in range(5):
        await asyncio.wait_for(started.get(), 2)
    assert (slots.running, slots.queued) == (5, 7)
    await slots.resize(10)
    for _ in range(5):
        await asyncio.wait_for(started.get(), 2)
    assert (slots.running, slots.queued) == (10, 2)
    await slots.resize(2)
    jobs[0].cancel()
    jobs[-1].cancel()
    await asyncio.gather(jobs[0], jobs[-1], return_exceptions=True)
    assert (slots.running, slots.queued) == (9, 1)
    gate.set()
    assert await asyncio.gather(*jobs[1:-1]) == [{"i": i} for i in range(1, 11)]
    assert slots.running == slots.queued == 0


@pytest.mark.asyncio
async def test_extra_desktop_capacity_cannot_pick_up_video_or_external_tasks(database, monkeypatch):
    monkeypatch.setattr(runtime, "session_scope", database.begin)
    async with database.begin() as session:
        for task_id, domain, task_type, model in (
            ("text", "text", "generate", gem.TEXT),
            ("assets", "comic", "extract_assets", gem.IMAGE),
            ("picture", "image", "generate", gem.IMAGE),
            ("external", "image", "generate", "other:gemini-web-image"),
            ("movie", "comic", "render_episode", gem.TEXT),
            ("video", "video", "generate", gem.IMAGE),
        ):
            session.add(TaskRun(id=task_id, user_id="local", domain=domain, task_type=task_type,
                                payload={"model_str": model}))
    scheduler = runtime.TaskRuntime()
    assert set(await scheduler._claim_pending(10, gemini_only=True)) == {"text", "assets", "picture"}
    assert set(await scheduler._claim_pending(10)) == {"external", "movie", "video"}


def test_only_builtin_gemini_accepts_ten_images_and_limit_is_an_integer_in_range():
    assert ImageGenIn(model_str=gem.IMAGE, prompt="山水", count=10).count == 10
    with pytest.raises(ValidationError):
        ImageGenIn(model_str="other:gemini-web-image", prompt="山水", count=9)
    for value in (True, 0, -1, 11, 5.5, "9"):
        with pytest.raises(ValidationError):
            GeminiDesktopAction(limit=value)
