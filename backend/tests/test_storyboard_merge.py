"""连续旁白合并：一镜一句旁白会让「每一句都单独出一次片」。

实测（2026-10-11 线上刀剑神域第1集）：19 镜里 12 镜是纯旁白，台词总长 115.9 秒，
却因为每镜 8 秒、两镜相加超过单次上限 12 秒而装不进一个片段 —— 出片 19 次、约 2 小时。
"""

from app.services.tasks.handlers.comic import (
    MERGED_SHOT_DURATIONS,
    merge_voiceover_shots,
    speech_seconds,
)


def _shot(body: str, duration: float = 8.0) -> dict:
    return {
        "body": body,
        "duration_sec": duration,
        "kind": "旁白",
        "shot_no": "镜头1",
        "prompt": "画面提示词",
        "frame_prompt": "首帧提示词",
        "video_prompt": "视频提示词",
    }


def test_two_short_voiceover_shots_merge_into_one():
    a = _shot("旁白（VO）：少女总是待在最前线战斗。")
    b = _shot("旁白（VO）：这是因为战争终于结束了。")
    out = merge_voiceover_shots([a, b])
    assert len(out) == 1
    # 台词一个字不改
    assert out[0]["body"] == f"{a['body']}\n{b['body']}"
    # 合并后的时长要够念完
    assert out[0]["duration_sec"] >= speech_seconds(out[0]["body"])
    assert out[0]["duration_sec"] in MERGED_SHOT_DURATIONS


def test_merge_stops_at_the_single_generation_cap():
    """三句加起来超过 12 秒时分两镜，不硬塞。"""
    line = "旁白（VO）：" + "啊" * 20   # 约 5.4 秒
    out = merge_voiceover_shots([_shot(line), _shot(line), _shot(line)])
    assert len(out) == 2
    for shot in out:
        assert speech_seconds(shot["body"]) <= MERGED_SHOT_DURATIONS[-1]


def test_action_shot_breaks_the_merge():
    a = _shot("旁白（VO）：少女总是待在最前线战斗。")
    action = _shot("△ 少女抬头看向天空。")
    c = _shot("旁白（VO）：这是因为战争终于结束了。")
    out = merge_voiceover_shots([a, action, c])
    assert len(out) == 3


def test_scene_shot_is_not_merged():
    a = _shot("旁白（VO）：少女总是待在最前线战斗。")
    scene = _shot("△ 白色圆柱连绵的回廊上，回响着两道脚步声。")
    out = merge_voiceover_shots([a, scene])
    assert len(out) == 2


def test_merge_keeps_the_first_shots_picture_prompt():
    a = _shot("旁白（VO）：少女总是待在最前线战斗。")
    b = _shot("旁白（VO）：这是因为战争终于结束了。")
    b["prompt"] = "另一张画面"
    out = merge_voiceover_shots([a, b])
    assert out[0]["prompt"] == a["prompt"]
