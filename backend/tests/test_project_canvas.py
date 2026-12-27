from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from app.api import project_canvas as canvas_api
from app.api.project_canvas import (
    _canvas_payload,
    build_project_canvas,
    capture_project_canvas_frame,
    clean_layout_positions,
    merge_workspace_media,
    strip_workspace_media,
)
from app.config import get_settings
from app.models import Project, ProjectAsset, ProjectClip, ProjectEpisode, ProjectFragment
from app.schemas import CanvasFrameIn, CanvasMediaOpIn
from app.schemas import ProjectCanvasIn
from app.models.project_canvas import ProjectCanvas as ProjectCanvasRow
from app.services import storage
from app.services.ark.mock import mock_video_bytes
from app.services.canvas_graph import blank_graph, starter_graph, validate_graph


def _fixture() -> tuple[Project, list, list, list, list]:
    project = Project(id="p1", user_id="u1", title="测试项目", description="说明")
    asset = ProjectAsset(
        id="a1",
        project_id="p1",
        kind="character",
        name="林一",
        description="主角",
        status="ready",
        image_url="/static/a1.png",
        sort_order=0,
    )
    episode = ProjectEpisode(
        id="e1",
        project_id="p1",
        index=1,
        title="第一集",
        synopsis="开场",
        status="ready",
    )
    clip = ProjectClip(
        id="c1",
        project_id="p1",
        episode_id="e1",
        index=1,
        title="片段一",
        duration_sec=6,
        prompt="镜头提示词",
        referenced_asset_ids=["a1"],
        video_status="ready",
        video_url="/static/c1.mp4",
    )
    member = ProjectFragment(
        id="f1",
        project_id="p1",
        episode_id="e1",
        index=1,
        clip_index=1,
        clip_id="c1",
        shot_no="1",
        body="成员分镜",
        status="ready",
    )
    loose = ProjectFragment(
        id="f2",
        project_id="p1",
        episode_id="e1",
        index=2,
        clip_index=0,
        clip_id=None,
        shot_no="2",
        body="未编入片段",
        status="pending",
    )
    return project, [asset], [episode], [clip], [member, loose]


def _canvas(*, positions=None):
    project, assets, episodes, clips, fragments = _fixture()
    return build_project_canvas(
        project,
        assets,
        episodes,
        clips,
        fragments,
        positions or {},
        {"x": 10, "y": 20, "zoom": 1},
    )


@pytest.mark.asyncio
async def test_malformed_workspace_settings_are_rejected_before_layout_save(monkeypatch) -> None:
    monkeypatch.setattr(canvas_api, "_own_project", AsyncMock(return_value=SimpleNamespace(id="p1")))
    monkeypatch.setattr(canvas_api, "_canvas_row", AsyncMock(return_value=None))
    node = {"id": "workspace-video:clip:1", "type": "video_generation", "data": {"params": ["16:9"]}}
    with pytest.raises(canvas_api.HTTPException) as exc:
        await canvas_api.save_project_canvas("p1", ProjectCanvasIn(nodes=[node]), SimpleNamespace(), SimpleNamespace())
    assert exc.value.status_code == 422 and "节点设置格式不正确" in exc.value.detail


def test_project_canvas_projects_entities_and_relations() -> None:
    canvas = _canvas()
    node_ids = {node["id"] for node in canvas["nodes"]}
    edge_keys = {
        (edge["source"], edge["target"], edge["kind"]) for edge in canvas["edges"]
    }

    assert node_ids == {
        "asset:a1",
        "episode:e1",
        "clip:c1",
        "fragment:f1",
        "fragment:f2",
        "output:clip:c1",
    }
    assert ("asset:a1", "clip:c1", "asset_clip") in edge_keys
    assert ("episode:e1", "clip:c1", "episode_clip") in edge_keys
    assert ("clip:c1", "fragment:f1", "clip_fragment") in edge_keys
    assert ("episode:e1", "fragment:f2", "episode_fragment") in edge_keys
    assert ("clip:c1", "output:clip:c1", "clip_output") in edge_keys
    fragment_node = next(node for node in canvas["nodes"] if node["id"] == "fragment:f1")
    assert fragment_node["data"]["episode_id"] == "e1"


def test_canvas_run_state_uses_legacy_result_assets_only_for_completed_takes() -> None:
    project = Project(id="p1", user_id="u1", title="车站", description="")
    take = SimpleNamespace(run_id="run", status="succeeded", input_signature="old", result_version="1",
                           task_id="t", asset_ids=[], error=None, blocking_reason=None, result_json={"asset_ids": ["face"]})

    def assets():
        nodes = _canvas_payload(project, None, node_runs={"image-1": take})["nodes"]
        return next(n for n in nodes if n["id"] == "image-1")["data"]["run_state"]["asset_ids"]

    assert assets() == ["face"]
    take.status = "failed"
    assert assets() == []
    take.status = "reused"
    take.result_json = {"asset_ids": "broken"}
    assert assets() == []


def test_explicit_blank_canvas_does_not_inject_starter_nodes() -> None:
    project = Project(id="p1", user_id="u1", title="空画布", description="")
    blank_row = SimpleNamespace(graph_json=blank_graph(), revision=0, updated_at=None)

    blank = _canvas_payload(project, blank_row)
    assert blank["nodes"] == []
    assert blank["edges"] == []
    assert blank["graph_saved"] is True

    legacy = _canvas_payload(project, None)
    assert [node["type"] for node in legacy["nodes"]] == [
        "prompt",
        "image_generation",
        "video_generation",
        "output",
    ]


def test_project_canvas_reflects_entity_changes() -> None:
    project, assets, episodes, clips, fragments = _fixture()
    clips[0].video_url = None
    clips[0].video_status = "pending"
    before = build_project_canvas(project, assets, episodes, clips, fragments, {}, None)
    assert not any(node["id"] == "output:clip:c1" for node in before["nodes"])

    assets[0].name = "林一（新）"
    clips[0].video_url = "/static/c1-new.mp4"
    clips[0].video_status = "ready"
    after = build_project_canvas(project, assets, episodes, clips, fragments, {}, None)
    asset_node = next(node for node in after["nodes"] if node["id"] == "asset:a1")
    output_node = next(
        node for node in after["nodes"] if node["id"] == "output:clip:c1"
    )

    assert asset_node["data"]["name"] == "林一（新）"
    assert output_node["data"]["video_url"] == "/static/c1-new.mp4"
    assert after["viewport"] == {"x": 24, "y": 18, "zoom": 1}


def test_project_canvas_only_keeps_positions_for_current_nodes() -> None:
    positions = clean_layout_positions(
        {
            "asset:a1": {"x": 12, "y": 34},
            "asset:deleted": {"x": 56, "y": 78},
            "bad": {"x": "nan", "y": 0},
        },
        {"asset:a1"},
    )
    assert positions == {"asset:a1": {"x": 12.0, "y": 34.0}}

    canvas = _canvas(positions=positions)
    asset_node = next(node for node in canvas["nodes"] if node["id"] == "asset:a1")
    assert (asset_node["x"], asset_node["y"]) == (12.0, 34.0)


def test_image_generation_can_reference_another_generated_image() -> None:
    graph = {
        "nodes": [
            {
                "id": "image-a",
                "type": "image_generation",
                "position": {"x": 0, "y": 0},
                "data": {"prompt": "first"},
            },
            {
                "id": "image-b",
                "type": "image_generation",
                "position": {"x": 300, "y": 0},
                "data": {"prompt": "second"},
            },
        ],
        "edges": [
            {
                "id": "image-a-to-b",
                "source": "image-a",
                "target": "image-b",
                "role": "reference",
            }
        ],
        "viewport": {"x": 0, "y": 0, "zoom": 1},
    }

    validate_graph(graph)


def test_workspace_video_is_projected_and_connected_to_its_assets() -> None:
    _project, assets, _episodes, clips, fragments = _fixture()
    base = starter_graph()
    base["nodes"].append(
        {
            "id": "asset:a1",
            "type": "project_asset",
            "position": {"x": 0, "y": 300},
            "data": {"asset_id": "a1"},
        }
    )
    graph = merge_workspace_media(base, assets, clips, fragments)
    video_id = "workspace-video:clip:c1"
    video = next(node for node in graph["nodes"] if node["id"] == video_id)

    assert video["type"] == "video_generation"
    assert video["data"]["workspace_id"] == "c1"
    assert video["data"]["workspace_episode_id"] == "e1"
    assert video["data"]["workspace_fragment_ids"] == ["f1"]
    assert video["data"]["video_url"] == "/static/c1.mp4"
    assert video["data"]["status"] == "succeeded"
    assert any(
        edge["source"] == "asset:a1" and edge["target"] == video_id
        for edge in graph["edges"]
    )
    assert any(
        edge["source"] == video_id and edge["target"] == "output-1"
        for edge in graph["edges"]
    )

    clips[0].video_url = None
    without_video = merge_workspace_media(graph, assets, clips, fragments)
    assert not any(
        node["id"] == video_id for node in without_video["nodes"]
    )


def test_workspace_videos_are_chained_by_tail_frame_within_episode() -> None:
    _project, assets, episodes, clips, fragments = _fixture()
    episodes.append(
        ProjectEpisode(
            id="e2",
            project_id="p1",
            index=2,
            title="第二集",
            synopsis="续集",
            status="ready",
        )
    )
    clips.extend(
        [
            ProjectClip(
                id="c3",
                project_id="p1",
                episode_id="e2",
                index=1,
                title="第二集片段",
                duration_sec=5,
                video_status="ready",
                video_url="/static/c3.mp4",
            ),
            ProjectClip(
                id="c2",
                project_id="p1",
                episode_id="e1",
                index=2,
                title="片段二",
                duration_sec=5,
                video_status="ready",
                video_url="/static/c2.mp4",
            ),
        ]
    )

    base = starter_graph()
    base["nodes"].append(
        {
            "id": "asset:a1",
            "type": "project_asset",
            "position": {"x": 0, "y": 300},
            "data": {"asset_id": "a1"},
        }
    )
    graph = merge_workspace_media(base, assets, clips, fragments)
    tail_edges = [
        edge for edge in graph["edges"] if edge.get("role") == "tail_frame"
    ]

    assert [
        (edge["source"], edge["target"], edge["kind"])
        for edge in tail_edges
    ] == [
        (
            "workspace-video:clip:c1",
            "workspace-video:clip:c2",
            "workspace_video_tail",
        )
    ]
    validate_graph(graph)


def test_workspace_projection_is_not_persisted_as_canvas_data() -> None:
    _project, assets, _episodes, clips, fragments = _fixture()
    projected = merge_workspace_media(starter_graph(), assets, clips, fragments)
    persisted = strip_workspace_media(projected)

    assert not any(
        node["id"].startswith("workspace-video:") for node in persisted["nodes"]
    )
    assert not any(
        edge["source"].startswith("workspace-video:")
        or edge["target"].startswith("workspace-video:")
        for edge in persisted["edges"]
    )


@pytest.mark.asyncio
async def test_workspace_projection_saves_layout_without_copying_media(monkeypatch) -> None:
    project, assets, episodes, clips, fragments = _fixture()
    clips[0].referenced_asset_ids = []
    row = ProjectCanvasRow(
        project_id=project.id, graph_json=blank_graph(), layout_json={},
        revision=1, updated_at=None,
    )
    monkeypatch.setattr(canvas_api, "_own_project", AsyncMock(return_value=project))
    monkeypatch.setattr(canvas_api, "_canvas_row", AsyncMock(return_value=row))
    monkeypatch.setattr(canvas_api, "_load_graph", AsyncMock(return_value=(assets, episodes, clips, fragments)))
    monkeypatch.setattr(canvas_api, "_recent_node_runs", AsyncMock(return_value={}))
    graph = merge_workspace_media(blank_graph(), assets, clips, fragments)
    graph["nodes"][0]["position"] = {"x": 456, "y": 789}
    graph["nodes"][0]["data"]["model_str"] = "agnes:video"
    graph["nodes"][0]["data"]["params"]["resolution"] = "1080p"
    body = ProjectCanvasIn(**graph, revision=1)
    await canvas_api.save_project_canvas(
        project.id, body, SimpleNamespace(id="u1"), SimpleNamespace(flush=AsyncMock()),
    )
    assert row.graph_json["nodes"] == []
    assert row.layout_json["workspace-video:clip:c1"] == {"x": 456.0, "y": 789.0}
    clips[0].video_url = "/static/replaced.mp4"
    loaded = _canvas_payload(project, row, workspace_entities=(assets, clips, fragments))
    # 11-24：读取时会在最前面加「成片 · N 段」分组框（也是 workspace-video: 前缀），按 id 取片段节点
    node = next(n for n in loaded["nodes"] if n["id"] == "workspace-video:clip:c1")
    assert node["position"] == {"x": 456.0, "y": 789.0}
    assert node["data"]["video_url"] == "/static/replaced.mp4"
    assert node["data"]["model_str"] == "agnes:video"
    assert node["data"]["params"]["resolution"] == "1080p"
    assert node["data"]["params"]["duration"] == 6


def test_workspace_projection_uses_project_aspect_ratio() -> None:
    project, assets, _episodes, clips, fragments = _fixture()
    project.config_json = {"aspect_ratio": "9:16"}
    loaded = _canvas_payload(project, None, workspace_entities=(assets, clips, fragments))
    video = next(node for node in loaded["nodes"] if node["id"].startswith("workspace-video:clip:"))
    assert video["data"]["params"]["ratio"] == "9:16"


def test_frame_capture_accepts_an_exact_video_timestamp(tmp_path) -> None:
    source = tmp_path / "source.mp4"
    target = tmp_path / "frame.jpg"
    assert mock_video_bytes(
        source,
        prompt="canvas frame",
        seconds=2,
        ffmpeg=get_settings().ffmpeg_bin,
    )

    assert storage.grab_frame_at(
        source,
        target,
        at_sec=1.25,
    )
    assert target.is_file()
    assert target.stat().st_size > 0


@pytest.mark.asyncio
async def test_canvas_frame_endpoint_returns_project_user_frame(
    tmp_path, monkeypatch
) -> None:
    async def own_project(_session, _user, _project_id):
        return Project(id="p1", user_id="u1", title="测试项目")

    async def frame_source(_url: str, _workdir):
        return tmp_path / "source.mp4"

    def grab_frame(_source, dest, at_sec):
        assert at_sec == 1.25
        dest.write_bytes(b"frame")
        return True

    monkeypatch.setattr(canvas_api, "_own_project", own_project)
    monkeypatch.setattr(canvas_api, "_frame_source", frame_source)
    # 11-25：截帧前会先看本机有没有 ffmpeg；这里只测接口本身，当作有
    monkeypatch.setattr(canvas_api, "_media_tools_missing", lambda _action: None)
    monkeypatch.setattr(storage, "user_dir", lambda _user_id: tmp_path)
    monkeypatch.setattr(storage, "grab_frame_at", grab_frame)
    monkeypatch.setattr(storage, "public_url", lambda _path: "/static/frame.jpg")

    result = await capture_project_canvas_frame(
        "p1",
        CanvasFrameIn(url="/static/source.mp4", time_sec=1.25),
        SimpleNamespace(id="u1"),
        None,
    )

    assert result == {"url": "/static/frame.jpg"}
    assert len(list(tmp_path.glob("frame_*.jpg"))) == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("operation,kind", [("frame", "image"), ("trim", "video"), ("extract_audio", "audio")])
async def test_canvas_media_can_register_the_result_without_reupload(operation, kind, tmp_path, monkeypatch):
    monkeypatch.setattr(canvas_api, "_own_project", AsyncMock(return_value=Project(id="p1", user_id="u1")))
    monkeypatch.setattr(canvas_api, "_frame_source", AsyncMock(return_value=tmp_path / "source.mp4"))
    monkeypatch.setattr(canvas_api, "_media_tools_missing", lambda _: None)
    monkeypatch.setattr(storage, "user_dir", lambda _: tmp_path)
    monkeypatch.setattr(storage, "static_root", lambda: tmp_path)
    monkeypatch.setattr(storage, "grab_frame_at", lambda src, dest, at_sec: dest.write_bytes(b"result"))
    monkeypatch.setattr(canvas_api, "_run_media_op", lambda src, dest, body: dest.write_bytes(b"result"))
    monkeypatch.setattr(storage, "probe_media", lambda _: {"width": 1280, "height": 720})
    monkeypatch.setattr(storage, "probe_audio", lambda _: {"duration_sec": 2.5})
    assets = []
    session = SimpleNamespace(add=assets.append, flush=AsyncMock())
    user = SimpleNamespace(id="u1")
    fields = {"url": "/static/source.mp4", "asset_title": "片段 01 · 参考"}
    if operation == "frame":
        result = await capture_project_canvas_frame("p1", CanvasFrameIn(**fields), user, session)
    else:
        result = await canvas_api.process_project_canvas_media(
            "p1", CanvasMediaOpIn(**fields, op=operation), user, session
        )
    assert len(assets) == 1
    assert assets[0].user_id == "u1"
    assert assets[0].project_id == "p1"
    assert not assets[0].library_visible
    assert result["asset"]["type"] == kind
    assert result["asset"]["title"] == fields["asset_title"]
    assert result["asset"]["file_size_bytes"] == 6
    assert result["asset"]["url"] == result["url"]
    assert storage.local_path(result["url"]).read_bytes() == b"result"
    assert len(list(tmp_path.iterdir())) == 1
    if kind == "audio":
        assert result["asset"]["duration_sec"] == 2.5
    else:
        assert result["asset"]["width"] == 1280


@pytest.mark.asyncio
async def test_frame_source_reuses_local_static_video(tmp_path, monkeypatch) -> None:
    media_dir = tmp_path / "clips"
    media_dir.mkdir()
    source = media_dir / "source.mp4"
    source.write_bytes(b"video")
    monkeypatch.setattr(storage, "static_root", lambda: tmp_path)

    resolved = await canvas_api._frame_source(
        "/static/clips/source.mp4",
        tmp_path / "work",
    )

    assert resolved == source


@pytest.mark.asyncio
async def test_retry_failed_reuses_an_active_canvas_run(monkeypatch) -> None:
    project = SimpleNamespace(id="p1", user_id="u1")
    old_run = SimpleNamespace(
        graph_json=starter_graph(),
        target_node_id="output-1",
    )
    active_run = SimpleNamespace(id="run-active", status="running")
    user = SimpleNamespace(id="u1")

    async def own_project(_session, _user, _project_id):
        return project

    async def owned_run(_session, _user, _project_id, _run_id):
        return old_run

    async def canvas_row(_session, _project_id):
        return SimpleNamespace(revision=7)

    async def active_canvas_run(_session, _user_id, _project_id):
        return active_run

    async def run_payload(_session, run):
        assert run is active_run
        return {"id": run.id, "status": run.status}

    async def unexpected_create_run(*_args, **_kwargs):
        raise AssertionError("active canvas run must be reused")

    monkeypatch.setattr(canvas_api, "_own_project", own_project)
    monkeypatch.setattr(canvas_api, "_owned_run", owned_run)
    monkeypatch.setattr(canvas_api, "_canvas_row", canvas_row)
    monkeypatch.setattr(canvas_api, "_active_canvas_run", active_canvas_run)
    monkeypatch.setattr(canvas_api, "_run_payload", run_payload)
    monkeypatch.setattr(canvas_api, "create_run", unexpected_create_run)

    result = await canvas_api.retry_failed_project_canvas_nodes(
        "p1",
        "run-old",
        user,
        None,
    )

    assert result == {
        "run": {"id": "run-active", "status": "running"},
        "deduplicated": True,
    }
