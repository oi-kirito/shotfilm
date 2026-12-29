"""首帧选择、起幅人数和造型必须在写稿与实际送图时保持一致。"""

from types import SimpleNamespace

import pytest

from app.models import Project, ProjectAsset
from app.services.tasks.handlers import comic
from test_prompt_adjustment import OUTPUT, _submit, scene as official_scene
from test_video_selected_look import CASUAL, OPENING, muse, scene


pytestmark = pytest.mark.asyncio


@pytest.mark.parametrize("origin", ["manual", "first_last", "auto", "none"])
async def test_structured_rewrite_only_discards_derived_frames(scene, origin):
    ctx, _, clip, member = scene
    member.first_frame_origin, member.first_frame_url, member.status = origin, OPENING, "framed"
    prepared = {"title": "推窗", "prompt": "窗前近景", "shots": [{**clip.shots[0], "opening_composition": "近景，林川扶着窗台"}],
                "referenced_asset_ids": ["hero"], "duration_sec": 5, "base_settings": {}, "atmosphere_and_image_quality": {}}
    await comic._apply_clip_prompt_update(ctx.session, clip, [member], prepared)
    assert "窗台" in member.frame_prompt
    assert member.first_frame_origin == origin
    assert member.first_frame_url == (OPENING if origin == "manual" else None)
    assert member.status == ("framed" if origin == "manual" else "pending")


@pytest.mark.parametrize("origin", ["manual", "first_last", "auto"])
async def test_official_rewrite_discards_old_automatic_composition(official_scene, origin):
    db, project, clip, member = official_scene
    member.first_frame_origin, member.first_frame_url, member.status = origin, OPENING, "framed"
    ctx = await _submit(official_scene)
    await comic._generate_official_h3_impl(ctx, project, clip, [member], [], SimpleNamespace(workflow_json={}, field_map={}))
    assert member.first_frame_origin == origin
    assert member.first_frame_url == (OPENING if origin == "manual" else None)
    assert member.status == ("framed" if origin == "manual" else "pending")


async def test_unchanged_official_prompt_keeps_automatic_frame(official_scene):
    db, project, clip, member = official_scene
    clip.prompt = OUTPUT
    member.first_frame_origin, member.first_frame_url, member.status = "auto", OPENING, "framed"
    ctx = await _submit(official_scene)
    await comic._generate_official_h3_impl(ctx, project, clip, [member], [], SimpleNamespace(workflow_json={}, field_map={}))
    assert member.first_frame_url == OPENING and member.status == "framed"


@pytest.mark.parametrize("mode", ["image", "video", "legacy"])
async def test_selected_look_applies_to_opening_state_without_losing_wet_sleeves(scene, muse, mode):
    ctx, _, clip, member = scene
    original = "黑色长袍，袖口湿透"
    clip.shots = [{**clip.shots[0], "start_state": {"characters": [
        {"character_name": "林川", "costume": original, "right_hand": "握伞"},
    ]}}]
    if mode == "legacy":
        member.video_url = "https://example.invalid/old.mp4"
    await ctx.session.flush()
    if mode == "image":
        await comic._generate_first_frame_only(ctx, ctx.session, await ctx.session.get(Project, "p"), member)
    else:
        await comic.ComicRenderEpisode()._run(ctx)
    image, request = muse
    image.assert_awaited_once()
    actual = image.await_args.kwargs
    assert actual["ref_images"] == [CASUAL]
    assert "黑色长袍" not in actual["prompt"]
    assert all(word in actual["prompt"] for word in ("靛蓝交领短褐", "袖口湿透", "握伞"))
    if mode != "image":
        video = request.await_args.kwargs["json_body"]["prompt"]
        assert "黑色长袍" not in video
        assert all(word in video for word in ("靛蓝交领短褐", "袖口湿透", "握伞"))
    assert clip.shots[0]["start_state"]["characters"][0]["costume"] == original


async def test_cast_is_not_restricted_to_actors_with_portrait_images(scene, muse):
    ctx, _, clip, member = scene
    clip.shots = [{**clip.shots[0], "character_states": [
        {"character_name": "林川", "state": "指向窗外"}, {"character_name": "老周", "state": "点头"},
    ]}]
    clip.referenced_asset_ids = ["hero", "other"]
    (await ctx.session.get(ProjectAsset, "other")).image_url = None
    await ctx.session.flush()
    await comic._generate_first_frame_only(ctx, ctx.session, await ctx.session.get(Project, "p"), member)
    image, _ = muse
    actual = image.await_args.kwargs
    assert actual["ref_images"] == [CASUAL]
    assert "只出现 2 人：林川、老周" in actual["prompt"]
    assert "本镜出现的人物：林川；" not in actual["prompt"]
