"""拆镜给的时长要装得下台词。

拆镜模型只管剧情、不看台词长短：实测有 61 字的三句台词被塞进 10 秒（上限），
配音怎么放都飘。这里锁死「按字数顶档」的兜底：取第一个既够想要、又够念完的档位，
顶到最长档还不够就保持最长档（由调用方回报给用户手动拆镜）。
"""

from app.services.tasks.handlers.comic import (
    SPEECH_CPS,
    SPEECH_PAD_SEC,
    MAX_SPEECH_CHARS,
    _SHOT_SYSTEM,
    _split_speech_line,
    duration_for_speech,
    shot_fragment_fields,
    split_shot_for_speech,
    split_inline_speech,
    speech_seconds,
)
from app.services.dialogue import voice_text


def test_dialogue_line_needs_chars_over_cps_plus_pad():
    body = "江户川柯南：所以，凶手就是你——田中先生。"
    line = "所以，凶手就是你——田中先生。"
    assert speech_seconds(body) == len(line) / SPEECH_CPS + SPEECH_PAD_SEC


def test_action_only_shot_needs_no_speech():
    # 纯场景镜（旁白/动作描写）不该被当成台词念 —— 镜号标签已剥掉，一条都不抽
    assert speech_seconds("镜头三：玄关传来拖鞋声，毛利兰端着两杯麦茶停在门口。") == 0.0
    assert speech_seconds(None) == 0.0


def test_keeps_model_duration_when_speech_fits():
    assert duration_for_speech(3.3, 5) == 5
    assert duration_for_speech(0.0, 5) == 5


def test_bumps_one_tier_when_speech_does_not_fit():
    # 台词 6.5 秒塞不进 5 秒 → 顶到 8 秒
    assert duration_for_speech(6.5, 5) == 8
    # 想要 8 秒但台词要 9.2 秒 → 顶到 10 秒
    assert duration_for_speech(9.2, 8) == 10


def test_caps_at_longest_tier_when_still_too_long():
    # 61 字 / 10 秒：顶到最长档还是装不下，保持 10 秒，由调用方报出来
    body = (
        "江户川柯南：十根冰棍我要分十次才吃得完，这委托我拒了。\n"
        "圆谷光彦：按市场价换算偏低，考虑交通成本和风险，这活不划算。\n"
        "江户川柯南：光彦，你的立场变得真快。"
    )
    need = speech_seconds(body)
    assert need > 10
    assert duration_for_speech(need, 10) == 10


def _shot(body: str, dur: float = 10.0) -> dict:
    return {
        "index": 2,
        "shot_no": "镜头2",
        "kind": "对白",
        "body": body,
        "duration_sec": dur,
        "prompt": "画面提示词",
        "frame_prompt": "首帧提示词",
        "video_prompt": "画面提示词",
        "voice_key": None,
        "audio_status": "pending",
    }


def test_long_voiceover_shot_splits_until_every_part_fits():
    # 真实案例：一段 6 句旁白 + 一句对白，93 字，被拆镜模型塞进了 10 秒一镜
    body = (
        "旁白（VO）：世界看了他一百零八遍。这是第一百零九遍。他已经死了108次。"
        "第1次活了41小时，第108次撑了六年。每次死在半路，天灾排异更强。"
        "第109次，他醒在面馆门口。\n"
        "陈磊（平淡）：又是这里。就不能换个存档点吗。"
    )
    assert speech_seconds(body) > 10  # 先确认这一镜本来确实装不下
    parts = split_shot_for_speech(_shot(body))
    assert len(parts) > 1
    for p in parts:
        assert speech_seconds(p["body"]) <= float(p["duration_sec"])


def test_split_keeps_every_spoken_character_and_the_action_line():
    body = (
        "△ 陈磊抬头看天，天空是一层半透明的膜。\n"
        "旁白（VO）：世界看了他一百零八遍。这是第一百零九遍。他已经死了108次。"
        "第1次活了41小时，第108次撑了六年。每次死在半路，天灾排异更强。"
        "第109次，他醒在面馆门口。"
    )
    parts = split_shot_for_speech(_shot(body))
    # 台词一个字不改：拆出来的拼回去要跟原文一模一样
    assert "".join(voice_text(p["body"]).replace("\n", "") for p in parts) == (
        voice_text(body).replace("\n", "")
    )
    # 动作行不念，跟着第一镜走，不重复
    assert parts[0]["body"].startswith("△")
    assert not any("△" in p["body"] for p in parts[1:])
    # 第一镜保留原画面；后续续镜只接着说话，不重复整段动作。
    assert parts[0]["prompt"] == "画面提示词"
    assert all(p["prompt"] != "画面提示词" for p in parts[1:])
    assert all("不重复上一镜的动作" in p["video_prompt"] for p in parts[1:])
    assert all(p["kind"] == "旁白" for p in parts[1:])


def test_shot_that_fits_is_left_alone():
    fields = _shot("陈磊：早。", 5.0)
    assert split_shot_for_speech(fields) == [fields]


def test_episode_shot_guidance_has_no_24_shot_hard_limit():
    assert "最多 24 个镜头" not in _SHOT_SYSTEM
    assert "硬上限" not in _SHOT_SYSTEM


def test_one_shot_holds_at_most_max_speech_chars():
    assert MAX_SPEECH_CHARS == int((10 - 0.8) * 4.5)


def test_split_dialogue_preserves_shot_label_and_voice_channel_on_each_sentence():
    assert _split_speech_line("镜头2：宋安：（心声）她知道了。得赶紧走。") == [
        "镜头2：宋安：（心声）她知道了。", "镜头2：宋安：（心声）得赶紧走。",
    ]


def test_long_inner_voice_is_heard_without_lip_sync_in_the_continuation_shot():
    body = "宋安：（心声）" + "不能回头。" * 12
    first, second = split_shot_for_speech(_shot(body))
    assert first["prompt"] == "画面提示词"
    assert second["kind"] == "旁白"
    assert all(line.startswith("宋安：（心声）") for line in second["body"].splitlines())
    for key in ("frame_prompt", "video_prompt"):
        assert "闭口" in second[key] and "不出字幕" in second[key] and "对应的口型" not in second[key]


def test_mixed_continuation_shot_only_animates_the_current_speakers_mouth():
    body = "宋安： " + "别" * (MAX_SPEECH_CHARS - 1) + "！\n梁宁（OS）：不能回头。\n宋安：我先走了。"
    _, second = split_shot_for_speech(_shot(body))
    assert second["kind"] == "对白"
    assert "当前说话人" in second["video_prompt"] and "心声" in second["video_prompt"]
    assert "闭口" in second["video_prompt"]


def test_punctuation_only_remnant_is_merged_back_not_a_shot():
    """硬切一句话时可能剩下只剩标点的一片 —— 别为它单开一镜。

    实测（2026-10-11 线上刀剑神域）：有一镜正文就是「旁白（VO）：。」，
    没内容、却照样占一次出片。
    """
    body = "旁白（VO）：" + "啊" * MAX_SPEECH_CHARS + "。"
    parts = _split_speech_line(body)
    assert len(parts) == 1
    assert parts[0].endswith("。")
    # 标点也不丢：拼回去还是一样的字
    assert parts[0] == body


def test_punctuation_only_remnant_does_not_create_an_extra_shot():
    body = "旁白（VO）：" + "啊" * MAX_SPEECH_CHARS + "。"
    parts = split_shot_for_speech(_shot(body, 10.0))
    assert len(parts) == 1
    assert voice_text(parts[0]["body"]) == voice_text(body)


def test_action_and_speech_on_one_line_get_split_apart():
    # 拆镜模型有时把动作和台词写在同一行，`dialogue_lines` 只认行首的说话人，
    # 不改的话整句台词会被当成动作描写、配音直接漏掉（实测）
    body = (
        "△ 陈磊从口袋摸出笔记本，封面写着数字1。"
        "陈磊（轻声）：提前了。这次，提前了整整三个月。"
    )
    assert voice_text(body) == ""  # 拆之前根本抽不出台词
    out = split_inline_speech(body)
    assert out.splitlines() == [
        "△ 陈磊从口袋摸出笔记本，封面写着数字1。",
        "陈磊（轻声）：提前了。这次，提前了整整三个月。",
    ]
    assert voice_text(out) == "提前了。这次，提前了整整三个月。"


def test_pure_action_line_is_left_alone():
    body = "△ 玄关传来拖鞋声，毛利兰端着两杯麦茶停在门口。"
    assert split_inline_speech(body) == body


def test_inline_speakers_are_preserved_when_splitting_for_duration():
    one = "林一（心声）：" + "前" * (MAX_SPEECH_CHARS - 2) + "。"
    two = "苏晚：快走！"
    assert split_inline_speech("△ 列车进站。" + one + two).splitlines() == ["△ 列车进站。", one, two]
    parts = split_shot_for_speech(_shot(one + two, 5.0))
    assert [part["body"] for part in parts] == [one, two]


def test_timed_split_sends_only_each_shots_own_words_and_preserves_sound_cues():
    one = "雨" * (MAX_SPEECH_CHARS - 1) + "。"
    body = "△ 她回头。江宁（心声）：" + one + "叶青：快走！"
    fields = shot_fragment_fields({"frame_prompt": "两人在车站对视。", "body": body, "sound_effects": "风声"}, 1)
    first, second = split_shot_for_speech(fields)
    assert first["prompt"] == first["video_prompt"] and second["prompt"] == second["video_prompt"]
    assert first["prompt"].count(one) == 1 and "快走" not in first["prompt"]
    assert "江宁" in first["prompt"] and "闭口" in first["prompt"] and "【音效】风声" in first["prompt"]
    assert second["prompt"].count("快走！") == 1 and "叶青" in second["prompt"] and one not in second["prompt"]
    assert len(split_shot_for_speech(_shot(body))) == 2


def test_single_syllable_reply_keeps_its_own_shot_and_voice():
    fields = shot_fragment_fields({"body": "△ 她回头。苏晚：嗯", "prompt": "车站。"}, 1)
    assert fields["audio_status"] == "pending"
    assert "嗯" in fields["video_prompt"] and "苏晚" in fields["video_prompt"]
    assert speech_seconds(fields["body"]) > 0
    first, last = split_shot_for_speech(_shot("林一：" + "快" * MAX_SPEECH_CHARS + "\n苏晚：嗯"))
    assert "嗯" not in first["body"] and last["body"] == "苏晚：嗯"
    assert last["kind"] == "对白"
