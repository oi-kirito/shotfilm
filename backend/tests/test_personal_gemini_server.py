"""个人 Gemini 配对，真实鉴权、内存数据库和模拟设备。"""

import asyncio
import base64
from io import BytesIO

import httpx
import pytest
import pytest_asyncio
from fastapi import FastAPI
from PIL import Image
from sqlalchemy import select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.api import generations
from app.api.personal_gemini import router
from app.config import get_settings
from app.db import get_session
from app.models import AppSetting, Base, User, UserApiKey
from app.security import create_access_token, hash_api_key
from app.services import personal_gemini as link
from app.services.ark import ArkError

pytestmark = pytest.mark.asyncio
TEXT = "/chat/completions"
IMAGE = "/images/generations"
BODY = {"model": "gemini-web", "messages": [{"role": "user", "content": "test"}]}
POLL = {"connected": True, "capacity": 1}


def bearer(token):
    return {"Authorization": "Bearer " + token}


def web(user):
    return bearer(create_access_token(user))


@pytest_asyncio.fixture
async def site(monkeypatch):
    monkeypatch.setattr(get_settings(), "desktop_mode", False)
    monkeypatch.setattr(get_settings(), "secret_key", "test-secret-for-personal-link-only")
    engine = create_async_engine("sqlite+aiosqlite://")
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    sessions = async_sessionmaker(engine, expire_on_commit=False)
    async with sessions() as db:
        db.add_all(User(id=name, email=f"{name}@example.org") for name in ("a", "b"))
        await db.commit()
        await link.restore(db)

    async def get_db():
        async with sessions() as db:
            yield db

    app = FastAPI()
    app.dependency_overrides[get_session] = get_db
    app.include_router(router)
    app.include_router(generations.router)
    try:
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app),
                                     base_url="http://test/models/gemini-link/") as client:
            yield client, sessions
    finally:
        async with sessions() as db:
            await db.execute(AppSetting.__table__.delete())
            await link.restore(db)
        await engine.dispose()


async def pair(client, name="a"):
    request = await client.post("code", headers=web(name))
    code = request.json()["code"]
    assert len(code) == 16 and request.json()["expires_in"] == 180
    account = f"{name}@example.org"
    assert (await client.post("inspect", json={"code": code})).json() == {"account": account}
    result = (await client.post("pair", json={"code": code})).json()
    assert result["account"] == account
    assert (await client.post("pair", json={"code": code})).is_error
    return result["token"]


async def claim(client, token, path=TEXT, body=BODY, **kwargs):
    poll = asyncio.create_task(client.post("poll", headers=bearer(token), json=POLL))
    await asyncio.sleep(0)
    task = asyncio.create_task(link.generate("a", path, body, **kwargs))
    job = (await asyncio.wait_for(poll, 2)).json()
    assert job["path"] == path and job["body"] == body
    return task, job["id"]


async def test_pairing_auth_expiry_and_restart(site, monkeypatch):
    client, sessions = site
    assert (await client.post("code")).status_code == 401
    old = (await client.post("code", headers=web("a"))).json()
    newer = (await client.post("code", headers=web("a"))).json()
    assert (await client.post("inspect", json={"code": old["code"]})).is_error
    now = link.monotonic()
    monkeypatch.setattr(link, "monotonic", lambda: now + 181)
    assert (await client.post("pair", json={"code": newer["code"]})).is_error
    token = await pair(client)
    assert (await client.get("status", headers=bearer(token))).status_code == 401
    assert (await client.post("poll", headers=web("a"), json=POLL)).status_code == 401
    async with sessions() as db:
        settings = list(await db.scalars(select(AppSetting)))
        assert len(settings) == 1 and token not in str(settings[0].value)
        await link.restore(db)
    assert (await client.get("status", headers=web("a"))).json() == {
        "paired": True, "online": False, "connected": False, "codex_connected": False,
    }
    assert not link.paired("b")
    with pytest.raises(ArkError):
        await link.generate("a", TEXT, BODY)
    assert (await client.post("unlink", headers=bearer(token))).is_success
    assert not link.paired("a")
    monkeypatch.setattr(get_settings(), "desktop_mode", True)
    assert (await client.post("inspect", json={"code": old["code"]})).status_code == 404


async def test_results_are_owner_scoped_and_single_use(site):
    client, _ = site
    first, second = await pair(client), await pair(client, "b")
    previews = []
    task, job = await claim(client, first, on_preview=previews.append)
    assert link.connected("a") and not link.connected("b")
    result = {"id": job, "data": {"choices": [{"message": {"role": "assistant", "content": "done"}}]}}
    assert (await client.post("result", headers=bearer(second), json=result)).is_error
    assert not task.done()
    assert (await client.post("result", headers=bearer(first), json={"id": job, "preview": "do"})).is_success
    assert previews == ["do"]
    assert (await client.post("result", headers=bearer(first), json=result)).is_success
    assert await task == result["data"]
    assert (await client.post("result", headers=bearer(first), json=result)).is_error
    assert (await client.post("disconnect", headers=web("a"))).is_success
    assert not link.paired("a") and link.paired("b")


async def test_canvas_text_draft_uses_only_logged_in_users_codex(site, monkeypatch):
    async def no_network(*args, **kwargs):
        pytest.fail("个人画布请求不能访问外部服务")

    monkeypatch.setattr(httpx.AsyncHTTPTransport, "handle_async_request", no_network)
    client, _ = site
    token = await pair(client)
    codex = {"connected": False, "codex_connected": True, "capacity": 1}
    poll = asyncio.create_task(client.post("poll", headers=bearer(token), json=codex))
    await asyncio.sleep(0)
    url = "http://test/generations/text-draft"
    body = {"instruction": "窗台落下一束阳光", "model_str": "codex-personal:codex-text"}
    writing = asyncio.create_task(client.post(url, headers=web("a"), json=body))
    job = (await asyncio.wait_for(poll, 2)).json()
    assert job["path"] == TEXT and job["body"]["model"] == "codex-text"
    assert job["body"]["messages"][-1] == {"role": "user", "content": body["instruction"]}
    blocked = await asyncio.wait_for(client.post(url, headers=web("b"), json=body), 2)
    assert blocked.status_code == 502 and "未连接" in blocked.json()["detail"]
    assert not writing.done()
    data = {"choices": [{"message": {"content": "清晨，阳光照亮窗台。"}}]}
    assert (await client.post("result", headers=bearer(token), json={"id": job["id"], "data": data})).is_success
    response = await asyncio.wait_for(writing, 2)
    assert response.json() == {"text": "清晨，阳光照亮窗台。", "model_str": body["model_str"]}


async def test_api_keys_cannot_bind_and_inactive_accounts_cannot_pair(site):
    client, sessions = site
    async with sessions() as db:
        db.add(UserApiKey(user_id="a", key_hash=hash_api_key("existing-key"), key_prefix="ex"))
        await db.commit()
    header = {"X-Api-Key": "existing-key"}
    for endpoint in ("code", "disconnect"):
        assert (await client.post(endpoint, headers=header)).status_code == 403
    assert (await client.get("status", headers=header)).status_code == 403
    assert (await client.post("poll", headers=bearer("existing-key"), json=POLL)).status_code == 401
    code = (await client.post("code", headers=web("a"))).json()["code"]
    async with sessions() as db:
        (await db.get(User, "a")).is_active = False
        await db.commit()
    assert (await client.post("pair", json={"code": code})).is_error
    assert (await client.get("status", headers=web("a"))).status_code == 401
    assert not link.paired("a")


async def test_device_unlink_does_not_revoke_new_web_code(site):
    client, _ = site
    old = await pair(client)
    code = (await client.post("code", headers=web("a"))).json()["code"]
    assert (await client.post("unlink", headers=bearer(old))).is_success
    assert (await client.post("pair", json={"code": code})).is_success
    code = (await client.post("code", headers=web("a"))).json()["code"]
    assert (await client.post("disconnect", headers=web("a"))).is_success
    assert (await client.post("pair", json={"code": code})).is_error


async def test_revocation_fails_pending_and_rejects_stale_device(site):
    client, _ = site
    old = await pair(client)
    task, job = await claim(client, old)
    updated = await pair(client)
    with pytest.raises(ArkError) as err:
        await task
    assert err.value.status_code == 409
    assert (await client.post("result", headers=bearer(old), json={"id": job, "error": "x"})).status_code == 401
    assert (await client.post("unlink", headers=bearer(old))).status_code == 401
    assert (await client.post("unlink", headers=bearer(updated))).is_success


async def test_image_and_payload_restrictions(site):
    client, _ = site
    token = await pair(client)
    image_body = {"model": "gemini-web-image", "prompt": "test"}
    for bad in [{"url": "https://example.invalid/unsafe"}, {"b64_json": "not base64"}, {"b64_json": "AAAA"}]:
        task, job = await claim(client, token, IMAGE, image_body)
        reply = await client.post("result", headers=bearer(token), json={"id": job, "data": {"data": [bad]}})
        assert reply.status_code == 400
        with pytest.raises(ArkError) as err:
            await asyncio.wait_for(task, 1)
        assert err.value.status_code == 409
    task, job = await claim(client, token, IMAGE, image_body)
    for path, body in [("/login", BODY), (IMAGE, BODY), (TEXT, {"model": "other"}),
                       (TEXT, {**BODY, "tools": [{"name": "x"}]})]:
        with pytest.raises(ArkError):
            await asyncio.wait_for(link.generate("a", path, body), 1)
    assert (await client.post("poll", headers=bearer(token), json={"capacity": 11, "connected": True})).is_error
    raw = BytesIO()
    Image.new("RGB", (8, 8)).save(raw, format="PNG")
    data = {"data": [{"b64_json": base64.b64encode(raw.getvalue()).decode()}]}
    assert (await client.post("result", headers=bearer(token), json={"id": job, "data": data})).is_success
    assert await task == data


async def test_no_reassignment_after_loss_or_timeout(site, monkeypatch):
    client, _ = site
    token = await pair(client)
    monkeypatch.setattr(link, "ONLINE_FOR", 0.1)
    monkeypatch.setattr(link, "POLL_SECONDS", 0.02)
    task, job = await claim(client, token)
    assert (await client.post("poll", headers=bearer(token), json=POLL)).json() == {}
    with pytest.raises(ArkError) as err:
        await asyncio.wait_for(task, 1)
    assert err.value.status_code == 409 and not link.connected("a")
    assert (await client.post("result", headers=bearer(token), json={"id": job, "error": "late"})).is_error
    assert (await client.post("poll", headers=bearer(token), json={**POLL, "connected": False})).json() == {}
    assert (await client.get("status", headers=web("a"))).json() == {
        "paired": True, "online": True, "connected": False, "codex_connected": False,
    }


async def test_independent_tool_permissions_and_revoked_queue(site, monkeypatch):
    client, _ = site
    token = await pair(client)
    codex = {"connected": False, "codex_connected": True, "capacity": 1}
    monkeypatch.setattr(link, "POLL_SECONDS", 0.03)
    await client.post("poll", headers=bearer(token), json={**POLL, "capacity": 0})
    pending = asyncio.create_task(link.generate("a", TEXT, BODY))
    await asyncio.sleep(0)
    assert (await client.post("poll", headers=bearer(token), json=codex)).json() == {}
    with pytest.raises(ArkError):
        await asyncio.wait_for(pending, 1)
    assert not link.connected("a") and link.connected("a", "codex")
    with pytest.raises(ArkError):
        await link.generate("a", TEXT, BODY)
    for path, body in [(TEXT, {**BODY, "model": "codex-text", "max_tokens": 128, "response_format": {"type": "json_object"}}),
                       (IMAGE, {"model": "codex-image", "prompt": "bird"})]:
        work = asyncio.create_task(link.generate("a", path, {**body, "url": "https://example.invalid", "token": "secret"}))
        job = (await client.post("poll", headers=bearer(token), json=codex)).json()
        assert job["body"] == body and job["path"] == path
        assert (await client.post("result", headers=bearer(token), json={"id": job["id"], "error": "busy"})).is_success
        with pytest.raises(ArkError, match="busy"):
            await work
    with pytest.raises(ArkError):
        await link.generate("a", TEXT, {"model": "codex-text", "messages": [
            {"role": "user", "content": [{"type": "image_url", "image_url": {"url": "file:///private"}}]},
        ]})
