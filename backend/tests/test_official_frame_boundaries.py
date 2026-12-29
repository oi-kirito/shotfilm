"""生成调度、工作台衔接标记与实际引用上一段尾帧的决定必须一致。"""

from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
import pytest_asyncio
from fastapi import HTTPException
from sqlalchemy import event, select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.api.projects import _clip_submissions, _ensure_episode_render_idle, list_clip_junctions
from app.models import Asset, Base, Project, ProjectAsset, ProjectClip, ProjectEpisode, ProjectFragment, TaskRun
from app.services.clip_versions import invalidate_following_clips
from app.services.tasks.context import HandlerError, TaskContext
from app.services.tasks.handlers import comic


def shot(*names, **fields):
    return {"scene_name": "列车", "character_states": [{"character_name": name} for name in names], **fields}


@pytest_asyncio.fixture
async def episode():
    engine = create_async_engine("sqlite+aiosqlite://")
    try:
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)
        async with async_sessionmaker(engine, expire_on_commit=False).begin() as db:
            project = Project(id="p", user_id="u", config_json={"h3_prompt_mode": "official"})
            db.add_all([
                project, ProjectEpisode(id="e", project_id="p", index=1),
                ProjectAsset(id="train", project_id="p", kind="scene", name="列车"),
                ProjectAsset(id="a", project_id="p", kind="character", name="阿澈", image_url="/a.png",
                             looks=[{"id": "coat", "url": "/coat.png", "label": "风衣", "source": "upload", "at": 2}]),
                ProjectAsset(id="b", project_id="p", kind="character", name="小夏", image_url="/b.png"),
            ])
            prev, cur = [ProjectClip(id=f"c{i}", index=i, project_id="p", episode_id="e",
                                     referenced_asset_ids=["train", "a", "b"]) for i in [1, 2]]
            db.add_all([prev, cur])
            for clip in (prev, cur):
                db.add(ProjectFragment(project_id="p", episode_id="e", index=clip.index, clip_index=clip.index,
                                       clip_id=clip.id, duration_sec=4, body="窗外景物掠过。"))
            await db.flush()
            yield db, project, prev, cur
    finally:
        await engine.dispose()


@pytest.mark.asyncio
@pytest.mark.parametrize(("tail", "head", "hold"), [
    (shot("阿澈"), shot("小夏"), False),
    (shot("阿澈", "小夏"), shot("小夏"), False),
    (shot("阿澈"), shot(), False),
    (shot("阿澈"), shot("阿澈", direction={"coverage": "insert"}), False),
    (shot("阿澈", direction={"coverage": "insert"}), shot("阿澈"), False),
    (shot("阿澈"), shot("阿澈"), True),
    (shot("阿澈"), shot("阿澈", "小夏"), True),
    (shot("阿澈"), {"scene_name": "列车"}, True),
])
async def test_silent_reverse_reaction_and_insert_do_not_inherit_the_last_face(episode, tail, head, hold):
    db, project, prev, cur = episode
    prev.shots = [shot("小夏"), tail]
    cur.shots = [head, shot("阿澈")]
    await db.flush()
    assert await comic._requires_previous_frame(db, cur, prev) is hold
    items = (await list_clip_junctions("p", "e", SimpleNamespace(id="u"), db))["items"]
    assert items["c2"]["kind"] == ("continuous" if hold else "cut")
    assert items["c2"]["follows_previous"] is hold
    assert not comic._official_scene_changed(cur, prev, [])
    project.config_json = {"h3_prompt_mode": "official", "clip_junctions": {"c2": {"override": "continuous"}}}
    assert await comic._requires_previous_frame(db, cur, prev)
    project.config_json = {"h3_prompt_mode": "official", "clip_junctions": {"c2": {"break": True}}}
    assert not await comic._requires_previous_frame(db, cur, prev)


@pytest.mark.asyncio
@pytest.mark.parametrize("transition,entry,follows,invalidated", [
    ("", {}, False, True),  # 同场反打不取尾帧，上一段变化仍会使本段过期。
    ("", {"break": True}, False, False),
    ("cut", {}, False, False),
    ("cut", {"override": "continuous"}, True, True),
])
async def test_junction_predicts_actual_invalidation_across_reverse_shots(
    episode, transition, entry, follows, invalidated,
):
    db, project, prev, cur = episode
    project.config_json = {"h3_prompt_mode": "official", "clip_junctions": {cur.id: entry}}
    prev.shots = [shot("阿澈")]
    cur.shots = [shot("小夏", transition_type=transition)]
    cur.video_status, cur.video_url = "ready", "/cur.mp4"
    await db.flush()
    report = (await list_clip_junctions("p", "e", SimpleNamespace(id="u"), db))["items"][cur.id]
    assert report["follows_previous"] is follows
    assert report["invalidated_by_previous"] is invalidated
    assert cur.video_status == "ready"
    await invalidate_following_clips(db, prev)
    assert (cur.video_status == "stale") is invalidated


@pytest.mark.asyncio
async def test_lightweight_shots_cut_on_a_complete_cast_change_even_if_the_scene_is_shared(episode):
    db, _, prev, cur = episode
    prev.shots = cur.shots = [{"scene_name": "列车"}]
    prev.referenced_asset_ids = ["train", "a"]
    cur.referenced_asset_ids = ["train", "b"]
    await db.flush()
    assert not await comic._requires_previous_frame(db, cur, prev)
    assert (await comic.official_auto_verdict(db, cur, prev))["kind"] == "cut"


@pytest.mark.asyncio
async def test_costume_change_reports_the_same_cut_as_the_render(episode):
    db, _, prev, cur = episode
    prev.shots = cur.shots = [shot("阿澈")]
    cur.asset_looks = {"a": {"look": "coat", "url": "/coat.png"}}
    await db.flush()
    assert not await comic._requires_previous_frame(db, cur, prev)
    assert (await comic.official_auto_verdict(db, cur, prev))["kind"] == "cut"


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["official", "legacy"])
async def test_episode_junctions_reuse_the_loaded_members_and_assets(episode, mode):
    db, project, prev, cur = episode
    project.config_json = {"h3_prompt_mode": mode}
    prev.shots = cur.shots = [shot("阿澈")]
    for i in range(3, 21):
        db.add(ProjectClip(id=f"c{i}", index=i, project_id="p", episode_id="e",
                           referenced_asset_ids=["train", "a"], shots=[shot("阿澈")], video_url=f"/{i}.mp4"))
        db.add(ProjectFragment(project_id="p", episode_id="e", index=i, clip_index=i,
                               clip_id=f"c{i}", duration_sec=4, body="窗外景物掠过。", continuity_key="窗边"))
    await db.flush()
    statements = []
    event.listen(db.bind.sync_engine, "before_cursor_execute", lambda *args: statements.append(args[2]))
    items = (await list_clip_junctions("p", "e", SimpleNamespace(id="u"), db))["items"]
    assert len(items) == 19 and items["c20"]["follows_previous"]
    assert len(statements) <= 12


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["official", "legacy"])
@pytest.mark.parametrize("phase", ["pending", "stale", "last"])
async def test_long_render_uses_bounded_queries_and_only_current_clips(episode, mode, phase):
    db, project, first, second = episode
    project.config_json = {"h3_prompt_mode": mode}
    clips = [first, second]
    for i in range(3, 21):
        clips.append(ProjectClip(id=f"c{i}", index=i, project_id="p", episode_id="e",
                                 referenced_asset_ids=["train", "a", "b"]))
        db.add(ProjectFragment(id=f"f{i}", project_id="p", episode_id="e", index=i, clip_index=i,
                               clip_id=f"c{i}", duration_sec=4, body="窗外景物掠过。"))
    db.add_all(clips)
    await db.flush()
    members = (await db.scalars(select(ProjectFragment).order_by(ProjectFragment.index))).all()
    children = {}
    for clip, member in zip(clips, members):
        member.continuity_key = "窗边"
        clip.prompt = "阿澈在列车上望向窗外"
        clip.shots = [shot("阿澈")]
        if phase != "last" and clip is not first:
            clip.video_status = phase
            continue
        running = clip.index == (20 if phase == "last" else 1)
        clip.video_status = "rendering" if running else "ready"
        clip.video_url = None if running else f"/{clip.index}.mp4"
        children[clip.id] = f"video-{clip.index}"
        db.add(TaskRun(id=children[clip.id], user_id="u", task_type="render_episode", domain="comic",
                       status="running" if running else "succeeded",
                       payload={"episode_id": "e", "render_parent_id": "parent", "fragment_ids": [member.id]}))
    payload = {"project_id": "p", "episode_id": "e", "fragment_ids": [members[0].id],
               "follow_chain": True, "model_str": "test"}
    task = TaskRun(id="parent", user_id="u", task_type="render_fragment", domain="comic", payload=payload,
                   result={"render_children": children, "render_scope_ids": [m.id for m in members[:len(children)]]})
    db.add(task)
    await db.flush()
    ctx = TaskContext(session=db, task=task, user=SimpleNamespace(id="u"))
    statements = []
    event.listen(db.bind.sync_engine, "before_cursor_execute", lambda *args: statements.append(args[2]))
    out = await comic.ComicRenderEpisode()._schedule_videos(ctx)
    assert out.status == "awaiting_poll"
    assert task.result["render_children"] == children
    assert set(task.result["render_scope_ids"]) == {m.id for m in members}
    assert len(statements) <= 12


@pytest.mark.asyncio
@pytest.mark.parametrize("chain_first", [True, False])
async def test_continuous_submission_reserves_intervening_clips_before_first_poll(episode, chain_first):
    db, _, _, _ = episode
    db.add(ProjectClip(id="c3", index=3, project_id="p", episode_id="e"))
    db.add(ProjectFragment(project_id="p", episode_id="e", index=3, clip_index=3, clip_id="c3",
                           duration_sec=4, body="阿澈望向远方。"))
    await db.flush()
    first, middle, last = (await db.scalars(select(ProjectFragment.id).order_by(ProjectFragment.index))).all()
    batch, single = [first, last], [middle]
    task = TaskRun(id="other", user_id="u", task_type="render_fragment", domain="comic", status="pending",
                   payload={"episode_id": "e", "fragment_ids": batch if chain_first else single,
                            "follow_chain": chain_first, "mode": "video"})
    db.add(task)
    await db.flush()
    request = single if chain_first else batch
    with pytest.raises(HTTPException) as err:
        await _ensure_episode_render_idle(db, "u", "e", request, follow_chain=not chain_first)
    assert err.value.status_code == 409
    task.payload = {**task.payload, "follow_chain": False}
    await db.flush()
    await _ensure_episode_render_idle(db, "u", "e", request, follow_chain=False)


@pytest.mark.asyncio
@pytest.mark.parametrize("mismatch", ["episode", "missing", "archived"])
async def test_stale_rerender_selection_never_resets_a_partial_or_superseded_batch(episode, monkeypatch, mismatch):
    db, _, first, second = episode
    one, two = (await db.scalars(select(ProjectFragment).order_by(ProjectFragment.index))).all()
    for clip, member in ((first, one), (second, two)):
        clip.video_status = member.status = "ready"
        clip.video_url = member.video_url = f"/{clip.id}.mp4"
        member.first_frame_url = f"/{clip.id}.png"
    if mismatch == "episode":
        second.episode_id = two.episode_id = "elsewhere"
    elif mismatch == "archived":
        second.is_current = False
    await db.flush()
    ids = [one.id, "outdated" if mismatch == "missing" else two.id]
    with pytest.raises(HTTPException, match="刷新") as err:
        await _ensure_episode_render_idle(db, "u", "e", ids)
    assert err.value.status_code == 409
    task = TaskRun(id="retry", user_id="u", task_type="render_fragment", domain="comic",
                   payload={"episode_id": "e", "project_id": "p", "fragment_ids": ids}, result={})
    ctx = TaskContext(session=db, task=task, user=SimpleNamespace(id="u"))
    parent = AsyncMock()
    monkeypatch.setattr(comic.ComicRenderEpisode, "_run", parent)
    with pytest.raises(HandlerError, match="刷新"):
        await comic.ComicRenderFragment()._run(ctx)
    parent.assert_not_awaited()
    for clip, member in ((first, one), (second, two)):
        assert clip.video_status == member.status == "ready"
        assert member.first_frame_url == f"/{clip.id}.png"
        assert clip.video_url == member.video_url == f"/{clip.id}.mp4"


@pytest.mark.asyncio
async def test_reset_episode_renders_leaves_archived_clips_intact(episode):
    db, _, first, second = episode
    members = (await db.scalars(select(ProjectFragment).order_by(ProjectFragment.index))).all()
    members[1].status, members[1].video_url = "ready", "/old.mp4"
    second.is_current = False
    for clip in (first, second):
        clip.video_status = "ready"
        clip.video_url = f"/{clip.id}.mp4"
    await db.flush()
    await comic.reset_episode_renders(db, await db.get(ProjectEpisode, "e"))
    assert first.video_status == "pending" and first.video_url is None
    assert second.video_status == "ready" and second.video_url == "/c2.mp4"
    assert members[1].status == "ready" and members[1].video_url == "/old.mp4"


@pytest.mark.asyncio
async def test_archived_versions_do_not_break_the_current_clip_chain(episode):
    db, _, prev, cur = episode
    prev.shots = cur.shots = [shot("阿澈")]
    db.add(ProjectClip(id="old", index=1, project_id="p", episode_id="e", is_current=False, shots=[shot("小夏")]))
    await db.flush()
    items = (await list_clip_junctions("p", "e", SimpleNamespace(id="u"), db))["items"]
    assert list(items) == ["c2"]
    assert items["c2"]["previous_clip_id"] == "c1"
    assert items["c2"]["follows_previous"]
    prev.prompt = cur.prompt = "列车上"
    prev.video_status, prev.video_url = "ready", "/1.mp4"
    cur.video_status, cur.video_url = "ready", "/2.mp4"
    db.add(ProjectClip(id="old-2", index=2, project_id="p", episode_id="e", is_current=False, video_status="rendering"))
    first = await db.scalar(select(ProjectFragment.id).where(ProjectFragment.clip_id == prev.id))
    task = TaskRun(id="parent", user_id="u", task_type="render_fragment", domain="comic",
                   payload={"project_id": "p", "episode_id": "e", "model_str": "test",
                            "fragment_ids": [first], "follow_chain": True})
    db.add(task)
    await db.flush()
    ctx = TaskContext(session=db, task=task, user=SimpleNamespace(id="u"))
    out = await comic.ComicRenderEpisode()._schedule_videos(ctx)
    assert out.status == "succeeded" and "chain_stop" not in out.result


@pytest.mark.asyncio
async def test_junction_submission_tracks_the_selected_video_not_the_last_retry(episode):
    db, project, _, _ = episode
    now = datetime.now(timezone.utc)

    def task(task_id, frame, *, offset=0, user="u", status="succeeded"):
        return TaskRun(id=task_id, user_id=user, domain="comfyui", task_type="render", status=status,
                       created_at=now + timedelta(seconds=offset),
                       payload={"clip_id": "c2", "first_frame_url": frame, "scene_state_reference": "ref" + frame})

    db.add_all([
        task("old", "first.png"),
        task("new", "second.png", offset=1),
        task("failure", "failed.png", offset=2, status="failed"),
        task("other", "other.png", offset=3, user="other"),
        Asset(id="v1", project_id="p", user_id="u", type="video", url="/old.mp4", task_id="old",
              source_params={"clip_id": "c2"}),
        Asset(id="v2", project_id="p", user_id="u", type="video", url="/cut.mp4", cdn_url="/cdn-cut.mp4",
              source_params={"clip_id": "c2", "submitted_first_frame": "", "submitted_scene_state_reference": "room"}),
        Asset(id="v3", project_id="p", user_id="other", type="video", url="/unknown.mp4",
              source_params={"clip_id": "c2", "submitted_first_frame": "private.png"}),
        TaskRun(id="parent", user_id="u", domain="comic", task_type="render", status="succeeded",
                result={"clip_id": "c3", "submitted_first_frame": "third.png"}),
        TaskRun(id="failed-parent", user_id="u", domain="comic", task_type="render", status="failed",
                created_at=now + timedelta(seconds=10), result={"clip_id": "c3", "submitted_first_frame": "failed.png"}),
    ])
    await db.flush()
    assert await _clip_submissions(db, project, {"c2": "/old.mp4"}) == {
        "c2": {"first_frame": "first.png", "state_reference": "reffirst.png"},
    }
    assert await _clip_submissions(db, project, {"c2": "/cdn-cut.mp4"}) == {
        "c2": {"first_frame": "", "state_reference": "room"},
    }
    assert await _clip_submissions(db, project, {"c2": "/unknown.mp4", "c3": "/legacy.mp4"}) == {
        "c2": {"first_frame": "second.png", "state_reference": "refsecond.png"},
        "c3": {"first_frame": "third.png", "state_reference": ""},
    }
