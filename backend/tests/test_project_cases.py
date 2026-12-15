import hashlib
import io
import json
import zipfile
from pathlib import Path

import httpx
import pytest

from app.services import storage, project_cases


def _bundle(media: bytes, *, media_path: str = "media/image/demo.png") -> io.BytesIO:
    manifest = {
        "format": project_cases.CASE_FORMAT,
        "version": project_cases.CASE_VERSION,
        "project": {"id": "old-project", "title": "案例"},
        "workspace": {},
        "assets": [],
        "canvas": None,
        "runs": {},
        "media": [
            {
                "path": media_path,
                "kind": "image",
                "sha256": hashlib.sha256(media).hexdigest(),
                "size": len(media),
                "source_urls": ["/static/old/demo.png"],
            }
        ],
    }
    output = io.BytesIO()
    with zipfile.ZipFile(output, "w") as archive:
        archive.writestr(
            project_cases.MANIFEST_NAME,
            json.dumps(manifest, ensure_ascii=False),
        )
        archive.writestr(media_path, media)
    output.seek(0)
    return output


def test_extract_case_writes_media_and_maps_source_url(tmp_path, monkeypatch) -> None:
    monkeypatch.setattr(storage, "static_root", lambda: tmp_path)

    manifest, replacements = project_cases._extract_case(
        _bundle(b"image-bytes"),
        user_id="user-1",
        project_id="project-1",
    )

    assert manifest["project"]["title"] == "案例"
    assert replacements["/static/old/demo.png"].startswith(
        "/static/generated/user-1/cases/project-1/"
    )
    imported = storage.local_path(replacements["/static/old/demo.png"])
    assert imported is not None
    assert imported.read_bytes() == b"image-bytes"


def test_extract_case_rejects_path_traversal(tmp_path, monkeypatch) -> None:
    monkeypatch.setattr(storage, "static_root", lambda: tmp_path)

    with pytest.raises(project_cases.CasePackageError, match="非法文件路径"):
        project_cases._extract_case(
            _bundle(b"x", media_path="../escape.png"),
            user_id="user-1",
            project_id="project-1",
        )

    assert not (tmp_path / "generated" / "user-1" / "cases" / "project-1").exists()


def test_extract_case_rejects_hash_mismatch(tmp_path, monkeypatch) -> None:
    monkeypatch.setattr(storage, "static_root", lambda: tmp_path)
    bundle = _bundle(b"right")
    with zipfile.ZipFile(bundle, "a") as archive:
        manifest = json.loads(archive.read(project_cases.MANIFEST_NAME))
        manifest["media"][0]["sha256"] = "0" * 64
        archive.writestr(project_cases.MANIFEST_NAME, json.dumps(manifest))
    bundle.seek(0)

    with pytest.raises(project_cases.CasePackageError, match="完整性校验失败"):
        project_cases._extract_case(
            bundle,
            user_id="user-1",
            project_id="project-1",
        )


def test_import_rewrites_ids_inside_node_and_prompt_references() -> None:
    manifest = {
        "project": {"id": "project-old"},
        "canvas": {"id": "canvas-old", "project_id": "project-old"},
        "workspace": {"project_assets": [{"id": "asset-old"}]},
        "runs": {"node_runs": [{"id": "run-old"}]},
        "assets": [{"id": "media-old"}],
    }
    mapping = project_cases._entity_id_map(manifest, "project-new")
    value = {
        "node": "asset:asset-old",
        "prompt": "引用 asset-old / media-old",
        "project": "project-old",
    }

    rewritten = project_cases._rewrite_value(value, mapping)

    assert rewritten["node"].endswith(mapping["asset-old"])
    assert mapping["media-old"] in rewritten["prompt"]
    assert rewritten["project"] == "project-new"
    assert len(set(mapping.values())) == len(mapping)


def test_case_summary_uses_longest_video_as_online_preview() -> None:
    manifest = {
        "project": {
            "id": "project-1",
            "title": "完整案例",
            "description": "在线预览",
        },
        "canvas": {
            "graph_json": {
                "nodes": [{"id": "node-1"}, {"id": "node-2"}],
                "edges": [{"id": "edge-1"}],
            }
        },
        "assets": [
            {
                "id": "image-1",
                "type": "image",
                "url": "/static/generated/demo.png",
            },
            {
                "id": "video-short",
                "type": "video",
                "url": "/static/generated/short.mp4",
                "duration_sec": 5,
            },
            {
                "id": "video-final",
                "type": "video",
                "url": "/static/generated/final.mp4",
                "duration_sec": 61,
            },
        ],
        "counts": {"assets": 3, "media": 3},
        "media": [],
    }

    summary = project_cases._case_summary(
        manifest,
        source="r2",
        case_id="project-1",
    )

    assert summary["cover_url"] == "/static/generated/final.mp4"
    assert summary["duration_sec"] == 61
    assert summary["node_count"] == 2
    assert summary["edge_count"] == 1
    assert summary["video_count"] == 2
    assert summary["preview_media"][0]["id"] == "video-final"


def test_remote_media_replacements_map_every_source_url() -> None:
    manifest = {
        "media": [
            {
                "path": "media/video/final.mp4",
                "source_urls": [
                    "/static/generated/final.mp4",
                    "https://old.example.com/final.mp4",
                ],
            }
        ]
    }

    replacements = project_cases._remote_media_replacements(
        manifest,
        "https://cdn.example.com/shotfilm/cases/demo/",
    )

    assert replacements == {
        "/static/generated/final.mp4": (
            "https://cdn.example.com/shotfilm/cases/demo/media/video/final.mp4"
        ),
        "https://old.example.com/final.mp4": (
            "https://cdn.example.com/shotfilm/cases/demo/media/video/final.mp4"
        ),
    }


def test_remote_media_replacements_accepts_media_base_with_prefix() -> None:
    manifest = {
        "media": [
            {
                "path": "media/video/final.mp4",
                "source_urls": ["/static/generated/final.mp4"],
            }
        ]
    }

    replacements = project_cases._remote_media_replacements(
        manifest,
        "https://cdn.example.com/shotfilm/cases/demo/media/",
    )

    assert replacements["/static/generated/final.mp4"] == (
        "https://cdn.example.com/shotfilm/cases/demo/media/video/final.mp4"
    )


@pytest.mark.asyncio
async def test_download_remote_case_media_writes_local_files_and_maps_urls(
    tmp_path,
    monkeypatch,
) -> None:
    monkeypatch.setattr(storage, "static_root", lambda: tmp_path)
    payloads = {
        "image": b"image-bytes",
        "video": b"video-bytes",
    }
    manifest = {
        "media": [
            {
                "path": "media/image/demo.png",
                "kind": "image",
                "sha256": hashlib.sha256(payloads["image"]).hexdigest(),
                "size": len(payloads["image"]),
                "source_urls": ["/static/old/demo.png"],
            },
            {
                "path": "media/video/demo.mp4",
                "kind": "video",
                "sha256": hashlib.sha256(payloads["video"]).hexdigest(),
                "size": len(payloads["video"]),
                "source_urls": [
                    "/static/old/demo.mp4",
                    "https://old.example.com/demo.mp4",
                ],
            },
        ]
    }

    def handler(request: httpx.Request) -> httpx.Response:
        body = payloads[request.url.path.rsplit("/", 2)[-2]]
        return httpx.Response(200, content=body)

    real_client = httpx.AsyncClient

    def client_factory(*args, **kwargs):
        kwargs["transport"] = httpx.MockTransport(handler)
        return real_client(*args, **kwargs)

    monkeypatch.setattr(project_cases.httpx, "AsyncClient", client_factory)

    progress_events: list[dict] = []
    replacements, root = await project_cases._download_remote_case_media(
        manifest,
        "https://cdn.example.com/cases/demo/media/",
        user_id="user-1",
        project_id="project-1",
        progress_callback=progress_events.append,
    )

    assert root == tmp_path / "generated" / "user-1" / "cases" / "project-1"
    assert progress_events[0]["total_files"] == 2
    assert any(event["completed_files"] == 2 for event in progress_events)
    assert progress_events[-1]["stage"] == "importing"
    assert progress_events[-1]["percent"] == 97
    for source_url, public_url in replacements.items():
        imported = storage.local_path(public_url)
        assert imported is not None and imported.is_file()
        if source_url.endswith(".png"):
            assert imported.read_bytes() == payloads["image"]
        else:
            assert imported.read_bytes() == payloads["video"]
    assert replacements["/static/old/demo.png"].endswith(".png")
    assert (
        replacements["/static/old/demo.mp4"]
        == replacements["https://old.example.com/demo.mp4"]
    )


@pytest.mark.asyncio
async def test_download_remote_case_media_removes_partial_files_on_failure(
    tmp_path,
    monkeypatch,
) -> None:
    monkeypatch.setattr(storage, "static_root", lambda: tmp_path)
    manifest = {
        "media": [
            {
                "path": "media/image/demo.png",
                "sha256": hashlib.sha256(b"expected").hexdigest(),
                "size": len(b"expected"),
                "source_urls": ["/static/old/demo.png"],
            }
        ]
    }

    def handler(_request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, content=b"wrong")

    real_client = httpx.AsyncClient

    def client_factory(*args, **kwargs):
        kwargs["transport"] = httpx.MockTransport(handler)
        return real_client(*args, **kwargs)

    monkeypatch.setattr(project_cases.httpx, "AsyncClient", client_factory)

    with pytest.raises(
        project_cases.CasePackageError,
        match="完整性校验失败",
    ):
        await project_cases._download_remote_case_media(
            manifest,
            "https://cdn.example.com/cases/demo/media/",
            user_id="user-1",
            project_id="project-1",
        )

    assert not (
        tmp_path / "generated" / "user-1" / "cases" / "project-1"
    ).exists()
