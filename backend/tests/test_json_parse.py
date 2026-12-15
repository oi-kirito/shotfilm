"""模型 JSON 回复的容错：围栏、前后解释、裸换行、尾逗号。"""

from __future__ import annotations

import pytest

from app.services.tasks.handlers.comic import HandlerError, _loads_json


def test_extracts_json_from_a_fenced_reply_with_prose_around_it():
    text = '结果如下：\n```json\n{"shots": [{"visual_content": "雪夜城门"}]}\n```\n完毕。'
    assert _loads_json(text)["shots"][0]["visual_content"] == "雪夜城门"


def test_allows_unescaped_newlines_inside_strings():
    text = '{"visual_content": "第一行\n第二行"}'
    assert _loads_json(text)["visual_content"] == "第一行\n第二行"


def test_removes_trailing_commas():
    text = '{"shots": [{"visual_content": "门"},], "ok": true,}'
    assert _loads_json(text)["shots"][0]["visual_content"] == "门"


def test_finds_the_first_complete_object_when_preamble_has_braces():
    text = '解释 {不是 JSON}，真正结果：{"ok": true}'
    assert _loads_json(text) == {"ok": True}


def test_empty_or_unparseable_reply_raises_a_clear_error():
    with pytest.raises(HandlerError, match="空内容"):
        _loads_json("")
    with pytest.raises(HandlerError, match="不是合法 JSON"):
        _loads_json("这不是 JSON")
