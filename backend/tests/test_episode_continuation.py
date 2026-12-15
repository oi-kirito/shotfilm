"""分批导入长篇（/episodes/parse）用到的纯函数：前文上下文、新素材去重。"""

from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.api.projects import _clean_new_assets, _continuation_context, append_episode_batch
from app.models import Base, Project, ProjectEpisode
from app.schemas import EpisodeBatchCreateIn


def test_clean_new_assets_drops_existing_invalid_and_duplicates():
    existing = [("character", "林川"), ("scene", "旧书店")]
    rows = [
        {"kind": "character", "name": "林 川"},  # 和已有角色同名（忽略空格）
        {"kind": "character", "name": "老周", "description": "店主"},
        {"kind": "Character", "name": "老周"},  # 自身重复
        {"kind": "monster", "name": "x"},  # 类型不对
        {"kind": "prop", "name": "日记"},
        "bad",
        {"kind": "scene", "name": ""},
    ]
    assert _clean_new_assets(rows, existing) == [
        {"kind": "character", "name": "老周", "description": "店主"},
        {"kind": "prop", "name": "日记", "description": ""},
    ]
    assert _clean_new_assets(None, existing) == []


def test_continuation_context_carries_story_characters_assets_and_last_tail():
    script = {
        "summary": {"one_sentence_story": "失业青年捡到会预言的日记"},
        "characters": [{"name": "林川", "role": "主角", "bio": "青年"}, {"role": "无名"}],
        "episodes": [
            {"index": 1, "title": "雨夜书店", "script_text": "开头" + "中" * 2000 + "结尾"},
        ],
    }
    ctx = _continuation_context(script, [("character", "林川"), ("scene", "旧书店")])
    assert ctx["一句话故事"] == "失业青年捡到会预言的日记"
    assert ctx["人物小传"] == [{"姓名": "林川", "定位": "主角", "设定": "青年"}]
    assert ctx["已有素材"]["角色"] == ["林川"] and ctx["已有素材"]["场景"] == ["旧书店"]
    assert ctx["已导入集数"] == 1
    assert ctx["上一集"]["集号"] == 1 and ctx["上一集"]["结尾"].endswith("结尾")
    assert len(ctx["上一集"]["结尾"]) == 1200


def test_continuation_context_empty_project():
    assert _continuation_context({}, []) == {}


@pytest.mark.asyncio
async def test_append_commits_import_history_with_episodes():
    engine = create_async_engine("sqlite+aiosqlite://")
    sessions = async_sessionmaker(engine, expire_on_commit=False)
    user = SimpleNamespace(id="u")
    previous = {"label": "旧记录"}

    def batch(last_id, *titles):
        return EpisodeBatchCreateIn.model_validate({
            "last_episode_id": last_id,
            "episodes": [{"title": title, "script_text": "正文"} for title in titles],
            "import_part": {"label": titles[0], "chars": 12, "head": "章节开头", "chapters": []},
        })

    try:
        async with engine.begin() as connection:
            await connection.run_sync(Base.metadata.create_all)
        async with sessions.begin() as session:
            session.add(Project(id="p", user_id="u", config_json={"stage": "script", "import_parts": [previous]}))
        async with sessions.begin() as session:
            first = await append_episode_batch("p", batch(None, "来信", "渡口"), user, session)
            assert first["import_parts"][0] == previous
            assert first["import_parts"][-1]["from"] == 1
            assert first["import_parts"][-1]["to"] == 2
        last_id = first["episodes"][-1]["id"]
        with pytest.raises(HTTPException) as conflict:
            async with sessions.begin() as session:
                await append_episode_batch("p", batch(None, "过期重试"), user, session)
        assert conflict.value.status_code == 409
        async with sessions() as session:
            await append_episode_batch("p", batch(last_id, "中断"), user, session)
            await session.rollback()
        async with sessions.begin() as session:
            second = await append_episode_batch("p", batch(last_id, "重逢"), user, session)
        async with sessions() as session:
            config = (await session.get(Project, "p")).config_json
            assert config["stage"] == "script"
            assert config["import_parts"] == second["import_parts"]
            assert [part["label"] for part in config["import_parts"]] == ["旧记录", "来信", "重逢"]
            assert config["import_parts"][-1]["from"] == config["import_parts"][-1]["to"] == 3
            titles = await session.scalars(select(ProjectEpisode.title).order_by(ProjectEpisode.index))
            assert list(titles) == ["来信", "渡口", "重逢"]
        async with sessions.begin() as session:
            legacy = EpisodeBatchCreateIn(
                last_episode_id=second["episodes"][-1]["id"],
                episodes=[{"title": "旧客户端", "script_text": "正文"}],
            )
            result = await append_episode_batch("p", legacy, user, session)
            assert result.keys() == {"episodes"}
            assert result["episodes"][0]["index"] == 4
            assert (await session.get(Project, "p")).config_json == config
    finally:
        await engine.dispose()
