"""图片核对必须与当前工作流的角色、场景和图位选择一致，不触发生成。"""

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
import pytest_asyncio
from fastapi import HTTPException
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.api import projects
from app.models import Base, ComfyWorkflow, ModelEntry, Project, ProjectAsset, ProjectClip, ProjectEpisode, ProjectFragment, TaskRun
from app.services import model_catalog, storage
from app.services.ark import chenyu
from app.services.tasks.context import TaskContext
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


async def render_context(db):
    task = TaskRun(id="task", user_id="u", domain="comic", task_type="render_episode", status="running",
                   payload={"project_id": "p", "episode_id": "e", "render_parent_id": "parent", "fragment_ids": ["f"]})
    db.add_all([task, TaskRun(id="parent", user_id="u", domain="comic", task_type="render_episode", status="running")])
    await db.flush()
    return TaskContext(session=db, task=task, user=SimpleNamespace(id="u"))


async def submit(db, monkeypatch):
    """执行出片处理器，截获交给 ComfyUI 子任务的实参。"""
    queue = AsyncMock(return_value=SimpleNamespace(id="child"))
    monkeypatch.setattr(comic, "create_task_run", queue)
    monkeypatch.setattr(comic, "pick_model", AsyncMock(side_effect=AssertionError("已有官方稿，不应调用模型")))
    monkeypatch.setattr(comic, "_prev_clip_scene_frame", AsyncMock(return_value=None))
    await comic.ComicRenderEpisode()._run(await render_context(db))
    queue.assert_awaited_once()
    return queue.call_args.kwargs["payload"]


@pytest.mark.asyncio
@pytest.mark.parametrize("mode,expected", [(None, "bust.png"), ("sheet", "coat.png")])
async def test_t8_character_references_match_preview_and_render_with_opening(shot, monkeypatch, tmp_path, mode, expected):
    db, clip, frag, _ = shot
    entry = ModelEntry(provider_key="chenyu-t8", upstream_model=chenyu.MODEL, display_name="T8",
                       scene="video_generation", **model_catalog.entry_defaults("video_generation", chenyu.MODEL, "T8"))
    if mode:
        entry.capabilities = {**entry.capabilities, "character_reference_mode": mode}
    project = await db.get(Project, "p")
    project.config_json = {"episode_video_models": {"e": entry.model_str}}
    frag.first_frame_origin = "manual"
    frag.first_frame_url = "https://example.invalid/opening.jpg"
    frag.character_asset_ids = ["green"]
    clip.prompt = "Scene：@车厢\nCharacters：@青禾\nObjects：@背包\nH3 Mode：T2VA\nintegrated_multimodal_description:\n[Shot 1] On the train."
    ctx = await render_context(db)
    monkeypatch.setattr(storage, "local_path", lambda url: tmp_path / "coat.png" if str(url).endswith("/coat.png") else None)
    monkeypatch.setattr(storage, "is_single_character_reference", lambda path: False)
    monkeypatch.setattr(storage, "crop_character_bust", lambda path: tmp_path / "bust.png")
    monkeypatch.setattr(storage, "public_url", lambda path: "/bust.png")
    monkeypatch.setattr(h3_precompile, "h3_system_prompt", AsyncMock(return_value="local"))
    monkeypatch.setattr(comic, "pick_model", AsyncMock(return_value=entry))
    monkeypatch.setattr(comic, "get_ark_client", lambda key: SimpleNamespace(protocol="openai", base_url=chenyu.BASE_URL))
    compiled = await h3_precompile.h3_compile_inputs(db, project, clip, entry, require_workbench=False)
    handler = comic.ComicRenderEpisode()
    handler._queue_comfy_video = AsyncMock(return_value=comic.TaskOutcome.awaiting("test"))
    await handler._run(ctx)
    payload = handler._queue_comfy_video.await_args.kwargs
    assert payload["first_frame_url"] == frag.first_frame_url
    assert "Characters：<Picture 2>" in payload["prompt"]
    for refs in (compiled.pictures, payload["reference_image_urls"]):
        assert [u.rsplit("/", 1)[-1] for u in refs] == [expected, "train.png", "bag.png"]


@pytest.mark.asyncio
@pytest.mark.parametrize("dynamic", [True, False])
async def test_manual_opening_repeated_in_extras_never_takes_two_slots(shot, monkeypatch, dynamic):
    db, clip, frag, workflow = shot
    workflow.field_map = {**workflow.field_map, "frame_slots": dynamic}
    frag.first_frame_origin = "manual"
    frag.first_frame_url = "https://example.invalid/opening.jpg"
    frag.character_asset_ids = ["green"]
    frag.ref_image_urls = [frag.first_frame_url, frag.first_frame_url]
    clip.prompt = "Scene：@车厢\nCharacters：@青禾\nObjects：@背包\nH3 Mode：T2VA\nintegrated_multimodal_description:\n[Shot 1] On the train."
    await db.flush()
    preview = await check(db)
    payload = await submit(db, monkeypatch)
    assert payload["first_frame_url"] == frag.first_frame_url
    assert payload["reference_image_urls"] == [
        storage.absolute_url(u) for u in (["/coat.png", "/train.png", "/bag.png"] if dynamic else ["/coat.png", "/train.png"])
    ]
    assert preview["extras"] == 0
    assert [storage.absolute_url(item["url"]) for item in preview["selected"]] == payload["reference_image_urls"]
    assert f"Characters：<Picture {1 if dynamic else 2}>" in payload["prompt"]
    assert f"Scene：<Picture {2 if dynamic else 3}>" in payload["prompt"]


@pytest.mark.asyncio
async def test_legacy_member_video_tail_occupies_picture_one_in_review_and_submission(shot, monkeypatch):
    db, clip, frag, workflow = shot
    clip.index = frag.index = 2
    frag.character_asset_ids = ["green"]
    workflow.field_map = {**workflow.field_map, "frame_slots": False}
    clip.prompt = "Scene：@车厢\nCharacters：@青禾\nObjects：@背包\nH3 Mode：T2VA\nintegrated_multimodal_description:\n[Shot 1] On the train."
    tail = "https://example.invalid/last.jpg"
    db.add_all([
        ProjectClip(id="prior", index=1, project_id="p", episode_id="e", video_status="pending"),
        ProjectFragment(id="first", index=1, project_id="p", episode_id="e", clip_id="prior", status="ready",
                        video_url="https://example.invalid/first.mp4", last_frame_url=tail),
    ])
    await db.flush()
    monkeypatch.setattr(comic, "_requires_previous_frame", AsyncMock(return_value=True))
    preview = await check(db)
    payload = await submit(db, monkeypatch)
    assert payload["first_frame_url"] == tail and "Characters：<Picture 2>" in payload["prompt"]
    assert preview["frame"] == "previous" and preview["frame_slot"] is True
    assert [storage.absolute_url(item["url"]) for item in preview["selected"]] == payload["reference_image_urls"]


@pytest.mark.asyncio
@pytest.mark.parametrize("edited,expected", [(False, "night"), (True, "day")])
async def test_old_header_review_uses_saved_shot_lighting_until_manually_edited(shot, monkeypatch, edited, expected):
    db, clip, _, _ = shot
    clip.prompt = "Scene：@候车亭·日\nCharacters：@青禾\nObjects：@背包\nH3 Mode：T2VA\nintegrated_multimodal_description:\n[Shot 1] Under the shelter."
    clip.prompt_edited = edited
    clip.shots = [{**clip.shots[0], "scene_name": "候车亭·夜", "scene_time": "夜"}]
    clip.referenced_asset_ids = []
    db.add_all([ProjectAsset(id=aid, project_id="p", kind="scene", name=label, image_url=f"/{aid}.png")
                for aid, label in (("day", "候车亭·日"), ("night", "候车亭·夜"))])
    await db.flush()
    preview = await check(db)
    assert not clip.referenced_asset_ids and not db.dirty
    payload = await submit(db, monkeypatch)
    assert [item["id"] for item in preview["selected"] if item["kind"] == "scene"] == [expected]
    assert storage.absolute_url(f"/{expected}.png") in payload["reference_image_urls"]
    assert [storage.absolute_url(item["url"]) for item in preview["selected"]] == payload["reference_image_urls"]


@pytest.mark.asyncio
@pytest.mark.parametrize("clip_status,member_status", [("stale", "ready"), ("ready", "pending")])
async def test_legacy_tail_waits_for_a_complete_current_video(shot, monkeypatch, clip_status, member_status):
    db, clip, frag, workflow = shot
    clip.index = frag.index = 3
    workflow.field_map = {**workflow.field_map, "frame_slots": False}
    db.add_all([
        ProjectClip(id="prior", index=1, project_id="p", episode_id="e", video_status=clip_status),
        ProjectFragment(id="first", index=1, project_id="p", episode_id="e", clip_id="prior", status=member_status,
                        video_url="https://example.invalid/old.mp4"),
        ProjectFragment(id="last", index=2, project_id="p", episode_id="e", clip_id="prior", status="ready",
                        video_url="https://example.invalid/ok.mp4", last_frame_url="https://example.invalid/last.jpg"),
    ])
    await db.flush()
    monkeypatch.setattr(comic, "_requires_previous_frame", AsyncMock(return_value=True))
    preview = await check(db)
    assert preview["frame"] == "waiting" and preview["frame_slot"] is False
    sampled = []
    monkeypatch.setattr(storage, "local_path", sampled.append)
    await comic._prev_clip_scene_frame(db, None, clip)
    assert sampled == []
    assert await comic._prev_clip_last_frame(db, clip) is None


@pytest.mark.asyncio
@pytest.mark.parametrize("legacy_current,legacy_next", [(False, True), (True, False)])
async def test_first_last_submits_next_opening_across_legacy_and_clip_video(shot, monkeypatch, legacy_current, legacy_next):
    from app.services import clip_repair

    db, clip, frag, _ = shot
    clip.prompt = "Scene：@车厢\nCharacters：@青禾\nObjects：@背包\nH3 Mode：T2VA\nintegrated_multimodal_description:\n[Shot 1] On the train."
    clip.duration_sec = frag.duration_sec = 5
    frag.index = 1
    frag.first_frame_origin = "first_last"
    if legacy_current:
        frag.video_url = "https://example.invalid/old.mp4"
    next_video = "https://example.invalid/next.mp4"
    opening = "https://example.invalid/opening.jpg"
    db.add_all([
        ProjectClip(id="next", index=2, project_id="p", episode_id="e",
                    video_status="pending" if legacy_next else "ready", video_url=None if legacy_next else next_video),
        ProjectFragment(id="second", index=2, project_id="p", episode_id="e", clip_id="next", status="ready",
                        video_url=next_video if legacy_next else None),
    ])
    extract = AsyncMock(return_value=opening)
    monkeypatch.setattr(clip_repair, "extract_boundary", extract)
    payload = await submit(db, monkeypatch)
    assert payload["last_frame_url"] == opening
    extract.assert_awaited_once_with("u", next_video, last=False)


@pytest.mark.asyncio
@pytest.mark.parametrize("last,slots", [(False, True), (True, True), (True, False)])
async def test_only_terminal_legacy_shot_uses_next_manual_opening_in_frame_slots(shot, monkeypatch, last, slots):
    from app.services import clip_repair

    db, clip, frag, workflow = shot
    workflow.field_map = {**workflow.field_map, "frame_slots": slots, "prompt_optimizer": "workbench"}
    clip.shots = [{**clip.shots[0], "shot_number": n, "start_sec": (n - 1) * 5, "end_sec": n * 5}
                  for n in (1, 2)]
    frag.index = 2 if last else 1
    frag.duration_sec = 5
    frag.first_frame_origin = "first_last"
    opening = "https://example.invalid/chosen.jpg"
    db.add_all([
        ProjectFragment(id="sibling", index=3 - frag.index, clip_id=clip.id, project_id="p", episode_id="e",
                        status="ready", video_url="https://example.invalid/sibling.mp4"),
        ProjectClip(id="next", index=2, project_id="p", episode_id="e", video_status="stale",
                    video_url="https://example.invalid/old.mp4"),
        ProjectFragment(id="third", index=3, project_id="p", episode_id="e", clip_id="next",
                        first_frame_origin="manual", first_frame_url=opening),
    ])
    extract = AsyncMock()
    monkeypatch.setattr(clip_repair, "extract_boundary", extract)
    payload = await submit(db, monkeypatch)
    assert payload["last_frame_url"] == (opening if last and slots else None)
    extract.assert_not_awaited()


@pytest.mark.asyncio
async def test_incomplete_next_clip_never_supplies_an_interior_shot_as_its_opening(shot, monkeypatch):
    from app.services import clip_repair

    db, clip, _, _ = shot
    db.add_all([
        ProjectClip(id="next", index=2, project_id="p", episode_id="e", video_status="ready"),
        ProjectFragment(id="second", index=2, project_id="p", episode_id="e", clip_id="next", status="pending"),
        ProjectFragment(id="third", index=3, project_id="p", episode_id="e", clip_id="next", status="ready",
                        video_url="https://example.invalid/interior.mp4"),
    ])
    await db.flush()
    extract = AsyncMock(return_value="https://example.invalid/wrong.jpg")
    monkeypatch.setattr(clip_repair, "extract_boundary", extract)
    ctx = SimpleNamespace(task=SimpleNamespace(user_id="u"))
    assert await comic._next_clip_opening_frame(ctx, db, clip) is None
    extract.assert_not_awaited()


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
