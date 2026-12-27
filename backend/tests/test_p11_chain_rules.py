"""p11（11-25 晚）片段衔接 + 出片流程打磨：官方衔接正则、连续生成扩段口径、范围记录、防重复提交、补标过期。"""

from __future__ import annotations

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from app.models import ComfyInstance, Project, ProjectClip, ProjectEpisode, TaskRun
from app.services.tasks.context import TaskContext
from app.services.tasks.handlers import comic
from app.services.tasks.handlers.comic import official_chain_decision


# ---------------------------------------------------------------- 官方模式衔接正则

@pytest.mark.parametrize("head", [
    "△ 苍风岭·山间，历年，外景。上山打柴的百姓常见怪人。",
    "△ 石窟洞口，这一日，外景。陆云走来。",
    "第二场　老宅　夜　内景\n△ 林晚晚推门进来。",
    "1-3 老宅 夜 外景",
    "内景 老宅 夜\n△ 灯亮着。",
    "老宅，夜，内\n△ 灯亮着。",
    "【场景：石窟洞口】",
    "INT. HOUSE - NIGHT",
])
def test_scene_heading_variants_do_not_chain(head):
    ok, reason = official_chain_decision("……", head)
    assert not ok and "新场次" in reason


@pytest.mark.parametrize("head", [
    "1. 林夏 外婆来了",  # 动作行里的「外」不是外景
    "陆云回头，看着他，外面下着雨。",
    "△ 陆云回过头，看了他一眼，内心一震。",
    "△ 怪人看着陆云，眼中掠过一丝叹息，似乎察觉到了什么；陆云走到他近前。",
])
def test_action_lines_are_not_scene_headings(head):
    assert official_chain_decision("……", head)[0]


def test_time_jump_only_counts_narration_not_dialogue():
    # 台词里的「三天后」「梦境」不算时间跳跃（以前会误判成不接）
    assert official_chain_decision("……", "陆云：三天后我们再来。\n△ 怪人点头。")[0]
    assert official_chain_decision("……", "陆云（低声）：我昨晚像在梦境里一样。")[0]
    assert official_chain_decision("……", "△ 他说：“十年后你就懂了。”")[0]
    # 叙述 / 旁白里的仍然算
    assert not official_chain_decision("……", "旁白：三年后，少年已经长大。")[0]
    assert not official_chain_decision("……", "次日清晨，陆云背着包袱出门。")[0]
    assert not official_chain_decision("……", "△ 闪回：小时候的陆云在河边。")[0]
    assert official_chain_decision("……", "片刻后，他把剥好的橘子掰成两半，")[0]


# ---------------------------------------------------------------- 出片会不会吃上一段尾帧

def _frag(fid, clip_id, index, origin="auto", manual_url=None):
    return SimpleNamespace(id=fid, clip_id=clip_id, index=index, clip_index=index, status="pending",
                           video_url=None, first_frame_origin=origin, first_frame_url=manual_url)


@pytest.mark.asyncio
async def test_follows_previous_tail_respects_first_frame_setting(monkeypatch):
    monkeypatch.setattr(comic, "_requires_previous_frame", AsyncMock(return_value=True))
    cur, prev = SimpleNamespace(id="c2"), SimpleNamespace(id="c1")
    assert await comic._follows_previous_tail(None, cur, prev, [_frag("f2", "c2", 2)])
    assert not await comic._follows_previous_tail(None, cur, prev, [_frag("f2", "c2", 2, origin="none")])
    assert not await comic._follows_previous_tail(
        None, cur, prev, [_frag("f2", "c2", 2, origin="manual", manual_url="https://test.invalid/m.jpg")])
    assert not await comic._follows_previous_tail(None, cur, None, [_frag("f2", "c2", 2)])
    monkeypatch.setattr(comic, "_requires_previous_frame", AsyncMock(return_value=False))
    assert not await comic._follows_previous_tail(None, cur, prev, [_frag("f2", "c2", 2)])


# ---------------------------------------------------------------- 调度：连续生成扩段

class _Rows:
    def __init__(self, rows):
        self.rows = rows

    def scalars(self):
        return self

    def all(self):
        return self.rows


class _Session:
    def __init__(self, clips, fragments):
        self.clips, self.fragments, self.children = clips, fragments, {}
        self.episode = SimpleNamespace(id="episode", project_id="project", status="partial")

    async def execute(self, statement):
        model = statement.column_descriptions[0]["entity"]
        if model is TaskRun or model is ComfyInstance:
            return _Rows([])
        return _Rows(self.clips if model is ProjectClip else self.fragments)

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


def _episode(n, *, manual=()):
    clips, frags = [], []
    for i in range(1, n + 1):
        clips.append(SimpleNamespace(id=f"c{i}", index=i, video_status="pending", version=1, shots=[],
                                     prompt=f"clip {i}", video_url=None, last_frame_url=None, quality_review={}))
        frags.append(_frag(f"f{i}", f"c{i}", i, origin="manual" if i in manual else "auto",
                           manual_url="https://test.invalid/m.jpg" if i in manual else None))
    return _Session(clips, frags)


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

    async def requires(_session, current, previous):
        return current.id in depends

    monkeypatch.setattr(comic, "create_task_run", create)
    monkeypatch.setattr(comic, "_requires_previous_frame", requires)
    monkeypatch.setattr(comic, "_comfy_offline_reason", AsyncMock(return_value=""))
    return created


async def _scope(ctx):
    await comic.ComicRenderEpisode()._schedule_videos(ctx)
    return ctx.task.result.get("render_scope_ids")


@pytest.mark.asyncio
async def test_follow_chain_true_extends_single_shot_clip(monkeypatch):
    session = _episode(4)
    created = _wire(monkeypatch, session, depends={"c2", "c3"})
    ctx = _ctx(session, fragment_ids=["f1"], follow_chain=True)
    # 11-26（用户选 A）：c4 不接尾帧、还没出过片，也接着出（按顺序排队，不接尾帧）
    assert await _scope(ctx) == ["f1", "f2", "f3", "f4"]
    assert [c.payload["fragment_ids"] for c in created] == [["f1"]]  # 后面的等前一段出完


@pytest.mark.asyncio
async def test_follow_chain_false_or_missing_does_not_extend_single_shot(monkeypatch):
    session = _episode(3)
    _wire(monkeypatch, session, depends={"c2", "c3"})
    assert await _scope(_ctx(session, fragment_ids=["f1"], follow_chain=False)) == ["f1"]
    # 缺省（旧前端 / 一键成片）：单分镜不扩，和以前一样
    assert await _scope(_ctx(session, fragment_ids=["f1"])) == ["f1"]
    assert await _scope(_ctx(session, fragment_ids=["f1"], follow_chain=None)) == ["f1"]


@pytest.mark.asyncio
async def test_missing_follow_chain_keeps_old_multi_shot_extension(monkeypatch):
    session = _episode(3)
    _wire(monkeypatch, session, depends={"c3"})
    assert await _scope(_ctx(session, fragment_ids=["f1", "f2"])) == ["f1", "f2", "f3"]
    assert await _scope(_ctx(session, fragment_ids=["f1", "f2"], follow_chain=False)) == ["f1", "f2"]


@pytest.mark.asyncio
@pytest.mark.parametrize("needs_tail", [False, True])
async def test_chain_off_skips_unselected_gap_without_bypassing_dependencies(monkeypatch, needs_tail):
    session = _episode(3)
    session.clips[0].video_status = "ready"
    session.clips[0].video_url = "first.mp4"
    created = _wire(monkeypatch, session, depends={"c3"} if needs_tail else set())
    ctx = _ctx(session, fragment_ids=["f1", "f3"], follow_chain=False)
    assert await _scope(ctx) == ["f1", "f3"]
    assert [child.payload["fragment_ids"] for child in created] == ([] if needs_tail else [["f3"]])
    assert ctx.task.result["blocked_clip_ids"] == (["c3"] if needs_tail else [])


@pytest.mark.asyncio
@pytest.mark.parametrize("options", [{}, {"follow_chain": True}])
async def test_legacy_and_enabled_chains_keep_intervening_shots(monkeypatch, options):
    session = _episode(3)
    _wire(monkeypatch, session, depends={"c2", "c3"})
    ctx = _ctx(session, fragment_ids=["f1", "f3"], **options)
    assert await _scope(ctx) == ["f1", "f2", "f3"]


@pytest.mark.asyncio
async def test_chain_off_preserves_previously_saved_scope(monkeypatch):
    session = _episode(3)
    _wire(monkeypatch, session, depends=set())
    ctx = _ctx(session, fragment_ids=["f1", "f3"], follow_chain=False)
    ctx.task.result["render_scope_ids"] = ["f1", "f2", "f3"]
    assert await _scope(ctx) == ["f1", "f2", "f3"]


@pytest.mark.asyncio
async def test_manual_first_frame_clip_is_still_taken(monkeypatch):
    session = _episode(4, manual={3})
    _wire(monkeypatch, session, depends={"c2", "c3", "c4"})
    # c3 用手动首帧，不吃 c2 的尾帧；11-26 起它还没出过片，照样带进来，后面的 c4 接 c3 的尾帧
    assert await _scope(_ctx(session, fragment_ids=["f1"], follow_chain=True)) == ["f1", "f2", "f3", "f4"]


@pytest.mark.asyncio
async def test_ready_clip_that_does_not_follow_is_skipped_not_rerendered(monkeypatch):
    session = _episode(4)
    session.clips[2].video_status = "ready"  # c3 换场、已经出好
    _wire(monkeypatch, session, depends={"c2", "c4"})
    ctx = _ctx(session, fragment_ids=["f1"], follow_chain=True)
    assert await _scope(ctx) == ["f1", "f2", "f4"]  # c3 不重出，链越过它接着带 c4
    assert "chain_stop" not in ctx.task.result


@pytest.mark.asyncio
@pytest.mark.parametrize("tail", [False, True])
async def test_chain_stops_before_stale_prompt_and_resumes_after_rewrite(monkeypatch, tail):
    session = _episode(4)
    session.clips[2].prompt_stale = True
    _wire(monkeypatch, session, depends={"c2", "c3"} if tail else {"c2"})
    ctx = _ctx(session, fragment_ids=["f1"], follow_chain=True)
    assert await _scope(ctx) == ["f1", "f2"]
    assert "片段 03 提示词已过期" in ctx.task.result["chain_stop"]
    assert ctx.task.result["chain_next_clip_id"] == "c3"
    session.clips[2].prompt_stale = False
    assert await _scope(ctx) == ["f1", "f2", "f3", "f4"]
    assert "chain_stop" not in ctx.task.result
    assert "chain_next_clip_id" not in ctx.task.result


@pytest.mark.asyncio
async def test_chain_does_not_silently_include_an_unselected_stale_prompt(monkeypatch):
    session = _episode(3)
    session.clips[1].prompt_stale = True
    created = _wire(monkeypatch, session, depends=set())
    ctx = _ctx(session, fragment_ids=["f1", "f3"], follow_chain=True)
    result = await comic.ComicRenderEpisode()._schedule_videos(ctx)
    assert "片段 02 提示词已过期" in result.error
    assert not created
    # 选中旧稿并确认后仍可使用，关闭连续生成时也不干涉其他镜头。
    assert await _scope(_ctx(session, fragment_ids=["f1", "f2", "f3"], follow_chain=True)) == ["f1", "f2", "f3"]
    assert await _scope(_ctx(session, fragment_ids=["f1", "f3"], follow_chain=False)) == ["f1", "f3"]


@pytest.mark.asyncio
async def test_stale_clip_that_does_not_follow_stops_with_reason(monkeypatch):
    session = _episode(4)
    session.clips[2].video_status = "stale"  # c3 换场、成片过期：重出要花钱，停
    _wire(monkeypatch, session, depends={"c2", "c4"})
    ctx = _ctx(session, fragment_ids=["f1"], follow_chain=True)
    assert await _scope(ctx) == ["f1", "f2"]
    assert "片段 03" in ctx.task.result["chain_stop"] and "过期" in ctx.task.result["chain_stop"]


@pytest.mark.asyncio
async def test_scope_only_grows_across_polls(monkeypatch):
    session = _episode(3)
    session.clips[2].prompt = ""  # c3 一开始还没写好提示词
    depends = {"c2", "c3"}
    _wire(monkeypatch, session, depends=depends)
    ctx = _ctx(session, fragment_ids=["f1"], follow_chain=True)
    assert await _scope(ctx) == ["f1", "f2"]
    assert "片段 03" in ctx.task.result["chain_stop"]
    # 11-26：「连续生成」开着时，后来写好提示词的段在后续轮次补进来（以前范围在点下去那一刻就定死）
    session.clips[2].prompt = "clip 3"
    assert await _scope(ctx) == ["f1", "f2", "f3"]
    assert "chain_stop" not in ctx.task.result
    # 范围只往后加，已经算进来的段不会因为中途状态变化被去掉
    depends.discard("c2")
    assert await _scope(ctx) == ["f1", "f2", "f3"]


# ---------------------------------------------------------------- 接口：follow_chain 明确与否、防重复提交

def test_render_bodies_know_whether_follow_chain_was_sent():
    from app.schemas import RenderEpisodeIn, RenderFragmentIn

    assert "follow_chain" not in RenderEpisodeIn().model_fields_set
    assert "follow_chain" in RenderEpisodeIn(follow_chain=True).model_fields_set
    assert RenderFragmentIn().follow_chain is None
    assert RenderFragmentIn(follow_chain=False).follow_chain is False


class _IdleSession:
    def __init__(self, active):
        self._results = [_Rows(active), _Rows([("f2", "c2", 2)])]

    async def execute(self, _statement):
        return self._results.pop(0)


@pytest.mark.asyncio
async def test_extended_scope_blocks_duplicate_submission(monkeypatch):
    from fastapi import HTTPException

    from app.api import projects

    monkeypatch.setattr(projects, "_lock_episode_render_submission", AsyncMock())
    running = SimpleNamespace(id="t1", task_type="render_fragment", payload={"fragment_ids": ["f1"]},
                              result={"render_scope_ids": ["f1", "f2"]})
    with pytest.raises(HTTPException) as err:
        await projects._ensure_episode_render_idle(
            _IdleSession([running]), "user", "episode", ["f2"])
    assert err.value.status_code == 409
    # 没有扩到 f2 时照常放行
    running.result = {}
    await projects._ensure_episode_render_idle(
        _IdleSession([running]), "user", "episode", ["f2"])


# ---------------------------------------------------------------- 补标过期：官方模式 / 手动连续也要标

@pytest.mark.asyncio
async def test_chain_followers_marked_stale_when_tail_changes(monkeypatch):
    from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

    from app.models import Base, ProjectFragment
    from app.services.clip_versions import invalidate_following_clips

    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    async with engine.begin() as connection:
        await connection.run_sync(Base.metadata.create_all)
    async with async_sessionmaker(engine, expire_on_commit=False)() as session:
        clips, members = [], []
        for i in range(1, 5):
            # 官方模式：clip.shots 为空（没有场景名），旧的同场景判断认不出来
            clips.append(ProjectClip(id=f"c{i}", project_id="p", episode_id="e", index=i, shots=[],
                                     video_url=f"/old-{i}.mp4", last_frame_url=f"/old-{i}.jpg",
                                     video_status="ready", version=1))
            members.append(ProjectFragment(id=f"f{i}", project_id="p", episode_id="e", clip_id=f"c{i}", index=i,
                                           video_url=f"/old-{i}.mp4", first_frame_url=f"/first-{i}.jpg",
                                           first_frame_origin="auto", status="ready"))
        session.add_all([*clips, *members])
        await session.flush()
        assert await invalidate_following_clips(session, clips[0]) == 0  # 旧规则漏标

        async def requires(_session, current, previous):
            return current.id in {"c2", "c3"}

        monkeypatch.setattr(comic, "_requires_previous_frame", requires)
        assert await comic._invalidate_chain_followers(session, clips[0]) == 2
        assert clips[1].video_status == clips[2].video_status == "stale"
        assert members[1].status == "stale" and members[1].video_url == "/old-2.mp4"  # 旧片保留
        assert members[1].first_frame_url is None
        assert clips[3].video_status == "ready" and clips[3].version == 1  # 不接尾帧的段不动
        # 已经过期的不重复加版本号
        assert await comic._invalidate_chain_followers(session, clips[0]) == 0
        assert clips[1].version == 2
    await engine.dispose()
