"""画布运行稳定性（11-24 打磨 2）：旧记录兼容、停止不改写已结束的运行、卡住的节点能结束。"""

import asyncio
from types import SimpleNamespace

from app.services.canvas_runtime import (
    _refresh_tasks,
    cancel_run,
    refresh_run,
    run_target_ids,
)


class _Rows:
    def __init__(self, items):
        self._items = items

    def scalars(self):
        return self

    def all(self):
        return list(self._items)


class _FakeSession:
    """只够这几个函数用：execute 返回固定行，flush 什么也不做。"""

    def __init__(self, items=()):
        self.items = list(items)
        self.flushed = 0

    async def execute(self, _stmt):
        return _Rows(self.items)

    async def flush(self):
        self.flushed += 1


def test_run_target_ids_tolerates_old_and_dirty_summary() -> None:
    old = SimpleNamespace(summary_json={}, target_node_id="image-1")
    dirty = SimpleNamespace(summary_json={"target_node_ids": "image-2"}, target_node_id="image-1")
    missing = SimpleNamespace(summary_json=None, target_node_id=None)

    assert run_target_ids(old) == ["image-1"]
    assert run_target_ids(dirty) == ["image-1"]
    assert run_target_ids(missing) == []


def test_cancel_finished_run_is_noop() -> None:
    run = SimpleNamespace(id="r1", status="succeeded", finished_at=None)

    asyncio.run(cancel_run(None, user=None, run=run))  # type: ignore[arg-type]

    assert run.status == "succeeded"
    assert run.finished_at is None


def test_finished_image_with_only_result_ids_remains_available_to_the_next_shot() -> None:
    task = SimpleNamespace(id="image", status="succeeded", asset_ids=[], credits_settled=0,
                           result={"asset_ids": ["portrait"]})
    row = SimpleNamespace(task_id="image", status="running")
    asyncio.run(_refresh_tasks(_FakeSession([task]), [row]))
    assert row.asset_ids == ["portrait"]
    task.asset_ids = ["updated"]
    asyncio.run(_refresh_tasks(_FakeSession([task]), [row]))
    assert row.asset_ids == ["updated"]


def test_running_node_without_task_record_fails() -> None:
    row = SimpleNamespace(task_id="gone", status="running", error=None, result_json={})

    asyncio.run(_refresh_tasks(_FakeSession([]), [row]))  # type: ignore[arg-type]

    assert row.status == "failed"
    assert "不存在" in row.error


def test_run_without_node_rows_finishes_as_failed() -> None:
    run = SimpleNamespace(id="r1", status="running", error=None, finished_at=None)
    session = _FakeSession([])

    asyncio.run(refresh_run(session, run))  # type: ignore[arg-type]

    assert run.status == "failed"
    assert run.finished_at is not None
    assert session.flushed == 1
