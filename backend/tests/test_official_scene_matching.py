from types import SimpleNamespace as Row

import pytest

from app.services.tasks.handlers import comic


HOUSE = Row(id="11111111-1111-1111-1111-111111111111", kind="scene", name="土屋堂屋", aliases=["破旧的屋子"])
TRAIN = Row(id="train", kind="scene", name="火车硬座车厢", aliases=["开往松山的火车"])
STATION = Row(id="station", kind="scene", name="松山火车站出站口广场")
CAST = Row(id="actor", kind="character", name="小平头")
ASSETS = [CAST, HOUSE, STATION, TRAIN]


def _member(frame, body="", video="", index=1):
    return Row(index=index, body=body, frame_prompt=frame, video_prompt=video)


@pytest.mark.parametrize("body", ["", "小平头捡起拉环。", "小平头：还记得土屋堂屋吗？"])
def test_new_scene_replaces_old_reference_even_without_other_matches(body):
    members = [_member("场景：火车车厢内，靠窗座位。", body)]
    shots = comic._official_member_shots(members, ASSETS)
    assert shots[0]["scene_name"] == TRAIN.name
    ids = comic._official_member_refs(members, shots, ASSETS, [HOUSE.id])
    assert ids == ([CAST.id, TRAIN.id] if body else [TRAIN.id])
    clip = Row(referenced_asset_ids=ids)
    prev = Row(referenced_asset_ids=[HOUSE.id], shots=[])
    assert not comic._inherit_previous_scene(prev, clip, ASSETS)
    assert not comic.official_chain_decision("", body, prev_scene_ids=[HOUSE.id], cur_scene_ids=ids)[0]


def test_explicit_scene_wins_and_scene_changes_keep_shot_order():
    members = [
        _member("场景：火车车厢内", f"[creative-asset:{HOUSE.id}]"),
        _member("【场景】开往松山的火车", index=2),
        _member("", index=3),
    ]
    shots = comic._official_member_shots(members, ASSETS)
    assert [s["scene_name"] for s in shots] == [HOUSE.name, TRAIN.name, TRAIN.name]
    assert comic._official_member_refs(members, shots, ASSETS, []) == [HOUSE.id, TRAIN.id]


def test_explicit_scene_mention_wins_over_a_conflicting_frame():
    members = [_member("场景：火车车厢内", "@破旧的屋子 门口")]
    shots = comic._official_member_shots(members, ASSETS)
    assert shots[0]["scene_name"] == HOUSE.name
    assert comic._official_member_refs(members, shots, ASSETS, [TRAIN.id]) == [HOUSE.id]


def test_script_location_outweighs_old_shot_plan_and_places_mentioned_in_dialogue():
    members = [_member("场景：土屋堂屋", "场景：火车硬座车厢\n时段：夜\n小平头：明天回@土屋堂屋。")]
    shots = comic._official_member_shots(members, ASSETS)
    assert shots[0]["scene_name"] == TRAIN.name and shots[0]["scene_time"] == "夜"
    assert comic._official_member_refs(members, shots, ASSETS, [HOUSE.id]) == [CAST.id, TRAIN.id]


@pytest.mark.parametrize("opening", [
    "火车车厢内，小平头从座位上一跃而起。",
    "△ 火车硬座车厢内，窗外的光线暗下来。",
    "【场景：火车硬座车厢】\n乘客们望向窗外。",
    "镜头1：火车车厢内，车轮声渐响。",
])
def test_explicit_location_at_start_of_script_beats_a_stale_frame_and_dialogue_links(opening):
    members = [_member("场景：土屋堂屋", opening + f"\n小平头：我想回[creative-asset:{HOUSE.id}]。")]
    shots = comic._official_member_shots(members, ASSETS)
    assert shots[0]["scene_name"] == TRAIN.name
    assert comic._official_member_refs(members, shots, ASSETS, [HOUSE.id]) == [CAST.id, TRAIN.id]


@pytest.mark.parametrize("body", [
    "小平头：火车车厢内，窗户旁边。",
    f"小平头：还记得[creative-asset:{HOUSE.id}]吗？",
    "△ 小平头看向远处的土屋堂屋。",
])
def test_a_location_heard_in_dialogue_or_seen_in_the_distance_is_not_the_current_setting(body):
    members = [_member("场景：松山火车站出站口广场", body)]
    shots = comic._official_member_shots(members, ASSETS)
    assert shots[0]["scene_name"] == STATION.name
    assert comic._official_member_refs(members, shots, ASSETS, [HOUSE.id]) == [CAST.id, STATION.id]


@pytest.mark.parametrize("heading", [
    "1-1 火车硬座车厢｜夜｜内", "夜 内 火车硬座车厢", "火车硬座车厢，内景，夜。",
    "【场景：火车硬座车厢 / 夜】", "火车硬座车厢｜夜", "火车硬座车厢 / 内景 / 夜",
])
def test_storyboard_heading_sets_both_location_and_period_before_stale_frame(heading):
    from app.services.h3_official import scene_heading

    members = [_member("场景：土屋堂屋\n时段：日", heading + "\n小平头：我刚从土屋堂屋出来。")]
    shots = comic._official_member_shots(members, ASSETS)
    assert (shots[0].get("scene_name"), shots[0].get("scene_time")) == (TRAIN.name, "夜")
    assert comic._official_member_refs(members, shots, ASSETS, [HOUSE.id]) == [CAST.id, TRAIN.id]
    assert TRAIN.name in scene_heading(members[0].body)
    assert comic._official_boundary_cut(shots[0], {"scene_name": TRAIN.name, "scene_time": "日"})


def test_scene_header_stays_authoritative_on_reaction_shots_until_the_next_change():
    members = [
        _member("场景：土屋堂屋\n时段：日", "1-1 火车硬座车厢｜夜｜内"),
        _member("场景：土屋堂屋\n时段：日", "小平头：我想回土屋堂屋。", index=2),
        _member("", "1-2 松山火车站出站口广场｜清晨｜外", index=3),
        _member("", "小平头挥手。", index=4),
        _member("场景：土屋堂屋\n时段：日", "△ 次日，他推开了门。", index=5),
    ]
    shots = comic._official_member_shots(members, ASSETS)
    assert [(shot["scene_name"], shot.get("scene_time")) for shot in shots] == [
        (TRAIN.name, "夜"), (TRAIN.name, "夜"), (STATION.name, "清晨"), (STATION.name, "清晨"), (HOUSE.name, "日"),
    ]
    assert comic._official_member_refs(members, shots, ASSETS, []) == [CAST.id, TRAIN.id, STATION.id, HOUSE.id]


@pytest.mark.parametrize("heading", ["1-1 候车亭｜夜｜外", "场景：候车亭\n时段：夜"])
def test_same_location_uses_the_matching_day_or_night_reference(heading):
    assets = [HOUSE, Row(id="day", name="候车亭·日", kind="scene"), Row(id="night", name="候车亭·夜", kind="scene")]
    members = [_member("场景：土屋堂屋", heading), _member("", "候车亭，日，外景。", index=2)]
    shots = comic._official_member_shots(members, assets)
    assert [shot["scene_name"] for shot in shots] == ["候车亭·夜", "候车亭·日"]
    assert comic._official_member_refs(members, shots, assets, [HOUSE.id]) == ["night", "day"]


@pytest.mark.parametrize("period", ["夜", "夜晚", "深夜"])
def test_same_location_uses_a_time_variant_and_does_not_fall_back_to_daylight(period):
    day = Row(id="day", name="候车亭·日", kind="scene")
    night = Row(id="night", name="候车亭（夜景）", kind="scene")
    neutral = Row(id="plain", name="候车亭", kind="scene")
    body = _member("", f"场景：候车亭\n时段：{period}\n他抬头。")
    for assets, wanted in (([day], []), ([day, neutral], ["plain"]), ([neutral, day, night], ["night"])):
        shots = comic._official_member_shots([body], assets)
        assert comic._official_member_refs([body], shots, assets, ["day"]) == wanted
        assert shots[0]["scene_time"] == period


@pytest.mark.parametrize("field", ["场景：候车亭·日", "场景：@候车亭·日", "场景：候车亭（日景）"])
def test_separate_period_takes_priority_over_an_outdated_scene_tag(field):
    day = Row(id="day", name="候车亭·日", kind="scene")
    night = Row(id="night", name="候车亭·夜", kind="scene")
    member = _member("场景：候车亭·日", f"{field}\n时段：晚上\n小平头：我白天来过候车亭。")
    for assets, wanted in (([day, night], ["night"]), ([day], [])):
        shots = comic._official_member_shots([member], assets)
        assert shots[0]["scene_time"] == "晚上"
        assert shots[0]["scene_name"] == ("候车亭·夜" if wanted else "候车亭")
        assert comic._official_member_refs([member], shots, assets, [day.id]) == wanted
        card = comic._align_card_setting(member.body, shots[0])
        assert "候车亭·日" not in card and "我白天来过候车亭。" in card
        assert member.body.startswith(field)


def test_stale_scene_in_action_cannot_override_the_explicit_period_or_reappear_when_art_is_missing():
    day = Row(id="day", name="候车亭·日", kind="scene")
    night = Row(id="night", name="候车亭·夜", kind="scene")
    member = _member("场景：土屋堂屋", "时段：夜\n△ @候车亭·日，风吹过。")
    for assets, wanted in (([day, night, HOUSE], ["night"]), ([day, HOUSE], [])):
        shots = comic._official_member_shots([member], assets)
        assert comic._official_member_refs([member], shots, assets, [day.id]) == wanted
        assert shots[0]["scene_name"] == ("候车亭·夜" if wanted else "候车亭")


def test_same_scene_time_variant_survives_unlabelled_cutaways_and_switches_at_an_explicit_new_period():
    assets = [Row(id="day", name="候车亭·日", kind="scene"), Row(id="night", name="候车亭·夜", kind="scene")]
    members = [_member("", "1-1 候车亭｜夜｜外"), _member("", "场景：候车亭\n她低头。", index=2),
               _member("", "时段：白天\n她抬头。", index=3)]
    shots = comic._official_member_shots(members, assets)
    assert [(s["scene_name"], s.get("scene_time")) for s in shots] == [
        ("候车亭·夜", "夜"), ("候车亭·夜", "夜"), ("候车亭·日", "白天"),
    ]
    assert comic._official_member_refs(members, shots, assets, []) == ["night", "day"]


def test_new_named_location_without_artwork_does_not_restore_the_last_room():
    members = [_member("场景：土屋堂屋", "1-2 山间小站｜夜｜外\n小平头走近。")]
    shots = comic._official_member_shots(members, ASSETS)
    assert shots[0]["scene_name"] == "山间小站"
    assert comic._official_member_refs(members, shots, ASSETS, [HOUSE.id]) == [CAST.id]


@pytest.mark.parametrize("opening", ["场景：火车硬座车厢", "△ 火车车厢内，乘客们陆续落座。"])
def test_scene_without_time_still_overrides_old_frames_until_a_new_boundary(opening):
    old = "场景：土屋堂屋\n时段：夜"
    members = [_member(old, opening), _member(old, "小平头：我想家了。", index=2),
               _member(old, "△ 翌日，他推开家门。", index=3)]
    shots = comic._official_member_shots(members, ASSETS)
    assert [(s["scene_name"], s.get("scene_time")) for s in shots] == [
        (TRAIN.name, None), (TRAIN.name, None), (HOUSE.name, "夜")]
    assert comic._official_member_refs(members[:2], shots[:2], ASSETS, [HOUSE.id]) == [CAST.id, TRAIN.id]


def test_plain_scene_field_without_artwork_does_not_fall_back_to_old_room():
    members = [_member("场景：土屋堂屋", "场景：山间小站\n小平头上前。"),
               _member("场景：土屋堂屋", "小平头环顾四周。", index=2)]
    shots = comic._official_member_shots(members, ASSETS)
    assert [s["scene_name"] for s in shots] == ["山间小站", "山间小站"]
    assert comic._official_member_refs(members, shots, ASSETS, [HOUSE.id]) == [CAST.id]


def test_repeated_location_without_a_time_keeps_the_current_night():
    members = [_member("", "1-1 火车硬座车厢｜夜｜内"),
               _member("", "△ 火车硬座车厢内，小平头看向窗外。", index=2),
               _member("时段：日", "场景：火车硬座车厢\n小平头不语。", index=3),
               _member("", "场景：火车硬座车厢\n△ 次日，他取下行李。", index=4)]
    shots = comic._official_member_shots(members, ASSETS)
    assert [s.get("scene_time") for s in shots] == ["夜", "夜", "夜", None]


@pytest.mark.parametrize("body", ["△ 林逸抬头。小林：三天后回土屋堂屋。", "Amos：三天后回土屋堂屋。",
                                  "林逸（OS）：三天后回土屋堂屋。", "车站广播：三天后回土屋堂屋。"])
def test_speech_does_not_advance_time_or_switch_to_another_location(body):
    assert comic.official_chain_decision("", body)[0]
    assert not comic.scene_ids_named_in(body, [(HOUSE.id, HOUSE.name)])
    assert not comic.official_chain_decision("", "旁白：三天后，火车进站了。")[0]


def test_reverse_cut_uses_visible_names_instead_of_mention_markup_or_substrings():
    assert not comic.official_chain_decision("", "闪回：儿时的屋子。")[0]
    assert comic.dialogue_reverse_cut("@小平头：来了。", "小平头：我来了。") is None
    assert comic.dialogue_reverse_cut("Amos：你来了。", "BOSS：是的。") == ("Amos", "BOSS")
    assert comic._official_speakers("小林[creative-asset:111]：等一下！\n林逸（OS）：快走。") == ["小林"]


@pytest.mark.parametrize("speaker", ["小平头", "小平头（迟疑，低声）", "@林逸（内心，略有疑惑）"])
def test_speaking_about_a_scene_heading_does_not_change_the_location(speaker):
    from app.services.h3_official import scene_heading

    body = f"{speaker}：火车硬座车厢，夜，内景。"
    assert not scene_heading(body)
    assert comic.official_chain_decision("", body)[0]
    shots = comic._official_member_shots([_member("", "1-1 土屋堂屋｜日｜内"), _member("", body, index=2)], ASSETS)
    assert (shots[1]["scene_name"], shots[1]["scene_time"]) == (HOUSE.name, "日")


def test_an_ambiguous_train_compartment_never_picks_a_random_car():
    assets = [*ASSETS, Row(id="soft", name="火车软座车厢", kind="scene")]
    assert "scene_name" not in comic._official_member_shots([_member("", "火车车厢内，乘客靠窗。")], assets)[0]
    tagged = _member("场景：火车车厢", f"场景：[creative-asset:{HOUSE.id}]")
    assert comic._official_member_shots([tagged], assets)[0]["scene_name"] == HOUSE.name


@pytest.mark.parametrize("boundary", [
    {"transition_type": "time_jump"}, {"transition_type": "scene_change"},
    {"scene_time": "夜"}, {"body": "△ 次日清晨，他推开车门。"},
])
def test_same_reference_does_not_force_a_new_scene_to_inherit_previous_context(boundary):
    old = Row(shots=[{"scene_name": TRAIN.name, "scene_time": "日"}], referenced_asset_ids=[TRAIN.id])
    current = Row(shots=[{"scene_name": TRAIN.name, **boundary}], referenced_asset_ids=[TRAIN.id])
    assert comic._official_scene_changed(current, old, ASSETS)
    current.shots = [{"scene_name": TRAIN.name, "body": "林逸：次日我们就到了。"}]
    assert not comic._official_scene_changed(current, old, ASSETS)


@pytest.mark.asyncio
async def test_official_auto_chain_also_respects_structured_time_boundaries():
    async def get(*_):
        return Row(config_json={"h3_prompt_mode": "official"})

    old = Row(shots=[{"scene_name": TRAIN.name, "scene_time": "日"}])
    current = Row(shots=[{"scene_name": TRAIN.name, "scene_time": "夜"}])
    decision = await comic.official_auto_verdict(Row(get=get), current, old)
    assert decision and decision["kind"] == "time_jump"


def test_ambiguous_or_unlabelled_places_do_not_override_existing_reference():
    assets = [*ASSETS, Row(id="soft", name="火车软座车厢", kind="scene")]
    for frame in ("场景：火车车厢内，靠窗座位", "场景：火车", "远处的火车车厢内有人"):
        members = [_member(frame)]
        shots = comic._official_member_shots(members, assets)
        assert "scene_name" not in shots[0]
        assert comic._official_member_refs(members, shots, assets, [HOUSE.id]) == [HOUSE.id]


def test_exact_name_beats_approximation_and_video_scene_is_a_fallback():
    exact = Row(id="exact", name="火车车厢", kind="scene")
    members = [_member("场景：火车车厢内", video="场景：破旧屋子内"), _member("", video="场景：破旧屋子内", index=2)]
    shots = comic._official_member_shots(members, [*ASSETS, exact])
    assert [s["scene_name"] for s in shots] == [exact.name, HOUSE.name]


@pytest.mark.parametrize("last,expected", [
    ({"scene_name": "山间小站"}, ""),
    ({"scene_name": "开往松山的火车"}, TRAIN.id),
    ({"scene_asset_ids": [STATION.id]}, STATION.id),
    ({"scene_asset_ids": ["deleted"]}, ""),
    ({}, ""),
])
def test_inheritance_follows_the_actual_closing_scene_and_never_guesses_between_two_places(last, expected):
    previous = Row(shots=[{"scene_name": HOUSE.name}, last], referenced_asset_ids=[HOUSE.id, TRAIN.id])
    current = Row(shots=[{"body": "他抬头。"}], referenced_asset_ids=[CAST.id])
    inherited = comic._inherit_previous_scene(previous, current, ASSETS)
    assert current.referenced_asset_ids == [CAST.id] + ([expected] if expected else [])
    assert inherited == next((a.name for a in ASSETS if a.id == expected), "")


@pytest.mark.parametrize("before,after,cut", [
    ("日", "白天", False), ("白昼", "Day", False), ("夜", "夜晚", False), ("夜里", "晚上", False),
    ("夜晚", "深夜", True), ("早晨", "上午", True), ("日间", "晚上", True),
])
def test_explicit_period_aliases_keep_the_shot_boundary_unless_time_really_changes(before, after, cut):
    previous, current = {"scene_time": before}, {"scene_time": after}
    assert bool(comic._official_boundary_cut(current, previous)) is cut
    assert comic._official_boundary_cut({**current, "transition_type": "time_jump"}, previous)


@pytest.mark.parametrize("title,period,light", [
    ("【转场】候车厅｜晚上｜内", "晚上", "夜"),
    ("△ 转场到候车厅，夜间，内景。", "夜间", "夜"),
    ("【场景切换】至 候车厅，夜，内景", "夜", "夜"),
    ("[换场] 候车厅，白昼，内景", "白昼", "日"),
    ("【场景】候车厅 白日 内", "白日", "日"),
    ("3-1 松山车站，候车厅，日间，内景", "日间", "日"),
    ("转场：候车厅｜夜景", "夜景", "夜"),
    ("换场至候车厅｜day", "day", "日"),
    ("【场景切换】候车厅·夜", "夜", "夜"),
    ("【转场】内景 NIGHT 候车厅", "NIGHT", "夜"),
])
def test_transition_headings_choose_new_place_and_period_for_following_reactions(title, period, light):
    heading, place, time = comic.scene_heading_parts(title + "\n小平头下车。")
    assert place == "候车厅" and period == time
    assert heading.count("【") == heading.count("】") and heading.count("[") == heading.count("]")
    variants = [Row(id=k, kind="scene", name="候车厅·" + k, aliases=[]) for k in ("日", "夜")]
    assets = ASSETS + variants
    members = [_member("场景：土屋堂屋", title, index=1), _member("场景：土屋堂屋", "小平头看表。", index=2)]
    shots = comic._official_member_shots(members, assets)
    assert [s.get("scene_name") for s in shots] == ["候车厅·" + light] * 2
    assert [s.get("scene_time") for s in shots] == [period, period]
    assert shots[0]["scene_asset_ids"] == [light]
    assert HOUSE.id not in comic._official_member_refs(members, shots, assets, [HOUSE.id])


@pytest.mark.parametrize("transition", ["【转场】巷口", "△ 转场到巷口。", "[换场] 巷口", "场景切换至巷口"])
def test_explicit_transition_to_same_location_does_not_restore_previous_lighting(transition):
    lane = Row(id="lane", kind="scene", name="巷口", aliases=[])
    members = [
        _member("", "1-1 巷口，晚上，外景。"),
        _member("场景：土屋堂屋\n时段：深夜", transition, index=2),
        _member("时段：深夜", "小平头看表。", index=3),
    ]
    before, cut, after = comic._official_member_shots(members, ASSETS + [lane])
    assert before["scene_time"] == "晚上"
    assert comic._official_boundary_cut(cut, before)
    for shot in (cut, after):
        assert shot["scene_name"] == lane.name and not shot.get("scene_time")
    assert not comic._official_boundary_cut(after, cut)


def test_bracketed_transition_never_truncates_a_place_or_uses_a_period_for_its_name():
    assert comic.scene_heading_parts("【转场】到达大厅")[1] == "到达大厅"
    assert comic.scene_heading_parts("【换场】至善公园")[1] == "至善公园"
    assert comic.scene_heading_parts("转场：夜市")[1] == "夜市"
    rows = [_member("", "1-1 土屋堂屋 白天 内"), _member("场景：土屋堂屋", "转场：晚上", index=2),
            _member("场景：土屋堂屋", "小平头开灯。", index=3)]
    before, cut, after = comic._official_member_shots(rows, ASSETS)
    assert before["scene_time"] == "白天"
    assert comic._official_boundary_cut(cut, before)
    for shot in (cut, after):
        assert shot["scene_time"] == "晚上" and not shot.get("scene_name")
        assert not shot.get("scene_asset_ids")
    assert comic._official_member_refs(rows[1:], [cut, after], ASSETS, [HOUSE.id]) == [CAST.id]


def test_period_only_shot_does_not_restore_old_day_scene_or_take_its_last_frame():
    day = Row(id="day", name="候车亭·日", kind="scene")
    assets = [day, CAST]
    members = [_member("", "时段：夜晚\n小平头看表。")]
    shots = comic._official_member_shots(members, assets)
    old = Row(shots=[{"scene_name": day.name}], referenced_asset_ids=[day.id])
    clip = Row(shots=shots, referenced_asset_ids=[CAST.id])
    assert comic._official_member_refs(members, shots, assets, [day.id, CAST.id]) == [CAST.id]
    assert comic._official_boundary_cut(shots[0], old.shots[0])
    assert comic._official_scene_changed(clip, old, assets)
    old.shots = []
    assert comic._official_scene_changed(clip, old, assets)
    assert not comic._inherit_previous_scene(old, clip, assets)
    assert clip.referenced_asset_ids == [CAST.id]
    clip.shots = [{"scene_time": "白天"}]
    assert not comic._official_scene_changed(clip, old, assets)
    assert comic._inherit_previous_scene(old, clip, assets) == day.name


@pytest.mark.parametrize("speech", [
    "小平头：明天回土屋堂屋。",
    "小平头（心声）：我想念破旧的屋子。",
    "小平头：我去过@土屋堂屋。",
    f"△ 小平头垂下眼。小平头：我想回土屋堂屋[creative-asset:{HOUSE.id}]。",
])
def test_speech_alone_cannot_move_a_reaction_shot_back_to_a_mentioned_location(speech):
    members = [_member("", speech)]
    shots = comic._official_member_shots(members, ASSETS)
    ids = comic._official_member_refs(members, shots, ASSETS, [HOUSE.id])
    assert ids == [CAST.id]
    clip = Row(shots=shots, referenced_asset_ids=ids)
    previous = Row(shots=[{"scene_name": TRAIN.name}], referenced_asset_ids=[TRAIN.id])
    assert comic._inherit_previous_scene(previous, clip, ASSETS) == TRAIN.name
    assert clip.referenced_asset_ids == [CAST.id, TRAIN.id]


@pytest.mark.parametrize("visible", ["△ 小平头走进破旧的屋子。", "画面：小平头站在土屋堂屋门口。"])
def test_a_setting_visible_in_the_action_is_kept_even_when_spoken(visible):
    members = [_member("", visible + "\n小平头：土屋堂屋里真暖和。")]
    shots = comic._official_member_shots(members, ASSETS)
    assert comic._official_member_refs(members, shots, ASSETS, []) == [CAST.id, HOUSE.id]


def test_period_only_reaction_cannot_keep_an_old_day_picture_in_the_prompt_or_card():
    day = Row(id="day", name="候车亭·日", kind="scene")
    assets = [day, CAST]
    members = [_member("", "时段：夜晚\n他看了看表。")]
    shots = comic._official_member_shots(members, assets)
    ids = comic._official_member_refs(members, shots, assets, [CAST.id, day.id])
    assert ids == [CAST.id]
    assert comic._official_scope_assets(assets, ids, shots=shots)("scene") == []
    members = [_member("", "时段：日\n他看了看表。")]
    shots = comic._official_member_shots(members, assets)
    assert comic._official_member_refs(members, shots, assets, [CAST.id, day.id]) == [CAST.id, day.id]


@pytest.mark.parametrize("line", [
    "小平头：小雨还在找红伞吗？",
    "小平头（心声）：苏雨提过那把旧伞。",
    "△ 小平头拿起听筒。小平头（电话音）：苏雨的红伞放哪了？",
])
def test_people_and_props_mentioned_in_lines_alone_do_not_get_pictures(line):
    girl = Row(id="girl", kind="character", name="苏雨", aliases=["小雨"])
    prop = Row(id="umbrella", kind="prop", name="红伞", aliases=["旧伞"])
    assets = [CAST, girl, prop, TRAIN]
    members = [_member("场景：火车硬座车厢", line)]
    shots = comic._official_member_shots(members, assets)
    assert comic._official_member_refs(members, shots, assets, [girl.id, prop.id]) == [CAST.id, TRAIN.id]
    members[0].body = "△ 苏雨接过那把红伞。" + line
    shots = comic._official_member_shots(members, assets)
    assert comic._official_member_refs(members, shots, assets, []) == [CAST.id, girl.id, prop.id, TRAIN.id]


@pytest.mark.parametrize(("opening", "period"), [
    ("△ 转场到火车硬座车厢，小平头放下包。", None),
    ("【转场】火车硬座车厢", None),
    ("转场：火车硬座车厢", None),
    ("换场至火车硬座车厢，夜，内景。", "夜"),
    ("场景切换至火车硬座车厢｜日｜内", "日"),
])
def test_explicit_transition_changes_pictures_and_blocks_the_previous_frame(opening, period):
    members = [_member("场景：土屋堂屋\n时段：白天", opening),
               _member("场景：土屋堂屋", "小平头：土屋堂屋里真暖和。", index=2)]
    shots = comic._official_member_shots(members, ASSETS)
    assert [(s.get("scene_name"), s.get("scene_time")) for s in shots] == [(TRAIN.name, period)] * 2
    assert comic._official_member_refs(members, shots, ASSETS, [HOUSE.id]) == [CAST.id, TRAIN.id]
    assert not comic.official_chain_decision("", opening)[0]


def test_new_destination_without_art_drops_the_old_room_but_dialogue_and_inserts_do_not():
    members = [_member("场景：土屋堂屋", "△ 转场到机场候机厅。小平头望向窗外。")]
    shots = comic._official_member_shots(members, ASSETS)
    assert shots[0].get("scene_name") == "机场候机厅"
    assert comic._official_member_refs(members, shots, ASSETS, [HOUSE.id]) == [CAST.id]
    for body in ("小平头：转场到火车硬座车厢。", "△ 镜头切到手部特写。", "他转场到工作室。"):
        assert comic.official_chain_decision("", body)[0]
        shots = comic._official_member_shots([_member("场景：土屋堂屋", body)], ASSETS)
        assert shots[0]["scene_name"] == HOUSE.name


def test_transition_effects_are_not_destinations_or_character_dialogue():
    for label in ("转场", "换场", "场景切换"):
        assert not comic.fragment_speech_lines(label + "：机场候机厅。")
        cues = comic.fragment_speech_lines("小平头：再见。" + label + "：机场候机厅。")
        assert [cue.text for cue in cues] == ["再见。"]
    for text in ("转场：淡出。", "转场：黑场。", "转场：叠化到近景。", "转场：镜头拉远。"):
        assert not comic.scene_heading_parts(text)[1]


def test_legacy_single_setting_is_inherited_but_a_missing_new_location_cannot_reuse_it():
    old = Row(shots=[], referenced_asset_ids=[CAST.id, HOUSE.id])
    clip = Row(shots=[], referenced_asset_ids=[])
    assert comic._inherit_previous_scene(old, clip, ASSETS) == HOUSE.name
    unknown = Row(shots=[{"scene_name": "新候车室"}], referenced_asset_ids=[])
    assert not comic._inherit_previous_scene(old, unknown, ASSETS)
    assert not unknown.referenced_asset_ids


def test_previous_context_stops_at_new_location_but_respects_last_shot():
    clip = Row(shots=[{"scene_name": TRAIN.name}])
    old = Row(shots=[], referenced_asset_ids=[HOUSE.id])
    assert comic._official_scene_changed(clip, old, ASSETS)
    old.shots = [{"scene_name": HOUSE.name}, {"scene_name": TRAIN.name}]
    assert not comic._official_scene_changed(clip, old, ASSETS)
    old.shots = []
    old.referenced_asset_ids = []
    assert not comic._official_scene_changed(clip, old, ASSETS)
