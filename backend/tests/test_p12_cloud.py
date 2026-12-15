"""打磨 12（11-25）：云机状态查询不报错、开机后设空闲自动关机、最近出片时间。

全部离线：HTTP 用 httpx.MockTransport 假装晨羽智云，数据库是临时 SQLite，绝不调真实接口（开机会计费）。
"""

from __future__ import annotations

import asyncio
import json
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import httpx
import pytest
import pytest_asyncio
from fastapi import HTTPException
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.api import comfyui as api
from app.models import ComfyInstance, TaskRun
from app.models.base import Base
from app.services import chenyu_cloud as cy

UUID = "11aa111111111aa1a111111a11111a1a"
URL = f"https://{UUID}88.gz15.chenyu.cn"
FAKE_KEY = "test-key-not-real-p12"


def _item(status: int = 22) -> dict:
    return {
        "instance_uuid": UUID,
        "status": status,
        "title": "我的云机",
        "gpu_name": "RTX 4090",
        "gpu_nums": 1,
        "start_time": 1764000000,
        "server_map": [{"title": "ComfyUI", "url": URL}],
    }


class FakeCloud:
    """假晨羽智云。list_fail_after_startup：开机指令之后的「查列表」都超时。"""

    def __init__(self) -> None:
        self.status = 22
        self.calls: list[tuple[str, str, dict | None]] = []
        self.list_timeouts = 0  # 接下来几次查列表超时
        self.list_fail_after_startup = False
        self.started = False
        self.idle_reply: dict = {"code": 0, "msg": "ok"}
        self.delay = 0.0

    async def handler(self, request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content) if request.content else None
        path = request.url.path
        self.calls.append((request.method, path, body))
        if self.delay:
            await asyncio.sleep(self.delay)
        if path.endswith("/instance/list"):
            if self.list_timeouts > 0:
                self.list_timeouts -= 1
                raise httpx.ReadTimeout("slow")
            if self.list_fail_after_startup and self.started:
                raise httpx.ReadTimeout("slow")
            return httpx.Response(200, json={"code": 0, "msg": "", "data": {"instance_list": [_item(self.status)]}})
        if path.endswith("/instance/startup"):
            self.started = True
            self.status = 1
            return httpx.Response(200, json={"code": 0, "msg": "", "data": None})
        if path.endswith("/instance/shutdown"):
            self.status = 21
            return httpx.Response(200, json={"code": 0, "msg": "", "data": None})
        if path.endswith("/instance/set_idle_close"):
            return httpx.Response(200, json=self.idle_reply)
        return httpx.Response(404, json={})

    def paths(self, suffix: str) -> list[tuple]:
        return [c for c in self.calls if c[1].endswith(suffix)]


@pytest.fixture(autouse=True)
def _clear_memory():
    """api 里的空闲关机 / 状态降级记录是进程内存，测试之间要清空，不然前一个测试的记录会漏到下一个"""
    api._IDLE_SET.clear()
    api._LAST_VIEW.clear()
    yield
    api._IDLE_SET.clear()
    api._LAST_VIEW.clear()


@pytest.fixture
def cloud(monkeypatch):
    fake = FakeCloud()
    real = httpx.AsyncClient

    def factory(*args, **kw):
        kw["transport"] = httpx.MockTransport(fake.handler)
        return real(*args, **kw)

    monkeypatch.setattr(cy.httpx, "AsyncClient", factory)
    monkeypatch.setattr(cy, "RETRY_DELAY_SECONDS", 0.0)
    return fake


@pytest_asyncio.fixture
async def sessions(tmp_path):
    engine = create_async_engine(f"sqlite+aiosqlite:///{tmp_path / 'p12.db'}")
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    try:
        yield async_sessionmaker(engine, expire_on_commit=False, autoflush=False)
    finally:
        await engine.dispose()


ME = SimpleNamespace(id="user-p12")


async def _add(sessions) -> str:
    async with sessions.begin() as s:
        row = ComfyInstance(user_id=ME.id, name="云机", scope="remote", base_url=URL, status="online")
        row.chenyu_api_key_enc = cy.encrypt_key(FAKE_KEY)
        s.add(row)
        await s.flush()
        return row.id


# ------------------------------------------------------------------ 服务层：重试 / 合并


@pytest.mark.asyncio
async def test_get_retried_once_on_timeout(cloud):
    cloud.list_timeouts = 1
    items = await cy.list_instances(FAKE_KEY)
    assert len(items) == 1 and len(cloud.paths("/instance/list")) == 2


@pytest.mark.asyncio
async def test_get_gives_up_after_two_timeouts(cloud):
    cloud.list_timeouts = 2
    with pytest.raises(cy.ChenyuError) as e:
        await cy.list_instances(FAKE_KEY)
    assert e.value.kind == "network" and "超时" in e.value.message


@pytest.mark.asyncio
async def test_post_never_retried(cloud, monkeypatch):
    async def boom(*_a, **_k):
        raise cy.ChenyuError("晨羽智云接口超时，稍后再试", kind="network")

    monkeypatch.setattr(cy, "_call_once", boom)
    with pytest.raises(cy.ChenyuError):
        await cy.startup(FAKE_KEY, _item())
    # 只调了一次 _call_once：换个计数版本再确认
    count = {"n": 0}

    async def counting(*_a, **_k):
        count["n"] += 1
        raise cy.ChenyuError("晨羽智云接口超时，稍后再试", kind="network")

    monkeypatch.setattr(cy, "_call_once", counting)
    with pytest.raises(cy.ChenyuError):
        await cy.shutdown(FAKE_KEY, UUID)
    assert count["n"] == 1


@pytest.mark.asyncio
async def test_concurrent_list_calls_merged_but_sequential_not_cached(cloud):
    cloud.delay = 0.05
    out = await asyncio.gather(*(cy.list_instances(FAKE_KEY) for _ in range(3)))
    assert len(cloud.paths("/instance/list")) == 1 and all(len(x) == 1 for x in out)
    cloud.delay = 0
    await cy.list_instances(FAKE_KEY)
    await cy.list_instances(FAKE_KEY)
    assert len(cloud.paths("/instance/list")) == 3
    assert not cy._LIST_INFLIGHT


# ------------------------------------------------------------------ 接口层


@pytest.mark.asyncio
async def test_status_falls_back_to_last_view_on_timeout(sessions, cloud):
    iid = await _add(sessions)
    async with sessions() as s:
        first = await api.chenyu_status(iid, ME, s)
    assert first["cloud"]["status_text"] == "已关机" and not first.get("stale")
    cloud.list_timeouts = 2  # 重试一次也不行
    async with sessions() as s:
        out = await api.chenyu_status(iid, ME, s)
    assert out["stale"] is True and out["cloud"]["status_text"] == "已关机"
    assert "响应慢" in out["notice"] and FAKE_KEY not in json.dumps(out, ensure_ascii=False)


@pytest.mark.asyncio
async def test_status_without_history_still_400(sessions, cloud):
    iid = await _add(sessions)
    cloud.list_timeouts = 2
    async with sessions() as s:
        with pytest.raises(HTTPException) as e:
            await api.chenyu_status(iid, ME, s)
    assert e.value.status_code == 400 and "超时" in e.value.detail


@pytest.mark.asyncio
async def test_startup_sets_idle_close_and_reports_it(sessions, cloud):
    iid = await _add(sessions)
    async with sessions() as s:
        out = await api.chenyu_startup(iid, ME, s)
    idle = cloud.paths("/instance/set_idle_close")
    assert idle and idle[0][2]["idle_period_minutes"] == 30 and idle[0][2]["destroy"] is False
    assert out["idle_close_result"]["ok"] is True
    async with sessions() as s:
        status_out = await api.chenyu_status(iid, ME, s)
    assert status_out["idle_close"]["minutes"] == 30


@pytest.mark.asyncio
async def test_startup_idle_close_failure_does_not_fail_startup(sessions, cloud):
    iid = await _add(sessions)
    cloud.idle_reply = {"code": -1, "msg": "实例未运行"}
    async with sessions() as s:
        out = await api.chenyu_startup(iid, ME, s)
    assert out["ok"] is True and out["idle_close_result"]["ok"] is False
    assert out["idle_close_result"]["error"]


@pytest.mark.asyncio
async def test_startup_relist_timeout_is_not_reported_as_failure(sessions, cloud):
    iid = await _add(sessions)
    cloud.list_fail_after_startup = True
    async with sessions() as s:
        out = await api.chenyu_startup(iid, ME, s)  # 不能抛错：开机指令已经发出去了
    assert len(cloud.paths("/instance/startup")) == 1
    assert "开机指令已发出" in out["notice"]


@pytest.mark.asyncio
async def test_shutdown_relist_timeout_is_not_reported_as_failure(sessions, cloud):
    iid = await _add(sessions)
    cloud.status = 2
    cloud.started = True
    async with sessions() as s:
        await api.chenyu_status(iid, ME, s)
    cloud.list_fail_after_startup = True

    calls = {"n": 0}
    real_handler = cloud.handler

    async def handler(request):  # 关机前那次查列表放行，关机后的超时
        if request.url.path.endswith("/instance/list"):
            calls["n"] += 1
            if calls["n"] == 1:
                return httpx.Response(200, json={"code": 0, "msg": "", "data": {"instance_list": [_item(2)]}})
        return await real_handler(request)

    cloud.handler = handler  # type: ignore[method-assign]
    async with sessions() as s:
        out = await api.chenyu_shutdown(iid, ME, s)
    assert len(cloud.paths("/instance/shutdown")) == 1 and "关机指令已发出" in out["notice"]


@pytest.mark.asyncio
async def test_activity_busy_and_last_active(sessions, cloud):
    iid = await _add(sessions)
    done_at = datetime.now(timezone.utc) - timedelta(minutes=12)
    async with sessions.begin() as s:
        s.add(TaskRun(id="p12-a", user_id=ME.id, domain="comfyui", task_type="generate", status="succeeded",
                      result={"instance_id": iid}, finished_at=done_at))
        s.add(TaskRun(id="p12-b", user_id=ME.id, domain="comfyui", task_type="generate", status="succeeded",
                      result={"instance_id": "other-machine"}, finished_at=datetime.now(timezone.utc)))
    async with sessions() as s:
        out = await api.chenyu_status(iid, ME, s)
    assert out["activity"]["busy"] == 0
    got = datetime.fromisoformat(out["activity"]["last_active_at"])
    assert abs((got - done_at).total_seconds()) < 2
    async with sessions.begin() as s:
        s.add(TaskRun(id="p12-c", user_id=ME.id, domain="comfyui", task_type="generate", status="running",
                      result={"instance_id": iid}))
    async with sessions() as s:
        out = await api.chenyu_status(iid, ME, s)
    assert out["activity"]["busy"] == 1


@pytest.mark.asyncio
async def test_idle_close_retry_endpoint_is_remembered(sessions, cloud):
    iid = await _add(sessions)
    async with sessions() as s:
        before = await api.chenyu_status(iid, ME, s)
    assert before["idle_close"] is None
    async with sessions() as s:
        await api.cloud_idle_close("chenyu", UUID, ME, s)
    async with sessions() as s:
        after = await api.chenyu_status(iid, ME, s)
    assert after["idle_close"]["minutes"] == 30 and after["idle_close"]["by"] == "shotfilm"
