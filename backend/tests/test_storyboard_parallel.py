"""11-24 提速：分段拆镜按场次并行、production_group 本地重排（省一轮重拆）。"""
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from app.services.tasks.handlers import comic


def test_normalize_production_groups_renumbers_monotonic():
    shots = [{"production_group": 5}, {"production_group": 5}, {"production_group": 7}, {"production_group": "7"}]
    comic._normalize_production_groups(shots)
    assert [s["production_group"] for s in shots] == [1, 1, 2, 2]


def test_normalize_production_groups_leaves_bad_numbering_for_validation():
    shots = [{"production_group": 2}, {"production_group": 1}]
    comic._normalize_production_groups(shots)
    assert [s["production_group"] for s in shots] == [2, 1]
    missing = [{"production_group": 1}, {}]
    comic._normalize_production_groups(missing)
    assert missing == [{"production_group": 1}, {}]


def test_scene_heading_detection():
    for line in ("1-1 财务室｜日｜内", "场景1（值房）", "场景：老宅客厅", "【场景：书店 / 夜】", "第三场 雨夜",
                 "内景 书店", "苍风岭｜夜"):
        assert comic._starts_new_scene(line + "\n△ 动作"), line
    for line in ("△ 她把信封压在签领单上。", "周雯：这张是我签的。", "她走进场景中央。"):
        assert not comic._starts_new_scene(line), line


def test_batch_chains_split_on_scene_headings():
    batches = [("1-1 财务室｜日｜内\n△ 甲", "d"), ("△ 乙", "d"), ("1-2 走廊｜夜｜内\n△ 丙", "d"), ("△ 丁", "d")]
    assert comic._storyboard_batch_chains(batches) == [[0, 1], [2, 3]]
    assert comic._storyboard_batch_chains([("△ 甲", "d"), ("△ 乙", "d")]) == [[0, 1]]


@pytest.mark.asyncio
async def test_storyboard_runs_scenes_in_parallel_and_keeps_in_scene_continuity(monkeypatch):
    from sqlalchemy import select
    from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
    from app.models import Base, Project, ProjectEpisode, ProjectFragment

    paragraphs = [
        "1-1 财务室｜日｜内\n" + "△ 她检查签领单上的姓名与日期。" * 10,
        "△ 她把信封压在签领单上。" * 10,
        "1-2 走廊｜夜｜内\n" + "△ 他推门走进昏暗的走廊。" * 10,
    ]
    calls = []

    async def chat(*_args, **kwargs):
        user = kwargs["messages"][1]["content"]
        calls.append(user)
        if "本次只规划整集" in kwargs["messages"][0]["content"]:
            return SimpleNamespace(text=json.dumps({"groups": [
                {"start": 1, "end": 1, "direction": "检查签领单"},
                {"start": 2, "end": 2, "direction": "信封留在桌面"},
                {"start": 3, "end": 3, "direction": "换场到走廊"},
            ]}))
        index = next(i for i in range(3) if f"当前段 {i + 1}/3" in user)
        return SimpleNamespace(text=json.dumps({"shots": [{
            "body": paragraphs[index], "group": 1, "duration": 8,
            "frame_prompt": "3D画风，中景", "video_prompt": f"第{index + 1}段结束态：信封留在桌面",
        }]}))

    monkeypatch.setattr(comic, "pick_model", AsyncMock(return_value=SimpleNamespace(
        provider_key="text", upstream_model="planner")))
    monkeypatch.setattr(comic, "get_ark_client", lambda _key: object())
    monkeypatch.setattr(comic, "ark_chat", chat)
    engine = create_async_engine("sqlite+aiosqlite://")
    try:
        async with engine.begin() as connection:
            await connection.run_sync(Base.metadata.create_all)
        async with async_sessionmaker(engine, expire_on_commit=False)() as session:
            project = Project(id="p", user_id="u", title="测试", prod_style="3d", config_json={"style_prompt": "3D半写实动画"})
            episode = ProjectEpisode(id="e", project_id="p", script_text="\n\n".join(paragraphs))
            session.add_all([project, episode])
            await session.flush()
            ctx = SimpleNamespace(session=session, task=SimpleNamespace(user_id="u"), param=lambda *_args: None)
            saved, _issues = await comic.split_episode_shots(session, project, episode, ctx)
            assert saved == 3
            batch_calls = {i: next(c for c in calls if f"当前段 {i + 1}/3" in c) for i in range(3)}
            # 同场第 2 段拿到第 1 段的实际结束状态；新场次第 3 段不依赖上一段
            assert "上一批实际结束状态" in batch_calls[1] and "第1段结束态" in batch_calls[1]
            assert "上一批实际结束状态" not in batch_calls[2]
            assert "production_group" not in batch_calls[1].split("上一批实际结束状态", 1)[1]
            fragments = (await session.execute(select(ProjectFragment).order_by(ProjectFragment.index))).scalars().all()
            assert len(fragments) == 3
    finally:
        await engine.dispose()
