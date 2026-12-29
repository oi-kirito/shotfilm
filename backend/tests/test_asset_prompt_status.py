"""改资产时的状态流转：只有提示词真的变了才打回「待重出」。

用户问过「一键生成会不会把已经出好的图重做」。正常不会 —— 提取任务只挑
`pending/failed`（见 handlers/comic.py 的 `status.in_(("pending","failed"))`）。
但详情弹窗保存时会**原样带上当前提示词**，后端以前只要收到 `prompt` 字段就
无脑置 pending，于是「只改个名字 / 换个音色」也会把提示词没变的图重出一遍。
"""

from types import SimpleNamespace

import pytest

from app.api import projects
from app.api._ser import project_asset_out
from app.schemas import ProjectAssetPatch
from app.services.tasks.handlers.comic import asset_image_params


class FakeSession:
    def __init__(self, asset):
        self.asset = asset
        self.flushes = 0

    async def get(self, model, key):
        return self.asset

    async def execute(self, statement):
        return [("photo", "/static/new.png", None)]

    async def flush(self):
        self.flushes += 1


class FakeRows:
    def __init__(self, rows):
        self.rows = rows

    def scalars(self):
        return self

    def all(self):
        return self.rows


class FakeRestyleSession:
    def __init__(self, rows):
        self.rows = rows

    async def execute(self, statement):
        return FakeRows(self.rows)


def _asset(**over):
    base = dict(
        id="a1",
        project_id="p1",
        kind="character",
        name="苏念",
        description="描述",
        prompt="原来的提示词",
        image_prompt_override=None,
        asset_id=None,
        aliases=[],
        episode_indexes=[],
        created_at=None,
        status="ready",
        image_url="/static/done.png",
        audio_text=None,
        voice_key=None,
        voice_source=None,
        ref_urls=None,
        audio_url=None,
        audio_seconds=None,
        audio_status=None,
        audio_asset_id=None,
        sort_order=0,
    )
    base.update(over)
    return SimpleNamespace(**base)


async def _patch(monkeypatch, asset, body):
    session = FakeSession(asset)

    async def own(*args, **kwargs):
        return SimpleNamespace(id="p1", user_id="u1", config_json={}, cover_url=None)

    monkeypatch.setattr(projects, "_own", own)
    monkeypatch.setattr(projects, "project_asset_out", lambda a: {})
    await projects.patch_project_asset("p1", asset.id, body, None, session)


@pytest.mark.asyncio
async def test_saving_without_prompt_change_keeps_ready(monkeypatch):
    """详情弹窗保存会带上提示词 —— 没改就不该把已出好的图打回待重出。"""

    asset = _asset()

    await _patch(monkeypatch, asset, ProjectAssetPatch(name="苏念（新名）", prompt="原来的提示词"))

    assert asset.status == "ready"
    assert asset.name == "苏念（新名）"
    assert asset.image_prompt_override is None


@pytest.mark.asyncio
async def test_changing_prompt_marks_pending(monkeypatch):
    """提示词真的改了，旧图就作废，标回 pending 等一键生成重出。"""

    asset = _asset()

    await _patch(monkeypatch, asset, ProjectAssetPatch(prompt="换一条新的提示词"))

    assert asset.status == "pending"
    assert asset.prompt == "换一条新的提示词"
    assert asset_image_params(asset, "电影级写实")[0] == "换一条新的提示词"


@pytest.mark.asyncio
async def test_canvas_and_workspace_share_the_active_asset_prompt(monkeypatch):
    asset = _asset()
    manual = "深灰外套，正视镜头，柔和侧光。"
    await _patch(monkeypatch, asset, ProjectAssetPatch(image_prompt_override=manual))
    assert project_asset_out(asset)["prompt"] == asset_image_params(asset, "")[0] == manual
    asset.status = "ready"
    await _patch(monkeypatch, asset, ProjectAssetPatch(name="阿禾", prompt=manual))
    assert asset.status == "ready"
    updated = "只让阿禾穿深灰外套。右手握着黑色行李包。" * 140
    await _patch(monkeypatch, asset, ProjectAssetPatch(description="黑色短发", prompt=updated))
    assert project_asset_out(asset)["prompt"] == asset_image_params(asset, "")[0] == updated
    assert asset.status == "pending"


@pytest.mark.asyncio
async def test_clearing_a_custom_prompt_restores_the_current_description(monkeypatch):
    async def names(*args):
        return []

    monkeypatch.setattr(projects, "_people_names", names)
    asset = _asset(image_prompt_override="旧的定制服装", prompt="旧的定制服装")
    await _patch(monkeypatch, asset, ProjectAssetPatch(description="深蓝雨衣，双手空着"))
    assert project_asset_out(asset)["prompt"] == "旧的定制服装"
    await _patch(monkeypatch, asset, ProjectAssetPatch(image_prompt_override=""))
    assert asset.image_prompt_override is None
    assert "深蓝雨衣" in project_asset_out(asset)["prompt"]
    assert "旧的定制服装" not in asset_image_params(asset, "")[0]
    assert asset.status == "pending"


@pytest.mark.asyncio
async def test_explicit_prompt_wins_when_description_also_changes(monkeypatch):
    """用户同时改描述和提示词时，明确填写的提示词不能被模板覆盖。"""

    asset = _asset(status="ready")

    await _patch(
        monkeypatch,
        asset,
        ProjectAssetPatch(description="新的外观描述", prompt="用户自己改的完整提示词"),
    )

    assert asset.description == "新的外观描述"
    assert asset.prompt == "用户自己改的完整提示词"
    assert asset.status == "pending"


@pytest.mark.asyncio
async def test_description_only_rebuilds_prompt(monkeypatch):
    """只改描述时仍沿用服务端模板重拼提示词。"""

    asset = _asset(status="ready")
    monkeypatch.setattr(projects, "build_asset_image_prompt", lambda *args, **kwargs: "模板新提示词")
    monkeypatch.setattr(projects, "_effective_style", lambda *args, **kwargs: None)
    monkeypatch.setattr(projects, "_effective_style_negative", lambda *args, **kwargs: None)

    async def people_names(*args, **kwargs):
        return []

    monkeypatch.setattr(projects, "_people_names", people_names)

    await _patch(monkeypatch, asset, ProjectAssetPatch(description="新的外观描述"))

    assert asset.prompt == "模板新提示词"
    assert asset.status == "pending"


@pytest.mark.asyncio
async def test_prompt_absent_never_touches_status(monkeypatch):
    """只换音色时前端不带 prompt —— 状态保持原样。"""

    asset = _asset(status="ready")

    await _patch(monkeypatch, asset, ProjectAssetPatch(voice_key="v_lin"))  # type: ignore[arg-type]

    assert asset.status == "ready"
    assert asset.voice_key == "v_lin"


@pytest.mark.asyncio
async def test_changing_library_voice_keeps_uploaded_reference(monkeypatch):
    asset = _asset(audio_url="/uploads/actor.wav", audio_seconds=8, audio_status="ready")
    await _patch(monkeypatch, asset, ProjectAssetPatch(voice_key="male_young"))
    assert (asset.audio_url, asset.audio_seconds, asset.audio_status) == ("/uploads/actor.wav", 8, "ready")
    await _patch(monkeypatch, asset, ProjectAssetPatch(audio_url=""))
    assert asset.audio_url is None and asset.audio_status != "ready"


@pytest.mark.asyncio
async def test_changing_voice_invalidates_old_audio(monkeypatch):
    """新音色不能再挂着上一条男/女声文件给用户试听。"""

    asset = _asset(
        status="ready",
        voice_key="female_warm",
        audio_status="ready",
        audio_url="/static/old-female.wav",
        audio_seconds=4.02,
        audio_asset_id="old-audio",
    )

    await _patch(monkeypatch, asset, ProjectAssetPatch(voice_key="sao_kirito_v2"))

    assert asset.voice_key == "sao_kirito_v2"
    assert asset.audio_status == "pending"
    assert asset.audio_url is None
    assert asset.audio_seconds is None
    assert asset.audio_asset_id is None
    assert asset.status == "ready"


@pytest.mark.asyncio
async def test_style_change_invalidates_ready_images(monkeypatch):
    """换画风后旧图必须进入待重出，否则一键生成会把它当成已完成而跳过。"""

    asset = _asset(prompt="旧画风。苏念：描述")
    session = FakeRestyleSession([asset])
    project = SimpleNamespace(
        id="p1",
        config_json={"style_key": "painterly-3d-series"},
    )

    async def people_names(*args, **kwargs):
        return ["苏念"]

    monkeypatch.setattr(projects, "_people_names", people_names)

    await projects._restyle_assets(session, project, "旧画风", "新画风")

    assert asset.status == "pending"
    assert "新画风" in asset.prompt
    assert "【画风锚点】" in asset.prompt


@pytest.mark.asyncio
@pytest.mark.parametrize("url,expected", [
    ("/static/done.png", []),
    ("/static/new.png", ["a1"]),
])
async def test_replacing_image_invalidates_dependent_frames_only_on_change(
    monkeypatch, url, expected,
):
    asset = _asset()
    invalidated = []

    async def invalidate(session, item, *, previous):
        assert previous.image_url == "/static/done.png"
        invalidated.append(item.id)

    monkeypatch.setattr(projects, "invalidate_asset_visuals", invalidate)
    await _patch(monkeypatch, asset, ProjectAssetPatch(image_url=url))
    assert invalidated == expected
    assert asset.image_url == url
    assert asset.asset_id == ("photo" if url == "/static/new.png" else None)
    assert asset.status == "ready"
