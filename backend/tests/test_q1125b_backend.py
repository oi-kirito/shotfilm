"""打磨 3（11-25）后端联调：E2 提前落库、补列逐条事务 + 只读自检、422 中文化、画布 ffmpeg 文案、英文报错中文化。

全部离线：独立的 SQLite 临时库或假对象，不调模型、不发网络请求、不碰 .env 里的真实库。
"""

from __future__ import annotations

import json
import logging
import sqlite3
from contextlib import asynccontextmanager
from pathlib import Path
from types import SimpleNamespace

import pytest
import pytest_asyncio
from fastapi import HTTPException
from fastapi.exceptions import RequestValidationError
from pydantic import BaseModel, Field, ValidationError
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from starlette.exceptions import HTTPException as StarletteHTTPException

from app.models import TaskRun
from app.models.base import Base
from app.services import schema_health, task_recovery, validation_cn
from app.services.tasks.context import TaskContext
from app.services.tasks.handlers import comfyui as comfy_handler

BACKEND = Path(__file__).resolve().parents[1]


# ============================================================ E2：prompt_id / job_id 提前落库


@pytest_asyncio.fixture
async def factory(tmp_path, monkeypatch):
    engine = create_async_engine(f"sqlite+aiosqlite:///{tmp_path / 'e2.db'}")
    sessions = async_sessionmaker(engine, expire_on_commit=False, autoflush=False)
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    @asynccontextmanager
    async def scope():
        async with sessions() as session:
            try:
                yield session
                await session.commit()
            except Exception:
                await session.rollback()
                raise

    monkeypatch.setattr(task_recovery, "session_scope", scope)
    try:
        yield sessions
    finally:
        await engine.dispose()


def _running(task_id: str = "t1", **kw) -> TaskRun:
    base = dict(
        id=task_id, user_id="u", domain="comfyui", task_type="generate",
        status="running", worker_name="host:1", attempts=1, max_attempts=3, progress=10,
    )
    base.update(kw)
    return TaskRun(**base)


REMOTE = {"provider": "comfyui", "mode": "remote", "base_url": "http://cloud:8188", "prompt_id": "p-1"}


@pytest.mark.asyncio
async def test_checkpoint_commits_prompt_id_before_run_returns(factory):
    async with factory.begin() as session:
        session.add(_running())
    async with factory() as session:
        task = await session.get(TaskRun, "t1")
        ctx = TaskContext(session=session, task=task, user=None)
        assert await comfy_handler._checkpoint_submission(ctx, dict(REMOTE)) is True
        # 另一个连接马上能读到（不用等 run() 结束）
        async with factory() as other:
            saved = await other.get(TaskRun, "t1")
            assert saved.result["prompt_id"] == "p-1"
            assert saved.status == "running"


@pytest.mark.asyncio
async def test_checkpointed_prompt_survives_restart(factory):
    """提前落库后进程被关：重启回收能凭 prompt_id 接着轮询，不判失败。"""
    async with factory.begin() as session:
        session.add(_running())
    async with factory() as session:
        task = await session.get(TaskRun, "t1")
        await comfy_handler._checkpoint_submission(TaskContext(session=session, task=task, user=None), dict(REMOTE))
    summary = await task_recovery.recover_interrupted_tasks(single_process=True, runtime_name="host:2")
    assert summary["resumed_poll"] == 1 and summary["failed"] == 0
    async with factory() as session:
        task = await session.get(TaskRun, "t1")
        assert task.status == "awaiting_poll"
        assert task.upstream_task_id == "p-1"


@pytest.mark.asyncio
async def test_checkpoint_desktop_job_id(factory):
    async with factory.begin() as session:
        session.add(_running())
    async with factory() as session:
        task = await session.get(TaskRun, "t1")
        result = {"provider": "comfyui", "mode": "local", "job_id": "job-7"}
        assert await comfy_handler._checkpoint_submission(TaskContext(session=session, task=task, user=None), result)
    summary = await task_recovery.recover_interrupted_tasks(single_process=True, runtime_name="host:2")
    assert summary["resumed_poll"] == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("change", [{"worker_name": "other:9"}, {"status": "canceled"}, {"attempts": 2}])
async def test_checkpoint_skips_when_task_no_longer_ours(factory, change):
    async with factory.begin() as session:
        session.add(_running())
    async with factory() as session:
        task = await session.get(TaskRun, "t1")
        # 库里的这条已经被取消 / 被别的进程接管
        async with factory.begin() as other:
            row = await other.get(TaskRun, "t1")
            for key, value in change.items():
                setattr(row, key, value)
        ctx = TaskContext(session=session, task=task, user=None)
        assert await comfy_handler._checkpoint_submission(ctx, dict(REMOTE)) is False
        assert ctx.task.result["prompt_id"] == "p-1"  # 内存里照样有，run() 结束时由 runtime 判断
    async with factory() as other:
        assert (await other.get(TaskRun, "t1")).result is None


@pytest.mark.asyncio
async def test_checkpoint_without_session_only_sets_result():
    task = SimpleNamespace(id="t1", result=None, worker_name=None, attempts=0)
    ctx = TaskContext(session=None, task=task, user=None)
    assert await comfy_handler._checkpoint_submission(ctx, dict(REMOTE)) is False
    assert task.result["prompt_id"] == "p-1"


@pytest.mark.asyncio
async def test_checkpoint_swallows_db_errors():
    class Broken:
        async def execute(self, *_a, **_k):
            raise RuntimeError("database is locked")

    task = SimpleNamespace(id="t1", result=None, worker_name="w", attempts=1)
    ctx = TaskContext(session=Broken(), task=task, user=None)
    assert await comfy_handler._checkpoint_submission(ctx, dict(REMOTE)) is False


def test_run_checkpoints_both_submission_paths():
    source = (BACKEND / "app" / "services" / "tasks" / "handlers" / "comfyui.py").read_text(encoding="utf-8")
    remote = source.index("await _checkpoint_submission(ctx, remote_result)")
    assert remote < source.index("return TaskOutcome.awaiting(\n                prompt_id,", remote)
    desktop = source.index("await _checkpoint_submission(ctx, desktop_result)")
    assert desktop < source.index("return TaskOutcome.awaiting(\n            job.id,", desktop)
    assert "ctx.task.result = {\n                \"provider\": \"comfyui\",\n                \"mode\": \"remote\"" not in source


# ============================================================ SCHEMA_PATCHES：逐条事务 + 只读自检


class _FakeConn:
    def __init__(self, log):
        self.log = log

    async def execute(self, statement):
        sql = str(statement)
        self.log.append(sql)
        if "BAD" in sql:
            raise RuntimeError("lock timeout")


class _FakeEngine:
    def __init__(self):
        self.log: list[str] = []
        self.transactions = 0
        self.dialect = SimpleNamespace(name="postgresql")

    @asynccontextmanager
    async def begin(self):
        self.transactions += 1
        yield _FakeConn(self.log)


@pytest.mark.asyncio
async def test_postgres_patches_run_one_transaction_each(caplog):
    engine = _FakeEngine()
    patches = ["ALTER TABLE a ADD COLUMN IF NOT EXISTS x INT", "ALTER TABLE BAD", "ALTER TABLE b ADD COLUMN IF NOT EXISTS y INT"]
    with caplog.at_level(logging.WARNING):
        report = await schema_health.apply_postgres_patches(engine, patches)
    assert engine.transactions == 3
    assert engine.log == patches  # 失败那条后面的照样执行
    assert report == {"applied": 2, "failed": ["ALTER TABLE BAD"]}
    assert any("ALTER TABLE BAD" in r.getMessage() and "lock timeout" in r.getMessage() for r in caplog.records)


@pytest.mark.asyncio
async def test_main_postgres_branch_uses_per_statement_transactions(monkeypatch):
    from app import main as app_main

    engine = _FakeEngine()
    monkeypatch.setattr(app_main, "engine", engine)
    monkeypatch.setattr(app_main, "SCHEMA_PATCHES", ["ALTER TABLE BAD", "SELECT 1"])
    await app_main._apply_schema_patches()
    assert engine.transactions == 2
    assert engine.log == ["ALTER TABLE BAD", "SELECT 1"]


def test_patched_columns_include_aliases():
    from app.main import SCHEMA_PATCHES

    cols = schema_health.patched_columns(SCHEMA_PATCHES)
    assert ("project_assets", "aliases") in cols
    assert ("task_runs", "worker_name") in cols
    assert len(cols) == len(set(cols))
    assert schema_health.patched_columns(["CREATE INDEX IF NOT EXISTS ix ON t (c)", "UPDATE t SET c = 1"]) == []


def test_key_columns_exist_in_models():
    model = schema_health._model_columns()
    assert model is not None
    for item in schema_health.KEY_COLUMNS:
        assert item in model, item


@pytest.mark.asyncio
async def test_schema_check_reports_missing_aliases(tmp_path, caplog):
    db = tmp_path / "old.db"
    con = sqlite3.connect(str(db))
    con.execute("CREATE TABLE project_assets (id VARCHAR(36) PRIMARY KEY, project_id VARCHAR(36))")
    con.commit()
    con.close()
    engine = create_async_engine(f"sqlite+aiosqlite:///{db.as_posix()}")
    try:
        with caplog.at_level(logging.INFO):
            report = await schema_health.check_schema_columns(engine, ["ALTER TABLE project_assets ADD COLUMN IF NOT EXISTS aliases JSON"])
    finally:
        await engine.dispose()
    assert "project_assets.aliases" in report["missing"]
    assert any("project_assets.aliases 缺" in r.getMessage() and r.levelno == logging.ERROR for r in caplog.records)
    # 只读：没有顺手把列补上
    con = sqlite3.connect(str(db))
    try:
        assert "aliases" not in {row[1] for row in con.execute("PRAGMA table_info(project_assets)")}
    finally:
        con.close()


@pytest.mark.asyncio
async def test_schema_check_all_present(tmp_path):
    engine = create_async_engine(f"sqlite+aiosqlite:///{(tmp_path / 'new.db').as_posix()}")
    try:
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)
        from app.main import SCHEMA_PATCHES

        report = await schema_health.check_schema_columns(engine, SCHEMA_PATCHES)
    finally:
        await engine.dispose()
    assert report["missing"] == []
    level, text = schema_health.summarize(report)
    assert level in (logging.INFO, logging.WARNING)
    assert "project_assets.aliases 在" in text


def test_lifespan_runs_schema_check_after_patches():
    source = (BACKEND / "app" / "main.py").read_text(encoding="utf-8")
    lifespan = source[source.index("async def lifespan"):]
    assert lifespan.index("await _apply_schema_patches()") < lifespan.index("await check_schema_columns(engine, SCHEMA_PATCHES)")
    assert lifespan.index("await check_schema_columns(") < lifespan.index("await start_runtime()")


# ============================================================ 422 中文化


class _Login(BaseModel):
    email: str = Field(min_length=3)
    password: str = Field(min_length=6, max_length=64)


def _errors(model, data, prefix=("body",)):
    try:
        model.model_validate(data)
    except ValidationError as exc:
        return [{**e, "loc": [*prefix, *e["loc"]]} for e in json.loads(exc.json())]
    raise AssertionError("应该校验失败")


async def _call_422(errors):
    from app.main import validation_exc_handler

    response = await validation_exc_handler(SimpleNamespace(), RequestValidationError(errors))
    return response.status_code, json.loads(response.body)


@pytest.mark.asyncio
async def test_422_detail_is_chinese_string_with_errors_kept():
    errors = _errors(_Login, {"email": "a", "password": "1"})
    status, body = await _call_422(errors)
    assert status == 422
    assert isinstance(body["detail"], str)
    assert "邮箱（email）" in body["detail"] and "密码（password）" in body["detail"]
    assert "太短，至少 6 个字" in body["detail"]
    assert "重新提交" in body["detail"]  # 带下一步
    assert [e["type"] for e in body["errors"]] == ["string_too_short", "string_too_short"]  # 原始结构保留
    assert body["errors"][0]["loc"] == ["body", "email"]
    assert body["raw_detail"].startswith("email: String should have at least")
    assert body["errors_cn"][1]["field"] == "password"


@pytest.mark.asyncio
async def test_422_keeps_frontend_regex_hooks():
    """Login.tsx 按 /email/i、/password/i 区分 422；ProjectCanvas / api.ts 按字符串读 detail。"""
    _, body = await _call_422(_errors(_Login, {"email": "ab", "password": "123456"}))
    assert "email" in body["detail"].lower() and "password" not in body["detail"].lower()
    _, body = await _call_422(_errors(_Login, {"email": "abc", "password": "1"}))
    assert "password" in body["detail"].lower() and "email" not in body["detail"].lower()


@pytest.mark.asyncio
async def test_422_value_error_with_exception_ctx_does_not_500():
    errors = [{"type": "value_error", "loc": ("body",), "msg": "Value error, 连线指向不存在的节点",
               "input": {}, "ctx": {"error": ValueError("连线指向不存在的节点")}}]
    status, body = await _call_422(errors)
    assert status == 422
    assert "连线指向不存在的节点" in body["detail"]
    assert "Value error" not in body["detail"]


def test_validation_cn_common_types():
    cases = [
        ({"type": "missing", "loc": ("body", "title"), "msg": "Field required"}, "标题（title）：必须填写"),
        ({"type": "string_too_long", "loc": ("body", "nodes", 2, "id"), "msg": "x", "ctx": {"max_length": 128}},
         "画布节点第 3 项的ID（nodes.2.id）：太长，最多 128 个字"),
        ({"type": "less_than_equal", "loc": ("body", "viewport", "zoom"), "msg": "x", "ctx": {"le": 2.5}},
         "画布视口的缩放（viewport.zoom）：不能大于 2.5"),
        ({"type": "literal_error", "loc": ("body", "op"), "msg": "x", "ctx": {"expected": "'reverse' or 'mute'"}},
         "操作（op）：只能是：reverse / mute"),
        ({"type": "too_long", "loc": ("body", "asset_ids"), "msg": "x", "ctx": {"max_length": 3, "actual_length": 5}},
         "素材（asset_ids）：最多 3 项（现在有 5 项）"),
        ({"type": "int_parsing", "loc": ("query", "limit"), "msg": "x"}, "limit：要填整数"),
        ({"type": "brand_new_type", "loc": ("body", "x"), "msg": "Something odd"}, "横坐标（x）：没通过检查（Something odd）"),
    ]
    for err, want in cases:
        assert validation_cn.describe_error(err)["text"] == want, err


def test_validation_cn_hints_by_location():
    query, _ = validation_cn.chinese_validation_detail([{"type": "missing", "loc": ("query", "project_id"), "msg": "x"}])
    assert query.startswith("请求参数没通过检查") and "重新进入" in query
    broken, _ = validation_cn.chinese_validation_detail([{"type": "json_invalid", "loc": ("body", 12), "msg": "x"}])
    assert "第 13 项" not in broken and "JSON" in broken
    many = [{"type": "missing", "loc": ("body", f"f{i}"), "msg": "x"} for i in range(5)]
    text, items = validation_cn.chinese_validation_detail(many)
    assert "有 5 处" in text and "另外还有 2 处" in text and len(items) == 5
    empty, _ = validation_cn.chinese_validation_detail([])
    assert empty.startswith("提交的内容没通过检查")


# ============================================================ 英文 HTTPException / Not Found


async def _http(path: str, status: int, detail):
    from app.main import http_exc_handler

    request = SimpleNamespace(url=SimpleNamespace(path=path))
    response = await http_exc_handler(request, StarletteHTTPException(status, detail))
    return response.status_code, json.loads(response.body)


@pytest.mark.asyncio
async def test_api_404_405_keep_not_found_for_frontend():
    """ComicList.isMissingRoute 按 /^not found$/i 和 405 判断「后端还没重启」，原文不能动。"""
    status, body = await _http("/api/v1/new-thing", 404, "Not Found")
    assert status == 404 and body["detail"] == "Not Found" and "重启后端" in body["message"]
    status, body = await _http("/api/v1/new-thing", 405, "Method Not Allowed")
    assert status == 405 and body["detail"] == "Method Not Allowed"


@pytest.mark.asyncio
async def test_english_framework_texts_become_chinese():
    _, body = await _http("/api/v1/auth/me", 401, "Not authenticated")
    assert body["detail"] == "还没登录或登录已失效，请重新登录"
    _, body = await _http("/static/missing.png", 404, "Not Found")
    assert body["detail"] == "要找的页面或文件不存在（可能已被删除）"
    _, body = await _http("/api/v1/x", 404, "项目不存在")
    assert body == {"detail": "项目不存在"}  # 业务中文原样


def test_not_found_helper_and_no_bare_english_left():
    from app.main import _not_found

    assert json.loads(_not_found("api/v1/x").body)["detail"] == "Not Found"
    assert json.loads(_not_found("static/x").body)["detail"] == "要找的页面或文件不存在（可能已被删除）"
    source = (BACKEND / "app" / "main.py").read_text(encoding="utf-8")
    # 只剩 _not_found 和 http_exc_handler 里给 /api 保留的两处
    assert source.count('"Not Found"') == 2


# ============================================================ 画布：没有 ffmpeg 时一开始就说清楚


@pytest.fixture
def canvas_no_ffmpeg(monkeypatch):
    from app.api import project_canvas as canvas_api

    async def own_project(_session, _user, _project_id):
        return SimpleNamespace(id="p1", user_id="u1")

    async def no_download(*_a, **_k):
        raise AssertionError("没有 ffmpeg 时不该再去下载源视频")

    monkeypatch.setattr(canvas_api, "_own_project", own_project)
    monkeypatch.setattr(canvas_api, "_frame_source", no_download)
    monkeypatch.setattr(canvas_api, "_ffmpeg_ready", lambda: False)
    return canvas_api


def _no_install(text: str) -> None:
    assert "本机没有视频处理组件" in text
    assert "安装" not in text and "下载" not in text


@pytest.mark.asyncio
@pytest.mark.parametrize("op,label", [("reverse", "倒放"), ("extract_audio", "提取音频"), ("mute", "去掉声音"), ("trim", "剪辑")])
async def test_canvas_media_ops_say_no_tools_upfront(canvas_no_ffmpeg, op, label):
    from app.schemas import CanvasMediaOpIn

    with pytest.raises(HTTPException) as info:
        await canvas_no_ffmpeg.process_project_canvas_media(
            "p1", CanvasMediaOpIn(url="/static/a.mp4", op=op), SimpleNamespace(id="u1"), None
        )
    assert info.value.status_code == 422
    _no_install(info.value.detail)
    assert label in info.value.detail
    assert "已损坏" not in info.value.detail


@pytest.mark.asyncio
async def test_canvas_frame_says_no_tools_upfront(canvas_no_ffmpeg):
    from app.schemas import CanvasFrameIn

    with pytest.raises(HTTPException) as info:
        await canvas_no_ffmpeg.capture_project_canvas_frame(
            "p1", CanvasFrameIn(url="/static/a.mp4", time_sec=1.0), SimpleNamespace(id="u1"), None
        )
    _no_install(info.value.detail)
    assert "截取画面" in info.value.detail and "换一个时间点" not in info.value.detail


@pytest.mark.asyncio
async def test_canvas_merge_message_has_no_install_hint(canvas_no_ffmpeg):
    with pytest.raises(HTTPException) as info:
        await canvas_no_ffmpeg.merge_project_canvas_videos(
            "p1", canvas_no_ffmpeg.CanvasMergeVideosIn(asset_ids=["a", "b"]), SimpleNamespace(id="u1"), None
        )
    _no_install(info.value.detail)
    assert "合并视频" in info.value.detail


def test_canvas_media_tools_probe_error_is_not_reported(monkeypatch):
    from app.api import project_canvas as canvas_api

    def boom():
        raise OSError("which failed")

    monkeypatch.setattr(canvas_api, "_ffmpeg_ready", boom)
    assert canvas_api._media_tools_missing("倒放") is None
    monkeypatch.setattr(canvas_api, "_ffmpeg_ready", lambda: True)
    assert canvas_api._media_tools_missing("倒放") is None


def test_canvas_source_has_no_install_wording():
    source = (BACKEND / "app" / "api" / "project_canvas.py").read_text(encoding="utf-8")
    assert "需要安装 ffmpeg" not in source
    assert "安装" not in canvas_api_text()


def canvas_api_text() -> str:
    from app.api import project_canvas as canvas_api

    return canvas_api.no_media_tools_text("倒放")
