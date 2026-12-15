"""画布素材节点直接显示真实失败原因：asset_failure_map / 画布接口带 asset_failures。"""

from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest

from app.api.project_canvas import (
    _asset_failures,
    _canvas_payload,
    _node_task_errors,
    asset_failure_map,
)
from app.models import Project

T0 = datetime(2026, 11, 23, 10, 0, tzinfo=timezone.utc)


def _asset(asset_id: str, status: str = "failed"):
    return SimpleNamespace(id=asset_id, status=status)


def _task(
    task_id: str,
    status: str,
    minutes: int,
    *,
    error: str | None = None,
    asset_ids=None,
    claimed: str | None = None,
    project_id: str = "p1",
):
    payload = {"project_id": project_id}
    if asset_ids is not None:
        payload["asset_ids"] = asset_ids
    at = T0 + timedelta(minutes=minutes)
    return SimpleNamespace(
        id=task_id,
        status=status,
        error=error,
        payload=payload,
        result={"project_asset_id": claimed} if claimed else None,
        finished_at=at,
        updated_at=at,
        created_at=at,
    )


def test_single_asset_failure_carries_error_task_and_time() -> None:
    out = asset_failure_map(
        "p1",
        [_asset("a1"), _asset("a2", "ready")],
        [_task("t1", "failed", 1, error="没有可用的图像生成模型", asset_ids=["a1"])],
    )
    assert out == {
        "a1": {
            "error": "没有可用的图像生成模型",
            "task_id": "t1",
            "failed_at": (T0 + timedelta(minutes=1)).isoformat(),
        }
    }


def test_claimed_asset_wins_over_batch_and_ready_assets_are_skipped() -> None:
    # 整批出图跑到 a2 时失败：result.project_asset_id=a2；a1 已经就绪，不该挂失败
    out = asset_failure_map(
        "p1",
        [_asset("a1", "ready"), _asset("a2")],
        [_task("t1", "failed", 1, error="上游 429 限流", claimed="a2")],
    )
    assert list(out) == ["a2"]
    assert out["a2"]["task_id"] == "t1"


def test_later_success_clears_earlier_failure() -> None:
    tasks = [
        _task("t1", "failed", 1, error="超时", asset_ids=["a1"]),
        _task("t2", "succeeded", 2, asset_ids=["a1"]),
    ]
    # 素材状态如果仍是 failed（之后又被打回），也以「最近失败且之后没有成功」为准
    assert asset_failure_map("p1", [_asset("a1")], tasks) == {}


def test_latest_failure_overrides_older_and_order_independent() -> None:
    tasks = [
        _task("t2", "failed", 5, error="新的原因", asset_ids=["a1"]),
        _task("t1", "failed", 1, error="旧的原因", asset_ids=["a1"]),
    ]
    out = asset_failure_map("p1", [_asset("a1")], tasks)
    assert out["a1"]["error"] == "新的原因"
    assert out["a1"]["task_id"] == "t2"


def test_project_level_failure_applies_to_all_failed_assets() -> None:
    out = asset_failure_map(
        "p1",
        [_asset("a1"), _asset("a2"), _asset("a3", "ready")],
        [_task("t1", "failed", 1, error="接口地址不对（404）")],
    )
    assert sorted(out) == ["a1", "a2"]


def test_whole_project_success_clears_everything() -> None:
    tasks = [
        _task("t1", "failed", 1, error="超时", asset_ids=["a1"]),
        _task("t2", "succeeded", 3),
    ]
    assert asset_failure_map("p1", [_asset("a1")], tasks) == {}


def test_other_projects_and_empty_errors_are_ignored() -> None:
    tasks = [
        _task("t1", "failed", 1, error="别的项目", asset_ids=["a1"], project_id="p2"),
        _task("t2", "failed", 2, error="", asset_ids=["a1"]),
        _task("t3", "canceled", 3, error="取消", asset_ids=["a1"]),
    ]
    assert asset_failure_map("p1", [_asset("a1")], tasks) == {}


def test_long_error_is_truncated() -> None:
    out = asset_failure_map(
        "p1", [_asset("a1")], [_task("t1", "failed", 1, error="错" * 2000, asset_ids=["a1"])]
    )
    assert len(out["a1"]["error"]) == 601
    assert out["a1"]["error"].endswith("…")


def test_naive_time_from_sqlite_is_marked_utc() -> None:
    task = _task("t1", "failed", 0, error="超时", asset_ids=["a1"])
    task.finished_at = datetime(2026, 11, 23, 1, 53, 49)
    out = asset_failure_map("p1", [_asset("a1")], [task])
    assert out["a1"]["failed_at"] == "2026-11-23T01:53:49+00:00"


def test_no_failed_assets_returns_empty_without_scanning() -> None:
    assert asset_failure_map("p1", [_asset("a1", "ready")], [object()]) == {}


class _Result:
    def __init__(self, rows):
        self._rows = rows

    def scalars(self):
        return self

    def all(self):
        return self._rows


class _Session:
    """记录 execute 次数：每次请求只允许一条 SQL，不能每个节点查一次。"""

    def __init__(self, rows):
        self.rows = rows
        self.calls = 0

    async def execute(self, _stmt):
        self.calls += 1
        return _Result(self.rows)


@pytest.mark.asyncio
async def test_asset_failures_uses_one_query_for_many_assets() -> None:
    project = Project(id="p1", user_id="u1", title="t")
    assets = [_asset(f"a{i}") for i in range(30)]
    tasks = [_task(f"t{i}", "failed", i, error=f"原因{i}", asset_ids=[f"a{i}"]) for i in range(30)]
    session = _Session(tasks)
    out = await _asset_failures(session, project, assets)
    assert session.calls == 1
    assert len(out) == 30
    assert out["a7"]["error"] == "原因7"


@pytest.mark.asyncio
async def test_asset_failures_skips_query_when_nothing_failed() -> None:
    session = _Session([])
    out = await _asset_failures(session, Project(id="p1", user_id="u1", title="t"), [_asset("a1", "ready")])
    assert out == {} and session.calls == 0


@pytest.mark.asyncio
async def test_node_task_errors_batches_missing_errors() -> None:
    runs = {
        "n1": SimpleNamespace(status="failed", error=None, task_id="t1"),
        "n2": SimpleNamespace(status="failed", error="已有原因", task_id="t2"),
        "n3": SimpleNamespace(status="succeeded", error=None, task_id="t3"),
    }
    session = _Session([SimpleNamespace(id="t1", error="上游拒绝：内容审核")])
    assert await _node_task_errors(session, runs) == {"t1": "上游拒绝：内容审核"}
    assert session.calls == 1
    assert await _node_task_errors(_Session([]), {"n3": runs["n3"]}) == {}


def test_canvas_payload_fills_node_error_and_asset_failures() -> None:
    project = Project(id="p1", user_id="u1", title="t", description="")
    row = SimpleNamespace(
        graph_json={
            "nodes": [
                {"id": "n1", "type": "image_generation", "position": {"x": 0, "y": 0}, "data": {}},
            ],
            "edges": [],
        },
        layout_json={},
        revision=3,
        updated_at=None,
    )
    latest = SimpleNamespace(
        status="failed", run_id="r1", input_signature="s", result_version=1,
        task_id="t1", asset_ids=[], error=None, blocking_reason=None, result_json={},
    )
    failures = {"a1": {"error": "超时", "task_id": "t9", "failed_at": None}}
    payload = _canvas_payload(
        project, row, {"n1": latest}, task_errors={"t1": "上游 500"}, asset_failures=failures,
    )
    node = next(item for item in payload["nodes"] if item["id"] == "n1")
    assert node["data"]["run_state"]["error"] == "上游 500"
    assert payload["asset_failures"] == failures
    assert _canvas_payload(project, row)["asset_failures"] == {}
