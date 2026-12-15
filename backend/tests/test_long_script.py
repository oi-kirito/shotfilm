"""长文分析的分块：必须不丢内容（以前是 raw_text[:20000] 直接截断）。"""

from app.services.tasks.handlers.comic import split_text


def test_short_text_is_one_chunk():
    assert split_text("很短的一句话。", 12000, 24) == ["很短的一句话。"]


def test_chunks_join_back_to_original():
    text = "".join(f"第{i}段，主角在雨夜做的第{i}件事。\n" for i in range(1, 3000))
    chunks = split_text(text, 12000, 24)
    assert len(chunks) > 1
    assert "".join(chunks) == text.strip()


def test_merging_keeps_everything_when_too_many_chunks():
    text = "".join(f"第{i}段内容。\n" for i in range(1, 20000))
    chunks = split_text(text, 1000, 5)
    assert len(chunks) == 5
    assert "".join(chunks) == text.strip()


def test_merging_respects_the_cap_when_only_slightly_over():
    """旧实现 step<2 时一块都不合：35 块进、35 块出。这里锁死真的 ≤ max_chunks。"""
    text = "".join(f"第{i}段内容。\n" for i in range(1, 5000))
    chunks = split_text(text, 1000, 24)
    assert len(chunks) == 24
    assert "".join(chunks) == text.strip()
