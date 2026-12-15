"""连续性台账（services/continuity.py）：纯函数，不连数据库、不调模型。"""

from copy import deepcopy

from app.services import continuity as cont


def shot(scene="旧书店", time="夜", transition="", start=None, end=None, **extra):
    data = {
        "scene_name": scene, "scene_time": time, "transition_type": transition,
        "start_state": {"characters": start or [], "props": extra.pop("start_props", [])},
        "end_state": {"characters": end or [], "props": extra.pop("end_props", [])},
    }
    data.update(extra)
    return data


def person(name, **fields):
    return {"character_name": name, **fields}


LIN_SIT = person("林川", position="柜台后，坐在木凳上", facing="面向苏晚", gaze_target="苏晚",
                 left_hand="空手", right_hand="日记本", costume="黑色连帽外套", injury="左手背擦伤")
SU_STAND = person("苏晚", position="柜台前，站着", facing="面向林川", left_hand="雨伞", right_hand="空手",
                  costume="米色风衣")


def two_shot(**extra):
    return shot(
        start=[deepcopy(LIN_SIT), deepcopy(SU_STAND)], end=[deepcopy(LIN_SIT), deepcopy(SU_STAND)],
        composition="林川位于画面左侧，苏晚位于画面右侧",
        opening_composition="林川在画面左侧，苏晚在画面右侧",
        direction={"scene_id": "S1", "coverage": "two_shot", "subject": "", "camera_side": "A",
                   "gaze_direction": "none", "scene_lighting": "台灯暖光从画面左侧打来"},
        scene_anchors="柜台、书架、台灯、木门",
        **extra,
    )


def kinds(conflicts):
    return [c["rule"] for c in conflicts]


# ------------------------------------------------------------------ 台账推进
def test_ledger_advances_from_end_state():
    first = two_shot()
    first["end_state"]["characters"][0]["right_hand"] = "空手"
    first["end_state"]["characters"][0]["left_hand"] = "日记本"
    first["end_state"]["props"] = [{"prop_name": "日记本", "state": "翻开", "owner": "林川", "location": "林川左手"}]
    ledger = cont.build_ledger([first])
    lin = ledger["characters"]["林川"]
    assert lin["posture"] == "sitting" and lin["posture_explicit"]
    assert lin["left_hand"] == "日记本" and lin["right_hand"] == "空手"
    assert lin["screen_side"] == "left"
    assert ledger["characters"]["苏晚"]["screen_side"] == "right"
    assert ledger["props"]["日记本"]["holder"] == "林川"
    assert ledger["props"]["日记本"]["hand"] == "left_hand"
    assert ledger["props"]["日记本"]["openness"] == "open"
    assert ledger["scene"]["time_bucket"] == "night"
    assert ledger["camera"]["side"] == "A"


def test_offscreen_character_keeps_state():
    first = two_shot()
    second = shot(start=[deepcopy(SU_STAND)], end=[deepcopy(SU_STAND)])
    ledger = cont.build_ledger([first, second])
    lin = ledger["characters"]["林川"]
    assert lin["in_frame"] is False
    assert lin["posture"] == "sitting"
    assert lin["right_hand"] == "日记本"


def test_posture_reads_last_state_at_end_and_ignores_intent():
    assert cont.posture_of("坐在凳上，准备起身") == "sitting"
    assert cont.posture_of("坐在凳上，准备起身", last=True) == "sitting"
    assert cont.posture_of("从凳上起身，站在柜台后", last=True) == "standing"
    assert cont.posture_of("跪在地上") == "kneeling"
    assert cont.posture_of("书店坐落在街角") == ""


# ------------------------------------------------------------------ 场景重置规则
def test_scene_change_resets_position_keeps_costume_and_injury():
    ledger = cont.build_ledger([two_shot()])
    reset = cont.apply_transition(ledger, "scene_change")
    lin = reset["characters"]["林川"]
    assert "position" not in lin and "posture" not in lin and "right_hand" not in lin
    assert lin["costume"] == "黑色连帽外套" and lin["injury"] == "左手背擦伤"
    assert "costume" in lin["soft"] and "injury" not in lin["soft"]
    assert reset["scene"] == {} and reset["camera"] == {}


def test_time_jump_keeps_costume_and_injury_as_reference():
    ledger = cont.build_ledger([two_shot()])
    reset = cont.apply_transition(ledger, "time_jump")
    assert set(reset["characters"]["林川"]["soft"]) == {"costume", "injury"}


def test_scene_change_keeps_broken_prop_and_reports_restoration():
    first = two_shot(end_props=[{"prop_name": "茶杯", "state": "摔碎成两半", "owner": "苏晚", "location": "地上"}])
    second = shot(scene="街道", time="夜", transition="scene_change", transition_reason="原文：她跑出书店",
                  start=[person("苏晚", position="路灯下")],
                  start_props=[{"prop_name": "茶杯", "state": "完好无损", "location": "苏晚手中"}])
    conflicts = cont.check_shots([second], [first])
    assert "prop_state" in kinds(conflicts)
    assert all(c["rule"] != "posture" for c in conflicts)  # 换场不比较姿态


def test_injury_survives_scene_change_and_costume_is_soft():
    first = two_shot()
    lin = person("林川", position="街口", costume="白衬衫", injury="")
    second = shot(scene="街道", transition="scene_change", transition_reason="原文：第二天", start=[lin])
    conflicts = cont.check_shots([second], [first])
    costume = next(c for c in conflicts if c["rule"] == "costume")
    assert costume["severity"] == "warn"
    injury = next(c for c in conflicts if c["rule"] == "injury")
    assert injury["previous"] == "左手背擦伤"


# ------------------------------------------------------------------ diff：越轴 / 坐站 / 持物 / 道具 / 服装 / 光线
def test_screen_side_swap_is_axis_conflict():
    first = two_shot()
    second = two_shot(transition="cut")
    second["opening_composition"] = "苏晚在画面左侧，林川在画面右侧"
    conflicts = cont.check_shots([second], [first])
    swap = next(c for c in conflicts if c["rule"] == "screen_side")
    assert swap["severity"] == "error" and not swap["fuzzy"]
    assert "林川" in swap["subject"]


def test_neutral_camera_makes_side_swap_a_warning():
    first = two_shot()
    second = two_shot(transition="cut")
    second["direction"] = {**second["direction"], "camera_side": "neutral"}
    second["opening_composition"] = "苏晚在画面左侧，林川在画面右侧"
    swap = next(c for c in cont.check_shots([second], [first]) if c["rule"] == "screen_side")
    assert swap["severity"] == "warn"


def test_camera_crossing_side_is_error():
    first = two_shot()
    second = two_shot(transition="cut")
    second["direction"] = {**second["direction"], "camera_side": "B"}
    assert "axis" in kinds(cont.check_shots([second], [first]))


def test_ots_sides_come_from_direction():
    first = two_shot()
    second = two_shot(transition="cut")
    second["opening_composition"] = "过肩镜头"
    second["direction"] = {**second["direction"], "coverage": "ots", "subject": "苏晚",
                           "foreground_character": "林川", "foreground_side": "right", "shoulder": "left"}
    swap = [c for c in cont.check_shots([second], [first]) if c["rule"] == "screen_side"]
    assert swap and swap[0]["severity"] == "error"


def test_sitting_then_standing_is_posture_conflict():
    first = two_shot()
    second = two_shot(transition="cut")
    second["start_state"]["characters"][0]["position"] = "柜台后，站着"
    conflict = next(c for c in cont.check_shots([second], [first]) if c["rule"] == "posture")
    assert conflict["severity"] == "error"
    assert conflict["previous"] == "坐" and conflict["current"] == "站"


def test_inferred_posture_is_only_a_fuzzy_warning():
    first = two_shot()
    first["end_state"]["characters"][0]["position"] = "柜台后"
    first["performance_flow"] = ["林川坐在木凳上翻看日记"]
    second = two_shot(transition="cut")
    second["start_state"]["characters"][0]["position"] = "柜台后，站着"
    conflict = next(c for c in cont.check_shots([second], [first]) if c["rule"] == "posture")
    assert conflict["severity"] == "warn" and conflict["fuzzy"]


def test_prop_switching_hands_is_detected():
    first = two_shot()
    second = two_shot(transition="cut")
    second["start_state"]["characters"][0]["right_hand"] = "空手"
    second["start_state"]["characters"][0]["left_hand"] = "日记本"
    conflict = [c for c in cont.check_shots([second], [first]) if c["rule"] == "hand_swap"]
    assert conflict and conflict[0]["severity"] == "error"


def test_prop_vanishing_from_hand_is_detected():
    first = two_shot()
    second = two_shot(transition="cut")
    second["start_state"]["characters"][0]["right_hand"] = "空手"
    assert "prop_vanished" in kinds(cont.check_shots([second], [first]))


def test_omitted_hand_is_inherited_with_warning():
    first = two_shot()
    second = two_shot(transition="cut")
    del second["start_state"]["characters"][0]["right_hand"]
    conflict = next(c for c in cont.check_shots([second], [first]) if c["rule"] == "hand_missing")
    assert conflict["severity"] == "warn" and conflict["previous"] == "日记本"


def test_prop_openness_regression():
    first = two_shot(end_props=[{"prop_name": "日记本", "state": "翻开到第一页", "owner": "林川"}])
    second = two_shot(transition="cut", start_props=[{"prop_name": "日记本", "state": "合上的", "owner": "林川"}])
    assert "prop_state" in kinds(cont.check_shots([second], [first]))


def test_costume_change_within_scene_is_error():
    first = two_shot()
    second = two_shot(transition="cut")
    second["start_state"]["characters"][1]["costume"] = "红色毛衣"
    conflict = next(c for c in cont.check_shots([second], [first]) if c["rule"] == "costume")
    assert conflict["severity"] == "error" and conflict["subject"] == "苏晚"


def test_injury_lost_within_scene():
    first = two_shot()
    second = two_shot(transition="cut")
    del second["start_state"]["characters"][0]["injury"]
    assert "injury" in kinds(cont.check_shots([second], [first]))


def test_time_of_day_jump_within_scene():
    first = two_shot()
    second = two_shot(transition="cut")
    second["scene_time"] = "黄昏"
    conflict = next(c for c in cont.check_shots([second], [first]) if c["rule"] == "time_of_day")
    assert conflict["severity"] == "error"


def test_synonym_time_word_is_not_a_conflict():
    first = two_shot()
    first["scene_time"] = "傍晚"
    second = two_shot(transition="cut")
    second["scene_time"] = "黄昏"
    assert "time_of_day" not in kinds(cont.check_shots([second], [first]))


def test_lighting_change_in_same_scene_id_is_warning():
    first = two_shot()
    second = two_shot(transition="cut")
    second["direction"] = {**second["direction"], "scene_lighting": "顶灯冷白光"}
    conflict = next(c for c in cont.check_shots([second], [first]) if c["rule"] == "lighting")
    assert conflict["severity"] == "warn"


def test_eyeline_flip_on_same_subject():
    first = two_shot()
    first["direction"] = {**first["direction"], "coverage": "single", "subject": "林川", "gaze_direction": "right"}
    second = two_shot(transition="cut")
    second["direction"] = {**second["direction"], "coverage": "single", "subject": "林川", "gaze_direction": "left"}
    assert "gaze" in kinds(cont.check_shots([second], [first]))


def test_repeated_sit_down_and_door_opening():
    first = two_shot(performance_flow=["苏晚推开木门走进来"], scene_state_change="木门被推开")
    second = two_shot(transition="cut", performance_flow=["林川坐下，抬头看苏晚", "苏晚推开门"])
    rules = [(c["rule"], c["subject"]) for c in cont.check_shots([second], [first])]
    assert ("repeat_action", "林川") in rules
    assert ("repeat_action", "门") in rules


def test_sit_after_standing_up_in_same_shot_is_fine():
    first = two_shot()
    second = two_shot(transition="cut", performance_flow=["林川起身又坐下"])
    second["start_state"]["characters"][0]["position"] = "柜台后，坐在木凳上"
    repeats = [c for c in cont.check_shots([second], [first]) if c["rule"] == "repeat_action" and c["subject"] == "林川"]
    # 「起身」本身是重复（上一镜已坐着时不算），「起身后又坐下」不报坐下
    assert all("坐" not in c["current"] for c in repeats)


def test_repeated_pickup_of_prop_already_in_hand():
    first = two_shot()
    second = two_shot(transition="cut", performance_flow=["林川拿起日记本翻看"])
    assert any(c["rule"] == "repeat_action" and "日记本" in c["previous"] for c in cont.check_shots([second], [first]))


def test_consistent_cut_has_no_conflicts():
    first = two_shot()
    second = two_shot(transition="cut")
    assert [c for c in cont.check_shots([second], [first]) if c["severity"] == "error"] == []


# ------------------------------------------------------------------ 衔接类型判定
def test_classify_prefers_manual_then_declared_then_inferred():
    a, b = two_shot(), two_shot()
    assert cont.classify(a, b, override="continuous")["source"] == "manual"
    b["transition_type"] = "cut"
    assert cont.classify(a, b)["kind"] == "cut"
    b["transition_type"] = ""
    assert cont.classify(a, b, prev_key="k1", cur_key="k1")["kind"] == "continuous"
    assert cont.classify(a, b, prev_key="k1", cur_key="k2")["kind"] == "cut"


def test_classify_infers_scene_change_and_time_jump():
    a = two_shot()
    b = two_shot(transition="cut")
    b["scene_name"] = "街道"
    assert cont.classify(a, b)["kind"] == "scene_change"
    c = two_shot()
    c["scene_time"] = "清晨"
    assert cont.classify(a, c)["kind"] == "time_jump"


def test_continuous_requires_same_framing_when_inferred():
    a = two_shot()
    b = two_shot(shot_size="特写")
    a["shot_size"] = "中景"
    assert cont.classify(a, b, prev_key="k", cur_key="k")["kind"] == "cut"


def test_strategy_table():
    assert cont.strategy("continuous")["first_frame"] == "previous_tail"
    assert cont.strategy("continuous")["depends_on_previous"]
    assert cont.strategy("cut")["scene_state_reference"]
    assert not cont.strategy("cut")["depends_on_previous"]
    assert cont.strategy("scene_change")["first_frame"] == "none"


def test_apply_override_writes_transition():
    shots = [two_shot()]
    assert cont.apply_override(shots, "time_jump")
    assert shots[0]["transition_type"] == "time_jump" and shots[0]["transition_reason"]


# ------------------------------------------------------------------ 修复门控与模型复核
def test_repair_conflicts_skip_rules_already_validated():
    first = two_shot()
    second = two_shot(transition="cut")
    second["start_state"]["characters"][1]["costume"] = "红色毛衣"  # 现有逐字校验会报
    second["start_state"]["characters"][0]["position"] = "柜台后，站着"  # 现有校验不报
    notes = cont.repair_conflicts([second], [first])
    assert any("坐站姿态" in n for n in notes)
    assert not any("造型" in n for n in notes)


def test_only_fuzzy_conflicts_need_model_review():
    assert cont.needs_model_review([{"severity": "warn", "fuzzy": True}])
    assert not cont.needs_model_review([{"severity": "error", "fuzzy": False}, {"severity": "warn", "fuzzy": True}])
    assert not cont.needs_model_review([])


def test_brief_lists_hard_constraints():
    text = cont.brief(cont.build_ledger([two_shot()]), "cut", source="declared")
    assert "同场切镜" in text and "姿态 坐" in text and "右手 日记本" in text
    assert "时段「夜」" in text and "轴线 A 侧" in text and "林川已坐下" in text
    assert "左手背擦伤" in text


def test_brief_for_scene_change_only_carries_cross_scene_state():
    text = cont.brief(cont.build_ledger([two_shot()]), "scene_change")
    assert "造型 黑色连帽外套（参考）" in text and "伤势 左手背擦伤" in text
    assert "姿态 坐" not in text and "右手 日记本" not in text and "已完成的动作" not in text


# ------------------------------------------------------------------ 失效传播与核验状态
def test_regenerated_previous_marks_continuous_suspect():
    prev = {"tail": "/static/tail_v2.jpg", "video": "/static/v2.mp4"}
    cur = {"video": "/static/c.mp4", "status": "ready", "submitted": True, "submitted_first_frame": "/static/tail_v1.jpg"}
    assert cont.invalidation("continuous", prev, cur)["status"] == "suspect"
    cur["submitted_first_frame"] = "/static/tail_v2.jpg"
    assert cont.invalidation("continuous", prev, cur)["status"] == "ok"
    cur["status"] = "stale"
    assert cont.invalidation("continuous", prev, cur)["status"] == "stale"


def test_cut_with_old_state_reference_is_suspect():
    prev = {"tail": "/t2.jpg", "video": "/v2.mp4"}
    cur = {"video": "/c.mp4", "status": "ready", "submitted": True, "submitted_state_reference": "/t1.jpg"}
    assert cont.invalidation("cut", prev, cur)["status"] == "suspect"


def test_boundary_report_colors():
    first, second = two_shot(), two_shot(transition="cut")
    ok = cont.boundary_report(prev_shots=[first], cur_shots=[second])
    assert ok["status"] == "green" and ok["kind"] == "cut"
    second["start_state"]["characters"][0]["position"] = "柜台后，站着"
    bad = cont.boundary_report(prev_shots=[first], cur_shots=[second])
    assert bad["status"] == "red"
    acked = cont.boundary_report(prev_shots=[first], cur_shots=[second], ack=bad["signature"])
    assert acked["status"] == "green" and acked["acked"]
    videos = cont.boundary_report(
        prev_shots=[first], cur_shots=[two_shot(transition="cut")],
        previous_media={"video": "/p.mp4", "tail": "/p.jpg"},
        current_media={"video": "/c.mp4", "status": "ready", "submitted": True, "submitted_state_reference": "/p.jpg"},
    )
    assert videos["status"] == "yellow" and videos["verify"]["status"] == "unverified"
    passed = cont.boundary_report(
        prev_shots=[first], cur_shots=[two_shot(transition="cut")],
        previous_media={"video": "/p.mp4", "tail": "/p.jpg"},
        current_media={"video": "/c.mp4", "status": "ready", "submitted": True, "submitted_state_reference": "/p.jpg"},
        verify={"status": "passed", "video": "/c.mp4", "prev_tail": "/p.jpg"},
    )
    assert passed["status"] == "green"
    gray = cont.boundary_report(prev_shots=[first], cur_shots=[])
    assert gray["status"] == "gray"


def test_policy_mismatch_note():
    first, second = two_shot(), two_shot(transition="continuous")
    report = cont.boundary_report(prev_shots=[first], cur_shots=[second], will_use_tail=False)
    assert report["status"] == "yellow" and report["notes"]


# ------------------------------------------------------------------ 批量排队的依赖顺序
def test_render_order_serializes_continuous_chains_only():
    order = cont.render_order([
        {"clip_id": "c1", "kind": "scene_change"},
        {"clip_id": "c2", "kind": "continuous"},
        {"clip_id": "c3", "kind": "continuous"},
        {"clip_id": "c4", "kind": "cut"},
        {"clip_id": "c5", "kind": "scene_change"},
        {"clip_id": "c6", "kind": "continuous"},
    ])
    assert order["chains"] == [["c1", "c2", "c3"], ["c4"], ["c5", "c6"]]
    assert order["waves"] == [["c1", "c4", "c5"], ["c2", "c6"], ["c3"]]
    assert order["depends_on"] == {"c2": "c1", "c3": "c2", "c6": "c5"}
