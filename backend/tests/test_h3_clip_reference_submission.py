"""核对 H3 提示词里的图号和真正发往下游的图片。"""

import pytest

from app.models import ProjectAsset, ProjectFragment
from app.services import storage
from test_clip_picture_review import check, shot, submit


@pytest.mark.asyncio
@pytest.mark.parametrize("frame_slot", [False, True])
async def test_single_shot_retry_keeps_saved_official_bindings_and_selected_look(shot, monkeypatch, frame_slot):
    db, clip, frag, workflow = shot
    workflow.field_map = {**workflow.field_map, "frame_slots": not frame_slot}
    clip.referenced_asset_ids = []
    clip.prompt = ("Scene：@车厢\nCharacters：@小青\nObjects：@背包\nH3 Mode：T2VA\n"
                   "integrated_multimodal_description:\n[Shot 1] Slow push toward @小青 on the train.")
    (await db.get(ProjectAsset, "green")).aliases = ["小青"]
    frag.video_url = "https://example.invalid/old.mp4"
    frag.first_frame_origin = "manual"
    frag.first_frame_url = "https://example.invalid/start.jpg"
    if frame_slot:
        frag.character_asset_ids = ["green"]
    await db.flush()
    review = await check(db)
    assert [a["id"] for a in review["selected"]] == (["green", "train"] if frame_slot else ["green", "train", "bag"])
    payload = await submit(db, monkeypatch)
    assert payload["reference_image_urls"] == [storage.absolute_url(a["url"]) for a in review["selected"]]
    assert payload["reference_image_urls"][0] == storage.absolute_url("/coat.png")
    assert f"Slow push toward <Picture {1 + frame_slot}> on the train." in payload["prompt"]
    assert f"Scene：<Picture {2 + frame_slot}>" in payload["prompt"]


@pytest.mark.asyncio
@pytest.mark.parametrize("old_refs", [False, True])
async def test_pinned_shot_does_not_give_silent_background_cast_priority_over_a_speaker(shot, monkeypatch, old_refs):
    db, clip, first, _ = shot
    first.index = 1
    first.character_asset_ids = ["green"]
    first.ref_image_urls = ["/extra.png"]
    db.add_all([
        ProjectAsset(id="speaker", project_id="p", kind="character", name="林伯", image_url="/speaker.png"),
        ProjectFragment(id="g", index=2, project_id="p", episode_id="e", clip_id="c", body="阿渡望着林伯。\n林伯：到站了。"),
    ])
    clip.prompt = ("Scene：@车厢\nCharacters：@青禾，@阿渡，@林伯\nH3 Mode：T2VA\n"
                   "integrated_multimodal_description:\n[Shot 1] @青禾 enters.\n[Shot 2] @林伯 speaks to @阿渡.")
    clip.shots = [clip.shots[0], {
        "scene_name": "车厢", "character_states": [{"character_name": "阿渡"}, {"character_name": "林伯"}],
        "speech": [{"speaker": "林伯", "text": "到站了。", "speech_type": "dialogue"}],
    }]
    clip.referenced_asset_ids = ["green", "voice", "train"] if old_refs else ["green", "voice", "speaker", "train"]
    await db.flush()
    review = await check(db)
    payload = await submit(db, monkeypatch)
    assert payload["reference_image_urls"] == [storage.absolute_url(url) for url in ("/coat.png", "/speaker.png", "/extra.png")]
    assert [a["id"] for a in review["selected"]] == ["green", "speaker"]
    assert "<Picture 2> speaks to 阿渡" in payload["prompt"]
