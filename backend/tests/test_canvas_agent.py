import json
from types import SimpleNamespace

import pytest

import app.services.canvas_agent as canvas_agent
from app.services.canvas_agent import (
    _local_agent,
    _script_action,
    _normalize_workflow_duration,
    _sanitize_actions,
    _timed_shots,
)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("message", "expected"),
    [
        ("给这一场做分镜和视频提示词", ["分镜", "视频提示词"]),
        ("$视频提示词 为这段分镜补足动作", ["视频提示词"]),
        ("把画布排紧凑", []),
    ],
)
async def test_canvas_agent_loads_skill_instructions_for_model(monkeypatch, message, expected):
    async def resolve_model(*args, **kwargs):
        return SimpleNamespace(provider_key="test", upstream_model="test")

    async def chat(*args, **kwargs):
        system = kwargs["messages"][0]["content"]
        assert ("相邻镜头核对站位" in system) == ("分镜" in expected)
        assert ("避免同时要求多个冲突的运镜" in system) == ("视频提示词" in expected)
        return SimpleNamespace(text=json.dumps({"reply": "已完成分析", "actions": []}))

    monkeypatch.setattr(canvas_agent, "resolve", resolve_model)
    monkeypatch.setattr(canvas_agent, "get_ark_client", lambda _: SimpleNamespace(enabled=True))
    monkeypatch.setattr(canvas_agent, "ark_chat", chat)

    result = await canvas_agent.canvas_agent_reply(
        None, graph=GRAPH, message=message, selected_node_ids=[], model_str=None,
    )

    assert result["skills_used"] == expected


@pytest.mark.asyncio
@pytest.mark.parametrize("model_available", [False, True])
async def test_hu_ge_classic_scene_creates_dialogue_branch(monkeypatch, model_available) -> None:
    async def resolve_model(*args, **kwargs):
        return SimpleNamespace(provider_key="test", upstream_model="test") if model_available else None

    async def wrong_plan(*args, **kwargs):
        return SimpleNamespace(text=json.dumps({
            "reply": "已整理画布",
            "actions": [{"type": "layout", "mode": "compact"}],
        }))

    monkeypatch.setattr(canvas_agent, "resolve", resolve_model)
    monkeypatch.setattr(canvas_agent, "get_ark_client", lambda provider: SimpleNamespace(enabled=True))
    monkeypatch.setattr(canvas_agent, "ark_chat", wrong_plan)

    result = await canvas_agent.canvas_agent_reply(
        None, graph=GRAPH, message="做神话（胡歌版）经典片段 我要一步一步爬到最高",
        selected_node_ids=["prompt-1"], model_str=None,
    )

    assert [action["type"] for action in result["actions"]] == ["create_workflow"]
    workflow = result["actions"][0]
    assert "高要" in workflow["name"]
    assert "lyrics" not in workflow
    assert workflow["params"]["generate_audio"] is True
    setup, speech = workflow["shots"]
    assert sum(shot["duration"] for shot in workflow["shots"]) == 10
    assert setup["scene_key"] == speech["scene_key"]
    assert speech["scene_change"] is False
    assert speech["speaker"] == "高要"
    assert speech["audio_mode"] == "dialogue"
    assert speech["dialogue"] == "我要一步一步爬到最高"


GRAPH = {
    "nodes": [
        {
            "id": "prompt-1",
            "type": "prompt",
            "position": {"x": 0, "y": 0},
            "data": {"label": "提示词", "prompt": "雨夜街道"},
        },
        {
            "id": "image-1",
            "type": "image_generation",
            "position": {"x": 360, "y": 0},
            "data": {"label": "图像生成", "params": {}},
        },
        {
            "id": "video-1",
            "type": "video_generation",
            "position": {"x": 720, "y": 0},
            "data": {"label": "视频生成", "params": {}},
        },
        {
            "id": "output-1",
            "type": "output",
            "position": {"x": 1080, "y": 0},
            "data": {"label": "输出"},
        },
    ],
    "edges": [
        {"id": "e1", "source": "prompt-1", "target": "image-1"},
        {"id": "e2", "source": "image-1", "target": "video-1"},
        {"id": "e3", "source": "video-1", "target": "output-1"},
    ],
}


def test_local_agent_combines_layout_and_prompt_optimization() -> None:
    result = _local_agent("整理画布并优化提示词", GRAPH, ["prompt-1"])

    assert [action["type"] for action in result["actions"]] == [
        "layout",
        "optimize_prompts",
    ]
    assert result["actions"][1]["node_ids"] == ["prompt-1"]
    assert "布局" in result["reply"]
    assert "优化" in result["reply"]


def test_local_connections_follow_dependencies_instead_of_node_array_order() -> None:
    graph = {**GRAPH, "nodes": list(reversed(GRAPH["nodes"]))}
    result = _local_agent("连好线", graph, [])
    assert result["actions"] == [{
        "type": "connect_sequence",
        "node_ids": ["prompt-1", "image-1", "video-1", "output-1"],
    }]


def test_local_connections_do_not_join_unrelated_branches() -> None:
    second_nodes = [{**node, "id": node["id"] + "-other"} for node in GRAPH["nodes"]]
    second_edges = [{**edge, "source": edge["source"] + "-other", "target": edge["target"] + "-other"} for edge in GRAPH["edges"]]
    graph = {"nodes": [*GRAPH["nodes"], *second_nodes], "edges": [*GRAPH["edges"], *second_edges]}
    assert _local_agent("连好线", graph, [])["actions"] == []
    selected = _local_agent("连好线", graph, ["image-1-other"])
    assert selected["actions"][0]["node_ids"] == [node["id"] for node in second_nodes]


def test_model_context_keeps_selection_status_and_edge_roles() -> None:
    graph = {"nodes": [{"id": "video", "type": "video_generation", "data": {
        "prompt": "详细表演" * 100, "run_state": {"status": "failed"},
    }}], "edges": [{"source": "previous", "target": "video", "role": "tail_frame"}]}
    context = canvas_agent._node_summary(graph, ["video"])
    assert "selected=True status=failed" in context
    assert "role=tail_frame" in context
    assert "详细表演" * 100 in context


def test_new_branch_generation_does_not_use_an_existing_output() -> None:
    actions = canvas_agent._prepare_actions([
        {"type": "create_workflow", "name": "新分支", "image_prompt": "新首帧", "video_prompt": "新镜头", "params": {}},
        {"type": "generate", "target_node_id": "output-1"},
    ], "生成新镜头", None, is_music=False, graph=GRAPH)
    assert actions[-1] == {"type": "generate", "target_node_id": ""}


def test_local_agent_can_rewrite_selected_prompt() -> None:
    result = _local_agent(
        "把提示词改为：雨夜霓虹灯下，女主角撑伞回头，电影感特写",
        GRAPH,
        ["prompt-1"],
    )

    assert result["actions"] == [
        {
            "type": "update_node",
            "node_id": "prompt-1",
            "data": {"prompt": "雨夜霓虹灯下，女主角撑伞回头，电影感特写"},
        }
    ]


def test_script_request_is_routed_to_workspace_analysis() -> None:
    action = _script_action(
        "帮我写一个剧本：雨夜便利店，两个陌生人因为一把旧伞认识，共 1 集"
    )

    assert action == {
        "type": "write_script",
        "idea": "雨夜便利店，两个陌生人因为一把旧伞认识，共 1 集",
        "episode_count": 1,
        "generate_assets": True,
    }
    assert [item["type"] for item in _sanitize_actions([action], GRAPH)] == [
        "write_script"
    ]


def test_local_agent_creates_complete_video_workflow() -> None:
    result = _local_agent("想一个狗唱歌的视频，新建画布", GRAPH, [])

    assert result["actions"][0]["type"] == "create_workflow"
    action = result["actions"][0]
    assert action["name"] == "狗唱歌"
    assert "狗唱歌" in action["image_prompt"]
    assert "镜头" in action["video_prompt"]
    assert action["params"]["ratio"] == "9:16"
    assert action["params"]["duration"] == 5
    assert action["params"]["generate_audio"] is True
    assert "已搭好" in result["reply"]


def test_local_agent_splits_one_minute_song_into_complete_shots() -> None:
    result = _local_agent("做一个狗唱歌的，1分钟", GRAPH, [])
    action = result["actions"][0]

    assert action["params"]["duration"] == 10
    assert action["params"]["generate_audio"] is True
    assert "原创" in action["music_style"]
    assert action["lyrics"]

    shots = action["shots"]
    assert len(shots) == 6
    assert sum(shot["duration"] for shot in shots) == 60
    assert [shot["duration"] for shot in shots] == [10] * 6
    assert all(shot["lyrics"].strip() for shot in shots)
    assert "\n".join(shot["lyrics"] for shot in shots) == action["lyrics"]
    for shot in shots:
        for section in ("画面", "表演", "运镜", "灯光", "转场", "连续性"):
            assert f"{section}：" in shot["video_prompt"]


def test_timed_shots_distributes_eight_lyric_lines_without_empty_tail() -> None:
    lines = [f"第 {index} 句原创歌词" for index in range(1, 9)]
    shots = _timed_shots(60, "\n".join(lines), "小狗在舞台上唱歌")

    assert len(shots) == 6
    assert all(shot["lyrics"] for shot in shots)
    assert "\n".join(shot["lyrics"] for shot in shots) == "\n".join(lines)


def test_normalize_workflow_preserves_repeated_chorus_and_order() -> None:
    lyrics = [
        "主歌第一句",
        "副歌重复句",
        "副歌重复句",
        "主歌第二句",
    ]
    action = {
        "type": "create_workflow",
        "name": "用户歌词歌曲",
        "image_prompt": "歌手站在舞台上",
        "video_prompt": "歌手面对镜头演唱",
        "lyrics": "\n".join(lyrics),
        "shots": [],
        "params": {"duration": 10},
    }

    normalized = _normalize_workflow_duration(action, 20, is_music=True)
    shot_lines = [
        line
        for shot in normalized["shots"]
        for line in shot["lyrics"].splitlines()
    ]

    assert normalized["lyrics"] == "\n".join(lyrics)
    assert shot_lines == lyrics


def test_normalize_workflow_assigns_every_lyric_line_without_invented_lines() -> None:
    lyrics = [f"用户歌词第 {index} 句" for index in range(1, 14)]
    action = {
        "type": "create_workflow",
        "name": "完整用户歌词",
        "image_prompt": "歌手站在追光下",
        "video_prompt": "歌手跟随旋律演唱",
        "lyrics": "\n".join(lyrics),
        "shots": [],
        "params": {"duration": 10},
    }

    normalized = _normalize_workflow_duration(action, 60, is_music=True)
    shot_lines = [
        line
        for shot in normalized["shots"]
        for line in shot["lyrics"].splitlines()
    ]

    assert normalized["lyrics"] == "\n".join(lyrics)
    assert shot_lines == lyrics
    assert all(shot["lyrics"].strip() for shot in normalized["shots"])


def test_jianlai_dog_song_uses_original_xianxia_direction() -> None:
    action = {
        "type": "create_workflow",
        "name": "狗唱歌",
        "image_prompt": "金毛犬穿西装站在现代舞台",
        "video_prompt": "金毛犬拿麦克风唱歌",
        "lyrics": "现成歌曲歌词",
        "music_style": "流行",
        "shots": [
            {
                "label": f"第 {index} 段",
                "duration": 10,
                "lyrics": "现成歌曲歌词",
                "video_prompt": "现代舞台近景",
            }
            for index in range(1, 7)
        ],
        "params": {"duration": 10, "generate_audio": True},
    }

    prepared = canvas_agent._prepare_actions(
        [action],
        "做一个狗唱剑来完整主题曲，1 分钟",
        60,
        is_music=True,
    )[0]

    assert len(prepared["shots"]) == 6
    assert sum(shot["duration"] for shot in prepared["shots"]) == 60
    assert "剑气长城" in prepared["image_prompt"]
    assert "金毛" in prepared["image_prompt"]
    assert prepared["image_prompt"] != action["image_prompt"]
    assert "深青色旧布袍" in prepared["image_prompt"]
    assert "不使用任何已有歌曲" in prepared["music_style"]
    assert "现成歌曲歌词" not in prepared["lyrics"]
    assert "风雪" in "".join(shot["video_prompt"] for shot in prepared["shots"])
    assert all(shot["lyrics"].strip() for shot in prepared["shots"])


@pytest.mark.asyncio
async def test_existing_jianlai_theme_song_does_not_silently_create_a_new_song() -> None:
    result = await canvas_agent.canvas_agent_reply(
        None,
        graph=GRAPH,
        message="做一个狗唱剑来完整主题曲，1 分钟",
        selected_node_ids=[],
        model_str=None,
    )

    assert result["actions"] == []
    assert "知我" in result["reply"]
    assert "原创同风格" in result["reply"]


@pytest.mark.asyncio
async def test_explicit_original_jianlai_song_still_builds_a_workflow(monkeypatch) -> None:
    async def fake_resolve(*args, **kwargs):
        return None

    monkeypatch.setattr(canvas_agent, "resolve", fake_resolve)
    monkeypatch.setattr(
        canvas_agent,
        "get_ark_client",
        lambda provider: SimpleNamespace(enabled=False),
    )

    result = await canvas_agent.canvas_agent_reply(
        None,
        graph=GRAPH,
        message="做一个原创同风格剑来主题曲，1 分钟",
        selected_node_ids=[],
        model_str=None,
    )

    assert result["actions"]
    assert result["actions"][0]["type"] == "create_workflow"


def test_original_music_follow_up_keeps_the_previous_work() -> None:
    message = canvas_agent._theme_follow_up_message(
        "那就做原创同风格主题曲",
        [
            {
                "role": "user",
                "content": "做一个狗唱剑来完整主题曲，1 分钟",
            }
        ],
    )

    assert "剑来" in message
    assert "原创同风格" in message


def test_prepare_actions_applies_explicit_ratio_size_and_resolution() -> None:
    action = {
        "type": "create_workflow",
        "name": "测试",
        "image_prompt": "人物站在雪地",
        "video_prompt": "镜头缓慢推进",
        "params": {"ratio": "16:9", "size": "1K", "resolution": "720p"},
    }

    prepared = canvas_agent._prepare_actions(
        [action],
        "改成9：16，清晰度4K，输出1080P",
        None,
        is_music=False,
    )[0]

    assert prepared["params"] == {
        "ratio": "9:16",
        "size": "4K",
        "resolution": "1080p",
    }


def test_generation_params_drop_resolution_from_size_field() -> None:
    assert canvas_agent._clean_generation_params(
        {"ratio": "9:16", "size": "1080p", "resolution": "1080p"}
    ) == {"ratio": "9:16", "resolution": "1080p"}


def test_twelve_seconds_is_split_into_two_valid_video_segments() -> None:
    action = {
        "type": "create_workflow",
        "name": "12 秒镜头",
        "image_prompt": "雨夜里的少年剑客",
        "video_prompt": "少年拔剑向前",
        "params": {"duration": 12},
    }

    prepared = canvas_agent._prepare_actions(
        [action],
        "做一个 12 秒视频，9:16，1080p",
        12,
        is_music=False,
    )[0]

    assert len(prepared["shots"]) == 2
    assert [shot["duration"] for shot in prepared["shots"]] == [6, 6]
    assert prepared["params"]["duration"] == 6
    assert prepared["params"]["ratio"] == "9:16"
    assert prepared["params"]["resolution"] == "1080p"
    assert all("时长 6 秒" in shot["video_prompt"] for shot in prepared["shots"])


def test_story_duration_never_injects_stage_singing_or_merges_speakers_and_locations():
    shots = [
        {"label": "抬眼", "duration": 3, "scene_key": "room", "characters": ["林一", "苏晚"],
         "video_prompt": "林一抬眼。", "speaker": "林一", "dialogue": "你等了10秒？", "audio_mode": "dialogue"},
        {"label": "反应", "duration": 2, "scene_key": "room", "characters": ["苏晚"],
         "video_prompt": "苏晚看表。", "speaker": "苏晚", "dialogue": "怎么还没来？", "audio_mode": "voiceover"},
        {"label": "换场", "duration": 5, "scene_key": "street", "scene_change": True,
         "video_prompt": "车驶入街道。", "audio_mode": "silent"},
    ]
    plan = {"type": "create_workflow", "name": "送别", "shots": shots, "params": {"generate_audio": True},
            "video_prompt": "一段对白，不唱歌，不加背景音乐。"}
    prepared = _normalize_workflow_duration(plan, 10)
    assert [s["duration"] for s in prepared["shots"]] == [3, 2, 5]
    assert [s.get("speaker") for s in prepared["shots"]] == ["林一", "苏晚", None]
    assert [s["audio_mode"] for s in prepared["shots"]] == ["dialogue", "voiceover", "silent"]
    assert prepared["shots"][0]["dialogue"] == "你等了10秒？"
    assert prepared["shots"][2]["scene_change"] and prepared["shots"][2]["scene_key"] == "street"
    assert not any("舞台" in s["video_prompt"] or "演唱" in s["video_prompt"] for s in prepared["shots"])
    assert "music_style" not in prepared


def test_longer_story_keeps_its_dialogue_once_and_expands_only_the_correct_scene():
    action = {"name": "旅程", "shots": [
        {"video_prompt": "苏晚：到站了。", "speaker": "苏晚", "audio_mode": "dialogue", "scene": "车厢"},
        {"video_prompt": "林一走出站台。", "audio_mode": "silent", "scene": "站台", "scene_change": True},
    ]}
    shots = _normalize_workflow_duration(action, 23)["shots"]
    assert len(shots) == 3 and sum(s["duration"] for s in shots) == 23
    assert sum(s["video_prompt"].count("到站了。") for s in shots) == 1
    assert all("站台" not in s["video_prompt"] for s in shots if s["scene"] == "车厢")
    assert shots[-1]["scene"] == "站台" and shots[-1]["audio_mode"] == "silent"


@pytest.mark.parametrize("update", [False, True])
def test_resizing_a_dialogue_node_neither_sings_nor_repeats_the_line(update):
    graph = {"nodes": [{"id": "v", "type": "video_generation", "data": {
        "prompt": "老者偏头。\n林一（OS）：发生了什么？",
        "params": {"duration": 5, "generate_audio": True, "audio_mode": "voiceover", "scene": "车厢",
                   "characters": ["林一"], "speaker": "林一", "dialogue": "发生了什么？"},
    }}]}
    actions = [{"type": "update_node", "node_id": "v", "data": {"params": {"duration": 12}}}] if update else []
    plan, = canvas_agent._prepare_actions(actions, "改成12秒", 12, is_music=False,
                                         graph=graph, selected_node_ids=["v"])
    assert plan["params"]["generate_audio"] is True
    assert not ({"dialogue", "speaker", "audio_mode", "lyrics"} & plan["params"].keys())
    first, second = plan["shots"]
    assert first["audio_mode"] == "voiceover" and first["speaker"] == "林一"
    assert first["scene"] == second["scene"] == "车厢" and first["duration"] == second["duration"] == 6
    assert "发生了什么" not in second["video_prompt"] and not second.get("dialogue")
    assert second["audio_mode"] == "silent" and not second.get("speaker")
    assert all("演唱" not in s["video_prompt"] and not s.get("lyrics") for s in plan["shots"])


def test_changing_a_song_into_a_speaking_shot_drops_old_lyrics_and_keeps_only_the_new_voice():
    node = {"id": "song", "type": "video_generation", "data": {
        "prompt": "舞台上演唱。",
        "params": {"audio_mode": "singing", "lyrics": "旧台词", "music_style": "舞曲", "speaker": "歌手",
                   "scene": "舞台", "generate_audio": True, "resolution": "1080p"},
    }}
    result = canvas_agent._replace_video_action(node, 12, {"audio_mode": "dialogue", "speaker": "苏晚"},
                                                prompt="苏晚：火车来了。", is_music=False)
    first, last = result["shots"]
    assert "music_style" not in result["params"] and result["params"]["resolution"] == "1080p"
    assert first["speaker"] == "苏晚" and first["audio_mode"] == "dialogue" and not first.get("scene")
    assert last["audio_mode"] == "silent" and "火车来了" not in last["video_prompt"]
    assert all(not s["lyrics"] for s in result["shots"])


def test_music_workflow_without_requested_duration_defaults_to_sixty_seconds() -> None:
    action = {
        "type": "create_workflow",
        "name": "完整主题曲",
        "image_prompt": "金毛剑客站在风雪长城上",
        "video_prompt": "金毛剑客迎着风雪演唱",
        "lyrics": "原创歌词",
        "shots": [
            {
                "label": f"第 {index} 段",
                "duration": 10,
                "lyrics": "原创歌词",
                "video_prompt": "演唱镜头",
            }
            for index in range(1, 13)
        ],
        "params": {"duration": 10, "generate_audio": True},
    }

    prepared = canvas_agent._prepare_actions(
        [action],
        "做一个狗唱完整剑来主题曲视频",
        None,
        is_music=True,
        graph=GRAPH,
    )[0]

    assert len(prepared["shots"]) == 6
    assert sum(shot["duration"] for shot in prepared["shots"]) == 60


def test_generate_action_targets_the_branch_output_unless_a_segment_is_named() -> None:
    prepared = canvas_agent._prepare_actions(
        [{"type": "generate", "target_node_id": "video-1"}],
        "执行这条视频",
        None,
        is_music=False,
        graph=GRAPH,
        selected_node_ids=["video-1"],
    )
    segment = canvas_agent._prepare_actions(
        [{"type": "generate", "target_node_id": "video-1"}],
        "只执行第 1 段",
        None,
        is_music=False,
        graph=GRAPH,
        selected_node_ids=["video-1"],
    )

    assert prepared[0]["target_node_id"] == "output-1"
    assert segment[0]["target_node_id"] == "video-1"


def test_cancel_request_cancels_active_runs_or_removes_the_latest_idle_branch() -> None:
    active_graph = {
        **GRAPH,
        "nodes": [
            {
                **GRAPH["nodes"][0],
                "data": {
                    **GRAPH["nodes"][0]["data"],
                    "run_state": {
                        "run_id": "run-active",
                        "status": "running",
                    },
                },
            },
            *GRAPH["nodes"][1:],
        ],
    }

    active = canvas_agent._cancel_or_delete_actions("前面的取消", active_graph)
    idle = canvas_agent._cancel_or_delete_actions("前面的取消", GRAPH)

    assert active is not None
    assert active["actions"] == [
        {"type": "cancel_runs", "run_ids": ["run-active"]}
    ]
    assert idle is not None
    assert idle["actions"][0]["type"] == "delete_nodes"
    assert set(idle["actions"][0]["node_ids"]) == {
        "prompt-1",
        "image-1",
        "video-1",
        "output-1",
    }


def test_selected_node_gets_explicit_quality_without_model_action() -> None:
    graph = {
        "nodes": [
            {
                "id": "video-1",
                "type": "video_generation",
                "data": {"params": {"duration": 5}},
            }
        ],
        "edges": [],
    }

    prepared = canvas_agent._prepare_actions(
        [],
        "改成竖屏 9：16，2K，1080p",
        None,
        is_music=False,
        graph=graph,
        selected_node_ids=["video-1"],
    )

    assert prepared == [
        {
            "type": "update_node",
            "node_id": "video-1",
            "data": {
                "params": {
                    "ratio": "9:16",
                    "size": "2K",
                    "resolution": "1080p",
                }
            },
        }
    ]


def test_selected_video_is_split_when_duration_is_over_ten_seconds() -> None:
    graph = {
        "nodes": [
            {
                "id": "video-1",
                "type": "video_generation",
                "data": {
                    "label": "雪中拔剑",
                    "prompt": "在 10 秒内完成，少年剑客在风雪中拔剑向前",
                    "params": {"duration": 12, "generate_audio": False},
                },
            }
        ],
        "edges": [],
    }

    prepared = canvas_agent._prepare_actions(
        [
            {"type": "add_node", "node_type": "video_generation", "data": {}},
            {
                "type": "update_node",
                "node_id": "video-1",
                "data": {"params": {"duration": 12}},
            },
        ],
        "改成 9：16，4K，1080p，12 秒",
        12,
        is_music=False,
        graph=graph,
        selected_node_ids=["video-1"],
    )

    assert len(prepared) == 1
    action = prepared[0]
    assert action["type"] == "replace_video_node"
    assert action["node_id"] == "video-1"
    assert [shot["duration"] for shot in action["shots"]] == [6, 6]
    assert action["params"]["duration"] == 6
    assert action["params"]["ratio"] == "9:16"
    assert action["params"]["size"] == "4K"
    assert action["params"]["resolution"] == "1080p"
    assert all("时长 6 秒" in shot["video_prompt"] for shot in action["shots"])
    assert all("演唱" not in shot["video_prompt"] for shot in action["shots"])
    assert all("10 秒内" not in shot["video_prompt"] for shot in action["shots"])
    assert canvas_agent._split_reply(prepared) == (
        "已将视频拆成 2 段，共 12 秒，9:16，4K，1080p。"
    )


def test_normalize_workflow_duration_merges_eight_shots_into_six() -> None:
    source_shots = [
        {
            "label": f"模型第 {index} 段",
            "duration": 10,
            "lyrics": f"第 {index} 句歌词",
            "video_prompt": f"第 {index} 段独特画面细节",
        }
        for index in range(1, 9)
    ]
    action = {
        "type": "create_workflow",
        "name": "小狗唱歌",
        "image_prompt": "小狗站在舞台中央",
        "video_prompt": "小狗跟随音乐表演",
        "shots": source_shots,
        "params": {"duration": 10},
    }

    normalized = _normalize_workflow_duration(action, 60, is_music=True)
    shots = normalized["shots"]

    assert len(shots) == 6
    assert [shot["duration"] for shot in shots] == [10] * 6
    assert sum(shot["duration"] for shot in shots) == 60
    assert normalized["params"]["duration"] == 10
    assert all(shot["lyrics"].strip() for shot in shots)
    all_lyrics = "\n".join(shot["lyrics"] for shot in shots)
    all_prompts = "\n".join(shot["video_prompt"] for shot in shots)
    for index in range(1, 9):
        assert f"第 {index} 句歌词" in all_lyrics
        assert f"第 {index} 段独特画面细节" in all_prompts


def test_normalize_workflow_duration_splits_single_five_second_shot() -> None:
    action = {
        "type": "create_workflow",
        "name": "小狗唱歌",
        "image_prompt": "小狗站在舞台中央",
        "video_prompt": "小狗跟随音乐表演",
        "shots": [
            {
                "label": "模型单段",
                "duration": 5,
                "lyrics": "只有一句模型歌词",
                "video_prompt": "模型提供的单段画面细节",
            }
        ],
        "params": {"duration": 5},
    }

    normalized = _normalize_workflow_duration(action, 60, is_music=True)
    shots = normalized["shots"]

    assert len(shots) == 6
    assert sum(shot["duration"] for shot in shots) == 60
    assert all(shot["lyrics"].strip() for shot in shots)
    assert all("模型提供的单段画面细节" in shot["video_prompt"] for shot in shots)


def test_normalize_workflow_duration_keeps_sixty_five_seconds_exact() -> None:
    action = {
        "type": "create_workflow",
        "name": "小狗唱歌",
        "image_prompt": "小狗站在舞台中央",
        "video_prompt": "小狗跟随音乐表演",
        "shots": [
            {
                "label": "模型单段",
                "duration": 5,
                "lyrics": "第一句原创歌词",
                "video_prompt": "小狗在舞台灯光下演唱",
            }
        ],
        "params": {"duration": 5},
    }

    normalized = _normalize_workflow_duration(action, 65, is_music=True)
    shots = normalized["shots"]

    assert len(shots) == 7
    assert sum(shot["duration"] for shot in shots) == 65
    assert all(1 <= shot["duration"] <= 10 for shot in shots)
    assert normalized["params"]["duration"] == 10


def test_normalize_workflow_enriches_prompts_and_replaces_stage_notes() -> None:
    lyrics = [
        "尾巴打着节拍，灯光落下来",
        "今天我也要站上自己的舞台",
        "一声高声唱，把烦恼都抛开",
        "耳朵跟着旋律，快乐摇起来",
        "别问我什么品种，别问我什么派",
        "认真唱歌的小狗最可爱",
        "再把麦克风举高一点",
        "让全世界都听见这一拍",
        "追着舞台的星光，脚步轻快",
        "每个音符跳进我的口袋",
        "最后一句话唱给未来",
        "明天还要一起把快乐打开",
    ]
    source_prompts = [f"第 {index} 段小狗近景唱歌" for index in range(1, 7)]
    action = {
        "type": "create_workflow",
        "name": "小狗唱歌",
        "image_prompt": "小狗站在舞台中央",
        "video_prompt": "小狗跟随音乐表演",
        "lyrics": "\n".join(lyrics),
        "shots": [
            {
                "label": f"第 {index} 段",
                "duration": 10,
                "lyrics": (
                    lyrics[index - 1]
                    if index <= 4
                    else (
                        "（重复副歌旋律，情感升华）"
                        if index == 5
                        else "（尾声，渐弱）"
                    )
                ),
                "video_prompt": source_prompts[index - 1],
            }
            for index in range(1, 7)
        ],
        "params": {"duration": 10},
    }

    normalized = _normalize_workflow_duration(action, 60, is_music=True)
    shots = normalized["shots"]

    assert len(shots) == 6
    assert sum(shot["duration"] for shot in shots) == 60
    for index, shot in enumerate(shots):
        assert source_prompts[index] in shot["video_prompt"]
        assert len(shot["video_prompt"]) > len(source_prompts[index]) + 200
        for section in (
            "画面",
            "主体动作",
            "表演",
            "运镜",
            "灯光",
            "转场",
            "连续性",
            "音频同步",
            "上一段尾帧衔接",
        ):
            assert f"{section}：" in shot["video_prompt"]

    stage_notes = {"（重复副歌旋律，情感升华）", "（尾声，渐弱）"}
    assert all(shot["lyrics"] not in stage_notes for shot in shots)
    all_lyric_lines = [
        line
        for shot in shots
        for line in shot["lyrics"].splitlines()
        if line.strip()
    ]
    assert all_lyric_lines == lyrics


def test_sanitize_actions_keeps_workflow_and_added_node_content() -> None:
    actions = _sanitize_actions(
        [
            {
                "type": "create_workflow",
                "name": "舞台上的小狗",
                "image_prompt": "棕色边牧抱着麦克风站在舞台上",
                "video_prompt": "边牧跟随节拍摇摆，镜头缓慢推进",
                "params": {
                    "ratio": "9:16",
                    "duration": 5,
                    "model_str": "agnes-video",
                    "ignored": True,
                },
            },
            {
                "type": "add_node",
                "node_type": "prompt",
                "data": {"label": "补充镜头", "prompt": "舞台全景"},
            },
        ],
        GRAPH,
    )

    assert actions == [
        {
            "type": "create_workflow",
            "name": "舞台上的小狗",
            "image_prompt": "棕色边牧抱着麦克风站在舞台上",
            "video_prompt": "边牧跟随节拍摇摆，镜头缓慢推进",
            "params": {
                "ratio": "9:16",
                "duration": 5,
                "model_str": "agnes-video",
            },
        },
        {
            "type": "add_node",
            "node_type": "prompt",
            "data": {"label": "补充镜头", "prompt": "舞台全景"},
        },
    ]


def test_sanitize_actions_keeps_lyrics_music_style_and_shots() -> None:
    raw_shots = [{}] + [
        {
            "label": f"第 {index} 段",
            "duration": 60 if index == 1 else 8,
            "lyrics": f"第 {index} 句原创歌词",
            "video_prompt": f"第 {index} 段完整视频提示词",
            "ignored": True,
        }
        for index in range(1, 14)
    ]
    actions = _sanitize_actions(
        [
            {
                "type": "create_workflow",
                "name": "一分钟原创歌曲",
                "image_prompt": "小狗站在舞台上",
                "video_prompt": "小狗跟随节拍唱歌",
                "lyrics": "第一句原创歌词\n第二句原创歌词",
                "music_style": "原创中文流行放克，清晰人声",
                "shots": raw_shots,
                "params": {"duration": 60},
            }
        ],
        GRAPH,
    )

    action = actions[0]
    assert action["lyrics"] == "第一句原创歌词\n第二句原创歌词"
    assert action["music_style"] == "原创中文流行放克，清晰人声"
    assert action["params"]["duration"] == 10
    assert len(action["shots"]) == 12
    assert action["shots"][0] == {
        "label": "第 1 段",
        "duration": 10,
        "lyrics": "第 1 句原创歌词",
        "video_prompt": "第 1 段完整视频提示词",
    }
    assert all(1 <= shot["duration"] <= 10 for shot in action["shots"])


def test_sanitize_actions_rejects_unknown_nodes_and_types() -> None:
    actions = _sanitize_actions(
        [
            {
                "type": "connect_sequence",
                "node_ids": ["prompt-1", "missing", "image-1"],
            },
            {"type": "update_node", "node_id": "missing", "data": {"prompt": "x"}},
            {"type": "add_node", "node_type": "group"},
            {"type": "generate", "target_node_id": "missing"},
            {"type": "select_node", "node_id": "video-1"},
        ],
        GRAPH,
    )

    assert actions == [
        {"type": "connect_sequence", "node_ids": ["prompt-1", "image-1"]},
        {"type": "select_node", "node_id": "video-1"},
    ]


@pytest.mark.asyncio
async def test_canvas_agent_reply_normalizes_model_workflow(monkeypatch) -> None:
    model_action = {
        "type": "create_workflow",
        "name": "小狗唱歌",
        "image_prompt": "小狗站在舞台中央",
        "video_prompt": "小狗跟随音乐表演",
        "lyrics": "第一句原创歌词",
        "music_style": "原创中文流行",
        "shots": [
            {
                "label": f"模型第 {index} 段",
                "duration": 10,
                "lyrics": f"第 {index} 句歌词",
                "video_prompt": f"第 {index} 段画面细节",
            }
            for index in range(1, 9)
        ],
        "params": {"duration": 10},
    }

    async def fake_resolve(*args, **kwargs):
        return SimpleNamespace(provider_key="test", upstream_model="test")

    async def fake_chat(*args, **kwargs):
        return SimpleNamespace(
            text=json.dumps(
                {
                    "reply": "已规划6段60秒",
                    "actions": [model_action],
                },
                ensure_ascii=False,
            )
        )

    monkeypatch.setattr(canvas_agent, "resolve", fake_resolve)
    monkeypatch.setattr(canvas_agent, "get_ark_client", lambda provider: SimpleNamespace(enabled=True))
    monkeypatch.setattr(canvas_agent, "ark_chat", fake_chat)

    result = await canvas_agent.canvas_agent_reply(
        None,
        graph=GRAPH,
        message="做一个狗唱歌的，1分钟",
        selected_node_ids=[],
        model_str="test",
    )

    assert result["reply"] == "已创建 6 段，共 60 秒。"
    shots = result["actions"][0]["shots"]
    assert len(shots) == 6
    assert sum(shot["duration"] for shot in shots) == 60


@pytest.mark.asyncio
async def test_explicit_generation_runs_new_workflow_in_same_agent_turn(monkeypatch) -> None:
    model_action = {
        "type": "create_workflow",
        "name": "雨夜剑客",
        "image_prompt": "雨夜中的青衫剑客站在古城墙下",
        "video_prompt": "剑客抬眼看向镜头，雨水划过剑锋，镜头缓慢推进",
        "params": {"ratio": "9:16", "duration": 5},
    }

    async def fake_resolve(*args, **kwargs):
        return SimpleNamespace(provider_key="test", upstream_model="test")

    async def fake_chat(*args, **kwargs):
        return SimpleNamespace(
            text=json.dumps(
                {"reply": "镜头已经搭好。", "actions": [model_action]},
                ensure_ascii=False,
            )
        )

    monkeypatch.setattr(canvas_agent, "resolve", fake_resolve)
    monkeypatch.setattr(
        canvas_agent, "get_ark_client", lambda provider: SimpleNamespace(enabled=True)
    )
    monkeypatch.setattr(canvas_agent, "ark_chat", fake_chat)

    result = await canvas_agent.canvas_agent_reply(
        None,
        graph=GRAPH,
        message="按这个想法直接做一段，一键做出来",
        selected_node_ids=[],
        model_str="test",
    )

    assert [action["type"] for action in result["actions"]] == [
        "create_workflow",
        "generate",
    ]
    assert result["actions"][-1]["target_node_id"] == ""


@pytest.mark.asyncio
async def test_canvas_design_without_run_words_does_not_auto_generate(monkeypatch) -> None:
    async def fake_resolve(*args, **kwargs):
        return SimpleNamespace(provider_key="test", upstream_model="test")

    async def fake_chat(*args, **kwargs):
        return SimpleNamespace(
            text=json.dumps(
                {
                    "reply": "已整理画布。",
                    "actions": [{"type": "layout", "mode": "compact"}],
                },
                ensure_ascii=False,
            )
        )

    monkeypatch.setattr(canvas_agent, "resolve", fake_resolve)
    monkeypatch.setattr(
        canvas_agent, "get_ark_client", lambda provider: SimpleNamespace(enabled=True)
    )
    monkeypatch.setattr(canvas_agent, "ark_chat", fake_chat)

    result = await canvas_agent.canvas_agent_reply(
        None,
        graph=GRAPH,
        message="只设计画布，整理布局并连好线",
        selected_node_ids=[],
        model_str="test",
    )

    assert [action["type"] for action in result["actions"]] == ["layout"]
