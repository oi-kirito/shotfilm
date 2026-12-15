import ast
import pathlib

SRC = pathlib.Path(__file__).resolve().parents[1] / "app" / "services" / "tasks" / "handlers" / "comic.py"


def test_batch_render_expansion_skips_clips_without_prompt():
    """批量出片按顺序提交时，顺带出片的后续 / 中间片段必须已有提示词（不替没写稿的段花钱）。"""
    text = SRC.read_text(encoding="utf-8")
    ast.parse(text)
    i = text.find("Include intervening shots")
    block = text[i:i + 4000]
    assert 'if not str(following.prompt or "").strip():' in block
    assert "f.clip_index not in no_prompt" in block
