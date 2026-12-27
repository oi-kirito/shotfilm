"""11-25 打磨 4（画布）：C1「重试失败项」按最新画布重试。全部离线，不花钱。"""

from copy import deepcopy
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from app.api import project_canvas as canvas_api
from app.services.canvas_graph import plan_retry_targets, starter_graph, validate_graph


@pytest.mark.asyncio
async def test_only_the_latest_failed_sequence_is_offered_for_manual_resume(monkeypatch):
    from unittest.mock import AsyncMock

    run = SimpleNamespace(id="seq", summary_json={"sequential": True}, status="partial_failed")
    session = SimpleNamespace(scalar=AsyncMock(return_value=run))
    payload = AsyncMock(return_value={"id": "seq"})
    monkeypatch.setattr(canvas_api, "_run_payload", payload)
    assert await canvas_api._interrupted_sequence(session, "u", "p") == {"id": "seq"}
    for state in ("succeeded", "canceled", "running"):
        run.status = state
        assert await canvas_api._interrupted_sequence(session, "u", "p") is None
    run.status = "partial_failed"
    run.summary_json = {}
    assert await canvas_api._interrupted_sequence(session, "u", "p") is None
    payload.assert_awaited_once_with(session, run)


def _two_outputs_graph() -> dict:
    """prompt → image-1 → output-1；prompt → image-2（批量生成的两个目标：output-1、image-2）"""
    graph = starter_graph()
    graph["nodes"].append({
        "id": "image-2",
        "type": "image_generation",
        "position": {"x": 420, "y": 520},
        "data": {"label": "第二张图", "params": {}},
    })
    graph["edges"].append({"id": "e-prompt-image2", "source": "prompt-1", "target": "image-2"})
    validate_graph(graph)
    return graph


def _without(graph: dict, node_id: str) -> dict:
    out = deepcopy(graph)
    out["nodes"] = [node for node in out["nodes"] if node["id"] != node_id]
    out["edges"] = [
        edge for edge in out["edges"]
        if edge["source"] != node_id and edge["target"] != node_id
    ]
    return out


def test_plan_keeps_targets_still_on_canvas() -> None:
    graph = _two_outputs_graph()
    plan = plan_retry_targets(graph, ["output-1", "image-2"], failed_node_ids=["video-1"])
    assert plan == {"target_node_ids": ["output-1", "image-2"], "skipped": []}


def test_plan_skips_deleted_target_with_reason_and_old_label() -> None:
    old = _two_outputs_graph()
    latest = _without(old, "image-2")
    plan = plan_retry_targets(latest, ["output-1", "image-2"], old_graph=old)
    assert plan["target_node_ids"] == ["output-1"]
    assert plan["skipped"] == [{
        "node_id": "image-2",
        "label": "第二张图",
        "reason": "这个节点已经从画布上删掉了，跳过",
    }]


def test_plan_reports_deleted_or_disconnected_failed_nodes() -> None:
    old = _two_outputs_graph()
    # 上次失败的是 image-2（已删）和 video-1（还在，但把 video→output 的线断开了）
    latest = _without(old, "image-2")
    latest["edges"] = [edge for edge in latest["edges"] if edge["id"] != "e-video-output"]
    validate_graph(latest)
    plan = plan_retry_targets(
        latest, ["output-1"], failed_node_ids=["image-2", "video-1", "video-1", ""], old_graph=old,
    )
    assert plan["target_node_ids"] == ["output-1"]
    reasons = {item["node_id"]: item["reason"] for item in plan["skipped"]}
    assert set(reasons) == {"image-2", "video-1"}
    assert "删掉" in reasons["image-2"]
    assert "不连到生成目标" in reasons["video-1"]


def test_plan_skips_target_whose_type_is_no_longer_runnable() -> None:
    graph = starter_graph()
    plan = plan_retry_targets(graph, ["prompt-1", "output-1", "output-1"])
    assert plan["target_node_ids"] == ["output-1"]
    assert plan["skipped"][0]["node_id"] == "prompt-1"
    assert "不是能生成的类型" in plan["skipped"][0]["reason"]


def _patch_endpoint(monkeypatch, *, old_graph: dict, row, failed: list[str], targets: list[str], sequential=False):
    calls: list[dict] = []
    old_run = SimpleNamespace(
        id="run-old",
        graph_json=old_graph,
        target_node_id=targets[0] if targets else None,
        summary_json={"target_node_ids": targets, "sequential": sequential},
    )

    async def own_project(_session, _user, _project_id):
        return SimpleNamespace(id="p1", user_id="u1")

    async def owned_run(_session, _user, _project_id, _run_id):
        return old_run

    async def canvas_row(_session, _project_id):
        return row

    async def active_canvas_run(_session, _user_id, _project_id):
        return None

    async def failed_ids(_session, run_id, *, include_canceled=False):
        assert run_id == "run-old"
        assert include_canceled == sequential
        return failed

    async def create_run(_session, **kwargs):
        calls.append(kwargs)
        return SimpleNamespace(id="run-new", status="running")

    async def run_payload(_session, run):
        return {"id": run.id, "status": run.status}

    monkeypatch.setattr(canvas_api, "_own_project", own_project)
    monkeypatch.setattr(canvas_api, "_owned_run", owned_run)
    monkeypatch.setattr(canvas_api, "_canvas_row", canvas_row)
    monkeypatch.setattr(canvas_api, "_active_canvas_run", active_canvas_run)
    monkeypatch.setattr(canvas_api, "_run_failed_node_ids", failed_ids)
    monkeypatch.setattr(canvas_api, "create_run", create_run)
    monkeypatch.setattr(canvas_api, "_run_payload", run_payload)
    return calls


@pytest.mark.asyncio
async def test_sequential_retry_starts_with_failed_shot_and_cannot_skip_it_if_removed(monkeypatch):
    ids = ["one", "two", "three"]
    old = {"nodes": [{"id": k, "type": "video_generation", "position": {"x": 0, "y": 0},
                     "data": {"prompt": "车站"}} for k in ids], "edges": []}
    row = SimpleNamespace(revision=3, graph_json=deepcopy(old))
    calls = _patch_endpoint(monkeypatch, old_graph=old, row=row, failed=["three", "two"], targets=ids, sequential=True)
    await canvas_api.retry_failed_project_canvas_nodes("p1", "run-old", SimpleNamespace(id="u1"), None)
    assert calls[0]["target_node_ids"] == ["two", "three"] and calls[0]["sequential"]
    assert calls[0]["retry_node_ids"] == {"two", "three"}
    row.graph_json["nodes"][1]["type"] = "image_generation"
    with pytest.raises(HTTPException, match="重新选择"):
        await canvas_api.retry_failed_project_canvas_nodes("p1", "run-old", SimpleNamespace(id="u1"), None)
    row.graph_json["nodes"].pop(1)
    with pytest.raises(HTTPException, match="重新选择"):
        await canvas_api.retry_failed_project_canvas_nodes("p1", "run-old", SimpleNamespace(id="u1"), None)
    assert len(calls) == 1


@pytest.mark.asyncio
async def test_retry_uses_latest_canvas_not_old_snapshot(monkeypatch) -> None:
    old = starter_graph()
    latest = deepcopy(old)
    latest["nodes"][1]["data"]["prompt"] = "失败后改过的新提示词"
    row = SimpleNamespace(revision=12, graph_json=latest)
    calls = _patch_endpoint(monkeypatch, old_graph=old, row=row, failed=["image-1"], targets=["output-1"])

    result = await canvas_api.retry_failed_project_canvas_nodes(
        "p1", "run-old", SimpleNamespace(id="u1"), None, canvas_api.CanvasRetryIn(revision=12),
    )

    assert result == {"run": {"id": "run-new", "status": "running"}}
    assert len(calls) == 1
    assert calls[0]["graph"]["nodes"][1]["data"]["prompt"] == "失败后改过的新提示词"
    assert calls[0]["revision"] == 12
    assert calls[0]["target_node_id"] == "output-1"
    assert calls[0]["target_node_ids"] is None
    assert calls[0]["all_nodes"] is False


@pytest.mark.asyncio
async def test_retry_without_body_still_works_for_old_frontend(monkeypatch) -> None:
    row = SimpleNamespace(revision=3, graph_json=starter_graph())
    calls = _patch_endpoint(monkeypatch, old_graph=starter_graph(), row=row, failed=[], targets=["output-1"])
    result = await canvas_api.retry_failed_project_canvas_nodes("p1", "run-old", SimpleNamespace(id="u1"), None)
    assert result["run"]["id"] == "run-new"
    assert calls[0]["revision"] == 3


@pytest.mark.asyncio
async def test_retry_batch_skips_deleted_target_and_explains(monkeypatch) -> None:
    old = _two_outputs_graph()
    row = SimpleNamespace(revision=5, graph_json=_without(old, "image-2"))
    calls = _patch_endpoint(
        monkeypatch, old_graph=old, row=row, failed=["image-2"], targets=["output-1", "image-2"],
    )
    result = await canvas_api.retry_failed_project_canvas_nodes(
        "p1", "run-old", SimpleNamespace(id="u1"), None, canvas_api.CanvasRetryIn(revision=5),
    )
    # 只剩一个目标：按单个目标重试
    assert calls[0]["target_node_id"] == "output-1"
    assert calls[0]["target_node_ids"] is None
    assert [item["node_id"] for item in result["skipped"]] == ["image-2"]
    assert result["skipped"][0]["label"] == "第二张图"


@pytest.mark.asyncio
async def test_retry_batch_keeps_all_remaining_targets(monkeypatch) -> None:
    old = _two_outputs_graph()
    row = SimpleNamespace(revision=5, graph_json=deepcopy(old))
    calls = _patch_endpoint(
        monkeypatch, old_graph=old, row=row, failed=["image-2"], targets=["output-1", "image-2"],
    )
    result = await canvas_api.retry_failed_project_canvas_nodes(
        "p1", "run-old", SimpleNamespace(id="u1"), None,
    )
    assert calls[0]["target_node_ids"] == ["output-1", "image-2"]
    assert "skipped" not in result


@pytest.mark.asyncio
async def test_retry_when_every_target_was_deleted_is_a_clear_422(monkeypatch) -> None:
    old = _two_outputs_graph()
    latest = _without(_without(old, "image-2"), "output-1")
    row = SimpleNamespace(revision=8, graph_json=latest)
    calls = _patch_endpoint(
        monkeypatch, old_graph=old, row=row, failed=["image-2"], targets=["output-1", "image-2"],
    )
    with pytest.raises(HTTPException) as caught:
        await canvas_api.retry_failed_project_canvas_nodes("p1", "run-old", SimpleNamespace(id="u1"), None)
    assert caught.value.status_code == 422
    assert "删掉" in str(caught.value.detail)
    assert calls == []


@pytest.mark.asyncio
async def test_retry_with_stale_revision_asks_to_wait_instead_of_using_old_content(monkeypatch) -> None:
    row = SimpleNamespace(revision=9, graph_json=starter_graph())
    calls = _patch_endpoint(monkeypatch, old_graph=starter_graph(), row=row, failed=[], targets=["output-1"])
    with pytest.raises(HTTPException) as caught:
        await canvas_api.retry_failed_project_canvas_nodes(
            "p1", "run-old", SimpleNamespace(id="u1"), None, canvas_api.CanvasRetryIn(revision=8),
        )
    assert caught.value.status_code == 409
    assert "当前版本 9" in str(caught.value.detail)
    assert calls == []


@pytest.mark.asyncio
async def test_retry_falls_back_to_old_snapshot_when_canvas_was_never_saved(monkeypatch) -> None:
    old = starter_graph()
    old["nodes"][1]["data"]["prompt"] = "旧快照"
    calls = _patch_endpoint(monkeypatch, old_graph=old, row=None, failed=[], targets=["output-1"])
    await canvas_api.retry_failed_project_canvas_nodes("p1", "run-old", SimpleNamespace(id="u1"), None)
    assert calls[0]["graph"]["nodes"][1]["data"]["prompt"] == "旧快照"
    assert calls[0]["revision"] == 0
