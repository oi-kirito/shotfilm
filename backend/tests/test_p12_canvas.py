"""打磨 12（画布）：自动保存的精简回包 ?lite=1。

全离线：用 monkeypatch 替掉读库函数，不连数据库、不调模型。
"""

from datetime import datetime, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from app.api import project_canvas as canvas_api
from app.api.project_canvas import lite_save_payload
from app.models import Project
from app.models.project_canvas import ProjectCanvas as ProjectCanvasRow
from app.schemas import ProjectCanvasIn
from app.services.canvas_graph import blank_graph, starter_graph


def test_lite_payload_only_has_revision_and_time() -> None:
    row = SimpleNamespace(revision=7, updated_at=datetime(2026, 11, 25, 12, 0, tzinfo=timezone.utc))
    out = lite_save_payload(row)
    assert out["revision"] == 7
    assert out["updated_at"].startswith("2026-11-25T12:00")
    assert out["graph_saved"] is True
    assert out["lite"] is True
    assert "nodes" not in out and "edges" not in out


def test_lite_payload_tolerates_missing_fields() -> None:
    out = lite_save_payload(SimpleNamespace())
    assert out["revision"] == 0
    assert out["updated_at"] is None


def _save_mocks(monkeypatch, row):
    project = Project(id="p1", user_id="u1", title="测试项目", description="")
    load_graph = AsyncMock(return_value=([], [], [], []))
    node_runs = AsyncMock(return_value={})
    monkeypatch.setattr(canvas_api, "_own_project", AsyncMock(return_value=project))
    monkeypatch.setattr(canvas_api, "_canvas_row", AsyncMock(return_value=row))
    monkeypatch.setattr(canvas_api, "_load_graph", load_graph)
    monkeypatch.setattr(canvas_api, "_recent_node_runs", node_runs)
    return project, load_graph, node_runs


@pytest.mark.asyncio
async def test_lite_save_skips_reloading_the_whole_project(monkeypatch) -> None:
    row = ProjectCanvasRow(project_id="p1", graph_json=blank_graph(), layout_json={}, revision=3, updated_at=None)
    _project, load_graph, node_runs = _save_mocks(monkeypatch, row)
    body = ProjectCanvasIn(**starter_graph(), revision=3)
    out = await canvas_api.save_project_canvas(
        "p1", body, SimpleNamespace(id="u1"), SimpleNamespace(flush=AsyncMock()), lite=True,
    )
    assert out["canvas"]["revision"] == 4
    assert out["canvas"]["lite"] is True
    assert "nodes" not in out["canvas"]
    # 画布照样存进去了
    assert [node["id"] for node in row.graph_json["nodes"]] == ["prompt-1", "image-1", "video-1", "output-1"]
    load_graph.assert_not_awaited()
    node_runs.assert_not_awaited()


@pytest.mark.asyncio
async def test_default_save_still_returns_full_canvas(monkeypatch) -> None:
    row = ProjectCanvasRow(project_id="p1", graph_json=blank_graph(), layout_json={}, revision=0, updated_at=None)
    _project, load_graph, _node_runs = _save_mocks(monkeypatch, row)
    body = ProjectCanvasIn(**starter_graph(), revision=0)
    out = await canvas_api.save_project_canvas(
        "p1", body, SimpleNamespace(id="u1"), SimpleNamespace(flush=AsyncMock()),
    )
    assert out["canvas"]["revision"] == 1
    assert len(out["canvas"]["nodes"]) == 4
    load_graph.assert_awaited()


@pytest.mark.asyncio
async def test_lite_save_keeps_the_version_check(monkeypatch) -> None:
    row = ProjectCanvasRow(project_id="p1", graph_json=blank_graph(), layout_json={}, revision=5, updated_at=None)
    _save_mocks(monkeypatch, row)
    body = ProjectCanvasIn(**starter_graph(), revision=4)
    with pytest.raises(canvas_api.HTTPException) as caught:
        await canvas_api.save_project_canvas(
            "p1", body, SimpleNamespace(id="u1"), SimpleNamespace(flush=AsyncMock()), lite=True,
        )
    assert caught.value.status_code == 409
    assert row.revision == 5
