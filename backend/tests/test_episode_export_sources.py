"""整集预览、后台拼接、剪映共用的成片选择规则。"""

from dataclasses import asdict
from unittest.mock import AsyncMock, Mock

import pytest
from fastapi import HTTPException

from app.api import projects
from app.models import Project, ProjectClip, ProjectEpisode, ProjectFragment
from app.services import episode_assembly, storage, video_concat
from app.services.episode_assembly import assemble_episode
from app.services.episode_export import collect_episode_segments, restore_segments, snapshot_segments
from app.services.jianying_export import build_jianying_draft
from app.services.tasks.handlers import comic
from app.services.video_concat import plan_segments
from test_video_selected_look import scene


@pytest.fixture
def media(tmp_path, monkeypatch):
    monkeypatch.setattr(storage, "static_root", lambda: tmp_path)
    monkeypatch.setattr(storage, "user_dir", lambda _: tmp_path)
    monkeypatch.setattr(video_concat, "ffmpeg_missing_message", lambda *args: None)
    monkeypatch.setattr(storage, "concat_videos", Mock(side_effect=AssertionError("预检不应拼接")))

    def create(name):
        file = tmp_path / name
        file.write_bytes(b"stub")
        return storage.public_url(file)

    return create


@pytest.mark.asyncio
async def test_retired_or_unrelated_segments_do_not_reenter_export(scene, media):
    ctx, _, clip, member = scene
    db = ctx.session
    clip.video_url, clip.video_status = media("current.mp4"), "ready"
    db.add_all([
        ProjectClip(id="retired", project_id="p", episode_id="ep", index=1,
                    is_current=False, video_status="ready", video_url=media("retired.mp4")),
        ProjectClip(id="foreign", project_id="another", episode_id="ep", index=1,
                    video_status="ready", video_url=media("foreign.mp4")),
    ])
    await db.flush()
    ep = await db.get(ProjectEpisode, "ep")
    plan = await collect_episode_segments(db, ep)
    assert [s.clip_id for s in plan] == [clip.id]
    assert [p.name for p in plan[0].paths] == ["current.mp4"]
    assert [c["id"] for c in await projects._episode_clips(db, ep)] == [clip.id]
    with pytest.raises(HTTPException, match="所选片段") as error:
        await projects.export_episode(
            "p", "ep", ctx.user, db, projects.EpisodeExportIn(clip_ids=["retired"], preflight=True),
        )
    assert error.value.status_code == 400


@pytest.mark.asyncio
async def test_lost_selected_version_never_falls_back_to_an_unrelated_old_movie(scene, media):
    ctx, _, clip, member = scene
    db = ctx.session
    clip.video_url, clip.video_status = "/static/missing.mp4", "ready"
    member.video_url, member.status = media("older-shot.mp4"), "ready"
    second = ProjectClip(id="next", project_id="p", episode_id="ep", index=2,
                         video_status="ready", video_url=media("next.mp4"), duration_sec=4)
    db.add(second)
    await db.flush()
    ep = await db.get(ProjectEpisode, "ep")
    segments = await collect_episode_segments(db, ep)
    assert segments[0].reason == "成片文件丢失" and not segments[0].paths
    assert [s.index for s in plan_segments(restore_segments(snapshot_segments(segments)), skip_missing=True).included] == [2]
    draft, _, missing = build_jianying_draft([asdict(s) for s in segments], name="本集")
    assert missing == [{"index": 1, "reason": "成片文件丢失"}]
    assert len(draft["tracks"][0]["segments"]) == 1
    with pytest.raises(HTTPException, match="成片文件丢失"):
        await assemble_episode(db, await db.get(Project, "p"), ep,
                               projects.EpisodeExportIn(allow_preview=True), require_complete=True)
    preflight = await projects.export_episode("p", "ep", ctx.user, db, projects.EpisodeExportIn(preflight=True))
    assert preflight["missing_clips"] == 1 and preflight["requires_confirmation"]


@pytest.mark.asyncio
async def test_legacy_index_only_shots_are_included_in_order_without_borrowing_other_episodes(scene, media):
    ctx, _, clip, member = scene
    db = ctx.session
    member.video_url, member.status = media("first.mp4"), "ready"
    member.clip_index, member.clip_id = 1, None
    db.add_all([
        ProjectFragment(id="last", project_id="p", episode_id="ep", index=3,
                        clip_id=clip.id, clip_index=1, status="ready", video_url=media("last.mp4")),
        ProjectFragment(id="detached", project_id="p", episode_id="ep", index=2,
                        clip_index=0, status="ready", video_url=media("detached.mp4")),
        ProjectFragment(id="wrong", project_id="p", episode_id="another", index=4,
                        clip_id=clip.id, clip_index=1, status="ready", video_url=media("wrong.mp4")),
    ])
    await db.flush()
    ep = await db.get(ProjectEpisode, "ep")
    segment, = await collect_episode_segments(db, ep, [clip.id])
    assert segment.ready and not segment.stale
    assert [p.name for p in segment.paths] == ["first.mp4", "last.mp4"]
    assert segment.included_shots == [1, 3]
    assert (await projects._episode_clips(db, ep))[0]["source_segment_ids"] == [member.id, "last"]


@pytest.mark.asyncio
@pytest.mark.parametrize("mode,state", [
    ("clip", "rendering"), ("clip", "failed_hard"), ("member", "failed"), ("member", "rendering"),
])
async def test_replacement_in_progress_or_failed_keeps_a_warned_preview(scene, media, mode, state):
    ctx, _, clip, member = scene
    db = ctx.session
    if mode == "clip":
        clip.video_url, clip.video_status = media("old.mp4"), state
    else:
        member.video_url, member.status = media("old.mp4"), state
    await db.flush()
    ep = await db.get(ProjectEpisode, "ep")
    segment, = await collect_episode_segments(db, ep)
    assert segment.ready and segment.stale
    assert [p.name for p in segment.paths] == ["old.mp4"]
    preflight = await projects.export_episode("p", "ep", ctx.user, db, projects.EpisodeExportIn(preflight=True))
    assert preflight["requires_confirmation"] and preflight["stale_clips"] == 1
    with pytest.raises(HTTPException, match="旧稿"):
        await projects.export_episode("p", "ep", ctx.user, db)
    with pytest.raises(HTTPException, match="旧稿"):
        await assemble_episode(db, await db.get(Project, "p"), ep,
                               projects.EpisodeExportIn(allow_preview=True), require_complete=True)


@pytest.mark.asyncio
async def test_one_click_missing_file_does_not_promise_all_files_are_present(monkeypatch):
    from test_episode_parallel_render import Session, clip, context

    current, member = clip(1, ready=True)
    ctx = context(Session([current], [member]))
    ctx.task.task_type = "auto_episode"
    reason = "第 1 段成片文件丢失"
    monkeypatch.setattr(episode_assembly, "assemble_episode", AsyncMock(side_effect=HTTPException(409, reason)))
    out = await comic.ComicRenderEpisode()._schedule_videos(ctx)
    assert out.status == "failed" and reason in out.error
    assert "成片都在" not in out.error and "不用重新出片" not in out.error
