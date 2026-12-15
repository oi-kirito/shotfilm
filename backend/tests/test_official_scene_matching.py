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


def test_previous_context_stops_at_new_location_but_respects_last_shot():
    clip = Row(shots=[{"scene_name": TRAIN.name}])
    old = Row(shots=[], referenced_asset_ids=[HOUSE.id])
    assert comic._official_scene_changed(clip, old, ASSETS)
    old.shots = [{"scene_name": HOUSE.name}, {"scene_name": TRAIN.name}]
    assert not comic._official_scene_changed(clip, old, ASSETS)
    old.shots = []
    old.referenced_asset_ids = []
    assert not comic._official_scene_changed(clip, old, ASSETS)
