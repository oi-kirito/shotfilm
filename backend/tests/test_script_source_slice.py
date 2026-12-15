"""两阶段剧本分析：逐集写剧本时从原文取料。

一个片段/一集 = 一次生成；拆集不再一次性吐全部分集，所以每集要能从原文里定位到
**属于自己的那一段**。取料的硬要求（见 episode_bounds）：

    每集拿到的是原文，彼此不重叠，拼起来正好是全文。

以前是「每集各自算：起点 + 一个字数窗口」，算不出边界时会一路吃到结尾 —— 实测
12 集的项目里第 7 集一口气拿到 8.7 万字（后面 5 集的正文全在里面），而前面几集
各自只有 5 千到 1.4 万字。现在整篇一起算边界，定位不可靠就整体按集数均分。
"""

from app.services.tasks.handlers.comic import _episode_start, _to_int, episode_bounds

RAW = (
    "第1章 起点\n" + "甲" * 100 + "\n"
    "第2章 出发\n" + "乙" * 100 + "\n"
    "第3章 转折\n" + "丙" * 100 + "\n"
    "第4章 结局\n" + "丁" * 100
)


def _infos(*hints: str) -> dict[int, dict]:
    return {i: {"source": h} for i, h in enumerate(hints, start=1)}


def _slices(raw: str, *hints: str) -> list[str]:
    infos = _infos(*hints)
    bounds = episode_bounds(raw, infos, list(infos))
    return [raw[begin:stop] for begin, stop in (bounds[i] for i in infos)]


def test_chapter_range_goes_up_to_the_next_episode():
    first, last = _slices(RAW, "1-2", "3-4")
    assert "第1章" in first and "第2章" in first
    assert "第3章" not in first
    assert "第3章" in last and "第4章" in last


def test_single_chapter_stops_at_the_next_episode():
    first, _last = _slices(RAW, "2", "3")
    assert first.startswith("第2章")
    assert "第3章" not in first


def test_zero_padded_chapter_numbers():
    raw = "第001章 起\n" + "甲" * 50 + "\n第020章 承\n" + "乙" * 50
    first, second = _slices(raw, "1-20", "20")
    assert first.startswith("第001章") and second.startswith("第020章")


# 中文章节号（第一章 / 第十二章）也必须能定位 —— 只认阿拉伯数字时整批失败。
_CN_RAW = (
    "第一章 起\n" + "甲" * 50 + "\n"
    "第二章 承\n" + "乙" * 50 + "\n"
    "第三章 转\n" + "丙" * 50
)


def test_chinese_chapter_range_slices_to_next_episode():
    first, second = _slices(_CN_RAW, "第一章-第二章", "第三章")
    assert "第一章" in first and "第二章" in first
    assert "第三章" not in first
    assert second.startswith("第三章")


def test_section_and_act_headings_are_supported():
    raw = "第一节 起\n" + "甲" * 50 + "\n第二节 承\n" + "乙" * 50
    first, second = _slices(raw, "第一节-第二节", "第二节")
    assert first.startswith("第一节") and "第二节" not in first
    assert second.startswith("第二节")


def test_english_chapter_headings_are_supported():
    raw = "Chapter 1 Start\n" + "aaa " * 20 + "\nChapter 2 Next\n" + "bbb " * 20
    first, second = _slices(raw, "Chapter 1", "Chapter 2")
    assert first.startswith("Chapter 1")
    assert "Chapter 2" not in first
    assert second.startswith("Chapter 2")


def test_to_int_handles_chinese_and_arabic():
    assert _to_int("一") == 1
    assert _to_int("十") == 10
    assert _to_int("十二") == 12
    assert _to_int("二十") == 20
    assert _to_int("一百零三") == 103
    assert _to_int("001") == 1
    assert _to_int("X") is None


# 不写章节号的稿子：按「本集开头原文引文」定位。
_NO_HEADING = (
    "早上七点，城市刚刚醒来。" + "甲" * 80 + "\n"
    "中午，雨停了。" + "乙" * 80
)


def test_quote_locator_finds_original_text_without_headings():
    first, second = _slices(_NO_HEADING, "早上七点，城市刚刚醒来。", "中午，雨停了。")
    assert first.startswith("早上七点")
    assert "中午，雨停了" not in first
    assert second.startswith("中午，雨停了")


def test_episode_start_returns_minus_one_when_nothing_matches():
    assert _episode_start(RAW, "开头到一半") == -1  # 太短，不给定位
    assert _episode_start("一整段没有章节号的原文。", "1-3") == -1  # 没有章节号
    assert _episode_start("提前写好的正文。", "") == -1


# 一章被大纲拆成两集（第X章前半 / 后半）时两集定位到同一个起点：
# 这时候要整体均分，不能退化成「前半那一集把后面几集全吃了」。
# 这时候要整体近似均分，而且边界要落在自然句末，不能切在字词中间。
def test_same_start_as_next_episode_falls_back_to_natural_boundary():
    raw = (
        "第一章 起\n" + "甲" * 80 + "。\n"
        "第二章 承\n" + "乙" * 80 + "。\n"
        "第三章 转\n" + "丙" * 80 + "。\n"
    )
    first, second = _slices(raw, "第一章（前半）", "第一章（后半）")
    assert "".join([first, second]) == raw
    assert first.endswith("。\n")
    assert second.endswith("。\n")


def test_missing_sources_split_on_sentence_boundaries():
    raw = "".join(f"{'甲乙丙丁戊己'[i] * 28}。\n" for i in range(6))
    infos = {1: {}, 2: {}, 3: {}}
    bounds = episode_bounds(raw, infos, list(infos))
    parts = [raw[begin:stop] for begin, stop in (bounds[i] for i in infos)]
    assert "".join(parts) == raw
    assert all(part.endswith("。\n") for part in parts)


def test_slices_cover_the_whole_text_without_overlap():
    raw = (
        "第一章\n" + "甲" * 100 + "\n"
        "第二章\n" + "乙" * 100 + "\n"
        "第三章\n" + "丙" * 100 + "\n"
        "第四章\n" + "丁" * 100
    )
    infos = {1: {"source": "1-2"}, 2: {"source": "3"}, 3: {"source": "4"}}
    bounds = episode_bounds(raw, infos, [1, 2, 3])
    assert "".join(raw[b:e] for b, e in (bounds[i] for i in infos)) == raw
    assert all(bounds[i][0] < bounds[i][1] for i in infos)


def test_no_episodes_or_no_text_gives_no_bounds():
    assert episode_bounds("", {1: {"source": "1"}}, [1]) == {}
    assert episode_bounds(RAW, {}, []) == {}
