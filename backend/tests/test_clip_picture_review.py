"""图片核对必须与当前工作流的角色、场景和图位选择一致，不触发生成。"""

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
import pytest_asyncio
from fastapi import HTTPException
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.api import projects
from app.models import Base, ComfyWorkflow, Project, ProjectAsset, ProjectClip, ProjectEpisode, ProjectFragment
from app.services import model_catalog, storage
from app.services.tasks.handlers import comic, h3_precompile


@pytest_asyncio.fixture
async def shot():
    engine = create_async_engine("sqlite+aiosqlite://")
    try:
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)
        async with async_sessionmaker(engine, expire_on_commit=False).begin() as db:
            workflow = ComfyWorkflow(id="h3", user_id="u", name="多参考", output_type="video",
                                     workflow_json={"1": {"class_type": "MiniMaxH3ReferenceToVideo", "inputs": {}}},
                                     field_map={"frame_slots": True, "reference_images": {"paths": ["a", "b", "c"]}})
            clip = ProjectClip(id="c", index=1, project_id="p", episode_id="e",
                               shots=[{"scene_name": "车厢", "visual_content": "青禾背着背包上车。", "character_states": [
                                   {"character_name": "青禾"}, {"character_name": "阿渡", "state": "仅画外音"}]}],
                               asset_looks={"green": {"look": "coat", "url": "/coat.png"}},
                               referenced_asset_ids=["home", "voice", "bag", "green", "train", "empty", "copy"])
            frag = ProjectFragment(id="f", clip_id="c", project_id="p", episode_id="e", body="青禾上车。")
            db.add_all([
                Project(id="p", user_id="u", config_json={"episode_video_models": {"e": "__comfy_workflow__:h3"}}),
                ProjectEpisode(id="e", project_id="p", index=1), clip, frag, workflow,
                ProjectAsset(id="green", project_id="p", kind="character", name="青禾", image_url="/base.png",
                             looks=[{"id": "coat", "url": "/coat.png", "label": "风衣", "source": "upload", "at": 2}]),
                ProjectAsset(id="voice", project_id="p", kind="character", name="阿渡", image_url="/voice.png"),
                ProjectAsset(id="home", project_id="p", kind="scene", name="老屋", image_url="/home.png"),
                ProjectAsset(id="train", project_id="p", kind="scene", name="车厢", image_url="/train.png"),
                ProjectAsset(id="bag", project_id="p", kind="prop", name="背包", image_url="/bag.png"),
                ProjectAsset(id="copy", project_id="p", kind="prop", name="背包副本", image_url="/bag.png"),
                ProjectAsset(id="empty", project_id="p", kind="prop", name="车票"),
            ])
            await db.flush()
            yield db, clip, frag, workflow
    finally:
        await engine.dispose()


async def check(db, model=None):
    return await projects.clip_picture_check("p", "c", SimpleNamespace(id="u"), db, model)


@pytest.mark.asyncio
async def test_review_uses_the_render_order_and_explains_scene_voice_and_duplicate_filters(shot, monkeypatch):
    db, clip, frag, workflow = shot
    generate = AsyncMock(side_effect=AssertionError("核对不可触发生成"))
    monkeypatch.setattr(comic, "create_task_run", generate)
    result = await check(db)
    render = await comic._h3_reference_assets(db, clip, limit=3)
    assert result["model"] == workflow.name and result["capacity"] == 3
    assert [item["id"] for item in result["selected"]] == [a.id for a in render] == ["green", "train", "bag"]
    # 重复的道具图不应挤占图位，更不能让场景与角色的编号互换。
    clip.referenced_asset_ids = clip.referenced_asset_ids[:-1]
    assert [a.id for a in await comic._h3_reference_assets(db, clip, limit=3)] == [a.id for a in render]
    await db.refresh(clip)
    assert result["selected"][0]["url"] == "/coat.png"
    assert result["selected"][0]["look"] == "风衣"
    skipped = {item["id"]: item["reason"] for item in result["skipped"]}
    assert "出镜" in skipped["voice"] and "场景" in skipped["home"]
    assert "缺图" in skipped["empty"] and "背包" in skipped["copy"]
    assert not db.dirty and not db.new and not db.deleted
    assert (await db.get(ProjectAsset, "green")).image_url == "/base.png"
    generate.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("by_plan", [True, False])
async def test_selected_look_still_applies_when_current_portrait_is_missing(shot, by_plan):
    db, clip, frag, workflow = shot
    green = await db.get(ProjectAsset, "green")
    green.image_url = None
    if by_plan:
        clip.asset_looks = None
        green.look_plans = [{"label": "风衣", "from_episode": 1, "look_id": "coat"}]
    frag.character_asset_ids = ["green"]
    await db.flush()
    override = await comic._clip_character_override(db, clip, [frag])
    assert override == ["green"]
    for refs in (await comic._h3_reference_assets(db, clip, override_character_ids=override),
                 await comic._visual_reference_assets(db, clip, "", None, override)):
        assert refs[0].id == "green" and refs[0].image_url == "/coat.png"
    review = await check(db)
    assert review["selected"][0]["url"] == "/coat.png"
    assert green.image_url is None and not db.dirty


@pytest.mark.asyncio
async def test_old_official_draft_resolves_mentions_without_saving(shot):
    db, clip, frag, workflow = shot
    clip.referenced_asset_ids = []
    clip.prompt = "Scene：@车厢\nCharacters：@小青\nObjects：@背包\nH3 Mode：T2VA\nintegrated_multimodal_description:\n[Shot 1] On the train."
    (await db.get(ProjectAsset, "green")).aliases = ["小青"]
    await db.flush()
    preview = await check(db)
    assert not clip.referenced_asset_ids and not db.dirty
    assert [a["id"] for a in preview["selected"]] == ["green", "train", "bag"]
    project = await db.get(Project, "p")
    await comic._official_submit_text(db, clip, clip.prompt, project=project, limit=3, offset=0, members=[frag])
    render = await comic._h3_reference_assets(db, clip, limit=3, members=[frag])
    assert [a["id"] for a in preview["selected"]] == [a.id for a in render]


@pytest.mark.asyncio
@pytest.mark.parametrize("dynamic", [True, False])
async def test_review_reserves_slots_for_manual_frame_and_extras_and_respects_shot_pins(shot, dynamic):
    db, clip, frag, workflow = shot
    workflow.field_map = {**workflow.field_map, "frame_slots": dynamic}
    frag.first_frame_origin, frag.first_frame_url = "manual", "https://assets.example.invalid/first.jpg"
    frag.character_asset_ids = ["voice"]
    frag.ref_image_urls = ["/extra.jpg", "/extra.jpg"]
    await db.flush()
    result = await check(db)
    assert result["frame"] == "manual"
    assert result["frame_slot"] is not dynamic
    assert result["extras"] == 1
    assert [a["id"] for a in result["selected"]] == (["voice", "train"] if dynamic else ["voice"])
    assert result["selected"][0]["pinned"] is True
    assert any(a["id"] == "bag" and "图位" in a["reason"] for a in result["skipped"])


@pytest.mark.asyncio
@pytest.mark.parametrize("url", ["/coat.png", "/train.png", "/bag.png"])
async def test_duplicate_extra_keeps_the_named_reference_after_bust_crop(shot, monkeypatch, tmp_path, url):
    db, clip, frag, workflow = shot
    frag.ref_image_urls = [url, storage.absolute_url(url)]
    clip.prompt = "Scene：@车厢\nCharacters：@青禾\nObjects：@背包\nH3 Mode：T2VA\nintegrated_multimodal_description:\n[Shot 1] On the train."
    await db.flush()
    original = tmp_path / "coat.png"
    bust = tmp_path / "bust.png"
    monkeypatch.setattr(storage, "local_path", lambda path: original if str(path).endswith("/coat.png") else None)
    monkeypatch.setattr(storage, "is_single_character_reference", lambda path: False)
    monkeypatch.setattr(storage, "crop_character_bust", lambda path: bust)
    monkeypatch.setattr(storage, "public_url", lambda path: "/bust.png")
    monkeypatch.setattr(h3_precompile, "h3_system_prompt", AsyncMock(return_value="local"))
    review = await check(db)
    assert review["extras"] == 0
    assert [a["id"] for a in review["selected"]] == ["green", "train", "bag"]
    compiled = await h3_precompile.h3_compile_inputs(
        db, await db.get(Project, "p"), clip, workflow, require_workbench=False,
    )
    assert [u.rsplit("/", 1)[-1] for u in compiled.pictures] == ["bust.png", "train.png", "bag.png"]
    assert "Characters：<Picture 1>" in compiled.source and "Scene：<Picture 2>" in compiled.source
    assert "Objects：<Picture 3>" in compiled.source


@pytest.mark.asyncio
async def test_review_ignores_foreign_assets_and_does_not_reveal_another_users_workflow(shot):
    db, clip, _, workflow = shot
    workflow.user_id = "other"
    clip.referenced_asset_ids = ["foreign"]
    db.add(ProjectAsset(id="foreign", project_id="x", kind="character", name="其他项目", image_url="/secret.png"))
    await db.flush()
    with pytest.raises(HTTPException) as exc:
        await check(db)
    assert exc.value.status_code == 404 and workflow.name not in exc.value.detail
    workflow.user_id = "u"
    await db.flush()
    result = await check(db)
    assert not result["selected"] and "其他项目" not in str(result) and "/secret" not in str(result)


@pytest.mark.asyncio
async def test_review_on_other_models_marks_candidates_without_promising_final_image_numbers(shot, monkeypatch):
    db, *_ = shot
    entry = SimpleNamespace(display_name="视频 A", upstream_model="vid", capabilities={}, provider_key="local")
    monkeypatch.setattr(model_catalog, "resolve", AsyncMock(return_value=entry))
    monkeypatch.setattr(comic, "get_ark_client", lambda _: SimpleNamespace(protocol="ark"))
    result = await check(db, "local:vid")
    assert result["model"] == "视频 A"
    assert result["numbered"] is False
    assert {a["id"] for a in result["selected"]} == {"green", "train", "bag"}
