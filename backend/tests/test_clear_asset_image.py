"""「只删这张资产图」：清掉 image_url / asset_id，状态打回 pending。

和「删除资产」分开：删资产会把名称 / 描述 / 参考图 / 配音一起带走，
这里只让图回到没生成过的状态，用户接着能重出。
"""

from types import SimpleNamespace

import pytest

from app.api import projects


class FakeSession:
    def __init__(self, asset):
        self.asset = asset
        self.flushes = 0

    async def get(self, model, key):
        return self.asset

    async def flush(self):
        self.flushes += 1

    async def execute(self, statement):
        return SimpleNamespace(scalars=lambda: SimpleNamespace(all=lambda: []))


def _asset(**over):
    base = dict(
        id="a1",
        project_id="p1",
        name="手机",
        description="黑色智能手机，屏幕亮起。",
        prompt="【主体】手机：…",
        status="ready",
        image_url="/static/generated/phone.png",
        asset_id="gen-1",
        ref_urls=["/static/uploads/ref.png"],
    )
    base.update(over)
    return SimpleNamespace(**base)


def _project(**over):
    base = dict(id="p1", user_id="u1", cover_url="/static/generated/other.png")
    base.update(over)
    return SimpleNamespace(**base)


async def _clear(monkeypatch, asset, project):
    session = FakeSession(asset)

    async def own(*args, **kwargs):
        return project

    monkeypatch.setattr(projects, "_own", own)
    monkeypatch.setattr(projects, "project_asset_out", lambda a: {"id": a.id})
    return await projects.clear_project_asset_image("p1", asset.id, None, session)


@pytest.mark.asyncio
async def test_clearing_the_image_keeps_everything_else(monkeypatch):
    asset = _asset()
    project = _project()
    await _clear(monkeypatch, asset, project)

    assert asset.image_url is None
    assert asset.asset_id is None
    assert asset.status == "pending"
    # 名称 / 描述 / 参考图是资产本身的东西，不能跟着没
    assert asset.name == "手机"
    assert asset.description == "黑色智能手机，屏幕亮起。"
    assert asset.ref_urls == ["/static/uploads/ref.png"]
    # 封面指向的是别的图，不该被连坐
    assert project.cover_url == "/static/generated/other.png"


@pytest.mark.asyncio
async def test_cover_is_cleared_when_it_was_this_image(monkeypatch):
    asset = _asset(image_url="/static/generated/phone.png")
    project = _project(cover_url="/static/generated/phone.png")
    await _clear(monkeypatch, asset, project)

    assert project.cover_url is None
