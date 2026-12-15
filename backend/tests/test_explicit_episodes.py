"""原文显式写了「第1集 / 第2集」时按原文集数切分（一句话生成的短剧本不再被合成一集）。"""

from app.services.tasks.handlers.comic import (
    _episodes_from_markers,
    explicit_episode_starts,
    fit_episodes_to_capacity,
)

SHORT = (
    "雨夜书店\n\n第1集 会写字的日记\n林川在旧书店里翻到一本日记。" + "甲" * 300
    + "\n\n第2集：重逢\n苏晚推门进来，雨水顺着伞尖滴落。" + "乙" * 300
    + "\n正文里又提到第1集的事，不算新的一集。\n## 第三集 真相\n日记上的字自己动了起来。"
)


def test_markers_must_count_up_from_one():
    starts = explicit_episode_starts(SHORT)
    assert len(starts) == 3 and starts[0] == 0
    assert SHORT[starts[1]:].startswith("第2集")
    assert explicit_episode_starts("只有第1集\n正文") == []
    assert explicit_episode_starts("第2集\na\n第3集\nb") == []
    assert len(explicit_episode_starts("【第一集】a\n【第二集】b\nEP3 c")) == 3


def test_model_merging_explicit_episodes_is_split_back():
    merged = [{"index": 1, "title": "合集", "synopsis": "全部内容", "script": "合并稿"}]
    out, touched = fit_episodes_to_capacity(merged, SHORT)
    assert [ep["index"] for ep in out] == [1, 2, 3] and touched == []
    assert [ep["title"] for ep in out] == ["会写字的日记", "重逢", "真相"]
    assert all("script" not in ep for ep in out)  # 合并稿不能当成某一集的剧本


def test_matching_count_keeps_model_metadata_and_short_episodes_are_not_merged():
    rows = [{"index": i, "title": f"T{i}", "synopsis": f"S{i}"} for i in (1, 2, 3)]
    out = _episodes_from_markers(rows, SHORT, explicit_episode_starts(SHORT))
    assert [(ep["title"], ep["synopsis"]) for ep in out] == [("T1", "S1"), ("T2", "S2"), ("T3", "S3")]
    assert all(ep["source"] for ep in out)
