from types import SimpleNamespace

import pytest

from app.services.canvas_agent import _sanitize_actions
from app.services.canvas_graph import _signature_payload, graph_signatures, starter_graph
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


def test_speaker_change_keeps_picture_continuity_but_not_voice_reference() -> None:
    graph = _two_shot_graph(
        first_params={"scene_key": "inn", "speaker": "林一"},
        second_params={"scene_key": "inn", "speaker": "苏念"},
    )

    assert _tail_frame_allowed(graph, "video-2")
    assert not _tail_audio_allowed(graph, "video-2")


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
