"""历史成片和在途成片必须对应出片时的参考素材，不能沿用另一版的首帧。"""

from unittest.mock import AsyncMock, Mock

import pytest
from sqlalchemy import select

from app.api import projects
from app.models import Project, ProjectClip, ProjectFragment
from app.models.project import ProjectClipVersion
from app.schemas import FragmentPatch
from app.services import media_quality
from app.services.tasks.handlers import comic
from test_video_selected_look import OPENING, OTHER, scene


def _prepare(scene, *, prompt="老人走过石桥。", refs=("other",), manual=False):
    ctx, _, clip, member = scene
    clip.prompt = "人影走过石桥。"
    clip.version = 3
    clip.shots = [{"scene_name": "石桥"}]
    clip.video_url = "https://example.invalid/current.mp4"
    clip.last_frame_url = "https://example.invalid/current.jpg"
    clip.video_status = member.status = "ready"
    member.first_frame_origin = "manual" if manual else "auto"
    member.first_frame_url = OPENING
    ctx.session.add(ProjectClipVersion(
        id="v", project_id="p", clip_id=clip.id, prompt=prompt,
        referenced_asset_ids=list(refs) if refs is not None else None,
        video_url="https://example.invalid/history.mp4",
        last_frame_url="https://example.invalid/history.jpg",
    ))
    return ctx, clip, member


@pytest.mark.asyncio
@pytest.mark.parametrize("prompt,manual", [
    ("人影走过石桥。", False),  # 文字完全相同，只有角色绑定不同。
    ("老人走过石桥。", False),
    ("老人走过石桥。", True),
])
async def test_restore_video_and_prompt_recovers_original_inputs(scene, prompt, manual):
    ctx, clip, member = _prepare(scene, prompt=prompt, manual=manual)
    await ctx.session.flush()
    await projects.restore_clip_render_version("p", clip.id, "v", ctx.user, ctx.session, with_prompt=True)

    assert clip.referenced_asset_ids == ["other"]
    assert clip.prompt == prompt and clip.prompt_edited
    assert member.first_frame_url == (OPENING if manual else None)
    assert clip.version == 4 and clip.video_status == "ready"
    assert await comic._h3_reference_images(ctx.session, clip) == [OTHER]
    snapshots = (await ctx.session.scalars(select(ProjectClipVersion))).all()
    assert len(snapshots) == 2 and sum(v.video_url is None for v in snapshots) == 1
    assert all(v.referenced_asset_ids == ["hero"] and v.prompt == "人影走过石桥。" for v in snapshots)


@pytest.mark.asyncio
@pytest.mark.parametrize("refs", [None, ["removed", "other"]])
async def test_legacy_or_missing_references_cannot_inherit_unrelated_role(scene, refs):
    ctx, clip, member = _prepare(scene, prompt="@老周 走过石桥。", refs=refs)
    await ctx.session.flush()
    versions = (await projects.list_clip_render_versions("p", clip.id, ctx.user, ctx.session))["items"]
    assert [v["referenced_asset_ids"] for v in versions] == [["hero"], refs]
    await projects.restore_clip_render_version("p", clip.id, "v", ctx.user, ctx.session, with_prompt=True)
    assert clip.referenced_asset_ids == ["other"]
    assert clip.video_status == "stale" and clip.version == 4
    assert member.first_frame_url is None
    assert await comic._h3_reference_images(ctx.session, clip) == [OTHER]


@pytest.mark.asyncio
@pytest.mark.parametrize("with_prompt,cut", [(False, False), (True, False), (True, True)])
async def test_swap_invalidates_only_dependent_tail_chain(scene, with_prompt, cut):
    ctx, clip, member = _prepare(scene)
    db = ctx.session
    follower = ProjectClip(
        id="next", project_id="p", episode_id="ep", index=2, version=5, shots=clip.shots,
        video_url="https://example.invalid/next.mp4", video_status="ready",
    )
    opening = ProjectFragment(
        id="m2", project_id="p", episode_id="ep", clip_id="next", index=2,
        first_frame_url=clip.last_frame_url, first_frame_origin="auto", status="ready",
    )
    db.add_all([follower, opening])
    if cut:
        (await db.get(Project, "p")).config_json = {"clip_junctions": {"next": {"break": True}}}
    await db.flush()
    await projects.restore_clip_render_version("p", clip.id, "v", ctx.user, db, with_prompt=with_prompt)

    if not with_prompt:
        assert clip.prompt == "人影走过石桥。" and clip.referenced_asset_ids == ["hero"]
        assert clip.version == 3 and member.first_frame_url == OPENING and clip.video_status == "stale"
    assert follower.video_url == "https://example.invalid/next.mp4"
    assert follower.video_status == ("ready" if cut else "stale")
    assert follower.version == (5 if cut else 6)
    assert opening.first_frame_url == ("https://example.invalid/current.jpg" if cut else None)


@pytest.mark.asyncio
@pytest.mark.parametrize("patch,changed", [
    ({"character_asset_ids": ["other"]}, True),
    ({"ref_image_urls": [OTHER]}, True),
    ({"character_asset_ids": ["hero"]}, False),
    ({"ref_image_urls": []}, False),
])
async def test_finished_video_uses_submitted_reference_version(scene, monkeypatch, tmp_path, patch, changed):
    ctx, _, clip, member = scene
    db = ctx.session
    (await db.get(Project, "p")).config_json = {"local_clip_check": False}
    clip.video_status = member.status = "rendering"
    member.character_asset_ids = ["hero"]
    clip.version = 3
    ctx.task.result = {"prompt_version": 3, "video_prompt": "林川望向窗外。"}
    await db.flush()
    await projects.patch_fragment("p", "ep", member.id, FragmentPatch(**patch), ctx.user, db)
    assert clip.video_status == member.status == "rendering"

    # 不发起生成，模拟已经提交的任务在保存之后返回旧角色成片。
    renderer = comic.ComicRenderEpisode()
    result = tmp_path / "video.mp4", "https://example.invalid/render.mp4"
    monkeypatch.setattr(renderer, "_comfy_asset_media", AsyncMock(return_value=result))
    monkeypatch.setattr(renderer, "_update_comfy_video_asset", AsyncMock())
    monkeypatch.setattr(comic, "_clip_qa_gate", AsyncMock(return_value=None))
    monkeypatch.setattr(comic, "_attach_narration_subtitles", AsyncMock(return_value=result))
    monkeypatch.setattr(comic, "_persist_last_frame", AsyncMock(return_value=None))
    monkeypatch.setattr(media_quality, "save_media_review", Mock())
    await renderer._poll_clip(ctx, clip.id, "submitted", comfy_asset=object())
    assert clip.video_url == result[1]
    assert clip.video_status == ("stale" if changed else "ready")
    assert clip.version == (4 if changed else 3)


@pytest.mark.asyncio
async def test_same_inputs_and_new_reference_after_completed_render_do_not_rewrite_history(scene):
    ctx, clip, member = _prepare(scene, prompt="人影走过石桥。", refs=["hero"])
    await ctx.session.flush()
    await projects.restore_clip_render_version("p", clip.id, "v", ctx.user, ctx.session, with_prompt=True)
    assert member.first_frame_url == OPENING and clip.version == 3
    snapshots = (await ctx.session.scalars(select(ProjectClipVersion))).all()
    assert len(snapshots) == 1 and snapshots[0].video_url
    await projects.patch_fragment(
        "p", "ep", member.id, FragmentPatch(character_asset_ids=["other"]), ctx.user, ctx.session,
    )
    assert clip.video_status == "ready" and clip.version == 3
    assert member.character_asset_ids == ["other"] and member.first_frame_url is None
