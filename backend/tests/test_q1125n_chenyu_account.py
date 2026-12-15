"""打磨 8（11-25）：晨羽智云账号级 Key、从平台添加云机、地址自动更新、开机请求体与失败日志。

全部离线：HTTP 用 httpx.MockTransport 假装晨羽智云，数据库是临时 SQLite，绝不调真实接口（开机会计费）。
"""

from __future__ import annotations

import json
import logging
from types import SimpleNamespace

import httpx
import pytest
import pytest_asyncio
from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.api import comfyui as api
from app.models import CloudAccountKey, ComfyInstance
from app.models.base import Base
from app.services import chenyu_cloud as cy
from app.services import cloud_providers

UUID = "11aa111111111aa1a111111a11111a1a"
UUID2 = "1211111111aaaaaa1111111111aaaaaa"
UUID3 = "13aaaa1111111111aaaaaa1111111111"
URL = f"https://{UUID}88.gz14.chenyu.cn"
URL_NEW = f"https://{UUID}88.gz15.chenyu.cn"
KEY = "acct-key-not-real-0001"
KEY_OLD = "inst-key-not-real-0002"
KEY_OTHER = "other-key-not-real-0003"
SECRET_PW = "ssh-pass-SHOULD-NOT-LEAK"
SECRET_TOKEN = "jupyter-token-SHOULD-NOT-LEAK"
ME = SimpleNamespace(id="user-me")
OTHER = SimpleNamespace(id="user-other")


def _item(uuid=UUID, status=22, webui=URL, *, server_map=None, **kw) -> dict:
    sm = server_map if server_map is not None else [
        {"title": "WebUI", "url": webui, "port_type": "http"},
        {"title": "SSH", "url": "ssh://root@x:22", "password": SECRET_PW},
        {"title": "JupyterLab", "url": f"https://j.gz14.chenyu.cn/lab?token={SECRET_TOKEN}", "token": SECRET_TOKEN},
    ]
    base = {
        "instance_uuid": uuid, "status": status, "title": "出片机", "gpu_uuid": "gpu-4090",
        "gpu_name": "RTX 4090", "gpu_nums": 1, "charging_type": 1, "start_time": 0, "server_map": sm,
    }
    base.update(kw)
    return base


class FakeCloud:
    def __init__(self):
        self.items = [_item()]
        self.calls: list[tuple[str, str, dict | None, str]] = []
        self.startup_payload = {"code": 0, "msg": "启动成功"}
        self.boot_url: str | None = None  # 开机后 WebUI 换成这个地址

    def handler(self, request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content) if request.content else None
        self.calls.append((request.method, request.url.path, body, request.headers.get("authorization", "")))
        path = request.url.path
        if path.endswith("/instance/list"):
            return httpx.Response(200, json={"code": 0, "msg": "", "data": {"instance_list": self.items}})
        if path.endswith("/instance/startup"):
            if self.startup_payload.get("code") == 0:
                for it in self.items:
                    if it["instance_uuid"] == body["instance_uuid"]:
                        it["status"] = 2
                        if self.boot_url:
                            it["server_map"][0]["url"] = self.boot_url
            return httpx.Response(200, json=self.startup_payload)
        if path.endswith("/instance/shutdown"):
            return httpx.Response(200, json={"code": 0, "msg": ""})
        return httpx.Response(404, json={})


@pytest.fixture
def cloud(monkeypatch):
    fake = FakeCloud()
    real = httpx.AsyncClient

    def factory(*args, **kw):
        kw["transport"] = httpx.MockTransport(fake.handler)
        return real(*args, **kw)

    monkeypatch.setattr(cy.httpx, "AsyncClient", factory)

    async def no_probe(url):  # 添加云机时不去真连 ComfyUI
        return False, 0, {"error": "offline"}

    monkeypatch.setattr(api, "probe_instance", no_probe)
    return fake


@pytest_asyncio.fixture
async def sessions(tmp_path):
    engine = create_async_engine(f"sqlite+aiosqlite:///{tmp_path / 'cy8.db'}")
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    try:
        yield async_sessionmaker(engine, expire_on_commit=False, autoflush=False)
    finally:
        await engine.dispose()


async def _add_row(sessions, *, user_id="user-me", base_url=URL, key=None, **kw) -> str:
    async with sessions.begin() as s:
        row = ComfyInstance(user_id=user_id, name="云机", scope="remote", base_url=base_url, status="online", **kw)
        if key:
            row.chenyu_api_key_enc = cy.encrypt_key(key)
        s.add(row)
        await s.flush()
        return row.id


async def _set_key(sessions, user=ME, key=KEY):
    async with sessions.begin() as s:
        return await api.set_cloud_key("chenyu", api.CloudKeyIn(api_key=key), user, s)


# ------------------------------------------------------------------ 账号 Key


@pytest.mark.asyncio
async def test_account_key_saved_encrypted_never_returned(sessions):
    out = await _set_key(sessions)
    assert out == {"provider": "chenyu", "key_set": True}
    async with sessions() as s:
        listed = await api.cloud_provider_list(ME, s)
        row = (await s.execute(select(CloudAccountKey))).scalars().one()
    assert KEY not in json.dumps(listed) and listed["items"][0]["key_set"] is True
    assert KEY not in row.api_key_enc and cy.decrypt_key(row.api_key_enc) == KEY
    async with sessions.begin() as s:
        out = await api.clear_cloud_key("chenyu", ME, s)
    assert out["key_set"] is False
    async with sessions() as s:
        assert (await api.cloud_provider_list(ME, s))["items"][0]["key_set"] is False


@pytest.mark.asyncio
async def test_instance_key_migrated_to_account(sessions, cloud):
    iid = await _add_row(sessions, key=KEY_OLD)
    async with sessions.begin() as s:
        listed = await api.cloud_provider_list(ME, s)
    assert listed["items"][0]["key_set"] is True
    async with sessions() as s:
        acct = (await s.execute(select(CloudAccountKey))).scalars().one()
        row = await s.get(ComfyInstance, iid)
    assert acct.user_id == "user-me" and cy.decrypt_key(acct.api_key_enc) == KEY_OLD
    assert row.chenyu_api_key_enc  # 实例上的老列保留
    async with sessions() as s:
        await api.chenyu_status(iid, ME, s)
    assert cloud.calls[-1][3] == f"Bearer {KEY_OLD}"


@pytest.mark.asyncio
async def test_account_key_preferred_over_instance_key(sessions, cloud):
    await _set_key(sessions)
    iid = await _add_row(sessions, key=KEY_OLD)
    async with sessions() as s:
        await api.chenyu_status(iid, ME, s)
    assert cloud.calls[-1][3] == f"Bearer {KEY}"


@pytest.mark.asyncio
async def test_cleared_key_not_remigrated(sessions, cloud):
    iid = await _add_row(sessions, key=KEY_OLD)
    async with sessions.begin() as s:
        await api.clear_cloud_key("chenyu", ME, s)
    async with sessions() as s:
        assert (await api.cloud_provider_list(ME, s))["items"][0]["key_set"] is False
        with pytest.raises(HTTPException) as e:
            await api.chenyu_status(iid, ME, s)
    assert "还没填" in e.value.detail and not cloud.calls


# ------------------------------------------------------------------ 列实例 / 添加


@pytest.mark.asyncio
async def test_list_instances_safe_fields(sessions, cloud):
    await _set_key(sessions)
    async with sessions() as s:
        out = await api.cloud_instance_list("chenyu", ME, s)
    dumped = json.dumps(out, ensure_ascii=False)
    for secret in (SECRET_PW, SECRET_TOKEN, KEY, "password", "token", "ssh://", "server_map"):
        assert secret not in dumped
    one = out["items"][0]
    assert one["instance_id"] == UUID and one["comfy_url"] == URL and one["usable"] is True
    assert one["status_text"] == "已关机" and one["gpu"] == "RTX 4090" and one["added_instance_id"] is None


@pytest.mark.asyncio
async def test_add_uses_webui_and_no_duplicate(sessions, cloud):
    await _set_key(sessions)
    async with sessions.begin() as s:
        out = await api.cloud_instance_add("chenyu", UUID, api.CloudAddIn(), ME, s)
    inst = out["instance"]
    assert out["created"] is True and inst["base_url"] == URL
    assert inst["cloud_provider"] == "chenyu" and inst["cloud_instance_id"] == UUID and inst["chenyu"] is True
    cloud.items[0]["server_map"][0]["url"] = URL_NEW
    async with sessions.begin() as s:
        again = await api.cloud_instance_add("chenyu", UUID, api.CloudAddIn(), ME, s)
    assert again["created"] is False and again["address_changed"] is True
    assert again["instance"]["id"] == inst["id"] and again["instance"]["base_url"] == URL_NEW
    async with sessions() as s:
        rows = (await s.execute(select(ComfyInstance))).scalars().all()
        listed = await api.cloud_instance_list("chenyu", ME, s)
    assert len(rows) == 1 and listed["items"][0]["added_instance_id"] == inst["id"]


@pytest.mark.asyncio
async def test_no_webui_lists_http_urls_and_user_picks(sessions, cloud):
    """镜像里没有 WebUI：列出 http 地址让用户选；不带地址就不让加。"""
    cloud.items = [_item(UUID2, server_map=[
        {"title": "SSH", "url": "ssh://root@x:22", "password": SECRET_PW},
        {"title": "自定义 8188", "url": f"https://{UUID2}81.gz14.chenyu.cn/?token={SECRET_TOKEN}"},
        {"title": "Jupyter", "url": f"https://{UUID2}99.gz14.chenyu.cn/?token={SECRET_TOKEN}"},
    ])]
    await _set_key(sessions)
    async with sessions() as s:
        out = await api.cloud_instance_list("chenyu", ME, s)
    one = out["items"][0]
    assert one["comfy_url"] == "" and one["usable"] is True
    assert one["http_urls"] == [{"title": "自定义 8188", "url": f"https://{UUID2}81.gz14.chenyu.cn"}]
    assert SECRET_TOKEN not in json.dumps(out, ensure_ascii=False)
    async with sessions() as s:
        with pytest.raises(HTTPException) as e:
            await api.cloud_instance_add("chenyu", UUID2, api.CloudAddIn(), ME, s)
    assert "选一个" in e.value.detail
    async with sessions() as s:
        with pytest.raises(HTTPException):
            await api.cloud_instance_add("chenyu", UUID2, api.CloudAddIn(base_url="https://evil.example.com"), ME, s)
    async with sessions.begin() as s:
        ok = await api.cloud_instance_add(
            "chenyu", UUID2, api.CloudAddIn(base_url=f"https://{UUID2}81.gz14.chenyu.cn"), ME, s
        )
    assert ok["instance"]["base_url"] == f"https://{UUID2}81.gz14.chenyu.cn"


@pytest.mark.asyncio
async def test_no_http_service_not_usable(sessions, cloud):
    cloud.items = [_item(UUID3, server_map=[{"title": "SSH", "url": "ssh://root@x:22", "password": SECRET_PW}])]
    await _set_key(sessions)
    async with sessions() as s:
        one = (await api.cloud_instance_list("chenyu", ME, s))["items"][0]
        assert one["usable"] is False and "没有网页服务" in one["note"] and one["http_urls"] == []
        with pytest.raises(HTTPException) as e:
            await api.cloud_instance_add("chenyu", UUID3, api.CloudAddIn(), ME, s)
    assert "没有网页服务" in e.value.detail


# ------------------------------------------------------------------ 地址自动更新 / 老数据


@pytest.mark.asyncio
async def test_status_updates_changed_address(sessions, cloud, caplog):
    await _set_key(sessions)
    iid = await _add_row(sessions)
    cloud.items[0]["server_map"][0]["url"] = URL_NEW + "/"
    with caplog.at_level(logging.WARNING):
        async with sessions.begin() as s:
            out = await api.chenyu_status(iid, ME, s)
    assert out["address_changed"] == {"old": URL, "new": URL_NEW}
    assert out["instance"]["base_url"] == URL_NEW and "地址变了" in caplog.text
    async with sessions() as s:
        row = await s.get(ComfyInstance, iid)
    assert row.base_url == URL_NEW and row.cloud_instance_id == UUID and row.cloud_provider == "chenyu"


@pytest.mark.asyncio
async def test_startup_updates_address_and_body_shape(sessions, cloud):
    await _set_key(sessions)
    iid = await _add_row(sessions)
    cloud.boot_url = URL_NEW
    async with sessions.begin() as s:
        out = await api.chenyu_startup(iid, ME, s)
    start = [c for c in cloud.calls if c[1].endswith("/instance/startup")]
    assert start and start[0][2] == {"instance_uuid": UUID}  # 只带 instance_uuid，GPU 用创建时的
    assert out["cloud"]["running"] is True and out["address_changed"]["new"] == URL_NEW
    assert cy.startup_body(_item()) == {"instance_uuid": UUID}


@pytest.mark.asyncio
async def test_legacy_row_backfilled(sessions):
    iid = await _add_row(sessions)
    async with sessions.begin() as s:
        out = await api.list_instances(ME, s)
    assert out["items"][0]["cloud_provider"] == "chenyu"
    async with sessions() as s:
        row = await s.get(ComfyInstance, iid)
    assert row.cloud_provider == "chenyu" and row.cloud_instance_id == UUID


@pytest.mark.asyncio
async def test_manual_address_still_works(sessions):
    """手填任意地址（别家平台 / 本机）照常保存，不带云平台信息。"""
    iid = await _add_row(sessions, base_url="https://comfy.other-cloud.com")
    async with sessions.begin() as s:
        out = await api.list_instances(ME, s)
    item = next(i for i in out["items"] if i["id"] == iid)
    assert item["cloud_provider"] is None and item["chenyu"] is False
    assert cloud_providers.provider_for_url("https://comfy.other-cloud.com") is None


# ------------------------------------------------------------------ 开机失败


@pytest.mark.asyncio
async def test_startup_failure_msg_logged_and_chinese(sessions, cloud, caplog):
    await _set_key(sessions)
    iid = await _add_row(sessions)
    cloud.startup_payload = {"code": -1, "msg": "该GPU型号库存不足"}
    with caplog.at_level(logging.WARNING):
        async with sessions() as s:
            with pytest.raises(HTTPException) as e:
                await api.chenyu_startup(iid, ME, s)
    assert e.value.status_code == 400
    assert e.value.detail == "这款显卡现在没货，等几分钟再试"  # 人话提示（.bak_q1125r），平台原话和 code 只进日志
    assert "该GPU型号库存不足" in caplog.text and "/instance/startup" in caplog.text
    assert KEY not in caplog.text and KEY not in e.value.detail


# ------------------------------------------------------------------ 多用户隔离


@pytest.mark.asyncio
async def test_other_users_key_and_instance_isolated(sessions, cloud):
    await _set_key(sessions, user=OTHER, key=KEY_OTHER)
    other_iid = await _add_row(sessions, user_id="user-other", key=KEY_OTHER)
    async with sessions() as s:  # 我没填 Key：不能用别人的
        assert (await api.cloud_provider_list(ME, s))["items"][0]["key_set"] is False
        with pytest.raises(HTTPException) as e:
            await api.cloud_instance_list("chenyu", ME, s)
    assert "还没填" in e.value.detail and not cloud.calls
    await _set_key(sessions)
    for fn in (api.chenyu_status, api.chenyu_startup, api.chenyu_shutdown):
        async with sessions() as s:
            with pytest.raises(HTTPException) as e:
                await fn(other_iid, ME, s)
        assert e.value.status_code == 404
    async with sessions.begin() as s:  # 我加同一台：是我自己的新行，别人的那行不动
        out = await api.cloud_instance_add("chenyu", UUID, api.CloudAddIn(), ME, s)
    assert out["created"] is True and out["instance"]["id"] != other_iid
    assert all(c[3] == f"Bearer {KEY}" for c in cloud.calls)


@pytest.mark.asyncio
async def test_unknown_provider_404(sessions):
    async with sessions() as s:
        with pytest.raises(HTTPException) as e:
            await api.set_cloud_key("nope", api.CloudKeyIn(api_key="x"), ME, s)
    assert e.value.status_code == 404
