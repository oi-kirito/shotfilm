"""12-24：跨镜头角色参考的选择与持久化（人物一致性）。

用户为某一镜显式选中角色资产后，持久化在 ProjectFragment.character_asset_ids；
出片选参考图时（_h3_reference_assets / _clip_asset_images_named 及其派生函数）这份显式
选择覆盖本镜的自动文字/在场名单匹配（只管“人物”，场景/道具仍按旧逻辑自动判定）。
None（未设置）时完全不影响旧逻辑 —— 老项目、老分镜继续按原样工作。
"""

import inspect
from types import SimpleNamespace

import pytest
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.models import ProjectAsset, ProjectClip, ProjectFragment
from app.models.base import Base
from app.schemas import FragmentPatch
from app.api.projects import _FRAGMENT_REF_FIELDS, _apply_fragment_fields
from app.api._ser import fragment_out
from app.services.tasks.handlers import comic, h3_precompile


# ---------------------------------------------------------------- 模型 / схема / 序列化（纯单测，无需数据库）

def test_model_has_additive_nullable_column():
    """新列必须是 additive、nullable，默认 None —— 老行读出来不炸、不强制回填。"""
    column = ProjectFragment.__table__.columns["character_asset_ids"]
    assert column.nullable is True
    assert column.default is None or column.default.arg is None


def test_fragment_patch_schema_accepts_character_asset_ids():
    body = FragmentPatch(character_asset_ids=["a1", "b2"])
    assert body.character_asset_ids == ["a1", "b2"]
    # 不传 = 不改动（None），和 ref_image_urls 等字段同一惯例
    assert FragmentPatch().character_asset_ids is None


def test_apply_fragment_fields_stores_and_clears_like_ref_fields():
    assert "character_asset_ids" in _FRAGMENT_REF_FIELDS
    frag = ProjectFragment(id="f1", project_id="p", episode_id="e")
    _apply_fragment_fields(None, frag, {"character_asset_ids": ["a1", "", "b2"]})
    assert frag.character_asset_ids == ["a1", "b2"]
    # 传空列表 = 清空显式选择，退回 None（和 ref_image_urls 同一惯例）
    _apply_fragment_fields(None, frag, {"character_asset_ids": []})
    assert frag.character_asset_ids is None
    # 不在 data 里就完全不碰，已有的选择不会被意外清掉
    frag.character_asset_ids = ["a1"]
    _apply_fragment_fields(None, frag, {"body": "正文没变"})
    assert frag.character_asset_ids == ["a1"]


def test_fragment_out_serializes_character_asset_ids():
    assert '"character_asset_ids"' in inspect.getsource(fragment_out)
    frag = ProjectFragment(id="f1", project_id="p", episode_id="e", character_asset_ids=["a1"])
    assert fragment_out(frag)["character_asset_ids"] == ["a1"]
    # 老分镜没设置过这个字段（None）：序列化成空列表，不是 None，前端不用特判
    old = ProjectFragment(id="f2", project_id="p", episode_id="e")
    assert fragment_out(old)["character_asset_ids"] == []


def test_single_fragment_render_path_wires_the_override_through():
    """render_fragment / render_episode 的逐镜出片路径必须把 pending.character_asset_ids
    传给每一处参考图筛选函数；少传一处就会出现“选了角色但出片没生效”的半成品 bug。"""
    src = inspect.getsource(comic.ComicRenderEpisode._run)
    assert 'shot_character_override = getattr(pending, "character_asset_ids", None)' in src
    assert src.count("override_character_ids=shot_character_override") >= 5


# ---------------------------------------------------------------- override 行为（真实 sqlite 内存库）

async def _seeded_session(engine):
    async with engine.begin() as connection:
        await connection.run_sync(Base.metadata.create_all)
    return async_sessionmaker(engine, expire_on_commit=False)


def _char(id_, name, image_url="/img.png"):
    return ProjectAsset(id=id_, project_id="p", kind="character", name=name, image_url=image_url)


@pytest.mark.asyncio
async def test_h3_reference_assets_override_forces_unvoiced_character_and_drops_others():
    """A 在本镜「在场名单」里，B 没有；选中 B 之后——人物参考改按选择走，不再按文字/在场推断，
    所以 B 被强制带入、A（没被选中）被排除；场景/道具不受影响（本用例没有，留给下一条验证）。"""
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    try:
        sessions = await _seeded_session(engine)
        async with sessions() as session:
            session.add_all([
                _char("a", "甲"),
                _char("b", "乙"),
                ProjectClip(
                    id="clip-1", project_id="p", episode_id="ep", index=1,
                    referenced_asset_ids=["a", "b"],
                    shots=[{"character_states": [{"character_name": "甲", "state": "站在窗边"}]}],
                ),
            ])
            await session.flush()
            clip = await session.get(ProjectClip, "clip-1")

            # 向下兼容：不传 override 时完全是旧行为——只有在场的甲
            baseline = await comic._h3_reference_assets(session, clip)
            assert [a.name for a in baseline] == ["甲"]

            # 本镜显式选中乙（哪怕乙没开口、不在在场名单里）：乙必须被强制带入
            overridden = await comic._h3_reference_assets(session, clip, override_character_ids=["b"])
            assert [a.name for a in overridden] == ["乙"]
    finally:
        await engine.dispose()


@pytest.mark.asyncio
async def test_h3_reference_assets_override_supports_multiple_characters_in_one_shot():
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    try:
        sessions = await _seeded_session(engine)
        async with sessions() as session:
            session.add_all([
                _char("a", "甲", "/a.png"), _char("b", "乙", "/b.png"), _char("c", "丙", "/c.png"),
                ProjectClip(id="clip-1", project_id="p", episode_id="ep", index=1,
                            referenced_asset_ids=["a", "b", "c"], shots=[{}]),
            ])
            await session.flush()
            clip = await session.get(ProjectClip, "clip-1")
            assets = await comic._h3_reference_assets(session, clip, override_character_ids=["a", "c"])
            assert {a.name for a in assets} == {"甲", "丙"}
            assert "乙" not in {a.name for a in assets}
    finally:
        await engine.dispose()


@pytest.mark.asyncio
async def test_h3_reference_assets_override_tolerates_deleted_and_imageless_assets():
    """选过的角色后来被删了 / 没有定妆图：不报错、不崩，只是拿不到那张参考图。"""
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    try:
        sessions = await _seeded_session(engine)
        async with sessions() as session:
            session.add_all([
                _char("a", "甲"),
                _char("b", "乙", image_url=None),  # 有文字提到，但没有定妆图
                ProjectClip(id="clip-1", project_id="p", episode_id="ep", index=1,
                            referenced_asset_ids=["a", "b"], shots=[{}]),
            ])
            await session.flush()
            clip = await session.get(ProjectClip, "clip-1")
            # "ghost" 是早已被删除的资产 id（数据库里压根没有这一行）
            assets = await comic._h3_reference_assets(
                session, clip, override_character_ids=["a", "b", "ghost"],
            )
            assert [a.name for a in assets] == ["甲"]  # 乙没图、ghost 不存在，都安全跳过
    finally:
        await engine.dispose()


@pytest.mark.asyncio
async def test_h3_reference_assets_no_characters_in_project_is_safe():
    """项目里压根没有角色素材：override 和自动匹配都应该安静返回空，不抛异常。"""
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    try:
        sessions = await _seeded_session(engine)
        async with sessions() as session:
            session.add_all([
                ProjectClip(id="clip-1", project_id="p", episode_id="ep", index=1,
                            referenced_asset_ids=[], shots=[{}]),
            ])
            await session.flush()
            clip = await session.get(ProjectClip, "clip-1")
            assert await comic._h3_reference_assets(session, clip) == []
            assert await comic._h3_reference_assets(session, clip, override_character_ids=["ghost"]) == []
    finally:
        await engine.dispose()


@pytest.mark.asyncio
async def test_clip_asset_images_named_override_bypasses_text_match():
    """_clip_asset_images_named 平时按“本镜文字真提到的”筛；选中角色后不再看文字，
    哪怕文字只字未提，只要是显式选中的角色就必须带上；没选中的角色即使文字提到也不再自动带入。"""
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    try:
        sessions = await _seeded_session(engine)
        async with sessions() as session:
            session.add_all([
                _char("a", "甲"), _char("b", "乙"),
                ProjectClip(id="clip-1", project_id="p", episode_id="ep", index=1,
                            # shots 留空：_visual_clip_asset_ids 对空 shots 直接放行整组 id，
                            # 这里只想单独验证 text 参数（本镜文字）与 override 的互相覆盖关系。
                            referenced_asset_ids=["a", "b"], shots=[]),
            ])
            await session.flush()

            # 向下兼容：text 只提到甲，不传 override 时只带甲（旧行为）
            baseline = await comic._clip_asset_images_named(session, "clip-1", "甲走进房间")
            assert [name for _, name, _ in baseline] == ["甲"]

            # 本镜文字其实提到甲，但用户显式选中了乙：必须改带乙，不再带甲
            overridden = await comic._clip_asset_images_named(
                session, "clip-1", "甲走进房间", override_character_ids=["b"],
            )
            assert [name for _, name, _ in overridden] == ["乙"]

            # 包一层的 _clip_asset_images（只回 url）行为一致
            urls = await comic._clip_asset_images(
                session, "clip-1", "甲走进房间", override_character_ids=["b"],
            )
            assert urls == [url for url, _, _ in overridden]
    finally:
        await engine.dispose()


@pytest.mark.asyncio
async def test_clip_asset_images_named_override_without_prior_clip_reference():
    """这个角色这一镜才出现、压根没进片段整体的 referenced_asset_ids：显式选择也要能找到图。"""
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    try:
        sessions = await _seeded_session(engine)
        async with sessions() as session:
            session.add_all([
                _char("a", "甲"), _char("b", "乙"),
                ProjectClip(id="clip-1", project_id="p", episode_id="ep", index=1,
                            referenced_asset_ids=["a"], shots=[{}]),  # 乙不在片段引用清单里
            ])
            await session.flush()
            refs = await comic._clip_asset_images_named(
                session, "clip-1", "", override_character_ids=["b"],
            )
            assert [name for _, name, _ in refs] == ["乙"]
    finally:
        await engine.dispose()


@pytest.mark.asyncio
async def test_stale_or_foreign_selections_fall_back_without_using_unrelated_images():
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    try:
        sessions = await _seeded_session(engine)
        async with sessions() as session:
            clip = ProjectClip(id="clip", project_id="p", episode_id="ep", index=1,
                               referenced_asset_ids=["a"], shots=[])
            session.add_all([
                clip, _char("a", "甲"), _char("missing", "乙", None),
                ProjectAsset(id="other", project_id="other-project", kind="character", name="丙", image_url="/c.png"),
                ProjectAsset(id="prop", project_id="p", kind="prop", name="刀", image_url="/knife.png"),
            ])
            await session.flush()
            invalid = ["gone", "missing", "other", "prop"]
            assets = await comic._h3_reference_assets(session, clip, override_character_ids=invalid)
            assert [a.id for a in assets] == ["a"]
            refs = await comic._clip_asset_images_named(session, clip.id, override_character_ids=invalid)
            assert [name for _, name, _ in refs] == ["甲"]
    finally:
        await engine.dispose()


@pytest.mark.asyncio
async def test_selected_character_has_a_slot_and_matches_the_numbered_definition():
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    try:
        sessions = await _seeded_session(engine)
        async with sessions() as session:
            clip = ProjectClip(id="clip", project_id="p", episode_id="ep", index=1,
                               referenced_asset_ids=["a", "scene"], shots=[])
            session.add_all([
                clip, _char("a", "甲"), _char("b", "乙", "/b.png"), _char("same", "乙副本", "/b.png"),
                ProjectAsset(id="scene", project_id="p", kind="scene", name="走廊", image_url="/corridor.png"),
            ])
            await session.flush()
            refs = await comic._clip_asset_images_named(session, clip.id, limit=1, override_character_ids=["b"])
            assert [name for _, name, _ in refs] == ["乙"]
            definitions = await comic._reference_definition_block(session, clip, limit=1, override_character_ids=["b"])
            assert [line for line in definitions.splitlines() if line.startswith("参考图第")] == ["参考图第 1 张 = 主体1（乙）"]
            assets = await comic._h3_reference_assets(session, clip, limit=2, override_character_ids=["b", "same"])
            assert [a.id for a in assets] == ["b", "scene"]
            refs = await comic._clip_asset_images_named(session, clip.id, limit=2, override_character_ids=["b", "same"])
            assert [name for _, name, _ in refs] == ["乙", "走廊"]
            definitions = await comic._reference_definition_block(session, clip, limit=2, override_character_ids=["b", "same"])
            assert "参考图第 2 张 = 场景1（走廊）" in definitions
    finally:
        await engine.dispose()


@pytest.mark.asyncio
async def test_whole_clip_and_precompile_use_pinned_cast_plus_other_shots_visible_cast(monkeypatch):
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    try:
        sessions = await _seeded_session(engine)
        async with sessions() as session:
            project = SimpleNamespace(id="p", config_json={}, prod_style="realistic")
            clip = ProjectClip(
                id="clip", project_id="p", episode_id="ep", index=1, duration_sec=6,
                prompt="Scene：@走廊\nCharacters：@乙, @丙\nH3 Mode：T2VA\n"
                       "integrated_multimodal_description:\n[Shot 1] @乙 watches.\n[Shot 2] @丙 enters.",
                referenced_asset_ids=["a", "c", "scene"],
                shots=[{"character_states": [{"character_name": name, "state": "站立"}]} for name in ("甲", "丙")],
            )
            members = [
                ProjectFragment(project_id="p", episode_id="ep", clip_id="clip", index=1, body="甲在等", character_asset_ids=["b"]),
                ProjectFragment(project_id="p", episode_id="ep", clip_id="clip", index=2, body="丙入画"),
            ]
            session.add_all([
                clip, *members, _char("a", "甲", "/a.png"), _char("b", "乙", "/b.png"), _char("c", "丙", "/c.png"),
                ProjectAsset(id="scene", project_id="p", kind="scene", name="走廊", image_url="/scene.png"),
            ])
            await session.flush()
            async def system(*args):
                return "test"

            monkeypatch.setattr(h3_precompile, "h3_system_prompt", system)
            workflow = SimpleNamespace(workflow_json={}, field_map={})
            result = await h3_precompile.h3_compile_inputs(session, project, clip, workflow, require_workbench=False)
            assert [url.split("/")[-1] for url in result.pictures] == ["b.png", "c.png", "scene.png"]
            assert "Characters：<Picture 1>, <Picture 2>" in result.source
            assert "Scene：<Picture 3>" in result.source
            assert "<Picture 1> 是角色乙" in result.source
            assert members[1].character_asset_ids is None

            # 旧稿没有结构化镜头时，未指定角色的镜头应从分镜原文匹配。
            clip.shots = []
            assert await comic._clip_character_override(session, clip, members) == ["b", "c"]
    finally:
        await engine.dispose()


@pytest.mark.asyncio
async def test_pinned_character_uses_the_clip_costume_without_replacing_the_default():
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    try:
        sessions = await _seeded_session(engine)
        async with sessions() as session:
            actor = _char("a", "甲", "/casual.png")
            actor.looks = [{"id": "coat", "url": "/coat.png", "label": "外套"}]
            clip = ProjectClip(id="clip", project_id="p", episode_id="ep", index=1,
                               asset_looks={"a": {"look": "coat"}}, referenced_asset_ids=["a"])
            session.add_all([actor, clip])
            await session.flush()
            refs = await comic._clip_asset_images_named(session, clip.id, override_character_ids=["a"])
            h3 = await comic._h3_reference_assets(session, clip, override_character_ids=["a"])
            assert refs[0][0].endswith("/coat.png")
            assert h3[0].image_url == "/coat.png"
            assert actor.image_url == "/casual.png"
    finally:
        await engine.dispose()


def test_override_default_keeps_signature_backward_compatible():
    """新参数必须有默认值、放在关键字参数位置 —— 老调用方（不传它）一个字符都不用改。"""
    for fn in (
        comic._h3_reference_assets,
        comic._h3_reference_images,
        comic._clip_asset_images_named,
        comic._clip_asset_images,
        comic._muse_video_references,
        comic._agnes_video_references,
    ):
        params = inspect.signature(fn).parameters
        assert "override_character_ids" in params
        assert params["override_character_ids"].default is None
        assert params["override_character_ids"].kind == inspect.Parameter.KEYWORD_ONLY
