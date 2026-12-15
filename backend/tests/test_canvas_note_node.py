"""11-24：画布注释节点（note）——能保存，不能连线，不参与生成。"""

from __future__ import annotations

import pytest

from app.services import canvas_graph as cg


def _graph(edges=()):
    return {
        "nodes": [
            {"id": "note-1", "type": "note", "position": {"x": 0, "y": 0},
             "data": {"label": "注释", "note_text": "记得换伞的颜色", "note_font_size": 15}},
            {"id": "image-1", "type": "image_generation", "position": {"x": 400, "y": 0}, "data": {}},
        ],
        "edges": list(edges),
        "viewport": {"x": 0, "y": 0, "zoom": 1},
    }


def test_note_node_is_valid_and_passive():
    cg.validate_graph(_graph())
    assert "note" in cg.NODE_TYPES
    assert "note" in cg.PASSIVE_TYPES
    assert "note" not in cg.RUNNABLE_TYPES


@pytest.mark.parametrize("edge", [
    {"id": "e1", "source": "note-1", "target": "image-1"},
    {"id": "e2", "source": "image-1", "target": "note-1"},
])
def test_note_node_cannot_connect(edge):
    with pytest.raises(ValueError):
        cg.validate_graph(_graph([edge]))


def test_note_node_cannot_be_run_target():
    with pytest.raises(ValueError):
        cg.choose_output(_graph(), "note-1")
