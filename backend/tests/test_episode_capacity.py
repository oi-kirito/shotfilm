"""分集按容量切：某一集取材超过上限就按原文位置拆成多集。

纯文本函数，不打上游、不连库。背景：实测模型会把 4 章塞进一集，写出来
12670 字剧本 / 135 行 / 56 个动作行，成片镜头怎么压都压不进合理镜头量。
"""

from app.services.tasks.handlers.comic import (
    _EPISODE_SOURCE_MAX,
    episode_bounds,
    fit_episodes_to_capacity,
)


def _novel(chapters: int, fill: int = 1000) -> str:
    return "".join(
        f"第{n}章 标题{n}\n" + ("内容内容" * (fill // 4)) + "\n"
        for n in ("一", "二", "三", "四", "五", "六")[:chapters]
    )


def test_overlong_episode_gets_split_and_renumbered():
    raw = _novel(4)  # 4 章 ≈ 4000 字
    episodes = [
        {"index": 1, "title": "第一集", "synopsis": "开头", "source": "第一章至第四章"}
    ]
    out, touched = fit_episodes_to_capacity(episodes, raw)
    assert touched == [1]
    assert len(out) == 2  # 4000 字 ÷ 3000 上限 → 2 集
    assert [e["index"] for e in out] == [1, 2]
    assert out[0]["title"] == "第一集（上）"
    assert out[1]["title"] == "第一集（下）"
    assert all(e.get("source") for e in out)


def test_each_split_part_is_within_the_budget():
    raw = _novel(6)  # 6 章 ≈ 6000 字
    episodes = [
        {"index": 1, "title": "第一集", "synopsis": "开头", "source": "第一章至第六章"}
    ]
    out, _ = fit_episodes_to_capacity(episodes, raw)
    assert len(out) >= 2
    by = {int(e["index"]): e for e in out}
    bounds = episode_bounds(raw, by, list(by))
    for idx in by:
        start, stop = bounds[idx]
        assert stop - start <= _EPISODE_SOURCE_MAX * 1.5, (idx, stop - start)


def test_episode_within_budget_is_left_alone():
    # ep1 = 1-2 章（约 2000 字）、ep2 = 3-4 章（约 2000 字），都在区间内
    raw = _novel(4)
    episodes = [
        {"index": 1, "title": "第一集", "synopsis": "", "source": "第一章至第二章"},
        {"index": 2, "title": "第二集", "synopsis": "", "source": "第三章至第四章"},
    ]
    out, touched = fit_episodes_to_capacity(episodes, raw)
    assert touched == []
    assert out == episodes


def test_split_keeps_every_business_field():
    raw = _novel(4)
    episodes = [
        {
            "index": 1,
            "title": "第一集",
            "synopsis": "陈磊醒来",
            "source": "第一章至第四章",
            "vendor_field": "保留",
        }
    ]
    out, _ = fit_episodes_to_capacity(episodes, raw)
    assert all(e["vendor_field"] == "保留" for e in out)
    assert all("陈磊醒来" in e["synopsis"] for e in out)
def test_imported_screenplay_keeps_episode_boundaries_and_dialogue():
    from app.services.tasks.handlers.comic import _imported_screenplay_episodes

    source = (
        "# 标题\n\n## 人物与固定场景\n设定\n\n"
        "## 第 1 集｜旧案\n\n### 1-1　办公室｜日｜内\n"
        "周雯打开信封。\n**周雯**：这张是我签的。\n\n---\n\n"
        "## 第 2 集｜线索\n\n### 2-1　走廊｜夜｜内\n"
        "周建国关门。\n**周建国**：吃了再说。"
    )
    assert _imported_screenplay_episodes(source) == [
        {"index": 1, "title": "旧案", "script": "1-1　办公室｜日｜内\n周雯打开信封。\n周雯：这张是我签的。"},
        {"index": 2, "title": "线索", "script": "2-1　走廊｜夜｜内\n周建国关门。\n周建国：吃了再说。"},
    ]
    assert _imported_screenplay_episodes(source.replace("第 2 集", "第 3 集")) == []
