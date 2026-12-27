"""画布分镜接戏：上一段末帧必须是唯一首帧，声音参考要压短后内联。"""

import asyncio
import subprocess
from pathlib import Path
from types import SimpleNamespace

import pytest

from app.services import storage
from app.services.tasks.handlers import video as video_handler


def _generate_inputs(monkeypatch, payload: dict, refs=(), *, protocol="ark", model="test-video") -> dict:
    task = SimpleNamespace(payload=payload, upstream_task_id=None, result=None)
    ctx = SimpleNamespace(
        task=task,
        param=lambda key, default=None: payload.get(key, default),
    )
    entry = SimpleNamespace(
        provider_key="test",
        upstream_model=model,
        display_name="画布视频测试",
        capabilities={"video_protocol": protocol},
    )
    captured = {}

    async def fake_pick_model(_ctx, _scene):
        return entry

    async def fake_ref_urls(_ctx):
        return list(refs)

    async def fake_create_video_task(_client, **kwargs):
        captured.update(kwargs)
        return "upstream-1"

    monkeypatch.setattr(video_handler, "pick_model", fake_pick_model)
    monkeypatch.setattr(video_handler, "ref_urls", fake_ref_urls)
    monkeypatch.setattr(video_handler, "get_ark_client", lambda _provider: SimpleNamespace(protocol=protocol))
    monkeypatch.setattr(video_handler, "create_video_task", fake_create_video_task)
    monkeypatch.setattr(
        video_handler.storage,
        "absolute_url",
        lambda value: f"http://local/{value.lstrip('/')}",
    )
    monkeypatch.setattr(
        video_handler.storage,
        "inline_image",
        lambda value: f"inline:{value}",
    )

    asyncio.run(video_handler.VideoGenerate()._run(ctx))
    assert task.result["model_label"] == entry.display_name
    return captured


def _generate_prompt(monkeypatch, payload: dict) -> str:
    return _generate_inputs(monkeypatch, payload)["prompt"]


def test_canvas_reference_continuity_keeps_identity_order_and_does_not_lock_the_camera(monkeypatch):
    inputs = _generate_inputs(monkeypatch, {
        "canvas_node_id": "shot",
        "prompt": "她把车票收进口袋。",
        "image_role": "reference_image",
        "characters": ["苏晚"],
        "scene": "硬座车厢",
        "ref_asset_ids": ["actor", "room"],
        "canvas_reference_labels": {"room": "硬座车厢", "actor": "苏晚"},
        "continuity_reference": True,
        "reference_image_urls": ["/static/before.jpg"],
    }, refs=["portrait", "train"])
    assert inputs["image_url"] is None
    assert inputs["extra_ref_urls"] == ["portrait", "train", "inline:http://local/static/before.jpg"]
    text = inputs["prompt"]
    assert "图1对应「苏晚」" in text and "图2对应「硬座车厢」" in text
    assert "图3是上一镜尾帧" in text and "机位" in text
    assert video_handler.FRAME_CONTINUITY_RULE not in text


def test_canvas_exact_first_frame_does_not_mention_unsent_pictures(monkeypatch):
    inputs = _generate_inputs(monkeypatch, {
        "canvas_node_id": "shot", "prompt": "她拿起车票。",
        "image_role": "first_frame", "first_frame_url": "/static/before.jpg",
        "ref_asset_ids": ["actor"], "canvas_reference_labels": {"actor": "苏晚"},
    }, refs=["portrait"])
    assert inputs["extra_ref_urls"] == []
    assert "图1对应" not in inputs["prompt"]
    assert video_handler.FRAME_CONTINUITY_RULE in inputs["prompt"]


def test_canvas_never_truncates_the_previous_shot_to_fit_a_reference_limit(monkeypatch):
    with pytest.raises(video_handler.HandlerError, match="5 张"):
        _generate_inputs(monkeypatch, {
            "canvas_node_id": "shot", "prompt": "她把车票收进口袋。", "image_role": "reference_image",
            "continuity_reference": True, "reference_image_urls": ["/static/before.jpg"],
        }, refs=["a", "b", "c", "d", "e"], protocol="openai", model="video-flash")


def test_canvas_voice_ref_is_not_dropped_by_a_video_only_channel(monkeypatch):
    with pytest.raises(video_handler.HandlerError, match="不支持角色音色"):
        _generate_inputs(monkeypatch, {
            "canvas_node_id": "shot", "prompt": "台词（林一）：等等。",
            "audio_mode": "dialogue", "generate_audio": True, "canvas_voice_actors": ["林一"],
            "ref_audio_urls": ["data:audio/wav;base64,AA=="],
        }, protocol="media")


def test_explicit_last_frame_is_inlined_separately_from_the_opening_image(monkeypatch):
    inputs = _generate_inputs(
        monkeypatch,
        {"prompt": "夜色降临", "image_role": "first_frame", "last_frame_url": "/static/end.jpg"},
        refs=["opening", "character"],
    )
    assert inputs["image_url"] == "opening"
    assert inputs["extra_ref_urls"] == ["character"]
    assert inputs["last_frame_url"] == "inline:http://local/static/end.jpg"
    assert video_handler.FRAME_CONTINUITY_RULE not in inputs["prompt"]


def test_explicit_last_frame_never_promotes_a_reference_to_first_frame(monkeypatch):
    inputs = _generate_inputs(
        monkeypatch,
        {"prompt": "雨停了", "image_role": "reference_image", "last_frame_url": "/static/end.jpg"},
        refs=["character"],
    )
    assert inputs["image_url"] is None
    assert inputs["extra_ref_urls"] == ["character"]
    assert inputs["last_frame_url"] == "inline:http://local/static/end.jpg"


def test_transition_and_explicit_ending_keep_both_frame_roles(monkeypatch):
    inputs = _generate_inputs(monkeypatch, {
        "prompt": "接着上一个镜头",
        "image_role": "reference_image",
        "first_frame_url": "/static/previous.jpg",
        "last_frame_url": "/static/end.jpg",
    })
    assert inputs["image_url"] == "inline:http://local/static/previous.jpg"
    assert inputs["image_role"] == "first_frame"
    assert inputs["last_frame_url"] == "inline:http://local/static/end.jpg"
    assert video_handler.FRAME_CONTINUITY_RULE in inputs["prompt"]


def test_transition_frame_does_not_fall_back_to_reference_images(monkeypatch) -> None:
    monkeypatch.setattr(
        video_handler.storage,
        "absolute_url",
        lambda value: f"http://local/{value.lstrip('/')}",
    )
    monkeypatch.setattr(
        video_handler.storage,
        "inline_image",
        lambda value: f"inline:{value}",
    )

    first_frame, extra_refs = video_handler._video_inputs(
        ["old-character.png", "old-scene.png"],
        "first_frame",
        "/static/generated/tail.jpg",
    )

    assert first_frame == "inline:http://local/static/generated/tail.jpg"
    assert extra_refs == []


def test_local_video_is_shrunk_into_an_audio_data_url(monkeypatch, tmp_path) -> None:
    source = tmp_path / "previous.mp4"
    source.write_bytes(b"video")
    sample_calls = []
    monkeypatch.setattr(
        video_handler.storage,
        "local_path",
        lambda value: source if value.startswith("/static/") else None,
    )

    def fake_voice_sample(path, *, seconds, start_seconds):
        sample_calls.append((path, seconds, start_seconds))
        return "data:audio/mpeg;base64,AAAA"

    monkeypatch.setattr(
        video_handler.storage,
        "voice_sample_data_url",
        fake_voice_sample,
    )

    assert video_handler._audio_inputs(["/static/generated/previous.mp4"]) == [
        "data:audio/mpeg;base64,AAAA"
    ]
    assert sample_calls == [(source, 2.0, None)]
    assert video_handler._audio_inputs(["https://cdn.example.com/a.mp3"]) == [
        "https://cdn.example.com/a.mp3"
    ]


def test_connected_song_uses_the_requested_clip_duration_and_start(
    monkeypatch, tmp_path
) -> None:
    source = tmp_path / "song.mp3"
    source.write_bytes(b"audio")
    sample_calls = []
    monkeypatch.setattr(
        video_handler.storage,
        "local_path",
        lambda value: source if value.startswith("/static/") else None,
    )

    def fake_voice_sample(path, *, seconds, start_seconds):
        sample_calls.append((path, seconds, start_seconds))
        return "data:audio/mpeg;base64,AAAA"

    monkeypatch.setattr(
        video_handler.storage,
        "voice_sample_data_url",
        fake_voice_sample,
    )

    assert video_handler._audio_inputs(
        ["/static/generated/song.mp3"],
        seconds=5,
        start_seconds=0,
    ) == ["data:audio/mpeg;base64,AAAA"]
    assert sample_calls == [(source, 5, 0)]


def test_singing_rule_contains_lyrics_and_requires_lip_sync() -> None:
    rule = video_handler.audio_mode_rules(
        "singing",
        lyrics="剑来风起云飞扬",
        music_style="东方仙侠古风男声",
    )

    assert "参考演唱同步" in video_handler.SINGING_REFERENCE_RULE
    assert "开口" in video_handler.SINGING_REFERENCE_RULE
    assert "剑来风起云飞扬" in rule
    assert "演唱" in rule


@pytest.mark.parametrize("speaker,dialogue,mode", [
    ("林逸", "一米六五左右，身材高挑。", "voiceover"),
    ("林逸（O.S.）", "一米六五左右，身材高挑。", "dialogue"),
    ("林逸", "林逸（内心，迟疑）：一米六五左右，身材高挑。", "dialogue"),
    ("林逸", "（心声）一米六五左右，身材高挑。", ""),
    ("火车广播", "前方到站，请准备下车。", "dialogue"),
])
def test_offscreen_tracks_are_audible_but_never_assigned_to_a_visible_mouth(monkeypatch, speaker, dialogue, mode):
    result = _generate_inputs(monkeypatch, {
        "prompt": "列车车厢内，林逸看向窗外。", "generate_audio": True,
        "speaker": speaker, "dialogue": dialogue, "audio_mode": mode, "characters": ["林逸", "女孩"],
    })
    prompt = result["prompt"]
    assert result["generate_audio"] is True
    assert video_handler.VOICEOVER_MODE_RULE in prompt
    assert video_handler.VOICE_RULE not in prompt
    assert "本镜唯一主说话人" not in prompt and "开口并有" not in prompt
    assert "闭口" in prompt and "不出字幕" in prompt
    assert prompt.count("前方到站" if speaker == "火车广播" else "一米六五左右") == 1


def test_old_note_does_not_become_an_instruction_to_speak(monkeypatch):
    prompt = _generate_prompt(monkeypatch, {
        "prompt": "场景：车站\n备注：她穿着浅色衬衫。", "generate_audio": True,
        "speaker": "备注", "dialogue": "她穿着浅色衬衫。", "audio_mode": "dialogue", "characters": ["叶青"],
    })
    assert "只有备注开口" not in prompt
    assert video_handler.DIALOGUE_MODE_RULE not in prompt
    assert video_handler.SILENT_MODE_RULE in prompt
    assert prompt.count("她穿着浅色衬衫。") == 1


def test_inner_tag_then_answer_then_pa_keep_their_own_turn_without_repeating_short_words(monkeypatch):
    script = "叶青（心声）嗯。叶青：OS：他来了。林默：走吧。列车广播声：请先下后上。"
    prompt = _generate_prompt(monkeypatch, {
        "prompt": script, "dialogue": script, "generate_audio": True,
        "audio_mode": "dialogue", "characters": ["林默", "叶青"],
    })
    assert "第1句，叶青的内心声" in prompt and "第2句，叶青的内心声" in prompt
    assert "第3句，只有林默开口" in prompt and "第4句，广播声来自扬声器" in prompt
    assert "只有叶青开口" not in prompt and prompt.count("全员闭口") == 3
    for phrase in ("嗯。", "他来了。", "走吧。", "请先下后上。"):
        assert prompt.count(phrase) == 1


def test_alternating_turns_name_only_the_other_visible_listeners(monkeypatch):
    script = "青：车票呢？\n叶青（心声）：别慌。\n叶青：在这儿。\n车站广播：请上车。"
    result = _generate_prompt(monkeypatch, {
        "prompt": script, "generate_audio": True, "audio_mode": "dialogue",
        "characters": ["@叶青", "青", "阿河", "阿河"],
    })
    assert "第1句，只有青开口，叶青、阿河闭口倾听" in result
    assert "第3句，只有叶青开口，青、阿河闭口倾听" in result
    assert result.count("全员闭口") == 2
    for words in ("车票呢？", "别慌。", "在这儿。", "请上车。"):
        assert result.count(words) == 1


@pytest.mark.parametrize("source", ["她低头看表。", "场景：候车亭\n时段：深夜\n她低头看表。",
                                    "Scene: 候车亭\nTime of day: 深夜\n她低头看表。"])
def test_video_receives_missing_shot_setting_once(monkeypatch, source):
    prompt = _generate_prompt(monkeypatch, {
        "prompt": source, "scene_name": "候车亭", "scene_time": "深夜", "audio_mode": "silent",
    })
    assert prompt.count("深夜") == prompt.count("候车亭") == 1
    assert prompt.count("她低头看表。") == 1


@pytest.mark.parametrize('source', ['电话铃声：叮铃铃。', 'SFX: rain and knocking'])
def test_sound_effects_stay_in_the_prompt_without_lip_sync(monkeypatch, source):
    prompt = _generate_prompt(monkeypatch, {
        'prompt': source, 'speaker': '林逸', 'generate_audio': True, 'characters': ['林逸'], 'dialogue': source,
    })
    assert source in prompt and '只有林逸开口' not in prompt and video_handler.DIALOGUE_MODE_RULE not in prompt


def test_stage_actions_do_not_cause_a_second_reading_or_an_open_mouth(monkeypatch):
    prompt = _generate_prompt(monkeypatch, {
        "prompt": "林逸（心声）：他……（停顿）认出我了？\n女孩：你【动作：抬头】来啦！",
        "generate_audio": True, "characters": ["林逸", "女孩"],
    })
    assert "只有女孩开口" in prompt and "林逸的内心声" in prompt
    assert prompt.count("认出我了？") == prompt.count("来啦！") == 1
    assert "抬头" in prompt and "只用于表演" in prompt
    beat = _generate_prompt(monkeypatch, {
        "prompt": "林逸：（摇头）", "speaker": "林逸", "generate_audio": True, "characters": ["林逸"], "dialogue": "旧台词。",
    })
    assert "摇头" in beat and "只有林逸开口" not in beat and "旧台词" not in beat
    assert video_handler.DIALOGUE_MODE_RULE not in beat


def test_internal_aside_and_closed_lips_do_not_receive_dialogue_motion(monkeypatch):
    result = _generate_prompt(monkeypatch, {
        "prompt": "林逸（内心吐槽）：她怎么来了？\n林老头：（双唇紧闭，没说话）",
        "generate_audio": True, "characters": ["林逸", "林老头"], "audio_mode": "dialogue",
    })
    assert "林逸的内心声" in result and "全员闭口" in result
    assert "只有林老头开口" not in result and "只有林逸开口" not in result
    assert result.count("她怎么来了？") == 1 and "双唇紧闭" in result


def test_compact_script_turns_are_directed_once_without_repeating_short_lines(monkeypatch):
    source = "叶青（心声）：糟了（开口）：别过来【OS】得赶紧走。"
    result = _generate_prompt(monkeypatch, {
        "prompt": "△ 两人起身。\n" + source, "speaker": "林默", "dialogue": "上次对白",
        "characters": ["叶青", "林默"], "audio_mode": "voiceover", "generate_audio": True,
    })
    assert "第1句，叶青的内心声" in result and "第3句，叶青的内心声" in result
    assert "第2句，只有叶青开口，林默闭口倾听" in result
    assert all(result.count(s) == 1 for s in ("糟了", "别过来", "得赶紧走"))
    assert "上次对白" not in result and "只有林默开口" not in result


def test_dialogue_inside_a_longer_action_is_not_a_line_already_in_the_script():
    context = dict(speaker="林一", dialogue="别回头", characters=["林一", "苏晚"], audio_mode="dialogue")
    for action in ("苏晚用眼神提醒他别回头看。", "画面：别回头看的手势。"):
        assert "本镜台词（只由林一说）：别回头" in video_handler.shot_context_rules(**context, prompt=action)
    for speech in ("林一：别回头！", "林一说“别回头”", "别回头", "<d>[Chinese] 别回头</d>"):
        assert "本镜台词" not in video_handler.shot_context_rules(**context, prompt=speech)


def test_short_reply_in_an_action_is_still_spoken_once():
    context = dict(speaker="林一", dialogue="好", characters=["林一", "苏晚"], audio_mode="dialogue")
    for action in ("林一收好车票。", "画面：好天气，窗外风吹过。"):
        assert "本镜台词（只由林一说）：好" in video_handler.shot_context_rules(**context, prompt=action)
    for prompt in ("林一： 好。", "台词（林一）：好", "林一说“好”", "<d>好</d>"):
        assert "本镜台词" not in video_handler.shot_context_rules(**context, prompt=prompt)
    mixed = video_handler.shot_context_rules(
        dialogue="林一（心声）：好\n苏晚：走", prompt="她收好车票，走向站台。", audio_mode="dialogue",
    )
    assert "林一的内心声" in mixed and "：好" in mixed
    assert "只有苏晚开口" in mixed and "：走" in mixed


def test_canvas_dialogue_label_uses_current_speaker_without_repeating_an_old_line(monkeypatch):
    result = _generate_prompt(monkeypatch, {
        "prompt": "列车开动。\n台词（苏晚）：别忘了行李。", "generate_audio": True,
        "speaker": "林逸", "dialogue": "已经到站了。", "audio_mode": "dialogue", "characters": ["林逸", "苏晚"],
    })
    assert "只有苏晚开口" in result and "只有林逸开口" not in result
    assert "已经到站了" not in result and result.count("别忘了行李。") == 1


def test_camera_dialogue_and_thought_in_one_shot_follow_each_line(monkeypatch):
    result = _generate_prompt(monkeypatch, {
        "prompt": "车厢里两人对视。", "generate_audio": True, "speaker": "林逸",
        "dialogue": "林逸（内心）：她认识我？\n女孩：你坐这里吗？\n林逸：谢谢。", "audio_mode": "dialogue",
    })
    assert "本镜唯一主说话人" not in result
    assert "林逸的内心声" in result and "全员闭口" in result
    assert "只有女孩开口" in result and "只有林逸开口" in result
    assert result.index("她认识我？") < result.index("你坐这里吗？") < result.index("谢谢。")
    assert video_handler.VOICEOVER_MODE_RULE not in result
    assert video_handler.DIALOGUE_MODE_RULE not in result
    assert video_handler.VOICE_RULE not in result
    assert result.count("她认识我？") == 1


def test_reverse_angle_keeps_an_unseen_speaker_behind_camera_and_preserves_real_handoff(monkeypatch):
    result = _generate_prompt(monkeypatch, {
        "prompt": "林一抬眼。", "generate_audio": True, "scene_key": "train", "cast_change": True,
        "characters": ["@林一"], "dialogue": "苏晚：到站了吗？\n林一：快了。", "audio_mode": "dialogue",
    })
    assert "苏晚的画外音，全员闭口" in result and "只有苏晚开口" not in result
    assert "只有林一开口" in result and "说完收口" in result
    assert "同场切镜" in result and "上镜人物" in result and "换场：" not in result
    assert video_handler.DIALOGUE_MODE_RULE not in result
    assert result.count("到站了吗？") == result.count("快了。") == 1


@pytest.mark.parametrize("prefix", ["林一（心声）：", "【林一】（心中暗道）", "心声（林一）：", "【心声·林一】", "（林一OS）"])
def test_explicit_inner_and_spoken_lines_take_precedence_over_old_global_voiceover(monkeypatch, prefix):
    result = _generate_prompt(monkeypatch, {
        "prompt": f"{prefix}怎么是她？\n林一：你好。", "generate_audio": True,
        "characters": ["林一"], "speaker": "林一", "audio_mode": "voiceover",
    })
    assert "林一的内心声" in result and "只有林一开口" in result
    assert result.count("怎么是她？") == result.count("你好。") == 1
    assert video_handler.VOICEOVER_MODE_RULE not in result


def test_shot_direction_labels_do_not_replace_the_actual_line(monkeypatch):
    result = _generate_prompt(monkeypatch, {
        "prompt": "SCENE: Train cabin\nLight: sunset\nAudio: wheels rattling\nSFX: a bell\n切镜：车门打开。",
        "speaker": "女孩", "dialogue": "要到站了。", "audio_mode": "dialogue", "generate_audio": True,
    })
    assert "只有女孩开口" in result and result.count("要到站了。") == 1
    assert "只有Audio" not in result and "只有切镜" not in result


def test_unbracketed_os_and_the_same_actors_actual_reply_have_different_mouth_cues(monkeypatch):
    result = _generate_prompt(monkeypatch, {
        "prompt": "林逸OS：太晚了。\n林逸：快走。", "generate_audio": True, "characters": ["林逸", "女孩"],
    })
    assert "林逸的内心声" in result and "全员闭口" in result
    assert "只有林逸开口" in result and "只有林逸OS开口" not in result
    assert result.count("太晚了。") == result.count("快走。") == 1


def test_script_thought_without_a_named_character_has_no_dummy_speaker(monkeypatch):
    result = _generate_prompt(monkeypatch, {"prompt": "OS：怎么回事？", "generate_audio": True})
    assert "内心声" in result and "全员闭口" in result
    assert "的内心声" not in result and "某人" not in result


def test_script_thought_takes_precedence_over_plain_dialogue_field(monkeypatch):
    result = _generate_prompt(monkeypatch, {
        "prompt": "△ 林逸望向站台。\n林逸（内心）：她认识我？", "generate_audio": True,
        "speaker": "林逸", "dialogue": "她认识我？", "audio_mode": "dialogue",
    })
    assert "林逸的内心声" in result and "全员闭口" in result
    assert "本镜唯一主说话人" not in result and result.count("她认识我？") == 1


def test_edited_script_replaces_stale_speech_and_preserves_new_voice_order(monkeypatch):
    result = _generate_prompt(monkeypatch, {
        "prompt": "车站广播：列车到站。\n女孩：到啦！", "generate_audio": True,
        "speaker": "林逸", "dialogue": "以前那句。", "audio_mode": "dialogue",
        "ref_audio_urls": ["https://example.test/speaker.wav"],
    })
    assert "以前那句" not in result and "只有女孩开口" in result and "广播声" in result
    assert video_handler.DIALOGUE_MODE_RULE not in result and video_handler.VOICE_RULE not in result
    assert video_handler.VOICE_CONTINUITY_RULE not in result


@pytest.mark.parametrize("mode,enabled", [("silent", True), ("dialogue", False)])
def test_muted_prompt_keeps_visible_action_and_signs_without_quoting_the_lines(monkeypatch, mode, enabled):
    source = ("场景：车厢。\n林逸转身。林逸（内心）：她认识我？女孩：你坐这里吗？动作：她放下车票。\n"
              "广播：前方到站。\n台词（林逸）：谢谢。\n站牌：松山站\n道具文字：列车「请上车」")
    result = _generate_inputs(monkeypatch, {
        "prompt": source, "generate_audio": enabled, "audio_mode": mode, "characters": ["林逸", "女孩"],
        "speaker": "林逸", "dialogue": "谢谢。", "canvas_node_id": "train",
    })["prompt"]
    assert video_handler.SILENT_MODE_RULE in result
    assert all(visual in result for visual in ("林逸转身。", "她放下车票。", "站牌：松山站", "道具文字：列车「请上车」"))
    assert not any(line in result for line in ("她认识我", "你坐这里吗", "前方到站", "谢谢"))


@pytest.mark.parametrize("mode,enabled", [("silent", True), ("dialogue", False)])
def test_muted_shot_ignores_old_voice_settings(monkeypatch, mode, enabled):
    result = _generate_inputs(monkeypatch, {
        "prompt": "他望着窗外。", "generate_audio": enabled, "audio_mode": mode,
        "speaker": "林逸", "dialogue": "这是旧台词。", "ref_audio_urls": ["https://example.test/stale.wav"],
    })
    assert video_handler.SILENT_MODE_RULE in result["prompt"]
    assert "旧台词" not in result["prompt"] and "开口" not in result["prompt"]
    assert not result["ref_audio_urls"]


def test_dialogue_transition_does_not_get_singing_continuity_rule(monkeypatch) -> None:
    prompt = _generate_prompt(
        monkeypatch,
        {
            "prompt": "人物继续说话。",
            "generate_audio": True,
            "audio_mode": "dialogue",
            "first_frame_url": "/static/generated/tail.jpg",
        },
    )

    assert video_handler.FRAME_CONTINUITY_RULE in prompt
    assert video_handler.SINGING_CONTINUITY_RULE not in prompt


def test_singing_transition_has_highest_priority_continuity_rule(monkeypatch) -> None:
    prompt = _generate_prompt(
        monkeypatch,
        {
            "prompt": "换机位硬切到侧面近景，换景后重新构图。人物继续演唱。",
            "generate_audio": True,
            "audio_mode": "singing",
            "first_frame_url": "/static/generated/tail.jpg",
            "scene_change": True,
        },
    )

    assert prompt.endswith(video_handler.SINGING_CONTINUITY_RULE)
    assert prompt.index("换场：本镜是新场景") < prompt.index(
        video_handler.SINGING_CONTINUITY_RULE
    )
    assert "同一人物、同一服装、同一空间、同一主体尺度和同一机位" in prompt
    assert "覆盖提示词中一切切镜、换机位、换景" in prompt


def test_first_singing_segment_is_one_uninterrupted_shot(monkeypatch) -> None:
    prompt = _generate_prompt(
        monkeypatch,
        {
            "prompt": "镜头从远景推进，然后切到近景，最后渐隐。人物开始演唱。",
            "generate_audio": True,
            "audio_mode": "singing",
        },
    )

    assert prompt.endswith(video_handler.SINGING_SEGMENT_RULE)
    assert "一镜到底" in prompt
    assert "淡出或渐隐" in prompt


def test_voice_sample_starts_in_a_non_silent_middle_region(
    monkeypatch, tmp_path
) -> None:
    source = tmp_path / "previous.mp4"
    source.write_bytes(b"video")
    monkeypatch.setattr(
        storage,
        "speech_regions",
        lambda _path: [(0.0, 3.0), (3.5, 7.5)],
    )

    assert storage._voice_sample_start(
        source,
        duration=10.0,
        seconds=2.0,
    ) == pytest.approx(3.5)


def test_voice_sample_falls_back_to_middle_when_detection_fails(
    monkeypatch, tmp_path
) -> None:
    source = tmp_path / "previous.mp4"
    source.write_bytes(b"video")

    def failed_detection(_path):
        raise OSError("ffmpeg unavailable")

    monkeypatch.setattr(storage, "speech_regions", failed_detection)

    assert storage._voice_sample_start(
        source,
        duration=10.0,
        seconds=2.0,
    ) == pytest.approx(4.0)


def test_voice_sample_data_url_honors_start_seconds(monkeypatch, tmp_path) -> None:
    source = tmp_path / "previous.mp4"
    source.write_bytes(b"video")
    commands = []

    def fake_run(command, **_kwargs):
        commands.append(command)
        source_path = Path(command[-1])
        source_path.write_bytes(b"ID3")
        return SimpleNamespace(returncode=0, stderr="")

    monkeypatch.setattr(storage, "probe_audio", lambda _path: {"duration_sec": 10.0})
    monkeypatch.setattr(subprocess, "run", fake_run)

    result = storage.voice_sample_data_url(
        source,
        seconds=2.0,
        start_seconds=3.25,
    )

    assert result == "data:audio/mpeg;base64,SUQz"
    assert commands[0][commands[0].index("-ss") + 1] == "3.250"
    assert commands[0][commands[0].index("-t") + 1] == "2.00"
