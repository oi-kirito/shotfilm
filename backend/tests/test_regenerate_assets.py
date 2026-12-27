"""批量重出选中的资产图：`POST /assets/regenerate`。

资产页的多选就是这个接口：选中的（含已 ready 的）一律打回 pending，
最多拆成 4 个互不重叠的任务并行出图。
"""

from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from app.api import projects
from app.schemas import RegenAssetsIn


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
        self.flushes = 0

    async def execute(self, stmt):
        return _Result(self.rows)

    async def get(self, model, pk):
        return SimpleNamespace(config_json={"image_model": "studio:illustration"})

    async def flush(self):
        self.flushes += 1


def _asset(**over):
    base = dict(id="a1", project_id="p1", name="旧照片", kind="character", status="ready")
    base.update(over)
    return SimpleNamespace(**base)


async def _regen(monkeypatch, rows, body):
    session = FakeSession(rows)
    captured = []
    resync = {}

    async def own(*args, **kw):
        return SimpleNamespace(id="p1")

    async def create_task(sess, user, **kw):
        captured.append(kw)
        return SimpleNamespace(id=f"t{len(captured)}")

    async def resync_voices(sess, pid):
        resync["pid"] = pid
        return 0

    monkeypatch.setattr(projects, "_own", own)
    monkeypatch.setattr(projects.task_svc, "create_task", create_task)
    monkeypatch.setattr(projects, "task_out", lambda t: {"id": t.id})
    monkeypatch.setattr(projects, "resync_ai_character_voices", resync_voices)
    out = await projects.regenerate_assets("p1", body, None, session)
    return out, captured, session, resync


@pytest.mark.asyncio
async def test_batch_regen_forces_ready_assets_back_to_pending(monkeypatch):
    a = _asset(id="a1", kind="scene")
    b = _asset(id="a2", kind="scene")
    out, captured, _, _ = await _regen(
        monkeypatch, [a, b], RegenAssetsIn(asset_ids=["a1", "a2"])
    )

    assert a.status == "pending" and b.status == "pending"
    assert [c["payload"]["asset_ids"] for c in captured] == [["a1"], ["a2"]]
    assert all(c["task_type"] == "extract_assets" for c in captured)
    assert all(c["payload"]["model_str"] == "studio:illustration" for c in captured)
    # ratio 不塞进 payload：交给 handler 按 kind 定（角色三视图横屏，其余 1:1）
    assert all("ratio" not in c["payload"] for c in captured)
    assert out == {
        "task": {"id": "t1"},
        "tasks": [{"id": "t1"}, {"id": "t2"}],
    }


@pytest.mark.asyncio
async def test_batch_regen_keeps_explicit_codex_selection_in_a_single_task(monkeypatch):
    rows = [_asset(id="a1"), _asset(id="a2")]
    _, tasks, _, _ = await _regen(
        monkeypatch, rows, RegenAssetsIn(asset_ids=["a1", "a2"], model_str="codex-local:codex-image")
    )
    assert len(tasks) == 1
    assert tasks[0]["payload"]["model_str"] == "codex-local:codex-image"
    assert tasks[0]["payload"]["asset_ids"] == ["a1", "a2"]


@pytest.mark.asyncio
async def test_batch_regen_resyncs_voices_only_when_character_selected(monkeypatch):
    scene = _asset(id="a1", kind="scene")
    _, _, _, resync = await _regen(monkeypatch, [scene], RegenAssetsIn(asset_ids=["a1"]))
    assert resync == {}

    ch = _asset(id="a2", kind="character")
    _, _, _, resync2 = await _regen(monkeypatch, [ch], RegenAssetsIn(asset_ids=["a2"]))
    assert resync2 == {"pid": "p1"}


@pytest.mark.asyncio
async def test_empty_ids_is_400(monkeypatch):
    with pytest.raises(HTTPException) as err:
        await _regen(monkeypatch, [], RegenAssetsIn(asset_ids=[]))
    assert err.value.status_code == 400


@pytest.mark.asyncio
async def test_unknown_assets_is_404(monkeypatch):
    with pytest.raises(HTTPException) as err:
        await _regen(monkeypatch, [], RegenAssetsIn(asset_ids=["nope"]))
    assert err.value.status_code == 404
