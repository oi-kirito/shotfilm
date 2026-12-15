"""画布上挂的其他剧本工坊：素材节点也直接显示失败原因（批量查询）。"""

from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest

from app.api.project_canvas import (
    WORKSHOP_FAILURE_LIMIT,
    _workshop_failures,
    parse_workshop_ids,
    workshop_failure_maps,
)

T0 = datetime(2026, 11, 23, 10, 0, tzinfo=timezone.utc)


def _asset(asset_id: str, project_id: str, status: str = "failed"):
    return SimpleNamespace(id=asset_id, project_id=project_id, status=status)


def _task(task_id, status, minutes, *, project_id, error=None, asset_ids=None):
    payload = {"project_id": project_id}
    if asset_ids is not None:
        payload["asset_ids"] = asset_ids
    at = T0 + timedelta(minutes=minutes)
    return SimpleNamespace(
        id=task_id, status=status, error=error, payload=payload, result=None,
        finished_at=at, updated_at=at, created_at=at,
    )


def test_parse_ids_dedup_strip_and_drop_host() -> None:
    assert parse_workshop_ids(" w1, ,w2,w1,host ", "host") == ["w1", "w2"]
    assert parse_workshop_ids(None, "host") == []
    assert parse_workshop_ids("", "host") == []


def test_parse_ids_capped() -> None:
    raw = ",".join(f"w{i}" for i in range(WORKSHOP_FAILURE_LIMIT + 5))
    assert len(parse_workshop_ids(raw, "host")) == WORKSHOP_FAILURE_LIMIT


def test_failures_grouped_per_workshop() -> None:
    assets = [_asset("a1", "w1"), _asset("a2", "w1", "ready"), _asset("b1", "w2")]
    tasks = [
        _task("t1", "failed", 1, project_id="w1", error="上游 404", asset_ids=["a1"]),
        _task("t2", "failed", 2, project_id="w2", error="没有可用的图像生成模型"),
    ]
    out = workshop_failure_maps(["w1", "w2"], assets, tasks)
    assert set(out) == {"w1", "w2"}
    assert list(out["w1"]) == ["a1"]
    assert out["w1"]["a1"]["error"] == "上游 404"
    assert out["w2"]["b1"]["task_id"] == "t2"


def test_task_of_one_workshop_does_not_leak_into_another() -> None:
    # w2 整项目失败（没有 asset_ids）只算到 w2 自己的素材
    assets = [_asset("a1", "w1"), _asset("b1", "w2")]
    tasks = [_task("t1", "failed", 1, project_id="w2", error="接口地址不对")]
    out = workshop_failure_maps(["w1", "w2"], assets, tasks)
    assert out == {"w2": {"b1": out["w2"]["b1"]}}


def test_workshop_without_failed_assets_omitted_and_success_clears() -> None:
    assets = [_asset("a1", "w1", "ready"), _asset("b1", "w2")]
    tasks = [
        _task("t1", "failed", 1, project_id="w2", error="超时", asset_ids=["b1"]),
        _task("t2", "succeeded", 2, project_id="w2", asset_ids=["b1"]),
    ]
    assert workshop_failure_maps(["w1", "w2"], assets, tasks) == {}


def test_unrequested_project_ignored() -> None:
    assets = [_asset("a1", "w1")]
    tasks = [_task("t1", "failed", 1, project_id="w1", error="超时")]
    assert workshop_failure_maps(["w9"], assets, tasks) == {}


class _Result:
    def __init__(self, rows):
        self._rows = rows

    def scalars(self):
        return self

    def all(self):
        return self._rows


class _Session:
    def __init__(self, *results):
        self.results = list(results)
        self.calls = 0

    async def execute(self, _stmt):
        self.calls += 1
        return _Result(self.results.pop(0))


@pytest.mark.asyncio
async def test_batch_uses_three_queries_for_many_workshops() -> None:
    user = SimpleNamespace(id="u1")
    session = _Session(
        ["w1", "w2"],
        [_asset("a1", "w1"), _asset("b1", "w2")],
        [_task("t1", "failed", 1, project_id="w1", error="超时", asset_ids=["a1"])],
    )
    out = await _workshop_failures(session, user, ["w1", "w2"])
    assert session.calls == 3
    assert list(out) == ["w1"]


@pytest.mark.asyncio
async def test_no_failed_assets_skips_task_query() -> None:
    user = SimpleNamespace(id="u1")
    session = _Session(["w1"], [_asset("a1", "w1", "ready")])
    assert await _workshop_failures(session, user, ["w1"]) == {}
    assert session.calls == 2


@pytest.mark.asyncio
async def test_foreign_projects_filtered_and_empty_ids_no_query() -> None:
    user = SimpleNamespace(id="u1")
    session = _Session([])  # 都不是本人的项目
    assert await _workshop_failures(session, user, ["x1"]) == {}
    assert session.calls == 1
    empty = _Session()
    assert await _workshop_failures(empty, user, []) == {}
    assert empty.calls == 0
