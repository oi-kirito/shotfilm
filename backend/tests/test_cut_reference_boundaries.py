"""跨镜头的上一段尾帧不得绕过衔接设置混进图像参考列表。"""

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from app.models import Project, ProjectClip, ProjectFragment
from app.services import storage
from app.services.clip_versions import invalidate_following_clips
from app.services.tasks.handlers import comic
from test_clip_picture_review import shot, submit


pytestmark = pytest.mark.asyncio
TAIL = "https://example.invalid/old-tail.jpg"


async def previous_clip(shot, entry=None):
    db, clip, member, workflow = shot
    project = await db.get(Project, "p")
    project.config_json = {**project.config_json, "clip_junctions": {"c": entry or {}}}
    workflow.field_map = {**workflow.field_map, "reference_images": {"paths": ["a", "b", "c", "d"]}}
    clip.index = member.index = 2
    clip.prompt = ("Scene：@车厢\nCharacters：@青禾\nObjects：@背包\nH3 Mode：T2VA\n"
                   "integrated_multimodal_description:\n[Shot 1] On the train.")
    clip.referenced_asset_ids = ["green", "train", "bag"]
    previous = ProjectClip(id="prev", index=1, project_id="p", episode_id="e",
                           shots=clip.shots, referenced_asset_ids=["green", "train"], asset_looks=clip.asset_looks,
                           video_status="ready", video_url="https://example.invalid/prior.mp4", last_frame_url=TAIL)
    db.add_all([previous, ProjectFragment(id="before", index=1, clip_id="prev", project_id="p", episode_id="e",
                                          body="青禾走向车门。", status="ready")])
    await db.flush()
    return previous


@pytest.mark.parametrize("boundary", ["costume", "pinned", "break", "time", "scene", "missing", "cut", "reverse"])
async def test_optional_state_reference_obeys_boundary_even_with_a_free_picture_slot(shot, monkeypatch, tmp_path, boundary):
    db, clip, member, _ = shot
    entry = {"break": {"break": True}, "cut": {"override": "cut"}, "missing": {"override": "cut"}}
    previous = await previous_clip(shot, entry.get(boundary))
    if boundary in ("costume", "pinned"):
        previous.asset_looks = None
        if boundary == "pinned":
            previous.referenced_asset_ids = ["train"]
            (await db.get(ProjectFragment, "before")).character_asset_ids = ["green"]
    elif boundary == "time":
        member.body = "次日，青禾再次登上车厢。"
    elif boundary == "scene":
        previous.shots = [{"visual_content": "青禾从老屋走出。"}]
        previous.referenced_asset_ids = ["green", "home"]
    elif boundary == "missing":
        monkeypatch.setattr(storage, "static_root", lambda: tmp_path)
        previous.last_frame_url = "/static/removed-tail.jpg"
    elif boundary == "reverse":
        previous.shots = [{"scene_name": "车厢", "character_states": [{"character_name": "阿渡"}]}]
    await db.flush()
    assert not await comic._requires_previous_frame(db, clip, previous)
    payload = await submit(db, monkeypatch)
    assert payload["first_frame_url"] is None
    expected = boundary in ("cut", "reverse")
    assert payload["scene_state_reference"] == (TAIL if expected else None)
    assert payload["reference_image_urls"] == [
        storage.absolute_url("/coat.png"), storage.absolute_url("/train.png"), storage.absolute_url("/bag.png"),
    ] + ([TAIL] if expected else [])
    assert ("<Picture 4>" in payload["prompt"]) == expected
    assert ("physical continuity" in payload["prompt"]) == expected


@pytest.mark.parametrize("origin,changed,broken,clear", [
    ("auto", True, False, True), ("first_last", True, False, True), ("manual", True, False, False),
    ("auto", True, True, False), ("auto", False, False, False),
])
async def test_changed_tail_disposes_only_stale_derived_openings_before_first_video(shot, origin, changed, broken, clear):
    db, clip, member, _ = shot
    previous = await previous_clip(shot, {"break": broken})
    member.first_frame_origin, member.first_frame_url, member.status = origin, TAIL, "framed"
    await db.flush()
    assert await invalidate_following_clips(db, previous, tail_changed=changed) == 0
    assert member.first_frame_url == (None if clear else TAIL)
    assert member.status == ("pending" if clear else "framed")
    assert member.first_frame_origin == origin
    assert clip.video_status == "pending"


async def test_rebuilding_an_unfinished_following_clip_uses_the_new_tail_not_the_cached_one(shot, monkeypatch):
    db, _, member, _ = shot
    previous = await previous_clip(shot)
    member.first_frame_origin, member.first_frame_url, member.status = "auto", TAIL, "framed"
    previous.last_frame_url = "https://example.invalid/new-tail.jpg"
    await db.flush()
    monkeypatch.setattr(comic, "pick_model", AsyncMock(side_effect=AssertionError("续帧无需调用模型")))
    await invalidate_following_clips(db, previous)
    await comic._generate_first_frame_only(SimpleNamespace(), db, await db.get(Project, "p"), member)
    assert member.first_frame_url == previous.last_frame_url
    assert member.first_frame_origin == "manual"
