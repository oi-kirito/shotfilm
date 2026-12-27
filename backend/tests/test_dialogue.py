"""从「分镜正文」抽台词：只念对白与旁白，**不念说话人**。

纯文本函数，不打上游、不连库。
"""

import pytest

from app.services.dialogue import dialogue_lines, rehearsal_seconds, shot_speech_lines, speech_lines, split_inline_speech, voice_text, voiceover_speaker


@pytest.mark.parametrize("tag", ["内心吐槽","心中吐槽","心里吐槽","心中暗骂","内心暗道","OS惊讶","O.S.迟疑","内心独白OS","心里默念","心中想着"])
def test_thought_notes_with_tone_are_still_internal(tag):
    for source in (f"林逸（{tag}）：她怎么来了？", f"林逸：【{tag}】她怎么来了？"):
        assert shot_speech_lines("", "", source=source, characters=["林逸"]) == [("林逸", "她怎么来了？", "inner")]


@pytest.mark.parametrize("note", ["嘴唇紧闭，没说话","摇头示意，不说话","默默点头，没有开口","闭着嘴","一声不吭","抿了抿唇，轻轻摇头","双唇紧闭","没有开口，只是点头","林老头轻轻摇头，一言不发","一言不发，转头看向窗外"])
def test_mixed_quiet_reactions_are_not_dialogue_or_stale_lines(note):
    body = f"林老头：（{note}）"
    assert voice_text(body) == ""
    assert shot_speech_lines("林老头", "上次台词。", "dialogue", source=body) == []
    assert voice_text(f"林逸：拿好。（{note}）林老头：知道了。") == "拿好。\n知道了。"


def test_performance_in_reported_words_and_emotional_speech_stays_spoken():
    text = "林逸（内心激动地说）：他说的是“（嘴唇紧闭，没说话）”，对吗？"
    assert speech_lines(text) == [("林逸", "他说的是“（嘴唇紧闭，没说话）”，对吗？", "dialogue")]


@pytest.mark.parametrize('tag', ['电话铃声', '手机铃声', '铃声', '脚步声', '关门声', '车门声', '耳机声', '屏幕文字', '画面文字', '音效', 'SFX'])
def test_prop_sound_and_display_fields_cannot_become_speakers_or_fallback_lines(tag):
    note = f'{tag}：叮铃铃。'
    assert voice_text(note) == ''
    assert shot_speech_lines('', note, 'dialogue', source=note) == []
    assert shot_speech_lines(tag, '叮铃铃。', 'dialogue', source=note) == []
    source = f'叶青：等一下。{note}林默：我听到了。'
    assert voice_text(source) == '等一下。\n我听到了。'
    assert voice_text(f'林默：“{note}”') == f'“{note}”'
    assert shot_speech_lines('林默', '时间：10:30。', characters=['林默']) == [('林默', '时间：10:30。', 'dialogue')]


@pytest.mark.parametrize("reaction", ["（摇头）", "（没有说话）", "（闭口）", "（默默点头）", "（无台词）", "（沉默不语）", "（不说话，只点头）", "……", "...", "……（欲言又止）", "（一言不发）。"])
def test_silent_reactions_remain_visual_without_leaking_a_name_into_the_last_line(reaction):
    quiet = f"叶青：{reaction}"
    assert speech_lines(quiet) == []
    assert shot_speech_lines("叶青", "旧对白。", source=quiet) == []
    assert voice_text(f"林默：快走。{quiet}") == "快走。"
    body = f"林默：我……（欲言又止）{quiet}。林默：上车吧。"
    assert shot_speech_lines("", "", source=body, characters=["林默", "叶青"]) == [
        ("林默", "我……", "dialogue"), ("林默", "上车吧。", "dialogue"),
    ]
    assert voice_text(f"林默：请在这里写“{reaction}”。") == f"请在这里写“{reaction}”。"


@pytest.mark.parametrize("label", ["林默说", "林默说道", "林默低声说", "林默轻声问道", "林默笑道", "林默对叶青说", "林默对着叶青轻声说", "林默小声回答", "林默大喊", "林默反问", "林默低语", "林默轻声答道"])
def test_reporting_verbs_follow_the_cast_instead_of_creating_an_extra_voice(label):
    body = f"叶青（心里）：怎么办？{label}：上车吧。"
    assert shot_speech_lines("", "", source=body, characters=["林默", "叶青"]) == [
        ("叶青", "怎么办？", "inner"), ("林默", "上车吧。", "dialogue"),
    ]
    exact = shot_speech_lines("", "", source=f"{label}：知道了。", characters=["林默", "叶青", label])
    assert exact == [(label, "知道了。", "dialogue")]


def test_inner_thought_and_quiet_speech_are_distinct_when_the_actor_is_named():
    body = "叶青（默念）：别紧张。林默心中暗想：还好。叶青（轻声）：等我。"
    assert shot_speech_lines("", "", source=body, characters=["林默", "叶青"]) == [
        ("叶青", "别紧张。", "inner"), ("林默", "还好。", "inner"), ("叶青", "等我。", "dialogue"),
    ]
    assert shot_speech_lines("", "", source="林默说：没看见叶青说。", characters=["林默", "叶青"]) == [
        ("林默", "没看见叶青说。", "dialogue"),
    ]


@pytest.mark.parametrize("prefix", [
    "叶青：OS：", "叶青：O.S.: ", "叶青：【内心】：", "叶青：内心独白：", "叶青：心里想：", "叶青心里想：",
    "叶青心想：", "叶青的内心旁白：", "叶青（内心独白）", "叶青（心声）",
])
def test_thought_mark_after_speaker_separator_ends_before_the_spoken_reply(prefix):
    source = prefix + "我们错过了。叶青：还有一趟。"
    assert shot_speech_lines("", "", source=source, characters=["叶青", "林默"]) == [
        ("叶青", "我们错过了。", "inner"), ("叶青", "还有一趟。", "dialogue"),
    ]


@pytest.mark.parametrize("line", ["林逸：（内心独白：一米六五左右。）","林逸：【心声：一米六五左右。】","林逸( O.S.: 一米六五左右。 )","【林逸·心声：一米六五左右。】","【林逸心声：一米六五左右。】","林逸（内心吐槽：一米六五左右。）","林逸：[OS: 一米六五左右。]"])
def test_enclosed_inner_words_stay_audio_only_in_front_of_a_spoken_answer(line):
    single = [("林逸", "一米六五左右。", "inner")]
    for tail in ["", "叶青：你说什么？"]:
        assert shot_speech_lines("", "", source=line + tail, characters=["林逸", "叶青"]) == (
            single + ([("叶青", "你说什么？", "dialogue")] if tail else [])
        )
    if "·" in line or "林逸：" in line:
        assert voice_text(line) == "一米六五左右。"


@pytest.mark.parametrize("aside", ["（心声：难道是她？）","【内心独白：难道是她？】","[O.S.: 难道是她？]"])
def test_enclosed_aside_inherits_one_visible_speaker_only_within_a_line(aside):
    text = f"林逸：“等等。”{aside}叶青：怎么了？"
    expected = [("林逸", "“等等。”", "dialogue"), ("林逸", "难道是她？", "inner"), ("叶青", "怎么了？", "dialogue")]
    assert shot_speech_lines("", "", source=text, characters=["林逸", "叶青"]) == expected
    assert speech_lines(text) == expected
    assert speech_lines("林逸：等等。\n" + aside)[-1] == ("", "难道是她？", "inner")
    assert speech_lines("车站广播：请下车。" + aside)[-1] == ("", "难道是她？", "inner")
    assert speech_lines("林逸：他说“" + aside + "”。") == [("林逸", "他说“" + aside + "”。", "dialogue")]


def test_enclosed_direction_and_quoted_channel_are_not_mistaken_for_a_voice():
    for words in ["他说“（心声：真巧。）”。", "我读的是《心声：初见》。", "她提到【心声：故事集】。"]:
        assert speech_lines("林逸：" + words) == [("林逸", words, "dialogue")]
    assert speech_lines("林逸（心声：惊讶）：她没走？") == [("林逸", "她没走？", "inner")]


@pytest.mark.parametrize("label", ["林逸心想", "林逸的心声", "林逸心中暗道", "林逸内心独白"])
def test_clear_internal_owner_before_a_cast_list_is_available(label):
    assert speech_lines(label + "：来晚了。") == [("林逸", "来晚了。", "inner")]
    assert speech_lines("林心声：来晚了。") == [("林心声", "来晚了。", "dialogue")]


def test_channel_marks_require_a_label_and_do_not_read_camera_notes_or_assign_broadcast_to_an_actor():
    source = "叶青：OS 版本有更新。\n叶青：她写了“心声：藏好。”\n叶青（心声）动作：转身。\n叶青（平静）看向车窗。"
    assert shot_speech_lines("", "", source=source, characters=["叶青"]) == [
        ("叶青", "OS 版本有更新。", "dialogue"), ("叶青", "她写了“心声：藏好。”", "dialogue"),
    ]
    for label in ("车站广播声", "列车广播声", "车内广播声", "列车女声广播"):
        assert shot_speech_lines("", "", source=label + "：请下车。", characters=["林默"]) == [
            (label, "请下车。", "broadcast"),
        ]


def test_storyboard_notes_are_never_spoken_or_added_to_the_time_budget():
    fields = (
        "标题 备注 背景 简介 剧情简介 镜头编号 分镜编号 梗概 人物外貌 视频时长 时间轴 听者反应 背景音 氛围 "
        "关键原文 口型要求 旁白要求 配音要求 录音说明 场景说明 角色描述 镜头说明"
    ).split()
    notes = "\n".join(field + "：不要朗读。" for field in fields)
    assert voice_text(notes, fragment=True) == ""
    assert shot_speech_lines("", "", source=notes + "\n林默：看到了。备注：短暂停顿。林默：再见。") == [
        ("林默", "看到了。", "dialogue"), ("林默", "再见。", "dialogue"),
    ]
    assert voice_text("林默：她说“备注：明天见。”是真的吗？", fragment=True) == "她说“备注：明天见。”是真的吗？"


def test_stale_note_saved_as_a_speaker_does_not_reintroduce_the_instruction():
    assert shot_speech_lines("备注", "她穿着浅色衬衫。", "voiceover", source="备注：她穿着浅色衬衫。") == []
    assert shot_speech_lines("林默", "备注里写了什么？", "dialogue", source="备注：浅色衬衫。") == [
        ("林默", "备注里写了什么？", "dialogue"),
    ]


@pytest.mark.parametrize(("line", "seconds"), [
    ("林默：Please call me back at 13900009765.", 5.2),
    ("叶青（心声）：１２０１，1429，7357。", 3.5),
    ("Mary Jane: I'll stay.\n林默：我也去。", 2.3),
    ("镜头动作：她离开 306。\n林默：……", 0),
])
def test_rehearsal_budget_for_spoken_words_and_digits_only(line, seconds):
    cues = shot_speech_lines("", "", source=line, characters=["林默", "叶青", "Mary Jane"])
    assert rehearsal_seconds(cues) == seconds


@pytest.mark.parametrize("prefix", [
    "林逸（心里想）：", "林逸（内心想着，吃惊）：", "【林逸】（心声）：", "[林逸][OS]: ",
    "【林逸·O.S.】", "[林逸OS]", "【林逸 OS】",
    "林逸（心中暗道）：", "林逸（腹诽）：", "林逸（心里嘀咕，苦笑）：", "林逸心理活动：",
    "【心声·林逸】", "【林逸】（内心独白）", "【林逸】[OS]", "心声（林逸）：", "（林逸OS）",
    "【林逸·内心独白】：", "林逸的心声：", "林逸内心独白：", "林逸 心声：", "【心声】【林逸】：", "【林逸·心声】",
])
def test_named_thought_variants_keep_the_same_voice_until_a_spoken_response(prefix):
    source = f"{prefix}她在等谁？【林逸】：我来晚了。"
    assert shot_speech_lines("", "", source=source, characters=["林逸"]) == [
        ("林逸", "她在等谁？", "inner"), ("林逸", "我来晚了。", "dialogue"),
    ]


@pytest.mark.parametrize("label", ["电话那头的林逸说","电话另一端的林逸轻声问道","耳机中传来林逸的声音",
                                   "林逸的声音从听筒里传来","林逸在电话里说","林逸在对讲机里低声说","电话里的林逸回答"])
def test_named_remote_speaking_verbs_keep_the_listener_on_camera(label):
    source = f"叶青对着电话说：你在哪？{label}：我到了。叶青对着手机轻声说：等我。"
    expected = [("叶青", "你在哪？", "dialogue"), ("林逸", "我到了。", "offscreen"), ("叶青", "等我。", "dialogue")]
    assert shot_speech_lines("", "", source=source, characters=["叶青"]) == expected
    assert speech_lines(source, names={"叶青", "林逸"}) == expected
    assert speech_lines(f"{label}：是我。", shot=True, names={label}) == [(label, "是我。", "dialogue")]


@pytest.mark.parametrize("remote", ["电话那头", "手机里", "耳机里", "对讲机中", "听筒里", "对讲机传来"])
def test_remote_speech_in_a_single_line_never_becomes_the_listeners_reply(remote):
    source = f"叶青（戴着耳机）：我在听。{remote}的林逸：别回头。叶青（对着对讲机）：收到。列车广播女声：请下车。"
    assert shot_speech_lines("", "", source=source, characters=["叶青"]) == [
        ("叶青", "我在听。", "dialogue"), ("林逸", "别回头。", "offscreen"),
        ("叶青", "收到。", "dialogue"), ("列车广播女声", "请下车。", "broadcast"),
    ]
    assert speech_lines(f"林逸（{remote}）：慢一点。林逸：我说的是“耳机里的叶青：喂。”") == [
        ("林逸", "慢一点。", "offscreen"), ("林逸", "我说的是“耳机里的叶青：喂。”", "dialogue"),
    ]


def test_remote_phone_and_pa_do_not_animate_the_listeners_mouth_or_replace_a_whisper():
    source = "电话那头的林逸：请等一下。叶青（对着电话）：好。车内广播：终点到了。叶青（小声嘀咕）：真快。"
    assert shot_speech_lines("", "", source=source, characters=["林逸", "叶青"]) == [
        ("林逸", "请等一下。", "offscreen"), ("叶青", "好。", "dialogue"),
        ("车内广播", "终点到了。", "broadcast"), ("叶青", "真快。", "dialogue"),
    ]
    assert shot_speech_lines("", "", source="女声广播：请下车。") == [("女声广播", "请下车。", "broadcast")]
    assert shot_speech_lines("", "", source="【叶青】（心声）动作：她盯着站牌。", characters=["叶青"]) == []
    assert shot_speech_lines("", "", source="【叶青】（广播：上车）她按下车门。", characters=["叶青"]) == []
    assert shot_speech_lines("", "", source="叶青（平静）：她说“心中暗道”这几个字。", characters=["叶青"]) == [
        ("叶青", "她说“心中暗道”这几个字。", "dialogue"),
    ]


def test_channel_shorthand_does_not_split_real_names_or_descriptions():
    assert shot_speech_lines("", "", source="林心声：听到了。林（提到心声）：是书名。", characters=["林", "林心声"]) == [
        ("林心声", "听到了。", "dialogue"), ("林", "是书名。", "dialogue"),
    ]
    assert voice_text("【镜头 7】：风吹过。\n【音效】：铃声。\n【画外音】：听得见吗？") == "听得见吗？"
    assert voiceover_speaker("【林逸】（心声）：要下雨了。") == "林逸"
    assert shot_speech_lines("", "", source="【林逸·心声】等我。【小兰·心声】好的。", characters=["林逸", "小兰"]) == [
        ("林逸", "等我。", "inner"), ("小兰", "好的。", "inner"),
    ]


@pytest.mark.parametrize(("label", "owner", "kind"), [
    ("【林逸·心声】", "林逸", "inner"), ("【叶青｜画外音】", "叶青", "offscreen"),
    ("[小夏 | OS] ", "小夏", "inner"), ("【林逸 O.S.】", "林逸", "inner"),
    ("【林逸OS】", "林逸", "inner"),
])
def test_explicit_voice_owner_does_not_borrow_the_visible_actors_voice(label, owner, kind):
    text = f"{label}难道是他？"
    expected = [(owner, "难道是他？", kind)]
    assert speech_lines(text) == expected
    assert shot_speech_lines("林默", text, characters=["林默"]) == expected
    assert shot_speech_lines("", "", source=text + "林默：谁？", characters=["林默"]) == [
        *expected, ("林默", "谁？", "dialogue"),
    ]


def test_voice_only_labels_without_colons_stay_separate_from_the_actor_who_answers():
    lines = "【旁白】雨下大了。\n【广播】列车已进站。林逸：快走。\n【心声】不能让他知道。"
    expected = [
        ("", "雨下大了。", "narration"), ("广播", "列车已进站。", "broadcast"),
        ("林逸", "快走。", "dialogue"), ("", "不能让他知道。", "inner"),
    ]
    assert speech_lines(lines) == expected
    assert speech_lines("【旁白】雨下大了。【广播】列车已进站。") == expected[:2]
    assert shot_speech_lines("林逸", lines, characters=["林逸"]) == expected
    assert shot_speech_lines("林逸", "【旁白】雨下大了。") == expected[:1]
    assert shot_speech_lines("林逸", "【心声】别走。", source="【心声】别走。") == [("林逸", "别走。", "inner")]
    assert speech_lines("【广播】\n【心声】画面：雨点落在窗上。\n【内心】△ 他转头。") == []


def test_remote_voice_and_visible_caller_get_distinct_mouth_directions():
    assert speech_lines("苏晚（电话那头）：别走。林逸（接电话）：我在听。") == [
        ("苏晚", "别走。", "offscreen"), ("林逸", "我在听。", "dialogue"),
    ]


def test_inline_stage_directions_are_kept_for_the_camera_not_read_aloud():
    names = {"林逸", "小兰"}
    for action in [
        "△林逸转身。", "【音效】车门关闭。", "画面：车窗掠过树影。", "动作描述：放下背包。",
        "镜头：俯拍列车。", "【镜头切换】车厢。", "语气：低声。", "[SFX]鸣笛。", "Scene: 雨夜站台。",
    ]:
        source = f"林逸：慢走！{action}小兰：等等我！"
        assert split_inline_speech(source, names=names).splitlines() == ["林逸：慢走！", action, "小兰：等等我！"]
        assert shot_speech_lines("", "", source=source, characters=list(names)) == [
            ("林逸", "慢走！", "dialogue"), ("小兰", "等等我！", "dialogue"),
        ]
        assert voice_text("林逸：慢走！" + action) == "慢走！"
    assert voice_text("林逸：“这段标了！【音效】车门关闭。”") == "“这段标了！【音效】车门关闭。”"
    assert voice_text("林逸：看这里。台词：小兰：说什么？") == "看这里。\n说什么？"


@pytest.mark.parametrize(("text", "words"), [
    ("（停顿）其实我……（深吸一口气）我知道了。", "其实我……我知道了。"),
    ("你说什么？【动作：猛地抬头】怎么可能！", "你说什么？怎么可能！"),
    ("我……（停顿两秒）对不起。", "我……对不起。"),
    ("你（放下包）等一下。【转身】", "你等一下。"),
    ("(低声)门外有人。（转身离开）", "门外有人。"),
    ("（压低声音）【心声】走不掉了。", "走不掉了。"),
    ("我明白了。[SFX: 鸣笛]等等！", "我明白了。等等！"),
    ("他说“收到（停顿）”了。", "他说“收到（停顿）”了。"),
    ("别动！（听者反应：林老头点头）", "别动！"),
    ("别动！（林老头默默点头）", "别动！"),
    ("别动！【林老头摇头】", "别动！"),
    ("小心。（林老头一言不发）", "小心。"),
    ("他说“别动！（林老头摇头）”。", "他说“别动！（林老头摇头）”。"),
    ("你去找他（林老头），把《列车（上）》带来。", "你去找他（林老头），把《列车（上）》带来。"),
    ("我说的是「（转身离开）」。", "我说的是「（转身离开）」。"),
])
def test_explicit_performance_notes_are_not_spoken(text, words):
    source = f"林逸：{text}林老头：好。"
    kind = "inner" if "心声" in text else "dialogue"
    expected = [("林逸", words, kind), ("林老头", "好。", "dialogue")]
    assert shot_speech_lines("", "", source=source, characters=["林逸", "林老头"]) == expected
    assert speech_lines(source) == expected
    assert voice_text(source, fragment=True) == words + "\n好。"
    assert "".join(split_inline_speech(source).splitlines()) == source


@pytest.mark.parametrize("turn", ["（开口）：", "（开口）", "【对白】", "(出声):", "（说出口）"])
def test_direct_channel_change_without_a_stop_keeps_the_same_actor(turn):
    script = f"叶青（心声）：糟了{turn}别过来【OS】得赶紧走。"
    expected = [("叶青", "糟了", "inner"), ("叶青", "别过来", "dialogue"), ("叶青", "得赶紧走。", "inner")]
    assert shot_speech_lines("叶青", "旧稿", "voiceover", source=script, characters=["叶青"]) == expected
    assert speech_lines(script) == expected
    assert voice_text(script, fragment=True) == "糟了\n别过来\n得赶紧走。"
    assert speech_lines(split_inline_speech(script)) == expected


def test_mid_sentence_sound_tags_preserve_explicit_names_quoted_words_and_initial_directions():
    assert speech_lines("叶青：下车（心声）：总算安全了。") == [
        ("叶青", "下车", "dialogue"), ("叶青", "总算安全了。", "inner"),
    ]
    assert speech_lines("叶青：下车，（心声）总算安全了。") == [
        ("叶青", "下车，", "dialogue"), ("叶青", "总算安全了。", "inner"),
    ]
    assert speech_lines("叶青（心声）：糟了（开口）林默：别过来。") == [
        ("叶青", "糟了", "inner"), ("林默", "别过来。", "dialogue"),
    ]
    for words in ["他说“马上（开口）：说话”。", "从站台（南）出发。", "拿本《心声（上）》。"]:
        assert speech_lines("叶青：" + words) == [("叶青", words, "dialogue")]
    assert speech_lines("叶青：（停顿）【心声】快走。") == [("叶青", "快走。", "inner")]


def test_nonverbal_beat_cannot_reappear_as_saved_spoken_text():
    assert voice_text("叶青：（摇头）\n林逸：（停顿2秒）", fragment=True) == ""
    assert shot_speech_lines("林逸", "（停顿2秒）", source="林逸：（停顿2秒）") == []
    assert shot_speech_lines("林逸", "林逸：（摇头）", source="林逸：（摇头）") == []
    assert shot_speech_lines("林逸", "（停顿）等等。", source="车门关闭。") == [("林逸", "等等。", "dialogue")]


@pytest.mark.parametrize("stamp", [
    "0-3s ", "0-3秒：", "0.0s~3.5s ", "0s–3s｜", "【0–3秒】", "[0-3s] ", "[00:00–00:03] ",
    "00:00-00:03 ", "00:00.25 — 00:02.75 | ", "[00:01] ", "00:01 ", "第1秒：", "(0-2s) ",
    "0~2秒 ", "0秒至3秒 ", "0s-3s：", "【镜头1｜0-3s】", "镜头1：0-3秒：", "00:01:30.250 --> 00:01:32.500 ",
])
def test_leading_cue_times_are_never_speakers_or_spoken_text(stamp):
    text = stamp + "@叶青（心声）：别走。林默：还有3秒！"
    assert shot_speech_lines("", "", source=text, characters=["林默", "叶青"]) == [
        ("叶青", "别走。", "inner"), ("林默", "还有3秒！", "dialogue"),
    ]
    assert voice_text(text, fragment=True) == "别走。\n还有3秒！"
    assert shot_speech_lines("叶青", "旧词。", source=stamp + "叶青：（摇头）") == []


def test_time_in_dialogue_is_preserved_and_a_time_heading_is_not_a_voice():
    assert voice_text("叶青：00:10-00:12 到站。\n第3秒：△ 林默抬头。", fragment=True) == "00:10-00:12 到站。"
    assert voice_text("1—3 叶青：没有时间单位。", fragment=True) == ""


@pytest.mark.parametrize("row", [
    "台词（叶青）：（摇头）", "对白(叶青)：（双唇紧闭）", "台词（@叶青）：……",
    "**叶青**：（沉默不语）", "镜头2：对白：叶青：（默默点头）", "【对白】叶青：（没有开口）",
    "叶青：【心声】（沉默）", "△ @叶青：（一声不吭）",
])
def test_formatted_silent_performance_does_not_resurrect_old_words(row):
    source = "场景：车厢\n在场角色：叶青、林默\n" + row
    assert shot_speech_lines("叶青", "旧台词。", "dialogue", source=source) == []
    assert shot_speech_lines("叶青", "别回头。", "voiceover", source=source) == [("叶青", "别回头。", "offscreen")]
    assert shot_speech_lines("林默", "等我。", "dialogue", source=source) == [("林默", "等我。", "dialogue")]


def test_explicit_nonverbal_replacement_removes_only_that_actors_old_on_camera_line():
    assert shot_speech_lines("林逸", "先走吧。", "dialogue", source="林逸：（摇头）") == []
    for original in ("女孩：（摇头）", "语气：（低声）"):
        assert shot_speech_lines("林逸", "先走吧。", "dialogue", source=original) == [("林逸", "先走吧。", "dialogue")]
    assert shot_speech_lines("林逸", "先走吧。", "voiceover", source="林逸：（摇头）") == [
        ("林逸", "先走吧。", "offscreen"),
    ]
    assert shot_speech_lines("林逸", "林逸（心声）：先走吧。", source="林逸：（摇头）") == [
        ("林逸", "先走吧。", "inner"),
    ]


@pytest.mark.parametrize("marker", ["（开口）", "（出声）", "【对白】", "[说出口]：", "（开口说）"])
def test_inline_thought_then_speech_uses_the_same_owner_without_a_second_name(marker):
    source = "林逸（心声）：来迟了。" + marker + "还来得及吗？（OS）别开走。叶青：等你呢。"
    expected = [
        ("林逸", "来迟了。", "inner"), ("林逸", "还来得及吗？", "dialogue"),
        ("林逸", "别开走。", "inner"), ("叶青", "等你呢。", "dialogue"),
    ]
    assert shot_speech_lines("林逸", "", "voiceover", source=source, characters=["林逸", "叶青"]) == expected
    assert speech_lines(source) == expected
    assert voice_text(source, fragment=True) == "来迟了。\n还来得及吗？\n别开走。\n等你呢。"


def test_an_implicit_voice_switch_stays_within_one_line_and_does_not_steal_a_new_actor():
    script = "林逸：我走了。（心声）真想留下。叶青：再见！【心声】我也是。"
    assert speech_lines(script) == [
        ("林逸", "我走了。", "dialogue"), ("林逸", "真想留下。", "inner"),
        ("叶青", "再见！", "dialogue"), ("叶青", "我也是。", "inner"),
    ]
    assert speech_lines("林逸：我走了。【心声】叶青：真想留下。")[-1] == ("叶青", "真想留下。", "inner")
    assert speech_lines("林逸（心声）：我走了。（开口）叶青：留下吧。")[-1] == ("叶青", "留下吧。", "dialogue")
    assert voice_text("林逸：别走。（开口）动作：转身。") == "别走。"
    assert speech_lines("林逸：我走了。\n【心声】真想留下。")[-1] == ("", "真想留下。", "inner")
    assert speech_lines("车站广播：请下车。【心声】真想留下。")[-1] == ("", "真想留下。", "inner")
    assert voice_text("林逸：他说“快走。（开口）真的！”") == "他说“快走。（开口）真的！”"


def test_blocking_before_next_actor_does_not_join_their_line_to_the_previous_one():
    assert shot_speech_lines("", "", source="林逸：慢走！（抬头）小兰：等等我！", characters=["林逸", "小兰"]) == [
        ("林逸", "慢走！", "dialogue"), ("小兰", "等等我！", "dialogue"),
    ]
    assert speech_lines("【镜头2】【心声】：不要出去。") == [("", "不要出去。", "inner")]


def test_inline_turns_keep_the_voice_owner_and_skip_reported_quotes():
    assert speech_lines("林一（心声）：别出声。 苏晚：站住！【广播】：到站了。林一：好。") == [
        ("林一", "别出声。", "inner"), ("苏晚", "站住！", "dialogue"),
        ("广播", "到站了。", "broadcast"), ("林一", "好。", "dialogue"),
    ]
    story = "她说“慢点。苏晚：等我。”我还记得。她说：十点到。时间：10:30。"
    assert speech_lines("林一：" + story) == [("林一", story, "dialogue")]
    assert speech_lines("林一：「你到了吗？」苏晚：嗯。") == [
        ("林一", "「你到了吗？」", "dialogue"), ("苏晚", "嗯。", "dialogue"),
    ]


def test_inline_canvas_handles_known_names_and_turn_specific_labels():
    assert shot_speech_lines("", "", source="林一 OS：糟了！对白（@苏晚）：谁？Mary Jane: Hello!", characters=[
        "林一", "苏晚", "Mary Jane",
    ]) == [("林一", "糟了！", "inner"), ("苏晚", "谁？", "dialogue"), ("Mary Jane", "Hello!", "dialogue")]


def test_extracts_speaker_and_line():
    body = "△ 林一推开门。\n林一（推眼镜）：是地砖松动，不是我的问题。"
    assert dialogue_lines(body) == [("林一", "是地砖松动，不是我的问题。")]
    assert voice_text(body) == "是地砖松动，不是我的问题。"


def test_narration_has_empty_speaker_but_is_read():
    body = "旁白（VO）：三年前的火灾旧案……"
    assert dialogue_lines(body) == [("", "三年前的火灾旧案……")]
    assert voice_text(body) == "三年前的火灾旧案……"


def test_inner_monologue_is_voiceover_not_spoken_dialogue():
    # 内心独白不开口 —— 当普通对白的话，画面里人物会真的张嘴念出来
    for note in ("内心", "独白", "心声", "画外音"):
        body = f"陈磊（{note}）：我又醒了。"
        assert dialogue_lines(body) == [("", "我又醒了。")], note
        assert voiceover_speaker(body) == "陈磊", note


@pytest.mark.parametrize("mark", [
    "（内心独白，急切）", "(惊讶、心声)", "[OS]", "【O.S.】", "（o.s. / 迟疑）", "（平静）（内心）", "（内心os）",
])
def test_inner_voice_preserves_owner_and_words_without_lip_sync(mark):
    body = f"镜头17：林逸{mark}：这怎么可能？"
    assert speech_lines(body) == [("林逸", "这怎么可能？", "inner")]
    assert dialogue_lines(body) == [("", "这怎么可能？")]
    assert voiceover_speaker(body) == "林逸"
    assert voice_text(body) == "这怎么可能？"


def test_mixed_voice_sources_keep_ownership_and_only_visible_dialogue_opens_mouth():
    body = (
        "火车广播（女声）：前方到站。\n旁白（VO）：天快亮了。\n"
        "林逸（画外音，低声）：再等等。\n林逸（心声）：再等等。\n"
        "陈磊（V.O.）：车停了。\n林逸：再等等。"
    )
    assert speech_lines(body) == [
        ("火车广播", "前方到站。", "broadcast"), ("", "天快亮了。", "narration"),
        ("林逸", "再等等。", "offscreen"), ("林逸", "再等等。", "inner"),
        ("陈磊", "车停了。", "offscreen"), ("林逸", "再等等。", "dialogue"),
    ]
    assert voiceover_speaker(body) == "林逸"
    assert [name for name, _ in dialogue_lines(body)] == ["", "", "", "", "", "林逸"]
    assert voice_text(body).splitlines() == ["前方到站。", "天快亮了。", "再等等。", "再等等。", "车停了。", "再等等。"]


@pytest.mark.parametrize("mark,kind", [
    ("旁白", "narration"), ("画外音", "offscreen"), ("O.S.", "inner"), ("内心独白", "inner"),
])
def test_unowned_speech_labels_are_never_character_names(mark, kind):
    body = f"{mark}：又下雨了。"
    assert speech_lines(body) == [("", "又下雨了。", kind)]
    assert voiceover_speaker(body) is None


@pytest.mark.parametrize("script,kind", [
    ("【镜头2】【内心独白】林逸：她来了。", "inner"),
    ("镜头三：[O.S.] @林逸：她来了。", "inner"),
    ("（VO）林逸（低声）：她来了。", "offscreen"),
    ("林逸：（心声，惊讶）她来了。", "inner"),
    ("林逸： 【内心话】她来了。", "inner"),
    ("林逸：[V.O.] 她来了。", "offscreen"),
])
def test_stage_mark_before_speaker_or_after_colon_is_not_spoken(script, kind):
    body = script + "\n林逸：请进。"
    expected = [("林逸", "她来了。", kind), ("林逸", "请进。", "dialogue")]
    assert speech_lines(body) == expected
    assert shot_speech_lines("", "", source=body, characters=["林逸"]) == expected
    assert voice_text(body) == "她来了。\n请进。"


def test_bracketed_narration_and_literal_mentions_stay_distinct():
    assert speech_lines("【旁白】：天还没亮。\n【音效：广播】林逸：听见了吗？\n火车广播：前方到站。") == [
        ("", "天还没亮。", "narration"), ("林逸", "听见了吗？", "dialogue"),
        ("火车广播", "前方到站。", "broadcast"),
    ]
    assert voice_text("【心声】\n【音效】车站提示音响起。\n【内心】画面：他看向车窗。") == ""
    assert speech_lines("林逸：我说的（心声）是这本书的名字。") == [("林逸", "我说的（心声）是这本书的名字。", "dialogue")]
    assert shot_speech_lines("林逸", "【心声】她来了。") == [("林逸", "她来了。", "inner")]


def test_voice_markers_are_not_matched_in_names_actions_or_dialogue():
    body = "林心声（紧张）：我听到广播了。\nBOSS（看向广播员）：他说的是内心独白。\n广播员：您好！"
    assert dialogue_lines(body) == [
        ("林心声", "我听到广播了。"), ("BOSS", "他说的是内心独白。"), ("广播员", "您好！"),
    ]
    assert voiceover_speaker(body) is None


@pytest.mark.parametrize("mark,kind", [("OS", "inner"), (" o.s.", "inner"), (" V.O.", "offscreen")])
def test_voice_suffix_on_a_name_is_not_a_second_character(mark, kind):
    source = f"@林逸{mark}（迟疑）：还来得及吗？\n林逸：上车！\nAmos：好的。"
    assert speech_lines(source) == [
        ("林逸", "还来得及吗？", kind), ("林逸", "上车！", "dialogue"), ("Amos", "好的。", "dialogue"),
    ]
    assert voiceover_speaker(source) == "林逸"


def test_plain_narration_has_no_owner():
    # 裸旁白（第三人称解说）不指定角色，配音那边会回退到主角的音色
    body = "旁白（VO）：世界看了他一百零八遍。"
    assert voiceover_speaker(body) is None
    assert dialogue_lines(body) == [("", "世界看了他一百零八遍。")]


def test_normal_dialogue_has_no_voiceover_owner():
    body = "陈磊（平淡）：又是这里。"
    assert voiceover_speaker(body) is None
    assert dialogue_lines(body) == [("陈磊", "又是这里。")]


def test_action_lines_are_not_read():
    assert voice_text("△ 镜头掠过空荡的走廊。") == ""
    assert dialogue_lines("▲ 门缝里透出一线光。") == []


def test_leading_marks_are_stripped():
    body = "**林一**：别动。\n### 场1-1\n【BGM：低沉的弦乐】\n林一：先走。"
    # 【BGM：…】那行剥掉标记后是空行，不当台词；`### 场1-1` 也不像「名字：台词」
    assert voice_text(body) == "别动。\n先走。"


def test_structural_labels_are_not_speakers():
    body = "出场人物：林一、苏晚\n场景：老宅客厅\n时间：深夜"
    assert dialogue_lines(body) == []


def test_shot_labels_do_not_become_audible_descriptions():
    source = (
        "人物说明：两人对峙。\n角色描述：一米六五，身材高挑。\n镜头动作：转过头去。\n"
        "声音处理：不叠加口播。\nProps: hat and bag\nCast: Mary\n台词（林一）：嗯"
    )
    assert shot_speech_lines("", "", source=source, characters=["林一"]) == [("林一", "嗯", "dialogue")]


def test_only_explicit_or_known_long_names_are_voices():
    source = ("教室门框位置：靠走廊左侧。\nChristopher（心声）：他认出我了吗？\n"
              "Mary Jane VO: Wait.\n台词（阿卜杜拉·穆罕默德）：走\n@Charlotte：快一点。")
    assert shot_speech_lines("", "", source=source, characters=["@Christopher", "Mary Jane", "阿卜杜拉·穆罕默德"]) == [
        ("Christopher", "他认出我了吗？", "inner"), ("Mary Jane", "Wait.", "offscreen"),
        ("阿卜杜拉·穆罕默德", "走", "dialogue"), ("Charlotte", "快一点。", "offscreen"),
    ]
    assert shot_speech_lines("Christopher", "Hmm.", source="Christopher：Yes.") == [
        ("Christopher", "Yes.", "dialogue")]
    assert shot_speech_lines("", "", source="台词（阿卜杜拉·穆罕默德）：走") == [
        ("阿卜杜拉·穆罕默德", "走", "dialogue")]
    assert dialogue_lines("教室门框位置：左侧。\nNot a character: move slowly.") == []


def test_shot_directions_do_not_create_extra_speakers_or_swallow_offscreen_speech():
    body = ("场景时间：清晨\n表演：低头搓手。\n连续性：保持外套颜色。\n主体动作：放下车票。\n"
            "音频同步：逐句发声。\n画外：前方到站。\n林一：知道了。")
    assert speech_lines(body) == [("", "前方到站。", "offscreen"), ("林一", "知道了。", "dialogue")]


def test_same_words_by_a_new_actor_do_not_inherit_previous_owner_or_thought():
    assert shot_speech_lines("林一", "林一（心声）：慢点。", "dialogue", source="苏晚：慢点。") == [
        ("苏晚", "慢点。", "dialogue")]
    assert shot_speech_lines("林一", "林一（心声）：慢点。", "dialogue", source="林一：慢点。") == [
        ("林一", "慢点。", "inner")]


def test_long_labelled_description_is_not_a_speaker():
    """老台本字段回填进来的是 `标签：描述`，标签至少 6 字 —— 别当台词念。"""
    body = "教室门框位置：赵大勇双手抓着门板向外拽，林一坐在走廊地面。\n片头叠字依次浮现：第2集｜胶水门后的完美推理"
    assert dialogue_lines(body) == []


def test_short_shot_label_is_not_a_speaker():
    assert dialogue_lines("空镜：走廊尽头空无一人，只有风声。") == []
    assert speech_lines("△ 闪回：雨夜的车站。\n梦境：旧屋。\n回忆中：小林跑远。") == []


def test_at_asset_ref_is_not_a_speaker():
    # 导入的复合文本里有 `@asset:11（os）：…`，说话人位置是 @ 引用，不算台词
    assert dialogue_lines("@asset:11（os）：谁在那儿？") == []
    assert dialogue_lines("@林一（OS）：谁在那儿？\n@苏晚：是我。") == [("", "谁在那儿？"), ("苏晚", "是我。")]
    assert dialogue_lines("@老宅客厅\n@asset:11\n@asset:11（os）：谁在那儿？") == []


def test_canvas_action_then_thought_and_short_reply_keep_their_own_voices():
    source = "△ 林默望向窗外。林默（内心）：真的到了吗？叶青：嗯"
    assert shot_speech_lines("", "", source=source, characters=["林默", "叶青"]) == [
        ("林默", "真的到了吗？", "inner"), ("叶青", "嗯", "dialogue"),
    ]
    assert shot_speech_lines("", "", source="△ 人群散开。列车广播：前方到站。") == [
        ("列车广播", "前方到站。", "broadcast"),
    ]


def test_too_short_line_is_skipped():
    assert dialogue_lines("林一：嗯") == []
    assert dialogue_lines("林一：走") == []


def test_edited_canvas_lines_override_the_saved_voice_and_words():
    source = "在场角色：林一、苏晚。\n台词（@苏晚）：等一下。\n对白(林一): 嗯\n苏晚（OS）：糟"
    assert shot_speech_lines("林一", "之前的台词。", "dialogue", source=source) == [
        ("苏晚", "等一下。", "dialogue"), ("林一", "嗯", "dialogue"), ("苏晚", "糟", "inner")]
    assert shot_speech_lines("", "", source="台词（指定说话人）：快走。") == [("", "快走。", "dialogue")]
    assert shot_speech_lines("", "", source="台词：原文\n对白：普通话\n人物：甲\n道具：刀") == []
    assert dialogue_lines("台词（苏晚）：等一下。") == []


def test_numbered_directions_are_never_cast_as_speakers_even_next_to_real_lines():
    source = (
        "第一镜：雨水沿窗框滑落。\n第１２镜头（3秒）：侧拍车厢。\n"
        "出场角色：江宁、老吴\n出镜角色：江宁、老吴\n场景名称：老车站\n角色动作：推开门。\n"
        "镜头时长：3 秒\n画面内容：车轮滚动。\n长镜头：月台逐渐远去。\n"
        "表情：惊讶\n情绪：不安\n语气：低声\n环境音效：轰隆隆。\n"
        "结尾字幕：第二天\n环境声：车轮声。老吴：上车！\n"
        "- 对白：江宁（心声）：终于赶上了。\n• [对白] 老吴：坐稳。\n"
        "第十三镜：火车广播：下一站，松山。\n"
    )
    assert shot_speech_lines("", "", source=source) == [
        ("老吴", "上车！", "dialogue"), ("江宁", "终于赶上了。", "inner"),
        ("老吴", "坐稳。", "dialogue"), ("火车广播", "下一站，松山。", "broadcast"),
    ]
    assert voice_text("第一镜：车轮滚动。\n出镜角色：老吴\n- 对白：老吴：坐稳。") == "坐稳。"


def test_multiple_lines_joined_by_newline():
    body = "林一：你来了。\n苏晚：嗯。\n旁白：屋外起了风。"
    assert voice_text(body) == "你来了。\n嗯。\n屋外起了风。"


def test_empty_body():
    assert voice_text(None) == ""
    assert voice_text("") == ""


def test_numbered_shot_label_is_not_a_speaker():
    """拆镜模型把正文写成「镜头二：<原文>」—— 镜号不是说话人。

    漏掉这条时每镜的旁白 / 动作描写都被当台词念，配音整整多一大段
    （用户报「视频说话都飘了」）。
    """
    body = (
        "镜头二：江户川柯南蹲在沙发后，左手捏紧变声领结，压低嗓音。\n"
        "江户川柯南：所以，凶手就是你——田中先生。"
    )
    assert dialogue_lines(body) == [("江户川柯南", "所以，凶手就是你——田中先生。")]

    # 纯场景镜：剥掉镜号后没有「名字：台词」，一个字都不念
    assert dialogue_lines("镜头三：玄关传来拖鞋声，毛利兰端着两杯麦茶停在门口。") == []
    assert dialogue_lines("镜2：走廊尽头空无一人。") == []
    assert dialogue_lines("镜头 5：门外没有动静。") == []
