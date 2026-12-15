"""打磨 5（11-25）后端补字段与零碎：任务列表带 domain、后台删渠道也级联、素材提取改名、
「帮我写故事」停止 / 中断时保留写了一半的稿（config.story_draft_partial）。

全部离线：独立的 SQLite 临时库 + 临时备份目录 + 假的上游流，不调模型、不发网络请求、不碰 .env 里的真实库。
"""

from __future__ import annotations

import asyncio
import json
from datetime import datetime, timezone
from types import SimpleNamespace

import pytest
import pytest_asyncio
from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from starlette.responses import StreamingResponse

from app.api import admin as admin_api
from app.api import catalog as catalog_api
from app.api import projects as projects_api
from app.api import tasks as tasks_api
from app.models import ModelEntry, ModelProvider, Project, TaskRun
from app.models.base import Base
from app.schemas import StoryIdeaIn
from app.services import ideate_stream, model_cleanup, providers

USER = SimpleNamespace(id="u")
OLD = datetime(2020, 1, 1, 8, 0, 0, tzinfo=timezone.utc)


def _naive(value: datetime) -> datetime:
    return value.replace(tzinfo=None) if value.tzinfo else value


@pytest_asyncio.fixture
async def factory(tmp_path):
    engine = create_async_engine(f"sqlite+aiosqlite:///{tmp_path / 'q1125f.db'}")
    sessions = async_sessionmaker(engine, expire_on_commit=False, autoflush=False)
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    try:
        yield sessions
    finally:
        await engine.dispose()


# ====================================================================== 1. 任务列表带 domain


async def _seed_tasks(factory):
    async with factory.begin() as s:
        s.add(Project(id="p1", user_id="u", title="雨夜书店", config_json={}))
        s.add_all([
            TaskRun(id="img", user_id="u", domain="image", task_type="generate", status="failed",
                    payload={"project_id": "p1"}),
            TaskRun(id="vid", user_id="u", domain="video", task_type="generate", status="failed",
                    payload={"project_id": "p1"}),
            TaskRun(id="tts", user_id="u", domain="audio", task_type="generate", status="succeeded",
                    payload={"project_id": "p1"}),
            TaskRun(id="ext", user_id="u", domain="comic", task_type="extract_assets", status="failed",
                    payload={"project_id": "p1"}),
            TaskRun(id="other", user_id="u", domain="image", task_type="generate", status="failed",
                    payload={"project_id": "p2"}),
        ])


@pytest.mark.asyncio
async def test_project_tasks_carry_domain(factory):
    await _seed_tasks(factory)
    async with factory() as s:
        out = await projects_api.list_project_tasks("p1", USER, s, limit=100)
    by_id = {t["id"]: t for t in out["items"]}
    assert set(by_id) == {"img", "vid", "tts", "ext"}
    assert {k: v["domain"] for k, v in by_id.items()} == {
        "img": "image", "vid": "video", "tts": "audio", "ext": "comic",
    }
    assert all("task_type" in t for t in out["items"])


@pytest.mark.asyncio
async def test_user_task_list_and_admin_failed_list_carry_domain(factory):
    await _seed_tasks(factory)
    async with factory() as s:
        # 设置页「最近失败的任务」：普通用户走 /tasks?limit=60（快速路径），管理员走 /admin/tasks?status=failed
        quick = await tasks_api.list_tasks(USER, s, limit=60, offset=0, status_group=None,
                                           with_counts=False, project_id=None)
        failed = await tasks_api.list_tasks(USER, s, limit=60, offset=0, status_group="failed",
                                            with_counts=False, project_id=None)
        admin = await admin_api.list_tasks(None, s, status_filter="failed", domain=None, q=None,
                                           limit=8, offset=0)
    for out in (quick, failed, admin):
        assert out["items"]
        assert all(t.get("domain") for t in out["items"])
    assert {t["id"]: t["domain"] for t in admin["items"]}["vid"] == "video"


# ====================================================================== 2. 后台删渠道也级联


@pytest.fixture
def backups(tmp_path, monkeypatch):
    folder = tmp_path / "backups"
    monkeypatch.setattr(model_cleanup, "backup_dir", lambda: folder)
    return folder


@pytest.fixture
def quiet_providers(monkeypatch):
    async def _no_refresh(_session):
        return None

    # 不让测试库刷掉进程里的渠道缓存（别的测试还要用）
    monkeypatch.setattr(providers, "refresh_active_provider", _no_refresh)
    monkeypatch.setattr(providers, "_touch", lambda: None)


def _entry(eid: str, provider_key: str, upstream: str) -> ModelEntry:
    return ModelEntry(
        id=eid, provider_key=provider_key, scene="image_generation", display_name=upstream,
        upstream_model=upstream, is_default=False, enabled=True, sort_order=10,
        capabilities={}, access={}, specs={}, price_multiplier=1.0,
    )


async def _seed_models(factory):
    async with factory.begin() as s:
        s.add(ModelProvider(key="ark2", name="方舟二号", base_url="https://a", protocol="ark",
                            enabled=True, api_key_enc="k", sort_order=2, mock_mode="off"))
        s.add(ModelProvider(key="grsai", name="grsai", base_url="https://g", protocol="openai",
                            enabled=True, api_key_enc="k", sort_order=1, mock_mode="off"))
        s.add_all([_entry("a1", "ark2", "seedream-a"), _entry("a2", "ark2", "seedream-b"),
                   _entry("g1", "grsai", "gpt-image-2")])
        # a2 被项目设置引用：只提示、不删
        s.add(Project(id="p1", user_id="u", title="雨夜书店", config_json={"asset_model": "ark2:seedream-b"}))


def test_admin_delete_routes_registered():
    paths = {(r.path, tuple(sorted(r.methods))) for r in admin_api.router.routes if hasattr(r, "methods")}
    assert ("/admin/models/providers/{key}", ("DELETE",)) in paths
    assert ("/admin/models/providers/{key}/delete-preview", ("GET",)) in paths


@pytest.mark.asyncio
async def test_admin_preview_matches_user_side(factory):
    await _seed_models(factory)
    async with factory() as s:
        a = await admin_api.provider_delete_preview("ark2", None, s)
        b = await catalog_api.provider_delete_preview("ark2", None, s)
    assert a == b
    assert a["total"] == 2 and a["delete_count"] == 1 and a["keep_count"] == 1


@pytest.mark.asyncio
async def test_admin_delete_provider_cascades_with_backup(factory, backups, quiet_providers):
    await _seed_models(factory)
    async with factory() as s:
        out = await admin_api.delete_provider("ark2", None, s)
        await s.commit()
    assert out["ok"] is True and out["key"] == "ark2"  # 原来的两个字段还在
    assert out["deleted_models"] == 1
    assert [k["name"] for k in out["kept_models"]] == ["seedream-b"]
    doc = json.loads(open(out["backup_file"], encoding="utf-8").read())
    assert doc["provider"]["key"] == "ark2" and [r["id"] for r in doc["rows"]] == ["a1"]
    async with factory() as s:
        keys = set((await s.execute(select(ModelProvider.key))).scalars().all())
        left = set((await s.execute(select(ModelEntry.id))).scalars().all())
    assert keys == {"grsai"}
    assert left == {"a2", "g1"}  # a1 删了；a2 被引用留着；别的渠道不动


@pytest.mark.asyncio
async def test_admin_delete_aborts_when_backup_fails(factory, monkeypatch, quiet_providers):
    await _seed_models(factory)

    def fail(*_a, **_k):
        raise OSError("只读目录")

    monkeypatch.setattr(model_cleanup, "write_backup", fail)
    async with factory() as s:
        with pytest.raises(HTTPException) as info:
            await admin_api.delete_provider("ark2", None, s)
        assert info.value.status_code == 500
        await s.rollback()
    async with factory() as s:
        assert "ark2" in set((await s.execute(select(ModelProvider.key))).scalars().all())
        assert {"a1", "a2"} <= set((await s.execute(select(ModelEntry.id))).scalars().all())


@pytest.mark.asyncio
async def test_admin_delete_missing_provider_is_404(factory):
    async with factory() as s:
        with pytest.raises(HTTPException) as info:
            await admin_api.delete_provider("nope", None, s)
    assert info.value.status_code == 404


# ====================================================================== 3. 素材提取


def test_admin_stage_label_is_material():
    assert dict(admin_api.BUILTIN_STAGES)["assets"] == "素材提取"


# ====================================================================== 4. 写了一半的故事稿：事件流回调


async def _drain(gen) -> list[bytes]:
    return [c async for c in gen]


@pytest.mark.asyncio
async def test_on_finish_done_error_and_empty():
    calls: list[tuple[str, str]] = []

    async def record(status, text):
        calls.append((status, text))

    async def ok(on_delta, on_thinking, on_retry):
        on_delta("从前")
        on_delta("有座山")
        return "从前有座山"

    await _drain(ideate_stream.ideate_events(ok, on_finish=record))
    assert calls[-1] == ("done", "从前有座山")

    async def broken(on_delta, on_thinking, on_retry):
        on_delta("写了一半")
        raise RuntimeError("boom")

    await _drain(ideate_stream.ideate_events(broken, on_finish=record))
    assert calls[-1] == ("error", "写了一半")

    async def empty(on_delta, on_thinking, on_retry):
        return "  "

    await _drain(ideate_stream.ideate_events(empty, on_finish=record))
    assert calls[-1] == ("error", "")
    assert len(calls) == 3


@pytest.mark.asyncio
async def test_on_finish_after_stop_keeps_partial_and_superseded_is_skipped():
    calls: list[tuple[str, str]] = []

    async def record(status, text):
        await asyncio.sleep(0.01)  # 慢一点：确认停止时也能写完
        calls.append((status, text))

    async def slow(on_delta, on_thinking, on_retry):
        for i in range(2000):
            on_delta("字")
            await asyncio.sleep(0.01)
        return "x"

    gen = ideate_stream.ideate_events(slow, key="stop-k", on_finish=record)
    got = 0
    async for _ in gen:
        got += 1
        if got >= 4:
            break
    await gen.aclose()
    await asyncio.sleep(0.05)
    assert len(calls) == 1
    status, text = calls[0]
    assert status == "stopped" and text and set(text) == {"字"}

    calls.clear()
    first = ideate_stream.ideate_events(slow, key="same-k", on_finish=record)
    second = ideate_stream.ideate_events(slow, key="same-k", on_finish=record)
    eater = asyncio.ensure_future(_drain(first))
    await asyncio.sleep(0.05)
    async for _ in second:
        break
    await asyncio.wait_for(eater, 2)
    assert calls == []  # 被新的一次替换掉的那次不存
    await second.aclose()
    await asyncio.sleep(0.05)
    assert [c[0] for c in calls] == ["stopped"]


@pytest.mark.asyncio
async def test_on_finish_failure_does_not_break_stream():
    async def boom(status, text):
        raise RuntimeError("db down")

    async def ok(on_delta, on_thinking, on_retry):
        return "完整故事"

    chunks = await _drain(ideate_stream.ideate_events(ok, on_finish=boom))
    assert json.loads(chunks[-1].decode("utf-8")[5:]) == {"type": "done", "content": "完整故事"}


# ====================================================================== 4. 写了一半的故事稿：存库


async def _seed_project(factory, config=None):
    async with factory.begin() as s:
        s.add(Project(id="p1", user_id="u", title="雨夜书店", config_json=config or {"story_draft": "旧稿"},
                      updated_at=OLD, created_at=OLD))


async def _row(factory):
    async with factory() as s:
        row = (await s.execute(select(Project.updated_at, Project.config_json).where(Project.id == "p1"))).one()
    return _naive(row[0]), row[1]


@pytest.mark.asyncio
async def test_save_partial_keeps_updated_at_and_done_clears(factory, monkeypatch):
    await _seed_project(factory)
    monkeypatch.setattr(projects_api, "_story_partial_sessions", lambda: factory)

    assert await projects_api._save_story_partial("p1", "stopped", "  林川推门  ", idea="民国侦探") is True
    stamp, cfg = await _row(factory)
    assert stamp == _naive(OLD)  # W2：不刷新更新时间
    part = cfg["story_draft_partial"]
    assert part["text"] == "林川推门" and part["status"] == "stopped" and part["chars"] == 4
    assert part["idea"] == "民国侦探" and part["saved_at"]
    assert cfg["story_draft"] == "旧稿"  # 别的键不动

    # 一个字都没写出来就停：不动上次的半截稿
    assert await projects_api._save_story_partial("p1", "stopped", "   ") is False
    assert (await _row(factory))[1]["story_draft_partial"]["text"] == "林川推门"

    assert await projects_api._save_story_partial("p1", "error", "写到一半断了") is True
    assert (await _row(factory))[1]["story_draft_partial"]["status"] == "error"

    assert await projects_api._save_story_partial("p1", "done", "完整稿") is True
    stamp, cfg = await _row(factory)
    assert "story_draft_partial" not in cfg and stamp == _naive(OLD)
    assert await projects_api._save_story_partial("p1", "done", "完整稿") is False  # 没有就不写库
    assert await projects_api._save_story_partial("nope", "stopped", "x") is False


@pytest.mark.asyncio
async def test_save_partial_disabled_by_default_in_tests():
    # conftest 默认把会话工厂换成 None：别的测试跑流式接口时不会碰真实库
    assert projects_api._story_partial_sessions() is None
    assert await projects_api._save_story_partial("p1", "stopped", "x") is False


@pytest.mark.asyncio
async def test_discarding_partial_does_not_restart_ai_seed_on_reopen(factory):
    await _seed_project(factory, {
        "seed_kind": "ai", "seed_text": "雨夜", "story_draft_partial": {"text": "半截"},
    })
    async with factory() as s:
        await projects_api.discard_story_partial("p1", USER, s)
        await s.commit()
    stamp, cfg = await _row(factory)
    assert cfg == {"seed_kind": "ai", "seed_text": "雨夜", "seed_ideated": True}
    assert stamp == _naive(OLD)


@pytest.mark.asyncio
async def test_discard_endpoint(factory):
    await _seed_project(factory, {"story_draft_partial": {"text": "半截"}, "stage": "script"})
    async with factory() as s:
        out = await projects_api.discard_story_partial("p1", USER, s)
        await s.commit()
    assert out == {"ok": True, "removed": True}
    stamp, cfg = await _row(factory)
    assert cfg == {"stage": "script"} and stamp == _naive(OLD)
    async with factory() as s:
        assert (await projects_api.discard_story_partial("p1", USER, s))["removed"] is False
        with pytest.raises(HTTPException):
            await projects_api.discard_story_partial("p1", SimpleNamespace(id="someone-else"), s)


def test_partial_route_registered_and_is_ui_state():
    paths = {(r.path, tuple(sorted(r.methods))) for r in projects_api.router.routes if hasattr(r, "methods")}
    assert ("/projects/{project_id}/ideate/partial", ("DELETE",)) in paths
    assert projects_api.is_ui_state_only_config({"story_draft_partial": None}) is True
    assert projects_api.is_ui_state_only_config({"story_draft_partial": None, "story_draft": "x"}) is False


class _FakeSession:
    async def commit(self):
        return None


def _patch_prepare(monkeypatch, fake_chat):
    async def fake_own(session, user, project_id, *, lock=False):
        return SimpleNamespace(id=project_id, config_json={}, prod_style="3d")

    async def fake_prepare(session, p, body):
        return SimpleNamespace(enabled=True), SimpleNamespace(upstream_model="m-1", label="测试模型"), []

    monkeypatch.setattr(projects_api, "_own", fake_own)
    monkeypatch.setattr(projects_api, "_ideate_prepare", fake_prepare)
    monkeypatch.setattr(projects_api, "ark_chat", fake_chat)


@pytest.mark.asyncio
async def test_stream_endpoint_stop_saves_partial(factory, monkeypatch):
    await _seed_project(factory)
    monkeypatch.setattr(projects_api, "_story_partial_sessions", lambda: factory)

    async def fake_chat(client, *, model, messages, on_delta=None, **_):
        while True:
            on_delta("字")
            await asyncio.sleep(0.01)

    _patch_prepare(monkeypatch, fake_chat)
    resp = await projects_api.ideate_story_stream("p1", StoryIdeaIn(idea="山里的故事"), USER, _FakeSession())
    assert isinstance(resp, StreamingResponse)

    async def send(message):
        return None

    async def receive():
        await asyncio.sleep(0.15)
        return {"type": "http.disconnect"}

    await asyncio.wait_for(resp({"type": "http", "asgi": {"spec_version": "2.3"}}, receive, send), 3)
    await asyncio.sleep(0.2)
    stamp, cfg = await _row(factory)
    part = cfg.get("story_draft_partial")
    assert part and set(part["text"]) == {"字"} and part["status"] == "stopped"
    assert part["idea"] == "山里的故事"
    assert stamp == _naive(OLD)


@pytest.mark.asyncio
async def test_stream_endpoint_done_clears_partial(factory, monkeypatch):
    await _seed_project(factory, {"story_draft_partial": {"text": "上次的半截"}})
    monkeypatch.setattr(projects_api, "_story_partial_sessions", lambda: factory)

    async def fake_chat(client, *, model, messages, on_delta=None, **_):
        on_delta("完整")
        on_delta("故事")
        return SimpleNamespace(text="完整故事")

    _patch_prepare(monkeypatch, fake_chat)
    resp = await projects_api.ideate_story_stream("p1", StoryIdeaIn(idea="想法"), USER, _FakeSession())
    chunks = [c async for c in resp.body_iterator]
    assert json.loads(chunks[-1].decode("utf-8")[5:])["type"] == "done"
    await asyncio.sleep(0.05)
    assert "story_draft_partial" not in (await _row(factory))[1]
