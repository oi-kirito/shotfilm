"""项目案例包：完整导出、导入项目及其本地媒体。"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import os
import re
import shutil
import tempfile
import time
import uuid
import zipfile
from datetime import datetime, timezone
from functools import lru_cache
from pathlib import Path
from typing import Any, BinaryIO, Callable
from urllib.parse import quote, unquote, urljoin, urlsplit

import httpx
from sqlalchemy import DateTime, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import get_settings
from app.models import (
    Asset,
    CanvasNodeRun,
    CanvasRun,
    Project,
    ProjectAsset,
    ProjectCanvas,
    ProjectClip,
    ProjectClipVersion,
    ProjectEpisode,
    ProjectFragment,
    ProjectFragmentVersion,
    ProjectScript,
    User,
)
from app.services import storage
from app.services.canvas_graph import _ordered_video_source_ids, graph_signatures

CASE_FORMAT = "shotfilm-project-case"
CASE_VERSION = 1
MANIFEST_NAME = "manifest.json"
CHUNK_SIZE = 4 * 1024 * 1024
MAX_MANIFEST_BYTES = 64 * 1024 * 1024
MAX_MEDIA_FILES = 10_000
REMOTE_CATALOG_TTL_SEC = 30.0
_remote_catalog_cache: tuple[float, list[dict[str, Any]]] | None = None
logger = logging.getLogger(__name__)


class CasePackageError(ValueError):
    pass


CaseCopyProgress = dict[str, Any]
CaseCopyProgressCallback = Callable[[CaseCopyProgress], None]


def _json_value(value: Any) -> Any:
    if isinstance(value, datetime):
        return value.isoformat()
    return value


def _dump(row: Any) -> dict[str, Any]:
    """只导出模型列，避免把 ORM 关系或进程内状态带进案例包。"""
    return {
        column.key: _json_value(getattr(row, column.key))
        for column in row.__table__.columns
        if column.key not in ("created_at", "updated_at")
    }


def _walk_strings(value: Any):
    if isinstance(value, str):
        yield value
    elif isinstance(value, list):
        for item in value:
            yield from _walk_strings(item)
    elif isinstance(value, dict):
        for item in value.values():
            yield from _walk_strings(item)


def _asset_kind(asset: dict[str, Any]) -> str:
    kind = str(asset.get("type") or asset.get("kind") or "").lower()
    if kind in {"image", "video", "audio"}:
        return kind
    suffix = Path(urlsplit(str(asset.get("url") or "")).path).suffix.lower()
    if suffix in storage.IMAGE_EXT:
        return "image"
    if suffix in storage.VIDEO_EXT:
        return "video"
    if suffix in storage.AUDIO_EXT:
        return "audio"
    return "file"


def _case_media_item(asset: dict[str, Any]) -> dict[str, Any]:
    kind = _asset_kind(asset)
    return {
        "id": str(asset.get("id") or asset.get("url") or ""),
        "kind": kind,
        "url": str(asset.get("cdn_url") or asset.get("url") or ""),
        "thumbnail_url": asset.get("thumbnail_url"),
        "title": str(asset.get("title") or asset.get("source_model_label") or ""),
        "width": asset.get("width"),
        "height": asset.get("height"),
        "duration_sec": asset.get("duration_sec"),
    }


def _case_summary(
    manifest: dict[str, Any],
    *,
    source: str,
    case_id: str,
    manifest_url: str | None = None,
    media_base_url: str | None = None,
    archive_path: Path | None = None,
    size_bytes: int = 0,
    updated_at: datetime | None = None,
) -> dict[str, Any]:
    project = manifest.get("project") or {}
    graph = (manifest.get("canvas") or {}).get("graph_json") or {}
    nodes = graph.get("nodes") if isinstance(graph.get("nodes"), list) else []
    edges = graph.get("edges") if isinstance(graph.get("edges"), list) else []
    assets = [
        dict(asset)
        for asset in manifest.get("assets") or []
        if isinstance(asset, dict) and (asset.get("url") or asset.get("cdn_url"))
    ]
    media_items = [_case_media_item(asset) for asset in assets]
    videos = [item for item in media_items if item["kind"] == "video"]
    images = [item for item in media_items if item["kind"] == "image"]
    audios = [item for item in media_items if item["kind"] == "audio"]
    videos.sort(
        key=lambda item: float(item.get("duration_sec") or 0),
        reverse=True,
    )
    featured = videos[0] if videos else None

    generated = [
        item
        for item in videos + images
        if "/static/generated/" in str(item.get("url") or "")
    ]
    ordered = [featured, *generated, *images, *videos]
    previews: list[dict[str, Any]] = []
    seen: set[str] = set()
    for item in ordered:
        if not item or not item.get("url") or item["id"] in seen:
            continue
        seen.add(item["id"])
        previews.append(item)
        if len(previews) >= 10:
            break

    counts = manifest.get("counts") or {}
    return {
        "id": case_id,
        "title": str(project.get("title") or "ShotFilm 案例"),
        "description": str(project.get("description") or ""),
        "cover_url": featured["url"] if featured else (previews[0]["url"] if previews else ""),
        "preview_url": featured["url"] if featured else "",
        "duration_sec": featured.get("duration_sec") if featured else None,
        "node_count": len(nodes),
        "edge_count": len(edges),
        "asset_count": int(counts.get("assets") or len(assets)),
        "image_count": len(images),
        "video_count": len(videos),
        "audio_count": len(audios),
        "media_count": int(counts.get("media") or len(previews)),
        "preview_media": previews,
        "source": source,
        "manifest_url": manifest_url,
        "media_base_url": media_base_url,
        "size_bytes": size_bytes,
        "updated_at": (updated_at or datetime.now(timezone.utc)).isoformat(),
        "_archive_path": str(archive_path) if archive_path else "",
    }


def _validate_manifest(manifest: Any) -> dict[str, Any]:
    if not isinstance(manifest, dict):
        raise CasePackageError("案例索引损坏")
    if manifest.get("format") != CASE_FORMAT:
        raise CasePackageError("案例格式不正确")
    if manifest.get("version") != CASE_VERSION:
        raise CasePackageError("案例版本不受支持")
    if not isinstance(manifest.get("project"), dict):
        raise CasePackageError("案例缺少项目信息")
    media = manifest.get("media")
    if not isinstance(media, list) or len(media) > MAX_MEDIA_FILES:
        raise CasePackageError("案例媒体清单不正确")
    return manifest


@lru_cache(maxsize=64)
def _local_case_summary_cached(
    path_text: str,
    modified_ns: int,
    size_bytes: int,
) -> dict[str, Any]:
    path = Path(path_text)
    with zipfile.ZipFile(path) as archive:
        manifest = _validate_manifest(
            json.loads(archive.read(MANIFEST_NAME).decode("utf-8"))
        )
    case_id = str((manifest.get("project") or {}).get("id") or "")
    if not case_id:
        raise CasePackageError("案例缺少项目 ID")
    return _case_summary(
        manifest,
        source="local",
        case_id=case_id,
        archive_path=path,
        size_bytes=size_bytes,
        updated_at=datetime.fromtimestamp(
            modified_ns / 1_000_000_000,
            tz=timezone.utc,
        ),
    )


def _local_case_catalog() -> list[dict[str, Any]]:
    root = Path(get_settings().project_case_dir)
    if not root.is_dir():
        return []
    items: dict[str, dict[str, Any]] = {}
    for path in sorted(root.glob("*.shotfilm-case.zip")):
        if not path.is_file():
            continue
        stat = path.stat()
        try:
            item = _local_case_summary_cached(
                str(path.resolve()),
                stat.st_mtime_ns,
                stat.st_size,
            )
        except (CasePackageError, OSError, KeyError, ValueError, zipfile.BadZipFile) as exc:
            logger.warning("跳过无效案例包 %s: %s", path, exc)
            continue
        items.setdefault(str(item["id"]), dict(item))
    return list(items.values())


async def _remote_case_catalog() -> list[dict[str, Any]]:
    global _remote_catalog_cache
    url = get_settings().project_case_catalog_url.strip()
    if not url:
        return []
    now = time.monotonic()
    if (
        _remote_catalog_cache is not None
        and now - _remote_catalog_cache[0] < REMOTE_CATALOG_TTL_SEC
    ):
        return [dict(item) for item in _remote_catalog_cache[1]]
    try:
        async with httpx.AsyncClient(timeout=3.0, follow_redirects=True) as client:
            response = await client.get(url)
            response.raise_for_status()
            payload = response.json()
        raw_cases = payload.get("cases") if isinstance(payload, dict) else None
        if not isinstance(raw_cases, list):
            raise CasePackageError("在线案例索引格式不正确")
        cases: list[dict[str, Any]] = []
        for raw in raw_cases:
            if not isinstance(raw, dict):
                continue
            case_id = str(raw.get("id") or "").strip()
            if not case_id:
                continue
            item = dict(raw)
            item["id"] = case_id
            item["source"] = "r2"
            manifest_url = str(item.get("manifest_url") or "").strip()
            if manifest_url:
                item["manifest_url"] = urljoin(url, manifest_url)
            item.setdefault("preview_media", [])
            cases.append(item)
    except Exception as exc:  # noqa: BLE001 - 在线目录不可用时必须回退本地案例
        logger.info("在线案例目录不可用，使用本地案例：%s", exc)
        cases = []
    _remote_catalog_cache = (now, cases)
    return [dict(item) for item in cases]


async def list_public_project_cases() -> list[dict[str, Any]]:
    merged: dict[str, dict[str, Any]] = {
        str(item["id"]): item for item in _local_case_catalog()
    }
    for item in await _remote_case_catalog():
        merged[str(item["id"])] = item
    return [
        {key: value for key, value in item.items() if not key.startswith("_")}
        for item in merged.values()
    ]


async def get_public_project_case(case_id: str) -> dict[str, Any]:
    for item in await list_public_project_cases():
        if item.get("id") == case_id:
            return item
    raise LookupError("案例不存在")


def _remote_media_url(media_base_url: str, path: str) -> str:
    base = media_base_url.rstrip("/") + "/"
    relative = path.strip().lstrip("/")
    if urlsplit(base).path.rstrip("/").endswith("/media") and relative.startswith(
        "media/"
    ):
        relative = relative[len("media/") :]
    return urljoin(base, quote(relative, safe="/"))


def _remote_media_replacements(
    manifest: dict[str, Any],
    media_base_url: str,
) -> dict[str, str]:
    replacements: dict[str, str] = {}
    for item in manifest.get("media") or []:
        if not isinstance(item, dict):
            continue
        path = str(item.get("path") or "").strip()
        if not path:
            continue
        target = _remote_media_url(media_base_url, path)
        for source_url in item.get("source_urls") or []:
            if isinstance(source_url, str) and source_url:
                replacements[source_url] = target
    return replacements


async def _download_remote_case_media(
    manifest: dict[str, Any],
    media_base_url: str,
    *,
    user_id: str,
    project_id: str,
    progress_callback: CaseCopyProgressCallback | None = None,
) -> tuple[dict[str, str], Path]:
    """在线案例媒体落入桌面端本地静态目录，返回 URL 重写表。"""
    root = storage.user_dir(user_id) / "cases" / project_id
    if root.exists():
        raise CasePackageError("案例临时目录冲突")
    root.mkdir(parents=True)

    semaphore = asyncio.Semaphore(4)
    downloaded: list[tuple[dict[str, Any], str]] = []
    media_items = [
        item for item in manifest.get("media") or [] if isinstance(item, dict)
    ]
    total_files = len(media_items)
    total_bytes = sum(max(0, int(item.get("size") or 0)) for item in media_items)
    progress: CaseCopyProgress = {
        "stage": "downloading",
        "percent": 0,
        "downloaded_bytes": 0,
        "total_bytes": total_bytes,
        "completed_files": 0,
        "total_files": total_files,
        "message": "正在下载完整素材",
    }
    last_progress_at = 0.0

    def publish_progress(
        *,
        message: str | None = None,
        stage: str | None = None,
        percent: int | None = None,
        force: bool = False,
    ) -> None:
        nonlocal last_progress_at
        if progress_callback is None:
            return
        now = time.monotonic()
        if not force and now - last_progress_at < 0.1:
            return
        if stage is not None:
            progress["stage"] = stage
        if message is not None:
            progress["message"] = message
        if percent is not None:
            progress["percent"] = max(0, min(100, percent))
        elif progress["stage"] == "downloading":
            ratio = (
                progress["downloaded_bytes"] / progress["total_bytes"]
                if progress["total_bytes"] > 0
                else 0
            )
            progress["percent"] = min(96, int(ratio * 96))
        last_progress_at = now
        progress_callback(dict(progress))

    publish_progress(force=True)

    async def download_one(
        client: httpx.AsyncClient,
        item: dict[str, Any],
    ) -> tuple[dict[str, Any], str]:
        raw_path = str(item.get("path") or "").strip()
        archive_path = _safe_archive_path(raw_path)
        source_url = _remote_media_url(media_base_url, raw_path)
        expected_size = int(item.get("size") or 0)
        expected_digest = str(item.get("sha256") or "").lower()
        if expected_size <= 0 or not re.fullmatch(r"[0-9a-f]{64}", expected_digest):
            raise CasePackageError("案例媒体清单校验失败")

        suffix = archive_path.suffix.lower() or ".bin"
        destination = root / f"media_{expected_digest[:24]}{suffix}"
        partial = destination.with_name(destination.name + ".part")
        digest = hashlib.sha256()
        written = 0
        try:
            async with semaphore:
                async with client.stream("GET", source_url) as response:
                    response.raise_for_status()
                    with partial.open("wb") as output:
                        async for chunk in response.aiter_bytes(CHUNK_SIZE):
                            written += len(chunk)
                            if written > expected_size:
                                raise CasePackageError("案例媒体大小校验失败")
                            digest.update(chunk)
                            output.write(chunk)
                            progress["downloaded_bytes"] += len(chunk)
                            publish_progress()
                if written != expected_size or digest.hexdigest() != expected_digest:
                    raise CasePackageError("案例媒体完整性校验失败")
                os.replace(partial, destination)
                progress["completed_files"] += 1
                publish_progress(message=f"正在复制 {archive_path.name}", force=True)
        except Exception as exc:
            partial.unlink(missing_ok=True)
            if isinstance(exc, CasePackageError):
                raise
            raise CasePackageError(
                f"案例媒体下载失败：{archive_path.name}"
            ) from exc
        return item, _url_for_local_file(destination)

    try:
        timeout = httpx.Timeout(300.0, connect=30.0)
        limits = httpx.Limits(max_connections=6, max_keepalive_connections=4)
        async with httpx.AsyncClient(
            timeout=timeout,
            limits=limits,
            follow_redirects=True,
        ) as client:
            downloaded = await asyncio.gather(
                *(
                    download_one(client, item)
                    for item in media_items
                )
            )
    except Exception:
        shutil.rmtree(root, ignore_errors=True)
        raise

    publish_progress(
        stage="importing",
        message="素材已落地，正在导入画布和资产",
        percent=97,
        force=True,
    )
    replacements: dict[str, str] = {}
    for item, public_url in downloaded:
        for source_url in item.get("source_urls") or []:
            if isinstance(source_url, str) and source_url:
                replacements[source_url] = public_url
    return replacements, root


async def copy_public_project_case(
    session: AsyncSession,
    user: User,
    case_id: str,
    *,
    progress_callback: CaseCopyProgressCallback | None = None,
) -> tuple[Project, dict[str, int]]:
    local = next(
        (item for item in _local_case_catalog() if item.get("id") == case_id),
        None,
    )
    remote = next(
        (item for item in await _remote_case_catalog() if item.get("id") == case_id),
        None,
    )
    entry = remote or local
    if entry is None:
        raise LookupError("案例不存在")
    manifest_url = str(entry.get("manifest_url") or "")
    if manifest_url:
        async with httpx.AsyncClient(timeout=20.0, follow_redirects=True) as client:
            response = await client.get(manifest_url)
            response.raise_for_status()
            manifest = _validate_manifest(response.json())
        media_base_url = str(entry.get("media_base_url") or "").strip()
        if not media_base_url:
            media_base_url = urljoin(manifest_url, "media/")
        if get_settings().desktop_mode:
            project_id = str(uuid.uuid4())
            replacements, media_root = await _download_remote_case_media(
                manifest,
                media_base_url,
                user_id=user.id,
                project_id=project_id,
                progress_callback=progress_callback,
            )
            try:
                return await _persist_case_manifest(
                    session,
                    user,
                    manifest,
                    replacements,
                    project_id=project_id,
                    title_suffix=" · 副本",
                )
            except Exception:
                shutil.rmtree(media_root, ignore_errors=True)
                raise
        replacements = _remote_media_replacements(manifest, media_base_url)
        return await _persist_case_manifest(
            session,
            user,
            manifest,
            replacements,
            title_suffix=" · 副本",
        )
    archive_path = Path(str(entry.get("_archive_path") or ""))
    if not archive_path.is_file():
        raise CasePackageError("案例包不存在")
    with archive_path.open("rb") as bundle:
        return await import_project_case(
            session,
            user,
            bundle,
            title_suffix=" · 副本",
        )


_WINDOWS_PATH = re.compile(r"[A-Za-z]:\\[^\s\"']+")


def _sanitize_paths(value: Any) -> Any:
    """案例里不允许出现导出机器的绝对路径。"""
    if isinstance(value, str):
        return _WINDOWS_PATH.sub("[local-path]", value)
    if isinstance(value, list):
        return [_sanitize_paths(item) for item in value]
    if isinstance(value, dict):
        return {key: _sanitize_paths(item) for key, item in value.items()}
    return value


def _local_media_file(url: str) -> Path | None:
    if not url or url.startswith(("data:", "blob:")):
        return None
    parsed_path = urlsplit(url).path
    marker = "/static/"
    if marker not in parsed_path:
        return None
    relative = unquote(parsed_path.split(marker, 1)[1])
    root = storage.static_root().resolve()
    candidate = (root / relative).resolve()
    try:
        candidate.relative_to(root)
    except ValueError as exc:
        raise CasePackageError("案例中包含越界的媒体路径") from exc
    return candidate if candidate.is_file() else None


def _is_static_url(url: str) -> bool:
    return "/static/" in urlsplit(url).path


def _url_for_local_file(path: Path) -> str:
    return storage.public_url(path)


def _safe_filename(title: str, project_id: str) -> str:
    cleaned = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "", title).strip(" .")
    cleaned = " ".join(cleaned.split())[:72] or "ShotFilm"
    return f"{cleaned}-{project_id[:8]}.shotfilm-case.zip"


async def _rows(
    session: AsyncSession, model: Any, statement: Any
) -> list[Any]:
    return list((await session.execute(statement)).scalars().all())


async def export_project_case(
    session: AsyncSession, user: User, project_id: str
) -> tuple[Path, str, dict[str, int]]:
    project = await session.get(Project, project_id)
    if (
        project is None
        or project.user_id != user.id
        or project.status == "deleted"
    ):
        raise LookupError("项目不存在")

    scripts = await _rows(
        session,
        ProjectScript,
        select(ProjectScript)
        .where(ProjectScript.project_id == project.id)
        .order_by(ProjectScript.created_at.asc()),
    )
    episodes = await _rows(
        session,
        ProjectEpisode,
        select(ProjectEpisode)
        .where(ProjectEpisode.project_id == project.id)
        .order_by(ProjectEpisode.index.asc()),
    )
    project_assets = await _rows(
        session,
        ProjectAsset,
        select(ProjectAsset)
        .where(ProjectAsset.project_id == project.id)
        .order_by(ProjectAsset.sort_order.asc(), ProjectAsset.name.asc()),
    )
    clips = await _rows(
        session,
        ProjectClip,
        select(ProjectClip)
        .where(ProjectClip.project_id == project.id)
        .order_by(ProjectClip.index.asc(), ProjectClip.id.asc()),
    )
    fragments = await _rows(
        session,
        ProjectFragment,
        select(ProjectFragment)
        .where(ProjectFragment.project_id == project.id)
        .order_by(ProjectFragment.index.asc(), ProjectFragment.id.asc()),
    )
    fragment_ids = [row.id for row in fragments]
    clip_ids = [row.id for row in clips]

    clip_versions = (
        await _rows(
            session,
            ProjectClipVersion,
            select(ProjectClipVersion)
            .where(
                or_(
                    ProjectClipVersion.project_id == project.id,
                    ProjectClipVersion.clip_id.in_(clip_ids),
                )
            )
            .order_by(ProjectClipVersion.created_at.asc()),
        )
        if clip_ids
        else []
    )
    fragment_versions = (
        await _rows(
            session,
            ProjectFragmentVersion,
            select(ProjectFragmentVersion)
            .where(ProjectFragmentVersion.fragment_id.in_(fragment_ids))
            .order_by(ProjectFragmentVersion.created_at.asc()),
        )
        if fragment_ids
        else []
    )

    canvas = (
        await session.execute(
            select(ProjectCanvas).where(ProjectCanvas.project_id == project.id)
        )
    ).scalar_one_or_none()
    graph_text = json.dumps(canvas.graph_json or {}, ensure_ascii=False)
    graph_uuid_candidates = set(
        re.findall(
            r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-"
            r"[0-9a-fA-F]{4}-[0-9a-fA-F]{12}",
            graph_text,
        )
    )
    referenced_asset_ids = {
        value
        for row in project_assets
        for value in (row.asset_id, row.audio_asset_id)
        if value
    }
    asset_filter = [Asset.project_id == project.id]
    candidate_asset_ids = referenced_asset_ids | graph_uuid_candidates
    if candidate_asset_ids:
        asset_filter.append(Asset.id.in_(candidate_asset_ids))
    assets = await _rows(
        session,
        Asset,
        select(Asset)
        .where(
            Asset.user_id == user.id,
            Asset.deleted_at.is_(None),
            or_(*asset_filter),
        )
        .order_by(Asset.created_at.asc()),
    )

    canvas_runs = await _rows(
        session,
        CanvasRun,
        select(CanvasRun)
        .where(
            CanvasRun.user_id == user.id,
            CanvasRun.project_id == project.id,
        )
        .order_by(CanvasRun.created_at.asc()),
    )
    run_ids = [row.id for row in canvas_runs]
    node_runs = (
        await _rows(
            session,
            CanvasNodeRun,
            select(CanvasNodeRun)
            .where(CanvasNodeRun.run_id.in_(run_ids))
            .order_by(CanvasNodeRun.created_at.asc()),
        )
        if run_ids
        else []
    )

    manifest: dict[str, Any] = {
        "format": CASE_FORMAT,
        "version": CASE_VERSION,
        "exported_at": datetime.now(timezone.utc).isoformat(),
        "source": {
            "project_id": project.id,
            "title": project.title,
        },
        "project": _dump(project),
        "workspace": {
            "scripts": [_dump(row) for row in scripts],
            "episodes": [_dump(row) for row in episodes],
            "project_assets": [_dump(row) for row in project_assets],
            "clips": [_dump(row) for row in clips],
            "fragments": [_dump(row) for row in fragments],
            "clip_versions": [_dump(row) for row in clip_versions],
            "fragment_versions": [_dump(row) for row in fragment_versions],
        },
        "assets": [_dump(row) for row in assets],
        "canvas": _dump(canvas) if canvas else None,
        "runs": {
            "canvas_runs": [_dump(row) for row in canvas_runs],
            "node_runs": [_dump(row) for row in node_runs],
        },
        "media": [],
        "external_urls": [],
    }
    # 旧 task/conversation 只在本机有效，导入后不沿用；不要反向改 ORM 行。
    for row in manifest["workspace"]["scripts"]:
        row["run_id"] = None
    for row in manifest["assets"]:
        row["task_id"] = None
        row["conversation_id"] = None
    for row in manifest["workspace"]["fragments"]:
        row["task_id"] = None
    for row in manifest["runs"]["node_runs"]:
        row["task_id"] = None
    manifest = _sanitize_paths(manifest)

    media_sources: dict[Path, set[str]] = {}
    external_urls: set[str] = set()
    for value in _walk_strings(manifest):
        local = _local_media_file(value)
        if local is not None:
            media_sources.setdefault(local, set()).add(value)
        elif _is_static_url(value):
            raise CasePackageError("案例引用的本地媒体不存在")
        elif value.startswith(("http://", "https://")):
            external_urls.add(value)

    # cdn_url 可能是 OSS 地址，但同一素材的本地 url 仍在；两者都重写到导入后的本地地址。
    for asset in assets:
        local = _local_media_file(asset.url) or _local_media_file(asset.cdn_url)
        if local is None:
            if _is_static_url(asset.url) or _is_static_url(asset.cdn_url):
                raise CasePackageError("案例资产引用的本地媒体不存在")
            continue
        media_sources.setdefault(local, set()).add(asset.url)
        if asset.cdn_url:
            media_sources[local].add(asset.cdn_url)
        if asset.thumbnail_url:
            thumb = _local_media_file(asset.thumbnail_url)
            if thumb is not None:
                media_sources.setdefault(thumb, set()).add(asset.thumbnail_url)

    media_by_digest: dict[str, dict[str, Any]] = {}
    for local in sorted(media_sources, key=lambda item: str(item).lower()):
        if not local.is_file():
            raise CasePackageError(f"案例媒体缺失：{local.name}")
        sha = hashlib.sha256()
        with local.open("rb") as source:
            for chunk in iter(lambda: source.read(CHUNK_SIZE), b""):
                sha.update(chunk)
        digest = sha.hexdigest()
        kind = storage.guess_kind(local)
        suffix = local.suffix.lower() or ".bin"
        archive_path = f"media/{kind}/{digest[:24]}{suffix}"
        item = media_by_digest.setdefault(
            digest,
            {
                "path": archive_path,
                "kind": kind,
                "sha256": digest,
                "size": local.stat().st_size,
                "source_urls": set(),
            },
        )
        item["source_urls"].update(
            url for url in media_sources[local] if url
        )
    media_items = [
        {**item, "source_urls": sorted(item["source_urls"])}
        for item in media_by_digest.values()
    ]
    media_items.sort(key=lambda item: item["path"])
    manifest["media"] = media_items
    manifest["external_urls"] = sorted(external_urls)
    manifest["counts"] = {
        "scripts": len(scripts),
        "episodes": len(episodes),
        "project_assets": len(project_assets),
        "assets": len(assets),
        "clips": len(clips),
        "fragments": len(fragments),
        "canvas_runs": len(canvas_runs),
        "node_runs": len(node_runs),
        "media": len(media_items),
    }

    fd, raw_path = tempfile.mkstemp(
        prefix=f"shotfilm-case-{project.id[:8]}-", suffix=".zip"
    )
    os.close(fd)
    output = Path(raw_path)
    try:
        await asyncio.to_thread(
            _write_zip, output, manifest, media_items, media_sources
        )
    except Exception:
        output.unlink(missing_ok=True)
        raise
    return output, _safe_filename(project.title, project.id), manifest["counts"]


def _write_zip(
    output: Path,
    manifest: dict[str, Any],
    media_items: list[dict[str, Any]],
    media_sources: dict[Path, set[str]],
) -> None:
    by_url = {
        url: local
        for local, urls in media_sources.items()
        for url in urls
    }
    raw_manifest = json.dumps(
        manifest, ensure_ascii=False, separators=(",", ":")
    ).encode("utf-8")
    with zipfile.ZipFile(
        output, "w", allowZip64=True, compression=zipfile.ZIP_STORED
    ) as archive:
        info = zipfile.ZipInfo(MANIFEST_NAME)
        info.compress_type = zipfile.ZIP_DEFLATED
        info.external_attr = 0o100644 << 16
        archive.writestr(info, raw_manifest)

        for item in media_items:
            source = next(
                (
                    local
                    for url in item["source_urls"]
                    if (local := by_url.get(url)) is not None
                ),
                None,
            )
            if source is None:
                raise CasePackageError("案例媒体映射丢失")
            media_info = zipfile.ZipInfo(item["path"])
            media_info.compress_type = zipfile.ZIP_STORED
            media_info.file_size = item["size"]
            media_info.external_attr = 0o100644 << 16
            with source.open("rb") as src, archive.open(
                media_info, "w", force_zip64=True
            ) as dst:
                shutil.copyfileobj(src, dst, length=CHUNK_SIZE)


def _safe_archive_path(value: str) -> Path:
    path = Path(value.replace("\\", "/"))
    if not value or path.is_absolute() or ".." in path.parts:
        raise CasePackageError("案例包含非法文件路径")
    return path


def _load_manifest(archive: zipfile.ZipFile) -> dict[str, Any]:
    try:
        info = archive.getinfo(MANIFEST_NAME)
    except KeyError as exc:
        raise CasePackageError("不是有效的 ShotFilm 案例包") from exc
    if info.file_size > MAX_MANIFEST_BYTES:
        raise CasePackageError("案例索引过大")
    try:
        manifest = json.loads(archive.read(info).decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise CasePackageError("案例索引损坏") from exc
    if manifest.get("format") != CASE_FORMAT:
        raise CasePackageError("案例格式不正确")
    if manifest.get("version") != CASE_VERSION:
        raise CasePackageError("案例版本不受支持")
    if not isinstance(manifest.get("project"), dict):
        raise CasePackageError("案例缺少项目信息")
    media = manifest.get("media")
    if not isinstance(media, list) or len(media) > MAX_MEDIA_FILES:
        raise CasePackageError("案例媒体清单不正确")
    return manifest


def _extract_case(
    fileobj: BinaryIO,
    *,
    user_id: str,
    project_id: str,
) -> tuple[dict[str, Any], dict[str, str]]:
    fileobj.seek(0)
    root = storage.user_dir(user_id) / "cases" / project_id
    if root.exists():
        raise CasePackageError("案例临时目录冲突")
    root.mkdir(parents=True)
    url_replacements: dict[str, str] = {}
    try:
        with zipfile.ZipFile(fileobj) as archive:
            manifest = _load_manifest(archive)
            seen_paths: set[str] = set()
            for item in manifest["media"]:
                if not isinstance(item, dict):
                    raise CasePackageError("案例媒体条目损坏")
                raw_path = str(item.get("path") or "")
                archive_path = _safe_archive_path(raw_path)
                if archive_path.as_posix() in seen_paths:
                    raise CasePackageError("案例媒体路径重复")
                seen_paths.add(archive_path.as_posix())
                try:
                    info = archive.getinfo(archive_path.as_posix())
                except KeyError as exc:
                    raise CasePackageError("案例缺少媒体文件") from exc
                expected_size = int(item.get("size") or 0)
                if expected_size < 0 or info.file_size != expected_size:
                    raise CasePackageError("案例媒体大小校验失败")

                suffix = archive_path.suffix.lower() or ".bin"
                destination = root / f"media_{uuid.uuid4().hex}{suffix}"
                digest = hashlib.sha256()
                written = 0
                with archive.open(info) as src, destination.open("wb") as dst:
                    for chunk in iter(lambda: src.read(CHUNK_SIZE), b""):
                        written += len(chunk)
                        if written > expected_size:
                            raise CasePackageError("案例媒体大小校验失败")
                        digest.update(chunk)
                        dst.write(chunk)
                if written != expected_size or digest.hexdigest() != item.get("sha256"):
                    raise CasePackageError("案例媒体完整性校验失败")
                public_url = _url_for_local_file(destination)
                for source_url in item.get("source_urls") or []:
                    if isinstance(source_url, str) and source_url:
                        url_replacements[source_url] = public_url
                        local = _local_media_file(source_url)
                        if local is not None:
                            url_replacements[_url_for_local_file(local)] = public_url
        return manifest, url_replacements
    except Exception:
        shutil.rmtree(root, ignore_errors=True)
        raise


def _entity_id_map(manifest: dict[str, Any], project_id: str) -> dict[str, str]:
    old_project_id = str((manifest.get("project") or {}).get("id") or "")
    if not old_project_id:
        raise CasePackageError("案例缺少项目 ID")
    mapping = {old_project_id: project_id}
    groups: list[Any] = [
        manifest.get("canvas"),
        *((manifest.get("workspace") or {}).values()),
        *((manifest.get("runs") or {}).values()),
        manifest.get("assets"),
    ]
    for group in groups:
        rows = group if isinstance(group, list) else [group] if isinstance(group, dict) else []
        for row in rows:
            old = str(row.get("id") or "") if isinstance(row, dict) else ""
            if old:
                mapping.setdefault(old, str(uuid.uuid4()))
    return mapping


def _rewrite_value(value: Any, mapping: dict[str, str]) -> Any:
    if isinstance(value, str):
        direct = mapping.get(value)
        if direct:
            return direct
        rewritten = value
        for old, new in mapping.items():
            if old in rewritten:
                rewritten = rewritten.replace(old, new)
        return rewritten
    if isinstance(value, list):
        return [_rewrite_value(item, mapping) for item in value]
    if isinstance(value, dict):
        return {key: _rewrite_value(item, mapping) for key, item in value.items()}
    return value


def _remap(value: Any, mapping: dict[str, str]) -> Any:
    return mapping.get(str(value), value) if value else value


def _model_row(model: Any, data: dict[str, Any]) -> Any:
    allowed = {column.key for column in model.__table__.columns}
    values: dict[str, Any] = {}
    for column in model.__table__.columns:
        if column.key not in data or column.key not in allowed:
            continue
        value = data[column.key]
        if isinstance(column.type, DateTime) and isinstance(value, str):
            value = datetime.fromisoformat(value.replace("Z", "+00:00"))
        values[column.key] = value
    return model(**values)


async def import_project_case(
    session: AsyncSession,
    user: User,
    fileobj: BinaryIO,
    *,
    title_suffix: str | None = None,
) -> tuple[Project, dict[str, int]]:
    project_id = str(uuid.uuid4())
    manifest, url_replacements = await asyncio.to_thread(
        _extract_case,
        fileobj,
        user_id=user.id,
        project_id=project_id,
    )
    return await _persist_case_manifest(
        session,
        user,
        manifest,
        url_replacements,
        project_id=project_id,
        title_suffix=title_suffix,
    )


async def _persist_case_manifest(
    session: AsyncSession,
    user: User,
    manifest: dict[str, Any],
    url_replacements: dict[str, str],
    *,
    project_id: str | None = None,
    title_suffix: str | None = None,
) -> tuple[Project, dict[str, int]]:
    project_id = project_id or str(uuid.uuid4())
    id_map = _entity_id_map(manifest, project_id)
    mapping = {**id_map, **url_replacements}
    data = _rewrite_value(manifest, mapping)

    project_data = dict(data["project"])
    project_data["id"] = project_id
    project_data["user_id"] = user.id
    project_data["status"] = "active"
    if title_suffix:
        project_data["title"] = (
            str(project_data.get("title") or "ShotFilm 案例") + title_suffix
        )[:255]
    project = _model_row(Project, project_data)
    session.add(project)
    await session.flush()

    workspace = data.get("workspace") or {}
    created: dict[str, int] = {}

    def add_group(name: str, model: Any, overrides: dict[str, Any] | None = None) -> None:
        count = 0
        for row in workspace.get(name) or []:
            row = dict(row)
            row["id"] = _remap(row.get("id"), id_map)
            row.update(overrides or {})
            session.add(_model_row(model, row))
            count += 1
        created[name] = count

    add_group("scripts", ProjectScript, {"project_id": project.id, "run_id": None})
    add_group("episodes", ProjectEpisode, {"project_id": project.id})

    asset_count = 0
    for row in data.get("assets") or []:
        row = dict(row)
        row["id"] = _remap(row.get("id"), id_map)
        row["user_id"] = user.id
        row["project_id"] = project.id
        row["task_id"] = None
        row["conversation_id"] = None
        row["library_visible"] = False
        session.add(_model_row(Asset, row))
        asset_count += 1
    created["assets"] = asset_count

    add_group("project_assets", ProjectAsset, {"project_id": project.id})

    add_group("clips", ProjectClip, {"project_id": project.id})
    for row in workspace.get("fragments") or []:
        row = dict(row)
        row["id"] = _remap(row.get("id"), id_map)
        row["project_id"] = project.id
        row["episode_id"] = _remap(row.get("episode_id"), id_map)
        row["clip_id"] = _remap(row.get("clip_id"), id_map)
        row["task_id"] = None
        session.add(_model_row(ProjectFragment, row))
    created["fragments"] = len(workspace.get("fragments") or [])

    for row in workspace.get("clip_versions") or []:
        row = dict(row)
        row["id"] = _remap(row.get("id"), id_map)
        row["project_id"] = project.id
        row["clip_id"] = _remap(row.get("clip_id"), id_map)
        session.add(_model_row(ProjectClipVersion, row))
    created["clip_versions"] = len(workspace.get("clip_versions") or [])

    for row in workspace.get("fragment_versions") or []:
        row = dict(row)
        row["id"] = _remap(row.get("id"), id_map)
        row["fragment_id"] = _remap(row.get("fragment_id"), id_map)
        session.add(_model_row(ProjectFragmentVersion, row))
    created["fragment_versions"] = len(workspace.get("fragment_versions") or [])

    canvas_data = data.get("canvas")
    if canvas_data:
        canvas_data = dict(canvas_data)
        canvas_data["id"] = _remap(canvas_data.get("id"), id_map)
        canvas_data["project_id"] = project.id
        session.add(_model_row(ProjectCanvas, canvas_data))
    created["canvas"] = 1 if canvas_data else 0

    runs = data.get("runs") or {}
    current_signatures = (
        graph_signatures((canvas_data or {}).get("graph_json") or {})
        if canvas_data
        else {}
    )
    for row in runs.get("canvas_runs") or []:
        row = dict(row)
        row["id"] = _remap(row.get("id"), id_map)
        row["user_id"] = user.id
        row["project_id"] = project.id
        if row.get("status") in ("pending", "running"):
            row["status"] = "canceled"
            row["error"] = "案例导入时已停止未完成的旧运行"
            row["finished_at"] = datetime.now(timezone.utc)
        session.add(_model_row(CanvasRun, row))
    created["canvas_runs"] = len(runs.get("canvas_runs") or [])

    cached_nodes = {
        str(row.get("node_id") or ""): {
            "status": row.get("status"),
            "asset_ids": row.get("asset_ids") or [],
            "result": row.get("result_json") or {},
            "input_signature": row.get("input_signature"),
        }
        for row in runs.get("node_runs") or []
        if row.get("status") in ("succeeded", "reused")
    }
    graph = (canvas_data or {}).get("graph_json") or {}
    for row in runs.get("node_runs") or []:
        row = dict(row)
        row["id"] = _remap(row.get("id"), id_map)
        row["run_id"] = _remap(row.get("run_id"), id_map)
        row["task_id"] = None
        if row.get("status") in ("succeeded", "reused"):
            signature = current_signatures.get(str(row.get("node_id") or ""))
            if signature:
                row["input_signature"] = signature
            if row.get("node_type") == "output":
                expected_sources = _ordered_video_source_ids(
                    graph, str(row.get("node_id") or ""), cached_nodes
                )
                if expected_sources:
                    row["result_json"] = {
                        **(row.get("result_json") or {}),
                        "source_asset_ids": expected_sources,
                    }
        if row.get("status") in ("pending", "running"):
            row["status"] = "canceled"
            row["error"] = "案例导入时已停止未完成的旧运行"
        session.add(_model_row(CanvasNodeRun, row))
    created["node_runs"] = len(runs.get("node_runs") or [])
    created["media"] = len(manifest.get("media") or [])
    created["media_bytes"] = sum(int(item.get("size") or 0) for item in manifest.get("media") or [])

    await session.commit()
    return project, created
