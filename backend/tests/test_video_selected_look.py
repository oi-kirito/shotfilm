"""首帧构图、出片参考图和提示词共用用户选中的角色与形象。"""

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
import pytest_asyncio
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.api import projects as api
from app.models import Asset, Project, ProjectAsset, ProjectClip, ProjectEpisode, ProjectFragment, TaskRun
from app.models.base import Base
from app.schemas import ProjectAssetPatch
from app.services.tasks.context import TaskContext
from app.services.tasks.handlers import comic


DEFAULT = "https://example.invalid/default.png"
CASUAL = "https://example.invalid/casual.png"
OTHER = "https://example.invalid/other.png"
OPENING = "https://example.invalid/opening.png"


@pytest_asyncio.fixture
async def scene():
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    try:
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)
        async with async_sessionmaker(engine, expire_on_commit=False)() as db:
            hero = ProjectAsset(
                id="hero", project_id="p", kind="character", name="林川", image_url=DEFAULT,
                description="浓直眉，穿黑色长袍。；性格：寡言",
                looks=[{"id": "formal", "label": "正装", "url": DEFAULT},
                       {"id": "casual", "label": "便装", "url": CASUAL}],
                look_plans=[
                    {"label": "正装", "look_id": "formal", "from_episode": 1, "desc": "穿黑色长袍"},
                    {"label": "便装", "look_id": "casual", "from_episode": 2, "desc": "穿靛蓝交领短褐、炭灰布裤"},
                ],
            )
            clip = ProjectClip(
                id="clip", project_id="p", episode_id="ep", index=1, duration_sec=5,
                shots=[{"shot_number": 1, "start_sec": 0, "end_sec": 5, "visual_content": "林川望向窗外。",
                        "character_states": [{"character_name": "林川", "state": "站立"}]}],
                referenced_asset_ids=["hero"], asset_looks={"hero": {"look": "casual"}},
            )
            member = ProjectFragment(id="m", project_id="p", episode_id="ep", clip_id=clip.id, index=1,
                                     duration_sec=5, frame_prompt="林川望向窗外。", video_prompt="林川望向窗外。",
                                     body="林川望向窗外。")
            task = TaskRun(id="t", user_id="u", domain="comic", task_type="render_fragment", status="running",
                           payload={"project_id": "p", "episode_id": "ep", "render_parent_id": "parent"})
            db.add_all([
                Project(id="p", user_id="u", prod_style="realistic"),
                ProjectEpisode(id="ep", project_id="p", index=1),
                TaskRun(id="parent", user_id="u", domain="comic", task_type="render_episode", status="running"),
                ProjectAsset(id="other", project_id="p", kind="character", name="老周", image_url=OTHER,
                             description="深棕夹克"),
                hero, clip, member, task,
            ])
            await db.commit()
            yield TaskContext(db, task, SimpleNamespace(id="u")), hero, clip, member
    finally:
        await engine.dispose()


@pytest.mark.asyncio
@pytest.mark.parametrize("manual", [True, False])
async def test_plan_and_manual_looks_match_h3_and_other_video_descriptions(scene, manual):
    ctx, hero, clip, member = scene
    db = ctx.session
    if not manual:
        clip.asset_looks = None
        (await db.get(ProjectEpisode, "ep")).index = 2
        await db.flush()

    assert await comic._h3_reference_images(db, clip) == [CASUAL]
    h3, _ = await comic._clip_video_prompt(db, clip, [member], profile=comic.H3)
    definitions = await comic._reference_definition_block(db, clip)
    refs, agnes = await comic._agnes_video_references(
        db, clip, entry=SimpleNamespace(upstream_model="agnes-flash"), first_frame=None,
        scene_anchor=None, audio_refs=[], project_id="p", extra_urls=[], crop_bust=False,
    )
    assert refs == [CASUAL]
    for text in (h3, definitions, agnes):
        assert "靛蓝交领短褐" in text and "浓直眉" in text
        assert "黑色长袍" not in text and "寡言" not in text
    assert "林川 wears a short hip-length jacket" in h3 and "林川 wears a long robe" not in h3
    assert hero.image_url == DEFAULT and "黑色长袍" in hero.description
    assert not db.dirty


@pytest.mark.asyncio
async def test_manual_look_without_a_plan_does_not_reapply_default_clothes(scene):
    ctx, hero, clip, _ = scene
    hero.look_plans = None
    refs = await comic._clip_asset_images_named(ctx.session, clip.id)
    assert refs[0][0] == CASUAL
    assert "便装" in refs[0][2] and "浓直眉" in refs[0][2] and "黑色长袍" not in refs[0][2]


@pytest.mark.asyncio
async def test_legacy_mentions_do_not_reinsert_an_unselected_character_or_default_costume(scene):
    ctx, hero, clip, _ = scene
    hero.image_url = None  # 主图被移除，仍有片段选定的便装图。
    await ctx.session.flush()
    text, refs = await comic._expand_asset_refs(
        ctx.session, "p", "@林川望向@老周。", clip=clip, override_character_ids=["hero"],
    )
    assert refs == [CASUAL]
    assert "靛蓝交领短褐" in text and "黑色长袍" not in text and "深棕夹克" not in text
    assert "寡言" not in text and "老周" in text


@pytest.mark.asyncio
@pytest.mark.parametrize("chosen,expected", [(["other"], OTHER), (["removed"], CASUAL)])
async def test_legacy_frame_fallback_accepts_only_valid_pins(scene, chosen, expected):
    ctx, _, clip, _ = scene
    clip.referenced_asset_ids = []
    clip.shots = []
    refs = await comic._assets_named_in_text(
        ctx.session, "p", "林川望向窗外", clip=clip, override_character_ids=chosen,
    )
    assert [url for url, _, _ in refs] == [expected]


@pytest.mark.asyncio
async def test_rebuilding_opening_uses_the_shot_pin_and_keeps_manual_frame(scene, monkeypatch):
    ctx, _, clip, member = scene
    member.character_asset_ids = ["other"]
    model = SimpleNamespace(provider_key="test", upstream_model="image")
    image = AsyncMock(return_value=SimpleNamespace(data=b"stub"))
    monkeypatch.setattr(comic, "pick_model", AsyncMock(return_value=model))
    monkeypatch.setattr(comic, "get_ark_client", lambda _: None)
    monkeypatch.setattr(comic, "generate_image", image)
    monkeypatch.setattr(comic.storage, "save_bytes", lambda *_a, **_kw: (None, OPENING))
    project = await ctx.session.get(Project, "p")
    for _ in range(2):
        assert await comic._generate_first_frame_only(ctx, ctx.session, project, member) == OPENING
    image.assert_awaited_once()
    assert image.call_args.kwargs["ref_images"] == [OTHER]
    assert clip.referenced_asset_ids == ["hero"]


@pytest.fixture
def muse(monkeypatch):
    request = AsyncMock(return_value={"id": "job"})
    client = SimpleNamespace(protocol="muse2api", enabled=True, request=request, base_url="https://example.invalid")
    model = SimpleNamespace(provider_key="test", upstream_model="muse-video", capabilities={"video_protocol": "muse2api"})
    image = AsyncMock(return_value=SimpleNamespace(data=b"stub"))
    monkeypatch.setattr(comic, "pick_model", AsyncMock(return_value=model))
    monkeypatch.setattr(comic, "get_ark_client", lambda _: client)
    monkeypatch.setattr(comic, "generate_image", image)
    monkeypatch.setattr(comic.storage, "save_bytes", lambda *_a, **_kw: (None, OPENING))
    return image, request


@pytest.mark.asyncio
@pytest.mark.parametrize("pinned", [True, False])
async def test_muse_submission_uses_the_same_cast_for_opening_and_video(scene, muse, pinned):
    ctx, _, clip, member = scene
    image, request = muse
    if pinned:
        # 旧分镜只写了另一个人，手选的林川不在旧引用清单里。
        clip.referenced_asset_ids = ["other"]
        clip.shots = [{"shot_number": 1, "start_sec": 0, "end_sec": 5, "visual_content": "老周望向窗外。"}]
        member.character_asset_ids = ["hero"]
        await ctx.session.flush()
    result = await comic.ComicRenderEpisode()._run(ctx)
    assert result.upstream_task_id == "job"
    request.assert_awaited_once()
    video = request.call_args.kwargs["json_body"]
    assert video["images"] == [OPENING, CASUAL]
    assert "图2：林川" in video["prompt"]
    image.assert_awaited_once()
    assert image.call_args.kwargs["ref_images"] == [CASUAL]
    assert "图1=林川" in image.call_args.kwargs["prompt"]
    for text in (video["prompt"], image.call_args.kwargs["prompt"]):
        assert "靛蓝交领短褐" in text and "黑色长袍" not in text


@pytest.mark.asyncio
@pytest.mark.parametrize("mode,source", [("image", "new"), ("image", "auto"), ("video", "auto")])
async def test_later_member_retry_starts_from_its_own_shot(scene, muse, mode, source):
    ctx, _, clip, first = scene
    image, request = muse
    clip.index = first.index = 2
    first.continuity_key = "same"
    first.status, first.video_url = "ready", "https://example.invalid/first.mp4"
    second = ProjectFragment(
        id="m2", project_id="p", episode_id="ep", clip_id=clip.id, index=3,
        duration_sec=5, frame_prompt="老周看着门口。", video_prompt="老周看着门口。", body="老周看着门口。",
        status="pending",
    )
    clip.shots = [{**clip.shots[0], "scene_name": "书房"}, {
        "shot_number": 2, "start_sec": 5, "end_sec": 10, "opening_composition": "老周侧身靠着门框",
        "character_states": [{"character_name": "老周", "state": "倚门"}],
    }]
    clip.referenced_asset_ids = ["hero", "other"]
    # 首镜能接上段，第二镜已切至另一个人，不能套用首镜的接戏结论。
    previous = ProjectClip(
        id="previous", project_id="p", episode_id="ep", index=1, shots=clip.shots[:1],
        video_status="ready", video_url="https://example.invalid/prior.mp4", last_frame_url=CASUAL,
    )
    ctx.session.add_all([previous, second, ProjectFragment(
        id="m0", project_id="p", episode_id="ep", clip_id=previous.id, index=1, continuity_key="same",
    )])
    ctx.task.payload = {
        **ctx.task.payload, "mode": mode, "fragment_ids": [second.id], "first_frame_source": source,
    }
    await ctx.session.commit()
    assert await comic.can_auto_continue_previous_frame(ctx.session, clip, previous)

    await comic.ComicRenderEpisode()._run(ctx)
    image.assert_awaited_once()
    assert image.call_args.kwargs["ref_images"] == [OTHER]
    prompt = image.call_args.kwargs["prompt"]
    assert "老周侧身靠着门框" in prompt and "图1=老周" in prompt and "林川" not in prompt
    assert second.first_frame_url == OPENING and not first.first_frame_url
    if mode == "video":
        assert request.call_args.kwargs["json_body"]["images"] == [OPENING, OTHER]
    else:
        request.assert_not_awaited()
        assert second.first_frame_origin == "manual"


@pytest.mark.asyncio
@pytest.mark.parametrize("origin", ["auto", "first_last", "manual"])
@pytest.mark.parametrize("change", ["look", "plan", "voice", "character", "image", "unchanged"])
async def test_only_changed_visual_inputs_drop_cached_openings(scene, origin, change):
    ctx, hero, clip, member = scene
    member.first_frame_url, member.first_frame_origin, member.status = OPENING, origin, "framed"
    member.character_asset_ids = ["hero"]
    if change in ("plan", "voice"):
        clip.asset_looks = None
    await ctx.session.flush()
    if change in ("look", "unchanged"):
        await api.set_clip_looks("p", "ep", api.ClipLookIn(
            clip_ids=[clip.id], asset_id=hero.id, look_id="formal" if change == "look" else "casual",
        ), ctx.user, ctx.session)
    elif change in ("plan", "voice"):
        plan = {**hero.look_plans[0], "voice_key": "child"}
        if change == "plan":
            plan["look_id"] = "casual"
        await api.put_asset_look_plans("p", hero.id, api.LookPlansIn(plans=[plan]), ctx.user, ctx.session)
    else:
        # 单镜修改参考图不能丢弃已有成片。
        member.video_url = "https://example.invalid/old.mp4"
        edits = {"character_asset_ids": ["other"]} if change == "character" else {"ref_image_urls": [OTHER]}
        api._apply_fragment_fields(ctx.session, member, edits)
        assert member.video_url == "https://example.invalid/old.mp4"
    if change == "unchanged":
        api._apply_fragment_fields(ctx.session, member, {"character_asset_ids": ["hero"], "ref_image_urls": []})
    preserved = origin == "manual" or change in ("unchanged", "voice")
    assert member.first_frame_origin == origin
    assert member.first_frame_url == (OPENING if preserved else None)
    assert member.status == ("framed" if preserved else "pending")


@pytest.mark.asyncio
@pytest.mark.parametrize("origin", ["auto", "first_last"])
async def test_retry_after_look_change_uses_new_image_and_keeps_old_video(scene, muse, origin):
    ctx, hero, clip, member = scene
    image, request = muse
    member.first_frame_origin = origin
    member.first_frame_url = "https://example.invalid/old-opening.png"
    clip.video_url, clip.video_status = "https://example.invalid/old.mp4", "ready"
    await api.set_clip_looks("p", "ep", api.ClipLookIn(
        clip_ids=[clip.id], asset_id=hero.id, look_id="formal",
    ), ctx.user, ctx.session)
    assert clip.video_status == "stale"
    await comic.ComicRenderEpisode()._run(ctx)
    image.assert_awaited_once()
    assert image.call_args.kwargs["ref_images"] == [DEFAULT]
    assert request.call_args.kwargs["json_body"]["images"] == [OPENING, DEFAULT]
    assert clip.video_url == "https://example.invalid/old.mp4"
    assert member.first_frame_origin == origin


@pytest.mark.asyncio
async def test_clip_retry_does_not_borrow_a_later_auto_frame_after_cast_change(scene, muse):
    ctx, _, clip, first = scene
    image, request = muse
    first.first_frame_url = "https://example.invalid/old-opening.png"
    clip.shots = [*clip.shots, {"shot_number": 2, "start_sec": 5, "end_sec": 10, "visual_content": "老周开门。"}]
    later = ProjectFragment(
        id="m2", project_id="p", episode_id="ep", clip_id=clip.id, index=2, duration_sec=5,
        body="老周开门。", first_frame_url="https://example.invalid/later.png", first_frame_origin="auto",
    )
    ctx.session.add(later)
    api._apply_fragment_fields(ctx.session, first, {"character_asset_ids": ["hero"]})
    await ctx.session.flush()
    await comic.ComicRenderEpisode()._run(ctx)
    image.assert_awaited_once()
    assert image.call_args.kwargs["ref_images"] == [CASUAL]
    assert request.call_args.kwargs["json_body"]["images"][0] == OPENING
    assert later.first_frame_url == "https://example.invalid/later.png"


@pytest.mark.asyncio
@pytest.mark.parametrize("frame", ["书房内，阿川左手提着背包。", ""])
async def test_switching_from_lightweight_storyboard_keeps_visual_refs_in_muse_and_agnes(scene, muse, frame):
    ctx, hero, clip, first = scene
    image, request = muse
    room = ProjectAsset(id="room", project_id="p", name="书房", kind="scene", image_url="https://example.invalid/room.png")
    bag = ProjectAsset(id="bag", project_id="p", name="背包", kind="prop", image_url="https://example.invalid/bag.png")
    ctx.session.add_all([room, bag])
    first.body = "场景：书房\n△ 林川提着背包。\n老周（画外音）：我到了。"
    hero.aliases = ["阿川"]
    first.frame_prompt = frame
    first.video_prompt = "林川放下背包。"
    actors = [hero, await ctx.session.get(ProjectAsset, "other"), bag, room]
    clip.shots = comic._official_member_shots([first], actors)
    clip.referenced_asset_ids = ["hero", "other", "bag", "room"]
    await ctx.session.flush()
    await comic.ComicRenderEpisode()._run(ctx)
    expected = [CASUAL, bag.image_url, room.image_url]
    assert request.call_args.kwargs["json_body"].get("images") == [OPENING, *expected]
    assert image.call_args.kwargs["ref_images"] == expected
    opening_prompt = image.call_args.kwargs["prompt"]
    assert (frame or "林川提着背包") in opening_prompt and "老周" not in opening_prompt
    agnes, notes = await comic._agnes_video_references(
        ctx.session, clip, entry=SimpleNamespace(upstream_model="agnes-flash"), first_frame=None,
        scene_anchor=None, audio_refs=[], project_id="p", extra_urls=[], crop_bust=False,
    )
    assert agnes == expected
    assert "<Picture 1>：林川" in notes and "<Picture 2>：背包" in notes and "<Picture 3>：书房" in notes
    assert "老周" not in notes


@pytest.mark.asyncio
async def test_pin_in_one_shot_does_not_promote_a_remote_speaker_in_another(scene, muse):
    ctx, hero, clip, first = scene
    _, request = muse
    first.character_asset_ids = ["hero"]
    caller = ProjectAsset(id="voice", project_id="p", name="小陈", kind="character",
                          image_url="https://example.invalid/voice.png")
    listener = await ctx.session.get(ProjectAsset, "other")
    listener.aliases = ["周老板"]
    second = ProjectFragment(
        id="m2", project_id="p", episode_id="ep", clip_id=clip.id, index=2, duration_sec=5,
        body="△ 周老板侧耳听。\n小陈（画外音）：我到了。",
    )
    ctx.session.add_all([caller, second])
    clip.shots = [*clip.shots, *comic._official_member_shots([second], [hero, listener, caller])]
    clip.referenced_asset_ids = ["hero", "voice", "other"]
    await ctx.session.flush()
    await comic.ComicRenderEpisode()._run(ctx)
    assert request.call_args.kwargs["json_body"]["images"] == [OPENING, CASUAL, OTHER]
    override = await comic._clip_character_override(ctx.session, clip, [first, second])
    assert override == ["hero", "other"]
    assert await comic._h3_reference_images(ctx.session, clip, limit=2, override_character_ids=override) == [CASUAL, OTHER]


@pytest.mark.asyncio
async def test_location_in_unpinned_shot_does_not_add_its_owner_to_the_cast(scene):
    ctx, hero, clip, first = scene
    first.character_asset_ids = ["hero"]
    room = ProjectAsset(id="room", project_id="p", name="老周书房", kind="scene", image_url="https://example.invalid/room.png")
    second = ProjectFragment(index=2, body="场景：老周书房\n△ 空镜，窗户开着。")
    ctx.session.add(room)
    clip.shots = [*clip.shots, *comic._official_member_shots([second], [hero, room])]
    clip.referenced_asset_ids = ["hero", "other", "room"]
    await ctx.session.flush()
    assert await comic._clip_character_override(ctx.session, clip, [first, second]) == ["hero"]


@pytest.mark.asyncio
@pytest.mark.parametrize("action", ["upload", "switch", "clear", "delete_current", "delete_selected", "delete_asset"])
async def test_asset_change_invalidates_only_the_look_actually_in_use(scene, action):
    ctx, hero, clip, member = scene
    db = ctx.session
    clip.video_status, clip.video_url, clip.last_frame_url = "ready", "/old.mp4", "/tail.jpg"
    member.first_frame_url, member.status = OPENING, "ready"
    before = clip.version
    await db.flush()
    if action == "upload":
        await api.patch_project_asset("p", hero.id, ProjectAssetPatch(image_url="/new.jpg"), ctx.user, db)
    elif action == "switch":
        await api.use_project_asset_look("p", hero.id, "casual", ctx.user, db)
    elif action == "clear":
        await api.clear_project_asset_image("p", hero.id, ctx.user, db)
    elif action == "delete_asset":
        await api.delete_project_asset("p", hero.id, ctx.user, db)
    else:
        await api.delete_project_asset_look("p", hero.id, "casual" if action == "delete_selected" else "formal", ctx.user, db)
    changed = action in ("delete_selected", "delete_asset")
    assert clip.version == before + int(changed)
    assert clip.video_url == "/old.mp4" and clip.video_status == ("stale" if changed else "ready")
    assert clip.last_frame_url == (None if changed else "/tail.jpg")
    assert member.first_frame_url == (None if changed else OPENING)


@pytest.mark.asyncio
@pytest.mark.parametrize("action", ["upload", "choose", "plan"])
@pytest.mark.parametrize("manual", [False, True])
async def test_only_member_pin_still_tracks_the_selected_image(scene, action, manual):
    ctx, hero, clip, member = scene
    hero.look_plans, clip.asset_looks = None, None
    clip.referenced_asset_ids = ["other"]
    member.character_asset_ids = ["hero"]
    member.first_frame_url, member.first_frame_origin = OPENING, "manual" if manual else "auto"
    clip.video_url, clip.video_status = "/old.mp4", "ready"
    before = clip.version
    await ctx.session.flush()
    if action == "upload":
        await api.patch_project_asset("p", hero.id, ProjectAssetPatch(image_url=CASUAL), ctx.user, ctx.session)
    elif action == "choose":
        result = await api.set_clip_looks("p", "ep", api.ClipLookIn(
            clip_ids=[clip.id], asset_id=hero.id, look_id="casual",
        ), ctx.user, ctx.session)
        assert result["changed"] == [clip.index] and not result["skipped"]
    else:
        await api.put_asset_look_plans("p", hero.id, api.LookPlansIn(plans=[
            {"id": "plan", "label": "便装", "from_episode": 1, "look_id": "casual"},
        ]), ctx.user, ctx.session)
    assert clip.version == before + 1 and clip.video_status == "stale"
    assert member.first_frame_url == (OPENING if manual else None)
    assert await comic._h3_reference_images(ctx.session, clip, override_character_ids=["hero"]) == [CASUAL]


@pytest.mark.asyncio
async def test_binding_a_newly_generated_look_invalidates_only_affected_episodes(scene):
    ctx, hero, clip, first = scene
    db = ctx.session
    hero.look_plans = [
        {"id": "p1", "label": "正装", "look_id": "formal", "from_episode": 1},
        {"id": "p2", "label": "雨衣", "from_episode": 2},
    ]
    clip.asset_looks = None
    first.first_frame_url = OPENING
    second = ProjectClip(id="c2", project_id="p", episode_id="ep2", index=1, referenced_asset_ids=["hero"],
                         video_url="/old.mp4", video_status="rendering", version=3)
    member = ProjectFragment(id="m2", project_id="p", episode_id="ep2", index=1, clip_id="c2",
                             status="rendering", first_frame_url=OPENING)
    db.add_all([ProjectEpisode(id="ep2", project_id="p", index=2), second, member,
                Asset(id="out", user_id="u", url="/raincoat.png"),
                TaskRun(id="child", user_id="u", domain="comfyui", task_type="generate",
                        status="succeeded", result={"assets": [{"id": "out"}]})])
    ctx.task.result = {"project_id": "p", "project_asset_id": hero.id, "child_task_id": "child",
                       "plan_only": True, "look_plan_id": "p2", "look_plan_label": "雨衣"}
    await db.commit()
    out = await comic.ComicExtractAssets().poll(ctx)
    assert out.status == "requeued"
    assert first.first_frame_url == OPENING and hero.image_url == DEFAULT
    assert second.version == 4 and member.first_frame_url is None
    assert second.video_status == member.status == "rendering" and second.video_url == "/old.mp4"


@pytest.mark.asyncio
@pytest.mark.parametrize("preload", [False, True])
async def test_member_pinned_look_change_breaks_auto_continuation(scene, preload):
    ctx, _, clip, member = scene
    db = ctx.session
    clip.index = member.index = 2
    clip.referenced_asset_ids = ["other"]
    member.character_asset_ids, member.continuity_key = ["hero"], "window"
    clip.shots = [{**clip.shots[0], "scene_name": "书房"}]
    prev = ProjectClip(id="prior", project_id="p", episode_id="ep", index=1, shots=clip.shots,
                       referenced_asset_ids=["other"])
    first = ProjectFragment(id="first", project_id="p", episode_id="ep", clip_id=prev.id, index=1,
                            character_asset_ids=["hero"], continuity_key="window")
    db.add_all([prev, first])
    await db.flush()
    loaded = await comic.load_junction_episode(
        db, await db.get(Project, "p"), 1, [prev, clip], {prev.id: [first], clip.id: [member]},
    ) if preload else None
    assert not await comic._requires_previous_frame(db, clip, prev, loaded=loaded)
    prev.asset_looks = clip.asset_looks
    assert await comic._requires_previous_frame(db, clip, prev, loaded=loaded)
