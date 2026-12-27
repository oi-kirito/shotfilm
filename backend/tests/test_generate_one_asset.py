"""单张重出（卡片上的「重新生成」）：`POST /assets/{id}/generate`。

卡片按钮走的就是这个接口：把这一张打回 pending、建一个只含它的提取任务，
让 handler 重挑到它。已经 ready 的图也要能重出，否则点了没反应。
"""

from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from app.api import projects


class FakeSession:
    def __init__(self, asset):
        self.asset = asset
        self.flushes = 0

    async def get(self, model, key):
        return self.asset

    async def flush(self):
        self.flushes += 1


def _asset(**over):
    base = dict(
        id="a1",
        project_id="p1",
        name="旧照片",
        status="ready",
        image_url="/static/generated/old.png",
    )
    base.update(over)
    return SimpleNamespace(**base)


async def _generate(monkeypatch, asset, **kwargs):
    session = FakeSession(asset)
    captured = {}

    async def own(*args, **kw):
        return SimpleNamespace(id="p1", config_json={"image_model": "codex-local:codex-image"})

    async def create_task(sess, user, **kw):
        captured.update(kw)
        return SimpleNamespace(id="t1")

    monkeypatch.setattr(projects, "_own", own)
    monkeypatch.setattr(projects.task_svc, "create_task", create_task)
    monkeypatch.setattr(projects, "task_out", lambda t: {"id": t.id})
    out = await projects.generate_one_asset("p1", asset.id, None, session, **kwargs)
    return out, captured


@pytest.mark.asyncio
async def test_regenerating_a_ready_asset_puts_it_back_to_pending(monkeypatch):
    asset = _asset()
    out, captured = await _generate(monkeypatch, asset)

    assert asset.status == "pending"
    # 旧图先留着：出好之前卡片还能看到它，成功后才被覆盖
    assert asset.image_url == "/static/generated/old.png"
    assert captured["task_type"] == "extract_assets"
    assert captured["payload"]["asset_ids"] == ["a1"]
    assert captured["payload"]["model_str"] == "codex-local:codex-image"
    assert out == {"task": {"id": "t1"}}


@pytest.mark.asyncio
async def test_regenerating_passes_model_size_ratio_through(monkeypatch):
    asset = _asset()
    _, captured = await _generate(
        monkeypatch, asset, model_str="agnes-image-2.5-flash", size="2K", ratio=None
    )

    payload = captured["payload"]
    assert payload["model_str"] == "agnes-image-2.5-flash"
    assert payload["size"] == "2K"
    # ratio 不给就留空，由 handler 按 kind 定（角色三视图横屏，其余 1:1）
    assert payload["ratio"] is None


@pytest.mark.asyncio
async def test_unknown_asset_is_404(monkeypatch):
    session = FakeSession(None)

    async def own(*args, **kw):
        return SimpleNamespace(id="p1")

    monkeypatch.setattr(projects, "_own", own)
    with pytest.raises(HTTPException) as err:
        await projects.generate_one_asset("p1", "nope", None, session)
    assert err.value.status_code == 404
