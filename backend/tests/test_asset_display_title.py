"""资产库成片的展示标题：「片段 1」→「第 2 集 · 片段 1」（原 title 不动，批量取集号）。"""

import pytest

from app.api.assets import clip_display_title, with_display_titles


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


def _a(title, **params):
    return {"id": title, "title": title, "source_params": params}


def test_clip_title_gets_episode_number():
    clips = {"c1": (2, 1)}
    assert clip_display_title(_a("片段 1", clip_id="c1"), clips, {}) == "第 2 集 · 片段 1"
    assert clip_display_title(_a("镜 3", fragment_id="f3"), {}, {"f3": (1, 3)}) == "第 1 集 · 镜 3"


def test_renamed_or_unknown_assets_keep_their_title():
    clips = {"c1": (2, 1)}
    # 用户改过名：不覆盖
    assert clip_display_title(_a("我的成片", clip_id="c1"), clips, {}) is None
    # 片段已删除 / 普通素材：没有展示标题，前端回落到 title
    assert clip_display_title(_a("片段 1", clip_id="gone"), clips, {}) is None
    assert clip_display_title(_a("一张图"), clips, {}) is None
    assert clip_display_title({"title": "片段 1", "source_params": None}, clips, {}) is None


def test_episode_export_title():
    a = _a("", source="episode_export", episode_index=3)
    assert clip_display_title(a, {}, {}) == "第 3 集 · 整集导出"


@pytest.mark.asyncio
async def test_batch_lookup_uses_at_most_two_queries():
    items = [
        _a("片段 1", clip_id="c1"),
        _a("片段 2", clip_id="c2"),
        _a("片段 1", clip_id="c9"),
        _a("镜 1", fragment_id="f1"),
        _a("图"),
    ]
    session = _Session([("c1", 1, 1), ("c2", 1, 2), ("c9", 2, 1)], [("f1", 3, 1)])
    out = await with_display_titles(session, items)
    assert session.calls == 2
    assert [o["display_title"] for o in out] == [
        "第 1 集 · 片段 1", "第 1 集 · 片段 2", "第 2 集 · 片段 1", "第 3 集 · 镜 1", None,
    ]
    assert out[0]["title"] == "片段 1"


@pytest.mark.asyncio
async def test_no_clip_assets_no_queries():
    session = _Session()
    out = await with_display_titles(session, [_a("图")])
    assert session.calls == 0 and out[0]["display_title"] is None
