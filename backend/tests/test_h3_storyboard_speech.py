import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.models import Base, Project, ProjectEpisode, ProjectFragment
from app.services.tasks.handlers import comic


PREFIX = "林逸（轻声）："
FIRST = "一二三四五六七八九十" * 2
SECOND = "甲乙丙丁戊己庚辛壬癸" * 2
LINE = PREFIX + FIRST + "，" + SECOND + "。"


@pytest.mark.asyncio
@pytest.mark.parametrize("batched", [False, True])
async def test_h3_long_dialogue_gets_a_budget_and_warns_without_retry(monkeypatch, batched):
    def response(durations, bodies):
        shots = [
            {"production_group": 1, "duration": duration, "body": body,
             "frame_prompt": "门前中景", "video_prompt": "缓慢推进"}
            for duration, body in zip(durations, bodies)
        ]
        return SimpleNamespace(text=json.dumps({"shots": shots}))

    if batched:
        # 两段各含一句长对白，同组连续两镜讲完。整集预算不能混进单段。
        actions = ["△ 老人转身。", "△ 他打开门。"]
        script = "\n\n".join(["\n".join([LINE, *actions])] * 2)
        bodies = [PREFIX + FIRST + "，", PREFIX + SECOND + "。", *actions]
        monkeypatch.setattr(comic, "_storyboard_needs_plan", lambda *args, **kwargs: True)
        plan = SimpleNamespace(text=json.dumps({"groups": [
            {"start": i, "end": i, "direction": "老人开门"} for i in (1, 2)
        ]}))
        split = response((5, 5, 2, 3), bodies)
        chat = AsyncMock(side_effect=[plan, split, split])
    else:
        bodies = [LINE, "△ 老人转身。", "△ 他走向门口。", "△ 他打开门。"]
        script = "\n".join(bodies)
        chat = AsyncMock(return_value=response((3.5, 3.5, 4, 4), bodies))
    monkeypatch.setattr(comic, "pick_model", AsyncMock(return_value=SimpleNamespace(
        provider_key="text", upstream_model="planner")))
    monkeypatch.setattr(comic, "resolve_model_entry", AsyncMock(return_value=SimpleNamespace(
        upstream_model="minimax-h3-720p", provider_key="qy", capabilities={})))
    monkeypatch.setattr("app.services.model_catalog.resolve", comic.resolve_model_entry)
    monkeypatch.setattr(comic, "get_ark_client", lambda _key: object())
    monkeypatch.setattr(comic, "ark_chat", chat)
    engine = create_async_engine("sqlite+aiosqlite://")
    try:
        async with engine.begin() as connection:
            await connection.run_sync(Base.metadata.create_all)
        async with async_sessionmaker(engine, expire_on_commit=False)() as session:
            project = Project(id="p", user_id="u", config_json={"video_model": "qy:minimax-h3-720p"})
            episode = ProjectEpisode(id="e", project_id="p", script_text=script)
            session.add_all([project, episode])
            await session.flush()
            ctx = SimpleNamespace(session=session, task=SimpleNamespace(user_id="u"), param=lambda *_args: None)
            result = await comic.split_episode_shots(session, project, episode, ctx)
            assert result == ((8, []) if batched else (4, ["镜头1"]))
            prompts = [call.kwargs["messages"][1]["content"] for call in chat.await_args_list]
            if batched:
                assert "建议 2 组" in prompts.pop(0)
            assert len(prompts) == (2 if batched else 1)
            for prompt in prompts:
                assert "建议 1 组" in prompt and "40 字" in prompt and "10 秒" in prompt and "至少 2 镜" in prompt
            saved = (await session.scalars(select(ProjectFragment.body).order_by(ProjectFragment.index))).all()
            assert saved == bodies * len(prompts)
    finally:
        await engine.dispose()


def test_h3_plans_dialogue_in_order_without_splitting_sentences_between_groups():
    line = "林逸：" + "一二三四五六七八九十" * 3 + "。"
    # 每句 7.5 秒，两句刚好装入一组。旁白、心声与动作都不占角色口型预算。
    assert "建议 2 组" in comic._h3_dialogue_budget("\n".join([line] * 3), 15)
    assert "建议 1 组" in comic._h3_dialogue_budget("\n".join([line] * 2), 15)
    assert comic._h3_dialogue_budget("旁白：路上只有一辆车。\n林逸（内心）：谁来了？\n△ 他抬头。", 15) == ""
    short = comic._h3_dialogue_budget(LINE, 5)
    assert "建议 1 组" in short and "完整句" in short


def test_h3_plans_a_separate_close_up_before_switching_speakers():
    budget = comic._h3_dialogue_budget("小平头（算计）：一人两万四千五。\n麻子脸：行，成交。", 15)
    assert "换人就切镜" in budget and "3 秒约 9 字" in budget and "5 秒约 18 字" in budget


def test_h3_budgets_numbers_and_english_in_spoken_lines_only():
    text = ("台词（林逸）：Please call me back at 13900009765.\n小夏：收到。"
            "\n小夏（OS）：Another long secret stays inside my head.\n火车广播：Train 1234.")
    budget = comic._h3_dialogue_budget(text, 6)
    assert "建议 2 组" in budget
    assert "林逸，共 11 字、5 词，约需 5.5 秒" in budget
    assert "仅计中文" not in budget
    assert "小夏" not in budget and "广播" not in budget
    assert "建议 1 组" in comic._h3_dialogue_budget("林逸：I'm home. Are you here?", 4)
    assert "共 2 词，约需 2 秒" in comic._h3_dialogue_budget("林逸：I'm home.", 5)
