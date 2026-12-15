"""项目卡片统计应批量取数，不能再按项目逐个查库。"""

from types import SimpleNamespace

import pytest

from app.api.projects import _comic_cards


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
        [("p1", 5, 4, 3, 2), ("p2", 2, 2, 1, 1)],
        [("p1", 2), ("p2", 1)],
        [("p1", 4, 1), ("p2", 2, 2)],
        [("p1", 2, 1), ("p2", 1, 1)],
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
        "voice_total": 3,
        "voice_ready": 2,
        "fragment_total": 4,
        "fragment_ready": 1,
        "clip_prompt_missing": 1,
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
        [("p1", 2, 2, 0, 0)],
        [("p1", 1)],
        [("p1", 3, 0)],
        [("p1", 5, 2)],
    )
    cards = await _comic_cards(session, [SimpleNamespace(id="p1", config_json={}), SimpleNamespace(id="p2", config_json={})])
    assert session.calls == 4
    assert cards["p1"]["clip_prompt_missing"] == 3
    assert cards["p1"]["progress_step"]["step"] == "prompts"
    # 没有片段的项目是 0，不会变成负数
    assert cards["p2"]["clip_prompt_missing"] == 0
