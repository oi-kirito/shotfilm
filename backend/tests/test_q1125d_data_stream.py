"""11-25 打磨 4（后端数据与流式）：W2 切换步骤不刷新「更新时间」、W3/B6「帮我写故事」流式 + 停止即中断。

全部离线：SQLite 内存库 + 假的上游流，不调模型、不连真实数据库。
"""

from __future__ import annotations

import asyncio
import json
from datetime import datetime, timezone
from types import SimpleNamespace

import pytest
from pydantic import ValidationError
from sqlalchemy import select
from sqlalchemy.dialects import postgresql, sqlite
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from starlette.responses import StreamingResponse

from app.api import projects as projects_api
from app.api.projects import (
    _save_config_keep_updated_at,
    is_ui_state_only_config,
    patch_project,
    set_stage,
)
from app.models import Project
from app.models.base import Base
from app.schemas import ProjectPatch, ProjectStageIn, StoryIdeaIn
from app.services import ideate_stream
from app.services.ark.client import ArkError

OLD = datetime(2020, 1, 1, 8, 0, 0, tzinfo=timezone.utc)
USER = SimpleNamespace(id="u")


def _naive(value: datetime) -> datetime:
    return value.replace(tzinfo=None) if value.tzinfo else value


# ====================================================================== W2


@pytest.mark.parametrize(
    "update, expected",
    [
        ({"stage": "assets"}, True),
        ({"ui_tab": "outline"}, True),
        ({"stage": "video", "ui_panel": "x"}, True),
        ({}, False),
        (None, False),
        ({"story_draft": "正文"}, False),
        ({"stage": "assets", "story_draft": "正文"}, False),
        ({"text_model": "m"}, False),
    ],
)
def test_ui_state_only_config(update, expected):
    assert is_ui_state_only_config(update) is expected


class _RecordingSession:
    def __init__(self):
        self.statements = []

    async def execute(self, stmt):
        self.statements.append(stmt)


@pytest.mark.asyncio
async def test_keep_updated_at_sql_is_portable_for_sqlite_and_postgres():
    """UPDATE 里显式写 updated_at = projects.updated_at，onupdate 的 now() 不会出现（两种库同一条 SQL）。"""
    session = _RecordingSession()
    p = Project(id="p", user_id="u", config_json={"stage": "script"})
    await _save_config_keep_updated_at(session, p, {"stage": "assets"})
    assert p.config_json == {"stage": "assets"}
    (stmt,) = session.statements
    for dialect in (postgresql.dialect(), sqlite.dialect()):
        sql = str(stmt.compile(dialect=dialect)).lower().replace(" ", "")
        assert "updated_at=projects.updated_at" in sql
        assert "now()" not in sql and "current_timestamp" not in sql


async def _db():
    engine = create_async_engine("sqlite+aiosqlite://")
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    return engine, async_sessionmaker(engine, expire_on_commit=False)


async def _stamp(session) -> tuple[datetime, dict]:
    row = (await session.execute(select(Project.updated_at, Project.config_json).where(Project.id == "p"))).one()
    return _naive(row[0]), row[1]


@pytest.mark.asyncio
async def test_switch_stage_keeps_updated_at_but_saves_stage():
    engine, sessions = await _db()
    try:
        async with sessions() as session:
            session.add(Project(id="p", user_id="u", config_json={"stage": "script", "story_draft": "稿"},
                                updated_at=OLD, created_at=OLD))
            await session.commit()

        async with sessions() as session:
            out = await set_stage("p", ProjectStageIn(stage="assets"), USER, session)
            await session.commit()
            assert out["project"]["config"]["stage"] == "assets"
        async with sessions() as session:
            stamp, cfg = await _stamp(session)
            assert stamp == _naive(OLD)
            assert cfg == {"stage": "assets", "story_draft": "稿"}

        # PATCH 只带 stage（界面状态）也不刷新
        async with sessions() as session:
            await patch_project("p", ProjectPatch(config={"stage": "video"}), USER, session)
            await session.commit()
        async with sessions() as session:
            stamp, cfg = await _stamp(session)
            assert stamp == _naive(OLD)
            assert cfg["stage"] == "video" and cfg["story_draft"] == "稿"

        # 同一步再点一次：什么都不写
        async with sessions() as session:
            await set_stage("p", ProjectStageIn(stage="video"), USER, session)
            await session.commit()
        async with sessions() as session:
            assert (await _stamp(session))[0] == _naive(OLD)
    finally:
        await engine.dispose()


@pytest.mark.asyncio
async def test_content_edits_still_refresh_updated_at():
    engine, sessions = await _db()
    try:
        async with sessions() as session:
            session.add(Project(id="p", user_id="u", config_json={"stage": "script"}, updated_at=OLD, created_at=OLD))
            await session.commit()
        async with sessions() as session:
            await patch_project("p", ProjectPatch(config={"story_draft": "新的稿"}), USER, session)
            await session.commit()
        async with sessions() as session:
            stamp, cfg = await _stamp(session)
            assert stamp > _naive(OLD)
            assert cfg["story_draft"] == "新的稿"

        async with sessions() as session:
            await session.execute(
                Project.__table__.update().where(Project.id == "p").values(updated_at=OLD)
            )
            await session.commit()
        # stage + 标题一起改：有内容改动，照常刷新
        async with sessions() as session:
            await patch_project("p", ProjectPatch(title="改名", config={"stage": "assets"}), USER, session)
            await session.commit()
        async with sessions() as session:
            stamp, cfg = await _stamp(session)
            assert stamp > _naive(OLD)
            assert cfg["stage"] == "assets"
    finally:
        await engine.dispose()


# ====================================================================== W3 / B6：事件流


def _parse(chunks: list[bytes]) -> list[dict]:
    out = []
    for chunk in chunks:
        text = chunk.decode("utf-8")
        if text.startswith(":"):
            out.append({"type": "PING"})
        else:
            out.append(json.loads(text[5:].strip()))
    return out


async def _collect(gen) -> list[dict]:
    return _parse([c async for c in gen])


@pytest.mark.asyncio
async def test_stream_emits_deltas_hides_thinking_and_finishes():
    async def run(on_delta, on_thinking, on_retry):
        on_thinking(10)
        await asyncio.sleep(0)
        on_thinking(500)
        for piece in ("从前", "有座山"):
            on_delta(piece)
            await asyncio.sleep(0)
        return "从前有座山"

    events = await _collect(ideate_stream.ideate_events(run, key="t1", meta={"project_id": "p1"}))
    assert events[0] == {"type": "meta", "project_id": "p1"}
    assert [e["type"] for e in events].count("thinking") == 1
    assert "".join(e["text"] for e in events if e["type"] == "delta") == "从前有座山"
    assert events[-1] == {"type": "done", "content": "从前有座山"}
    assert "t1" not in ideate_stream._ACTIVE


@pytest.mark.asyncio
async def test_non_streaming_channel_sends_whole_text_without_think():
    async def run(on_delta, on_thinking, on_retry):
        return "<think>先想想</think>\n故事全文"

    events = await _collect(ideate_stream.ideate_events(run))
    assert [e["type"] for e in events] == ["meta", "delta", "done"]
    assert events[1]["text"] == "故事全文" and events[2]["content"] == "故事全文"


@pytest.mark.asyncio
async def test_errors_are_chinese_and_keep_partial():
    async def broken(on_delta, on_thinking, on_retry):
        on_delta("写了一半")
        raise ArkError("上游文本流提前结束，未收到完整结果", transient=True)

    events = await _collect(ideate_stream.ideate_events(broken))
    assert events[-1]["type"] == "error"
    assert events[-1]["partial"] == "写了一半"
    assert "帮我写故事" in events[-1]["message"]

    async def crash(on_delta, on_thinking, on_retry):
        raise RuntimeError("secret internal detail")

    events = await _collect(ideate_stream.ideate_events(crash))
    assert events[-1]["type"] == "error" and "secret" not in events[-1]["message"]

    async def empty(on_delta, on_thinking, on_retry):
        return "   "

    events = await _collect(ideate_stream.ideate_events(empty))
    assert events[-1] == {"type": "error", "message": ideate_stream.EMPTY_ERROR}


def test_friendly_error_never_leaks_english():
    assert ideate_stream.friendly_error("Bad Gateway") == ideate_stream.GENERIC_ERROR
    assert ideate_stream.friendly_error(None) == ideate_stream.GENERIC_ERROR
    msg = ideate_stream.friendly_error("请检查网络后重试")
    assert msg.startswith("请检查网络后重试") and msg.count("帮我写故事") == 0


@pytest.mark.asyncio
async def test_retry_resets_and_pings_keep_alive():
    async def run(on_delta, on_thinking, on_retry):
        on_delta("坏的")
        on_retry(1, "timeout")
        await asyncio.sleep(0.12)
        on_delta("好的")
        return "好的"

    events = await _collect(ideate_stream.ideate_events(run, ping_sec=0.03))
    kinds = [e["type"] for e in events]
    assert "attempt" in kinds and "PING" in kinds
    assert events[-1] == {"type": "done", "content": "好的"}


def _slow_upstream(state: dict, name: str):
    async def run(on_delta, on_thinking, on_retry):
        state[name] = "running"
        try:
            for i in range(2000):
                on_delta(str(i))
                await asyncio.sleep(0.01)
            state[name] = "finished"
            return "x"
        except asyncio.CancelledError:
            state[name] = "cancelled"
            raise

    return run


@pytest.mark.asyncio
async def test_closing_stream_cancels_upstream():
    state: dict = {}
    gen = ideate_stream.ideate_events(_slow_upstream(state, "a"), key="ka")
    got = 0
    async for _ in gen:
        got += 1
        if got >= 4:
            break
    await gen.aclose()
    await asyncio.sleep(0.05)
    assert state["a"] == "cancelled"
    assert "ka" not in ideate_stream._ACTIVE


@pytest.mark.asyncio
async def test_client_disconnect_through_starlette_cancels_upstream():
    """uvicorn 报的是 ASGI spec 2.3：Starlette 收到 http.disconnect 会取消推流，上游请求跟着取消。"""
    state: dict = {}
    response = StreamingResponse(
        ideate_stream.ideate_events(_slow_upstream(state, "d"), key="kd"), media_type="text/event-stream"
    )
    sent: list[dict] = []

    async def send(message):
        sent.append(message)

    async def receive():
        await asyncio.sleep(0.2)
        return {"type": "http.disconnect"}

    await asyncio.wait_for(response({"type": "http", "asgi": {"spec_version": "2.3"}}, receive, send), 3)
    await asyncio.sleep(0.05)
    assert state["d"] == "cancelled"
    assert len(sent) > 2
    assert "kd" not in ideate_stream._ACTIVE


@pytest.mark.asyncio
async def test_new_run_for_same_project_cancels_previous():
    state: dict = {}
    first = ideate_stream.ideate_events(_slow_upstream(state, "s1"), key="same")
    second = ideate_stream.ideate_events(_slow_upstream(state, "s2"), key="same")
    first_events: list[bytes] = []

    async def eat():
        async for chunk in first:
            first_events.append(chunk)

    eater = asyncio.ensure_future(eat())
    await asyncio.sleep(0.05)
    got = 0
    async for _ in second:
        got += 1
        if got >= 2:
            break
    await asyncio.wait_for(eater, 2)
    assert state["s1"] == "cancelled"
    assert _parse(first_events)[-1] == {"type": "error", "message": ideate_stream.SUPERSEDED_ERROR}
    await second.aclose()
    await asyncio.sleep(0.05)
    assert state["s2"] == "cancelled"


# ====================================================================== W3 / B6：接口


class _FakeSession:
    def __init__(self):
        self.commits = 0

    async def commit(self):
        self.commits += 1


def _patch_api(monkeypatch, fake_chat):
    async def fake_own(session, user, project_id, *, lock=False):
        return SimpleNamespace(id=project_id, config_json={}, prod_style="3d")

    async def fake_prepare(session, p, body):
        return SimpleNamespace(enabled=True), SimpleNamespace(upstream_model="m-1", label="测试模型"), [
            {"role": "user", "content": body.idea}
        ]

    monkeypatch.setattr(projects_api, "_own", fake_own)
    monkeypatch.setattr(projects_api, "_ideate_prepare", fake_prepare)
    monkeypatch.setattr(projects_api, "ark_chat", fake_chat)


@pytest.mark.asyncio
@pytest.mark.parametrize("count", [7, None])
async def test_ideate_preserves_home_idea_and_episode_target(monkeypatch, count):
    async def resolve(*args, **kwargs):
        return SimpleNamespace(provider_key="mock")

    monkeypatch.setattr(projects_api.model_catalog, "resolve", resolve)
    monkeypatch.setattr(projects_api, "get_ark_client", lambda key: SimpleNamespace(enabled=True))
    project = SimpleNamespace(config_json={"episode_count": count}, prod_style="3d")
    idea = "雨" * 4996 + "结尾天晴"
    _, _, messages = await projects_api._ideate_prepare(None, project, StoryIdeaIn(idea=idea))
    prompt = messages[-1]["content"]
    assert idea in prompt
    assert ("目标集数" in prompt) == (count is not None)
    if count:
        assert "7 集" in prompt
    with pytest.raises(ValidationError):
        StoryIdeaIn(idea=idea + "。")


def test_stream_route_is_registered():
    paths = {(r.path, tuple(sorted(r.methods))) for r in projects_api.router.routes if hasattr(r, "methods")}
    assert ("/projects/{project_id}/ideate/stream", ("POST",)) in paths
    assert ("/projects/{project_id}/ideate", ("POST",)) in paths


@pytest.mark.asyncio
async def test_ideate_stream_endpoint_streams_with_mock_upstream(monkeypatch):
    calls: list[dict] = []

    async def fake_chat(client, *, model, messages, temperature=0.7, stream=False,
                        on_delta=None, on_thinking=None, on_retry=None, **_):
        calls.append({"model": model, "stream": stream})
        on_thinking(30)
        for piece in ("林川", "推门进来"):
            on_delta(piece)
            await asyncio.sleep(0)
        return SimpleNamespace(text="林川推门进来")

    _patch_api(monkeypatch, fake_chat)
    session = _FakeSession()
    resp = await projects_api.ideate_story_stream("p1", StoryIdeaIn(idea="民国侦探"), USER, session)
    assert isinstance(resp, StreamingResponse)
    assert resp.media_type == "text/event-stream"
    assert session.commits == 1  # 推流前结束读事务
    events = _parse([c async for c in resp.body_iterator])
    assert events[0]["type"] == "meta" and events[0]["model"] == "测试模型"
    assert events[-1] == {"type": "done", "content": "林川推门进来"}
    assert calls == [{"model": "m-1", "stream": True}]


@pytest.mark.asyncio
async def test_ideate_stream_endpoint_stop_cancels_upstream(monkeypatch):
    state: dict = {}

    async def fake_chat(client, *, model, messages, on_delta=None, **_):
        state["up"] = "running"
        try:
            while True:
                on_delta("字")
                await asyncio.sleep(0.01)
        except asyncio.CancelledError:
            state["up"] = "cancelled"
            raise

    _patch_api(monkeypatch, fake_chat)
    resp = await projects_api.ideate_story_stream("p2", StoryIdeaIn(idea="山里的故事"), USER, _FakeSession())

    async def send(message):
        return None

    async def receive():
        await asyncio.sleep(0.15)
        return {"type": "http.disconnect"}

    await asyncio.wait_for(resp({"type": "http", "asgi": {"spec_version": "2.3"}}, receive, send), 3)
    await asyncio.sleep(0.05)
    assert state["up"] == "cancelled"


@pytest.mark.asyncio
async def test_old_sync_ideate_still_works(monkeypatch):
    async def fake_chat(client, *, model, messages, temperature=0.7, **_):
        return SimpleNamespace(text="  完整故事  ")

    _patch_api(monkeypatch, fake_chat)
    out = await projects_api.ideate_story("p1", StoryIdeaIn(idea="民国侦探"), USER, _FakeSession())
    assert out == {"text": "完整故事"}
