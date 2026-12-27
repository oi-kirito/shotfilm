"""连续旁白合并：一镜一句旁白会让「每一句都单独出一次片」。

实测（2026-10-11 线上刀剑神域第1集）：19 镜里 12 镜是纯旁白，台词总长 115.9 秒，
却因为每镜 8 秒、两镜相加超过单次上限 12 秒而装不进一个片段 —— 出片 19 次、约 2 小时。
"""

from app.services.tasks.handlers.comic import (
    MERGED_SHOT_DURATIONS,
    merge_voiceover_shots,
    shot_fragment_fields,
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


def test_do_not_merge_across_scene_voice_or_speaker_boundaries():
    a = {**_shot("小白：你到了吗？"), "continuity_key": "1", "voice_key": "one"}
    for change in ({"body": "小陈：我到了。"}, {"body": "小白（心声）：快迟到了。"},
                   {"continuity_key": "2"}, {"voice_key": "two"}):
        b = {**a, **change}
        assert merge_voiceover_shots([a, b]) == [a, b]


def test_a_camera_cut_or_distinct_sound_effect_is_not_lost_when_the_speaker_stays_the_same():
    shot = {"body": "阿七：你来晚了。", "video_prompt": "雨夜车站", "shot_size": "近景", "group": "1"}
    a = shot_fragment_fields(shot, 1)
    for change in ({"shot_size": "远景"}, {"camera_movement": "切到对面"}, {"sound_effects": "汽笛声"}):
        b = shot_fragment_fields({**shot, "body": "阿七：快上车。", **change}, 2)
        assert merge_voiceover_shots([a, b]) == [a, b]


def test_merged_voiceover_keeps_both_sentences_in_the_render_prompt():
    fields = [shot_fragment_fields({"body": "旁白：" + line, "video_prompt": "夜色中火车远去。"}, i)
              for i, line in enumerate(("他离开了。", "她没回头。"), 1)]
    merged, = merge_voiceover_shots(fields)
    assert merged["prompt"] == merged["video_prompt"]
    assert merged["prompt"].count("他离开了。") == merged["prompt"].count("她没回头。") == 1
    assert "闭口" in merged["prompt"]
