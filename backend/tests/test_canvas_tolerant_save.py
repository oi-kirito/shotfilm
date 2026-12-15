"""11-25 q1125：画布保存对旧数据 / 边界值宽容，不让一处坏数据整张画布 422 存不上。"""

import math

import pytest
from pydantic import ValidationError

from app.schemas import CanvasViewportIn, ProjectCanvasIn


@pytest.mark.parametrize("zoom", [0.1, 0.2, 0.25, 2.5])
def test_canvas_save_preserves_overview_and_legacy_zoom(zoom):
    body = ProjectCanvasIn(nodes=[], viewport={"x": 12, "y": -40, "zoom": zoom})
    assert body.model_dump()["viewport"] == {"x": 12, "y": -40, "zoom": zoom}


def test_viewport_zoom_is_clamped_not_rejected():
    assert CanvasViewportIn(zoom=0.01).zoom == 0.1
    assert CanvasViewportIn(zoom=9).zoom == 2.5
    assert CanvasViewportIn(zoom=1.5).zoom == 1.5
    assert CanvasViewportIn(zoom="abc").zoom == 1.0
    assert CanvasViewportIn(x=None, y=float("nan")).model_dump() == {"x": 0.0, "y": 0.0, "zoom": 1.0}


def test_null_position_data_and_viewport_fall_back_to_defaults():
    body = ProjectCanvasIn(
        nodes=[
            {"id": "a", "type": "prompt", "position": None, "data": None},
            {"id": "b", "type": "prompt", "position": {"x": None, "y": math.inf}},
        ],
        edges=[{"id": "e", "source": "a", "target": "b"}],
        viewport=None,
        revision=2,
    )
    assert body.nodes[0].position.x == 0 and body.nodes[0].data == {}
    assert body.nodes[1].position.model_dump() == {"x": 0.0, "y": 0.0}
    assert body.viewport.zoom == 1


def test_large_canvas_over_300_nodes_is_accepted():
    body = ProjectCanvasIn(nodes=[{"id": f"n{i}", "type": "prompt"} for i in range(400)])
    assert len(body.nodes) == 400


def test_real_graph_errors_are_still_rejected():
    with pytest.raises(ValidationError):
        ProjectCanvasIn(
            nodes=[{"id": "a", "type": "prompt"}],
            edges=[{"id": "e", "source": "a", "target": "missing"}],
        )
    with pytest.raises(ValidationError):
        ProjectCanvasIn(nodes=[{"id": "a", "type": "prompt"}, {"id": "a", "type": "prompt"}])
