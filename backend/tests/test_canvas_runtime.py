from datetime import datetime, timedelta, timezone
import subprocess
import shutil
from types import SimpleNamespace

import pytest
from PIL import Image

from app.config import get_settings
from app.services import storage

from app.services.canvas_graph import (
    _estimate_output_seconds,
    _signature_payload,
    build_preview,
    choose_output,
    estimate_node,
    graph_signatures,
    starter_graph,
    validate_graph,
)
from app.services.canvas_runtime import (
    _audio_start_seconds,
    _claim_node_for_start,
    _direct_asset_ids_by_type,
    _resolved_video_lyrics,
    create_run,
    latest_successful_nodes,
    _ordered_upstream_assets,
    _direct_audio_parent_nodes,
    _selected_topological_order,
    _start_runnable_nodes,
    _tail_frame_asset_ids,
    _video_continuity_urls,
    _video_image_role,
    task_result_version,
)
from app.services.tasks.handlers._shared import upstream_render_progress
from app.services.tasks.handlers.video import VideoGenerate, _elapsed_seconds
from app.models import Project, ProjectAsset, User
from app.schemas import ProjectCanvasIn


@pytest.mark.asyncio
async def test_run_materializes_the_exact_cached_version_accepted_for_reuse(monkeypatch):
    graph = {"nodes": [{"id": "shot", "type": "video_generation", "data": {"prompt": "列车出站。"}}], "edges": []}
    signature = graph_signatures(graph)["shot"]
    reads, rows = [], []

    async def previous(*_args):
        reads.append(True)
        version = "selected" if len(reads) == 1 else "newer"
        return {"shot": {"status": "succeeded", "input_signature": signature,
                         "asset_ids": [version], "result_version": version}}

    class Session:
        def add(self, row):
            rows.append(row)

        async def flush(self):
            pass

    monkeypatch.setattr("app.services.canvas_runtime.latest_successful_nodes", previous)
    run = await create_run(Session(), user=SimpleNamespace(id="user"), project=SimpleNamespace(id="project"),
                           graph=graph, revision=1, target_node_id="shot", all_nodes=False)
    assert run.summary_json["reuse_count"] == 1
    assert rows[-1].status == "reused"
    assert rows[-1].asset_ids == ["selected"]
    assert rows[-1].result_version == "selected"
    assert len(reads) == 1


def test_task_result_version_fits_database_column() -> None:
    task = SimpleNamespace(id="48338a28-237a-473a-8b43-d7265a25638f")

    assert task_result_version(task) == task.id
    assert len(task_result_version(task)) <= 64


def test_video_segment_lyrics_are_not_replaced_by_the_full_song() -> None:
    assert _resolved_video_lyrics(
        {"lyrics": "第一句\n第二句"},
        [{"lyrics": "整首歌的第一句\n整首歌的第二句\n整首歌的第三句"}],
        {"lyrics": "整首歌"},
    ) == "第一句\n第二句"


def test_node_generation_does_not_require_output_connection() -> None:
    graph = starter_graph()
    graph["edges"] = [
        edge for edge in graph["edges"] if edge["target"] == "image-1"
    ]

    assert choose_output(graph, "image-1") == "image-1"
    preview = build_preview(
        graph,
        target_node_id="image-1",
        all_nodes=False,
    )

    assert preview["target_node_id"] == "image-1"
    assert [entry["node_id"] for entry in preview["entries"]] == [
        "prompt-1",
        "image-1",
    ]
    assert preview["rerun_count"] == 1


def test_force_target_reruns_only_the_selected_node() -> None:
    graph = starter_graph()
    signatures = graph_signatures(graph)
    previous = {
        "prompt-1": {
            "status": "succeeded",
            "input_signature": signatures["prompt-1"],
            "result_json": {"prompt": "雨夜舞台"},
        },
        "image-1": {
            "status": "succeeded",
            "input_signature": signatures["image-1"],
            "asset_ids": ["image-asset"],
        },
    }

    preview = build_preview(
        graph,
        target_node_id="image-1",
        all_nodes=False,
        previous=previous,
        force_target=True,
    )
    actions = {entry["node_id"]: entry["action"] for entry in preview["entries"]}

    assert actions["prompt-1"] == "pass"
    assert actions["image-1"] == "run"
    assert preview["reuse_count"] == 0
    assert preview["rerun_count"] == 1


def test_audio_node_runs_from_prompt_without_comfyui_output() -> None:
    graph = {
        "nodes": [
            {
                "id": "prompt-audio",
                "type": "prompt",
                "position": {"x": 0, "y": 0},
                "data": {"prompt": "中国风主题曲"},
            },
            {
                "id": "audio-1",
                "type": "audio_generation",
                "position": {"x": 360, "y": 0},
                "data": {
                    "label": "主题曲",
                    "params": {
                        "duration": 30,
                        "instrumental": False,
                        "language": "zh",
                        "lyrics": "山风吹过长夜",
                    },
                },
            },
        ],
        "edges": [
            {
                "id": "e-prompt-audio",
                "source": "prompt-audio",
                "target": "audio-1",
            }
        ],
        "viewport": {"x": 0, "y": 0, "zoom": 1},
    }

    validate_graph(graph)
    preview = build_preview(
        graph,
        target_node_id="audio-1",
        all_nodes=False,
    )

    assert preview["target_node_id"] == "audio-1"
    assert preview["rerun_count"] == 1
    assert preview["estimated_credits"] == 0
    assert preview["estimated_seconds"] > 0
    assert preview["cloud_tasks"] == 1


def test_output_preview_estimate_scales_with_source_clips() -> None:
    graph = {
        "nodes": [
            {
                "id": "video-a",
                "type": "video_generation",
                "position": {"x": 0, "y": 0},
                "data": {"params": {"duration": 10}},
            },
            {
                "id": "video-b",
                "type": "video_generation",
                "position": {"x": 300, "y": 0},
                "data": {"params": {"duration": 20}},
            },
            {
                "id": "output-1",
                "type": "output",
                "position": {"x": 600, "y": 0},
                "data": {},
            },
        ],
        "edges": [
            {"id": "e-a", "source": "video-a", "target": "output-1"},
            {"id": "e-b", "source": "video-b", "target": "output-1"},
        ],
        "viewport": {"x": 0, "y": 0, "zoom": 1},
    }

    assert _estimate_output_seconds(graph, "output-1") == 5


def test_comfyui_engine_is_estimated_on_generation_nodes() -> None:
    image_credits, image_seconds = estimate_node(
        {
            "type": "image_generation",
            "data": {"execution_engine": "comfyui", "connection_pool": "local"},
        }
    )
    video_credits, video_seconds = estimate_node(
        {
            "type": "video_generation",
            "data": {"execution_engine": "comfyui", "connection_pool": "remote"},
        }
    )

    assert image_credits == 0
    assert image_seconds > 0
    assert video_credits == 2
    assert video_seconds > image_seconds


def test_one_click_generation_still_defaults_to_output() -> None:
    assert choose_output(starter_graph()) == "output-1"


def test_output_generation_includes_every_video_segment() -> None:
    graph = starter_graph()
    graph["nodes"][2]["data"]["params"]["duration"] = 10
    previous_node = "video-1"
    for index in range(2, 7):
        node_id = f"video-{index}"
        graph["nodes"].insert(
            -1,
            {
                "id": node_id,
                "type": "video_generation",
                "position": {"x": 800 + (index - 1) * 340, "y": 170},
                "data": {
                    "label": f"视频 {index}",
                    "params": {"duration": 10, "resolution": "720p"},
                },
            },
        )
        graph["edges"].insert(
            -1,
            {
                "id": f"e-video-{index}",
                "source": previous_node,
                "target": node_id,
            },
        )
        previous_node = node_id
    output_edge = graph["edges"].pop()
    output_edge["source"] = previous_node
    graph["edges"].append(output_edge)

    preview = build_preview(
        graph,
        target_node_id="output-1",
        all_nodes=False,
    )

    video_entries = [
        entry
        for entry in preview["entries"]
        if entry["node_type"] == "video_generation"
    ]
    assert len(video_entries) == 6
    assert all(entry["action"] == "run" for entry in video_entries)
    assert preview["rerun_count"] == 8


def test_output_assets_follow_canvas_order() -> None:
    graph = starter_graph()
    graph["nodes"][2]["data"]["params"]["duration"] = 10
    previous_node = "video-1"
    for index in range(2, 7):
        node_id = f"video-{index}"
        graph["nodes"].insert(
            -1,
            {
                "id": node_id,
                "type": "video_generation",
                "position": {"x": 800 + (index - 1) * 340, "y": 170},
                "data": {"label": f"视频 {index}", "params": {"duration": 10}},
            },
        )
        graph["edges"].insert(
            -1,
            {
                "id": f"e-video-{index}",
                "source": previous_node,
                "target": node_id,
            },
        )
        previous_node = node_id
    output_edge = graph["edges"].pop()
    output_edge["source"] = previous_node
    graph["edges"].append(output_edge)
    rows = {
        f"video-{index}": SimpleNamespace(asset_ids=[f"asset-{index}"])
        for index in range(1, 7)
    }

    assert _ordered_upstream_assets(graph, "output-1", rows) == [
        f"asset-{index}" for index in range(1, 7)
    ]


def test_output_assets_follow_direct_edge_order() -> None:
    graph = {
        "nodes": [
            {
                "id": "video-a",
                "type": "video_generation",
                "position": {"x": 0, "y": 0},
                "data": {},
            },
            {
                "id": "video-b",
                "type": "video_generation",
                "position": {"x": 0, "y": 200},
                "data": {},
            },
            {
                "id": "output-1",
                "type": "output",
                "position": {"x": 400, "y": 0},
                "data": {},
            },
        ],
        "edges": [
            {
                "id": "e-output-b",
                "source": "video-b",
                "target": "output-1",
            },
            {
                "id": "e-output-a",
                "source": "video-a",
                "target": "output-1",
            },
        ],
    }
    rows = {
        "video-a": SimpleNamespace(asset_ids=["asset-a"]),
        "video-b": SimpleNamespace(asset_ids=["asset-b"]),
    }

    assert _ordered_upstream_assets(graph, "output-1", rows) == [
        "asset-b",
        "asset-a",
    ]


def test_output_signature_invalidates_legacy_passive_cache() -> None:
    graph = starter_graph()
    assert _signature_payload(graph["nodes"][-1])["implementation"] == "compose.v2"


def test_output_reuses_only_when_source_video_ids_still_match() -> None:
    graph = starter_graph()
    signatures = graph_signatures(graph)
    previous = {
        "prompt-1": {
            "status": "reused",
            "input_signature": signatures["prompt-1"],
            "asset_ids": [],
        },
        "image-1": {
            "status": "reused",
            "input_signature": signatures["image-1"],
            "asset_ids": ["image-asset"],
        },
        "video-1": {
            "status": "reused",
            "input_signature": signatures["video-1"],
            "asset_ids": ["video-new"],
        },
        "output-1": {
            "status": "reused",
            "input_signature": signatures["output-1"],
            "asset_ids": ["output-old"],
            "result": {"source_asset_ids": ["video-old"]},
        },
    }

    preview = build_preview(
        graph,
        target_node_id="output-1",
        all_nodes=False,
        previous=previous,
    )

    output = next(
        entry for entry in preview["entries"] if entry["node_id"] == "output-1"
    )
    assert output["action"] == "run"


def test_display_only_media_fields_do_not_change_signatures() -> None:
    graph = starter_graph()
    before = graph_signatures(graph)
    graph["nodes"][1]["data"].update(
        {
            "mediaPrompt": "A cached result prompt that is only displayed in the canvas",
            "previewUrl": "/assets/preview.png",
            "preview_url": "/assets/preview.png",
            "outputUrl": "/assets/output.mp4",
            "output_url": "/assets/output.mp4",
            "audioUrl": "/assets/output.mp3",
            "audio_url": "/assets/output.mp3",
        }
    )

    assert graph_signatures(graph) == before


def test_previously_reused_node_stays_reusable() -> None:
    graph = starter_graph()
    signatures = graph_signatures(graph)

    preview = build_preview(
        graph,
        target_node_id="output-1",
        all_nodes=False,
        previous={
            "image-1": {
                "status": "reused",
                "input_signature": signatures["image-1"],
                "asset_ids": ["image-asset"],
            }
        },
    )

    image = next(entry for entry in preview["entries"] if entry["node_id"] == "image-1")
    assert image["action"] == "reuse"


def test_downstream_reruns_when_any_upstream_reruns() -> None:
    graph = starter_graph()
    signatures = graph_signatures(graph)

    preview = build_preview(
        graph,
        target_node_id="output-1",
        all_nodes=False,
        previous={
            "image-1": {
                "status": "succeeded",
                "input_signature": signatures["image-1"],
                "asset_ids": [],
            },
            "video-1": {
                "status": "succeeded",
                "input_signature": signatures["video-1"],
                "asset_ids": ["video-asset"],
            },
            "output-1": {
                "status": "succeeded",
                "input_signature": signatures["output-1"],
                "asset_ids": ["output-asset"],
            },
        },
    )

    actions = {entry["node_id"]: entry["action"] for entry in preview["entries"]}
    assert actions["image-1"] == "run"
    assert actions["video-1"] == "run"
    assert actions["output-1"] == "run"


def test_changing_edge_role_invalidates_node_signature() -> None:
    graph = starter_graph()
    first = graph_signatures(graph)
    graph["edges"][0]["role"] = "reference"
    second = graph_signatures(graph)

    assert second["image-1"] != first["image-1"]


def test_video_cache_tracks_reference_order_but_not_card_positions():
    graph = starter_graph()
    for name in ("actor", "train"):
        graph["nodes"].append({
            "id": name, "position": {"x": 0, "y": 0}, "type": "project_asset",
            "data": {"asset_id": name, "asset_kind": "image"},
        })
        graph["edges"].append({"id": name, "source": name, "target": "video-1", "role": "reference"})
    before = graph_signatures(graph)
    graph["nodes"][-1]["position"]["x"] = 100
    assert graph_signatures(graph) == before
    graph["edges"][-2:] = reversed(graph["edges"][-2:])
    after = graph_signatures(graph)
    assert after["video-1"] != before["video-1"]
    assert after["output-1"] != before["output-1"]
    assert after["image-1"] == before["image-1"]


def test_canvas_accepts_singing_audio_edge_role() -> None:
    payload = ProjectCanvasIn(
        nodes=[
            {
                "id": "audio-1",
                "type": "audio_generation",
                "position": {"x": 0, "y": 0},
            },
            {
                "id": "video-1",
                "type": "video_generation",
                "position": {"x": 300, "y": 0},
            },
        ],
        edges=[
            {
                "id": "audio-video",
                "source": "audio-1",
                "target": "video-1",
                "role": "singing",
            }
        ],
    )

    assert payload.edges[0].role == "singing"


def test_singing_segments_use_cumulative_song_offsets() -> None:
    graph = starter_graph()
    graph["nodes"].append(
        {
            "id": "video-2",
            "type": "video_generation",
            "position": {"x": 900, "y": 120},
            "data": {"label": "视频 2", "params": {"duration": 8}},
        }
    )
    graph["edges"].append(
        {
            "id": "e-tail",
            "source": "video-1",
            "target": "video-2",
            "role": "tail_frame",
        }
    )
    graph["nodes"][2]["data"]["params"]["duration"] = 10

    assert _audio_start_seconds(graph, "video-1") == 0
    assert _audio_start_seconds(graph, "video-2") == 10

    graph["nodes"][-1]["data"]["params"]["audio_start_seconds"] = "6.5"
    assert _audio_start_seconds(graph, "video-2") == 6.5


@pytest.mark.asyncio
async def test_pending_node_can_only_be_claimed_once() -> None:
    row = SimpleNamespace(id="node-run-1", status="pending", task_id=None)

    class Result:
        def __init__(self, rowcount: int):
            self.rowcount = rowcount

    class Session:
        def __init__(self):
            self.claimed = False

        async def execute(self, _statement):
            if self.claimed:
                return Result(0)
            self.claimed = True
            return Result(1)

    session = Session()

    assert await _claim_node_for_start(session, row) is True
    assert row.status == "claiming"
    assert await _claim_node_for_start(session, row) is False


@pytest.mark.asyncio
async def test_latest_successful_nodes_drops_tiny_or_missing_video(
    monkeypatch, tmp_path
) -> None:
    good_path = tmp_path / "good.mp4"
    good_path.write_bytes(b"x" * (64 * 1024))
    tiny_path = tmp_path / "tiny.mp4"
    tiny_path.write_bytes(b"x" * 14681)

    def row(node_id: str, asset_id: str):
        return SimpleNamespace(
            id=f"run-node-{node_id}",
            run_id=f"run-{node_id}",
            node_id=node_id,
            node_type="video_generation",
            status="succeeded",
            input_signature=f"signature-{node_id}",
            result_version=f"version-{node_id}",
            task_id=None,
            blocking_reason=None,
            result_json={},
            asset_ids=[asset_id],
            credits_estimated=0,
            credits_spent=0,
            error=None,
            created_at=None,
            updated_at=None,
        )

    def asset(asset_id: str, path, size: int):
        return SimpleNamespace(
            id=asset_id,
            type="video",
            cdn_url=f"/static/{path.name}",
            url=f"/static/{path.name}",
            file_size_bytes=size,
            deleted_at=None,
        )

    rows = [row("good-video", "good-asset"), row("tiny-video", "tiny-asset")]
    assets = [
        asset("good-asset", good_path, good_path.stat().st_size),
        asset("tiny-asset", tiny_path, tiny_path.stat().st_size),
    ]

    class QueryResult:
        def __init__(self, values):
            self.values = values

        def scalars(self):
            return self

        def all(self):
            return self.values

    class Session:
        def __init__(self):
            self.results = [rows, assets]

        async def execute(self, _statement):
            return QueryResult(self.results.pop(0))

    monkeypatch.setattr(
        "app.services.canvas_runtime.storage.local_path",
        lambda url: tmp_path / url.rsplit("/", 1)[-1],
    )

    cached = await latest_successful_nodes(Session(), "user-1", "project-1")

    assert set(cached) == {"good-video"}


def test_video_estimate_matches_cloud_render_wait() -> None:
    _credits, seconds = estimate_node(
        {
            "type": "video_generation",
            "data": {"params": {"duration": 5}},
        }
    )

    assert seconds == 210


def test_render_progress_keeps_moving_when_upstream_stays_queued() -> None:
    status = SimpleNamespace(raw={"progress": 10})
    first, _ = upstream_render_progress(status, 2, base=20, step=6, current=28)
    later, _ = upstream_render_progress(status, 20, base=20, step=6, current=first)

    assert first > 28
    assert later > first
    assert later <= 95


def test_render_progress_does_not_show_95_while_upstream_is_pending() -> None:
    status = SimpleNamespace(status="pending", raw={"status": "pending", "progress": 0})

    progress, label = upstream_render_progress(
        status, 104, base=20, step=6, current=95
    )

    assert progress <= 35
    assert label == " 0%"


@pytest.mark.asyncio
async def test_video_poll_times_out_on_wall_clock_after_restart() -> None:
    started_at = datetime.now(timezone.utc) - timedelta(minutes=21)
    ctx = SimpleNamespace(
        task=SimpleNamespace(
            upstream_task_id="upstream-1",
            started_at=started_at,
            created_at=started_at,
            poll_count=1,
        )
    )

    outcome = await VideoGenerate()._poll(ctx)

    assert outcome.status == "failed"
    assert "超过 20 分钟" in (outcome.error or "")
    assert outcome.stage == "上游排队超时"


def test_video_poll_treats_naive_sqlite_timestamp_as_utc() -> None:
    now = datetime(2026, 10, 28, 1, 30, tzinfo=timezone.utc)
    started_at = datetime(2026, 10, 28, 1, 10)

    assert _elapsed_seconds(started_at, now) == pytest.approx(20 * 60)


def test_video_nodes_can_be_chained_for_tail_frame_continuation() -> None:
    graph = starter_graph()
    graph["nodes"].append(
        {
            "id": "video-2",
            "type": "video_generation",
            "position": {"x": 900, "y": 120},
            "data": {"label": "视频生成", "params": {"duration": 5}},
        }
    )
    graph["edges"].append(
        {
            "id": "e-tail",
            "source": "video-1",
            "target": "video-2",
        }
    )

    validate_graph(graph)


def test_video_node_can_create_a_following_image_branch() -> None:
    graph = starter_graph()
    graph["nodes"].append(
        {
            "id": "image-frame",
            "type": "image_generation",
            "position": {"x": 1180, "y": 480},
            "data": {"label": "截帧 0:03", "status": "succeeded"},
        }
    )
    graph["edges"].append(
        {
            "id": "e-video-frame",
            "source": "video-1",
            "target": "image-frame",
        }
    )

    validate_graph(graph)


def test_image_node_can_feed_a_following_image_node() -> None:
    graph = starter_graph()
    graph["nodes"].append(
        {
            "id": "image-refined",
            "type": "image_generation",
            "position": {"x": 820, "y": 480},
            "data": {"label": "图片精修"},
        }
    )
    graph["edges"].append(
        {
            "id": "e-image-refined",
            "source": "image-1",
            "target": "image-refined",
            "role": "reference",
        }
    )

    validate_graph(graph)


def test_audio_node_can_drive_a_video_node() -> None:
    graph = starter_graph()
    graph["nodes"].append(
        {
            "id": "audio-1",
            "type": "audio_generation",
            "position": {"x": 420, "y": 520},
            "data": {
                "label": "主题曲",
                "params": {
                    "instrumental": False,
                    "lyrics": "剑来风起云飞扬",
                },
            },
        }
    )
    graph["edges"].append(
        {
            "id": "e-audio-video",
            "source": "audio-1",
            "target": "video-1",
        }
    )

    validate_graph(graph)


def test_direct_audio_parents_ignore_audio_branches_not_connected_to_video() -> None:
    graph = starter_graph()
    graph["nodes"].extend(
        [
            {
                "id": "audio-main",
                "type": "audio_generation",
                "position": {"x": 420, "y": 520},
                "data": {"label": "主唱"},
            },
            {
                "id": "audio-side",
                "type": "audio_generation",
                "position": {"x": 420, "y": 760},
                "data": {"label": "旁支"},
            },
            {
                "id": "video-side",
                "type": "video_generation",
                "position": {"x": 900, "y": 760},
                "data": {"label": "旁支视频"},
            },
        ]
    )
    graph["edges"].append(
        {
            "id": "e-audio-main",
            "source": "audio-main",
            "target": "video-1",
        }
    )
    graph["edges"].append(
        {
            "id": "e-audio-side",
            "source": "audio-side",
            "target": "video-side",
        }
    )
    nodes = {node["id"]: node for node in graph["nodes"]}

    assert [
        node["id"]
        for node in _direct_audio_parent_nodes(graph, "video-1", nodes)
    ] == ["audio-main"]


def test_video_can_prioritize_direct_image_assets_over_audio() -> None:
    graph = starter_graph()
    graph["nodes"].append(
        {
            "id": "audio-main",
            "type": "audio_generation",
            "position": {"x": 420, "y": 520},
            "data": {"label": "主唱"},
        }
    )
    graph["edges"].extend(
        [
            {
                "id": "e-audio-main",
                "source": "audio-main",
                "target": "video-1",
                "role": "singing",
            }
        ]
    )
    nodes = {node["id"]: node for node in graph["nodes"]}
    rows = {
        "image-1": SimpleNamespace(asset_ids=["image-asset"]),
        "audio-main": SimpleNamespace(asset_ids=["audio-asset"]),
    }

    assert _direct_asset_ids_by_type(
        graph,
        "video-1",
        rows,
        nodes,
        {"image_generation", "project_asset", "comfyui"},
    ) == ["image-asset"]


@pytest.fixture
def previous_clip(tmp_path, monkeypatch):
    if not shutil.which(get_settings().ffmpeg_bin):
        pytest.skip("需要 FFmpeg 验证真实尾帧")
    monkeypatch.setattr(storage, "static_root", lambda: tmp_path)
    # 红色标记只出现在片尾 0.45 秒，最后 0.1 秒黑场。取 85% 和最后一帧都会错。
    subprocess.run([
        get_settings().ffmpeg_bin, "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=512x288:r=25:d=4",
        "-vf", "drawbox=x=0:y=0:w=220:h=120:c=red:t=fill:enable='gte(t,3.55)',fade=out:st=3.84:d=0.04",
        "-c:v", "libx264", "-preset", "ultrafast", "-an", str(tmp_path / "previous.mp4"),
    ], check=True, capture_output=True, timeout=20)
    return tmp_path / "previous.mp4"


def assert_last_action(frame):
    with Image.open(storage.local_path(frame)) as image:
        assert image.size == (512, 288)
        r, g, b = image.convert("RGB").getpixel((150, 85))
        assert r > 210 and g < 30 and b < 30


@pytest.mark.asyncio
async def test_workbench_persists_last_action_instead_of_blackout(previous_clip):
    from app.services.tasks.handlers import comic

    ctx = SimpleNamespace(task=SimpleNamespace(user_id="owner"))
    frame = await comic._persist_last_frame(ctx, previous_clip, None)
    assert frame
    assert_last_action(frame)


@pytest.mark.asyncio
@pytest.mark.parametrize("exact,cdn", [(False, None), (True, None), (False, "https://cdn.example.test/video.mp4")])
async def test_continuity_prefers_final_action_before_blackout(previous_clip, exact, cdn):
    video = SimpleNamespace(id="prev", url="/static/previous.mp4", cdn_url=cdn, source_params={})

    class Session:
        async def execute(self, _statement):
            return SimpleNamespace(scalars=lambda: SimpleNamespace(all=lambda: [video]))

    frame, audio = await _video_continuity_urls(Session(), "owner", ["prev"], exact_tail=exact, include_audio=False)
    assert frame and audio is None
    assert_last_action(frame)


def test_blank_tail_is_not_kept_as_a_continuity_anchor(tmp_path, monkeypatch):
    def blank(_src, dest, **kwargs):
        Image.new("RGB", (128, 72), "#080808").save(dest)
        return True

    monkeypatch.setattr(storage, "grab_last_frame", blank)
    monkeypatch.setattr(storage, "grab_frame_at", blank)
    dest = tmp_path / "frame.jpg"
    assert not storage.grab_continuity_frame(tmp_path / "previous.mp4", dest)
    assert not dest.exists()


def test_tail_frame_assets_only_come_from_the_explicit_previous_shot() -> None:
    graph = starter_graph()
    graph["nodes"].extend(
        [
            {
                "id": "video-2",
                "type": "video_generation",
                "position": {"x": 900, "y": 120},
                "data": {"label": "视频 2"},
            },
            {
                "id": "video-side",
                "type": "video_generation",
                "position": {"x": 900, "y": 320},
                "data": {"label": "旁支视频"},
            },
        ]
    )
    graph["edges"].extend(
        [
            {
                "id": "e-tail",
                "source": "video-1",
                "target": "video-2",
                "role": "tail_frame",
            },
            {
                "id": "e-side",
                "source": "video-side",
                "target": "video-2",
                "role": "reference",
            },
        ]
    )
    rows = {
        "video-1": SimpleNamespace(asset_ids=["asset-video-1"]),
        "video-side": SimpleNamespace(asset_ids=["asset-side"]),
    }

    assert _tail_frame_asset_ids(graph, "video-2", rows) == ["asset-video-1"]


def test_end_image_is_not_the_previous_video_or_a_singing_segment():
    graph = {
        "nodes": [
            {"id": "end", "type": "project_asset", "data": {"asset_kind": "image"}},
            {"id": "prev", "type": "video_generation", "data": {"params": {"duration": 7}}},
            {"id": "shot", "type": "video_generation", "data": {}},
        ],
        "edges": [
            {"source": "end", "target": "shot", "role": "tail_frame"},
            {"source": "prev", "target": "shot"},
        ],
    }
    rows = {name: SimpleNamespace(asset_ids=[name]) for name in ("end", "prev")}
    assert _tail_frame_asset_ids(graph, "shot", rows) == ["prev"]
    assert _audio_start_seconds(graph, "shot") == 7
    graph["edges"].pop()
    assert _tail_frame_asset_ids(graph, "shot", rows) == []
    assert _audio_start_seconds(graph, "shot") == 0


@pytest.mark.asyncio
@pytest.mark.parametrize("engine", ["comfyui", "video"])
@pytest.mark.parametrize("with_start", [True, False])
async def test_image_frames_reach_their_own_slots_instead_of_reference_list(monkeypatch, engine, with_start):
    sources = {"ref": "reference", "end": "tail_frame"}
    if with_start:
        sources["start"] = "first_frame"
    graph = {
        "nodes": [
            *({"id": key, "type": "project_asset", "data": {"asset_kind": "image"}} for key in sources),
            {"id": "shot", "type": "video_generation", "data": {
                "execution_engine": engine, "workflow_id": "test",
                "params": {
                    "reference_scope": "direct", "scene_change": True,
                    "first_frame_url": "/static/stale.png", "last_frame_url": "/static/stale.png",
                    "ref_asset_ids": ["stale"], "image_role": "last_frame",
                },
            }},
        ],
        "edges": [{"id": key, "source": key, "target": "shot", "role": role} for key, role in sources.items()],
    }
    run = SimpleNamespace(id="run", user_id="user", project_id="project", graph_json=graph)
    rows = [
        SimpleNamespace(node_id=key, status="succeeded", asset_ids=[key]) for key in sources
    ] + [SimpleNamespace(node_id="shot", id="r", task_id=None, status="pending")]
    images = [SimpleNamespace(id=key, url=f"/static/{key}.png", cdn_url=None) for key in sources]
    tasks = []

    class Session:
        async def get(self, _model, key):
            return SimpleNamespace(id=key, config_json={"text_model": "codex-personal:codex-text"})

        async def execute(self, _statement):
            return SimpleNamespace(rowcount=1, scalars=lambda: SimpleNamespace(all=lambda: images))

    async def create_task(_session, _user, **kwargs):
        tasks.append(kwargs["payload"])
        return SimpleNamespace(id="task")

    monkeypatch.setattr("app.services.canvas_runtime.task_svc.create_task", create_task)
    await _start_runnable_nodes(Session(), run, rows)
    payload, = tasks
    assert payload.get("last_frame_url") == "/static/end.png"
    if engine == "comfyui":
        assert payload["first_frame_url"] == ("/static/start.png" if with_start else None)
        assert payload["canvas_text_model"] == "codex-personal:codex-text"
        assert payload["canvas_manual_first_frame"] is with_start
        assert payload["ref_asset_ids"] == ["ref"]
    else:
        assert payload["first_frame_url"] is None
        assert payload["image_role"] == ("first_frame" if with_start else "reference_image")
        assert payload["ref_asset_ids"] == (["start", "ref"] if with_start else ["ref"])

    images[:] = [image for image in images if image.id != "end"]
    rows[-1].status, rows[-1].task_id = "pending", None
    await _start_runnable_nodes(Session(), run, rows)
    assert rows[-1].status == "failed"
    assert "尾帧" in rows[-1].error
    assert len(tasks) == 1


def test_single_node_run_ignores_unselected_canvas_branches() -> None:
    graph = starter_graph()
    graph["nodes"].extend(
        [
            {
                "id": "group-sidebar",
                "type": "group",
                "position": {"x": 0, "y": 300},
                "data": {"label": "旁支分组"},
            },
            {
                "id": "image-sidebar",
                "type": "image_generation",
                "position": {"x": 300, "y": 500},
                "data": {"label": "无关图像"},
            },
        ]
    )
    rows = {
        "prompt-1": SimpleNamespace(node_id="prompt-1"),
        "image-1": SimpleNamespace(node_id="image-1"),
    }

    assert _selected_topological_order(graph, rows) == ["prompt-1", "image-1"]


def test_reference_asset_is_not_used_as_video_first_frame() -> None:
    assert (
        _video_image_role({"image_generation", "project_asset"}, has_tail_frame=False)
        == "reference_image"
    )


def test_image_generation_output_can_still_be_the_video_first_frame() -> None:
    assert (
        _video_image_role({"image_generation"}, has_tail_frame=False)
        == "first_frame"
    )


def test_reference_edge_prevents_image_output_becoming_the_first_frame() -> None:
    assert (
        _video_image_role(
            {"image_generation"},
            has_tail_frame=False,
            has_reference_edge=True,
        )
        == "reference_image"
    )


def test_reference_sheet_image_is_not_used_as_video_first_frame() -> None:
    assert (
        _video_image_role(
            {"image_generation"},
            has_tail_frame=False,
            has_reference_sheet=True,
        )
        == "reference_image"
    )


def test_previous_video_tail_frame_wins_over_asset_references() -> None:
    assert (
        _video_image_role({"video_generation", "project_asset"}, has_tail_frame=True)
        == "first_frame"
    )


@pytest.mark.asyncio
async def test_project_asset_node_passes_its_asset_to_downstream() -> None:
    graph = {
        "nodes": [
            {
                "id": "asset-node",
                "type": "project_asset",
                "position": {"x": 0, "y": 0},
                "data": {"asset_id": "uploaded-asset"},
            }
        ],
        "edges": [],
    }
    run = SimpleNamespace(
        id="run-1",
        user_id="user-1",
        project_id="project-1",
        graph_json=graph,
    )
    row = SimpleNamespace(
        node_id="asset-node",
        status="pending",
        task_id=None,
        asset_ids=None,
        result_json=None,
        result_version=None,
        input_signature="signature-1",
        blocking_reason=None,
    )

    class Session:
        async def get(self, model, _item_id):
            if model is User:
                return SimpleNamespace(id="user-1")
            if model is Project:
                return SimpleNamespace(id="project-1")
            return None

    await _start_runnable_nodes(Session(), run, [row])

    assert row.status == "succeeded"
    assert row.asset_ids == ["uploaded-asset"]


@pytest.mark.asyncio
async def test_project_asset_node_resolves_link_from_project_asset_id() -> None:
    graph = {
        "nodes": [
            {
                "id": "asset-node",
                "type": "project_asset",
                "position": {"x": 0, "y": 0},
                "data": {"project_asset_id": "project-asset-1"},
            }
        ],
        "edges": [],
    }
    run = SimpleNamespace(
        id="run-1",
        user_id="user-1",
        project_id="project-1",
        graph_json=graph,
    )
    row = SimpleNamespace(
        node_id="asset-node",
        status="pending",
        task_id=None,
        asset_ids=None,
        result_json=None,
        result_version=None,
        input_signature="signature-1",
        blocking_reason=None,
    )

    class Session:
        async def get(self, model, item_id):
            if model is User:
                return SimpleNamespace(id="user-1")
            if model is Project:
                return SimpleNamespace(id="project-1")
            if model is ProjectAsset and item_id == "project-asset-1":
                return SimpleNamespace(
                    project_id="project-1",
                    asset_id="uploaded-asset",
                    image_url="/static/uploads/role.png",
                )
            return None

    await _start_runnable_nodes(Session(), run, [row])

    assert row.status == "succeeded"
    assert row.asset_ids == ["uploaded-asset"]
    assert row.result_json["asset_url"] == "/static/uploads/role.png"


@pytest.mark.asyncio
async def test_downstream_nodes_wait_until_parent_finishes() -> None:
    graph = starter_graph()
    run = SimpleNamespace(
        id="run-1",
        user_id="user-1",
        project_id="project-1",
        graph_json=graph,
    )

    def row(node_id: str, status: str):
        return SimpleNamespace(
            node_id=node_id,
            status=status,
            task_id=None,
            asset_ids=[],
            result_json={},
            result_version=None,
            input_signature=f"signature-{node_id}",
            blocking_reason=None,
        )

    rows = [
        row("prompt-1", "succeeded"),
        row("image-1", "running"),
        row("video-1", "pending"),
        row("output-1", "pending"),
    ]

    class Session:
        async def get(self, model, _item_id):
            if model is User:
                return SimpleNamespace(id="user-1")
            if model is Project:
                return SimpleNamespace(id="project-1")
            return None

    await _start_runnable_nodes(Session(), run, rows)

    assert [item.status for item in rows[2:]] == ["pending", "pending"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("node_type", "expected_output_type"),
    [
        ("image_generation", "image"),
        ("video_generation", "video"),
    ],
)
async def test_comfyui_engine_routes_inside_media_node(
    monkeypatch,
    node_type: str,
    expected_output_type: str,
) -> None:
    graph = {
        "nodes": [
            {
                "id": "prompt-1",
                "type": "prompt",
                "position": {"x": 0, "y": 0},
                "data": {"prompt": "雨夜舞台上的歌手"},
            },
            {
                "id": "media-1",
                "type": node_type,
                "position": {"x": 360, "y": 0},
                "data": {
                    "execution_engine": "comfyui",
                    "connection_pool": "local",
                    "workflow_id": "workflow-1",
                    "params": {"ratio": "9:16"},
                },
            },
        ],
        "edges": [
            {
                "id": "e-prompt-media",
                "source": "prompt-1",
                "target": "media-1",
            }
        ],
    }
    run = SimpleNamespace(
        id="run-1",
        user_id="user-1",
        project_id="project-1",
        graph_json=graph,
    )
    rows = [
        SimpleNamespace(
            node_id="prompt-1",
            status="succeeded",
            task_id=None,
            asset_ids=[],
            result_json={"prompt": "雨夜舞台上的歌手"},
            result_version="signature-prompt",
            input_signature="signature-prompt",
            blocking_reason=None,
        ),
        SimpleNamespace(
            id="row-media",
            node_id="media-1",
            status="pending",
            task_id=None,
            asset_ids=[],
            result_json={},
            result_version=None,
            input_signature="signature-media",
            blocking_reason=None,
        ),
    ]
    captured: dict = {}

    class Session:
        async def get(self, model, _item_id):
            if model is User:
                return SimpleNamespace(id="user-1")
            if model is Project:
                return SimpleNamespace(id="project-1")
            return None

        async def execute(self, _statement):
            return SimpleNamespace(rowcount=1)

    async def create_task(_session, _user, **kwargs):
        captured.update(kwargs)
        return SimpleNamespace(id="task-1")

    monkeypatch.setattr(
        "app.services.canvas_runtime.task_svc.create_task",
        create_task,
    )

    await _start_runnable_nodes(Session(), run, rows)

    assert captured["domain"] == "comfyui"
    assert captured["payload"]["workflow_id"] == "workflow-1"
    assert captured["payload"]["expected_output_type"] == expected_output_type
    assert rows[1].status == "running"
    assert rows[1].task_id == "task-1"


@pytest.mark.asyncio
@pytest.mark.parametrize("capture", [
    {"run_state": {"stage": "视频截帧"}},
    {"params": {"size": "原帧", "ratio": "16:9"}, "asset_url": "/static/capture.png"},
])
@pytest.mark.parametrize("medium", ["image", "video"])
async def test_next_shot_uses_saved_capture_without_running_its_source(monkeypatch, capture, medium):
    graph = {
        "nodes": [
            {"id": "old", "type": "prompt", "data": {"prompt": "列车车厢。乘客：到站了。"}},
            {"id": "previous", "type": "video_generation", "data": {}},
            {
                "id": "frame",
                "type": "image_generation",
                "data": {
                    "asset_id": "saved-frame",
                    **capture,
                },
            },
            {
                "id": "next",
                "type": f"{medium}_generation",
                "data": {"prompt": "推门后走进屋内"},
            },
        ],
        "edges": [
            {"id": "old-scene", "source": "old", "target": "previous"},
            {"id": "capture", "source": "previous", "target": "frame"},
            {"id": "continuation", "source": "frame", "target": "next",
             "role": "first_frame" if medium == "video" else None},
        ],
    }
    for node in graph["nodes"]:
        node["position"] = {"x": 0, "y": 0}
    preview = build_preview(graph, target_node_id="next", all_nodes=False)
    assert [(entry["node_id"], entry["action"]) for entry in preview["entries"]] == [
        ("frame", "pass"),
        ("next", "run"),
    ]

    run = SimpleNamespace(id="run", user_id="user", project_id="project", graph_json=graph)
    rows = [
        SimpleNamespace(
            id=entry["node_id"], node_id=entry["node_id"], status="pending",
            input_signature=entry["signature"], task_id=None, asset_ids=[],
        )
        for entry in preview["entries"]
    ]
    tasks = []

    class Session:
        async def get(self, model, item_id):
            assert model in (User, Project)
            return SimpleNamespace(id=item_id)

        async def execute(self, _statement):
            if _statement.is_select:
                frame = SimpleNamespace(id="saved-frame", url="/static/capture.png", cdn_url=None)
                return SimpleNamespace(scalars=lambda: SimpleNamespace(all=lambda: [frame]))
            return SimpleNamespace(rowcount=1)

    async def create_task(_session, _user, **kwargs):
        tasks.append(kwargs)
        return SimpleNamespace(id="video-task")

    monkeypatch.setattr("app.services.canvas_runtime.task_svc.create_task", create_task)
    await _start_runnable_nodes(Session(), run, rows)

    assert rows[0].asset_ids == ["saved-frame"]
    assert rows[0].result_json["stage"] == "视频截帧"
    assert len(tasks) == 1
    assert tasks[0]["domain"] == medium
    assert tasks[0]["payload"]["ref_asset_ids"] == ["saved-frame"]
    assert tasks[0]["payload"]["prompt"] == "推门后走进屋内"
    if medium == "video":
        assert tasks[0]["payload"]["image_role"] == "first_frame"


@pytest.mark.asyncio
@pytest.mark.parametrize("engine", ["comfyui", "api"])
@pytest.mark.parametrize("same_scene,anchor", [(False, False), (False, True), (True, False), (True, True)])
@pytest.mark.parametrize("script,owner,audio", [
    ("他转头。", "林一", True),
    ("他转头。", "林一", None),
    ("他转头。", "林一", False),
    ("@苏晚（心声）：他认出我了？", "苏晚", True),
    ("台词（苏晚）：嗯", "苏晚", True),
    ("苏晚：他是谁？\n林一：我也不知道。", "", True),
    ("火车广播：前方到站。", "", True),
    ("[Shot 1] PA announcement (S3) <d>[Chinese] 下一站。</d>", "", True),
])
async def test_video_uses_only_current_shot_inputs(monkeypatch, engine, same_scene, anchor, script, owner, audio):
    expect_voice = owner and (audio if audio is not None else engine == "comfyui")
    old_header = ""
    if script.startswith("台词"):
        old_header = "本镜唯一主说话人：林一；其他在场角色闭口无声。\n画外音仅保留声音，画面人物闭口，不对口型，不出字幕。\n"
    elif script.startswith(("@苏晚", "火车广播")):
        old_header = "音频模式：角色对白，不唱歌。\n本镜唯一主说话人：林一；其他在场角色闭口无声。\n"
    graph = {
        "nodes": [
            {"id": "old", "type": "prompt", "data": {"prompt": "老人：任务交给你。"}},
            {"id": "room", "type": "project_asset", "data": {"asset_kind": "image"}},
            {"id": "prev", "type": "video_generation", "data": {"params": {"scene_key": "room", "speaker": "林一"}}},
            {"id": "sheet", "type": "prompt", "data": {"prompt": "白底角色三视图"}},
            {"id": "actor", "type": "image_generation", "data": {"production_role": "character", "label": "角色 · 林一"}},
            {"id": "current", "type": "prompt", "data": {"prompt": "窗外的光线变暗。"}},
            {"id": "shot", "type": "video_generation", "data": {
                "prompt": old_header + script,
                "execution_engine": engine, "workflow_id": "test",
                "params": {"scene_key": "room" if same_scene else "train", "continuity_reference": anchor,
                           "speaker": "林一", "audio_mode": "dialogue",
                           **({"generate_audio": audio} if audio is not None else {})},
            }},
        ],
        "edges": [
            {"id": "1", "source": "old", "target": "prev"},
            {"id": "2", "source": "room", "target": "prev", "role": "reference"},
            {"id": "3", "source": "prev", "target": "shot", "role": "tail_frame"},
            {"id": "4", "source": "sheet", "target": "actor"},
            {"id": "5", "source": "actor", "target": "shot", "role": "reference"},
            {"id": "6", "source": "current", "target": "shot"},
        ],
    }
    run = SimpleNamespace(id="run", user_id="user", project_id="project", graph_json=graph)
    rows = [
        SimpleNamespace(node_id=n["id"], status="succeeded", asset_ids=[] if n["type"] == "prompt" else [n["id"]])
        for n in graph["nodes"][:-1]
    ] + [SimpleNamespace(node_id="shot", id="r", task_id=None, status="pending")]
    if not same_scene and not anchor:
        # 单镜换场时只派发直连素材和本镜，旧镜头仍留在原画布中。
        rows = [row for row in rows if row.node_id not in {"old", "room", "prev"}]
    tasks = []

    class Session:
        async def get(self, _model, key):
            return SimpleNamespace(id=key)

        async def execute(self, _statement):
            return SimpleNamespace(rowcount=1)

    async def continuity(_session, _user, ids, **options):
        assert ids == (["prev"] if same_scene else [])
        assert not options["include_audio"]
        return ("/static/tail.png" if ids else None), None

    async def speaker_audio(_session, _project_id, speaker):
        assert expect_voice and speaker == owner
        return f"/static/{speaker}.wav"

    async def create_task(_session, _user, **kwargs):
        tasks.append(kwargs["payload"])
        return SimpleNamespace(id="task")

    monkeypatch.setattr("app.services.canvas_runtime._video_continuity_urls", continuity)
    monkeypatch.setattr("app.services.canvas_runtime._speaker_audio_reference", speaker_audio)
    monkeypatch.setattr("app.services.canvas_runtime.task_svc.create_task", create_task)
    await _start_runnable_nodes(Session(), run, rows)
    assert rows[-1].status == "running", getattr(rows[-1], "error", "")
    payload, = tasks
    assert payload["prompt"] == "窗外的光线变暗。\n" + script
    assert payload["ref_audio_urls"] == ([f"/static/{owner}.wav"] if expect_voice else [])
    assert payload.get("speaker", "") == owner
    assert payload["ref_asset_ids"] == ["actor"]
    assert payload["canvas_reference_labels"] == {"actor": "林一"}
    assert payload["first_frame_url"] == ("/static/tail.png" if same_scene and not anchor else None)
    assert payload["reference_image_urls"] == (["/static/tail.png"] if same_scene and anchor else [])
    if not same_scene:
        assert payload["scene_change"] is True
        assert not payload.get("continuity_reference")


@pytest.mark.asyncio
async def test_h3_v2v_source_video_is_passed_separately_from_references(monkeypatch):
    graph = {
        "nodes": [
            {
                "id": "source-video",
                "type": "project_asset",
                "position": {"x": 0, "y": 0},
                "data": {"asset_id": "video-asset"},
            },
            {
                "id": "media-1",
                "type": "video_generation",
                "position": {"x": 360, "y": 0},
                "data": {
                    "execution_engine": "comfyui",
                    "connection_pool": "local",
                    "workflow_id": "workflow-v2v",
                    "prompt": "镜头向前推。",
                    "params": {
                        "ratio": "9:16", "reference_scope": "direct",
                        "source_video_asset_id": "old-video", "ref_audio_urls": ["old-audio"],
                        "reference_image_urls": ["old-image"], "prompt": "过期描述",
                    },
                },
            },
        ],
        "edges": [
            {
                "id": "e-source-video",
                "source": "source-video",
                "target": "media-1",
                "role": "source_video",
            }
        ],
    }
    run = SimpleNamespace(
        id="run-1",
        user_id="user-1",
        project_id="project-1",
        graph_json=graph,
    )
    rows = [
        SimpleNamespace(
            node_id="source-video",
            status="succeeded",
            task_id=None,
            asset_ids=["video-asset"],
            result_json={},
            result_version="source-version",
            input_signature="source-signature",
            blocking_reason=None,
        ),
        SimpleNamespace(
            id="row-media",
            node_id="media-1",
            status="pending",
            task_id=None,
            asset_ids=[],
            result_json={},
            result_version=None,
            input_signature="media-signature",
            blocking_reason=None,
        ),
    ]
    captured: dict = {}

    class Session:
        async def get(self, model, _item_id):
            if model is User:
                return SimpleNamespace(id="user-1")
            if model is Project:
                return SimpleNamespace(id="project-1")
            return None

        async def execute(self, _statement):
            return SimpleNamespace(rowcount=1)

    async def create_task(_session, _user, **kwargs):
        captured.update(kwargs)
        return SimpleNamespace(id="task-v2v")

    monkeypatch.setattr(
        "app.services.canvas_runtime.task_svc.create_task",
        create_task,
    )

    await _start_runnable_nodes(Session(), run, rows)

    payload = captured["payload"]
    assert payload["source_video_asset_id"] == "video-asset"
    assert payload["ref_audio_urls"] == []
    assert payload["reference_image_urls"] == []
    assert payload["prompt"] == "镜头向前推。"
    assert payload["params"] == {"ratio": "9:16", "reference_scope": "direct"}
    assert "video-asset" not in payload["ref_asset_ids"]
    assert payload["first_frame_url"] is None
    assert rows[1].status == "running"


@pytest.mark.asyncio
async def test_h3_v2v_rejects_more_than_one_source_video(monkeypatch):
    graph = {
        "nodes": [
            {
                "id": "source-a",
                "type": "project_asset",
                "position": {"x": 0, "y": 0},
                "data": {"asset_id": "video-a"},
            },
            {
                "id": "source-b",
                "type": "project_asset",
                "position": {"x": 0, "y": 120},
                "data": {"asset_id": "video-b"},
            },
            {
                "id": "media-1",
                "type": "video_generation",
                "position": {"x": 360, "y": 0},
                "data": {
                    "execution_engine": "comfyui",
                    "workflow_id": "workflow-v2v",
                },
            },
        ],
        "edges": [
            {
                "id": "e-source-a",
                "source": "source-a",
                "target": "media-1",
                "role": "source_video",
            },
            {
                "id": "e-source-b",
                "source": "source-b",
                "target": "media-1",
                "role": "source_video",
            },
        ],
    }
    run = SimpleNamespace(
        id="run-1",
        user_id="user-1",
        project_id="project-1",
        graph_json=graph,
    )
    rows = [
        SimpleNamespace(
            node_id="source-a",
            status="succeeded",
            task_id=None,
            asset_ids=["video-a"],
            result_json={},
            input_signature="source-a",
            blocking_reason=None,
        ),
        SimpleNamespace(
            node_id="source-b",
            status="succeeded",
            task_id=None,
            asset_ids=["video-b"],
            result_json={},
            input_signature="source-b",
            blocking_reason=None,
        ),
        SimpleNamespace(
            node_id="media-1",
            status="pending",
            task_id=None,
            asset_ids=[],
            result_json={},
            input_signature="media",
            blocking_reason=None,
        ),
    ]
    created: list = []

    class Session:
        async def get(self, model, _item_id):
            if model is User:
                return SimpleNamespace(id="user-1")
            if model is Project:
                return SimpleNamespace(id="project-1")
            return None

    async def create_task(_session, _user, **kwargs):
        created.append(kwargs)
        return SimpleNamespace(id="unexpected")

    monkeypatch.setattr(
        "app.services.canvas_runtime.task_svc.create_task",
        create_task,
    )

    await _start_runnable_nodes(Session(), run, rows)

    assert created == []
    assert rows[2].status == "failed"
    assert "只能连接一个源视频" in rows[2].error
