"""项目卡片「已配音 / 已出片」口径（11-23 全流程实测 + 剧本工作台 QA 反馈）。

1. fragment_ready 只认成片：ProjectFragment.status == "ready" 只是分镜文字就绪，
   以前被算成已出片，「下一步」显示「1 个分镜未出片」，实际是 4 个。
2. voice_ready：audio_status == "ready"、audio_url 非空、voice_key 非空三者满足其一就算。
3. /fragments 返回的 clips 也带 render_version_count，和 list_clips 同一口径。
"""

from types import SimpleNamespace

import pytest
from sqlalchemy.dialects import sqlite

from app.api.projects import (
    _attach_render_version_counts,
    _comic_cards,
    render_version_count,
    story_order_clip_mapping,
)


class _Result:
    def __init__(self, rows):
        self._rows = rows

    def all(self):
        return self._rows


class _Session:
    def __init__(self, *result_sets):
        self._result_sets = list(result_sets)
        self.stmts = []

    async def execute(self, stmt):
        self.stmts.append(stmt)
        rows = self._result_sets[len(self.stmts) - 1]
        return _Result(rows)


def _sql(stmt) -> str:
    return str(stmt.compile(dialect=sqlite.dialect(), compile_kwargs={"literal_binds": True})).lower()


@pytest.mark.asyncio
async def test_comic_cards_ready_rules_in_sql():
    session = _Session(
        [("p1", 5, 1, 2, 2, 3)],
        [("p1", 1)],
        [("p1", 4, 0)],
        [("p1", 2, 2, 0)],
    )
    cards = await _comic_cards(session, [SimpleNamespace(id="p1", config_json={})])
    assert cards["p1"]["voice_ready"] == 2
    assert cards["p1"]["fragment_ready"] == 0

    asset_sql = _sql(session.stmts[0])
    assert "audio_status = 'ready'" in asset_sql
    assert "audio_url" in asset_sql
    assert "voice_key" in asset_sql

    fragment_sql = _sql(session.stmts[2])
    # 不能再把分镜文字就绪当成出片
    assert "project_fragments.status = 'ready'" not in fragment_sql
    assert "video_status = 'ready'" in fragment_sql
    # 没挂片段的旧分镜按自身成片算，并排除过期
    assert "project_fragments.video_url" in fragment_sql
    assert "project_fragments.status != 'stale'" in fragment_sql


def test_render_version_count():
    assert render_version_count(0, {}) == 0
    assert render_version_count(0, {"video_url": "/static/a.mp4"}) == 1
    assert render_version_count(2, {"video_url": "/static/a.mp4"}) == 3
    assert render_version_count(None, {"video_url": None}) == 0


@pytest.mark.asyncio
async def test_attach_render_version_counts():
    session = _Session([("c1", 2)])
    items = [{"id": "c1", "video_url": "/v.mp4"}, {"id": "c2", "video_url": None}, "x"]
    await _attach_render_version_counts(session, "p1", items)
    assert items[0]["render_version_count"] == 3
    assert items[1]["render_version_count"] == 0
    # 空列表不查库
    empty = _Session()
    await _attach_render_version_counts(empty, "p1", [])
    assert empty.stmts == []


def test_story_order_clip_mapping():
    """拆分片段后片段号按剧情（镜号）顺序重排成 1..N。

    11-23 实测：镜 1/2/3/4 拆开后被编成片段 4/2/5/3。
    """
    assert story_order_clip_mapping([4, 2, 5, 3]) == {4: 1, 2: 2, 5: 3, 3: 4}
    # 拆开中间的片段，新号追加在末尾 → 重排回原位置
    assert story_order_clip_mapping([1, 1, 3, 3, 0, 2]) == {1: 1, 3: 2, 2: 3}
    # 本来有序就不动
    assert story_order_clip_mapping([1, 2, 3]) == {1: 1, 2: 2, 3: 3}
    assert story_order_clip_mapping([0, 0]) == {}
    assert story_order_clip_mapping([5, 5, None, 7]) == {5: 1, 7: 2}
