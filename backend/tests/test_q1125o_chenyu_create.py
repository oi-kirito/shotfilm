"""打磨 9（11-25）：一键多开晨羽智云云机。

全部离线：HTTP 用 httpx.MockTransport 假装晨羽智云，数据库是临时 SQLite。
绝不调真实接口——新建、开机都会计费。
"""

from __future__ import annotations

import json
import logging
from types import SimpleNamespace

import httpx
import pytest
import pytest_asyncio
from fastapi import HTTPException
from pydantic import ValidationError
from sqlalchemy import select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.api import comfyui as api
from app.models import ComfyInstance
from app.models.base import Base
from app.services import chenyu_cloud as cy

KEY = "acct-key-not-real-9001"
KEY_OTHER = "other-key-not-real-9002"
SECRET_PW = "ssh-pass-SHOULD-NOT-LEAK"
SECRET_TOKEN = "jupyter-token-SHOULD-NOT-LEAK"
ME = SimpleNamespace(id="user-me")
OTHER = SimpleNamespace(id="user-other")
IMG = "img-0001"
GPU = "gpu-4090"
NEW_IDS = ["aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa2", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa3"]


def _webui(uuid: str) -> str:
    return f"https://{uuid}88.gz14.chenyu.cn"


def _server_map(uuid: str) -> list[dict]:
    return [
        {"title": "WebUI", "url": _webui(uuid), "port_type": "http"},
        {"title": "SSH", "url": "ssh://root@x:22", "password": SECRET_PW},
        {"title": "JupyterLab", "url": f"https://j.gz14.chenyu.cn/lab?token={SECRET_TOKEN}", "token": SECRET_TOKEN},
    ]


class FakeCloud:
    def __init__(self):
        self.images = [
            {"title": "我的出片环境", "uuid": IMG, "remark": "带模型", "size": 31.5, "save_image_status": 2,
             "pod_uuid": "p", "pod_tag": "t", "layer_count": 3, "create_time": 1},
        ]
        self.gpus = [
            {"gpu_name": "RTX 4090", "gpu_uuid": GPU, "status": 1, "price": {"hour": 2.18, "day": 50}},
            {"gpu_name": "RTX 3090", "gpu_uuid": "gpu-3090", "status": 1, "price": {"hour": 1.2}},
        ]
        self.instances: list[dict] = []
        self.create_replies: list[dict] = []  # 依次用；用完就按默认成功
        self.idle_reply = {"code": 0, "msg": "ok"}
        self.calls: list[tuple[str, str, dict | None, str]] = []
        self._n = 0

    def handler(self, request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content) if request.content else None
        path = request.url.path
        self.calls.append((request.method, path, body, request.headers.get("authorization", "")))
        if path.endswith("/image/private/list"):
            return httpx.Response(200, json={"code": 0, "msg": "", "data": {"image_list": self.images, "total": len(self.images)}})
        if path.endswith("/gpu/list"):
            return httpx.Response(200, json={"code": 0, "msg": "", "data": {"gpu_list": self.gpus, "total": len(self.gpus)}})
        if path.endswith("/instance/list"):
            return httpx.Response(200, json={"code": 0, "msg": "", "data": {"instance_list": self.instances}})
        if path.endswith("/instance/create_by_image"):
            if self.create_replies:
                reply = self.create_replies.pop(0)
                if reply.get("code") != 0:
                    return httpx.Response(200, json=reply)
            uuid = NEW_IDS[self._n % len(NEW_IDS)]
            self._n += 1
            data = {
                "instance_uuid": uuid, "status": 1, "title": "新云机", "create_time": 1, "start_time": 0,
                "server_url": [f"https://j.gz14.chenyu.cn/lab?token={SECRET_TOKEN}"], "save_image_status": 0,
                "charging_type": 1, "shutdown_regular": {"shutdown_time": 0, "enable": False},
                "image_uuid": body["image_uuid"], "image_name": "x", "image_tag": "1",
                "gpu_uuid": body["gpu_uuid"], "gpu_name": "RTX 4090", "gpu_nums": body["gpu_nums"],
                "server_map": _server_map(uuid),
            }
            self.instances.append({**data, "status": 1})
            return httpx.Response(200, json={"code": 0, "msg": "success", "data": data})
        if path.endswith("/instance/set_idle_close"):
            return httpx.Response(200, json=self.idle_reply)
        return httpx.Response(404, json={})

    def paths(self, suffix: str) -> list[tuple]:
        return [c for c in self.calls if c[1].endswith(suffix)]


@pytest.fixture
def cloud(monkeypatch):
    fake = FakeCloud()
    real = httpx.AsyncClient

    def factory(*args, **kw):
        kw["transport"] = httpx.MockTransport(fake.handler)
        return real(*args, **kw)

    monkeypatch.setattr(cy.httpx, "AsyncClient", factory)
    fake.comfy_online = False

    async def probe(url):  # 不去真连 ComfyUI
        return (True, 0, {}) if fake.comfy_online else (False, 0, {"error": "offline"})

    monkeypatch.setattr(api, "probe_instance", probe)
    return fake


@pytest_asyncio.fixture
async def sessions(tmp_path):
    engine = create_async_engine(f"sqlite+aiosqlite:///{tmp_path / 'cy9.db'}")
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    try:
        yield async_sessionmaker(engine, expire_on_commit=False, autoflush=False)
    finally:
        await engine.dispose()


async def _set_key(sessions, user=ME, key=KEY):
    async with sessions.begin() as s:
        return await api.set_cloud_key("chenyu", api.CloudKeyIn(api_key=key), user, s)


async def _create(sessions, count=1, image=IMG, gpu=GPU, user=ME):
    async with sessions.begin() as s:
        return await api.cloud_create("chenyu", api.CloudCreateIn(image_id=image, gpu_id=gpu, count=count), user, s)


# ------------------------------------------------------------------ 台数上限 / 价格


def test_count_limit_1_to_3():
    for bad in (0, 4, 10):
        with pytest.raises(ValidationError):
            api.CloudCreateIn(image_id=IMG, gpu_id=GPU, count=bad)
    assert api.CloudCreateIn(image_id=IMG, gpu_id=GPU, count=3).count == 3


@pytest.mark.asyncio
async def test_count_limit_enforced_server_side(sessions, cloud):
    await _set_key(sessions)
    body = api.CloudCreateIn.model_construct(image_id=IMG, gpu_id=GPU, count=5)  # 绕过校验也不行
    async with sessions() as s:
        with pytest.raises(HTTPException) as e:
            await api.cloud_create("chenyu", body, ME, s)
        with pytest.raises(HTTPException):
            await api.cloud_quote("chenyu", ME, s, gpu_id=GPU, count=4)
    assert "1–3" in e.value.detail and not cloud.paths("/instance/create_by_image")


@pytest.mark.asyncio
async def test_gpu_prices_and_quote_total(sessions, cloud):
    await _set_key(sessions)
    async with sessions() as s:
        gpus = await api.cloud_gpu_list("chenyu", ME, s)
        q = await api.cloud_quote("chenyu", ME, s, gpu_id=GPU, count=3)
    assert gpus["items"][0] == {"gpu_id": GPU, "gpu_name": "RTX 4090", "status": 1, "price_hour": 2.18}
    assert q["per_hour"] == 2.18 and q["total_per_hour"] == 6.54 and q["count"] == 3
    assert cy.quote(1.2, 2) == {"per_hour": 1.2, "total_per_hour": 2.4, "count": 2}
    assert cy.quote(None, 2)["total_per_hour"] is None
    assert not cloud.paths("/instance/create_by_image")  # 看价格不花钱


# ------------------------------------------------------------------ 新建 + 空闲关机


@pytest.mark.asyncio
async def test_create_sets_idle_close_no_destroy(sessions, cloud):
    await _set_key(sessions)
    out = await _create(sessions, count=2)
    assert out["requested"] == 2 and out["created"] == 2 and out["failed"] == 0 and out["idle_close_failed"] == 0
    creates = cloud.paths("/instance/create_by_image")
    assert len(creates) == 2 and creates[0][2] == {"image_uuid": IMG, "gpu_uuid": GPU, "gpu_nums": 1}
    idles = cloud.paths("/instance/set_idle_close")
    assert [c[2]["instance_uuid"] for c in idles] == NEW_IDS[:2]
    for c in idles:
        assert c[2] == {
            "instance_uuid": c[2]["instance_uuid"], "idle_period_minutes": 30, "destroy": False,
            "idle_gpu_threshold": 0, "idle_fb_threshold": 100,
        }
    assert all(i["ok"] and i["idle_close"] and i["idle_close_minutes"] == 30 for i in out["items"])
    assert out["quote"]["total_per_hour"] == 4.36
    assert all(c[3] == f"Bearer {KEY}" for c in cloud.calls)


@pytest.mark.asyncio
async def test_idle_close_failure_reported(sessions, cloud, caplog):
    await _set_key(sessions)
    cloud.idle_reply = {"code": -1, "msg": "实例状态不允许"}
    with caplog.at_level(logging.WARNING):
        out = await _create(sessions, count=1)
    one = out["items"][0]
    assert one["ok"] is True and one["idle_close"] is False
    assert one["idle_close_error"] == "空闲自动关机没设上，用完记得手动关机"
    assert out["idle_close_failed"] == 1 and "实例状态不允许" in caplog.text  # 平台原话只进日志
    cloud.idle_reply = {"code": 0, "msg": "ok"}  # 重试接口
    async with sessions() as s:
        again = await api.cloud_idle_close("chenyu", NEW_IDS[0], ME, s)
    assert again["ok"] is True and cloud.paths("/instance/set_idle_close")[-1][2]["destroy"] is False


@pytest.mark.asyncio
async def test_partial_failure_each_reported(sessions, cloud, caplog):
    await _set_key(sessions)
    cloud.create_replies = [{"code": 0}, {"code": -1, "msg": "系统繁忙"}]
    with caplog.at_level(logging.WARNING):
        out = await _create(sessions, count=3)
    oks = [i["ok"] for i in out["items"]]
    assert oks == [True, False, True] and out["created"] == 2 and out["failed"] == 1
    assert "稍后再试" in out["items"][1]["error"] and "系统繁忙" in caplog.text
    assert len(cloud.paths("/instance/set_idle_close")) == 2  # 只给建成的设
    assert KEY not in caplog.text


@pytest.mark.asyncio
async def test_no_stock_and_balance_translated_and_stop(sessions, cloud, caplog):
    await _set_key(sessions)
    cloud.create_replies = [{"code": 0}, {"code": -1, "msg": "该GPU型号库存不足"}]
    with caplog.at_level(logging.WARNING):
        out = await _create(sessions, count=3)
    assert [i["ok"] for i in out["items"]] == [True, False, False]
    assert out["items"][1]["error"] == "这款显卡现在没货，等几分钟再试"
    assert "先不建了" in out["items"][2]["error"]
    assert len(cloud.paths("/instance/create_by_image")) == 2
    assert "该GPU型号库存不足" in caplog.text  # 平台原话进日志
    cloud.create_replies = [{"code": -1, "msg": "账户余额不足"}]
    out = await _create(sessions, count=2)
    assert out["created"] == 0 and out["items"][0]["error"] == "晨羽智云余额不够，去晨羽智云充值后再试"
    assert "先不建了" in out["items"][1]["error"]


# ------------------------------------------------------------------ 没镜像


@pytest.mark.asyncio
async def test_no_private_image_blocks_create(sessions, cloud):
    await _set_key(sessions)
    cloud.images = []
    async with sessions() as s:
        imgs = await api.cloud_image_list("chenyu", ME, s)
        with pytest.raises(HTTPException) as e:
            await api.cloud_create("chenyu", api.CloudCreateIn(image_id=IMG, gpu_id=GPU, count=1), ME, s)
    assert imgs["can_create"] is False and "存储为镜像" in imgs["note"] and "空环境" in imgs["note"]
    assert "存储为镜像" in e.value.detail and not cloud.paths("/instance/create_by_image")
    cloud.images = [{"title": "保存中", "uuid": IMG, "save_image_status": 1, "size": 1}]  # 还在上传的也不算
    async with sessions() as s:
        imgs = await api.cloud_image_list("chenyu", ME, s)
        with pytest.raises(HTTPException):
            await api.cloud_create("chenyu", api.CloudCreateIn(image_id=IMG, gpu_id=GPU, count=1), ME, s)
    assert imgs["can_create"] is False and imgs["items"][0]["ready"] is False
    assert not cloud.paths("/instance/create_by_image")


# ------------------------------------------------------------------ 安全字段


@pytest.mark.asyncio
async def test_no_ssh_password_or_token_returned(sessions, cloud):
    await _set_key(sessions)
    out = await _create(sessions, count=1)
    cloud.instances[0]["status"] = 2
    async with sessions.begin() as s:
        track = await api.cloud_instance_track("chenyu", NEW_IDS[0], ME, s)
    async with sessions() as s:
        imgs = await api.cloud_image_list("chenyu", ME, s)
        gpus = await api.cloud_gpu_list("chenyu", ME, s)
    dumped = json.dumps([out, track, imgs, gpus], ensure_ascii=False)
    for secret in (SECRET_PW, SECRET_TOKEN, KEY, "password", "token", "ssh://", "server_map", "server_url"):
        assert secret not in dumped


# ------------------------------------------------------------------ 只能用自己的 Key


@pytest.mark.asyncio
async def test_other_users_key_not_usable(sessions, cloud):
    await _set_key(sessions, user=OTHER, key=KEY_OTHER)
    for call in (
        lambda s: api.cloud_image_list("chenyu", ME, s),
        lambda s: api.cloud_gpu_list("chenyu", ME, s),
        lambda s: api.cloud_quote("chenyu", ME, s, gpu_id=GPU, count=1),
        lambda s: api.cloud_create("chenyu", api.CloudCreateIn(image_id=IMG, gpu_id=GPU, count=1), ME, s),
        lambda s: api.cloud_instance_track("chenyu", NEW_IDS[0], ME, s),
        lambda s: api.cloud_idle_close("chenyu", NEW_IDS[0], ME, s),
    ):
        async with sessions() as s:
            with pytest.raises(HTTPException) as e:
                await call(s)
        assert "还没填" in e.value.detail
    assert not cloud.calls


# ------------------------------------------------------------------ 跟踪 → 加进 ShotFilm，不重复


@pytest.mark.asyncio
async def test_track_adds_once_when_running(sessions, cloud):
    await _set_key(sessions)
    await _create(sessions, count=1)
    cid = NEW_IDS[0]
    async with sessions.begin() as s:
        t1 = await api.cloud_instance_track("chenyu", cid, ME, s)
    assert t1["found"] is True and t1["instance"] is None and t1["cloud"]["running"] is False
    cloud.instances[0]["status"] = 2
    async with sessions.begin() as s:
        t2 = await api.cloud_instance_track("chenyu", cid, ME, s)
    assert t2["created"] is True and t2["comfy_ok"] is False
    inst = t2["instance"]
    assert inst["cloud_provider"] == "chenyu" and inst["cloud_instance_id"] == cid and inst["base_url"] == _webui(cid)
    cloud.comfy_online = True
    async with sessions.begin() as s:
        t3 = await api.cloud_instance_track("chenyu", cid, ME, s)
    async with sessions.begin() as s:
        added = await api.cloud_instance_add("chenyu", cid, api.CloudAddIn(), ME, s)
    assert t3["created"] is False and t3["comfy_ok"] is True and t3["instance"]["id"] == inst["id"]
    assert added["created"] is False and added["instance"]["id"] == inst["id"]
    async with sessions() as s:
        rows = (await s.execute(select(ComfyInstance))).scalars().all()
    assert len(rows) == 1


@pytest.mark.asyncio
async def test_track_not_listed_yet_and_unknown_image(sessions, cloud):
    await _set_key(sessions)
    async with sessions() as s:
        t = await api.cloud_instance_track("chenyu", NEW_IDS[2], ME, s)
        with pytest.raises(HTTPException) as e:
            await api.cloud_create("chenyu", api.CloudCreateIn(image_id="img-nope", gpu_id=GPU, count=1), ME, s)
        with pytest.raises(HTTPException) as e2:
            await api.cloud_create("chenyu", api.CloudCreateIn(image_id=IMG, gpu_id="gpu-nope", count=1), ME, s)
    assert t["found"] is False and t["instance"] is None
    assert "没找到这个镜像" in e.value.detail and "没有这个显卡型号" in e2.value.detail
    assert not cloud.paths("/instance/create_by_image")


def test_idle_close_body_only_allowed_minutes():
    assert cy.idle_close_body("x")["idle_period_minutes"] == 30
    with pytest.raises(cy.ChenyuError):
        cy.idle_close_body("x", 45)
