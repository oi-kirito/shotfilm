"""项目卡片统计应批量取数，不能再按项目逐个查库。"""

from datetime import datetime, timezone
from types import SimpleNamespace

import pytest
import pytest_asyncio
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.api.projects import _comic_cards, list_projects
from app.models import Project, ProjectAsset, ProjectClip
from app.models.base import Base


class _Result:
    def __init__(self, rows):
        self._rows = rows

    def all(self):
        return self._rows


class _Session:
    def __init__(self, *result_sets):
        self._result_sets = list(result_sets)
        self.calls = 0

    async def execute(self, _stmt):
        rows = self._result_sets[self.calls]
        self.calls += 1
        return _Result(rows)


@pytest.mark.asyncio
async def test_comic_cards_use_fixed_queries_for_all_projects():
    session = _Session(
        [("p1", 5, 4, 3, 2, 0), ("p2", 2, 2, 1, 1, 0)],
        [("p1", 2), ("p2", 1)],
        [("p1", 4, 1), ("p2", 2, 2)],
        [("p1", 2, 1, 1), ("p2", 1, 1, 0)],
    )
    projects = [
        SimpleNamespace(id="p1", config_json={"stage": "video"}),
        SimpleNamespace(id="p2", config_json={"stage": "done"}),
    ]

    cards = await _comic_cards(session, projects)

    assert session.calls == 4
    assert cards["p1"] == {
        "episode_count": 2,
        "asset_total": 5,
        "asset_ready": 4,
        "asset_image_missing": 0,
        "voice_total": 3,
        "voice_ready": 2,
        "fragment_total": 4,
        "fragment_ready": 1,
        "clip_prompt_missing": 1,
        "clip_prompt_stale": 1,
        "progress": 42,
        # 阶段按实际进度算：素材图还差 1 张 → 素材设定；上次停在哪一步单独放 last_stage
        "stage": "assets",
        "progress_step": {"stage": "assets", "step": "assets", "label": "素材设定中"},
        "last_stage": "video",
    }
    assert cards["p2"]["progress"] == 100
    assert cards["p2"]["stage"] == "video"
    assert cards["p2"]["progress_step"]["step"] == "done"


@pytest.mark.asyncio
async def test_comic_cards_count_clips_without_prompt_in_same_queries():
    """「N 个片段没写提示词」来自片段聚合那一次查询（总数 - 有提示词的数），不另外查库。"""
    session = _Session(
        [("p1", 2, 2, 0, 0, 0)],
        [("p1", 1)],
        [("p1", 3, 0)],
        [("p1", 5, 2, 1)],
    )
    cards = await _comic_cards(session, [SimpleNamespace(id="p1", config_json={}), SimpleNamespace(id="p2", config_json={})])
    assert session.calls == 4
    assert cards["p1"]["clip_prompt_missing"] == 3
    assert cards["p1"]["clip_prompt_stale"] == 1
    assert cards["p1"]["progress_step"]["step"] == "prompts"
    # 没有片段的项目是 0，不会变成负数
    assert cards["p2"]["clip_prompt_missing"] == 0
    assert cards["p2"]["clip_prompt_stale"] == cards["p2"]["asset_image_missing"] == 0


@pytest_asyncio.fixture
async def card_session():
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    try:
        async with engine.begin() as connection:
            await connection.run_sync(Base.metadata.create_all)
        async with async_sessionmaker(engine, expire_on_commit=False)() as session:
            yield session
    finally:
        await engine.dispose()


@pytest.mark.asyncio
async def test_card_distinguishes_missing_images_and_outdated_drafts(card_session):
    project = Project(id="p", user_id="u")
    card_session.add(project)
    card_session.add_all([
        ProjectAsset(project_id="p", status=status, image_url=url)
        for status, url in [
            ("pending", "/old.png"), ("generating", "/old2.png"), ("failed", "/old3.png"),
            ("ready", "/new.png"), ("ready", None), ("pending", ""), ("failed", " \n\t"),
        ]
    ])
    card_session.add_all([
        ProjectClip(project_id="p", episode_id="e", index=index, prompt=prompt, prompt_stale=stale)
        for index, (prompt, stale) in enumerate([
            ("已写", False), ("旧稿", True), (None, True), ("", False), (" \n　\t", True),
        ], 1)
    ])
    await card_session.commit()
    card = (await _comic_cards(card_session, [project]))["p"]
    assert (card["asset_total"], card["asset_ready"], card["asset_image_missing"]) == (7, 2, 3)
    # 老字段含待更新的旧稿。空白提示词即使误置了过期标记，也不能算有旧稿。
    assert (card["clip_prompt_missing"], card["clip_prompt_stale"]) == (4, 1)


@pytest.mark.asyncio
async def test_project_pages_use_id_to_break_updated_at_ties(card_session):
    same = datetime(2026, 10, 10, tzinfo=timezone.utc)
    card_session.add_all([Project(id=key, user_id="u", updated_at=same) for key in ("a", "c", "b")])
    card_session.add(Project(id="d", user_id="u", updated_at=same.replace(day=9)))
    await card_session.commit()
    pages = [await list_projects(SimpleNamespace(id="u"), card_session, limit=2, offset=offset)
             for offset in (0, 2)]
    assert [p["total"] for p in pages] == [4, 4]
    assert [item["id"] for page in pages for item in page["items"]] == ["c", "b", "a", "d"]
    assert pages[0]["items"][0]["comic_card"]["asset_image_missing"] == 0
