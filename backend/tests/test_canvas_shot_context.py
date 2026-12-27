from types import SimpleNamespace

import pytest

from app.services.canvas_agent import _sanitize_actions
from app.services.canvas_graph import _signature_payload, build_preview, graph_signatures, starter_graph
from app.services.canvas_runtime import (
    _speaker_audio_reference,
    _tail_audio_allowed,
    _tail_frame_allowed,
    _tail_frame_asset_ids,
)
from app.services.tasks.handlers.video import shot_context_rules


def _two_shot_graph(
    *,
    first_params: dict,
    second_params: dict,
    role: str = "tail_frame",
) -> dict:
    graph = starter_graph()
    graph["nodes"][2]["data"]["params"].update(first_params)
    graph["nodes"].extend(
        [
            {
                "id": "video-2",
                "type": "video_generation",
                "position": {"x": 900, "y": 120},
                "data": {
                    "label": "视频 2",
                    "params": {"duration": 5, **second_params},
                },
            },
            {
                "id": "output-2",
                "type": "output",
                "position": {"x": 1250, "y": 120},
                "data": {"label": "输出 2"},
            },
        ]
    )
    graph["edges"].extend(
        [
            {
                "id": "e-tail",
                "source": "video-1",
                "target": "video-2",
                "role": role,
            },
            {
                "id": "e-output-2",
                "source": "video-2",
                "target": "output-2",
            },
        ]
    )
    return graph


def test_direct_script_drives_cut_but_does_not_leak_older_scene_cast_to_an_explicit_new_location():
    from app.services.canvas_graph import graph_for_execution

    graph = _two_shot_graph(first_params={}, second_params={})
    graph["nodes"][2]["data"]["prompt"] = "场景：车厢\n角色：林默"
    graph["nodes"][-2]["data"]["prompt"] = "场景：@站台\n空镜。"
    graph["nodes"].append({"id": "old", "type": "prompt", "data": {"prompt": "场景（train）：车厢\n时段：夜\n角色：林默"}})
    graph["edges"].append({"id": "script", "source": "old", "target": "video-2"})
    params = graph_for_execution(graph)["nodes"][4]["data"]["params"]
    assert params == {"scene": "站台", "duration": 5}
    assert graph["nodes"][4]["data"]["params"] == {"duration": 5}
    preview = build_preview(graph, target_node_id="video-2", all_nodes=False)
    assert [e["node_id"] for e in preview["entries"]] == ["old", "video-2"]
    assert preview["signatures"] == graph_signatures(graph)


def test_same_key_still_cuts_from_day_art_to_an_explicit_night_shot():
    graph = _two_shot_graph(first_params={"scene_key": "stop", "scene": "候车亭·日景"},
                            second_params={"scene_key": "stop", "scene": "候车亭", "scene_time": "夜晚"})
    assert not _tail_frame_allowed(graph, "video-2")
    graph["nodes"][-2]["data"]["params"]["scene_time"] = "白天"
    assert _tail_frame_allowed(graph, "video-2")


def test_same_scene_can_continue_with_tail_frame() -> None:
    graph = _two_shot_graph(
        first_params={"scene_key": "inn", "speaker": "林一"},
        second_params={"scene_key": "inn", "speaker": "苏念"},
    )
    rows = {
        "video-1": SimpleNamespace(asset_ids=["video-1"]),
        "video-2": SimpleNamespace(asset_ids=[]),
    }

    assert _tail_frame_allowed(graph, "video-2")
    assert _tail_frame_asset_ids(graph, "video-2", rows) == ["video-1"]


def test_new_scene_never_reuses_previous_tail_or_voice() -> None:
    graph = _two_shot_graph(
        first_params={"scene_key": "inn", "speaker": "林一"},
        second_params={"scene_key": "street", "speaker": "林一"},
    )
    rows = {
        "video-1": SimpleNamespace(asset_ids=["video-1"]),
        "video-2": SimpleNamespace(asset_ids=[]),
    }

    assert not _tail_frame_allowed(graph, "video-2")
    assert not _tail_audio_allowed(graph, "video-2")
    assert _tail_frame_asset_ids(graph, "video-2", rows) == []


@pytest.mark.parametrize("role", ["tail_frame", None])
@pytest.mark.parametrize("current", [{"scene": "车厢"}, {"characters": ["丙"]}, {"transition_type": "time_jump"}])
def test_single_cut_does_not_bill_previous_shot_but_composition_still_includes_it(role, current):
    graph = _two_shot_graph(first_params={"scene": "堂屋", "characters": ["甲", "乙"]}, second_params=current, role=role)
    single = build_preview(graph, target_node_id="video-2", all_nodes=False)
    assert [entry["node_id"] for entry in single["entries"]] == ["video-2"]
    assert single["estimated_credits"] == 10
    for target, all_nodes in [("output-2", False), ("video-2", True)]:
        full = build_preview(graph, target_node_id=target, all_nodes=all_nodes)
        assert {"image-1", "video-1", "video-2"} <= {entry["node_id"] for entry in full["entries"]}
    assert any(edge["id"] == "e-tail" for edge in graph["edges"])


@pytest.mark.parametrize("role,params", [
    ("source_video", {"scene": "车厢"}),
    ("reference", {"scene": "车厢"}),
    ("tail_frame", {"scene": "堂屋"}),
    ("tail_frame", {"scene": "堂屋", "continuity_reference": True}),
])
def test_single_shot_keeps_consumed_media_inputs(role, params):
    graph = _two_shot_graph(first_params={"scene": "堂屋"}, second_params=params, role=role)
    single = build_preview(graph, target_node_id="video-2", all_nodes=False)
    assert "video-1" in {entry["node_id"] for entry in single["entries"]}


def _finished_shots(graph):
    previous = {node: {"status": "succeeded", "input_signature": value, "asset_ids": [node]}
                for node, value in graph_signatures(graph).items()}
    previous["output-2"]["result"] = {"source_asset_ids": ["video-1", "video-2"]}
    return previous


@pytest.mark.parametrize("before,after", [
    ({"scene": "堂屋"}, {"scene": "车厢"}),
    ({"characters": ["林一", "苏晚"]}, {"characters": ["苏晚"]}),
    ({"scene_time": "白天"}, {"scene_time": "夜"}),
])
def test_edit_before_a_cut_only_reruns_the_changed_shot_and_final_composition(before, after):
    graph = _two_shot_graph(first_params=before, second_params=after)
    previous = _finished_shots(graph)
    assert build_preview(graph, target_node_id="output-2", previous=previous, all_nodes=False)["rerun_count"] == 0
    graph["nodes"][2]["data"]["prompt"] = "他回头。"
    single = build_preview(graph, target_node_id="video-2", previous=previous, all_nodes=False)
    assert single["estimated_credits"] == 0 and single["entries"][0]["action"] == "reuse"
    full = build_preview(graph, target_node_id="output-2", previous=previous, all_nodes=False)
    assert [e["node_id"] for e in full["entries"] if e["action"] == "run"] == ["video-1", "output-2"]
    forced = build_preview(graph, target_node_id="video-2", previous=previous, all_nodes=False, force_target=True)
    assert forced["entries"][0]["action"] == "run"
    graph["nodes"][2]["data"]["params"].update(after)
    joined = build_preview(graph, target_node_id="video-2", previous=previous, all_nodes=False)
    assert joined["entries"][-1]["action"] == "run"


def test_cut_accepts_an_unchanged_legacy_take_but_missing_previous_film_still_requires_new_composition(monkeypatch):
    graph = _two_shot_graph(first_params={"scene": "站台"}, second_params={"scene": "车上"})
    with monkeypatch.context() as patch:
        patch.setattr("app.services.canvas_graph.shot_cut_reason", lambda *_: "")
        previous = _finished_shots(graph)
    signature = graph_signatures(graph)["video-2"]
    assert previous["video-2"]["input_signature"] != signature
    preview = build_preview(graph, target_node_id="output-2", previous=previous, all_nodes=False)
    assert preview["rerun_count"] == 0
    assert next(e for e in preview["entries"] if e["node_id"] == "video-2")["signature"] == signature
    previous["video-1"]["status"] = "failed"
    retry = build_preview(graph, target_node_id="output-2", previous=previous, all_nodes=False)
    assert [e["node_id"] for e in retry["entries"] if e["action"] == "run"] == ["video-1", "output-2"]


def test_downstream_song_offset_depends_on_the_first_shot_but_never_changes_the_second_shots_cache():
    graph = _two_shot_graph(first_params={"scene": "站台"}, second_params={"scene": "车上"})
    independent = graph_signatures(graph)["video-2"]
    graph["nodes"].append({"id": "song", "type": "project_asset", "data": {"asset_kind": "audio"}})
    graph["nodes"].append({"id": "video-3", "type": "video_generation", "data": {}})
    graph["edges"].append({"id": "follow", "source": "video-2", "target": "video-3"})
    graph["edges"].append({"id": "music", "source": "song", "target": "video-3"})
    start = graph_signatures(graph)
    assert start["video-2"] == independent
    graph["nodes"][2]["data"]["params"]["duration"] = 8
    changed = graph_signatures(graph)
    assert changed["video-2"] == independent
    assert changed["video-3"] != start["video-3"]


def test_a_change_of_take_before_a_cut_does_not_reuse_an_old_mix_or_shift_an_audio_track():
    graph = _two_shot_graph(first_params={"scene": "站台"}, second_params={"scene": "车上"})
    previous = _finished_shots(graph)
    previous["video-1"]["asset_ids"] = ["new"]
    full = build_preview(graph, target_node_id="output-2", previous=previous, all_nodes=False)
    assert [e["node_id"] for e in full["entries"] if e["action"] == "run"] == ["output-2"]
    graph["nodes"].append({"id": "song", "type": "project_asset", "data": {"asset_kind": "audio"}})
    graph["edges"].append({"id": "music", "source": "song", "target": "video-2"})
    signature = graph_signatures(graph)["video-2"]
    graph["nodes"][2]["data"]["params"]["duration"] = 10
    assert graph_signatures(graph)["video-2"] != signature


@pytest.mark.parametrize("node_id", ["video-1", "video-2"])
def test_preview_rejects_invalid_settings_before_testing_previous_shot(node_id):
    graph = _two_shot_graph(first_params={}, second_params={})
    node = next(node for node in graph["nodes"] if node["id"] == node_id)
    node["data"]["params"] = ["旧版错误数据"]
    with pytest.raises(ValueError, match="设置格式不正确"):
        build_preview(graph, target_node_id="video-2", all_nodes=False)


def test_two_shot_to_a_single_never_starts_with_the_other_person_still_in_frame():
    graph = _two_shot_graph(first_params={"characters": ["林一", "苏晚"]}, second_params={"characters": ["@苏晚"]})
    assert not _tail_frame_allowed(graph, "video-2")
    assert build_preview(graph, target_node_id="video-2", all_nodes=False)["estimated_credits"] == 10
    # 明确选择了只参考上镜时不锁首帧，保留同一人的衣着、位置等参考。
    graph["nodes"][-2]["data"]["params"]["continuity_reference"] = True
    assert _tail_frame_allowed(graph, "video-2")


def test_new_actor_may_enter_after_the_opening_frame():
    graph = _two_shot_graph(first_params={"characters": ["苏晚"]}, second_params={"characters": ["苏晚", "林一"]})
    assert _tail_frame_allowed(graph, "video-2")


def test_empty_cutaway_uses_only_the_room_and_props_without_a_person_named_none():
    graph = _two_shot_graph(first_params={}, second_params={"characters": ["无"], "continuity_reference": True})
    assert not _tail_frame_allowed(graph, "video-2")
    rules = shot_context_rules(characters=["无"], scene="车厢", props=["手表"], audio_mode="voiceover",
                               dialogue="天气晴了。")
    assert "空镜" in rules and "每人只出现一次" not in rules
    assert "手表" in rules and "天气晴了。" in rules


def test_scene_change_flag_breaks_continuity_even_with_same_key() -> None:
    graph = _two_shot_graph(
        first_params={"scene_key": "inn", "speaker": "林一"},
        second_params={
            "scene_key": "inn",
            "speaker": "林一",
            "scene_change": True,
        },
    )

    assert not _tail_frame_allowed(graph, "video-2")


@pytest.mark.parametrize("prior_script,extra,allowed", [
    ("林一：等车呢。", {}, True),
    ("林一（内心）：就是这趟车。", {}, True),
    ("苏念：早上好。", {}, False),
    ("林一：等等我。\n苏念：快一点。", {}, False),
    ("林一：到了。\n火车广播：前方到站。", {}, False),
    ("站台广播（系统播报）：请勿越过黄线。", {}, False),
    ("", {"dialogue": "苏念：稍等一下。"}, False),
    ("", {"audio_mode": "singing"}, False),
    ("<d>[Chinese]我们走吧。</d>", {}, False),
])
def test_previous_voice_must_match_the_actual_script(prior_script, extra, allowed):
    graph = _two_shot_graph(
        first_params={"speaker": "林一", "characters": ["林一", "苏念"], **extra},
        second_params={"speaker": "林一", "audio_mode": "dialogue", "dialogue": "往这边走。"},
    )
    graph["nodes"][0]["data"]["prompt"] = prior_script
    assert _tail_frame_allowed(graph, "video-2")
    assert _tail_audio_allowed(graph, "video-2") is allowed


def test_multiple_tail_sources_cannot_assign_one_voice():
    graph = _two_shot_graph(first_params={"speaker": "林一"}, second_params={"speaker": "林一"})
    graph["nodes"].append({"id": "other", "type": "video_generation", "data": {"params": {"speaker": "林一"}}})
    graph["edges"].append({"id": "extra", "source": "other", "target": "video-2", "role": "tail_frame"})
    assert not _tail_audio_allowed(graph, "video-2")


def test_speaker_change_keeps_picture_continuity_but_not_voice_reference() -> None:
    graph = _two_shot_graph(
        first_params={"scene_key": "inn", "speaker": "林一"},
        second_params={"scene_key": "inn", "speaker": "苏念"},
    )

    assert _tail_frame_allowed(graph, "video-2")
    assert not _tail_audio_allowed(graph, "video-2")


@pytest.mark.parametrize("prior,current,carry", [
    ({"scene": "土屋堂屋"}, {"scene": "火车硬座车厢"}, False),
    ({"scene_key": "room", "scene_name": "堂屋"}, {"scene": "车站"}, False),
    ({"scene": " @堂屋 "}, {"scene_name": "堂屋"}, True),
    ({"scene_key": "inn", "scene": "门口"}, {"scene_key": "inn", "scene": "柜台"}, True),
    ({"scene_key": "内景", "scene": "卧室"}, {"scene_key": "内景", "scene": "车厢"}, False),
    ({"scene_key": "EXT.", "scene": "楼顶"}, {"scene_key": "EXT.", "scene": "树林"}, False),
    ({"scene_key": "inn", "scene_time": "日"}, {"scene_key": "inn", "scene_time": "夜"}, False),
    ({"scene": "月台", "scene_time": "日"}, {"scene": "月台", "scene_time": "白天"}, True),
    ({"scene": "月台·夜"}, {"scene": "月台", "scene_time": "夜晚"}, True),
    ({"scene": "月台", "scene_time": "晚上"}, {"scene": "月台", "scene_time": "夜里"}, True),
    ({"scene": "月台", "scene_time": "夜"}, {"scene": "月台", "scene_time": "深夜"}, False),
    ({"scene": "月台·夜"}, {"scene": "月台", "scene_time": "日"}, False),
    ({"scene_key": "inn"}, {"scene_key": "inn", "transition_type": "time_jump"}, False),
    ({"characters": ["甲", "乙"]}, {"characters": ["丙"]}, False),
    ({"characters": ["甲", "@乙"]}, {"characters": ["乙", "丙"]}, True),
    ({"characters": ["甲"]}, {}, True),
])
def test_tail_uses_known_place_time_and_visible_cast(prior, current, carry):
    graph = _two_shot_graph(first_params=prior, second_params={**current, "continuity_reference": True})
    assert _tail_frame_allowed(graph, "video-2") is carry
    if not carry:
        assert not _tail_audio_allowed(graph, "video-2")
        assert not _tail_frame_asset_ids(graph, "video-2", {"video-1": SimpleNamespace(asset_ids=["old"])})


@pytest.mark.parametrize("prior,current,allowed", [
    ({"speaker": "林一"}, {"audio_mode": "voiceover"}, False),
    ({"speaker": "林一"}, {"audio_mode": "silent", "speaker": "林一"}, False),
    ({"audio_mode": "silent", "speaker": "林一"}, {"speaker": "林一"}, False),
    ({}, {"speaker": "林一"}, False),
    ({"speaker": "林一"}, {"audio_mode": "voiceover", "speaker": "林一"}, True),
    ({"audio_mode": "singing"}, {"audio_mode": "singing"}, True),
])
def test_only_inherit_a_compatible_voice(prior, current, allowed):
    graph = _two_shot_graph(first_params=prior, second_params=current)
    assert _tail_frame_allowed(graph, "video-2")
    assert _tail_audio_allowed(graph, "video-2") is allowed


def test_tail_video_signature_has_continuity_implementation_version() -> None:
    graph = _two_shot_graph(
        first_params={"scene_key": "inn"},
        second_params={"scene_key": "inn"},
    )
    signatures = graph_signatures(graph)

    assert "implementation" not in _signature_payload(graph["nodes"][2])
    assert _signature_payload(
        graph["nodes"][4], has_tail_frame=True
    )["implementation"] == "continuity.v3"
    assert set(signatures) == {
        "prompt-1",
        "image-1",
        "video-1",
        "video-2",
        "output-1",
        "output-2",
    }


def test_singing_video_signature_invalidates_without_tail_frame() -> None:
    graph = starter_graph()
    first_video = next(
        node for node in graph["nodes"] if node["id"] == "video-1"
    )
    first_video["data"]["params"]["audio_mode"] = "singing"

    assert _signature_payload(first_video)["implementation"] == "singing.v3"
    assert (
        _signature_payload(first_video, has_tail_frame=True)["implementation"]
        == "singing.v3+continuity.v3"
    )


def test_sanitize_keeps_structured_multicharacter_shot_fields() -> None:
    actions = _sanitize_actions(
        [
            {
                "type": "create_workflow",
                "name": "客栈对话",
                "image_prompt": "雨夜客栈门口，林一和苏念面对面",
                "video_prompt": "两人在门口对话",
                "params": {"duration": 5},
                "shots": [
                    {
                        "label": "第 1 段",
                        "duration": 5,
                        "lyrics": "",
                        "video_prompt": "林一开口，苏念闭口",
                        "scene_key": "inn-door",
                        "scene": "雨夜客栈门口",
                        "characters": ["林一", "苏念"],
                        "speaker": "林一",
                        "dialogue": "先别进去。",
                        "props": ["油纸伞"],
                        "scene_change": True,
                        "continuity_notes": "苏念收伞，林一停在门外",
                    }
                ],
            }
        ],
        starter_graph(),
    )

    shot = actions[0]["shots"][0]
    assert shot["speaker"] == "林一"
    assert shot["characters"] == ["林一", "苏念"]
    assert shot["scene_key"] == "inn-door"
    assert shot["props"] == ["油纸伞"]
    assert shot["scene_change"] is True
    assert actions[0]["params"]["generate_audio"] is True


@pytest.mark.parametrize("shot_input", [
    {"video_prompt": "车厢内，女孩望向窗外。", "speaker": "女孩（OS）", "dialogue": "怎么回事？"},
    {"video_prompt": "车厢内，女孩望向窗外。\n@女孩（心声）：怎么回事？"},
    {"video_prompt": "女孩（OS）：怎么回事？", "speaker": "林一"},
])
def test_agent_keeps_the_voice_owner_when_correcting_inner_speech(shot_input):
    actions = _sanitize_actions([{
        "type": "create_workflow", "name": "车厢", "params": {},
        "image_prompt": "列车车厢", "video_prompt": "女孩望向窗外。",
        "shots": [{"audio_mode": "dialogue", **shot_input}],
    }], starter_graph())
    shot = actions[0]["shots"][0]
    assert shot["speaker"] == "女孩"
    assert shot["audio_mode"] == "voiceover"
    assert shot["dialogue"] == "怎么回事？"
    assert actions[0]["params"]["generate_audio"] is True


def test_agent_preserves_multi_person_script_without_pinning_a_previous_speaker():
    script = "林一（OS）：糟了！\n女孩：是你吗？\n林一：没事。"
    action, = _sanitize_actions([{
        "type": "create_workflow", "name": "列车", "params": {},
        "image_prompt": "列车车厢", "video_prompt": "女孩望向窗外。",
        "shots": [{"video_prompt": script, "speaker": "路人"}],
    }], starter_graph())
    assert action["params"]["generate_audio"] is True
    assert not action["shots"][0].get("speaker")
    assert action["shots"][0]["video_prompt"] == script


def test_video_prompt_names_one_speaker_and_locks_other_characters() -> None:
    rules = shot_context_rules(
        scene_key="inn-door",
        scene="雨夜客栈门口",
        characters=["林一", "苏念"],
        speaker="林一",
        dialogue="先别进去。",
        props=["油纸伞"],
        scene_change=False,
        continuity_notes="苏念收起伞，林一保持站在门外",
    )

    assert "本镜唯一主说话人：林一" in rules
    assert "苏念" in rules
    assert "其他在场角色闭口、无声" in rules
    assert "本镜台词（只由林一说）：先别进去。" in rules
    assert "油纸伞" in rules
    assert "同场" in rules


@pytest.mark.asyncio
async def test_speaker_uses_that_characters_own_voice_sample(
    monkeypatch, tmp_path
) -> None:
    voice_root = tmp_path / "backend" / "static"
    sample = tmp_path / "frontend" / "public" / "voice_samples" / "male_young.mp3"
    sample.parent.mkdir(parents=True)
    sample.write_bytes(b"ID3")
    monkeypatch.setattr(
        "app.services.canvas_runtime.storage.static_root",
        lambda: voice_root,
    )
    monkeypatch.setattr(
        "app.services.canvas_runtime.storage.voice_sample_data_url",
        lambda path, *, seconds, start_seconds: (
            "data:audio/mpeg;base64,AAAA"
            if path == sample
            else None
        ),
    )
    asset = SimpleNamespace(audio_url=None, voice_key="male_young")

    async def execute(_query):
        return SimpleNamespace(
            scalars=lambda: SimpleNamespace(first=lambda: asset)
        )

    session = SimpleNamespace(
        execute=execute
    )

    result = await _speaker_audio_reference(session, "project-1", "林一")

    assert result == "data:audio/mpeg;base64,AAAA"
