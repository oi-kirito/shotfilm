from types import SimpleNamespace

import pytest

from app.models import ComfyInstance, Project, ProjectClip, ProjectEpisode, ProjectFragment, TaskRun
from app.services.tasks.context import TaskContext
from app.services.tasks.handlers import comic
from app.services.tasks import service


def clip(index, *, ready=False, mode="none", manual=False):
    c = SimpleNamespace(
        id=f"c{index}", index=index, video_status="ready" if ready else "pending",
        version=1, shots=[], prompt=f"clip {index} prompt",  # 11-24：批量出片跳过没写提示词的段，替身要带提示词
        video_url=f"/{index}.mp4" if ready else None,
        last_frame_url=f"/{index}.jpg" if ready else None,
        quality_review={'source': 'manual', 'status': 'passed', 'video_url': f'/{index}.mp4', 'prompt_version': 1} if ready else {},
    )
    f = SimpleNamespace(
        id=f"f{index}", index=index, clip_index=index, clip_id=c.id, status="ready" if ready else "pending",
        video_url=None, first_frame_origin="manual" if manual else mode,
        first_frame_url="https://test.invalid/manual.jpg" if manual else None,
    )
    return c, f


class Rows:
    def __init__(self, rows):
        self.rows = rows

    def scalars(self):
        return self

    def all(self):
        return self.rows


class Session:
    def __init__(self, clips, fragments):
        self.clips = clips
        self.fragments = fragments
        self.children = {}
        self.cloud_addresses = []
        self.episode = SimpleNamespace(id="episode", project_id="project", status="partial")

    async def execute(self, statement):
        model = statement.column_descriptions[0]["entity"]
        if model is TaskRun:
            return Rows([])
        if model is ComfyInstance:
            return Rows(self.cloud_addresses)
        return Rows(self.clips if model is ProjectClip else self.fragments)

    async def scalars(self, statement):
        assert statement.column_descriptions[0]["entity"] is TaskRun
        return Rows(list(self.children.values()))

    def get_bind(self):
        return SimpleNamespace(dialect=SimpleNamespace(name="postgresql"))

    async def get(self, model, key):
        if model is TaskRun:
            return self.children.get(key)
        if model is ProjectEpisode:
            return self.episode
        if model is Project:
            return SimpleNamespace(id='project', user_id='user', config_json={})
        raise AssertionError(model)

    async def flush(self):
        pass


def context(session, **payload):
    return TaskContext(
        session=session, user=SimpleNamespace(id="user"),
        task=SimpleNamespace(
            id="parent", user_id="user", result={"phase": "render"}, asset_ids=[],
            payload={"project_id": "project", "episode_id": "episode", **payload},
        ),
    )


def setup_scheduler(monkeypatch, session, dependencies=()):
    from unittest.mock import AsyncMock
    from app.api import projects

    monkeypatch.setattr(projects, "_lock_episode_render_submission", AsyncMock())
    created = []

    async def create(_session, _user, **kwargs):
        child = SimpleNamespace(
            id=f"child-{len(created) + 1}", status="pending",
            payload=kwargs["payload"], result={}, asset_ids=[], error=None,
        )
        session.children[child.id] = child
        created.append(child)
        return child

    async def requires(_session, current, previous):
        return current.id in dependencies

    async def comfy_online(_session, _user_id):
        return ""  # 11-24：出片前的 ComfyUI 在线探测不在这里测（见 test_comfy_offline_hold.py）

    monkeypatch.setattr(comic, "create_task_run", create)
    monkeypatch.setattr(comic, "_requires_previous_frame", requires)
    monkeypatch.setattr(comic, "_comfy_offline_reason", comfy_online)
    return created


async def schedule(ctx):
    return await comic.ComicRenderEpisode()._schedule_videos(ctx)


@pytest.mark.asyncio
async def test_cloud_pool_dispatches_independent_shots_while_continuation_waits(monkeypatch):
    pairs = [clip(1), clip(2, mode="auto"), clip(3)]
    pairs[0][0].shots = [{"scene_name": "hall"}]
    pairs[1][0].shots = [{"scene_name": "hall"}]
    pairs[2][0].shots = [{"scene_name": "roof", "transition_type": "scene_change"}]
    session = Session([pair[0] for pair in pairs], [pair[1] for pair in pairs])
    session.cloud_addresses = ["https://cloud-a.test", "https://cloud-b.test"]
    created = setup_scheduler(monkeypatch, session, dependencies={"c2"})
    ctx = context(session, model_str="__comfy_workflow__:video")
    await schedule(ctx)
    assert [child.payload["fragment_ids"] for child in created] == [["f1"], ["f3"]]
    assert ctx.task.result["blocked_clip_ids"] == ["c2"]
    created[0].status = "succeeded"
    session.clips[0].video_status = "ready"
    session.clips[0].video_url = "/1.mp4"
    session.clips[0].last_frame_url = "https://cloud-a.test/1.jpg"
    await schedule(ctx)
    assert created[2].payload["fragment_ids"] == ["f2"]


@pytest.mark.asyncio
@pytest.mark.parametrize('status', ['unverified', 'failed', 'passed'])
async def test_ready_video_can_feed_next_shot_without_review(monkeypatch, status):
    pairs = [clip(1, ready=True), clip(2, mode='auto')]
    previous = pairs[0][0]
    previous.quality_review = {'status': 'pending_review', 'video_url': previous.video_url,
        'prompt_version': 1, 'structure_review': {'status': status}}
    session = Session([p[0] for p in pairs], [p[1] for p in pairs])
    created = setup_scheduler(monkeypatch, session, dependencies={'c2'})
    await schedule(context(session, fragment_ids=['f2']))
    assert len(created) == 1


@pytest.mark.asyncio
async def test_auto_episode_schedules_ready_prompts_without_waiting_for_other_prompts(monkeypatch):
    pairs = [clip(i) for i in (1, 2, 3)]
    session = Session([p[0] for p in pairs], [p[1] for p in pairs])
    created = setup_scheduler(monkeypatch, session)
    ctx = context(session)
    ctx.task.task_type = "auto_episode"
    ctx.task.progress = 16
    ctx.task.result["phase"] = "prompts"
    handler = comic.ComicRenderEpisode()
    for _ in range(2):
        out = await handler._schedule_videos(ctx, waiting_for_prompts={"c1", "c3"})
        assert out.status == "requeued"
    assert ctx.task.result["phase"] == "prompts"
    assert [child.payload["fragment_ids"] for child in created] == [["f2"]]
    assert session.episode.status == "partial"


@pytest.mark.asyncio
async def test_one_click_assembles_complete_episode_and_returns_playable_result(monkeypatch):
    from unittest.mock import AsyncMock
    from app.services import episode_assembly

    pairs = [clip(i, ready=True) for i in (1, 2)]
    session = Session([p[0] for p in pairs], [p[1] for p in pairs])
    ctx = context(session)
    ctx.task.task_type = "auto_episode"
    monkeypatch.setattr(comic, "_get_project", AsyncMock(return_value=SimpleNamespace(id="project", config_json={})))
    assemble = AsyncMock(return_value={"url": "/static/episode.mp4", "review_clips": 2})
    monkeypatch.setattr(episode_assembly, "assemble_episode", assemble)
    out = await schedule(ctx)
    assert out.status == "succeeded"
    assert out.result["assembly"]["url"] == "/static/episode.mp4"
    assert out.result["assembly"]["review_clips"] == 2
    assemble.assert_awaited_once()


@pytest.mark.asyncio
async def test_failed_episode_never_assembles_a_shortened_success(monkeypatch):
    from unittest.mock import AsyncMock
    from app.services import episode_assembly

    pairs = [clip(1, ready=True), clip(2)]
    session = Session([p[0] for p in pairs], [p[1] for p in pairs])
    session.children["failed"] = SimpleNamespace(status="failed", error="生成失败", result={}, asset_ids=[])
    ctx = context(session)
    ctx.task.task_type = "auto_episode"
    ctx.task.result["render_children"] = {"c2": "failed"}
    assemble = AsyncMock()
    monkeypatch.setattr(episode_assembly, "assemble_episode", assemble)
    out = await schedule(ctx)
    assert out.status == "failed"
    assemble.assert_not_awaited()


@pytest.mark.asyncio
async def test_independent_clips_dispatch_serially_and_preserve_scope(monkeypatch):
    pairs = [clip(i) for i in range(1, 5)]
    session = Session([p[0] for p in pairs], [p[1] for p in pairs])
    created = setup_scheduler(monkeypatch, session)
    ctx = context(session, fragment_ids=["f2", "f3", "f4"], resolution="720p")
    out = await schedule(ctx)
    assert out.status == "awaiting_poll"
    assert [c.payload["fragment_ids"] for c in created] == [["f2"]]
    assert all(c.payload["render_parent_id"] == "parent" for c in created)
    assert all(c.payload["resolution"] == "720p" for c in created)
    await schedule(ctx)
    assert len(created) == 1
    assert [c.index for c in session.clips] == [1, 2, 3, 4]


@pytest.mark.asyncio
async def test_all_chains_wait_for_earlier_selected_shot(monkeypatch):
    pairs = [clip(i, mode="auto") for i in range(1, 5)]
    session = Session([p[0] for p in pairs], [p[1] for p in pairs])
    created = setup_scheduler(monkeypatch, session, dependencies={"c2", "c4"})
    ctx = context(session)
    await schedule(ctx)
    assert [c.payload["fragment_ids"] for c in created] == [["f1"]]
    session.children["child-1"].status = "succeeded"
    session.clips[0].video_status = "ready"
    session.clips[0].video_url = "/1.mp4"
    session.clips[0].last_frame_url = "/1.jpg"
    session.clips[0].quality_review = {'source': 'manual', 'status': 'passed', 'video_url': '/1.mp4', 'prompt_version': 1}
    await schedule(ctx)
    assert created[-1].payload["fragment_ids"] == ["f2"]
    assert len(created) == 2


@pytest.mark.asyncio
@pytest.mark.parametrize("mode,manual", [("none", False), ("auto", True)])
async def test_none_or_manual_frame_does_not_bypass_serial_order(monkeypatch, mode, manual):
    pairs = [clip(1), clip(2, mode=mode, manual=manual)]
    session = Session([p[0] for p in pairs], [p[1] for p in pairs])
    created = setup_scheduler(monkeypatch, session, dependencies={"c2"})
    await schedule(context(session))
    assert len(created) == 1


@pytest.mark.asyncio
async def test_failed_predecessor_blocks_chain_without_resubmitting(monkeypatch):
    pairs = [clip(i, mode="auto") for i in range(1, 4)]
    session = Session([p[0] for p in pairs], [p[1] for p in pairs])
    created = setup_scheduler(monkeypatch, session, dependencies={"c2"})
    ctx = context(session)
    await schedule(ctx)
    session.children["child-1"].status = "failed"
    session.children["child-1"].error = "upstream failed"
    session.clips[2].video_status = "ready"
    session.clips[2].video_url = "/3.mp4"
    out = await schedule(ctx)
    assert out.status == "failed"
    assert len(created) == 1
    assert ctx.task.result["blocked_clip_ids"] == ["c2"]
    assert session.episode.status == "partial"


@pytest.mark.asyncio
@pytest.mark.parametrize("failed_prompt", [True, False])
async def test_auto_episode_failure_blocks_continuation_but_other_scene_can_render(
    monkeypatch, failed_prompt,
):
    pairs = [clip(i, mode="auto") for i in range(1, 4)]
    session = Session([p[0] for p in pairs], [p[1] for p in pairs])
    for item, scene in zip(session.clips, ("cockpit", "cockpit", "flashback")):
        item.shots = [{"scene_name": scene, "transition_type": "cut"}]
    session.clips[1].shots[0]["transition_type"] = "continuous"
    created = setup_scheduler(monkeypatch, session, dependencies={"c2"})
    from unittest.mock import AsyncMock
    monkeypatch.setattr(comic, 'pick_model', AsyncMock(return_value=SimpleNamespace(provider_key='test', upstream_model='text')))
    monkeypatch.setattr(comic, 'get_ark_client', lambda _: object())
    monkeypatch.setattr(comic.generation_review, 'review_storyboard', AsyncMock(return_value={'status': 'passed', 'issues': []}))
    ctx = context(session)
    ctx.task.task_type = "auto_episode"
    if failed_prompt:
        ctx.task.result["prompt_failures"] = {"c1": "提示词校验失败"}

    out = await schedule(ctx)
    assert [child.payload["fragment_ids"] for child in created] == (
        [["f3"]] if failed_prompt else [["f1"]]
    )
    if not failed_prompt:
        created[0].status = "failed"
        created[0].error = "视频生成失败"
    out = await schedule(ctx)
    assert out.status == "awaiting_poll"
    assert created[-1].payload["fragment_ids"] == ["f3"]
    created[-1].status = "succeeded"
    session.clips[2].video_status = "ready"
    session.clips[2].video_url = "/3.mp4"
    out = await schedule(ctx)
    assert out.status == "failed"
    assert ctx.task.result["blocked_clip_ids"] == ["c2"]
    assert all(child.payload["fragment_ids"] != ["f2"] for child in created)

    # A fresh continuation can use the repaired previous shot.
    session.clips[0].video_status = "ready"
    session.clips[0].video_url = "/1.mp4"
    session.clips[0].last_frame_url = "/1.jpg"
    session.clips[0].quality_review = {'source': 'manual', 'status': 'passed', 'video_url': '/1.mp4', 'prompt_version': 1}
    await schedule(context(session))
    assert created[-1].payload["fragment_ids"] == ["f2"]


def test_scene_time_jump_never_uses_same_scene_anchor():
    previous = SimpleNamespace(shots=[{"scene_name": "cockpit", "scene_time": "day"}])
    current = SimpleNamespace(shots=[{"scene_name": "cockpit", "scene_time": "day",
                                     "transition_type": "cut"}])
    assert comic._same_scene_boundary(current, previous)
    current.shots[0]["transition_type"] = "time_jump"
    assert not comic._same_scene_boundary(current, previous)
    current.shots[0].update(transition_type="cut", scene_time="night")
    assert not comic._same_scene_boundary(current, previous)


@pytest.mark.asyncio
async def test_dependency_outside_selected_range_requires_current_tail(monkeypatch):
    pairs = [clip(1, ready=True), clip(2, mode="auto")]
    session = Session([p[0] for p in pairs], [p[1] for p in pairs])
    created = setup_scheduler(monkeypatch, session, dependencies={"c2"})
    ctx = context(session, fragment_ids=["f2"])
    session.clips[0].video_status = "stale"
    out = await schedule(ctx)
    assert out.status == "failed"
    assert not created
    session.clips[0].video_status = "ready"
    await schedule(ctx)
    assert created[0].payload["fragment_ids"] == ["f2"]


@pytest.mark.asyncio
@pytest.mark.parametrize('mode,manual', [('none', False), ('auto', True), ('auto', False)])
async def test_same_scene_cut_does_not_wait_for_unfinished_predecessor(monkeypatch, mode, manual):
    from unittest.mock import AsyncMock
    pairs = [clip(1), clip(2, mode=mode, manual=manual)]
    for c, _ in pairs:
        c.shots = [{'scene_name': 'hall', 'transition_type': 'cut'}]
    session = Session([p[0] for p in pairs], [p[1] for p in pairs])
    requires = comic._requires_previous_frame
    created = setup_scheduler(monkeypatch, session)
    monkeypatch.setattr(comic, '_requires_previous_frame', requires)
    monkeypatch.setattr(comic, '_generation_plan_gate', AsyncMock(return_value=None))
    await schedule(context(session, fragment_ids=['f2']))
    assert [task.payload['fragment_ids'] for task in created] == [['f2']]


@pytest.mark.asyncio
@pytest.mark.parametrize("gap_status", ["pending", "stale", "failed", "rendering"])
async def test_selected_only_starts_each_disjoint_range_without_the_missing_neighbour(monkeypatch, gap_status):
    pairs = [clip(i, mode="auto") for i in range(1, 6)]
    session = Session([c for c, _ in pairs], [f for _, f in pairs])
    session.clips[2].video_status = gap_status
    if gap_status != "pending":
        session.clips[2].video_url = "/old.mp4"
        session.clips[2].last_frame_url = "/old.jpg"
    created = setup_scheduler(monkeypatch, session, dependencies={"c2", "c4", "c5"})
    ctx = context(session, fragment_ids=["f2", "f4", "f5"], follow_chain=False, allow_independent_start=True)

    await schedule(ctx)
    assert [c.payload["fragment_ids"] for c in created] == [["f2"]]
    assert created[0].payload["skip_previous_frame"] is True
    created[0].status = "succeeded"
    session.clips[1].video_status, session.clips[1].video_url = "ready", "/2.mp4"
    out = await schedule(ctx)
    assert out.status == "awaiting_poll"
    assert [c.payload["fragment_ids"] for c in created] == [["f2"], ["f4"]]
    assert created[1].payload["skip_previous_frame"] is True
    assert ctx.task.result["render_scope_ids"] == ["f2", "f4", "f5"]

    # 04 是 05 的已选前段。不能因允许独立起步而在 04 失败后绕过它。
    created[1].status, created[1].error = "failed", "upstream failed"
    out = await schedule(ctx)
    assert out.status == "failed" and ctx.task.result["blocked_clip_ids"] == ["c5"]
    assert len(created) == 2


@pytest.mark.asyncio
@pytest.mark.parametrize("allow,ready,tail,submitted", [
    (False, False, None, False),
    (True, True, None, False),
    (True, True, "https://test.invalid/2.jpg", True),
])
async def test_selected_only_keeps_opt_in_and_ready_tail_checks(monkeypatch, allow, ready, tail, submitted):
    pairs = [clip(1, ready=True), clip(2, ready=ready), clip(3, mode="auto")]
    session = Session([c for c, _ in pairs], [f for _, f in pairs])
    session.clips[1].last_frame_url = tail
    created = setup_scheduler(monkeypatch, session, dependencies={"c3"})
    ctx = context(session, fragment_ids=["f1", "f3"], follow_chain=False, allow_independent_start=allow)
    await schedule(ctx)
    if submitted:
        assert [c.payload["fragment_ids"] for c in created] == [["f3"]]
        assert "skip_previous_frame" not in created[0].payload
    else:
        assert not created and ctx.task.result["blocked_clip_ids"] == ["c3"]


@pytest.mark.asyncio
@pytest.mark.parametrize("settings", [
    {"follow_chain": False},
    {"allow_independent_start": True},
    {"allow_independent_start": True, "follow_chain": True},
])
async def test_resuming_a_scope_requires_both_flags_to_start_another_range(monkeypatch, settings):
    pairs = [clip(1, ready=True), clip(2), clip(3, mode="auto")]
    session = Session([c for c, _ in pairs], [f for _, f in pairs])
    created = setup_scheduler(monkeypatch, session, dependencies={"c3"})
    ctx = context(session, fragment_ids=["f1", "f3"], **settings)
    ctx.task.result["render_scope_ids"] = ["f1", "f3"]
    out = await schedule(ctx)
    assert out.status == "failed"
    assert not created and ctx.task.result["blocked_clip_ids"] == ["c3"]


@pytest.mark.asyncio
async def test_modified_selection_keeps_intervening_shots_in_serial_scope(monkeypatch):
    pairs = [clip(i) for i in range(1, 4)]
    session = Session([p[0] for p in pairs], [p[1] for p in pairs])
    created = setup_scheduler(monkeypatch, session)
    ctx = context(session, fragment_ids=['f1', 'f3'])
    await schedule(ctx)
    created[0].status = 'succeeded'
    session.clips[0].video_status = 'ready'
    session.clips[0].video_url = '/1.mp4'
    await schedule(ctx)
    assert created[-1].payload['fragment_ids'] == ['f2']


@pytest.mark.asyncio
async def test_finished_children_are_aggregated_without_generating_again(monkeypatch):
    pairs = [clip(1), clip(2)]
    session = Session([p[0] for p in pairs], [p[1] for p in pairs])
    created = setup_scheduler(monkeypatch, session)
    ctx = context(session)
    await schedule(ctx)
    for index in range(2):
        child = created[index]
        child.status = "succeeded"
        child.asset_ids = [f"asset-{index}"]
        session.clips[index].video_status = "ready"
        session.clips[index].video_url = f"/{index}.mp4"
        if index == 0:
            await schedule(ctx)
    out = await schedule(ctx)
    assert out.status == "succeeded"
    assert out.result["ready"] == 2 and session.episode.status == "ready"
    assert ctx.task.asset_ids == ["asset-0", "asset-1"]
    assert len(created) == 2


@pytest.mark.asyncio
async def test_stale_predecessor_still_has_a_structural_dependency(monkeypatch):
    async def key(*_args, **_kwargs):
        return "same-camera"

    monkeypatch.setattr(comic, "_clip_edge_continuity_key", key)
    monkeypatch.setattr(comic, "can_hold_previous_frame", lambda *_args: True)
    current = SimpleNamespace(shots=[{"transition_type": "continue"}])
    previous = SimpleNamespace(video_status="stale")
    assert await comic._requires_previous_frame(None, current, previous)
    assert not await comic.can_auto_continue_previous_frame(None, current, previous)
    current.shots[0]["transition_type"] = "cut"
    assert not await comic._requires_previous_frame(None, current, previous)


@pytest.mark.asyncio
async def test_canceled_parent_cannot_submit_more_work(monkeypatch):
    session = Session([], [])
    session.children["parent"] = SimpleNamespace(status="canceled")
    ctx = context(session, render_parent_id="parent")
    out = await comic.ComicRenderEpisode().run(ctx)
    assert out.status == "failed"
    assert "整集任务已停止" in out.error


@pytest.mark.asyncio
async def test_sqlite_resume_reuses_children_and_cancel_preserves_videos():
    from sqlalchemy import select
    from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
    from app.models.base import Base

    engine = create_async_engine("sqlite+aiosqlite://")
    sessions = async_sessionmaker(engine, expire_on_commit=False)
    try:
        async with engine.begin() as connection:
            await connection.run_sync(Base.metadata.create_all)
        async with sessions() as session:
            user = SimpleNamespace(id="user")
            parent = TaskRun(
                id="parent", user_id=user.id, domain="comic", task_type="render_episode",
                status="running", payload={"project_id": "project", "episode_id": "episode"},
            )
            session.add_all([
                parent, Project(id="project", user_id="user"),
                ProjectEpisode(id="episode", project_id="project", index=1),
            ])
            for index in range(1, 4):
                session.add(ProjectClip(
                    id=f"c{index}", project_id="project", episode_id="episode", index=index,
                    video_url=f"/old-{index}.mp4", video_status="stale",
                ))
                session.add(ProjectFragment(
                    id=f"f{index}", project_id="project", episode_id="episode",
                    clip_id=f"c{index}", index=index, first_frame_origin="none",
                ))
            await session.commit()
            out = await comic.ComicRenderEpisode()._run(
                TaskContext(session=session, task=parent, user=user)
            )
            assert out.status == "awaiting_poll"
            original_children = dict(parent.result["render_children"])
            assert len(original_children) == 1
            parent.status = "awaiting_poll"
            await session.commit()
        async with sessions() as session:
            parent = await session.get(TaskRun, "parent")
            await comic.ComicRenderEpisode()._poll(
                TaskContext(session=session, task=parent, user=user)
            )
            assert parent.result["render_children"] == original_children
            tasks = list((await session.execute(select(TaskRun))).scalars())
            assert len(tasks) == 2
            await service.cancel_task(session, user, "parent")
            await session.commit()
        async with sessions() as session:
            tasks = list((await session.execute(select(TaskRun))).scalars())
            assert all(task.status == "canceled" for task in tasks)
            clips = list((await session.execute(
                select(ProjectClip).order_by(ProjectClip.index)
            )).scalars())
            assert [c.video_url for c in clips] == [f"/old-{i}.mp4" for i in range(1, 4)]
    finally:
        await engine.dispose()


@pytest.mark.asyncio
async def test_cancel_parent_cancels_all_active_children_and_keeps_completed(monkeypatch):
    tasks = {
        "parent": SimpleNamespace(
            id="parent", user_id="user", status="awaiting_poll",
            result={"render_children": {"c1": "a", "c2": "b", "c3": "done"}},
        ),
        "a": SimpleNamespace(id="a", user_id="user", status="running", result={'comfy_first_frame': {'child_id': 'image'}}),
        "image": SimpleNamespace(id='image', user_id='user', status='awaiting_poll', result={}),
        "b": SimpleNamespace(id="b", user_id="user", status="awaiting_poll", result={}),
        "done": SimpleNamespace(id="done", user_id="user", status="succeeded", result={}),
    }
    aborted = []

    async def get(_session, _user, key):
        return tasks[key]

    class CancelSession:
        def add(self, _event):
            pass

        async def flush(self):
            pass

    monkeypatch.setattr(service, "get_task", get)
    monkeypatch.setattr("app.services.tasks.runtime.runtime.abort", aborted.append)
    await service.cancel_task(CancelSession(), SimpleNamespace(id="user"), "parent")
    assert tasks["a"].status == tasks["b"].status == tasks["parent"].status == "canceled"
    assert tasks['image'].status == 'canceled'
    assert tasks["done"].status == "succeeded"
    assert aborted[0] == "parent"


@pytest.mark.asyncio
async def test_missing_boundary_recovers_from_current_clip_instead_of_legacy_tail(
    monkeypatch, tmp_path,
):
    pairs = [clip(1, ready=True), clip(2, mode="auto")]
    session = Session([p[0] for p in pairs], [p[1] for p in pairs])
    created = setup_scheduler(monkeypatch, session, dependencies={"c2"})
    current, member = pairs[0]
    current.video_url = "/static/current.mp4"
    current.quality_review = {'source': 'manual', 'status': 'passed', 'video_url': current.video_url, 'prompt_version': 1}
    current.last_frame_url = "/static/deleted.jpg"
    member.last_frame_url = "/static/legacy.jpg"
    path = tmp_path / "current.mp4"
    path.touch()
    monkeypatch.setattr(
        comic.storage, "local_path", lambda url: tmp_path / url.rsplit("/", 1)[-1],
    )

    async def extract(_ctx, source, upstream):
        assert source == path and upstream is None
        return "/static/recovered.jpg"

    monkeypatch.setattr(comic, "_persist_last_frame", extract)
    await schedule(context(session))
    assert current.last_frame_url == "/static/recovered.jpg"
    assert created[0].payload["fragment_ids"] == ["f2"]


def test_stale_legacy_clip_gets_selected_even_if_old_members_are_ready():
    previous = SimpleNamespace(id="clip", video_url=None, video_status="stale")
    member = SimpleNamespace(video_url="/old.mp4", status="ready")
    assert comic.first_clip_to_render([previous], {"clip": [member]}, {"clip"}) is previous


@pytest.mark.parametrize("override, enabled", [(None, False), (True, True), (False, False)])
def test_batch_quality_option_is_per_task(override, enabled):
    project = SimpleNamespace(config_json={"clip_qa": False})
    ctx = SimpleNamespace(param=lambda key: override if key == "quality_check" else None)
    assert comic._task_clip_qa_enabled(ctx, project) is enabled
    assert project.config_json == {"clip_qa": False}


@pytest.mark.asyncio
async def test_one_click_assembly_failure_reports_reason_and_keeps_clips(monkeypatch):
    """11-24 打磨：整集拼接失败（如没有 ffmpeg）不再显示成「生成失败：HTTPException: 500: …」。"""
    from unittest.mock import AsyncMock
    from fastapi import HTTPException
    from app.services import episode_assembly

    pairs = [clip(i, ready=True) for i in (1, 2)]
    session = Session([p[0] for p in pairs], [p[1] for p in pairs])
    ctx = context(session)
    ctx.task.task_type = "auto_episode"
    monkeypatch.setattr(comic, "_get_project", AsyncMock(return_value=SimpleNamespace(id="project", config_json={})))
    reason = "本机没有可用的 ffmpeg / ffprobe（视频处理组件），整集拼接 / 下载做不了"
    monkeypatch.setattr(episode_assembly, "assemble_episode", AsyncMock(side_effect=HTTPException(503, reason)))
    out = await schedule(ctx)
    assert out.status == "failed"
    assert reason in out.error and "HTTPException" not in out.error
    assert "不用重新出片" in out.error
    assert out.retryable is False
    assert out.result["assembly_error"] == reason


@pytest.mark.asyncio
async def test_manual_batch_failed_shot_does_not_stop_independent_later_shots(monkeypatch):
    """11-24：手动批量出片里第 1 段失败，后面不接戏的段照常出；接戏的段仍等前段。"""
    pairs = [clip(1), clip(2, mode="auto"), clip(3)]
    session = Session([p[0] for p in pairs], [p[1] for p in pairs])
    created = setup_scheduler(monkeypatch, session, dependencies={"c2"})
    ctx = context(session)
    await schedule(ctx)
    assert [c.payload["fragment_ids"] for c in created] == [["f1"]]
    session.children["child-1"].status = "failed"
    session.children["child-1"].error = "上游失败"
    out = await schedule(ctx)
    assert out.status == "awaiting_poll"
    assert created[-1].payload["fragment_ids"] == ["f3"]
    assert ctx.task.result["blocked_clip_ids"] == ["c2"]
    assert any("上游失败" in item["error"] for item in ctx.task.result["video_failures"])


@pytest.mark.asyncio
@pytest.mark.parametrize("status", ["failed", "failed_hard"])
async def test_failed_rerender_does_not_count_preserved_preview_as_new_output(monkeypatch, status):
    from unittest.mock import AsyncMock

    current, member = clip(1)
    member.status = status
    member.video_url = "/old-preview.mp4"
    session = Session([current], [member])
    session.children["batch"] = SimpleNamespace(status="awaiting_poll")
    ctx = context(session, render_parent_id="batch", fragment_ids=[member.id])
    ctx.task.task_type = "render_episode"
    monkeypatch.setattr(comic, "release_dead_renders", AsyncMock())
    out = await comic.ComicRenderEpisode()._run(ctx)
    assert out.status == "failed"
    assert out.result["ready"] == 0
    assert member.video_url == "/old-preview.mp4"


@pytest.mark.asyncio
async def test_resumed_batch_skips_unusable_success_and_continues_independent_scene(monkeypatch):
    pairs = [clip(1), clip(2, mode="auto"), clip(3)]
    session = Session([p[0] for p in pairs], [p[1] for p in pairs])
    created = setup_scheduler(monkeypatch, session, dependencies={"c2"})
    ctx = context(session)
    await schedule(ctx)
    created[0].status = "succeeded"
    session.fragments[0].status = "failed_hard"
    session.fragments[0].video_url = "/old-preview.mp4"
    out = await schedule(ctx)
    assert out.status == "awaiting_poll"
    assert [child.payload["fragment_ids"] for child in created] == [["f1"], ["f3"]]
    assert ctx.task.result["blocked_clip_ids"] == ["c2"]
    assert [item["clip_id"] for item in ctx.task.result["video_failures"]] == ["c1"]

    created[1].status = "succeeded"
    session.clips[2].video_status = "ready"
    session.clips[2].video_url = "/3.mp4"
    final = await schedule(ctx)
    assert final.status == "failed"
    assert final.result["ready"] == 1
    assert "当前版本没有可用成片" in final.error
    assert len(created) == 2
