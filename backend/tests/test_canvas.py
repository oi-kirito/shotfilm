import pytest
from pydantic import ValidationError

from app.api._ser import canvas_out
from app.models import CanvasDocument
from app.schemas import CanvasDocumentIn


def _node(node_id: str, node_type: str = "text") -> dict:
    return {"id": node_id, "type": node_type, "x": 0, "y": 0, "data": {}}


def test_canvas_document_rejects_dangling_edge() -> None:
    with pytest.raises(ValidationError, match="连线必须指向画布里的节点"):
        CanvasDocumentIn(
            nodes=[_node("a")],
            edges=[{"id": "e1", "source": "a", "target": "missing"}],
        )


def test_canvas_document_rejects_duplicate_node_and_self_edge() -> None:
    with pytest.raises(ValidationError, match="节点 id 不能重复"):
        CanvasDocumentIn(nodes=[_node("a"), _node("a")])

    with pytest.raises(ValidationError, match="节点不能连接自己"):
        CanvasDocumentIn(
            nodes=[_node("a")],
            edges=[{"id": "e1", "source": "a", "target": "a"}],
        )


def test_canvas_out_round_trips_graph_and_viewport() -> None:
    row = CanvasDocument(
        id="c1",
        user_id="u1",
        title="测试画布",
        graph_json={"nodes": [_node("a")], "edges": []},
        viewport_json={"x": 12, "y": 24, "zoom": 1.5},
    )

    out = canvas_out(row)

    assert out["id"] == "c1"
    assert out["nodes"][0]["id"] == "a"
    assert out["viewport"] == {"x": 12, "y": 24, "zoom": 1.5}

    empty = canvas_out(None)
    assert empty["id"] is None
    assert empty["nodes"] == []
