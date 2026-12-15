"""11-26：原文前面是大段设定、后面才是正文章节时，按章节分集，设定只当背景。

实测「维度囚笼」前 15315 字是小说设定，第一章从 15403 起。大纲给的章节范围对不上时整篇按字数均分，
第 1–6 集分到的全是设定，模型只能回「请补充第1集对应的小说正文」，拆分镜一直失败。
纯文本函数，不打上游、不连库。
"""

from app.services.tasks.handlers.comic import (
    background_chapter_groups,
    chapter_layout,
    chapter_plan_text,
    fit_episodes_to_capacity,
    novel_background,
)
from app.services.tasks.handlers.comic import asset_has_media

_CN = "一二三四五六七八九十"


def _book(chapters: int = 6, fill: int = 1200, preamble: int = 2000) -> str:
    head = "维度囚笼\n\n第一部分　小说核心设定\n" + "设定" * (preamble // 2) + "\n全书共第2000章。\n\n第二部分　正文\n\n"
    body = "".join(
        f"第{_CN[n]}章　标题{n + 1}\n" + "正文。" * (fill // 3) + f"\n（第{_CN[n]}章完）\n\n"
        for n in range(chapters)
    )
    return head + body


def test_layout_skips_outline_mentions_and_chapter_end_lines():
    raw = _book()
    layout = chapter_layout(raw)
    assert [n for n, _a, _b in layout] == [1, 2, 3, 4, 5, 6]
    assert raw[layout[0][1]:].startswith("第一章")
    assert layout[-1][2] == len(raw)


def test_background_is_text_before_first_chapter():
    raw = _book()
    bg = novel_background(raw)
    assert bg.startswith("维度囚笼") and "第一章" not in bg


def test_groups_cover_body_only_and_never_cut_a_chapter():
    raw = _book()
    groups = background_chapter_groups(raw)
    assert groups
    first = chapter_layout(raw)[0][1]
    assert groups[0]["span"][0] == first
    assert groups[-1]["span"][1] == len(raw)
    for a, b in zip(groups, groups[1:]):
        assert a["span"][1] == b["span"][0]
        assert raw[b["span"][0]:].startswith("第")


def test_episodes_get_source_span_and_model_titles_when_counts_match():
    raw = _book()
    groups = background_chapter_groups(raw)
    rows = [{"index": i, "title": f"T{i}", "synopsis": f"S{i}"} for i in range(1, len(groups) + 1)]
    out, touched = fit_episodes_to_capacity(rows, raw)
    assert touched == []
    assert [e["title"] for e in out] == [f"T{i}" for i in range(1, len(groups) + 1)]
    assert all(e["source_span"][0] >= chapter_layout(raw)[0][1] for e in out)
    assert all(e["source"].startswith("第") for e in out)


def test_model_reply_in_outline_script_is_dropped():
    raw = _book()
    groups = background_chapter_groups(raw)
    rows = [{"index": i, "title": f"T{i}", "script": "请补充第1集对应的小说正文，当前材料只有设定。"}
            for i in range(1, len(groups) + 1)]
    out, _ = fit_episodes_to_capacity(rows, raw)
    assert all("script" not in e for e in out)


def test_plan_text_lists_chapter_names():
    raw = _book()
    text = chapter_plan_text(raw, background_chapter_groups(raw))
    assert text.startswith("第1集：第1章《标题1》")


def test_short_preamble_keeps_old_behaviour():
    raw = _book(preamble=200)
    assert background_chapter_groups(raw) == []
    assert novel_background(raw) == ""


def test_asset_has_media_keeps_paid_work():
    class A:
        image_url = looks = ref_urls = audio_url = None
    empty = A()
    assert not asset_has_media(empty)
    for field in ("image_url", "looks", "ref_urls", "audio_url"):
        a = A()
        setattr(a, field, ["x"] if field in ("looks", "ref_urls") else "/static/x")
        assert asset_has_media(a), field
