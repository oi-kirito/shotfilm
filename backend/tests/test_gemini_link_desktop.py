"""桌面和网站配对，小型独立 SQLite、模拟 Gemini 和远端请求。"""

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest
import pytest_asyncio
from fastapi import FastAPI
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app import db
from app.api import gemini_link_desktop as api
from app.config import get_settings
from app.deps import get_current_user
from app.models import AppSetting, Base
from app.services import desktop_gemini as gem, gemini_link_desktop as link, providers

pytestmark = pytest.mark.asyncio
CODE = "A8B7C6D5E4F3G2H1"
ACCOUNT = "pair@example.invalid"
TOKEN = "t" * 43
CODE2 = "Z" * 16
ACCOUNT2 = "second@example.invalid"
TOKEN2 = "s" * 43
GEMINI = {"gemini_enabled": True, "codex_enabled": False}
CODEX = {"gemini_enabled": False, "codex_enabled": True}


@pytest_asyncio.fixture
async def scene(monkeypatch):
    engine = create_async_engine("sqlite+aiosqlite://")
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    sessions = async_sessionmaker(engine, expire_on_commit=False)
    monkeypatch.setattr(db, "AsyncSessionLocal", sessions)
    settings = get_settings()
    for k, v in dict(desktop_mode=True, gemini_desktop_port=4401, gemini_desktop_token="local-secret",
                     secret_key="test-device").items():
        monkeypatch.setattr(settings, k, v)
    monkeypatch.setattr(providers, "usable_channel_keys", lambda: {gem.KEY})
    monkeypatch.setattr(gem, "call", AsyncMock(return_value={"state": "connected"}))
    monkeypatch.setattr(gem, "slots", gem.GeminiSlots())
    monkeypatch.setattr(gem, "generate", AsyncMock())
    monkeypatch.setattr(link.linked_codex, "connected", lambda: True)
    monkeypatch.setattr(link.linked_codex, "generate", AsyncMock())
    app = FastAPI()
    app.include_router(api.router)
    user = SimpleNamespace(id="local-admin", is_admin=True)
    app.dependency_overrides[get_current_user] = lambda: user
    remote = SimpleNamespace(calls=[], jobs=asyncio.Queue(), jobs2=asyncio.Queue(),
                             results=asyncio.Queue(), results2=asyncio.Queue(), offline=False)

    async def post(client, url, *, json, headers=None, **kw):
        if str(url).startswith("/models/"):
            return await original(client, url, json=json, headers=headers, **kw)
        assert str(url).startswith("https://mj.kiritoai.cn/api/v1/models/gemini-link/")
        assert not client.follow_redirects and "local-secret" not in str((headers, json))
        action = str(url).split("/")[-1]
        remote.calls.append((action, json))
        if remote.offline:
            raise httpx.ConnectError("unreachable")
        if action in ("inspect", "pair"):
            assert json in ({"code": CODE}, {"code": CODE2})
            account, token = (ACCOUNT, TOKEN) if json["code"] == CODE else (ACCOUNT2, TOKEN2)
            return httpx.Response(200, json={"account": account, **({"token": token} if action == "pair" else {})})
        assert headers["Authorization"] in (f"Bearer {TOKEN}", f"Bearer {TOKEN2}")
        first = headers["Authorization"] == f"Bearer {TOKEN}"
        if action == "poll":
            job = await (remote.jobs if first else remote.jobs2).get()
            if job == 401:
                return httpx.Response(401)
            return httpx.Response(200, json=job)
        if action == "result":
            (remote.results if first else remote.results2).put_nowait(json)
        return httpx.Response(200, json={"ok": True})

    original = httpx.AsyncClient.post
    monkeypatch.setattr(httpx.AsyncClient, "post", post)
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://local") as client:
        try:
            await link.start()
            yield client, remote, sessions, user
        finally:
            await link.stop()
            await engine.dispose()


URL = "/models/gemini-link/"


async def pair(client, permissions=GEMINI, code=CODE):
    account = ACCOUNT if code == CODE else ACCOUNT2
    preview = await client.post(URL + "inspect", json={"code": code})
    assert preview.json() == {"account": account}
    reply = await client.post(URL + "pair", json={"code": code, **permissions})
    assert reply.json()["paired"] and reply.json()["account"] == account
    assert TOKEN not in reply.text and TOKEN2 not in reply.text


async def test_only_local_admin_with_confirmed_account_may_pair(scene, monkeypatch):
    client, remote, _, user = scene
    assert not (await client.get(URL + "status")).json()["paired"]
    assert (await client.get(URL + "status", headers={"X-API-Key": "open-api"})).status_code == 403
    user.is_admin = False
    assert (await client.post(URL + "inspect", json={"code": CODE})).status_code == 403
    user.is_admin = True
    monkeypatch.setattr(get_settings(), "desktop_mode", False)
    assert (await client.get(URL + "status")).status_code == 404
    monkeypatch.setattr(get_settings(), "desktop_mode", True)
    assert (await client.post(URL + "pair", json={"code": CODE, **GEMINI})).status_code == 409
    assert (await client.post(URL + "inspect", json={"code": "bad"})).status_code == 422
    assert not remote.calls
    await client.post(URL + "inspect", json={"code": CODE})
    assert (await client.post(URL + "pair", json={"code": "Z" * 16, **GEMINI})).status_code == 409
    gem.call.return_value = {"state": "signed_out"}
    assert (await client.post(URL + "pair", json={"code": CODE, **GEMINI})).status_code == 409
    assert not any(action == "pair" for action, _ in remote.calls)


async def test_restart_restores_only_encrypted_binding_and_offline_unlink_stops_it(scene):
    client, remote, sessions, _ = scene
    await pair(client)
    async with sessions() as session:
        value = (await session.get(AppSetting, link.SETTING)).value
        assert TOKEN not in str(value) and ACCOUNT not in str(value)
    await link.stop()
    await link.start()
    assert (await client.get(URL + "status")).json()["account"] == ACCOUNT
    remote.offline = True
    assert not (await client.post(URL + "disconnect", json={"account": ACCOUNT})).json()["paired"]
    await link.start()
    assert not (await client.get(URL + "status")).json()["paired"]


async def test_remote_jobs_use_only_local_generation_and_revocation_stops_poll(scene):
    client, remote, sessions, _ = scene
    await pair(client)
    text = {"choices": [{"message": {"content": "测试"}}]}
    image = {"data": [{"b64_json": "YQ=="}]}
    opened = asyncio.Event()

    async def generate(path, body, *, on_preview=None):
        if path == "/chat/completions":
            on_preview("测")
            await opened.wait()
            return text
        opened.set()
        return image

    gem.generate.side_effect = generate
    for i, (path, model) in enumerate([("/login", "gemini-web"), ("/images/generations", "other"),
                                      ("/chat/completions", "gemini-web"), ("/images/generations", "gemini-web-image")]):
        remote.jobs.put_nowait({"id": str(i), "path": path, "preview": i == 2,
                                "body": {"model": model, "messages": [{"role": "user", "content": "测试"}],
                                         "prompt": "山水"}})
    results = {}
    while len(results) < 4:
        item = await asyncio.wait_for(remote.results.get(), 2)
        if "preview" not in item:
            results[item["id"]] = item
    assert results["0"]["error"] and results["1"]["error"]
    assert results["2"]["data"] == text and results["3"]["data"] == image
    assert gem.generate.await_count == 2
    remote.jobs.put_nowait(401)
    for _ in range(100):
        if not (await client.get(URL + "status")).json()["paired"]:
            break
        await asyncio.sleep(0.01)
    async with sessions() as session:
        assert not await session.get(AppSetting, link.SETTING)


async def test_independent_permissions_recheck_device_jobs_even_when_server_sends_wrong_model(scene, monkeypatch):
    client, remote, _, _ = scene
    gem.call.return_value = {"state": "signed_out"}
    monkeypatch.setattr(get_settings(), "gemini_desktop_port", 0)
    await pair(client, CODEX)
    await link.stop()
    await link.start()
    state = (await client.get(URL + "status")).json()
    assert state["codex_enabled"] and not state["gemini_enabled"]
    assert state["codex_connected"] and not state["connected"]
    text = {"choices": [{"message": {"content": "已返回"}}]}
    link.linked_codex.generate.return_value = text
    for model in ("gemini-web", "codex-text"):
        remote.jobs.put_nowait({"id": model, "path": "/chat/completions", "body": {
            "model": model, "messages": [{"role": "user", "content": "测试"}]}})
    outputs = {entry["id"]: entry for entry in [await asyncio.wait_for(remote.results.get(), 1) for _ in range(2)]}
    assert outputs["gemini-web"]["error"] and outputs["codex-text"]["data"] == text
    gem.generate.assert_not_awaited()
    first_poll = next(payload for action, payload in remote.calls if action == "poll")
    assert not first_poll["connected"] and first_poll["codex_connected"]
    assert (await client.post(URL + "permissions", json={**CODEX, "account": ACCOUNT, "codex_enabled": False})).status_code == 422
    monkeypatch.setattr(get_settings(), "gemini_desktop_port", 1234)
    gem.call.return_value = {"state": "connected"}
    changed = (await client.post(URL + "permissions", json={"account": ACCOUNT, **GEMINI})).json()
    assert changed["gemini_enabled"] and not changed["codex_enabled"]
    remote.jobs.put_nowait({"id": "late", "path": "/images/generations", "body": {"model": "codex-image"}})
    assert (await asyncio.wait_for(remote.results.get(), 1))["error"]
    assert link.linked_codex.generate.await_count == 1


async def test_two_accounts_restart_dispatch_and_revoke_independently(scene):
    client, remote, sessions, _ = scene
    await pair(client)
    await pair(client, CODEX, CODE2)
    assert (await client.post(URL + "inspect", json={"code": CODE})).status_code == 409
    await link.stop()
    await link.start()
    state = (await client.get(URL + "status")).json()
    assert [item["account"] for item in state["accounts"]] == [ACCOUNT, ACCOUNT2]
    async with sessions() as session:
        encrypted = str((await session.get(AppSetting, link.SETTING)).value)
        assert all(secret not in encrypted for secret in (ACCOUNT, ACCOUNT2, TOKEN, TOKEN2))
    assert (await client.post(URL + "disconnect", json={})).status_code == 422
    body = {"model": "codex-text", "messages": [{"role": "user", "content": "测试"}],
            "response_format": {"type": "json_object"}}
    text = {"choices": [{"message": {"content": "{}"}}]}
    link.linked_codex.generate.return_value = {**text, "sensitive": "local-secret"}
    for queue in (remote.jobs, remote.jobs2):
        queue.put_nowait({"id": "same", "path": "/chat/completions", "body": body})
    assert (await asyncio.wait_for(remote.results.get(), 2))["error"]
    assert (await asyncio.wait_for(remote.results2.get(), 2))["data"] == text
    link.linked_codex.generate.assert_awaited_once_with("/chat/completions", body, on_preview=None)
    remote.jobs.put_nowait(401)
    for _ in range(100):
        if len((await client.get(URL + "status")).json()["accounts"]) == 1:
            break
        await asyncio.sleep(0.01)
    await link.stop()
    await link.start()
    assert (await client.get(URL + "status")).json()["account"] == ACCOUNT2
    await pair(client)
    state = (await client.post(URL + "disconnect", json={"account": ACCOUNT2})).json()
    assert state["paired"] and state["account"] == ACCOUNT and len(state["accounts"]) == 1


async def test_permission_change_cancels_pending_local_submission(scene):
    client, remote, _, _ = scene
    await pair(client)
    started, cancelled = asyncio.Event(), asyncio.Event()

    async def waiting_for_slot(*args, **kwargs):
        started.set()
        try:
            await asyncio.Future()
        finally:
            cancelled.set()

    gem.generate.side_effect = waiting_for_slot
    job = {"id": "old", "path": "/images/generations", "body": {"model": "gemini-web-image", "prompt": "测试"}}
    remote.jobs.put_nowait(job)
    await asyncio.wait_for(started.wait(), 2)
    await client.post(URL + "permissions", json={"account": ACCOUNT, **CODEX})
    await asyncio.wait_for(cancelled.wait(), 1)
    remote.jobs.put_nowait({**job, "id": "late"})
    for _ in range(2):
        assert (await asyncio.wait_for(remote.results.get(), 1))["error"]
    assert gem.generate.await_count == 1
