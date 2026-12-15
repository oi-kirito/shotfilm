from io import BytesIO
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from starlette.datastructures import Headers, UploadFile

from app.api import assets
from app.models import Project


class FakeSession:
    def __init__(self):
        self.added = []

    async def get(self, model, item_id):
        assert model is Project
        return Project(id=item_id, user_id="user-1", title="测试项目")

    def add(self, item):
        self.added.append(item)

    async def flush(self):
        return None


def upload_file(name: str) -> UploadFile:
    return UploadFile(
        file=BytesIO(b"media"),
        filename=name,
        headers=Headers({"content-type": "application/octet-stream"}),
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("filename", "expected_type"),
    [
        ("still.png", "image"),
        ("clip.mp4", "video"),
        ("voice.mp3", "audio"),
    ],
)
async def test_canvas_upload_accepts_image_video_and_audio(
    filename, expected_type, monkeypatch
) -> None:
    session = FakeSession()
    monkeypatch.setattr(
        assets.storage,
        "save_upload",
        lambda _user_id, name, _data: (Path(name), f"/static/{name}"),
    )
    monkeypatch.setattr(assets.storage, "probe_media", lambda _path: {"width": 1280})
    monkeypatch.setattr(assets.storage, "probe_audio", lambda _path: {"duration_sec": 2})
    monkeypatch.setattr(assets.storage, "mime_of", lambda _path: "application/octet-stream")
    monkeypatch.setattr(assets, "asset_out", lambda asset: {"type": asset.type})

    result = await assets.upload(
        user=SimpleNamespace(id="user-1"),
        session=session,
        file=upload_file(filename),
        project_id="project-1",
    )

    assert result["asset"]["type"] == expected_type
    assert session.added[0].project_id == "project-1"


@pytest.mark.asyncio
async def test_canvas_upload_rejects_unknown_files(monkeypatch) -> None:
    called = False

    def save_upload(*_args):
        nonlocal called
        called = True

    monkeypatch.setattr(assets.storage, "save_upload", save_upload)

    with pytest.raises(HTTPException) as error:
        await assets.upload(
            user=SimpleNamespace(id="user-1"),
            session=FakeSession(),
            file=upload_file("archive.zip"),
            project_id="project-1",
        )

    assert error.value.status_code == 415
    assert not called
