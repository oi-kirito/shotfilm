"""一键生成全部资产：拆成最多 4 个互不重叠的并行任务。"""

from types import SimpleNamespace

import pytest

from app.api import projects


class _Scalars:
    def __init__(self, rows):
        self._rows = rows

    def all(self):
        return self._rows


class _Result:
    def __init__(self, rows):
        self._rows = rows

    def scalars(self):
        return _Scalars(self._rows)


class FakeSession:
    def __init__(self, rows):
        self.rows = rows

    async def execute(self, stmt):
        return _Result(self.rows)

    async def get(self, model, pk):
        # 测试里不需要真的查项目，model_str 显式传了就不会走到这里。
        return None

    async def flush(self):
        return None


def _asset(asset_id: str, status: str):
    return SimpleNamespace(
        id=asset_id,
        project_id="p1",
        name=asset_id,
        kind="scene",
        status=status,
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("options,tier", [({}, "2K"), ({"size": "1K"}, "1K"), ({"size": "4K"}, "4K")])
async def test_generate_all_splits_pending_assets_into_four_disjoint_tasks(monkeypatch, options, tier):
    rows = [
        _asset("ready-1", "ready"),
        _asset("ready-2", "ready"),
        *[_asset(f"pending-{i}", "pending" if i % 2 else "failed") for i in range(8)],
    ]
    captured = []

    async def own(*args, **kwargs):
        return SimpleNamespace(id="p1")

    async def create_task(session, user, **kwargs):
        captured.append(kwargs)
        return SimpleNamespace(id=f"t{len(captured)}")

    async def resync_voices(session, project_id):
        return 0

    monkeypatch.setattr(projects, "_own", own)
    monkeypatch.setattr(projects.task_svc, "create_task", create_task)
    monkeypatch.setattr(projects, "task_out", lambda task: {"id": task.id})
    monkeypatch.setattr(projects, "resync_ai_character_voices", resync_voices)

    out = await projects.generate_all_assets("p1", None, FakeSession(rows), **options)
    assert all(task["payload"]["size"] == tier for task in captured)

    batches = [task["payload"]["asset_ids"] for task in captured]
    flattened = [asset_id for batch in batches for asset_id in batch]
    expected = [f"pending-{i}" for i in range(8)]

    assert len(batches) == 4
    assert len(flattened) == len(set(flattened)) == 8
    assert sorted(flattened) == sorted(expected)
    assert out["task"] == {"id": "t1"}
    assert out["tasks"] == [{"id": f"t{i}"} for i in range(1, 5)]
