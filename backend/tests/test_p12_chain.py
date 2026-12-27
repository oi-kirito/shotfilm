"""p12（11-25 晚）片段衔接 + 出片调度第二轮：换场后接回原场景、过期标记合成一套、首尾帧取过期下一段开场、
连续生成不抢别的任务的段、失败说明说人话、英文稿提醒大白话。零调用，不花钱。"""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from app.models import Project, ProjectClip, ProjectEpisode, ProjectFragment, TaskRun, ComfyInstance
from app.services.tasks.context import TaskContext
from app.services.tasks.handlers import comic
from app.services.tasks.handlers.comic import official_chain_decision, scene_ids_named_in

SCENES = [("A", "候车亭·夜", []), ("B", "老宅", ["林家老宅"]), ("C", "苍风岭·山间", [])]


# ---------------------------------------------------------------- 换场后接回原场景（打磨11 剩余问题 1）

def test_scene_names_in_narration_only():
    assert scene_ids_named_in("△ 女孩回到候车亭，坐下。", SCENES, limit=80) == {"A"}
    assert scene_ids_named_in("△ 他推开林家老宅的门。", SCENES) == {"B"}  # 素材别名也认
    # 台词里提到的地点不算
    assert scene_ids_named_in("女孩：我们回候车亭吧。\n△ 老人点头。", SCENES) == set()
    # 「夜」这种一个字的不当场景名
    assert scene_ids_named_in("△ 夜深了。", [("N", "夜", [])]) == set()


def test_return_to_earlier_scene_does_not_chain():
    # A（候车亭）→ B（老宅）→ 回到 A：回来那段开头没场景行、也没引用场景素材
    head = "△ 女孩回到候车亭，坐下。"
    ok, reason = official_chain_decision("△ 老人在宅子里叹气。", head, prev_scene_ids=["B"],
                                         cur_scene_hint_ids=scene_ids_named_in(head, SCENES, limit=80))
    assert not ok and "另一个场景" in reason
    # 正文点到的就是上一段的场景 → 照样接
    assert official_chain_decision("……", head, prev_scene_ids=["A"], cur_scene_hint_ids={"A"})[0]
    # 自己引用了场景素材时以引用为准，正文推断不参与
    assert official_chain_decision("……", "……", prev_scene_ids=["B"], cur_scene_ids=["B"], cur_scene_hint_ids={"A"})[0]
    # 只有一边有信息：不下结论，默认接（和以前一样）
    assert official_chain_decision("……", "……", prev_scene_hint_ids={"B"})[0]
    # 老规则不变
    assert not official_chain_decision("……", "……", prev_scene_ids=["cave"], cur_scene_ids=["ridge"])[0]
    assert not official_chain_decision("……", "第二场　老宅　夜　内景\n△ 林晚晚推门进来。")[0]


# ---------------------------------------------------------------- 英文稿质量提醒：大白话

def test_official_hints_are_plain_language():
    raw = [
        "Static Shot 占 3/4 个镜头，超过一半（第 19 条）",
        "这些镜头没写看得见的表情 / 呼吸 / 肩手反应：Shot 1、Shot 3（第 18 条）",
        "总述里没写 Emotional arc（第 18 条）",
        "@橘子 在 Shot 2 没写数量（第 17 条：可见时写 exactly N）",
        "Scene Layout 缺少 Closed Cast Lock",
        "英文稿 7639 字符，超过 7000（未截断）",
    ]
    plain = [comic._plain_official_hint(w) for w in raw]
    for text in plain:
        assert "第 1" not in text and "Static Shot" not in text and "Closed Cast Lock" not in text
        assert "Emotional arc" not in text and "Shot " not in text
    assert plain[0].startswith("3/4 个镜头是固定机位")
    assert "镜头1、镜头3" in plain[1]
    assert plain[3].startswith("「橘子」在 镜头2 没写数量")
    board = comic._official_board_hint(raw)
    assert board.startswith("提醒（不影响出片）") and "等 6 条" in board and "再用一次文本模型" in board
    assert comic._official_board_hint([]) == "没发现问题"


# ---------------------------------------------------------------- 过期标记合成一套（打磨11 剩余问题 3）

async def _sqlite_episode(n=4, *, rendering=()):
    from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

    from app.models import Base

    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    async with engine.begin() as connection:
        await connection.run_sync(Base.metadata.create_all)
    session = async_sessionmaker(engine, expire_on_commit=False)()
    clips, members = [], []
    for i in range(1, n + 1):
        status = "rendering" if i in rendering else "ready"
        # 官方模式：clip.shots 为空（没有场景名），镜头级同场景判断认不出来
        clips.append(ProjectClip(id=f"c{i}", project_id="p", episode_id="e", index=i, shots=[],
                                 video_url=f"/old-{i}.mp4", last_frame_url=f"/old-{i}.jpg",
                                 video_status=status, version=1, prompt=f"clip {i}"))
        members.append(ProjectFragment(id=f"f{i}", project_id="p", episode_id="e", clip_id=f"c{i}", index=i,
                                       video_url=f"/old-{i}.mp4", first_frame_url=f"/first-{i}.jpg",
                                       first_frame_origin="auto", status=status))
    session.add_all([*clips, *members])
    await session.flush()
    return engine, session, clips, members


def _follow(monkeypatch, ids):
    async def requires(_session, current, previous):
        return current.id in ids

    monkeypatch.setattr(comic, "_requires_previous_frame", requires)


@pytest.mark.asyncio
async def test_one_invalidation_rule_for_render_and_official_chain(monkeypatch):
    from app.services.clip_versions import invalidate_following_clips

    engine, session, clips, members = await _sqlite_episode()
    try:
        _follow(monkeypatch, {"c2", "c3"})
        # 尾帧真的变了（出片完成 / 重出提交）：出片口径接尾帧的段也标过期，不接的段停
        assert await invalidate_following_clips(session, clips[0]) == 2
        assert [c.video_status for c in clips] == ["ready", "stale", "stale", "ready"]
        assert members[1].video_url == "/old-2.mp4" and members[1].first_frame_url is None  # 旧片保留
        # 已过期的不重复加版本号；老名字（测试 / 老调用）走同一个函数
        assert await comic._invalidate_chain_followers(session, clips[0]) == 0
        assert clips[1].version == 2 and clips[3].version == 1
    finally:
        await session.close()
        await engine.dispose()


@pytest.mark.asyncio
async def test_prompt_edit_does_not_stale_whole_official_chain(monkeypatch):
    from app.services.clip_versions import invalidate_following_clips, mark_video_stale

    engine, session, clips, _ = await _sqlite_episode()
    try:
        _follow(monkeypatch, {"c2", "c3", "c4"})
        # 只改了提示词、成片还没重出：后面接尾帧的长链不跟着变过期（等这一段真的重出完再标）
        assert await invalidate_following_clips(session, clips[0], tail_changed=False) == 0
        assert await mark_video_stale(session, clips[0]) is True
        assert [c.video_status for c in clips] == ["stale", "ready", "ready", "ready"]
    finally:
        await session.close()
        await engine.dispose()


@pytest.mark.asyncio
async def test_rendering_follower_gets_version_bump_only(monkeypatch):
    from app.services.clip_versions import invalidate_following_clips

    engine, session, clips, members = await _sqlite_episode(3, rendering={2})
    try:
        _follow(monkeypatch, {"c2", "c3"})
        # 正在出的段是按旧尾帧出的：加版本号（回来时按版本判过期），状态不动
        assert await invalidate_following_clips(session, clips[0]) == 2
        assert (clips[1].video_status, clips[1].version) == ("rendering", 2)
        assert members[1].status == "rendering"
        assert (clips[2].video_status, clips[2].version) == ("stale", 2)
    finally:
        await session.close()
        await engine.dispose()


# ---------------------------------------------------------------- 首尾帧：下一段过期时也能取它的开场（剩余问题 4）

class _Res:
    def __init__(self, rows):
        self.rows = rows

    def scalar_one_or_none(self):
        return self.rows[0] if self.rows else None

    def scalars(self):
        return self

    def all(self):
        return self.rows


class _OpeningSession:
    def __init__(self, nxt, members):
        self.nxt, self.members = nxt, members

    async def execute(self, statement):
        model = statement.column_descriptions[0]["entity"]
        return _Res([self.nxt] if model is ProjectClip else self.members)


@pytest.mark.asyncio
@pytest.mark.parametrize("status, follows, expected", [
    ("ready", False, "frame0.jpg"),
    ("stale", True, "frame0.jpg"),   # 连续生成重出整条链时，下一段刚被标过期，旧片开场照样能当尾帧
    ("stale", False, None),          # 不接这一段尾帧的过期段（换场 / 提示词改过），开场可能已经不对
])
async def test_first_last_uses_stale_next_opening_only_when_it_follows(monkeypatch, status, follows, expected):
    from app.services import clip_repair

    monkeypatch.setattr(clip_repair, "extract_boundary", AsyncMock(return_value="frame0.jpg"))
    monkeypatch.setattr(comic, "_follows_previous_tail", AsyncMock(return_value=follows))
    nxt = SimpleNamespace(id="c3", index=3, video_status=status, video_url="/v3.mp4")
    members = [SimpleNamespace(id="f3", video_url="/v3.mp4", first_frame_origin="auto", first_frame_url=None)]
    clip = SimpleNamespace(id="c2", index=2, episode_id="e")
    ctx = SimpleNamespace(task=SimpleNamespace(user_id="user"))
    assert await comic._next_clip_opening_frame(ctx, _OpeningSession(nxt, members), clip) == expected


# ---------------------------------------------------------------- 连续生成：不抢别的出片任务的段；失败说明

class _Rows:
    def __init__(self, rows):
        self.rows = rows

    def scalars(self):
        return self

    def all(self):
        return self.rows


class _Session:
    def __init__(self, clips, fragments, tasks=()):
        self.clips, self.fragments, self.children, self.tasks = clips, fragments, {}, list(tasks)
        self.episode = SimpleNamespace(id="episode", project_id="project", status="partial")

    async def execute(self, statement):
        model = statement.column_descriptions[0]["entity"]
        if model is TaskRun:
            return _Rows(self.tasks)
        if model is ComfyInstance:
            return _Rows([])
        return _Rows(self.clips if model is ProjectClip else self.fragments)

    async def scalars(self, statement):
        assert statement.column_descriptions[0]["entity"] is TaskRun
        return _Rows(list(self.children.values()))

    async def get(self, model, key):
        if model is TaskRun:
            return self.children.get(key)
        if model is ProjectEpisode:
            return self.episode
        if model is Project:
            return SimpleNamespace(id="project", user_id="user", config_json={})
        raise AssertionError(model)

    async def flush(self):
        pass


def _episode(n, tasks=()):
    clips, frags = [], []
    for i in range(1, n + 1):
        clips.append(SimpleNamespace(id=f"c{i}", index=i, video_status="pending", version=1, shots=[],
                                     prompt=f"clip {i}", video_url=None, last_frame_url=None, quality_review={}))
        frags.append(SimpleNamespace(id=f"f{i}", clip_id=f"c{i}", index=i, clip_index=i, status="pending",
                                     video_url=None, first_frame_origin="auto", first_frame_url=None))
    return _Session(clips, frags, tasks)


def _ctx(session, **payload):
    return TaskContext(
        session=session, user=SimpleNamespace(id="user"),
        task=SimpleNamespace(id="parent", user_id="user", result={"phase": "render"}, asset_ids=[],
                             task_type="render_fragment",
                             payload={"project_id": "project", "episode_id": "episode", **payload}),
    )


def _wire(monkeypatch, session, depends):
    created = []

    async def create(_session, _user, **kwargs):
        child = SimpleNamespace(id=f"child-{len(created) + 1}", status="pending", payload=kwargs["payload"],
                                result={}, asset_ids=[], error=None)
        session.children[child.id] = child
        created.append(child)
        return child

    _follow(monkeypatch, depends)
    monkeypatch.setattr(comic, "create_task_run", create)
    monkeypatch.setattr(comic, "_comfy_offline_reason", AsyncMock(return_value=""))
    return created


async def _scope(ctx):
    out = await comic.ComicRenderEpisode()._schedule_videos(ctx)
    return ctx.task.result.get("render_scope_ids"), out


@pytest.mark.asyncio
async def test_prompt_wait_survives_reload_and_reports_where_the_chain_stopped(monkeypatch):
    engine, session, clips, members = await _sqlite_episode(3)
    try:
        for member in members:
            member.clip_index = member.index
        clips[1].prompt = ""
        clips[2].video_url, clips[2].video_status = None, "pending"
        task = TaskRun(id="parent", user_id="user", task_type="render_fragment", domain="comic",
                       payload={"project_id": "p", "episode_id": "e", "fragment_ids": ["f1"],
                                "follow_chain": True, "model_str": "test"})
        session.add_all([task, ProjectEpisode(id="e", project_id="p"),
                         TaskRun(user_id="user", task_type="generate_clip_prompt", domain="comic",
                                 payload={"episode_id": "e", "clip_ids": ["c2"]})])
        ctx = TaskContext(session=session, task=task, user=SimpleNamespace(id="user"))
        now = 100
        monkeypatch.setattr(comic, "time", SimpleNamespace(time=lambda: now))
        _, out = await _scope(ctx)
        assert out.retry_after_sec == comic._CHAIN_PROMPT_POLL_SEC
        await session.commit()
        await session.refresh(task)
        assert task.result["chain_wait_since"] == now
        assert task.result["chain_next_clip_id"] == "c2"
        now += comic._CHAIN_PROMPT_WAIT_SEC
        scope, out = await _scope(ctx)
        assert scope == ["f1"] and out.status == "succeeded"
        assert "片段 02" in out.stage and "提示词" in out.stage and "继续" in out.stage
        await session.commit()
        await session.refresh(task)
        assert task.result["chain_stop"] in out.stage and "chain_wait_since" not in task.result
        assert task.result["chain_next_clip_id"] == "c2"
        assert not task.result["render_children"]
    finally:
        await session.close()
        await engine.dispose()


@pytest.mark.asyncio
@pytest.mark.parametrize("rewrite", ["ready", "failed", "canceled", "batch_failed", "while_rendering", "preview", "gap"])
async def test_continuous_render_never_uses_the_old_draft_during_a_rewrite(monkeypatch, rewrite):
    engine, session, clips, members = await _sqlite_episode(3)
    try:
        for member in members:
            member.clip_index = member.index
        for clip, member in zip(clips[1:], members[1:]):
            clip.video_url, clip.video_status = None, "pending"
            member.video_url, member.status = None, "pending"
        _follow(monkeypatch, {"c2"})
        writer = TaskRun(id="writer", user_id="user", task_type="generate_clip_prompt", domain="comic",
                         status="running", payload={"episode_id": "e", "clip_ids": ["c2", "c3"],
                                                    "h3_preview_workflow": rewrite == "preview"})
        selected = ["f1", "f3"] if rewrite == "gap" else ["f1"]
        task = TaskRun(id="parent", user_id="user", task_type="render_fragment", domain="comic", result={},
                       payload={"project_id": "p", "episode_id": "e", "fragment_ids": selected,
                                "follow_chain": True, "model_str": "test"})
        session.add_all([task, writer, ProjectEpisode(id="e", project_id="p")])
        ctx = TaskContext(session=session, task=task, user=SimpleNamespace(id="user"))
        if rewrite == "while_rendering":
            clips[0].video_status = members[0].status = "rendering"
            child = TaskRun(id="child", user_id="user", task_type="render_episode", domain="comic",
                            status="running", payload={"episode_id": "e", "render_parent_id": "parent",
                                                       "fragment_ids": ["f1"]})
            session.add(child)
            task.result = {"render_children": {"c1": child.id}}
            for status in ("running", "failed", "failed"):
                writer.status = status
                scope, out = await _scope(ctx)
                assert scope == ["f1"] and out.upstream_task_id == child.id
            child.status = "succeeded"
            clips[0].video_status = members[0].status = "ready"
            scope, out = await _scope(ctx)
            assert scope == ["f1"] and "片段 02" in out.stage and "旧稿" in out.stage
            return
        scope, out = await _scope(ctx)
        if rewrite == "gap":
            assert out.status == "failed" and "片段 02" in out.error and "提示词" in out.error
            assert not (task.result or {}).get("render_children")
            return
        if rewrite == "preview":
            assert scope == ["f1", "f2", "f3"]
            return
        assert scope == ["f1"] and out.retry_after_sec and not task.result["render_children"]
        await session.commit()
        await session.refresh(task)
        if rewrite == "ready":
            writer.result = {"done_ids": ["c2"]}
            clips[1].prompt = "改好的新稿"
        elif rewrite == "batch_failed":
            writer.result = {"done_ids": ["c2"], "prompt_failures": {"c2": "校验失败"}}
        else:
            writer.status = rewrite
        scope, out = await _scope(ctx)
        if rewrite == "ready":
            assert scope == ["f1", "f2"] and set(task.result["render_children"]) == {"c2"}
            assert task.result["chain_next_clip_id"] == "c3"
        else:
            assert scope == ["f1"] and out.status == "succeeded" and not task.result["render_children"]
            assert "片段 02" in out.stage and "提示词" in out.stage and "旧稿" in out.stage
            assert task.result["chain_next_clip_id"] == "c2"
            assert clips[1].prompt == "clip 2"
    finally:
        await session.close()
        await engine.dispose()


@pytest.mark.asyncio
async def test_each_unwritten_clip_has_its_own_wait_budget(monkeypatch):
    session = _episode(3)
    created = _wire(monkeypatch, session, depends=set())
    ctx = _ctx(session, fragment_ids=["f1"], follow_chain=True)
    first, second, third = session.clips
    first.video_status, first.video_url = "ready", "/first.mp4"
    second.prompt = third.prompt = ""
    now = 100
    monkeypatch.setattr(comic, "time", SimpleNamespace(time=lambda: now))
    monkeypatch.setattr(comic, "_chain_prompt_tasks", AsyncMock(side_effect=lambda *_: {
        clip.index: ("writer", True) for clip in session.clips if not clip.prompt
    }))
    _, out = await _scope(ctx)
    assert "片段 02" in out.stage and out.retry_after_sec
    now += comic._CHAIN_PROMPT_WAIT_SEC - 1
    second.prompt = "第二段"
    await _scope(ctx)
    assert [c.payload["fragment_ids"] for c in created] == [["f2"]]
    created[0].status = "succeeded"
    second.video_status, second.video_url = "ready", "/second.mp4"
    now += 30
    _, out = await _scope(ctx)
    assert "片段 03" in out.stage and out.retry_after_sec
    assert ctx.task.result["chain_wait_since"] == now
    third.prompt = "第三段"
    await _scope(ctx)
    assert "chain_wait_since" not in ctx.task.result
    assert "chain_next_clip_id" not in ctx.task.result
    assert [c.payload["fragment_ids"] for c in created] == [["f2"], ["f3"]]


@pytest.mark.asyncio
async def test_follow_chain_stops_at_clip_owned_by_another_render(monkeypatch):
    other = SimpleNamespace(id="other", task_type="render_fragment", status="running",
                            payload={"episode_id": "episode", "fragment_ids": ["f3"]}, result={})
    session = _episode(5, tasks=[other])
    _wire(monkeypatch, session, depends={"c2", "c3", "c4", "c5"})
    scope, _ = await _scope(_ctx(session, fragment_ids=["f1"], follow_chain=True))
    assert scope == ["f1", "f2"]  # f3 别的任务在出：不带，链到这里为止


@pytest.mark.asyncio
async def test_follow_chain_stops_at_rendering_clip(monkeypatch):
    session = _episode(4)
    session.clips[2].video_status = "rendering"
    _wire(monkeypatch, session, depends={"c2", "c3", "c4"})
    scope, _ = await _scope(_ctx(session, fragment_ids=["f1"], follow_chain=True))
    assert scope == ["f1", "f2"]


@pytest.mark.asyncio
async def test_other_render_scope_reads_payload_and_extended_scope():
    tasks = [
        SimpleNamespace(id="parent", payload={"fragment_ids": ["f1"]}, result={}),  # 自己不算
        SimpleNamespace(id="a", payload={"fragment_ids": ["f2"]}, result={"render_scope_ids": ["f2", "f3"]}),
        SimpleNamespace(id="b", payload={"fragment_id": "f7", "render_parent_id": "x"}, result={}),
        SimpleNamespace(id="kid", payload={"fragment_ids": ["f9"], "render_parent_id": "parent"}, result={}),
    ]
    session = _episode(1, tasks=tasks)
    ctx = _ctx(session, fragment_ids=["f1"])
    assert await comic._other_render_scope(session, ctx, "episode") == {"f2", "f3", "f7"}
    session.tasks.append(SimpleNamespace(id="whole", payload={"episode_id": "episode"}, result={}))
    assert await comic._other_render_scope(session, ctx, "episode") == {"*"}


@pytest.mark.asyncio
async def test_failed_clip_message_says_followers_were_not_charged(monkeypatch):
    # 11-26：连续生成也会带上不接尾帧的段（用户选 A），这里只留「c2 接 c1」两段，专测失败提示
    session = _episode(2)
    _wire(monkeypatch, session, depends={"c2"})
    ctx = _ctx(session, fragment_ids=["f1"], follow_chain=True)
    await _scope(ctx)
    session.children["child-1"].status = "failed"
    session.children["child-1"].error = "上游失败"
    _, out = await _scope(ctx)
    assert out.status == "failed"
    assert "片段 01" in out.error and "未提交" in out.error and "没花钱" in out.error
    assert "等待前镜有效末帧" not in out.error and "重新生成" in out.error


@pytest.mark.asyncio
async def test_failed_clip_stops_chain_even_before_independent_scene(monkeypatch):
    session = _episode(3)
    created = _wire(monkeypatch, session, depends={"c2"})
    ctx = _ctx(session, fragment_ids=["f1"], follow_chain=True)
    scope, _ = await _scope(ctx)
    assert scope == ["f1", "f2", "f3"]
    session.children["child-1"].status = "failed"
    session.children["child-1"].error = "上游失败"
    _, out = await _scope(ctx)
    assert out.status == "failed" and out.retryable is False
    assert "片段 01" in out.error and "上游失败" in out.error
    assert out.result["chain_next_clip_id"] == "c1"
    assert [c.payload["fragment_ids"] for c in created] == [["f1"]]
    assert ctx.task.result["blocked_clip_ids"] == []


@pytest.mark.asyncio
@pytest.mark.parametrize("task_type", ["render_fragment", "render_episode"])
async def test_chain_submits_only_the_first_unfinished_clip_with_multiple_workers(monkeypatch, task_type):
    session = _episode(4)
    created = _wire(monkeypatch, session, depends=set())
    monkeypatch.setattr(comic.comfy_service, "ready_remote_count", AsyncMock(return_value=3))
    ctx = _ctx(session, fragment_ids=["f1"], follow_chain=True, model_str="__comfy_workflow__:test")
    ctx.task.task_type = task_type
    for i in range(4):
        await _scope(ctx)
        await _scope(ctx)
        assert [c.payload["fragment_ids"] for c in created] == [[f"f{j + 1}"] for j in range(i + 1)]
        assert ctx.task.result["blocked_clip_ids"] == []
        created[i].status = "succeeded"
        session.clips[i].video_status = "ready"
        session.clips[i].video_url = f"/{i}.mp4"
    _, out = await _scope(ctx)
    assert out.status == "succeeded"


@pytest.mark.asyncio
@pytest.mark.parametrize("obstacle", ["queued", "rendering", "empty"])
async def test_chain_cannot_skip_or_rerender_an_unavailable_gap(monkeypatch, obstacle):
    other = SimpleNamespace(id="other", task_type="render_fragment", status="pending",
                            payload={"episode_id": "episode", "fragment_ids": ["f2"]}, result={})
    session = _episode(3, tasks=[other] if obstacle == "queued" else [])
    if obstacle == "rendering":
        session.clips[1].video_status = "rendering"
    if obstacle == "empty":
        session.fragments.pop(1)
    created = _wire(monkeypatch, session, depends=set())
    _, out = await _scope(_ctx(session, fragment_ids=["f1", "f3"], follow_chain=True))
    assert out.status == "failed" and "片段 02" in out.error
    assert created == []
    scope, out = await _scope(_ctx(session, fragment_ids=["f1", "f3"], follow_chain=False))
    assert out.status == "awaiting_poll" and len(created) == 1
    assert created[0].payload["fragment_ids"] == ["f1"]


@pytest.mark.asyncio
async def test_chain_stops_at_a_prompt_without_any_frames(monkeypatch):
    session = _episode(3)
    session.fragments.pop(1)
    _wire(monkeypatch, session, depends=set())
    ctx = _ctx(session, fragment_ids=["f1"], follow_chain=True)
    scope, _ = await _scope(ctx)
    assert scope == ["f1"]
    assert ctx.task.result["chain_next_clip_id"] == "c2"
    assert "分镜" in ctx.task.result["chain_stop"]


@pytest.mark.asyncio
async def test_legacy_single_fragment_request_only_renders_that_fragment(monkeypatch):
    session = _episode(3)
    created = _wire(monkeypatch, session, depends=set())
    _, out = await _scope(_ctx(session, fragment_id="f2", follow_chain=False))
    assert out.status == "awaiting_poll"
    assert [child.payload["fragment_ids"] for child in created] == [["f2"]]


@pytest.mark.asyncio
async def test_chain_does_not_jump_an_unwritten_clip_between_selections(monkeypatch):
    session = _episode(3)
    session.clips[1].prompt = ""
    created = _wire(monkeypatch, session, depends=set())
    ctx = _ctx(session, fragment_ids=["f1", "f3"], follow_chain=True)
    _, out = await _scope(ctx)
    assert out.status == "failed" and "片段 02" in out.error
    assert created == []


@pytest.mark.asyncio
async def test_expanded_chain_reopens_previous_failure_once_when_its_turn_arrives(monkeypatch):
    session = _episode(7)
    created = _wire(monkeypatch, session, depends={"c4", "c5", "c7"})
    clip, shot = session.clips[2], session.fragments[2]
    shot.status = clip.video_status = "failed_hard"
    shot.attempts, shot.task_id = 2, "offline"
    ctx = _ctx(session, fragment_ids=["f2"], follow_chain=True)
    await _scope(ctx)
    assert clip.video_status == "failed_hard"
    created[0].status = "succeeded"
    session.clips[1].video_status, session.clips[1].video_url = "ready", "/02.mp4"
    await _scope(ctx)
    assert [c.payload["fragment_ids"] for c in created] == [["f2"], ["f3"]]
    assert clip.video_status == shot.status == "pending"
    assert shot.attempts == 0 and shot.task_id is None
    assert comic.first_clip_to_render(session.clips, {"c3": [shot]}, {"c3"}) is clip
    shot.status = clip.video_status = "failed_hard"
    shot.attempts = 2
    created[1].status, created[1].error = "failed", "没有在线实例"
    _, out = await _scope(ctx)
    assert out.status == "failed" and "片段 03" in out.error
    assert shot.attempts == 2 and clip.video_status == "failed_hard"
    assert len(created) == 2
