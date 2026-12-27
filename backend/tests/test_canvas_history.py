from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest
from sqlalchemy import insert
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.api.project_canvas import _recent_node_runs
from app.models import Asset, CanvasNodeRun, CanvasRun, Project, ProjectAsset
from app.services import canvas_runtime as runtime
from app.services.canvas_graph import build_preview, graph_signatures


@pytest.mark.asyncio
async def test_busy_node_does_not_evict_another_shots_last_take(tmp_path, monkeypatch):
    graph = {"nodes": [{"id": "first", "type": "video_generation", "data": {"prompt": "等火车。"}}], "edges": []}
    original = graph_signatures(graph)["first"]
    start = datetime(2026, 1, 1, tzinfo=timezone.utc)
    engine = create_async_engine("sqlite+aiosqlite://")
    sample = tmp_path / "take.mp4"
    sample.write_bytes(b"x" * (64 * 1024))
    monkeypatch.setattr(runtime.storage, "local_path", lambda url: sample)
    try:
        async with engine.begin() as db:
            for table in [CanvasRun, CanvasNodeRun, Asset]:
                await db.run_sync(table.__table__.create)
            runs, nodes = [], []
            for i in range(805):
                key = "first" if i == 0 else "busy"
                created = start + timedelta(seconds=i)
                runs.append(dict(id=str(i), project_id="project", user_id="user", created_at=created, target_node_id=key))
                nodes.append(dict(run_id=str(i), node_id=key, node_type="video_generation", asset_ids=["take"],
                                  input_signature=original, created_at=created, status="failed" if i == 804 else "succeeded"))
            await db.execute(insert(CanvasRun), runs)
            await db.execute(insert(CanvasNodeRun), nodes)
            await db.execute(insert(Asset), [dict(id="take", type="video", user_id="user", url="take.mp4")])
        async with async_sessionmaker(engine)() as session:
            previous = await runtime.latest_successful_nodes(session, "user", "project")
            assert set(previous) == {"first", "busy"}
            assert previous["busy"]["run_id"] == "803"
            latest = await _recent_node_runs(session, "user", "project")
            assert set(latest) == {"first", "busy"}
            assert latest["busy"].status == "failed"
            preview = await runtime.preview_run(session, graph=graph, user_id="user", project_id="project",
                                                target_node_id="first", all_nodes=False)
            assert preview["reuse_count"] == 1
            assert preview["estimated_credits"] == 0
            assert not await runtime.latest_successful_nodes(session, "other", "project")
            assert not await runtime.latest_successful_nodes(session, "user", "other")
    finally:
        await engine.dispose()


def test_preview_counts_local_workflow_nodes_without_calling_them_cloud_tasks():
    graph = {
        "nodes": [
            {"id": "local", "type": "image_generation", "data": {"execution_engine": "comfyui"}},
            {"id": "lan", "type": "video_generation", "data": {"execution_engine": "comfyui", "connection_pool": "lan"}},
            {"id": "cloud", "type": "video_generation", "data": {"execution_engine": "comfyui", "connection_pool": "cloud"}},
            {"id": "api", "type": "video_generation", "data": {}},
        ],
        "edges": [],
    }
    preview = build_preview(graph, target_node_id=None, target_node_ids=["local", "lan", "cloud", "api"], all_nodes=False)
    assert (preview["local_tasks"], preview["cloud_tasks"]) == (2, 2)
    assert preview["estimated_credits"] == 12


@pytest.mark.asyncio
@pytest.mark.parametrize("kind,role", [
    ("capture", "first_frame"), ("character", "reference"),
    ("cached", "reference"), ("legacy", "reference"), ("legacy", "first_frame"),
])
async def test_missing_bound_image_only_blocks_the_affected_shot(tmp_path, monkeypatch, kind, role):
    data = {"label": "林一", "asset_id": "portrait"}
    if kind == "capture":
        data["params"] = {"size": "原帧"}
    elif kind in {"cached", "legacy"}:
        data = {"label": "林一", "prompt": "角色定妆"}
    else:
        data["asset_kind"] = kind
    graph = {
        "nodes": [
            {"id": "ref", "type": "project_asset" if kind == "character" else "image_generation", "data": data},
            {"id": "scene", "type": "video_generation", "data": {"label": "站台", "prompt": "挥手。"}},
            {"id": "other", "type": "video_generation", "data": {"prompt": "空镜。"}},
        ],
        "edges": [{"id": "edge", "source": "ref", "target": "scene", "role": role}],
    }
    args = dict(graph=graph, user_id="user", project_id="project", all_nodes=False)
    monkeypatch.setattr(runtime.storage, "static_root", lambda: tmp_path)
    engine = create_async_engine("sqlite+aiosqlite://")
    try:
        async with engine.begin() as db:
            for table in [CanvasRun, CanvasNodeRun, Asset]:
                await db.run_sync(table.__table__.create)
            if kind in {"cached", "legacy"}:
                await db.execute(insert(CanvasRun).values(id="run", project_id="project", user_id="user", target_node_id="ref"))
                await db.execute(insert(CanvasNodeRun).values(
                    run_id="run", node_id="ref", node_type="image_generation", status="succeeded",
                    input_signature=graph_signatures(graph)["ref"],
                    asset_ids=[] if kind == "legacy" else ["portrait"],
                    result_json={"asset_ids": ["portrait"]} if kind == "legacy" else {},
                ))
        async with async_sessionmaker(engine)() as session:
            async def preview():
                return await runtime.preview_run(session, **args, target_node_id="scene")

            assert (await runtime.preview_run(session, **args, target_node_id="other"))["rerun_count"] == 1
            with pytest.raises(ValueError, match="站台.*林一"):
                await preview()
            asset = Asset(id="portrait", user_id="user", type="image", url="/static/face.jpg")
            session.add(asset)
            await session.flush()
            with pytest.raises(ValueError, match="站台.*林一"):
                await preview()
            (tmp_path / "face.jpg").write_bytes(b"still")
            assert (await preview())["rerun_count"] == 1
            if kind == "legacy":
                previous = await runtime.latest_successful_nodes(session, "user", "project")
                assert previous["ref"]["asset_ids"] == ["portrait"]
            asset.deleted_at = datetime.now(timezone.utc)
            await session.flush()
            with pytest.raises(ValueError, match="站台.*林一"):
                await runtime.create_run(session, graph=graph, user=SimpleNamespace(id="user"),
                                         project=SimpleNamespace(id="project"), revision=1,
                                         target_node_id="scene", all_nodes=False)
    finally:
        await engine.dispose()


@pytest.mark.asyncio
async def test_canvas_reference_uses_the_active_look_and_freezes_it_for_this_run(tmp_path, monkeypatch):
    graph = {
        "nodes": [
            {"id": "actor", "type": "project_asset", "data": {
                "label": "顾辰", "asset_kind": "character", "project_asset_id": "role",
                "asset_id": "old", "asset_url": "/static/old.jpg",
            }},
            {"id": "shot", "type": "video_generation", "data": {"label": "下车", "prompt": "顾辰拿起行李。"}},
            {"id": "other", "type": "video_generation", "data": {"prompt": "空镜。"}},
        ],
        "edges": [{"id": "link", "source": "actor", "target": "shot", "role": "reference"}],
    }
    monkeypatch.setattr(runtime.storage, "static_root", lambda: tmp_path)
    engine = create_async_engine("sqlite+aiosqlite://")
    try:
        async with engine.begin() as db:
            for table in [CanvasRun, CanvasNodeRun, Asset, Project, ProjectAsset]:
                await db.run_sync(table.__table__.create)
        async with async_sessionmaker(engine)() as session:
            project = Project(id="project", user_id="user")
            actor = ProjectAsset(id="role", project_id=project.id, name="顾辰", kind="character",
                                 image_url="/static/new.jpg", asset_id="old")
            session.add_all([project, actor])
            for key, owner in [("old", "user"), ("new", "user"), ("other", "other-user")]:
                (tmp_path / f"{key}.jpg").write_bytes(b"picture")
                session.add(Asset(id=key, type="image", user_id=owner, url=f"/static/{key}.jpg"))
            await session.flush()
            params = dict(graph=graph, project=project, user=SimpleNamespace(id="user"), revision=1,
                          target_node_id="shot", all_nodes=False)
            run = await runtime.create_run(session, **params)
            ref = run.graph_json["nodes"][0]["data"]
            assert (ref["asset_id"], ref["asset_url"]) == ("new", "/static/new.jpg")
            assert graph["nodes"][0]["data"]["asset_id"] == "old"
            assert graph_signatures(graph)["shot"] != graph_signatures(run.graph_json)["shot"]
            for url in (None, "/static/other.jpg"):
                actor.image_url = url
                await session.flush()
                with pytest.raises(ValueError, match="下车.*顾辰"):
                    await runtime.create_run(session, **params)
                preview = await runtime.preview_run(session, user_id="user", project_id="project",
                                                    graph=graph, target_node_id="other", all_nodes=False)
                assert preview["rerun_count"] == 1
            assert ref["asset_id"] == "new"
    finally:
        await engine.dispose()


@pytest.mark.parametrize("cached_order,expected", [
    (["start", "b", "a"], "reuse"),
    (["start", "a", "b"], "run"),
])
def test_cache_and_composition_share_branch_order_and_only_include_the_shared_shot_once(cached_order, expected):
    graph = {
        "nodes": [
            {"id": key, "type": "output" if key == "end" else "video_generation", "data": {"prompt": key}}
            for key in ["start", "a", "b", "end"]
        ],
        "edges": [
            {"id": "intro-a", "source": "start", "target": "a"},
            {"id": "intro-b", "source": "start", "target": "b"},
            {"id": "b-end", "source": "b", "target": "end"},
            {"id": "a-end", "source": "a", "target": "end"},
        ],
    }
    signatures = graph_signatures(graph)
    rows = {key: SimpleNamespace(asset_ids=[key]) for key in signatures}
    assert runtime._ordered_upstream_assets(graph, "end", rows) == ["start", "b", "a"]
    previous = {key: dict(asset_ids=[key], input_signature=value, status="succeeded")
                for key, value in signatures.items()}
    previous["end"]["result"] = {"source_asset_ids": cached_order}
    preview = build_preview(graph, target_node_id="end", all_nodes=False, previous=previous)
    assert preview["entries"][-1]["action"] == expected
