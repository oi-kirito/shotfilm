"""p12（11-25 晚）长链拆分：B = 对白正反打默认不接上一段尾帧；C = 时间轴上手动「断点」。零调用，不花钱。

B：官方 H3 片段边界，上一段最后在说话的人和本段先开口的人不同 → 按同场切镜（不接尾帧、不用等上一段）。
C：project.config_json.clip_junctions[clip_id].break = True → 这一处不接上一段尾帧，「连续生成」和标过期都到这里停。
"""

from __future__ import annotations

from types import SimpleNamespace

import pytest

from app.api.projects import apply_junction_action
from app.models import Project, ProjectClip, ProjectFragment
from app.services import continuity
from app.services.tasks.handlers import comic
from app.services.tasks.handlers.comic import dialogue_reverse_cut, official_chain_decision, official_verdict


# ---------------------------------------------------------------- B：对白正反打

def test_speakers_skip_narration_and_labels():
    text = "△ 外婆把橘子递过去。\n旁白：那年冬天很冷。\n林夏（OS）：我记得。\n场景：候车亭\n外婆（笑）：拿着，路上吃。"
    assert comic._official_speakers(text) == ["外婆"]


def test_dialogue_reverse_shot_does_not_chain():
    prev = "△ 外婆把橘子递过去。\n外婆：拿着，路上吃。"
    cur = "△ 女孩接过橘子。\n女孩：谢谢外婆。"
    assert dialogue_reverse_cut(prev, cur) == ("外婆", "女孩")
    ok, reason = official_chain_decision(prev, cur)
    assert not ok and "正反打" in reason
    verdict = official_verdict(ok, reason)
    assert verdict["kind"] == "cut" and verdict["source"] == "inferred" and "不接上一段尾帧" in verdict["reason"]


def test_dialogue_rules_that_still_chain():
    # 同一个人接着说（一段话拆成两段）
    assert official_chain_decision("陆云：我……", "陆云：我一定会回来。")[0]
    # 只有一边有台词 / 只有旁白
    assert official_chain_decision("△ 他点头。", "女孩：走吧。")[0]
    assert official_chain_decision("外婆：走吧。", "△ 两人起身。")[0]
    assert official_chain_decision("旁白：那年冬天。", "画外音：很冷。")[0]
    # 项目关掉 B（config.chain_dialogue_cut = false）
    assert official_chain_decision("外婆：拿着。", "女孩：谢谢。", dialogue_cut=False)[0]
    # 换场 / 时间跳跃的理由优先，kind 不会被说成切镜
    ok, reason = official_chain_decision("外婆：拿着。", "次日清晨\n女孩：谢谢。")
    assert not ok and official_verdict(ok, reason)["kind"] == "time_jump"


def test_old_verdicts_unchanged():
    assert official_verdict(True, "同场景、时间连续")["kind"] == "continuous"
    assert official_verdict(False, "本段开头是新场次")["kind"] == "scene_change"
    assert official_verdict(False, "本段开头有时间跳跃")["kind"] == "time_jump"


# ---------------------------------------------------------------- C：手动断点（出片口径）

def _project(junctions):
    return SimpleNamespace(id="p", config_json={"clip_junctions": junctions})


def test_breakpoint_overrides_to_cut():
    project = _project({
        "c2": {"break": True},
        "c3": {"break": True, "override": "scene_change"},
        "c4": {"break": True, "override": "continuous"},
        "c5": {"override": "continuous"},
    })
    assert comic._junction_override_from(project, "c2") == "cut"
    assert comic._junction_override_from(project, "c3") == "scene_change"
    assert comic._junction_override_from(project, "c4") == "cut"
    assert comic._junction_override_from(project, "c5") == "continuous"
    assert comic._junction_breaks_from(project) == {"c2", "c3", "c4"}
    assert comic._junction_breaks_from(SimpleNamespace(config_json=None)) == set()


class _GetSession:
    def __init__(self, project):
        self.project = project

    async def get(self, model, key):
        assert model is Project
        return self.project


@pytest.mark.asyncio
async def test_breakpoint_beats_auto_chain(monkeypatch):
    async def never(*_args, **_kwargs):  # 断点在自动判断之前生效，不该走到这里
        raise AssertionError("official chain should not run")

    monkeypatch.setattr(comic, "_official_auto_chain", never)
    session = _GetSession(_project({"c2": {"break": True}}))
    cur = SimpleNamespace(id="c2", project_id="p", shots=[])
    prev = SimpleNamespace(id="c1", project_id="p", shots=[])
    assert await comic._requires_previous_frame(session, cur, prev) is False
    # 没断点、手动同机位连续：照旧接
    session = _GetSession(_project({"c2": {"override": "continuous"}}))
    assert await comic._requires_previous_frame(session, cur, prev) is True
    assert await comic._junction_break_ids(_GetSession(_project({"c2": {"break": True}})), cur) == {"c2"}


# ---------------------------------------------------------------- C：衔接标记显示

def test_boundary_kind_and_report_show_breakpoint():
    auto = {"kind": "continuous", "source": "inferred", "reason": "官方模式：同场景、时间连续，自动接上一段尾帧"}
    got = continuity.boundary_kind([], [], auto=auto, breakpoint=True)
    assert got["kind"] == "cut" and got["source"] == "manual" and "断点" in got["reason"]
    assert continuity.boundary_kind([], [], override="time_jump", breakpoint=True)["kind"] == "time_jump"
    assert continuity.boundary_kind([], [], override="continuous", breakpoint=True)["kind"] == "cut"
    report = continuity.boundary_report(prev_shots=[], cur_shots=[], auto=auto, breakpoint=True, will_use_tail=False)
    assert report["breakpoint"] is True and report["kind"] == "cut"
    assert continuity.boundary_report(prev_shots=[], cur_shots=[], auto=auto)["breakpoint"] is False


# ---------------------------------------------------------------- C：存档怎么改（和手动衔接类型共存）

def test_apply_junction_action_breakpoint_rules():
    entry = apply_junction_action({"override": "continuous", "ack": "sig", "verify": {"status": "passed"}}, "set_break")
    assert entry["break"] is True and "override" not in entry and entry["override_before_break"] == "continuous"
    assert "ack" not in entry and entry["verify"] == {"status": "passed"}
    # 取消断点：原来的「同机位连续」还回去
    back = apply_junction_action(entry, "clear_break")
    assert back.get("override") == "continuous" and "break" not in back and "override_before_break" not in back
    # 换场 / 切镜和断点不矛盾：原样保留
    kept = apply_junction_action({"override": "scene_change"}, "set_break")
    assert kept == {"override": "scene_change", "break": True}
    # 「恢复自动判断」只清衔接类型，断点保留；没断点时和以前一样整条清空
    assert apply_junction_action({"override": "cut", "break": True, "verify": {}}, "clear") == {"break": True}
    assert apply_junction_action({"override": "cut", "verify": {}}, "clear") == {}
    # 手动改成同机位连续 = 要接尾帧，顺带取消断点
    cont = apply_junction_action({"break": True, "override_before_break": "continuous"}, "set_kind", kind="continuous")
    assert cont == {"override": "continuous"}
    # 改成别的类型不动断点
    assert apply_junction_action({"break": True}, "set_kind", kind="cut") == {"break": True, "override": "cut"}
    with pytest.raises(ValueError):
        apply_junction_action({}, "set_kind", kind="bogus")
    with pytest.raises(ValueError):
        apply_junction_action({}, "ignore")


def test_junction_api_accepts_break_actions():
    from app.api.projects import ClipJunctionIn

    assert ClipJunctionIn(action="set_break").action == "set_break"
    assert ClipJunctionIn(action="clear_break").action == "clear_break"
    with pytest.raises(Exception):
        ClipJunctionIn(action="drop_all")


# ---------------------------------------------------------------- C：上一段重出，标过期到断点为止

@pytest.mark.asyncio
async def test_invalidation_stops_at_breakpoint(monkeypatch):
    from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

    from app.models import Base
    from app.services.clip_versions import invalidate_following_clips

    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    async with engine.begin() as connection:
        await connection.run_sync(Base.metadata.create_all)
    session = async_sessionmaker(engine, expire_on_commit=False)()
    try:
        session.add(Project(id="p", user_id="u", config_json={"clip_junctions": {"c3": {"break": True}}}))
        clips = []
        for i in range(1, 5):
            clips.append(ProjectClip(id=f"c{i}", project_id="p", episode_id="e", index=i, shots=[],
                                     video_url=f"/old-{i}.mp4", last_frame_url=f"/old-{i}.jpg",
                                     video_status="ready", version=1, prompt=f"clip {i}"))
            session.add(ProjectFragment(id=f"f{i}", project_id="p", episode_id="e", clip_id=f"c{i}", index=i,
                                        video_url=f"/old-{i}.mp4", first_frame_origin="auto", status="ready"))
        session.add_all(clips)
        await session.flush()

        async def requires(_session, current, _previous):  # 不看断点时 2–4 段都接尾帧
            return current.id in {"c2", "c3", "c4"}

        monkeypatch.setattr(comic, "_requires_previous_frame", requires)
        assert await invalidate_following_clips(session, clips[0]) == 1
        assert [c.video_status for c in clips] == ["ready", "stale", "ready", "ready"]
    finally:
        await session.close()
        await engine.dispose()
