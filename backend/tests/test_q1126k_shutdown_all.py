"""打磨 14（11-26，q1126k）：一键关机。

全部离线：用替身云平台（FakeProvider，不连真平台），数据库是临时 SQLite。绝不调真实开关机接口。
测：只关列表里的、已关 / 正在关的跳过、一台失败其余照关、返回结构、正在出片的判断、单台关机的锁和开机记录。
"""

from __future__ import annotations

from types import SimpleNamespace

import pytest
import pytest_asyncio
from fastapi import HTTPException
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.api import comfyui as api
from app.models import CloudAccountKey, ComfyInstance, ProjectClip, TaskRun
from app.models.base import Base
from app.services import cloud_providers
from app.services.cloud_providers import CloudError, CloudProvider

ME = SimpleNamespace(id="user-q1126k")
A = "a" * 32  # 运行中，已加进 ShotFilm
B = "b" * 32  # 运行中，没加进 ShotFilm
C = "c" * 32  # 已关机
D = "d" * 32  # 正在关机
E = "e" * 32  # 开机中（状态码 1），已加进 ShotFilm
RUNNING, BOOTING, STOPPING, STOPPED = 2, 1, 21, 22
TEXT = {RUNNING: "运行中", BOOTING: "状态码 1", STOPPING: "关机中", STOPPED: "已关机"}


class FakeProvider(CloudProvider):
    key = "fakecloud"
    label = "替身云"
    key_hint = ""

    def __init__(self) -> None:
        self.status = {A: RUNNING, B: RUNNING, C: STOPPED, D: STOPPING, E: BOOTING}
        self.shutdown_calls: list[str] = []
        self.startup_calls: list[str] = []
        self.list_calls = 0
        self.fail: dict[str, str] = {}  # 关这台时报错（中文原因）
        self.on_shutdown = None  # 关机时顺手做点事（测锁 / 多出一台）

    def matches_url(self, url: str) -> bool:
        return "fakecloud.test" in (url or "")

    def derive_instance_id(self, url: str) -> str | None:
        return None

    def encrypt_key(self, raw: str) -> str:
        return "fk:" + raw

    def decrypt_key(self, token: str | None) -> str:
        return (token or "")[3:]

    async def list_instances(self, api_key: str) -> list[dict]:
        assert api_key == "fake-key"
        self.list_calls += 1
        return [
            {"instance_uuid": cid, "status": code, "title": f"机器{cid[0].upper()}", "gpu_name": "RTX 4090", "gpu_nums": 1}
            for cid, code in self.status.items()
        ]

    def instance_id(self, item: dict) -> str:
        return str(item.get("instance_uuid") or "").lower()

    def match(self, items, instance_id, base_url):
        return next((i for i in items if self.instance_id(i) == (instance_id or "").lower()), None)

    def safe_view(self, item: dict) -> dict:
        code = item.get("status")
        return {
            "instance_uuid": item.get("instance_uuid"), "status_code": code, "status_text": TEXT.get(code, "状态未知"),
            "running": code == RUNNING, "stopped": code == STOPPED, "title": item.get("title") or "",
            "gpu_name": item.get("gpu_name") or "", "gpu_nums": item.get("gpu_nums"),
        }

    def comfy_url(self, item: dict) -> str | None:
        return f"https://{item['instance_uuid']}.fakecloud.test"

    def http_entries(self, item: dict) -> list[dict]:
        return []

    def is_stopping(self, view: dict) -> bool:
        return view.get("status_code") == STOPPING

    async def startup(self, api_key: str, item: dict) -> None:  # 测试里绝不该被调到
        self.startup_calls.append(self.instance_id(item))

    async def shutdown(self, api_key: str, item: dict) -> None:
        cid = self.instance_id(item)
        if cid in self.fail:
            raise CloudError(self.fail[cid])
        self.shutdown_calls.append(cid)
        if self.on_shutdown is not None:
            await self.on_shutdown(cid)
        self.status[cid] = STOPPING


@pytest.fixture
def plat(monkeypatch):
    fake = FakeProvider()
    monkeypatch.setitem(cloud_providers.PROVIDERS, fake.key, fake)
    api._STARTUP_SENT.clear()
    yield fake
    api._STARTUP_SENT.clear()


@pytest_asyncio.fixture
async def sessions(tmp_path):
    engine = create_async_engine(f"sqlite+aiosqlite:///{tmp_path / 'q1126k.db'}")
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    try:
        yield async_sessionmaker(engine, expire_on_commit=False, autoflush=False)
    finally:
        await engine.dispose()


async def _setup(sessions) -> dict[str, str]:
    """账号 Key + 两台已加进 ShotFilm 的机器（A、E），返回 {平台 id: ShotFilm 机器 id}。"""
    ids: dict[str, str] = {}
    async with sessions.begin() as s:
        s.add(CloudAccountKey(user_id=ME.id, provider="fakecloud", api_key_enc="fk:fake-key"))
        for cid in (A, E):
            row = ComfyInstance(user_id=ME.id, name=f"出片机{cid[0].upper()}", scope="remote",
                                base_url=f"https://{cid}.fakecloud.test", status="online",
                                cloud_provider="fakecloud", cloud_instance_id=cid)
            s.add(row)
            await s.flush()
            ids[cid] = row.id
    return ids


async def _shutdown_all(sessions, cids: list[str]) -> dict:
    async with sessions() as s:
        out = await api.cloud_shutdown_all("fakecloud", api.CloudShutdownAllIn(instance_ids=cids), ME, s)
        await s.commit()
    return out


def _by_id(out: dict) -> dict[str, dict]:
    return {r["instance_id"]: r for r in out["results"]}


# ------------------------------------------------------------------ GET running


@pytest.mark.asyncio
async def test_running_lists_only_open_machines(sessions, plat):
    ids = await _setup(sessions)
    async with sessions() as s:
        out = await api.cloud_running_list("fakecloud", ME, s)
    got = {i["instance_id"]: i for i in out["items"]}
    assert set(got) == {A, B, E}  # 已关机 C、正在关机 D 不列
    assert got[A]["added_instance_id"] == ids[A] and got[A]["rendering"] == "no"
    assert got[B]["added_instance_id"] is None and got[B]["rendering"] == "unknown"
    assert got[A]["gpu"] == "RTX 4090" and got[A]["status_text"] == "运行中" and got[A]["title"] == "机器A"
    assert got[E]["running"] is False  # 开机中也算开着
    assert plat.shutdown_calls == [] and plat.startup_calls == []  # 只读


@pytest.mark.asyncio
async def test_running_marks_machine_that_is_rendering(sessions, plat):
    ids = await _setup(sessions)
    async with sessions.begin() as s:
        s.add(ProjectClip(id="clip-1", project_id="p1", episode_id="ep1", index=3, title="雨夜追逐"))
        s.add(TaskRun(id="t-run", user_id=ME.id, domain="comfyui", task_type="generate", status="awaiting_poll",
                      payload={"clip_id": "clip-1"}, result={"instance_id": ids[A]}))
        s.add(TaskRun(id="t-done", user_id=ME.id, domain="comfyui", task_type="generate", status="succeeded",
                      payload={}, result={"instance_id": ids[E]}))
        s.add(TaskRun(id="t-wait", user_id=ME.id, domain="comfyui", task_type="generate", status="pending",
                      payload={}, result=None))
        s.add(TaskRun(id="t-other", user_id="someone-else", domain="comfyui", task_type="generate",
                      status="running", payload={}, result={"instance_id": ids[E]}))
    async with sessions() as s:
        out = await api.cloud_running_list("fakecloud", ME, s)
    got = {i["instance_id"]: i for i in out["items"]}
    assert got[A]["rendering"] == "yes"
    assert got[A]["rendering_tasks"] == [{"task_id": "t-run", "clip_id": "clip-1", "clip_label": "3「雨夜追逐」"}]
    assert got[E]["rendering"] == "no"  # 已出完的、别人的都不算
    assert out["unassigned_tasks"] == 1


# ------------------------------------------------------------------ POST shutdown-all


@pytest.mark.asyncio
async def test_only_listed_machines_are_shut_down(sessions, plat):
    await _setup(sessions)
    out = await _shutdown_all(sessions, [A])
    assert plat.shutdown_calls == [A]  # B、E 也开着，但不在列表里：不碰
    assert out["summary"] == {"ok": 1, "skipped": 0, "failed": 0, "total": 1}
    assert plat.startup_calls == []


@pytest.mark.asyncio
async def test_already_stopped_or_stopping_are_skipped(sessions, plat):
    await _setup(sessions)
    out = await _shutdown_all(sessions, [A, C, D, "f" * 32])
    res = _by_id(out)
    assert plat.shutdown_calls == [A]
    assert res[C]["result"] == "skipped" and "已经是关机" in res[C]["reason"]
    assert res[D]["result"] == "skipped" and "正在关机" in res[D]["reason"]
    assert res["f" * 32]["result"] == "skipped" and "没有这台" in res["f" * 32]["reason"]
    assert out["summary"] == {"ok": 1, "skipped": 3, "failed": 0, "total": 4}


@pytest.mark.asyncio
async def test_one_failure_does_not_stop_the_rest(sessions, plat):
    await _setup(sessions)
    plat.fail[B] = "替身云返回错误：实例忙（code 7）"
    out = await _shutdown_all(sessions, [A, B, E])
    res = _by_id(out)
    assert plat.shutdown_calls == [A, E]
    assert res[B]["result"] == "failed" and res[B]["reason"] == "替身云返回错误：实例忙（code 7）"
    assert res[A]["result"] == "ok" and res[E]["result"] == "ok"
    assert out["summary"] == {"ok": 2, "skipped": 0, "failed": 1, "total": 3}


@pytest.mark.asyncio
async def test_unexpected_error_is_reported_in_chinese(sessions, plat):
    await _setup(sessions)

    async def boom(cid):
        if cid == A:
            raise RuntimeError("kaboom")

    plat.on_shutdown = boom
    out = await _shutdown_all(sessions, [A, B])
    res = _by_id(out)
    assert res[A]["result"] == "failed" and "意外错误" in res[A]["reason"] and "kaboom" not in res[A]["reason"]
    assert res[B]["result"] == "ok"


@pytest.mark.asyncio
async def test_result_structure(sessions, plat):
    ids = await _setup(sessions)
    out = await _shutdown_all(sessions, [A.upper(), B, A])  # 大写、重复都按同一台
    assert out["provider"] == "fakecloud"
    assert [r["instance_id"] for r in out["results"]] == [A, B]
    for r in out["results"]:
        assert set(r) >= {"instance_id", "added_instance_id", "name", "result", "reason"}
        assert r["result"] in ("ok", "skipped", "failed")
    res = _by_id(out)
    assert res[A]["added_instance_id"] == ids[A] and res[A]["name"] == "出片机A"
    assert res[B]["added_instance_id"] is None and res[B]["name"] == "机器B"
    assert set(out["summary"]) == {"ok", "skipped", "failed", "total"}


@pytest.mark.asyncio
async def test_empty_list_rejected(sessions, plat):
    await _setup(sessions)
    with pytest.raises(HTTPException) as e:
        await _shutdown_all(sessions, [" ", ""])
    assert e.value.status_code == 400
    assert plat.shutdown_calls == []


@pytest.mark.asyncio
async def test_status_rechecked_before_each_shutdown(sessions, plat):
    """确认之后、轮到它之前已经被别处关掉了：重新查到是「关机中」就跳过，不重复发指令。"""
    await _setup(sessions)

    async def also_stop_b(cid):
        if cid == A:
            plat.status[B] = STOPPING

    plat.on_shutdown = also_stop_b
    out = await _shutdown_all(sessions, [A, B])
    assert plat.shutdown_calls == [A] and _by_id(out)[B]["result"] == "skipped"


@pytest.mark.asyncio
async def test_uses_same_power_lock_and_clears_startup_record(sessions, plat):
    ids = await _setup(sessions)
    api._STARTUP_SENT[ids[A]] = 123.0
    api._STARTUP_SENT[ids[E]] = 456.0
    seen: dict[str, bool] = {}

    async def check_lock(cid):
        if cid == A:
            seen["locked"] = api._op_lock(f"power:{ids[A]}").locked()

    plat.on_shutdown = check_lock
    await _shutdown_all(sessions, [A])
    assert seen["locked"] is True  # 关 A 时拿着和单台关机同一把锁
    assert ids[A] not in api._STARTUP_SENT  # 关过机：开机记录清掉
    assert api._STARTUP_SENT.get(ids[E]) == 456.0  # 没关的那台不动
