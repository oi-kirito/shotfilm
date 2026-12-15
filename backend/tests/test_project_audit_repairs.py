from types import SimpleNamespace

import pytest

from app.services import storage
from app.services.tasks.handlers import comic


def _insert(subject):
    return {
        "scene_id": "S1", "scene_layout": "桌边", "scene_axis": "桌边对话轴线",
        "scene_lighting": "窗光", "camera_side": "neutral", "coverage": "insert",
        "subject": subject, "gaze_direction": "none", "foreground_character": "",
        "foreground_side": "", "shoulder": "",
    }


def test_legacy_insert_retains_framing_without_borrowing_the_end_state():
    shot = {
        "shot_size": "特写",
        "direction": _insert("药丸"),
        "composition": "白瓷盘与双手占满画面，断面糖心已露出",
        "scene_description": "刑台白昼，白瓷盘里断面糖心已露出",
        "start_state": {"characters": [
            {"character_name": "沈砚", "left_hand": "空手", "right_hand": "空手"},
        ]},
        "end_state": {"characters": [
            {"character_name": "沈砚", "left_hand": "小银刀"},
        ]},
    }
    prompt = comic._first_frame_prompt_for_clip([], SimpleNamespace(shots=[shot]))
    assert "药丸" in prompt
    assert "局部" in prompt and "不得补画脸部或全身" in prompt
    assert "断面糖心已露出" not in prompt
    assert "小银刀" not in prompt
    assert "必须同时出现且只出现" not in prompt


def test_prompt_rules_plan_motivated_motion_instead_of_freezing_every_shot():
    from app.services.clip_prompt import CLIP_SYSTEM
    from app.services.scene_direction import PLAN_SYSTEM

    assert "起幅" in CLIP_SYSTEM and "落幅" in CLIP_SYSTEM
    assert "同一镜里不许既运镜又改变景别" not in CLIP_SYSTEM
    assert "运镜动机" in PLAN_SYSTEM


def test_explicit_insert_opening_is_kept_and_not_expanded_to_full_bodies():
    shot = {
        "shot_size": "特写",
        "opening_composition": "只取未翻开的册页与沈砚右手，不拍脸",
        "direction": _insert("旧册"),
        "start_state": {"characters": [
            {"character_name": "沈砚", "position": "画外，右手入画"},
        ]},
        "character_states": [{"character_name": "沈砚", "state": "只有手入画"}],
    }
    prompt = comic._first_frame_prompt_for_clip([], SimpleNamespace(shots=[shot]))
    assert shot["opening_composition"] in prompt
    assert "不得补画脸部或全身" in prompt
    assert "完整手臂和身体" not in prompt


def test_camera_head_does_not_countermand_a_planned_move():
    prompt = comic._video_head([{
        "shot_size": "中景",
        "visual_content": "裴执拦住剪刀。",
        "camera_movement": "向右跟随，幅度小，速度平稳",
    }], None, None)
    assert "向右跟随" in prompt
    assert "画面里只有人物和道具在动" not in prompt


@pytest.mark.parametrize("width,height,ratio,rejected", [
    (720, 720, "9:16", True),
    (720, 1260, "9:16", False),
    (720, 1280, "9:16", False),
    (1280, 720, "9:16", True),
    (1280, 720, "16:9", False),
    (1024, 1024, "1:1", False),
    (0, 0, "9:16", False),
])
def test_aspect_check_rejects_wrong_format_without_rejecting_codec_rounding(
    monkeypatch, tmp_path, width, height, ratio, rejected,
):
    monkeypatch.setattr(storage, "probe_media", lambda _path: {
        "width": width, "height": height,
    })
    issue = storage.media_aspect_issue(tmp_path / "video.mp4", ratio)
    assert bool(issue) is rejected
    if rejected:
        assert f"{width}×{height}" in issue and ratio in issue


@pytest.mark.asyncio
async def test_wrong_aspect_is_rejected_even_with_ai_qa_off_and_keeps_old_video(
    monkeypatch, tmp_path,
):
    monkeypatch.setattr(comic, "CLIP_QA_ENABLED", False)
    monkeypatch.setattr(storage, "probe_media", lambda _path: {
        "width": 720, "height": 720,
    })
    fragment = SimpleNamespace(id="fragment-1", status="rendering")
    clip = SimpleNamespace(id="clip-1", video_status="rendering", video_url="/old.mp4")
    flushed = []

    async def flush():
        flushed.append(True)

    ctx = SimpleNamespace(
        task=SimpleNamespace(result={}, task_type="render_fragment"),
        session=SimpleNamespace(flush=flush),
        param=lambda _key, default=None: default,
    )
    outcome = await comic._clip_qa_gate(
        ctx, path=tmp_path / "wrong.mp4", spec_text="", ref_url="",
        targets=[fragment], clip=clip, label="片段 19",
        project=SimpleNamespace(config_json={"aspect_ratio": "9:16", "clip_qa": False}),
    )
    assert outcome is not None and outcome.status == "failed"
    assert clip.video_url == "/old.mp4"
    assert fragment.status == clip.video_status == "failed_hard"
    assert flushed


@pytest.mark.asyncio
async def test_first_frame_aspect_uses_project_ratio_before_video_submission(
    monkeypatch, tmp_path,
):
    monkeypatch.setattr(storage, "local_path", lambda _url: tmp_path / "frame.png")
    monkeypatch.setattr(storage, "probe_media", lambda _path: {
        "width": 720, "height": 720,
    })
    ctx = SimpleNamespace(param=lambda _key, default=None: default)
    project = SimpleNamespace(config_json={"aspect_ratio": "9:16"})
    with pytest.raises(comic.HandlerError, match="未提交视频任务"):
        await comic._validate_first_frame_aspect(ctx, project, "/frame.png")


@pytest.mark.asyncio
async def test_first_frame_aspect_honors_explicit_task_ratio(monkeypatch, tmp_path):
    monkeypatch.setattr(storage, "local_path", lambda _url: tmp_path / "frame.png")
    monkeypatch.setattr(storage, "probe_media", lambda _path: {
        "width": 720, "height": 720,
    })
    ctx = SimpleNamespace(param=lambda _key, default=None: "1:1")
    await comic._validate_first_frame_aspect(
        ctx, SimpleNamespace(config_json={"aspect_ratio": "9:16"}), "/frame.png",
    )
