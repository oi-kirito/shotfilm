"""11-25 晚：官方 H3（U24 片段级）自动衔接按片段边界判断：同场景、时间连续默认接上一段尾帧。

旧规则看镜头级场景名 + 连续机位组号，官方模式下 clip.shots 没有场景名、拆镜几乎每镜换组号，
永远判「不接」，用户只能逐段手动改「同机位连续」。
"""

from __future__ import annotations

from app.services import continuity
from app.services.tasks.handlers.comic import official_chain_decision


def test_same_scene_continuous_action_chains():
    ok, reason = official_chain_decision("再起身把另外两只捡回来，也放到凳面上。", "△ 老人坐到长凳左端，",
                                         prev_scene_ids=["s1"], cur_scene_ids=["s1"])
    assert ok and "同场景" in reason
    # 没有场景信息也默认接
    assert official_chain_decision("他抬眼看了看。", "△ 女孩双手解下围巾。")[0]


def test_scene_heading_or_time_jump_does_not_chain():
    assert not official_chain_decision("……", "第二场　老宅　夜　内景\n△ 林晚晚推门进来。")[0]
    assert not official_chain_decision("……", "次日清晨，陆云背着包袱出门。")[0]
    assert not official_chain_decision("……", "△ 苍风岭·山间，历年，外景。上山打柴的百姓常见怪人。")[0]
    assert official_chain_decision("……", "△ 怪人看着陆云，眼中掠过一丝叹息，似乎察觉到了什么；陆云走到他近前。")[0]
    assert not official_chain_decision("……", "十年之后，山洞口长满青苔。")[0]
    assert not official_chain_decision("……", "△ 闪回：小时候的陆云在河边。")[0]
    # 片刻后不算时间跳跃
    assert official_chain_decision("……", "片刻后，他把剥好的橘子掰成两半，")[0]


def test_different_scene_assets_do_not_chain():
    ok, reason = official_chain_decision("……", "△ 两人走出石窟。", prev_scene_ids=["cave"], cur_scene_ids=["ridge"])
    assert not ok and "场景不同" in reason
    assert official_chain_decision("……", "……", prev_scene_ids=["cave", "ridge"], cur_scene_ids=["ridge"])[0]
    assert not official_chain_decision("……", "……", prev_scene_name="候车亭", cur_scene_name="老宅")[0]


def test_boundary_kind_uses_auto_unless_manual():
    auto = {"kind": "continuous", "source": "inferred", "reason": "官方模式：同场景、时间连续，自动接上一段尾帧"}
    got = continuity.boundary_kind([], [], auto=auto)
    assert got["kind"] == "continuous" and got["source"] == "inferred"
    manual = continuity.boundary_kind([], [], override="cut", auto=auto)
    assert manual["kind"] == "cut" and manual["source"] == "manual"
    # 没有 auto 时行为不变
    assert continuity.boundary_kind([], [])["kind"] == "cut"


def test_render_body_follow_chain_defaults_on():
    from app.schemas import RenderEpisodeIn

    assert RenderEpisodeIn().follow_chain is True
    assert RenderEpisodeIn(follow_chain=False).follow_chain is False
