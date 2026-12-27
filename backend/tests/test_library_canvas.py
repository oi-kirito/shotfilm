from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from pydantic import ValidationError
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.api.projects import create_project
from app.models import Asset, Base, Project, ProjectCanvas, TaskRun, utcnow
from app.schemas import ProjectIn
from app.services.canvas_graph import validate_graph


@pytest.mark.asyncio
async def test_canvas_from_library_is_ordered_owned_and_atomic():
    engine = create_async_engine("sqlite+aiosqlite://")
    try:
        async with engine.begin() as connection:
            await connection.run_sync(Base.metadata.create_all)
        async with async_sessionmaker(engine, expire_on_commit=False)() as session:
            user = SimpleNamespace(id="me")
            session.add_all([
                Asset(id="sound", user_id="me", type="audio", title="环境音", url="/static/rain.wav"),
                Asset(id="v", user_id="me", type="video", url="/static/train.mp4", project_id="old"),
                Asset(id="p", user_id="me", type="image", width=480, height=800, url="/static/actor.png"),
                Asset(id="other", user_id="other-user", type="image", url="/static/secret.png"),
                Asset(id="deleted", user_id="me", deleted_at=utcnow(), type="image", url="/static/old.png"),
                Asset(id="file", user_id="me", type="text", url="/static/source.txt"),
            ])
            await session.flush()
            for invalid in ("other", "deleted", "gone", "file"):
                with pytest.raises(HTTPException) as exc:
                    await create_project(ProjectIn(canvas_asset_ids=["p", invalid]), user, session)
                assert exc.value.status_code == 422
                assert "secret" not in str(exc.value.detail)
            assert await session.scalar(select(func.count()).select_from(Project)) == 0

            out = await create_project(ProjectIn(title="雨夜", canvas_asset_ids=["v", "p", "sound", "v"]), user, session)
            project_id = out["project"]["id"]
            row = await session.scalar(select(ProjectCanvas).where(ProjectCanvas.project_id == project_id))
            graph = row.graph_json
            validate_graph(graph)
            assert not graph["edges"]
            nodes = graph["nodes"]
            assert [n["data"]["asset_id"] for n in nodes] == ["v", "p", "sound"]
            assert all(n["type"] == "project_asset" for n in nodes)
            assert len({(n["position"]["x"], n["position"]["y"]) for n in nodes}) == 3
            assert nodes[0]["data"]["video_url"] == "/static/train.mp4"
            assert nodes[0]["data"]["library_source"]["project_id"] == "old"
            assert nodes[1]["data"]["asset_url"] == "/static/actor.png"
            assert nodes[1]["data"]["params"]["ratio"] == "480:800"
            assert nodes[2]["data"]["audio_url"] == "/static/rain.wav"
            assert nodes[2]["data"]["label"] == "环境音"
            assert (await session.get(Asset, "v")).project_id == "old"
            assert await session.scalar(select(func.count()).select_from(TaskRun)) == 0
            assert await session.scalar(select(func.count()).select_from(Asset)) == 6
    finally:
        await engine.dispose()


def test_canvas_creation_rejects_more_than_one_picker_batch():
    with pytest.raises(ValidationError):
        ProjectIn(canvas_asset_ids=[str(i) for i in range(31)])
