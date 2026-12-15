"""11-27：分集统计标出「视频模型是 U24（H3 工作流），分镜却按普通分镜拆」的集。

H3 拆法每镜 1–5 秒；有镜头超过 5 秒 = 按普通分镜拆的，换 U24 后要重拆。
"""

from types import SimpleNamespace

import pytest
import pytest_asyncio
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.api import projects
from app.models import Base, ComfyWorkflow

H3_GRAPH = {"1": {"class_type": "MiniMaxH3ReferenceToVideo", "inputs": {}}}
PLAIN_GRAPH = {"1": {"class_type": "WanImageToVideo", "inputs": {}}}
U24 = "__comfy_workflow__:u24"
WAN = "__comfy_workflow__:wan"


@pytest_asyncio.fixture
async def session():
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    async with async_sessionmaker(engine, expire_on_commit=False)() as s:
        s.add_all([
            ComfyWorkflow(id="u24", user_id="u", name="u24", workflow_json=H3_GRAPH, field_map={}, output_type="video"),
            ComfyWorkflow(id="wan", user_id="u", name="wan", workflow_json=PLAIN_GRAPH, field_map={}, output_type="video"),
            ComfyWorkflow(id="other", user_id="x", name="o", workflow_json=H3_GRAPH, field_map={}, output_type="video"),
        ])
        await s.flush()
        yield s
    await engine.dispose()


def _project(**cfg):
    return SimpleNamespace(id="p", config_json=cfg)


@pytest.mark.asyncio
async def test_u24_project_with_long_shots_is_flagged(session):
    got = await projects._split_mismatch_episode_ids(
        session, _project(video_model=U24), "u", {"e1": 12.0, "e2": 5.0, "e3": 0.0},
    )
    # e2 每镜都 ≤5 秒（H3 拆法或碰巧都短），e3 没分镜：都不标
    assert got == {"e1"}


@pytest.mark.asyncio
async def test_episode_override_wins_over_project_model(session):
    cfg = {"video_model": U24, "episode_video_models": {"e1": "ark:seedance", "e2": U24}}
    project = SimpleNamespace(id="p", config_json=cfg)
    got = await projects._split_mismatch_episode_ids(session, project, "u", {"e1": 10.0, "e2": 8.0})
    assert got == {"e2"}


@pytest.mark.asyncio
@pytest.mark.parametrize("model", ["", "ark:seedance", WAN, "__comfy_workflow__:other", "__comfy_workflow__:missing"])
async def test_non_h3_or_foreign_workflow_not_flagged(session, model):
    got = await projects._split_mismatch_episode_ids(session, _project(video_model=model), "u", {"e1": 10.0})
    assert got == set()
