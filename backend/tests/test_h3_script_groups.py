"""晨羽 T8 和 U24 从剧本分析到分镜、片段使用相同的 15 秒分组。"""

import json
from types import SimpleNamespace as Row
from unittest.mock import AsyncMock

import pytest
import pytest_asyncio
from sqlalchemy import select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.models import Base, ComfyWorkflow, ModelEntry, Project, ProjectClip, ProjectEpisode, ProjectFragment
from app.services import model_catalog
from app.services.ark import chenyu
from app.services.tasks.context import TaskContext
from app.services.tasks.handlers import comic

pytestmark = pytest.mark.asyncio

PLAIN = "△ 雨停了。阿青推开门，收伞，回头。\n阿青：走吧。\n△ 他下楼，穿过院子，走到街边，抬手，拦下车。"
MARKED = """【第1集-01｜15秒】
场景：门厅
【全景，约3秒：雨停了。】
【中景，约4秒：阿青推开门。】
【特写，约3.5秒：阿青收伞。】
【近景，约4.5秒：阿青回头。】
【配音指令：阿青｜对白：走吧。】
@
【第1集-02｜15秒】
场景：院外
【全景，约3秒：他下楼。】
【中景，约3秒：他穿过院子。】
【远景，约3秒：他走到街边。】
【特写，约3秒：他抬手。】
【全景，约3秒：他拦下车。】"""


def outline(script):
    data = {"summary": {"one_sentence_story": "雨后出门。"}, "episodes": [{"index": 1, "script": script}]}
    return Row(text=json.dumps(data), raw={})


@pytest_asyncio.fixture
async def scene(monkeypatch):
    engine = create_async_engine("sqlite+aiosqlite://")
    try:
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)
        async with async_sessionmaker(engine, expire_on_commit=False)() as session:
            t8 = ModelEntry(provider_key="t8", upstream_model=chenyu.MODEL, scene="video_generation",
                            display_name="T8", is_default=True)
            u24 = ComfyWorkflow(id="w", user_id="u", name="U24", output_type="video", field_map={},
                                workflow_json={"1": {"class_type": "MiniMaxH3ReferenceToVideo", "inputs": {}}})
            project = Project(id="p", user_id="u", title="雨后", shot_tier=5, config_json={})
            session.add_all([project, t8, u24])
            await session.commit()
            task = Row(id="t", user_id="u", result={}, progress=0, stage="",
                       payload={"project_id": "p", "model_str": "writer:text", "raw_text": PLAIN})
            monkeypatch.setattr(model_catalog.providers, "usable_channel_keys", lambda: {"t8"})
            writer = Row(provider_key="writer", upstream_model="text")
            monkeypatch.setattr(comic, "pick_model", AsyncMock(return_value=writer))
            monkeypatch.setattr(comic, "get_ark_client", lambda key: Row(protocol="openai", enabled=False))
            monkeypatch.setattr(comic, "ark_chat", AsyncMock(side_effect=AssertionError("有标记时不应再调用模型拆镜")))
            monkeypatch.setattr(comic, "_analysis_chat", AsyncMock())
            yield TaskContext(session, task, None), project, t8
    finally:
        await engine.dispose()


@pytest.mark.parametrize("target", ["default_t8", "explicit_t8", "u24", "default_h3"])
async def test_official_outline_cannot_skip_grouped_script(scene, target):
    ctx, project, t8 = scene
    if target == "default_h3":
        t8.upstream_model = "minimax-h3-next"
        await ctx.session.flush()
    elif target != "default_t8":
        project.config_json = {"video_model": t8.model_str if target == "explicit_t8" else "__comfy_workflow__:w"}
    if target == "explicit_t8":
        ctx.payload["episode_count"] = 1
    comic._analysis_chat.side_effect = [outline(PLAIN), Row(text=json.dumps({"script": MARKED}), raw={})]
    handler = comic.ComicAnalyzeScript()
    first = await handler._run(ctx)
    assert first.status == "requeued"
    for message in comic._analysis_chat.await_args.kwargs["messages"]:
        assert "单镜 5–10 秒" not in message["content"]
        assert "15 秒" in message["content"] and "4–5 镜" in message["content"]
    episode = await ctx.session.scalar(select(ProjectEpisode))
    assert not episode.script_text
    await handler._run(ctx)
    assert "【第X集-两位组号｜15秒】" in comic._analysis_chat.await_args.kwargs["messages"][0]["content"]
    assert episode.script_text == MARKED
    assert (await handler._run(ctx)).status == "succeeded"
    assert comic._analysis_chat.await_count == 2

    made, _ = await comic._split_episode_shots(ctx.session, project, episode, ctx)
    assert made == 9
    clips = (await ctx.session.scalars(select(ProjectClip).order_by(ProjectClip.index))).all()
    shots = (await ctx.session.scalars(select(ProjectFragment).order_by(ProjectFragment.index))).all()
    assert [c.duration_sec for c in clips] == [15, 15]
    assert [s.clip_id for s in shots] == [clips[0].id] * 4 + [clips[1].id] * 5
    assert [s.duration_sec for s in shots] == [3, 4, 3.5, 4.5] + [3] * 5
    assert "阿青：走吧。" in shots[3].body
    comic.ark_chat.assert_not_awaited()


@pytest.mark.parametrize("source", ["marked", "fast", "imported", "assets_only"])
async def test_existing_scripts_are_preserved(scene, source):
    ctx, project, _ = scene
    expected = MARKED if source == "marked" else PLAIN
    if source == "fast":
        project.config_json = {"h3_prompt_mode": "fast"}
    elif source == "imported":
        project.config_json = {"imported_asset_ids": ["a"]}
        ctx.payload["raw_text"] = "# 第1集｜雨后\n### 1-1 门厅\n" + PLAIN
        expected = "1-1 门厅\n" + PLAIN
    elif source == "assets_only":
        ctx.payload["assets_only"] = True
        ctx.session.add(ProjectEpisode(project_id="p", index=1, script_text=PLAIN))
    comic._analysis_chat.return_value = outline(MARKED if source == "marked" else PLAIN)
    assert (await comic.ComicAnalyzeScript()._run(ctx)).status == "succeeded"
    assert (await ctx.session.scalars(select(ProjectEpisode.script_text))).one() == expected
    if source == "fast":
        assert "单镜 5–10 秒" in comic._analysis_chat.await_args.kwargs["messages"][0]["content"]
