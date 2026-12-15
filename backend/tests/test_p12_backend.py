"""p12（11-25）后端任务链路与容错。

全部离线：独立的 SQLite 临时库或假对象，不调模型、不连云机、不碰 .env 里的真实库。
覆盖：
1. 重启回收：Windows 上也能认出「上一个进程已经不在」；不花钱的本机任务重启后自动重排；失败带「下一步」。
2. 运行时：租约过期 / 写回出错时，云机已收下的出片继续收结果（不重提、不判死）；
   轮询时数据库忙 / 网络抖动不判死；编排任务每 2 秒一轮不再刷事件。
3. 日志降噪：重复的成功 GET 60 秒只记一次，出错的、非 GET 的照记。
4. 云机模型列表（object_info）缓存：命中不再请求；缓存说缺模型时绕过缓存重查。
5. capabilities 文案不露内部词；_restart_backend.cmd 不再自动重载；compose 连接数。
"""

from __future__ import annotations

import logging
import os
import socket
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest
import pytest_asyncio
from sqlalchemy import select
from sqlalchemy.exc import OperationalError
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.models import TaskEvent, TaskRun
from app.models.base import Base
from app.services import log_quiet, task_recovery
from app.services.tasks import runtime as runtime_module
from app.services.tasks.context import TaskOutcome
from app.services.tasks.runtime import POLL_CRASH_STAGE, RESUME_COMFY_STAGE, TaskRuntime, transient_crash

REPO = Path(__file__).resolve().parents[2]
NOW = datetime(2026, 11, 25, 12, 0, tzinfo=timezone.utc)
REMOTE = {"provider": "comfyui", "mode": "remote", "base_url": "https://gz15.example", "prompt_id": "p-1"}


@pytest_asyncio.fixture
async def sessions(tmp_path, monkeypatch):
    engine = create_async_engine(f"sqlite+aiosqlite:///{tmp_path / 'p12.db'}")
    factory = async_sessionmaker(engine, expire_on_commit=False, autoflush=False)
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    @asynccontextmanager
    async def scope():
        async with factory() as session:
            try:
                yield session
                await session.commit()
            except Exception:
                await session.rollback()
                raise

    monkeypatch.setattr(task_recovery, "session_scope", scope)
    monkeypatch.setattr(runtime_module, "session_scope", scope)
    try:
        yield factory
    finally:
        await engine.dispose()


def _task(task_id: str, **kw) -> TaskRun:
    base = dict(
        id=task_id, user_id="u", domain="comic", task_type="generate_clip_prompt", status="running",
        worker_name="dead-host:1", attempts=1, max_attempts=3, progress=40, stage="正在写",
        lease_expires_at=NOW + timedelta(seconds=120), heartbeat_at=NOW,
    )
    base.update(kw)
    return TaskRun(**base)


async def _get(sessions, task_id: str) -> TaskRun:
    async with sessions() as session:
        return await session.get(TaskRun, task_id)


# ============================================================ 1. 重启回收


def test_dead_local_worker_rules(monkeypatch):
    host = socket.gethostname()
    assert task_recovery._dead_local_worker(None) is False
    assert task_recovery._dead_local_worker("other-host-xyz:123") is False
    assert task_recovery._dead_local_worker(f"{host}:abc") is False
    assert task_recovery._dead_local_worker(f"{host}:{os.getpid()}") is True  # 同名 = 上一个同名进程留下的
    if os.name == "nt":
        other = f"{host.lower()}:{os.getpid() + 1}"  # 主机名大小写不敏感
        monkeypatch.setattr(task_recovery, "_windows_pid_alive", lambda pid: False)
        assert task_recovery._dead_local_worker(other) is True
        monkeypatch.setattr(task_recovery, "_windows_pid_alive", lambda pid: None)  # 查不了 → 不回收
        assert task_recovery._dead_local_worker(other) is False
        monkeypatch.setattr(task_recovery, "_windows_pid_alive", lambda pid: True)
        assert task_recovery._dead_local_worker(other) is False


@pytest.mark.skipif(os.name != "nt", reason="只在 Windows 上用 OpenProcess 探测")
def test_windows_pid_probe_is_read_only():
    assert task_recovery._windows_pid_alive(os.getpid()) is True
    assert task_recovery._windows_pid_alive(0x7FFFFFF0) is False  # 不存在的 pid


def test_windows_pid_probe_never_raises():
    # 非 Windows 上 ctypes.WinDLL 不存在：返回 None（按「还在」处理），不抛异常
    value = task_recovery._windows_pid_alive(12345)
    assert value in (True, False, None)


@pytest.mark.asyncio
async def test_restart_on_postgres_like_setup_recovers_dead_worker(sessions, monkeypatch):
    """本机是 Windows + PostgreSQL（不是单进程判定）：上一个进程不在了就立刻回收，不等租约。"""
    monkeypatch.setattr(task_recovery, "_dead_local_worker", lambda name: name == "dead-host:1")
    async with sessions.begin() as session:
        session.add_all([
            _task("comfy", domain="comfyui", task_type="generate", result=dict(REMOTE)),
            _task("poll", domain="comfyui", task_type="generate", status="awaiting_poll",
                  next_poll_at=NOW + timedelta(minutes=6), lease_expires_at=None, result=dict(REMOTE)),
            _task("parent", task_type="render_fragment", status="awaiting_poll",
                  next_poll_at=NOW + timedelta(minutes=6), lease_expires_at=None),
            _task("verify", task_type="junction_verify", attempts=1, max_attempts=1),
            _task("leaf"),
            _task("alive", worker_name="alive-host:2"),
        ])
    summary = await task_recovery.recover_interrupted_tasks(single_process=False, runtime_name="me:9", now=NOW)
    assert summary["resumed_poll"] == 1 and summary["poll_now"] == 2
    assert summary["requeued"] == 1 and summary["failed"] == 1

    comfy = await _get(sessions, "comfy")
    assert comfy.status == "awaiting_poll" and comfy.upstream_task_id == "p-1"
    for task_id in ("poll", "parent"):
        assert task_recovery._aware((await _get(sessions, task_id)).next_poll_at) <= NOW
    verify = await _get(sessions, "verify")
    assert verify.status == "pending" and verify.stage == task_recovery.FREE_REDO_STAGE
    leaf = await _get(sessions, "leaf")
    assert leaf.status == "failed" and leaf.result["failure"]["kind"] == "restart"
    assert "计费" in leaf.result["failure"]["next_step"] and leaf.result["interrupted_by_restart"] is True
    assert (await _get(sessions, "alive")).status == "running"  # 别的进程的不碰


@pytest.mark.asyncio
async def test_free_redo_is_capped(sessions):
    async with sessions.begin() as session:
        session.add(_task("verify", task_type="character_check", attempts=3, max_attempts=1))
    await task_recovery.recover_interrupted_tasks(single_process=True, runtime_name="me", now=NOW)
    assert (await _get(sessions, "verify")).status == "failed"


@pytest.mark.asyncio
async def test_uncertain_paid_video_gets_no_retry_next_step(sessions):
    from app.services.tasks.video_submission import MARKER

    async with sessions.begin() as session:
        session.add(_task("paid", domain="video", task_type="generate", result={MARKER: "paid"}))
    await task_recovery.recover_interrupted_tasks(single_process=True, runtime_name="me", now=NOW)
    paid = await _get(sessions, "paid")
    assert paid.result["failure"]["retryable"] is False and "不要重试" in paid.result["failure"]["next_step"]


# ============================================================ 2. 运行时


@pytest.mark.asyncio
async def test_lease_expiry_resumes_comfy_instead_of_resubmitting(sessions):
    worker = TaskRuntime()
    old = datetime.now(timezone.utc) - timedelta(hours=1)
    async with sessions.begin() as session:
        session.add(_task("comfy", domain="comfyui", task_type="generate", max_attempts=1,
                          lease_expires_at=old, result=dict(REMOTE)))
        session.add(_task("text", max_attempts=1, lease_expires_at=old))
    await worker._recover_orphans(SimpleNamespace(task_recover_grace_sec=0))
    comfy = await _get(sessions, "comfy")
    assert comfy.status == "awaiting_poll" and comfy.stage == RESUME_COMFY_STAGE and comfy.error is None
    text = await _get(sessions, "text")
    assert text.status == "failed" and "重试" in text.error and text.result["failure"]["reason"] == text.error


@pytest.mark.asyncio
async def test_poll_db_busy_reschedules_instead_of_failing(sessions):
    worker = TaskRuntime()
    async with sessions.begin() as session:
        session.add(_task("t", domain="comfyui", task_type="generate", status="awaiting_poll",
                          worker_name=worker.name, lease_expires_at=None, result=dict(REMOTE)))
    busy = OperationalError("UPDATE task_runs", {}, Exception("database is locked"))
    for round_no in range(1, runtime_module._POLL_CRASH_LIMIT + 1):
        await worker._mark_crashed("t", busy, phase="poll")
        task = await _get(sessions, "t")
        assert task.status == "awaiting_poll" and task.result["poll_crashes"] == round_no
        assert task.stage == POLL_CRASH_STAGE and task.result["prompt_id"] == "p-1"
    await worker._mark_crashed("t", busy, phase="poll")  # 连续太多次才判失败
    task = await _get(sessions, "t")
    assert task.status == "failed" and task.result["failure"]["kind"] == "db_busy"


@pytest.mark.asyncio
async def test_poll_real_bug_still_fails(sessions):
    worker = TaskRuntime()
    async with sessions.begin() as session:
        session.add(_task("t", domain="comfyui", task_type="generate", status="awaiting_poll",
                          worker_name=worker.name, lease_expires_at=None, result=dict(REMOTE)))
    await worker._mark_crashed("t", KeyError("x"), phase="poll")
    task = await _get(sessions, "t")
    assert task.status == "failed" and task.result["failure"]["kind"] == "internal"


@pytest.mark.asyncio
async def test_run_crash_after_comfy_checkpoint_keeps_collecting(sessions):
    worker = TaskRuntime()
    async with sessions.begin() as session:
        session.add(_task("t", domain="comfyui", task_type="generate", worker_name=worker.name,
                          attempts=1, result=dict(REMOTE)))
    await worker._mark_crashed("t", RuntimeError("commit failed"), phase="run", attempt=1)
    task = await _get(sessions, "t")
    assert task.status == "awaiting_poll" and task.upstream_task_id == "p-1"
    async with sessions() as session:
        events = (await session.execute(select(TaskEvent).where(TaskEvent.task_id == "t"))).scalars().all()
    assert [e.event for e in events] == ["recovered"]


def test_transient_crash_classification():
    assert transient_crash(OperationalError("x", {}, Exception("database is locked")))
    assert transient_crash(httpx.ReadTimeout("slow"))
    assert transient_crash(ConnectionResetError())
    wrapped = RuntimeError("outer")
    wrapped.__cause__ = Exception("connection was closed in the middle of operation")
    assert transient_crash(wrapped)
    assert not transient_crash(KeyError("x"))
    assert not transient_crash(ValueError("bad value"))


class _Session:
    def __init__(self):
        self.events = []

    def add(self, item):
        self.events.append(item)


def _ns(**kw):
    base = dict(id="t1", attempts=1, max_attempts=3, task_type="render_fragment", domain="comic",
                status="awaiting_poll", progress=10, stage="视频已完成 1/5 镜", upstream_task_id="child-1",
                asset_ids=None, error=None, next_poll_at=None, finished_at=None, lease_expires_at=None, result={})
    base.update(kw)
    return SimpleNamespace(**base)


@pytest.mark.asyncio
async def test_orchestrator_rounds_do_not_flood_events():
    worker, session = TaskRuntime(), _Session()
    task = _ns()
    # 轮询阶段每 2 秒返回同一个子任务：不记事件
    await worker._apply(session, task, TaskOutcome.awaiting("child-1", poll_after_sec=2, stage="视频已完成 1/5 镜"),
                        phase="poll")
    assert session.events == []
    # 换了子任务（下一段开出）才记
    await worker._apply(session, task, TaskOutcome.awaiting("child-2", poll_after_sec=2, stage="视频已完成 2/5 镜"),
                        phase="poll")
    assert [e.event for e in session.events] == ["submitted"]
    # run 阶段提交照记
    await worker._apply(session, _ns(status="running"), TaskOutcome.awaiting("child-3"), phase="run")
    assert len(session.events) == 2
    # requeue：阶段文字没变不记，变了才记
    same = _ns(status="running", stage="继续")
    await worker._apply(session, same, TaskOutcome.requeue(progress=10, stage="继续"), phase="run")
    assert len(session.events) == 2
    await worker._apply(session, same, TaskOutcome.requeue(progress=10, stage="下一段"), phase="run")
    assert session.events[-1].event == "progress"


@pytest.mark.asyncio
async def test_poll_success_clears_crash_counter_and_failure_gets_next_step():
    worker, session = TaskRuntime(), _Session()
    task = _ns(result={"poll_crashes": 2, "prompt_id": "p"})
    await worker._apply(session, task, TaskOutcome.progress_only(progress=50), phase="poll")
    assert task.result == {"prompt_id": "p"}
    failed = _ns(status="running", max_attempts=1, result={"failure": {"reason": "上次的旧原因"}})
    await worker._apply(session, failed, TaskOutcome.fail("ComfyUI 执行失败：显存不够"), phase="run")
    assert failed.status == "failed"
    assert failed.result["failure"]["reason"] == "ComfyUI 执行失败：显存不够"
    assert failed.result["failure"]["kind"] == "comfy"


# ============================================================ 3. 日志降噪


def _record(name: str, args: tuple, level=logging.INFO) -> logging.LogRecord:
    return logging.LogRecord(name, level, __file__, 1, "%s", args, None)


def test_repeat_get_filter_dedupes_success_only():
    clock = [0.0]
    access = log_quiet.RepeatGetFilter("access", window_sec=60, clock=lambda: clock[0])
    get_ok = ("127.0.0.1:1", "GET", "/api/v1/tasks/active?limit=50", "1.1", 200)
    assert access.filter(_record("uvicorn.access", get_ok)) is True
    assert access.filter(_record("uvicorn.access", ("127.0.0.1:2", *get_ok[1:]))) is False  # 换了端口也算同一条
    assert access.filter(_record("uvicorn.access", ("c", "GET", "/api/v1/tasks/x", "1.1", 200))) is True
    assert access.filter(_record("uvicorn.access", ("c", "GET", "/api/v1/tasks/active?limit=50", "1.1", 500))) is True
    assert access.filter(_record("uvicorn.access", ("c", "POST", "/api/v1/tasks/x/cancel", "1.1", 200))) is True
    assert access.filter(_record("uvicorn.access", ("c", "POST", "/api/v1/tasks/x/cancel", "1.1", 200))) is True
    assert access.filter(_record("uvicorn.access", get_ok, level=logging.WARNING)) is True
    clock[0] = 61
    assert access.filter(_record("uvicorn.access", get_ok)) is True  # 过了窗口再记一次
    assert access.suppressed == 1

    httpx_filter = log_quiet.RepeatGetFilter("httpx", window_sec=60, clock=lambda: clock[0])
    history = ("GET", "https://gz15.example/history/p-1", "HTTP/1.1", 200, "OK")
    assert httpx_filter.filter(_record("httpx", history)) is True
    assert httpx_filter.filter(_record("httpx", history)) is False
    assert httpx_filter.filter(_record("httpx", ("POST", "https://gz15.example/prompt", "HTTP/1.1", 200, "OK")))
    assert httpx_filter.filter(_record("httpx", ("GET", "https://gz15.example/queue", "HTTP/1.1", 502, "Bad")))


def test_repeat_get_filter_never_drops_odd_records():
    flt = log_quiet.RepeatGetFilter("access")
    assert flt.filter(logging.LogRecord("uvicorn.access", logging.INFO, __file__, 1, "plain text", None, None))
    assert flt.filter(_record("uvicorn.access", ("only", "two")))
    assert flt.filter(_record("uvicorn.access", ("c", "GET", "/x", "1.1", "not-a-code")))


def test_install_is_idempotent_and_can_be_disabled():
    assert log_quiet.install({"LOG_QUIET": "0"}) is False
    loggers = [logging.getLogger("uvicorn.access"), logging.getLogger("httpx")]
    had = [getattr(lg, log_quiet._INSTALLED_ATTR, False) for lg in loggers]
    try:
        log_quiet.install({})
        log_quiet.install({})
        for lg in loggers:
            assert sum(isinstance(f, log_quiet.RepeatGetFilter) for f in lg.filters) == 1
    finally:
        for lg, was in zip(loggers, had):
            if not was:  # 测试自己挂上的拿掉，不影响别的用例看日志
                for f in [f for f in lg.filters if isinstance(f, log_quiet.RepeatGetFilter)]:
                    lg.removeFilter(f)
                if hasattr(lg, log_quiet._INSTALLED_ATTR):
                    delattr(lg, log_quiet._INSTALLED_ATTR)


def test_main_installs_log_quiet_inside_lifespan():
    source = (REPO / "backend" / "app" / "main.py").read_text(encoding="utf-8")
    lifespan = source[source.index("async def lifespan"):]
    assert "log_quiet.install()" in lifespan
    assert lifespan.index("logging.basicConfig") < lifespan.index("log_quiet.install()")


# ============================================================ 4. 云机模型列表缓存


def _object_info_client(monkeypatch, models: dict[str, list[str]], hits: list[str]):
    from app.services import comfyui

    real = httpx.AsyncClient

    def handler(request: httpx.Request) -> httpx.Response:
        class_type = request.url.path.rsplit("/", 1)[-1]
        hits.append(class_type)
        key = {"UNETLoader": "unet_name", "VAELoader": "vae_name"}[class_type]
        return httpx.Response(200, json={class_type: {"input": {"required": {key: [models[class_type]]}}}})

    monkeypatch.setattr(comfyui.httpx, "AsyncClient",
                        lambda **kw: real(transport=httpx.MockTransport(handler), **kw))


@pytest.mark.asyncio
async def test_object_info_cached_and_rechecked_when_missing(monkeypatch):
    from app.services import comfyui

    monkeypatch.setattr(comfyui, "_OBJECT_INFO_CACHE_IN_TESTS", True)
    comfyui.forget_object_info()
    hits: list[str] = []
    models = {"UNETLoader": ["h3.safetensors"], "VAELoader": ["vae.safetensors"]}
    _object_info_client(monkeypatch, models, hits)
    instance = SimpleNamespace(base_url="https://gz15.example/")
    workflow = {
        "1": {"class_type": "UNETLoader", "inputs": {"unet_name": "h3.safetensors"}},
        "2": {"class_type": "VAELoader", "inputs": {"vae_name": "vae.safetensors"}},
    }
    try:
        assert await comfyui.instance_supports_workflow_models(instance, workflow) is True
        assert sorted(hits) == ["UNETLoader", "VAELoader"]
        assert await comfyui.instance_supports_workflow_models(instance, workflow) is True
        assert len(hits) == 2  # 第二次全走缓存
        # 换了一个云机上刚装好的模型：缓存里没有 → 绕过缓存重查 UNET 一次 → 判有
        models["UNETLoader"] = ["h3.safetensors", "h3_v2.safetensors"]
        workflow["1"]["inputs"]["unet_name"] = "h3_v2.safetensors"
        assert await comfyui.instance_supports_workflow_models(instance, workflow) is True
        assert hits[2:] == ["UNETLoader"]
        # 真缺：重查后仍没有 → False
        workflow["1"]["inputs"]["unet_name"] = "missing.safetensors"
        assert await comfyui.instance_supports_workflow_models(instance, workflow) is False
    finally:
        comfyui.forget_object_info()


def test_object_info_not_cached_across_tests_by_default():
    from app.services import comfyui

    assert comfyui._object_info_ttl() == 0.0  # pytest 下默认不跨用例缓存


# ============================================================ 5. 文案 / 脚本 / 部署


@pytest.mark.asyncio
async def test_capabilities_text_has_no_internal_words(monkeypatch):
    from app.api import tasks as tasks_api
    from app.services import video_concat

    for word in ("U24", "H3"):
        assert not any(word in item for item in tasks_api.FFMPEG_AFFECTED)
    monkeypatch.setattr(video_concat, "ffmpeg_status", lambda **_kw: (_ for _ in ()).throw(RuntimeError("x")))
    out = await tasks_api.capabilities(SimpleNamespace(id="u"))
    assert out["ffmpeg"]["ok"] is None and out["ffmpeg"]["affected"] == [] and out["ffmpeg"]["message"] is None


def test_restart_script_has_no_auto_reload():
    text = (REPO / "_restart_backend.cmd").read_text(encoding="ascii")
    assert "--reload" not in text
    assert "/T /F" in text
    assert "/T /F" in (REPO / "_check_and_run.cmd").read_text(encoding="ascii")


def test_compose_sizes_db_pool_for_pollers():
    text = (REPO / "deploy" / "docker-compose.yml").read_text(encoding="utf-8")
    app = text[text.index("\n  app:"):text.index("\nvolumes:")]
    assert "DB_POOL_SIZE: ${DB_POOL_SIZE:-6}" in app
    assert "DB_MAX_OVERFLOW: ${DB_MAX_OVERFLOW:-8}" in app
    assert "TASK_POLL_MAX_CONCURRENCY: ${TASK_POLL_MAX_CONCURRENCY:-6}" in app
