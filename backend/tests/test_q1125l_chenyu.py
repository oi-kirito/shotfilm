"""打磨 7（11-25）：晨羽智云云机真实状态 + 开机 / 关机。

全部离线：HTTP 用 httpx.MockTransport 假装晨羽智云，数据库是临时 SQLite，绝不调真实开机接口（开机会计费）。
"""

from __future__ import annotations

import json
from types import SimpleNamespace

import httpx
import pytest
import pytest_asyncio
from fastapi import HTTPException
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.api import comfyui as api
from app.models import ComfyInstance
from app.models.base import Base
from app.services import chenyu_cloud as cy

UUID = "11aa111111111aa1a111111a11111a1a"
URL = f"https://{UUID}88.gz14.chenyu.cn"
FAKE_KEY = "test-key-not-real-0001"
SECRET_PW = "ssh-pass-SHOULD-NOT-LEAK"
SECRET_TOKEN = "jupyter-token-SHOULD-NOT-LEAK"


def _item(status: int = 22, **kw) -> dict:
    base = {
        "instance_uuid": UUID,
        "status": status,
        "title": "我的云机",
        "gpu_uuid": "gpu-4090",
        "gpu_name": "RTX 4090",
        "gpu_nums": 1,
        "charging_type": 1,
        "start_time": 1764000000,
        "end_time": 0,
        "shutdown_regular": {"enable": False, "shutdown_time": 0, "secret": SECRET_TOKEN},
        "server_map": [
            {"title": "ComfyUI", "url": f"https://{UUID}88.gz14.chenyu.cn"},
            {"title": "SSH", "url": "ssh://x", "password": SECRET_PW},
            {"title": "Jupyter", "url": f"https://j.chenyu.cn/?token={SECRET_TOKEN}", "token": SECRET_TOKEN},
        ],
    }
    base.update(kw)
    return base


class FakeCloud:
    """假晨羽智云：记录收到的请求，按 status 回列表；startup / shutdown 改状态。"""

    def __init__(self, status: int = 22, *, list_payload: dict | None = None, http_status: int = 200):
        self.status = status
        self.list_payload = list_payload
        self.http_status = http_status
        self.calls: list[tuple[str, str, dict | None, str]] = []
        self.raise_exc: Exception | None = None

    def handler(self, request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content) if request.content else None
        self.calls.append((request.method, request.url.path, body, request.headers.get("authorization", "")))
        if self.raise_exc:
            raise self.raise_exc
        if self.http_status != 200:
            return httpx.Response(self.http_status, json={})
        path = request.url.path
        if path.endswith("/instance/list"):
            payload = self.list_payload or {"code": 0, "msg": "", "data": {"instance_list": [_item(self.status)]}}
            return httpx.Response(200, json=payload)
        if path.endswith("/instance/startup"):
            self.status = 2
            return httpx.Response(200, json={"code": 0, "msg": "", "data": None})
        if path.endswith("/instance/shutdown"):
            self.status = 21
            return httpx.Response(200, json={"code": 0, "msg": "", "data": None})
        return httpx.Response(404, json={})


@pytest.fixture
def cloud(monkeypatch):
    fake = FakeCloud()
    real = httpx.AsyncClient

    def factory(*args, **kw):
        kw["transport"] = httpx.MockTransport(fake.handler)
        return real(*args, **kw)

    monkeypatch.setattr(cy.httpx, "AsyncClient", factory)
    return fake


@pytest_asyncio.fixture
async def sessions(tmp_path):
    engine = create_async_engine(f"sqlite+aiosqlite:///{tmp_path / 'cy.db'}")
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    try:
        yield async_sessionmaker(engine, expire_on_commit=False, autoflush=False)
    finally:
        await engine.dispose()


ME = SimpleNamespace(id="user-me")
OTHER = SimpleNamespace(id="user-other")


async def _add(sessions, *, user_id="user-me", base_url=URL, scope="remote", key: str | None = FAKE_KEY) -> str:
    async with sessions.begin() as s:
        row = ComfyInstance(user_id=user_id, name="云机", scope=scope, base_url=base_url, status="online")
        if key:
            row.chenyu_api_key_enc = cy.encrypt_key(key)
        s.add(row)
        await s.flush()
        return row.id


# ------------------------------------------------------------------ 纯函数


def test_derive_uuid_from_address():
    assert cy.derive_uuid(URL) == UUID
    assert cy.derive_uuid(f"https://{UUID}22.gz15.chenyu.cn/") == UUID  # gz15 / 别的端口后缀也行
    assert cy.derive_uuid(f"{UUID}88.gz14.chenyu.cn") == UUID  # 没写 https://
    assert cy.derive_uuid(URL.upper()) == UUID
    assert cy.derive_uuid("https://comfy.example.com") is None
    assert cy.derive_uuid("https://abc.gz14.chenyu.cn") is None
    assert cy.derive_uuid(f"https://{UUID}88.evil.com") is None
    assert cy.is_chenyu_url(URL) and not cy.is_chenyu_url("https://chenyu.cn.evil.com")


def test_match_falls_back_to_server_map_host():
    item = _item(2, instance_uuid="ffffffffffffffffffffffffffffffff",
                 server_map=[{"title": "ComfyUI", "url": "https://my-comfy.gz15.chenyu.cn"}])
    assert cy.match_instance([item], "https://my-comfy.gz15.chenyu.cn") is item
    assert cy.match_instance([item], "https://other.gz15.chenyu.cn") is None


def test_status_mapping():
    assert cy.status_text(2) == "运行中"
    assert cy.status_text(21) == "关机中"
    assert cy.status_text(22) == "已关机"
    assert cy.status_text(7) == "状态码 7"
    assert cy.status_text(None) == "状态未知"


def test_key_encryption_roundtrip_and_not_plain():
    enc = cy.encrypt_key(FAKE_KEY)
    assert FAKE_KEY not in enc and enc.startswith("cy1:")
    assert cy.decrypt_key(enc) == FAKE_KEY
    assert cy.encrypt_key(FAKE_KEY) != enc  # 每次随机 nonce
    tampered = enc[:-2] + ("AA" if enc[-2:] != "AA" else "BB")
    with pytest.raises(cy.ChenyuError):
        cy.decrypt_key(tampered)


def test_safe_view_drops_secrets():
    view = cy.safe_view(_item(2))
    dumped = json.dumps(view, ensure_ascii=False)
    assert SECRET_PW not in dumped and SECRET_TOKEN not in dumped
    assert "server_map" not in view and "password" not in dumped and "token" not in dumped
    assert view["status_text"] == "运行中" and view["running"] is True and view["gpu_name"] == "RTX 4090"


# ------------------------------------------------------------------ 接口


@pytest.mark.asyncio
async def test_instance_out_never_returns_key(sessions):
    iid = await _add(sessions)
    async with sessions() as s:
        out = api._instance_out(await s.get(ComfyInstance, iid))
    dumped = json.dumps(out, ensure_ascii=False)
    assert out["chenyu"] is True and out["chenyu_key_set"] is True
    assert FAKE_KEY not in dumped and "chenyu_api_key_enc" not in dumped


@pytest.mark.asyncio
async def test_set_key_endpoint(sessions):
    iid = await _add(sessions, key=None)
    async with sessions.begin() as s:
        out = await api.set_chenyu_key(iid, api.ChenyuKeyIn(api_key=f"  {FAKE_KEY} "), ME, s)
    assert out["instance"]["chenyu_key_set"] is True and FAKE_KEY not in json.dumps(out)
    async with sessions() as s:
        row = await s.get(ComfyInstance, iid)
        assert FAKE_KEY not in row.chenyu_api_key_enc and cy.decrypt_key(row.chenyu_api_key_enc) == FAKE_KEY
    async with sessions.begin() as s:  # 空字符串 = 清掉
        out = await api.set_chenyu_key(iid, api.ChenyuKeyIn(api_key=""), ME, s)
    assert out["instance"]["chenyu_key_set"] is False


@pytest.mark.asyncio
async def test_non_chenyu_instance_rejected(sessions, cloud):
    iid = await _add(sessions, base_url="https://comfy.example.com")
    async with sessions() as s:
        with pytest.raises(HTTPException) as e:
            await api.chenyu_status(iid, ME, s)
    assert "不是晨羽智云" in e.value.detail and not cloud.calls
    async with sessions.begin() as s:
        with pytest.raises(HTTPException):
            await api.set_chenyu_key(iid, api.ChenyuKeyIn(api_key=FAKE_KEY), ME, s)


@pytest.mark.asyncio
async def test_status_endpoint_safe_fields(sessions, cloud):
    cloud.status = 2
    iid = await _add(sessions)
    async with sessions() as s:
        out = await api.chenyu_status(iid, ME, s)
    dumped = json.dumps(out, ensure_ascii=False)
    assert out["cloud"]["status_text"] == "运行中" and out["running_tasks"] == 0
    for secret in (SECRET_PW, SECRET_TOKEN, FAKE_KEY, "server_map"):
        assert secret not in dumped
    method, path, _body, auth = cloud.calls[0]
    assert method == "GET" and path.endswith("/api/open/v2/instance/list") and auth == f"Bearer {FAKE_KEY}"


@pytest.mark.asyncio
async def test_other_users_instance_forbidden(sessions, cloud):
    iid = await _add(sessions, user_id="user-other")
    for fn in (api.chenyu_status, api.chenyu_startup, api.chenyu_shutdown):
        async with sessions() as s:
            with pytest.raises(HTTPException) as e:
                await fn(iid, ME, s)
        assert e.value.status_code == 404
    async with sessions() as s:
        with pytest.raises(HTTPException) as e:
            await api.set_chenyu_key(iid, api.ChenyuKeyIn(api_key="x"), ME, s)
    assert e.value.status_code == 404
    assert not cloud.calls  # 根本没去调平台


@pytest.mark.asyncio
async def test_no_key_rejected(sessions, cloud):
    iid = await _add(sessions, key=None)
    async with sessions() as s:
        with pytest.raises(HTTPException) as e:
            await api.chenyu_startup(iid, ME, s)
    assert "还没填" in e.value.detail and not cloud.calls


@pytest.mark.asyncio
async def test_startup_body_and_shutdown(sessions, cloud):
    iid = await _add(sessions)
    async with sessions() as s:
        out = await api.chenyu_startup(iid, ME, s)  # 假平台，不花钱
    assert out["cloud"]["status_text"] == "运行中"
    start = [c for c in cloud.calls if c[1].endswith("/instance/startup")]
    # 打磨 8：核对官方文档后只带 instance_uuid（gpu 默认用创建时的）
    assert start and start[0][2] == {"instance_uuid": UUID}
    async with sessions() as s:
        out = await api.chenyu_shutdown(iid, ME, s)
    assert out["cloud"]["status_text"] == "关机中"
    stop = [c for c in cloud.calls if c[1].endswith("/instance/shutdown")]
    assert stop and stop[0][2] == {"instance_uuid": UUID}


@pytest.mark.asyncio
async def test_startup_noop_when_running_and_blocked_when_stopping(sessions, cloud):
    iid = await _add(sessions)
    cloud.status = 2
    async with sessions() as s:
        out = await api.chenyu_startup(iid, ME, s)
    assert out.get("noop") and not any(c[1].endswith("/startup") for c in cloud.calls)
    cloud.status = 21
    async with sessions() as s:
        with pytest.raises(HTTPException) as e:
            await api.chenyu_startup(iid, ME, s)
    assert "正在关机" in e.value.detail


@pytest.mark.asyncio
async def test_shutdown_reports_running_tasks(sessions, cloud):
    from app.models import TaskRun

    cloud.status = 2
    iid = await _add(sessions)
    async with sessions.begin() as s:
        s.add(TaskRun(id="t1", user_id="user-me", domain="comfyui", task_type="generate", status="running"))
        s.add(TaskRun(id="t2", user_id="user-other", domain="comfyui", task_type="generate", status="running"))
    async with sessions() as s:
        out = await api.chenyu_status(iid, ME, s)
    assert out["running_tasks"] == 1


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "setup, expect",
    [
        (lambda c: setattr(c, "list_payload", {"code": 2, "msg": "未登录", "data": None}), "API Key 不对"),
        (lambda c: setattr(c, "list_payload", {"code": -2, "msg": "系统繁忙", "data": None}), "系统繁忙"),
        (lambda c: setattr(c, "http_status", 401), "API Key 不对"),
        (lambda c: setattr(c, "raise_exc", httpx.ConnectError("dns fail")), "连不上晨羽智云"),
        (lambda c: setattr(c, "raise_exc", httpx.ReadTimeout("slow")), "超时"),
        (lambda c: setattr(c, "list_payload", {"code": 0, "msg": "", "data": {"instance_list": []}}), "没找到这台云机"),
    ],
)
async def test_errors_in_chinese(sessions, cloud, setup, expect):
    setup(cloud)
    iid = await _add(sessions)
    async with sessions() as s:
        with pytest.raises(HTTPException) as e:
            await api.chenyu_status(iid, ME, s)
    assert e.value.status_code == 400  # 不用 502，免得前端当成后端挂了
    assert expect in e.value.detail and FAKE_KEY not in e.value.detail
