"""11-27：新建项目默认用账号里的 ComfyUI H3 视频工作流（U24）。

拆分镜按项目视频模型决定拆法：没有 video_model 时按普通分镜拆（5–12 秒一镜），
出片再换 U24 就对不上。新建项目时没指定视频模型，就填账号级、启用、带 MiniMax H3 节点的视频工作流。
"""

from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest
import pytest_asyncio
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.api import projects
from app.models import Base, ComfyWorkflow
from app.schemas import ProjectIn

H3_GRAPH = {"1": {"class_type": "MiniMaxH3ReferenceToVideo", "inputs": {}}}
PLAIN_GRAPH = {"1": {"class_type": "WanImageToVideo", "inputs": {}}}
T0 = datetime(2026, 11, 27, tzinfo=timezone.utc)


def _wf(id_, *, graph, user="u", project_id=None, enabled=True, output_type="video", minutes=0):
    at = T0 + timedelta(minutes=minutes)
    return ComfyWorkflow(
        id=id_, user_id=user, project_id=project_id, name=id_, workflow_json=graph,
        field_map={}, output_type=output_type, enabled=enabled, created_at=at, updated_at=at,
    )


@pytest_asyncio.fixture
async def session(monkeypatch):
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    monkeypatch.setattr(projects, "project_out", lambda project, card=None: {"config": project.config_json})

    async def _card(session, project):
        return None

    async def _enabled(session, key):
        return True

    monkeypatch.setattr(projects, "_comic_card", _card)
    monkeypatch.setattr(projects, "is_enabled_type", _enabled)
    async with async_sessionmaker(engine, expire_on_commit=False)() as s:
        yield s
    await engine.dispose()


@pytest.mark.asyncio
async def test_picks_account_level_enabled_h3_video_workflow(session):
    session.add_all([
        _wf("u24-old", graph=H3_GRAPH, minutes=1),
        _wf("u24-new", graph=H3_GRAPH, minutes=5),
        _wf("plain-newest", graph=PLAIN_GRAPH, minutes=9),          # 不是 H3（例如接戏修复工作流）
        _wf("h3-project", graph=H3_GRAPH, project_id="p", minutes=10),  # 项目级
        _wf("h3-off", graph=H3_GRAPH, enabled=False, minutes=11),     # 停用
        _wf("h3-image", graph=H3_GRAPH, output_type="image", minutes=12),
        _wf("h3-other-user", graph=H3_GRAPH, user="x", minutes=13),
    ])
    await session.flush()
    assert await projects._default_comfy_video_model(session, "u") == "__comfy_workflow__:u24-new"


@pytest.mark.asyncio
async def test_no_h3_workflow_returns_none(session):
    session.add(_wf("plain", graph=PLAIN_GRAPH))
    await session.flush()
    assert await projects._default_comfy_video_model(session, "u") is None


@pytest.mark.asyncio
async def test_create_project_defaults_video_model_to_comfy(session):
    session.add(_wf("u24", graph=H3_GRAPH))
    await session.flush()
    out = await projects.create_project(
        ProjectIn(title="t", config={"stage": "script", "text_model": "grsai:x"}), SimpleNamespace(id="u"), session,
    )
    cfg = out["project"]["config"]
    assert cfg["video_model"] == "__comfy_workflow__:u24"
    assert cfg["text_model"] == "grsai:x" and cfg["clip_qa"] is False


@pytest.mark.asyncio
async def test_create_project_keeps_explicit_video_model(session):
    session.add(_wf("u24", graph=H3_GRAPH))
    await session.flush()
    out = await projects.create_project(
        ProjectIn(title="t", config={"video_model": "ark:seedance"}), SimpleNamespace(id="u"), session,
    )
    assert out["project"]["config"]["video_model"] == "ark:seedance"


@pytest.mark.asyncio
async def test_create_project_without_comfy_leaves_video_model_unset(session):
    out = await projects.create_project(ProjectIn(title="t"), SimpleNamespace(id="u"), session)
    assert "video_model" not in out["project"]["config"]
