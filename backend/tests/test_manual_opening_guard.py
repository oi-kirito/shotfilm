"""用户指定的开场图不能悄悄换成自动生成，也不能在丢失时照常提交视频。"""

from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from app.api import projects
from app.models import ProjectAsset, ProjectEpisode, ProjectFragment
from app.schemas import ClipPatch, FragmentPatch
from app.services.tasks.context import HandlerError
from app.services.tasks.handlers import comic
from test_clip_picture_review import check, shot, submit
from test_video_selected_look import OPENING, muse, scene


pytestmark = pytest.mark.asyncio
MISSING = "/static/missing-opening.png"


@pytest.mark.parametrize("route", ["review", "clip", "shot"])
async def test_missing_manual_opening_is_reported_before_h3_submission(shot, monkeypatch, route):
    db, clip, frag, _ = shot
    frag.first_frame_origin, frag.first_frame_url = "manual", MISSING
    if route == "shot":
        frag.video_url = "https://example.invalid/old.mp4"
    clip.prompt = ("Scene：@车厢\nCharacters：@青禾\nObjects：@背包\nH3 Mode：T2VA\n"
                   "integrated_multimodal_description:\n[Shot 1] On the train.")
    await db.flush()
    if route == "review":
        with pytest.raises(HTTPException, match="手动首帧") as error:
            await check(db)
        assert error.value.status_code == 409 and "参考方式" in error.value.detail
    else:
        with pytest.raises(HandlerError, match="手动首帧"):
            await submit(db, monkeypatch)
        comic.create_task_run.assert_not_awaited()
    assert frag.first_frame_origin == "manual" and frag.first_frame_url == MISSING


@pytest.mark.parametrize("legacy", [False, True])
async def test_missing_manual_opening_does_not_trigger_fallback_image_generation(scene, muse, legacy):
    ctx, _, _, member = scene
    member.first_frame_origin, member.first_frame_url = "manual", MISSING
    if legacy:
        member.video_url = "https://example.invalid/old.mp4"
    await ctx.session.flush()
    image, request = muse
    with pytest.raises(HandlerError, match="手动首帧"):
        await comic.ComicRenderEpisode()._run(ctx)
    image.assert_not_awaited()
    request.assert_not_awaited()
    assert member.first_frame_origin == "manual" and member.first_frame_url == MISSING


async def test_fresh_reset_checks_unavailable_inputs_before_clearing_existing_videos(scene):
    ctx, _, clip, member = scene
    member.first_frame_origin, member.first_frame_url = "manual", MISSING
    clip.video_url, clip.video_status = "/static/current.mp4", "ready"
    await ctx.session.flush()
    with pytest.raises(HandlerError, match="手动首帧"):
        await comic.reset_episode_renders(ctx.session, await ctx.session.get(ProjectEpisode, "ep"))
    assert clip.video_url == "/static/current.mp4" and clip.video_status == "ready"
    assert member.first_frame_url == MISSING and member.first_frame_origin == "manual"


async def test_manual_opening_stops_being_usable_if_saved_file_is_empty(shot, tmp_path, monkeypatch):
    db, _, member, _ = shot
    monkeypatch.setattr(comic.storage, "static_root", lambda: tmp_path)
    (tmp_path / "empty.png").touch()
    member.first_frame_origin, member.first_frame_url = "manual", "/static/empty.png"
    await db.flush()
    with pytest.raises(HTTPException, match="手动首帧"):
        await check(db)


@pytest.mark.parametrize("mode", ["manual", "first_last", "none", "auto"])
async def test_frame_text_edit_clears_derived_picture_only(scene, mode):
    ctx, _, _, member = scene
    member.first_frame_origin, member.first_frame_url, member.status = mode, OPENING, "framed"
    await projects.patch_fragment("p", "ep", member.id, FragmentPatch(frame_prompt="换为俯拍窗台。"),
                                  ctx.user, ctx.session)
    assert member.first_frame_origin == mode
    assert member.first_frame_url == (OPENING if mode == "manual" else None)
    assert member.status == ("framed" if mode == "manual" else "pending")


@pytest.mark.parametrize("mode", ["auto", "none", "first_last"])
async def test_switch_from_manual_updates_submission_version_and_unlocks_recovery(shot, mode):
    db, clip, member, _ = shot
    member.first_frame_origin, member.first_frame_url = "manual", MISSING
    member.status = clip.video_status = "rendering"
    user = SimpleNamespace(id="u")
    patch = ClipPatch(first_frame_mode=mode, expected_version=clip.version)
    out = await projects.patch_clip("p", "c", patch, user, db)
    assert out["clip"]["version"] == patch.expected_version + 1
    assert member.first_frame_origin == mode and member.first_frame_url is None
    assert clip.video_status == member.status == "rendering"
    assert (await check(db))["frame"] != "manual"
    with pytest.raises(HTTPException) as error:
        await projects.patch_clip("p", "c", patch, user, db)
    assert error.value.status_code == 409
    # 重复选择同一策略不再清除新合成的开场图。
    member.first_frame_url = OPENING
    await projects.patch_clip("p", "c", ClipPatch(first_frame_mode=mode), user, db)
    assert member.first_frame_url == OPENING and clip.version == patch.expected_version + 1


def _manual_patch(**updates):
    return ClipPatch(**{
        "expected_version": 1, "first_frame_asset_id": "green",
        "first_frame_asset_url": "/static/current.png", **updates,
    })


@pytest.mark.parametrize("origin", ["manual", "auto"])
async def test_set_existing_project_image_and_send_that_exact_frame(shot, monkeypatch, tmp_path, origin):
    db, clip, member, _ = shot
    monkeypatch.setattr(comic.storage, "static_root", lambda: tmp_path)
    monkeypatch.setattr(comic.storage, "media_aspect_issue", lambda *_: None)
    (tmp_path / "current.png").write_bytes(b"frame")
    (await db.get(ProjectAsset, "green")).image_url = "/static/current.png"
    member.first_frame_origin, member.first_frame_url = origin, MISSING
    clip.video_url, clip.video_status = "/old.mp4", "ready"
    clip.prompt = ("Scene：@车厢\nCharacters：@青禾\nObjects：@背包\nH3 Mode：T2VA\n"
                   "integrated_multimodal_description:\n[Shot 1] On the train.")
    user = SimpleNamespace(id="u")
    result = await projects.patch_clip("p", clip.id, _manual_patch(), user, db)
    assert result["clip"]["version"] == 2 and clip.video_status == "stale"
    assert clip.video_url == "/old.mp4"
    assert member.first_frame_origin == "manual" and member.first_frame_url == "/static/current.png"
    assert (await check(db))["frame"] == "manual"
    with pytest.raises(HTTPException) as conflict:
        await projects.patch_clip("p", clip.id, _manual_patch(), user, db)
    assert conflict.value.status_code == 409
    payload = await submit(db, monkeypatch)
    assert payload["first_frame_url"] == member.first_frame_url


@pytest.mark.parametrize("old_mode", ["manual", "none", "first_last"])
async def test_choose_one_opening_for_a_merged_clip(shot, tmp_path, monkeypatch, old_mode):
    db, clip, member, _ = shot
    monkeypatch.setattr(comic.storage, "static_root", lambda: tmp_path)
    monkeypatch.setattr(comic.storage, "probe_media", lambda _: {"width": 1920, "height": 1080})
    (tmp_path / "current.png").write_bytes(b"frame")
    (await db.get(ProjectAsset, "green")).image_url = "/static/current.png"
    member.first_frame_origin = old_mode
    other = ProjectFragment(id="second", project_id="p", episode_id="e", clip_id="c", index=2,
                            first_frame_origin=old_mode, first_frame_url=OPENING, status="framed")
    db.add(other)
    await db.flush()
    await projects.patch_clip("p", clip.id, _manual_patch(), SimpleNamespace(id="u"), db)
    assert member.first_frame_origin == "manual" and member.first_frame_url == "/static/current.png"
    assert other.first_frame_url is None and other.first_frame_origin == "auto" and other.status == "pending"
    assert not comic._clip_wants_last_frame([member, other])


async def test_wrong_aspect_rejects_new_selection_without_clearing_previous_input(shot, tmp_path, monkeypatch):
    db, clip, member, _ = shot
    monkeypatch.setattr(comic.storage, "static_root", lambda: tmp_path)
    monkeypatch.setattr(comic.storage, "probe_media", lambda _: {"width": 1080, "height": 1920})
    (tmp_path / "current.png").write_bytes(b"frame")
    (await db.get(ProjectAsset, "green")).image_url = "/static/current.png"
    member.first_frame_origin, member.first_frame_url = "manual", OPENING
    await db.flush()
    with pytest.raises(HTTPException, match="画幅不符") as conflict:
        await projects.patch_clip("p", "c", _manual_patch(), SimpleNamespace(id="u"), db)
    assert conflict.value.status_code == 409
    assert member.first_frame_url == OPENING and member.first_frame_origin == "manual" and clip.version == 1


@pytest.mark.parametrize("fields", [
    {"first_frame_mode": "auto"}, {"first_frame_asset_id": None}, {"first_frame_asset_url": None},
    {"first_frame_asset_url": ""}, {"expected_version": None},
])
async def test_manual_asset_selection_needs_a_checked_pair_and_version(fields):
    with pytest.raises(ValueError):
        _manual_patch(**fields)


@pytest.mark.parametrize("case", [
    "deleted", "foreign", "changed", "remote", "traversal", "drive", "wrong_owner", "missing", "empty",
])
async def test_invalid_asset_cannot_replace_or_read_arbitrary_files(shot, monkeypatch, tmp_path, case):
    db, clip, member, _ = shot
    asset = await db.get(ProjectAsset, "green")
    root = tmp_path / "static"
    root.mkdir()
    monkeypatch.setattr(comic.storage, "static_root", lambda: root)
    url = {"remote": OPENING, "traversal": "/static/../outside.png", "drive": "/static/F:/outside.png",
           "wrong_owner": "/static/generated/another-user/video.png"}.get(
        case, "/static/current.png",
    )
    asset.image_url = "/static/changed.png" if case == "changed" else url
    if case == "foreign":
        asset.project_id = "foreign"
    elif case == "deleted":
        await db.delete(asset)
    if case not in ("missing", "empty"):
        (root / "current.png").write_bytes(b"frame")
    if case == "empty":
        (root / "current.png").touch()
    if case in ("deleted", "foreign", "changed", "remote", "traversal", "drive", "wrong_owner"):
        monkeypatch.setattr(comic.storage, "local_path", lambda _: pytest.fail("未核对素材，不应解析文件路径"))
    member.first_frame_url, member.first_frame_origin = OPENING, "manual"
    await db.flush()
    with pytest.raises(HTTPException) as conflict:
        await projects.patch_clip("p", clip.id, _manual_patch(first_frame_asset_url=url), SimpleNamespace(id="u"), db)
    assert conflict.value.status_code == 409
    assert member.first_frame_url == OPENING and clip.version == 1
