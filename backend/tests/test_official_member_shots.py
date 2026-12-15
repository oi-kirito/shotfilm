from types import SimpleNamespace

from app.services import continuity
from app.services.tasks.handlers import comic

SHOP = "11111111-1111-1111-1111-111111111111"
CAFE = "22222222-2222-2222-2222-222222222222"


def _m(i, body, key=""):
    return SimpleNamespace(index=i, body=body, duration_sec=3.75, frame_prompt="f", video_prompt="v",
                           shot_no=None, continuity_key=key)


ASSETS = [SimpleNamespace(id=SHOP, kind="scene", name="旧书店"), SimpleNamespace(id=CAFE, kind="scene", name="咖啡馆"),
          SimpleNamespace(id="c1", kind="character", name="林川")]


def test_member_shots_carry_scene_and_inherit():
    shots = comic._official_member_shots(
        [_m(2, "林川翻书"), _m(1, f"旧书店[creative-asset:{SHOP}]内，林川推门")], ASSETS)
    assert [s["shot_no"] for s in shots] == [1, 2]
    assert shots[0]["scene_name"] == "旧书店" and shots[1]["scene_name"] == "旧书店"
    assert all(s["derived"] == "official_members" for s in shots)


def test_scene_change_detected_between_official_clips():
    prev = comic._official_member_shots([_m(1, f"[creative-asset:{SHOP}]林川合上日记")], ASSETS)
    cur = comic._official_member_shots([_m(1, f"[creative-asset:{CAFE}]林川站在门口")], ASSETS)
    verdict = continuity.boundary_kind(prev, cur)
    assert verdict["kind"] == "scene_change"


def test_no_scene_ref_gives_no_scene_name():
    shots = comic._official_member_shots([_m(1, "林川看着他")], ASSETS)
    assert "scene_name" not in shots[0]
