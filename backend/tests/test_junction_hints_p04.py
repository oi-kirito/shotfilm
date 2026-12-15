from app.services import continuity as c

def _shot(**kw):
    base={"scene_name":"巷口","scene_time":"夜","start_state":{"characters":[{"character_name":"林川"}]},
          "end_state":{"characters":[{"character_name":"林川"}]}}
    base.update(kw); return base

def test_declared_continuous_but_rule_says_no_suggests():
    r=c.boundary_report(prev_shots=[_shot()],cur_shots=[_shot(transition_type="continuous")],will_use_tail=False)
    assert r["suggest_kind"]=="continuous"
    assert "建议改成同机位连续" in r["notes"][0]
    assert r["kind"]=="continuous" and r["status"]=="yellow"

def test_no_suggest_when_rule_agrees_or_override():
    r=c.boundary_report(prev_shots=[_shot()],cur_shots=[_shot(transition_type="continuous")],will_use_tail=True)
    assert r["suggest_kind"]=="" and not r["notes"]
    r=c.boundary_report(prev_shots=[_shot()],cur_shots=[_shot(transition_type="continuous")],override="continuous",will_use_tail=False)
    assert r["suggest_kind"]==""

def test_uncertain_missing_scene_is_yellow_not_red():
    r=c.boundary_report(prev_shots=[_shot(scene_name="")],cur_shots=[_shot(scene_name="")],will_use_tail=False)
    assert r["uncertain"] and r["status"]=="yellow"
    assert "生成提示词后会重新判断" in r["status_text"]

def test_uncertain_when_rule_unknown():
    r=c.boundary_report(prev_shots=[_shot()],cur_shots=[_shot()],will_use_tail=None)
    assert r["uncertain"]

def test_confident_cut_stays_green():
    r=c.boundary_report(prev_shots=[_shot()],cur_shots=[_shot()],will_use_tail=False)
    assert not r["uncertain"] and r["status"]=="green" and r["suggest_kind"]==""

def test_gray_without_shots_unchanged():
    r=c.boundary_report(prev_shots=[],cur_shots=[],will_use_tail=None)
    assert r["status"]=="gray" and not r["uncertain"]


def test_no_suggest_when_user_chose_cut():
    # 用户手动改成「切镜」后，不再提示「建议改成同机位连续」（r03 B1）
    r=c.boundary_report(prev_shots=[_shot()],cur_shots=[_shot(transition_type="continuous")],override="cut",will_use_tail=False)
    assert r["suggest_kind"]==""
