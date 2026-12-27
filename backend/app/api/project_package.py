"""项目包：复制项目 / 收集项目（导出 .aicpkg）/ 导入项目包。

和 `project_cases`（案例包）的关系：数据口径完全一样（同一套 manifest 字段、同一套
实体 id 重映射与落库逻辑，直接复用 `services.project_cases` 里的私有函数），区别在于：

- 带进度：收集 / 导入都是后台任务，前端轮询 `/project-packages/jobs/{id}`；
- 单遍写包：媒体边拷贝边算 sha256，索引（project.json）最后写，不用先整体哈希一遍；
- 宽容：项目里个别媒体文件丢了不再整包失败，记进 `missing_media` 继续收集；
- 复制项目不经过 zip：直接在库里深拷贝，媒体用硬链接（同盘秒级、不占额外空间），
  两个项目各自独立——任何一边「彻底删除」素材都不会把另一边的文件删掉。

包格式（.aicpkg = zip）：
    manifest.json   {format: "aicpkg", app: "shotfilm", version, title, counts, …}  小索引
    project.json    完整项目数据，字段同案例包 manifest（format = shotfilm-project-case）
    media/<kind>/…  媒体文件（不压缩，视频/图片本身已压缩）

导入时同时兼容：本格式、旧的 .shotfilm-case.zip 案例包、SHUO Canvas 项目包
（manifest.packageKind = aiCanvas.projectPackage，见 `_adapt_shuo`），其余 zip 走通用识别
（`_adapt_foreign`）。收集项目加 `?format=shuo` 时导出 SHUO 能打开的包（`_write_shuo_package`）。
"""

from __future__ import annotations

import asyncio
import hashlib
import html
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
from pathlib import Path
from typing import Any, Callable

from fastapi import APIRouter, Body, File, HTTPException, Query, UploadFile, status
from fastapi.responses import FileResponse
from sqlalchemy import or_, select
from sqlalchemy.orm.attributes import flag_modified
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.background import BackgroundTask

from app.api._ser import project_out
from app.db import session_scope
from app.deps import CurrentUser, SessionDep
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
from app.services.project_cases import (
    CASE_FORMAT,
    CASE_VERSION,
    CHUNK_SIZE,
    MAX_MANIFEST_BYTES,
    MAX_MEDIA_FILES,
    CasePackageError,
    _dump,
    _is_static_url,
    _local_media_file,
    _persist_case_manifest,
    _rows,
    _safe_archive_path,
    _sanitize_paths,
    _url_for_local_file,
    _walk_strings,
)

logger = logging.getLogger(__name__)
router = APIRouter(tags=["项目包"])

PACKAGE_FORMAT = "aicpkg"
PACKAGE_APP = "shotfilm"
PACKAGE_VERSION = 1
PACKAGE_INDEX = "project.json"
PACKAGE_MANIFEST = "manifest.json"
IMPORT_SUFFIX = " - 导入"
COPY_SUFFIX = " - 副本"
MAX_UPLOAD_BYTES = 20 * 1024 * 1024 * 1024  # 20GB，再大就该走别的方式了
JOB_TTL_SEC = 2 * 3600
DECISION_TIMEOUT_SEC = 15 * 60  # 「已导入过」等用户确认的最长时间，超时按取消处理
MAX_FAILURE_ITEMS = 200
UUID_RE = re.compile(
    r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}"
)


# ---------------------------------------------------------------------------
# 后台任务与进度
# ---------------------------------------------------------------------------

class _Job:
    def __init__(self, user_id: str, kind: str, title: str) -> None:
        self.id = uuid.uuid4().hex
        self.user_id = user_id
        self.kind = kind  # export / import
        self.title = title
        self.stage = "preparing"
        self.percent = 0.0
        self.message = "正在准备…"
        self.started = time.monotonic()
        self.created_at = time.time()
        self.done = False
        self.error: str | None = None
        self.file: Path | None = None
        self.filename: str | None = None
        self.project: dict | None = None
        self.counts: dict | None = None
        self.warnings: list[str] = []
        # 没导进来的具体条目：[{kind, name, reason}]，前端导入摘要里可展开查看
        self.failures: list[dict[str, str]] = []
        # 同一个包之前导入过：{id, title, updated_at}，等用户选「另存为新项目」或「取消」
        self.duplicate: dict | None = None
        self.decision: asyncio.Event | None = None
        self.choice: str | None = None
        self._last_publish = 0.0

    def fail_item(self, kind: str, name: str, reason: str) -> None:
        if len(self.failures) < MAX_FAILURE_ITEMS:
            self.failures.append({"kind": kind, "name": name, "reason": reason})

    def update(self, percent: float, message: str | None = None, stage: str | None = None) -> None:
        self.percent = max(self.percent, min(99.0, float(percent)))
        if message:
            self.message = message
        if stage:
            self.stage = stage

    def out(self) -> dict:
        return {
            "id": self.id,
            "kind": self.kind,
            "title": self.title,
            "stage": self.stage,
            "percent": round(self.percent, 1),
            "message": self.message,
            "elapsed_sec": round(time.monotonic() - self.started, 1),
            "done": self.done,
            "error": self.error,
            "filename": self.filename,
            "project": self.project,
            "counts": self.counts,
            "warnings": self.warnings,
            "failures": self.failures,
            "duplicate": self.duplicate,
        }


_JOBS: dict[str, _Job] = {}
# 后台任务必须留强引用，否则可能被 GC 掉（asyncio 文档的明确要求）
_TASKS: set[asyncio.Task] = set()


def _gc_jobs() -> None:
    now = time.time()
    for job_id, job in list(_JOBS.items()):
        if now - job.created_at > JOB_TTL_SEC:
            if job.file is not None:
                job.file.unlink(missing_ok=True)
            _JOBS.pop(job_id, None)


def _spawn(job: _Job, coro_factory: Callable[[], Any]) -> None:
    async def runner() -> None:
        try:
            await coro_factory()
        except CasePackageError as exc:
            job.error = str(exc)
        except Exception as exc:  # noqa: BLE001
            logger.exception("项目包任务失败 %s", job.id)
            # 原始异常（SQL / 堆栈）只进日志，界面上给中文原因和下一步
            job.error = (
                f"项目包里有内容格式不认识，没能写进项目（错误类型 {type(exc).__name__}，详细原因已记在后端日志）"
            )
        finally:
            job.done = True
            if job.error:
                job.stage = "error"
                job.message = job.error

    task = asyncio.create_task(runner())
    _TASKS.add(task)
    task.add_done_callback(_TASKS.discard)


def _job_for(job_id: str, user: User) -> _Job:
    job = _JOBS.get(job_id)
    if job is None or job.user_id != user.id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "任务不存在或已过期")
    return job


# ---------------------------------------------------------------------------
# 收集项目数据（和案例导出同口径，但不碰媒体、不因缺文件失败）
# ---------------------------------------------------------------------------

async def _collect_manifest(session: AsyncSession, user_id: str, project_id: str) -> dict[str, Any]:
    project = await session.get(Project, project_id)
    if project is None or project.user_id != user_id or project.status == "deleted":
        raise LookupError("项目不存在")

    def by_project(model: Any) -> Any:
        return select(model).where(model.project_id == project.id)

    scripts = await _rows(session, ProjectScript, by_project(ProjectScript).order_by(ProjectScript.created_at.asc()))
    episodes = await _rows(session, ProjectEpisode, by_project(ProjectEpisode).order_by(ProjectEpisode.index.asc()))
    project_assets = await _rows(
        session, ProjectAsset,
        by_project(ProjectAsset).order_by(ProjectAsset.sort_order.asc(), ProjectAsset.name.asc()),
    )
    clips = await _rows(session, ProjectClip, by_project(ProjectClip).order_by(ProjectClip.index.asc(), ProjectClip.id.asc()))
    fragments = await _rows(
        session, ProjectFragment,
        by_project(ProjectFragment).order_by(ProjectFragment.index.asc(), ProjectFragment.id.asc()),
    )
    clip_ids = [row.id for row in clips]
    fragment_ids = [row.id for row in fragments]
    clip_versions = await _rows(
        session, ProjectClipVersion,
        select(ProjectClipVersion)
        .where(or_(ProjectClipVersion.project_id == project.id, ProjectClipVersion.clip_id.in_(clip_ids or [""])))
        .order_by(ProjectClipVersion.created_at.asc()),
    )
    fragment_versions = (
        await _rows(
            session, ProjectFragmentVersion,
            select(ProjectFragmentVersion)
            .where(ProjectFragmentVersion.fragment_id.in_(fragment_ids))
            .order_by(ProjectFragmentVersion.created_at.asc()),
        )
        if fragment_ids
        else []
    )
    canvas = (
        await session.execute(select(ProjectCanvas).where(ProjectCanvas.project_id == project.id))
    ).scalar_one_or_none()

    graph_ids = set(UUID_RE.findall(json.dumps(canvas.graph_json or {}, ensure_ascii=False))) if canvas else set()
    referenced = {v for row in project_assets for v in (row.asset_id, row.audio_asset_id) if v}
    asset_filter = [Asset.project_id == project.id]
    if referenced | graph_ids:
        asset_filter.append(Asset.id.in_(referenced | graph_ids))
    assets = await _rows(
        session, Asset,
        select(Asset)
        .where(Asset.user_id == user_id, Asset.deleted_at.is_(None), or_(*asset_filter))
        .order_by(Asset.created_at.asc()),
    )
    canvas_runs = await _rows(
        session, CanvasRun,
        select(CanvasRun)
        .where(CanvasRun.user_id == user_id, CanvasRun.project_id == project.id)
        .order_by(CanvasRun.created_at.asc()),
    )
    run_ids = [row.id for row in canvas_runs]
    node_runs = (
        await _rows(
            session, CanvasNodeRun,
            select(CanvasNodeRun).where(CanvasNodeRun.run_id.in_(run_ids)).order_by(CanvasNodeRun.created_at.asc()),
        )
        if run_ids
        else []
    )

    manifest: dict[str, Any] = {
        "format": CASE_FORMAT,
        "version": CASE_VERSION,
        "exported_at": datetime.now(timezone.utc).isoformat(),
        "source": {"project_id": project.id, "title": project.title},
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
    # 任务 / 会话只在本机有效，带过去也接不上
    for row in manifest["workspace"]["scripts"]:
        row["run_id"] = None
    for row in manifest["assets"]:
        row["task_id"] = None
        row["conversation_id"] = None
    for row in manifest["workspace"]["fragments"]:
        row["task_id"] = None
    for row in manifest["runs"]["node_runs"]:
        row["task_id"] = None
    manifest["counts"] = {
        "scripts": len(scripts),
        "episodes": len(episodes),
        "project_assets": len(project_assets),
        "assets": len(assets),
        "clips": len(clips),
        "fragments": len(fragments),
        "canvas_runs": len(canvas_runs),
        "node_runs": len(node_runs),
    }
    return manifest


def _media_sources(manifest: dict[str, Any]) -> tuple[dict[Path, set[str]], list[str], list[str]]:
    """manifest 里所有引用到的本地文件 → 它们出现过的 URL 写法。缺失的文件单独列出。"""
    sources: dict[Path, set[str]] = {}
    missing: set[str] = set()
    external: set[str] = set()
    for value in _walk_strings(manifest):
        try:
            local = _local_media_file(value)
        except CasePackageError:
            missing.add(value)
            continue
        if local is not None:
            sources.setdefault(local, set()).add(value)
        elif _is_static_url(value):
            missing.add(value)
        elif value.startswith(("http://", "https://")):
            external.add(value)
    return sources, sorted(missing), sorted(external)


# ---------------------------------------------------------------------------
# 复制项目
# ---------------------------------------------------------------------------

def _file_size(path: Path) -> int:
    try:
        return path.stat().st_size
    except OSError:
        return 0


def _clone_file(source: Path, dest: Path) -> None:
    """同盘优先硬链接（瞬间完成、不占额外空间、删一边不影响另一边），不行再真复制。"""
    try:
        os.link(source, dest)
    except OSError:
        shutil.copy2(source, dest)


def _clone_media(sources: dict[Path, set[str]], root: Path) -> dict[str, str]:
    root.mkdir(parents=True, exist_ok=True)
    replacements: dict[str, str] = {}
    for local, urls in sources.items():
        dest = root / f"media_{uuid.uuid4().hex}{local.suffix.lower() or '.bin'}"
        _clone_file(local, dest)
        public = _url_for_local_file(dest)
        for url in urls:
            replacements[url] = public
        try:
            replacements[_url_for_local_file(local)] = public
        except ValueError:
            pass  # 解析后的路径跨过了目录映射，原写法已经在 urls 里覆盖到了
    return replacements


COPY_RE = re.compile(r"^(?P<base>.*?)(?: - 副本(?: (?P<n>\d+))?)$", re.S)
CLIP_KEYED_CONFIG = ("clip_junctions", "clip_char_checks")


def _copy_title(title: str, limit: int = 255) -> str:
    """复制标题：没有「 - 副本」就加一个；已有就递增成「 - 副本 2」「 - 副本 3」，不叠成「副本 - 副本」。
    11-24 用户定：复制时去掉导入时加的「 - 导入」（「A - 导入」→「A - 副本」，「A - 导入 - 副本」→「A - 副本 2」）。
    只去掉作为后缀的那一个，标题中间正好有「 - 导入」字样的不动。"""
    title = str(title or "ShotFilm 案例")
    match = COPY_RE.match(title)
    base_title = match.group("base") if match else title
    if base_title.endswith(IMPORT_SUFFIX) and len(base_title) > len(IMPORT_SUFFIX):
        stripped = base_title[: -len(IMPORT_SUFFIX)]
        title = stripped + title[len(base_title):]
        match = COPY_RE.match(title)
    if match:
        number = int(match.group("n") or 1) + 1
        suffix = f"{COPY_SUFFIX} {number}"
        base = match.group("base")
    else:
        suffix = COPY_SUFFIX
        base = title
    return base[: max(0, limit - len(suffix))] + suffix


def _clip_id_pairs(manifest: dict[str, Any], new_clips: list[Any], new_episodes: list[Any]) -> dict[str, str]:
    """旧片段 id → 新片段 id。用「集号 + 片段号」当钥匙对应（集按 index 对应），不依赖 id 顺序。"""
    workspace = manifest.get("workspace") or {}
    old_ep_index = {
        str(row.get("id")): row.get("index")
        for row in workspace.get("episodes") or [] if isinstance(row, dict) and row.get("id")
    }
    new_ep_index = {row.id: row.index for row in new_episodes}
    new_by_key: dict[tuple[Any, Any], list[str]] = {}
    for row in new_clips:
        new_by_key.setdefault((new_ep_index.get(row.episode_id), row.index), []).append(row.id)
    old_by_key: dict[tuple[Any, Any], list[str]] = {}
    for row in workspace.get("clips") or []:
        if isinstance(row, dict) and row.get("id"):
            key = (old_ep_index.get(str(row.get("episode_id"))), row.get("index"))
            old_by_key.setdefault(key, []).append(str(row["id"]))
    pairs: dict[str, str] = {}
    for key, olds in old_by_key.items():
        news = new_by_key.get(key) or []
        if len(olds) == len(news):  # 同一集同一片段号只有一个才可靠；多个时按出现顺序，数量对不上就不映射
            pairs.update(zip(olds, sorted(news)) if len(olds) > 1 else zip(olds, news))
    return pairs


def _remap_clip_keyed_config(config: dict[str, Any], pairs: dict[str, str]) -> tuple[dict[str, Any], int, int]:
    """把按片段 id 存的 config 键换成新片段 id；对不上的旧键丢掉。返回 (新 config, 映射数, 丢弃数)。"""
    out = dict(config)
    mapped = dropped = 0
    for key in CLIP_KEYED_CONFIG:
        data = out.get(key)
        if not isinstance(data, dict):
            continue
        fresh: dict[str, Any] = {}
        for clip_id, value in data.items():
            if clip_id in pairs:
                fresh[pairs[clip_id]] = value
                mapped += 1
            elif clip_id in pairs.values():
                fresh[clip_id] = value  # 已经是新 id
            else:
                dropped += 1
        out[key] = fresh
    return out, mapped, dropped


@router.post("/projects/{project_id}/duplicate", summary="复制项目")
async def duplicate_project(project_id: str, user: CurrentUser, session: SessionDep) -> dict:
    try:
        manifest = await _collect_manifest(session, user.id, project_id)
    except LookupError as exc:
        raise HTTPException(status.HTTP_404_NOT_FOUND, str(exc)) from exc
    sources, missing, _external = _media_sources(manifest)
    new_id = str(uuid.uuid4())
    root = storage.user_dir(user.id) / "cases" / new_id
    try:
        replacements = await asyncio.to_thread(_clone_media, sources, root)
        project, counts = await _persist_case_manifest(
            session, user, manifest, replacements, project_id=new_id, title_suffix=None,
        )
    except Exception:
        shutil.rmtree(root, ignore_errors=True)
        raise
    # 标题：已有「 - 副本」就递增（_persist_case_manifest 不带后缀，原标题在这里处理）
    project.title = _copy_title((manifest.get("project") or {}).get("title") or project.title)
    # 片段 id 变了，按片段 id 存的 config（衔接核验、人物检查）要跟着换键
    new_clips = list(
        (await session.execute(
            select(ProjectClip).where(ProjectClip.project_id == project.id)
            .order_by(ProjectClip.index.asc(), ProjectClip.id.asc())
        )).scalars()
    )
    new_episodes = list(
        (await session.execute(select(ProjectEpisode).where(ProjectEpisode.project_id == project.id))).scalars()
    )
    pairs = _clip_id_pairs(manifest, new_clips, new_episodes)
    config, mapped, dropped = _remap_clip_keyed_config(dict(project.config_json or {}), pairs)
    if mapped or dropped:
        project.config_json = config
        try:
            flag_modified(project, "config_json")
        except Exception:  # noqa: BLE001
            pass
    await session.commit()  # 标题一定要提交；config 有变化时一并提交
    counts["config_clip_keys_remapped"] = mapped
    counts["config_clip_keys_dropped"] = dropped
    # 如实统计复制了多少媒体文件和字节（_persist_case_manifest 只数 manifest["media"]，复制项目时那里是空的）
    counts["media"] = len(sources)
    counts["media_bytes"] = sum(_file_size(path) for path in sources)
    counts["missing_media"] = len(missing)
    return {"project": project_out(project), "counts": counts}


# ---------------------------------------------------------------------------
# 收集项目（导出 .aicpkg）
# ---------------------------------------------------------------------------

def _package_filename(title: str) -> str:
    cleaned = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "", title or "").strip(" .")
    cleaned = " ".join(cleaned.split())[:80] or "未命名项目"
    return f"{cleaned}.aicpkg"


def _write_package(
    output: Path,
    manifest: dict[str, Any],
    sources: dict[Path, set[str]],
    job: _Job,
) -> None:
    """单遍写包：媒体先写、边拷贝边算 sha256，索引最后写（zip 读取靠尾部目录，顺序无所谓）。"""
    files = sorted(sources, key=lambda p: str(p).lower())
    total = sum(p.stat().st_size for p in files) or 1
    written_total = 0
    media_items: list[dict[str, Any]] = []
    with zipfile.ZipFile(output, "w", allowZip64=True, compression=zipfile.ZIP_STORED) as archive:
        for index, local in enumerate(files, start=1):
            kind = storage.guess_kind(local)
            name_hash = hashlib.sha1(str(local).encode("utf-8")).hexdigest()[:24]
            arc = f"media/{kind}/{name_hash}{local.suffix.lower() or '.bin'}"
            info = zipfile.ZipInfo(arc, date_time=time.localtime()[:6])
            info.compress_type = zipfile.ZIP_STORED
            info.external_attr = 0o100644 << 16
            digest = hashlib.sha256()
            size = 0
            with local.open("rb") as src, archive.open(info, "w", force_zip64=True) as dst:
                for chunk in iter(lambda: src.read(CHUNK_SIZE), b""):
                    dst.write(chunk)
                    digest.update(chunk)
                    size += len(chunk)
                    written_total += len(chunk)
                    job.update(
                        8 + 87 * written_total / total,
                        f"正在写入项目包… 第 {index}/{len(files)} 个文件",
                        "writing",
                    )
            media_items.append({
                "path": arc,
                "kind": kind,
                "sha256": digest.hexdigest(),
                "size": size,
                "source_urls": sorted(u for u in sources[local] if u),
            })

        job.update(96, "正在写入项目索引…", "index")
        manifest["media"] = media_items
        manifest["counts"]["media"] = len(media_items)
        index_info = zipfile.ZipInfo(PACKAGE_INDEX, date_time=time.localtime()[:6])
        index_info.compress_type = zipfile.ZIP_DEFLATED
        index_info.external_attr = 0o100644 << 16
        archive.writestr(index_info, json.dumps(manifest, ensure_ascii=False, separators=(",", ":")))

        project = manifest.get("project") or {}
        summary = {
            "format": PACKAGE_FORMAT,
            "app": PACKAGE_APP,
            "version": PACKAGE_VERSION,
            "data_format": CASE_FORMAT,
            "data_version": CASE_VERSION,
            "title": project.get("title"),
            "description": project.get("description"),
            "cover_url": project.get("cover_url"),
            "exported_at": manifest.get("exported_at"),
            "counts": manifest.get("counts"),
            "media_bytes": total if files else 0,
            "missing_media": manifest.get("missing_media") or [],
        }
        summary_info = zipfile.ZipInfo(PACKAGE_MANIFEST, date_time=time.localtime()[:6])
        summary_info.compress_type = zipfile.ZIP_DEFLATED
        summary_info.external_attr = 0o100644 << 16
        archive.writestr(summary_info, json.dumps(summary, ensure_ascii=False, indent=2))


async def _run_export(job: _Job, project_id: str, fmt: str = "shotfilm") -> None:
    job.update(2, "正在整理项目数据…", "collect")
    async with session_scope() as session:
        try:
            manifest = await _collect_manifest(session, job.user_id, project_id)
        except LookupError as exc:
            raise CasePackageError(str(exc)) from exc
    job.update(5, "正在整理素材…", "media")
    manifest = _sanitize_paths(manifest)
    sources, missing, external = await asyncio.to_thread(_media_sources, manifest)
    manifest["external_urls"] = external
    manifest["missing_media"] = missing
    if missing:
        job.warnings.append(f"有 {len(missing)} 个媒体文件在本机已找不到，未打进包里")
    if len(sources) > MAX_MEDIA_FILES:
        raise CasePackageError(f"项目媒体文件过多（{len(sources)} 个），超过上限 {MAX_MEDIA_FILES}")

    fd, raw = tempfile.mkstemp(prefix="shotfilm-pkg-", suffix=".aicpkg")
    os.close(fd)
    output = Path(raw)
    writer = _write_shuo_package if fmt == "shuo" else _write_package
    try:
        await asyncio.to_thread(writer, output, manifest, sources, job)
    except Exception:
        output.unlink(missing_ok=True)
        raise
    job.file = output
    filename = _package_filename(str((manifest.get("project") or {}).get("title") or ""))
    job.filename = filename.replace(".aicpkg", "-SHUO.aicpkg") if fmt == "shuo" else filename
    job.counts = manifest.get("counts")
    job.percent = 100
    job.stage = "done"
    job.message = "项目包已就绪"


@router.post("/projects/{project_id}/package", summary="收集项目（开始导出 .aicpkg）")
async def start_export(
    project_id: str,
    user: CurrentUser,
    session: SessionDep,
    format: str = Query("shotfilm", pattern="^(shotfilm|shuo)$", description="shotfilm=本软件格式；shuo=SHUO Canvas 能打开的格式"),
) -> dict:
    project = await session.get(Project, project_id)
    if project is None or project.user_id != user.id or project.status == "deleted":
        raise HTTPException(status.HTTP_404_NOT_FOUND, "项目不存在")
    _gc_jobs()
    job = _Job(user.id, "export", project.title)
    _JOBS[job.id] = job
    _spawn(job, lambda: _run_export(job, project_id, format))
    return {"job": job.out()}


@router.get("/project-packages/jobs/{job_id}", summary="项目包任务进度")
async def job_status(job_id: str, user: CurrentUser) -> dict:
    return {"job": _job_for(job_id, user).out()}


@router.get("/project-packages/jobs/{job_id}/file", summary="下载收集好的项目包")
async def job_file(job_id: str, user: CurrentUser) -> FileResponse:
    job = _job_for(job_id, user)
    if not job.done or job.error or job.file is None or not job.file.is_file():
        raise HTTPException(status.HTTP_409_CONFLICT, "项目包还没准备好")
    path = job.file

    def cleanup() -> None:
        path.unlink(missing_ok=True)
        _JOBS.pop(job_id, None)

    return FileResponse(
        path,
        media_type="application/zip",
        filename=job.filename or "project.aicpkg",
        background=BackgroundTask(cleanup),
    )


@router.delete("/project-packages/jobs/{job_id}", summary="丢弃项目包任务")
async def drop_job(job_id: str, user: CurrentUser) -> dict:
    job = _job_for(job_id, user)
    if job.file is not None:
        job.file.unlink(missing_ok=True)
    _JOBS.pop(job_id, None)
    return {"ok": True}


# ---------------------------------------------------------------------------
# 导入项目包
# ---------------------------------------------------------------------------

def _read_json(archive: zipfile.ZipFile, name: str) -> dict[str, Any] | None:
    try:
        info = archive.getinfo(name)
    except KeyError:
        return None
    if info.file_size > MAX_MANIFEST_BYTES:
        raise CasePackageError("项目索引过大")
    try:
        data = json.loads(archive.read(info).decode("utf-8-sig"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise CasePackageError(f"项目包里的 {name} 已损坏") from exc
    return data if isinstance(data, dict) else None


def _shotfilm_case(archive: zipfile.ZipFile) -> dict[str, Any] | None:
    """本格式（manifest + project.json）或旧案例包（manifest 本身就是完整数据）。"""
    manifest = _read_json(archive, PACKAGE_MANIFEST)
    if manifest and manifest.get("format") == PACKAGE_FORMAT and manifest.get("app") == PACKAGE_APP:
        data = _read_json(archive, PACKAGE_INDEX)
        if not data:
            raise CasePackageError("项目包缺少 project.json")
        return data
    if manifest and manifest.get("format") == CASE_FORMAT:
        return manifest
    return None


def _extract_media(
    archive: zipfile.ZipFile,
    case: dict[str, Any],
    root: Path,
    job: _Job,
) -> dict[str, str]:
    media = case.get("media")
    if not isinstance(media, list) or len(media) > MAX_MEDIA_FILES:
        raise CasePackageError("项目包媒体清单不正确")
    if case.get("version") != CASE_VERSION:
        raise CasePackageError("项目包版本过新，请先升级 ShotFilm")
    if not isinstance(case.get("project"), dict):
        raise CasePackageError("项目包缺少项目信息")
    total = sum(int(item.get("size") or 0) for item in media if isinstance(item, dict)) or 1
    done_bytes = 0
    replacements: dict[str, str] = {}
    seen: set[str] = set()
    root.mkdir(parents=True, exist_ok=True)
    for index, item in enumerate(media, start=1):
        if not isinstance(item, dict):
            raise CasePackageError("项目包媒体条目损坏")
        arc = _safe_archive_path(str(item.get("path") or "")).as_posix()
        if arc in seen:
            continue
        seen.add(arc)
        try:
            info = archive.getinfo(arc)
        except KeyError as exc:
            raise CasePackageError(f"项目包缺少媒体文件：{arc}") from exc
        expected = int(item.get("size") or 0)
        if info.file_size != expected:
            raise CasePackageError("项目包媒体大小校验失败，文件可能不完整")
        dest = root / f"media_{uuid.uuid4().hex}{Path(arc).suffix.lower() or '.bin'}"
        digest = hashlib.sha256()
        written = 0
        is_image = Path(arc).suffix.lower() in storage.IMAGE_EXT
        with archive.open(info) as src, dest.open("wb") as dst:
            for chunk in iter(lambda: src.read(CHUNK_SIZE), b""):
                written += len(chunk)
                if written > expected:
                    raise CasePackageError("项目包媒体大小校验失败")
                digest.update(chunk)
                dst.write(chunk)
                done_bytes += len(chunk)
                job.update(
                    10 + 80 * done_bytes / total,
                    f"正在解包{'图片' if is_image else '视频 / 音频'}… 第 {index}/{len(media)} 个文件",
                    "images" if is_image else "clips",
                )
        if item.get("sha256") and digest.hexdigest() != item.get("sha256"):
            raise CasePackageError("项目包媒体完整性校验失败，文件可能已损坏")
        public = _url_for_local_file(dest)
        for source_url in item.get("source_urls") or []:
            if isinstance(source_url, str) and source_url:
                replacements[source_url] = public
    return replacements


# ---------- 外部项目包（SHUO 等）的通用适配 ----------
# 还没拿到 SHUO 的真实 .aicpkg 样本，这里按「剧本工作室」常见结构做尽力识别：
# 找到含剧集 / 角色 / 场景 / 道具列表的 JSON，把能认出来的字段落成我们的项目。
# 认不出就明确报错并让用户把样本给我们，不会造出一个半残的项目。

_TITLE_KEYS = ("title", "name", "projectName", "project_name")
_TEXT_KEYS = ("content", "text", "script", "scriptText", "script_text", "body", "raw_text")
_DESC_KEYS = ("description", "desc", "prompt", "appearance", "summary", "synopsis")
_IMAGE_KEYS = ("image", "imageUrl", "image_url", "cover", "coverUrl", "url", "path", "file", "src", "thumbnail")
_KIND_KEYS = {
    "character": ("characters", "roles", "actors", "character", "角色"),
    "scene": ("scenes", "locations", "backgrounds", "scene", "场景"),
    "prop": ("props", "items", "objects", "prop", "道具"),
}
_EPISODE_KEYS = ("episodes", "chapters", "episode_list", "episodeList", "分集")


def _first(obj: dict, keys: tuple[str, ...]) -> Any:
    for key in keys:
        value = obj.get(key)
        if value not in (None, "", [], {}):
            return value
    return None


def _plain_text(value: Any, depth: int = 0) -> str:
    """把可能是字符串 / 对象 / 段落列表的字段压成纯文本；认不出就返回空串。"""
    if isinstance(value, str):
        return value.strip()
    if depth > 3:
        return ""
    if isinstance(value, dict):
        for key in ("fullText", "full_text", "text", "content", "body", "value", "script"):
            found = _plain_text(value.get(key), depth + 1)
            if found:
                return found
        return ""
    if isinstance(value, list):
        parts = [_plain_text(v, depth + 1) for v in value]
        return "\n".join(p for p in parts if p)
    return ""


def _find_list(obj: Any, keys: tuple[str, ...], depth: int = 0) -> list | None:
    if depth > 4 or not isinstance(obj, dict):
        return None
    for key in keys:
        value = obj.get(key)
        if isinstance(value, list) and value and all(isinstance(v, dict) for v in value[:5]):
            return value
    for value in obj.values():
        found = _find_list(value, keys, depth + 1)
        if found:
            return found
    return None


def _adapt_foreign(archive: zipfile.ZipFile, root: Path, job: _Job) -> tuple[dict[str, Any], dict[str, str]]:
    names = [n for n in archive.namelist() if not n.endswith("/")]
    json_names = sorted(
        (n for n in names if n.lower().endswith(".json")),
        key=lambda n: (n.count("/"), -archive.getinfo(n).file_size),
    )
    best: dict | None = None
    best_score = 0
    for name in json_names[:40]:
        try:
            data = _read_json(archive, name)
        except CasePackageError:
            continue
        if not data:
            continue
        score = sum(
            1 for keys in (*_KIND_KEYS.values(), _EPISODE_KEYS) if _find_list(data, keys)
        )
        if score > best_score:
            best, best_score = data, score
    if not best:
        raise CasePackageError(
            "暂时认不出这个项目包的结构。请把文件发给开发者，"
            "按它的真实格式做适配"
        )

    by_base = {Path(n).name.lower(): n for n in names}
    root.mkdir(parents=True, exist_ok=True)
    extracted: dict[str, str] = {}

    def media_url(ref: Any) -> str | None:
        if not isinstance(ref, str) or not ref:
            return None
        if ref.startswith(("http://", "https://")):
            return ref
        clean = ref.split("?", 1)[0].replace("\\", "/").lstrip("./")
        arc = clean if clean in names else by_base.get(Path(clean).name.lower())
        if not arc:
            return None
        if arc in extracted:
            return extracted[arc]
        suffix = Path(arc).suffix.lower()
        if suffix not in storage.IMAGE_EXT | storage.VIDEO_EXT | storage.AUDIO_EXT:
            return None
        dest = root / f"media_{uuid.uuid4().hex}{suffix}"
        with archive.open(arc) as src, dest.open("wb") as dst:
            shutil.copyfileobj(src, dst, length=CHUNK_SIZE)
        extracted[arc] = _url_for_local_file(dest)
        return extracted[arc]

    title = str(_first(best, _TITLE_KEYS) or Path(archive.filename or "导入项目").stem)[:120]
    old_project_id = str(uuid.uuid4())
    episodes_raw = _find_list(best, _EPISODE_KEYS) or []
    episodes = []
    for index, ep in enumerate(episodes_raw, start=1):
        # 有的包把正文包成对象（{schemaVersion, source, fullText/text…}），直接写库会报类型错
        text = _plain_text(_first(ep, _TEXT_KEYS))
        synopsis = _plain_text(_first(ep, ("synopsis", "summary", "outline", "description")))
        episodes.append({
            "id": str(uuid.uuid4()),
            "project_id": old_project_id,
            "index": index,
            "title": (_plain_text(_first(ep, _TITLE_KEYS)) or f"第{index}集")[:128],
            "synopsis": synopsis or None,
            "script_text": text or None,
            "status": "ready" if text else "pending",
        })
    project_assets = []
    total_kinds = sum(len(_find_list(best, keys) or []) for keys in _KIND_KEYS.values()) or 1
    handled = 0
    for kind, keys in _KIND_KEYS.items():
        for order, item in enumerate(_find_list(best, keys) or []):
            handled += 1
            job.update(10 + 80 * handled / total_kinds, f"正在整理素材和图片… {handled}/{total_kinds}", "images")
            image = media_url(_first(item, _IMAGE_KEYS))
            project_assets.append({
                "id": str(uuid.uuid4()),
                "project_id": old_project_id,
                "kind": kind,
                "name": str(_first(item, _TITLE_KEYS) or f"{kind}{order + 1}")[:64],
                "description": _plain_text(_first(item, _DESC_KEYS)) or None,
                "prompt": item.get("prompt") if isinstance(item.get("prompt"), str) else None,
                "status": "ready" if image else "pending",
                "image_url": image,
                "sort_order": order,
            })
    if not episodes and not project_assets:
        raise CasePackageError("项目包里没有找到剧集或素材")
    raw_text = "\n\n".join(str(ep.get("script_text") or "") for ep in episodes).strip() or None
    case = {
        "format": CASE_FORMAT,
        "version": CASE_VERSION,
        "project": {
            "id": old_project_id,
            "title": title,
            "description": _first(best, ("description", "summary", "synopsis", "logline")),
            "type": "comic_v3",
            "config_json": {"source": "upload", "imported_from": "foreign-aicpkg", "stage": "assets" if project_assets else "script"},
        },
        "workspace": {
            "scripts": [{"id": str(uuid.uuid4()), "project_id": old_project_id, "kind": "summary", "raw_text": raw_text, "content_json": {}}] if raw_text else [],
            "episodes": episodes,
            "project_assets": project_assets,
            "clips": [], "fragments": [], "clip_versions": [], "fragment_versions": [],
        },
        "assets": [],
        "canvas": None,
        "runs": {"canvas_runs": [], "node_runs": []},
        "media": [],
    }
    return case, {}


# ---------------------------------------------------------------------------
# SHUO Canvas 项目包（manifest.packageKind = "aiCanvas.projectPackage"）
# 结构说明见 docs/aicpkg-format.md 的「SHUO 格式」一节。
# ---------------------------------------------------------------------------

SHUO_PACKAGE_KIND = "aiCanvas.projectPackage"
SHUO_SCHEMA_VERSION = 2
SHUO_PAYLOAD_VERSION = 1
SHUO_APP_VERSION = "0.8.16"
SHUO_PROJECT_FILE = "project/project.json"
SHUO_MEDIA_PREFIX = "shuo-media:"
SHUO_KINDS = ("character", "scene", "prop")

_SHUO_PILL_RE = re.compile(r"<span\b([^>]*\bref-pill\b[^>]*)>(.*?)</span>", re.S | re.I)
_SHUO_ATTR_RE = re.compile(r'([\w-]+)="([^"]*)"')
_SHUO_BR_RE = re.compile(r"<br\s*/?>", re.I)
_SHUO_TAG_RE = re.compile(r"</?(?:span|div|p|b|i|u|em|strong|font|section)\b[^>]*>", re.I)
_SHUO_EP_PREFIX_RE = re.compile(r"^\s*第\s*[0-9一二三四五六七八九十百零两]+\s*集\s*[：:·\-—\s]*")
_SHUO_EP_NO_RE = re.compile(r"第\s*(\d+)\s*集")
_OUR_MARK_RE = re.compile(r"\[creative-asset:([^\]]+)\]")


def _shuo_str(value: Any) -> str:
    return value.strip() if isinstance(value, str) else ""


def _shuo_manifest(archive: zipfile.ZipFile) -> dict[str, Any] | None:
    manifest = _read_json(archive, PACKAGE_MANIFEST)
    if manifest and manifest.get("packageKind") == SHUO_PACKAGE_KIND:
        return manifest
    return None


def _shuo_prompt_to_ours(text: str, refs: dict[str, tuple[str, str]]) -> tuple[str, list[str]]:
    """SHUO 的富文本提示词 → 我们的纯文本：素材胶囊换成「名字[creative-asset:<项目素材 id>]」。"""
    used: list[str] = []

    def pill(match: re.Match[str]) -> str:
        attrs = dict(_SHUO_ATTR_RE.findall(match.group(1)))
        label = html.unescape(re.sub(r"<[^>]+>", "", match.group(2))).strip()
        key = attrs.get("data-asset-id", "")
        hit = refs.get(key)
        if hit is None and key.startswith("story-asset:"):
            parts = key.split(":")
            hit = refs.get(parts[2]) if len(parts) > 2 else None
            hit = hit or (refs.get(parts[1]) if len(parts) > 1 else None)
        if hit is None:
            return label
        used.append(hit[0])
        return f"{hit[1]}[creative-asset:{hit[0]}]"

    out = _SHUO_PILL_RE.sub(pill, text or "")
    out = _SHUO_BR_RE.sub("\n", out)
    out = _SHUO_TAG_RE.sub("", out)
    return html.unescape(out).strip(), list(dict.fromkeys(used))


def _shuo_project_type(text: str) -> str:
    rules = (
        (("修仙", "仙门", "飞升", "妖魔", "神魔"), "shenmo_xiuxian"),
        (("玄幻", "灵力", "斗气"), "chuantong_xuanhuan"),
        (("穿越", "重生"), "guzhuang_chuanyue"),
        (("科幻", "废土", "星舰", "末日", "机甲"), "kehuan_feitu"),
        (("乡村", "农村", "村里", "乡土"), "nongcun_xiangtu"),
        (("都市", "公司", "总裁", "职场", "手机", "地铁", "商场"), "dushi_yanqing"),
    )
    for words, key in rules:
        if any(word in text for word in words):
            return key
    return "lishi_gudai"


def _shuo_style(style: str) -> tuple[str, str]:
    """(prod_style, style_key)。"""
    if any(word in style for word in ("3D", "3d", "三维", "CG")):
        return "3d", "high-quality-3d-animation"
    if any(word in style for word in ("动漫", "二次元", "2D", "2d", "卡通", "手绘", "漫画")):
        return "3d", "modern-cel-anime"
    return "realistic", "cinematic-realism"


def _shuo_first_sentence(text: str) -> str:
    body = re.sub(r"^#+\s*.*$", "", text or "", flags=re.M)
    body = " ".join(body.split())
    match = re.search(r"^(.{8,160}?[。！？!?])", body)
    return (match.group(1) if match else body[:120]).strip()


def _adapt_shuo(
    archive: zipfile.ZipFile,
    manifest: dict[str, Any],
    root: Path,
    job: _Job,
) -> tuple[dict[str, Any], dict[str, str]]:
    """把 SHUO 剧本项目包转成我们的案例数据（剧本 + 分集 + 素材 + 分镜片段 + 历史成片）。

    画布不导：打开项目画布时由「剧本工坊」卡片自动整理素材、按集放分镜。
    """
    if int(manifest.get("schemaVersion") or 0) > SHUO_SCHEMA_VERSION:
        job.warnings.append("这个 SHUO 项目包版本比已知的新，部分字段可能没有导入")
    project_file = _safe_archive_path(str(manifest.get("projectFile") or SHUO_PROJECT_FILE)).as_posix()
    payload = _read_json(archive, project_file)
    if not payload or not isinstance(payload.get("project"), dict):
        raise CasePackageError("SHUO 项目包缺少 project.json")
    if payload.get("feature") not in (None, "story"):
        raise CasePackageError("目前只支持导入 SHUO 的剧本项目（剧本工作室），画布项目还不支持")
    shell = payload["project"]
    data = shell.get("data") if isinstance(shell.get("data"), dict) else {}
    sp = data.get("project") if isinstance(data.get("project"), dict) else {}

    # ---- 包内媒体索引：localPath → 包内条目 ----
    by_local: dict[str, dict[str, Any]] = {}
    for item in manifest.get("assets") or []:
        if not isinstance(item, dict):
            continue
        local = str(item.get("localPath") or "").replace("\\", "/").lstrip("/")
        arc = str(item.get("archivePath") or "")
        if local and arc:
            by_local[local] = item
    needed: dict[str, str] = {}  # localPath → 占位符
    fallbacks: dict[str, list[str]] = {}  # 占位符 → 备用文件（原图坏了就用 SHUO 的展示图）
    missing: set[str] = set()

    def media(*candidates: Any) -> str | None:
        """按顺序取第一个包里真有的文件（优先原图，没有再用展示图）。"""
        found: list[str] = []
        for value in candidates:
            if not isinstance(value, str) or not value.strip():
                continue
            if value.startswith(("http://", "https://")) and not found:
                return value
            local = value.split("?", 1)[0].replace("\\", "/").lstrip("/")
            if local in by_local and local not in found:
                found.append(local)
        if found:
            placeholder = needed.setdefault(found[0], f"{SHUO_MEDIA_PREFIX}{found[0]}")
            extra = fallbacks.setdefault(placeholder, [])
            extra.extend(local for local in found[1:] if local not in extra)
            return placeholder
        for value in candidates:
            if isinstance(value, str) and value.strip() and not value.startswith(("http://", "https://")):
                missing.add(value)
                break
        return None

    project_id = str(uuid.uuid4())
    title = (_shuo_str(shell.get("title")) or _shuo_str(sp.get("title"))
             or _shuo_str((manifest.get("project") or {}).get("projectName")) or "SHUO 导入项目")[:120]

    # ---- 分集 ----
    episodes_raw = [ep for ep in data.get("episodes") or [] if isinstance(ep, dict)]
    chapters = {str(ch.get("id")): ch for ch in sp.get("chapters") or [] if isinstance(ch, dict)}
    episodes_raw.sort(key=lambda ep: int(ep.get("number") or 0) or 9999)
    episode_no: dict[str, int] = {}
    episode_rows: list[dict[str, Any]] = []
    episode_id_by_no: dict[int, str] = {}
    for order, ep in enumerate(episodes_raw, start=1):
        number = int(ep.get("number") or 0) or order
        for key in (ep.get("id"), ep.get("planningRef"), *(ep.get("sourceChapterIds") or [])):
            if key:
                episode_no[str(key)] = number
        script = ep.get("script") if isinstance(ep.get("script"), dict) else {}
        chapter = chapters.get(str((ep.get("sourceChapterIds") or [ep.get("id")])[0])) or {}
        text = (_shuo_str(script.get("fullText"))
                or _shuo_str((ep.get("collaborationSource") or {}).get("text"))
                or _shuo_str(chapter.get("content")))
        clips = [c for c in ep.get("clips") or [] if isinstance(c, dict)]
        with_video = sum(1 for c in clips if ((c.get("video") or {}).get("results")))
        status = ("ready" if with_video == len(clips) else "partial" if with_video else "storyboard") if clips else "pending"
        row_id = str(uuid.uuid4())
        episode_id_by_no[number] = row_id
        episode_rows.append({
            "id": row_id,
            "project_id": project_id,
            "index": number,
            "title": (_SHUO_EP_PREFIX_RE.sub("", _shuo_str(ep.get("title"))) or f"第{number}集")[:128],
            "synopsis": _shuo_str(ep.get("synopsis")) or _shuo_str(ep.get("hook")) or None,
            "script_text": text or None,
            "status": status,
        })

    def episode_indexes(*sources: Any) -> list[int]:
        found: set[int] = set()
        for source in sources:
            if isinstance(source, list):
                for key in source:
                    if str(key) in episode_no:
                        found.add(episode_no[str(key)])
            elif isinstance(source, str):
                found.update(int(n) for n in _SHUO_EP_NO_RE.findall(source))
        return sorted(found)

    # ---- 素材：每个形象一条项目素材（第一个/基础形象用原名，其余「名（形象）」） ----
    refs: dict[str, tuple[str, str]] = {}
    usage_refs: dict[tuple[str, str], str] = {}
    base_by_asset: dict[str, str] = {}
    project_assets: list[dict[str, Any]] = []
    asset_rows: list[dict[str, Any]] = []
    order = 0
    raw_assets = [a for a in data.get("assets") or [] if isinstance(a, dict)]
    job.update(
        9, f"已读取 {len(episodes_raw)} 集剧本，正在整理 {len(raw_assets)} 个角色 / 场景 / 道具…", "assets",
    )
    for item in raw_assets:
        kind = str(item.get("kind") or "")
        if kind not in SHUO_KINDS:
            kind = "prop"
        name = _shuo_str(item.get("name")) or f"{kind}{order + 1}"
        appearances = [ap for ap in item.get("appearances") or [] if isinstance(ap, dict)] or [{}]
        base_id = str(item.get("baseAppearanceId") or "")
        appearances.sort(key=lambda ap: 0 if base_id and str(ap.get("id")) == base_id else 1)
        asset_keys = [str(k) for k in (item.get("id"), item.get("ref"), item.get("planningRef")) if k]
        member_eps = [ep_no for ep_no, ep in ((int(e.get("number") or 0), e) for e in episodes_raw)
                      if str(item.get("id")) in [str(x) for x in ep.get("assetIds") or []]]
        for position, ap in enumerate(appearances):
            pa_id = str(uuid.uuid4())
            look = _shuo_str(ap.get("name"))
            label = name if position == 0 else f"{name}（{look or position + 1}）"
            generated = ap.get("generatedImage") if isinstance(ap.get("generatedImage"), dict) else {}
            if not generated:
                images = [g for g in ap.get("generatedImages") or [] if isinstance(g, dict)]
                active = int(ap.get("activeIndex") or 0)
                generated = images[active] if 0 <= active < len(images) else (images[0] if images else {})
            image = media(
                generated.get("originalLocalPath"), generated.get("localPath"),
                ap.get("imageUrl"), generated.get("displayLocalPath"),
                item.get("imageUrl") if position == 0 else None,
            )
            reference = media(ap.get("referenceImageUrl"))
            description = _shuo_str(ap.get("description")) or _shuo_str(item.get("description"))
            voice = _shuo_str(item.get("voiceDescription"))
            role = _shuo_str(item.get("role"))
            asset_row_id = None
            if image:
                asset_row_id = str(uuid.uuid4())
                suffix = Path(image).suffix.lower()
                asset_rows.append({
                    "id": asset_row_id,
                    "type": "image",
                    "url": image,
                    "cdn_url": image,
                    "thumbnail_url": None,
                    "width": generated.get("originalWidth") or None,
                    "height": generated.get("originalHeight") or None,
                    "mime_type": "image/png" if suffix == ".png" else "image/webp" if suffix == ".webp" else "image/jpeg",
                    "source_model": "shuo",
                    "source_model_label": "SHUO 导入",
                    "source_prompt": _shuo_str(ap.get("prompt")) or None,
                    "source_params": {"imported_from": "shuo", "shuo_asset_id": item.get("id"), "shuo_appearance_id": ap.get("id")},
                    "project_id": project_id,
                    "title": label[:120],
                    "is_favorited": False,
                })
            eps = episode_indexes(ap.get("sourceChapterIds"), item.get("sourceChapterIds")) or sorted(set(member_eps)) \
                or episode_indexes(_shuo_str(ap.get("occurrences")) or _shuo_str(item.get("occurrences")))
            text_parts = [description]
            if role and kind == "character" and role not in description:
                text_parts.insert(0, f"{role}。")
            if voice:
                text_parts.append(f"\n声音：{voice}")
            project_assets.append({
                "id": pa_id,
                "project_id": project_id,
                "kind": kind,
                "name": label[:64],
                "description": "".join(text_parts).strip() or None,
                "status": "ready" if image else "pending",
                "image_url": image,
                "ref_urls": [u for u in (image, reference) if u],
                "asset_id": asset_row_id,
                "episode_indexes": eps or None,
                "prompt": description or None,
                "image_prompt_override": None,
                "sort_order": order,
                "audio_text": None,
                "audio_status": "pending",
            })
            order += 1
            ap_keys = [str(k) for k in (ap.get("id"), ap.get("ref"), ap.get("planningRef")) if k]
            for ap_key in ap_keys:
                refs[ap_key] = (pa_id, label[:64])
                for asset_key in asset_keys:
                    refs[f"story-asset:{asset_key}:{ap_key}"] = (pa_id, label[:64])
                    usage_refs[(asset_key, ap_key)] = pa_id
            if position == 0:
                for asset_key in asset_keys:
                    refs.setdefault(asset_key, (pa_id, label[:64]))
                    base_by_asset[asset_key] = pa_id

    # ---- 分镜：一个 SHUO 片段 = 我们一个片段（clip），每个镜头一个分段（fragment） ----
    job.update(10, "正在整理分镜片段…", "assets")
    clip_rows: list[dict[str, Any]] = []
    fragment_rows: list[dict[str, Any]] = []
    version_rows: list[dict[str, Any]] = []
    for ep in episodes_raw:
        number = int(ep.get("number") or 0) or 1
        episode_id = episode_id_by_no.get(number)
        if not episode_id:
            continue
        fragment_index = 0
        for clip_no, clip in enumerate([c for c in ep.get("clips") or [] if isinstance(c, dict)], start=1):
            clip_id = str(uuid.uuid4())
            prompt, used = _shuo_prompt_to_ours(str(clip.get("prompt") or ""), refs)
            for usage in clip.get("assetUsages") or []:
                if not isinstance(usage, dict):
                    continue
                pa = usage_refs.get((str(usage.get("assetRef") or ""), str(usage.get("appearanceRef") or "")))
                pa = pa or base_by_asset.get(str(usage.get("assetRef") or ""))
                if pa:
                    used.append(pa)
            for asset_id in clip.get("assetIds") or []:
                pa = base_by_asset.get(str(asset_id))
                if pa:
                    used.append(pa)
            used = list(dict.fromkeys(used))
            video_block = clip.get("video") if isinstance(clip.get("video"), dict) else {}
            results = [r for r in video_block.get("results") or [] if isinstance(r, dict)]
            urls = [media(r.get("localPath"), r.get("url"), r.get("videoUrl"), r.get("sourceUrl")) for r in results]
            active = int(video_block.get("activeIndex") or 0)
            current = urls[active] if 0 <= active < len(urls) else (urls[-1] if urls else None)
            if not current:
                current = next((u for u in reversed(urls) if u), None)
            shots = [s for s in clip.get("shots") or [] if isinstance(s, dict)]
            duration = float(clip.get("durationSec") or clip.get("videoGenerationDurationSec") or 0) \
                or sum(float(s.get("durationSec") or 0) for s in shots) or 5.0
            clip_title = _shuo_str(clip.get("title")) or f"片段{clip_no:02d}"
            clip_rows.append({
                "id": clip_id,
                "project_id": project_id,
                "episode_id": episode_id,
                "index": int(clip.get("number") or 0) or clip_no,
                "title": clip_title[:128],
                "duration_sec": duration,
                "prompt": prompt or None,
                "prompt_edited": False,
                "referenced_asset_ids": used,
                "version": 1,
                "is_current": True,
                "status": "ready" if prompt else "pending",
                "video_url": current,
                "video_status": "ready" if current else "pending",
            })
            for url in urls:
                if url and url != current:
                    version_rows.append({
                        "id": str(uuid.uuid4()),
                        "clip_id": clip_id,
                        "project_id": project_id,
                        "title": clip_title[:128],
                        "prompt": prompt or None,
                        "referenced_asset_ids": used,
                        "video_url": url,
                    })
            for shot_no, shot in enumerate(shots or [{"visual": clip.get("script"), "durationSec": duration}], start=1):
                fragment_index += 1
                dialogue = _shuo_str(shot.get("dialogue")) or _shuo_str(shot.get("voiceover"))
                visual = _shuo_str(shot.get("visual")) or _shuo_str(clip.get("script"))
                fragment_rows.append({
                    "id": str(uuid.uuid4()),
                    "project_id": project_id,
                    "episode_id": episode_id,
                    "index": fragment_index,
                    "clip_index": int(clip.get("number") or 0) or clip_no,
                    "clip_id": clip_id,
                    "shot_no": f"镜头{shot_no}",
                    "continuity_key": str(shot_no),
                    "prompt": visual or None,
                    "prompt_edited": False,
                    "duration_sec": float(shot.get("durationSec") or 0) or round(duration / max(1, len(shots)), 2),
                    "first_frame_origin": "auto",
                    "status": "ready",
                    "attempts": 0,
                    "kind": "对白" if dialogue else "镜头",
                    "body": visual or None,
                    "dialogue": dialogue or None,
                    "camera": _shuo_str(shot.get("camera")) or None,
                    "sound": _shuo_str(shot.get("audio")) or None,
                    "audio_status": "pending" if dialogue else "skipped",
                })

    if not episode_rows and not project_assets:
        raise CasePackageError("SHUO 项目包里没有找到剧集或素材")

    # ---- 解包需要的媒体：校验大小和 sha256，同一份文件只存一次 ----
    # 同一个账号的媒体池按 sha256 存一份，项目目录里用硬链接：重复导入同一个包不占双份空间，
    # 而且任何一个项目「彻底删除」素材都只删自己的链接，不会影响别的项目。
    root.mkdir(parents=True, exist_ok=True)
    pool = storage.user_dir(job.user_id) / "media-pool"
    pool.mkdir(parents=True, exist_ok=True)
    # 先解形象图、再解片段成片：进度条上「形象图 → 片段」两个阶段各自连续推进
    items = sorted(
        ((local, by_local[local]) for local in needed),
        key=lambda pair: 0 if Path(pair[0]).suffix.lower() in storage.IMAGE_EXT else 1,
    )
    image_total = sum(1 for local, _ in items if Path(local).suffix.lower() in storage.IMAGE_EXT)
    other_total = len(items) - image_total
    if len(items) > MAX_MEDIA_FILES:
        raise CasePackageError("项目包媒体文件过多")
    total = sum(int(item.get("size") or 0) for _, item in items) or 1
    progress = {"bytes": 0}
    by_hash: dict[str, str] = {}
    replacements: dict[str, str] = {}
    broken: list[str] = []
    reused = 0

    def phase_of(local: str, index: int) -> tuple[str, str]:
        """(stage, 「第 k/N 张形象图」这类中文进度)。"""
        if Path(local).suffix.lower() in storage.IMAGE_EXT:
            return "images", f"正在解包形象图… 第 {min(index, image_total)}/{image_total} 张"
        return "clips", f"正在解包片段成片… 第 {max(1, index - image_total)}/{other_total} 个"

    def extract(local: str, index: int) -> str | None:
        """解出一个文件，返回它的对外地址；文件缺失 / 损坏返回 None（记进 missing / broken）。"""
        nonlocal reused
        item = by_local[local]
        stage, label = phase_of(local, index)
        size_hint = int(item.get("size") or 0)
        expected_hash = str(item.get("sha256") or "").lower()
        suffix = Path(local).suffix.lower()
        if suffix not in storage.IMAGE_EXT | storage.VIDEO_EXT | storage.AUDIO_EXT:
            return None
        if expected_hash and expected_hash in by_hash:
            return by_hash[expected_hash]
        dest = root / f"media_{uuid.uuid4().hex}{suffix}"
        pooled = pool / f"{expected_hash}{suffix}" if re.fullmatch(r"[0-9a-f]{64}", expected_hash) else None
        if pooled is not None and pooled.is_file() and pooled.stat().st_size == size_hint:
            _clone_file(pooled, dest)
            reused += 1
            progress["bytes"] += size_hint
            job.update(10 + 78 * progress["bytes"] / total, f"{label}（已有，直接复用）", stage)
        else:
            try:
                arc = _safe_archive_path(str(item.get("archivePath") or "")).as_posix()
                info = archive.getinfo(arc)
            except (KeyError, CasePackageError):
                missing.add(local)
                return None
            expected = size_hint or info.file_size
            digest = hashlib.sha256()
            written = 0
            ok = True
            try:
                with archive.open(info) as src, dest.open("wb") as dst:
                    for chunk in iter(lambda: src.read(CHUNK_SIZE), b""):
                        written += len(chunk)
                        if written > expected:
                            ok = False
                            break
                        digest.update(chunk)
                        dst.write(chunk)
                        progress["bytes"] += len(chunk)
                        job.update(10 + 78 * progress["bytes"] / total, label, stage)
            except (zipfile.BadZipFile, OSError, EOFError):
                ok = False
            if not ok or (expected_hash and digest.hexdigest() != expected_hash):
                dest.unlink(missing_ok=True)
                broken.append(Path(local).name)
                return None
            if pooled is not None and not pooled.exists():
                try:
                    _clone_file(dest, pooled)
                except OSError:
                    pass  # 媒体池只是省空间，失败不影响导入
        public = _url_for_local_file(dest)
        if expected_hash:
            by_hash[expected_hash] = public
        return public

    recovered = 0
    recovered_names: set[str] = set()
    for index, (local, _item) in enumerate(items, start=1):
        placeholder = needed[local]
        public = extract(local, index)
        if public is None:
            for alternative in fallbacks.get(placeholder, []):
                public = extract(alternative, index)
                if public:
                    recovered += 1
                    recovered_names.add(Path(local).name)
                    break
        if public:
            replacements[placeholder] = public

    if broken:
        shown = "、".join(broken[:5]) + ("等" if len(broken) > 5 else "")
        tail = f"其中 {recovered} 个已改用 SHUO 的展示图，" if recovered else ""
        job.warnings.append(f"{len(broken)} 个媒体文件校验失败（{shown}），文件可能已损坏，{tail}其余已跳过、需要重新生成")
    if reused:
        job.warnings.append(f"{reused} 个媒体文件和之前导入的完全相同，已直接复用，没有占用额外空间")

    # 没解出来的媒体：去掉占位，素材变回「待生成」，片段变回「待出片」
    lost = {placeholder for placeholder in needed.values() if placeholder not in replacements}
    never_generated = sum(1 for row in project_assets if not row["image_url"])
    lost_names: list[str] = []
    lost_clips: list[str] = []
    if lost:
        for row in project_assets:
            if row["image_url"] in lost:
                lost_names.append(row["name"])
                row["image_url"] = None
                row["asset_id"] = None
                row["status"] = "pending"
            row["ref_urls"] = [u for u in row["ref_urls"] if u not in lost]
        asset_rows = [row for row in asset_rows if row["url"] not in lost]
        episode_no_by_id = {row["id"]: row["index"] for row in episode_rows}
        for row in clip_rows:
            if row["video_url"] in lost:
                lost_clips.append(f"第{episode_no_by_id.get(row['episode_id'], '?')}集 · {row['title']}")
                row["video_url"] = None
                row["video_status"] = "pending"
        version_rows = [row for row in version_rows if row["video_url"] not in lost]
    # SHUO 重试出片时常把同一个文件存好几份：按真实文件去重，历史版本里同一条视频只留一次
    seen_versions: set[tuple[str, str]] = set()
    current_by_clip = {row["id"]: replacements.get(row["video_url"] or "", row["video_url"]) for row in clip_rows}
    unique_versions: list[dict[str, Any]] = []
    for row in version_rows:
        real = replacements.get(row["video_url"], row["video_url"])
        key = (row["clip_id"], real)
        if real == current_by_clip.get(row["clip_id"]) or key in seen_versions:
            continue
        seen_versions.add(key)
        unique_versions.append(row)
    duplicate_takes = len(version_rows) - len(unique_versions)
    version_rows = unique_versions
    if duplicate_takes:
        job.warnings.append(f"SHUO 里有 {duplicate_takes} 条重复的出片记录（同一个视频文件存了多份），已合并")
    if missing:
        job.warnings.append(f"项目包里少了 {len(missing)} 个媒体文件（SHUO 导出时可能没带上），对应素材需要重新生成")
    if lost_names:
        shown = "、".join(lost_names[:6]) + ("等" if len(lost_names) > 6 else "")
        job.warnings.append(f"{len(lost_names)} 个素材的形象图没能导入（{shown}），已设为「待生成」")
    if never_generated:
        job.warnings.append(f"{never_generated} 个素材在 SHUO 里还没有出图，导入后是「待生成」，可以在素材设定里点「生成未出图」")
    if lost_clips:
        job.warnings.append(f"{len(lost_clips)} 个片段的成片没能导入，已设为「待出片」，提示词和分镜都在")
    # 逐条失败清单（导入摘要里可展开）：哪些文件、为什么、导入后变成什么状态
    for name in broken:
        job.fail_item(
            "媒体文件", name,
            "校验失败（文件可能已损坏），已改用 SHUO 的展示图" if name in recovered_names
            else "校验失败（文件可能已损坏），已跳过",
        )
    for name in sorted(missing):
        job.fail_item("媒体文件", Path(name).name, "项目包里没有这个文件（SHUO 导出时可能没带上）")
    for name in lost_names:
        job.fail_item("素材形象图", name, "图片没导进来，已设为「待生成」")
    for name in lost_clips:
        job.fail_item("片段成片", name, "视频没导进来，已设为「待出片」")

    # ---- 项目与剧本 ----
    style = _shuo_str(sp.get("videoStylePrompt")) or _shuo_str(sp.get("videoStyle")) or _shuo_str(sp.get("customVideoStylePrompt"))
    prod_style, style_key = _shuo_style(style)
    setting = _shuo_str(sp.get("setting"))
    logline = _shuo_str(sp.get("logline")) or _shuo_str(sp.get("summary")) or _shuo_first_sentence(setting)
    compiled = sp.get("compiledScript") if isinstance(sp.get("compiledScript"), dict) else {}
    narration = sp.get("scriptMode") == "narration"
    full_text = (_shuo_str(compiled.get("fullText"))
                 or _shuo_str(sp.get("narrationScript" if narration else "plotScript"))
                 or "\n\n".join(str(row.get("script_text") or "") for row in episode_rows).strip())
    idea = _shuo_str(sp.get("originalCreative")) or _shuo_str((sp.get("collaboration") or {}).get("idea"))
    planning = sp.get("planning") if isinstance(sp.get("planning"), dict) else {}
    ratio = _shuo_str(sp.get("aspectRatio")) or "16:9"
    scene_max = int(planning.get("sceneMaxSeconds") or 0)
    stage = "video" if clip_rows else "assets" if project_assets else "script"
    summary_json = {
        "schema_version": "script_summary.v1",
        "title": title,
        "logline": logline or None,
        "one_sentence_story": logline or None,
        "genre": None,
        "story_type": _shuo_str(sp.get("storyType")) or None,
        "target_audience": _shuo_str(sp.get("targetAudience")) or None,
        "core_hooks": _shuo_str(sp.get("coreHook")) or None,
        "episode_plan_note": None,
        # 故事设定原文（背景 / 人物 / 世界观），工作台「故事设定」页可直接展示
        "story_setting": setting or None,
    }
    scripts = []
    if full_text or setting:
        scripts.append({
            "id": str(uuid.uuid4()),
            "project_id": project_id,
            "kind": "summary",
            "raw_text": full_text or setting,
            "content_json": summary_json,
            "locked": False,
        })
    characters = [
        {"name": row["name"], "role": "", "bio": row["description"] or ""}
        for row in project_assets if row["kind"] == "character" and "（" not in row["name"]
    ]
    if characters:
        scripts.append({
            "id": str(uuid.uuid4()),
            "project_id": project_id,
            "kind": "characters",
            "raw_text": None,
            "content_json": {"characters": characters},
            "locked": False,
        })
    case = {
        "format": CASE_FORMAT,
        "version": CASE_VERSION,
        "project": {
            "id": project_id,
            "title": title,
            "description": logline or None,
            "type": _shuo_project_type(f"{setting}{idea}{full_text[:3000]}"),
            "prod_style": prod_style,
            "shot_tier": 15 if scene_max >= 13 else 10,
            "config_json": {
                "source": "upload",
                "imported_from": "shuo-aicpkg",
                "shuo_project_id": shell.get("id"),
                "shuo_app_version": manifest.get("appVersion"),
                "stage": stage,
                "analyzed": bool(project_assets),
                "aspect_ratio": ratio,
                "ratio": ratio,
                "resolution": "720p",
                "style_key": style_key,
                "style_prompt": style or None,
                "script_mode": "narration" if narration else "dialogue",
                "episode_count": len(episode_rows) or int(planning.get("episodeCount") or 0) or None,
                "seed_text": idea or None,
                "seed_kind": "idea" if idea else None,
            },
        },
        "workspace": {
            "scripts": scripts,
            "episodes": episode_rows,
            "project_assets": project_assets,
            "clips": clip_rows,
            "fragments": fragment_rows,
            "clip_versions": version_rows,
            "fragment_versions": [],
        },
        "assets": asset_rows,
        "canvas": None,
        "runs": {"canvas_runs": [], "node_runs": []},
        "media": [],
    }
    job.counts = {
        "episodes": len(episode_rows),
        "project_assets": len(project_assets),
        "characters": sum(1 for row in project_assets if row["kind"] == "character"),
        "scenes": sum(1 for row in project_assets if row["kind"] == "scene"),
        "props": sum(1 for row in project_assets if row["kind"] == "prop"),
        "images": len(asset_rows),
        "clips": len(clip_rows),
        "clips_with_video": sum(1 for row in clip_rows if row["video_url"]),
        "shots": len(fragment_rows),
        "videos": sum(1 for row in clip_rows if row["video_url"]) + len(version_rows),
        "media": len(replacements),
    }
    return case, replacements


# ---------- 导出成 SHUO 能打开的项目包（format=shuo） ----------

def _shuo_rand(seed: str, length: int = 6) -> str:
    return hashlib.sha1(seed.encode("utf-8")).hexdigest()[:length]


def _shuo_epoch_ms(value: Any) -> int:
    if isinstance(value, str) and value:
        try:
            return int(datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp() * 1000)
        except ValueError:
            pass
    return int(time.time() * 1000)


def _shuo_prompt_from_ours(text: str, pills: dict[str, tuple[str, str, str]]) -> str:
    """我们的「名字[creative-asset:id]」→ SHUO 的素材胶囊 HTML，其余文字做 HTML 转义。"""
    out: list[str] = []
    cursor = 0
    for match in _OUR_MARK_RE.finditer(text or ""):
        pill = pills.get(match.group(1))
        start = match.start()
        if pill:
            name = pill[2]
            if name and text[max(0, start - len(name)):start] == name:
                start -= len(name)
        out.append(html.escape(text[cursor:start], quote=False))
        if pill:
            asset_id, appearance_id, name = pill
            label = f"{name} · 基础形象"
            out.append(
                f'<span class="ref-pill" contenteditable="false" data-label="{html.escape(label, quote=True)}" '
                f'data-ref-origin="asset" data-asset-id="story-asset:{asset_id}:{appearance_id}" '
                f'data-asset-index="0" data-ref-type="image">{html.escape(label, quote=False)}</span>'
            )
        cursor = match.end()
    out.append(html.escape((text or "")[cursor:], quote=False))
    return "".join(out)


def _write_shuo_package(
    output: Path,
    manifest: dict[str, Any],
    sources: dict[Path, set[str]],
    job: _Job,
) -> None:
    thumbs_dir = Path(tempfile.mkdtemp(prefix="shotfilm-shuo-thumbs-"))
    try:
        _write_shuo_package_into(output, manifest, sources, job, thumbs_dir)
    finally:
        shutil.rmtree(thumbs_dir, ignore_errors=True)


def _write_shuo_package_into(
    output: Path,
    manifest: dict[str, Any],
    sources: dict[Path, set[str]],
    job: _Job,
    thumbs_dir: Path,
) -> None:
    project = manifest.get("project") or {}
    workspace = manifest.get("workspace") or {}
    config = project.get("config_json") or {}
    shuo_id = f"story-{_shuo_epoch_ms(project.get('created_at'))}-{_shuo_rand(str(project.get('id')), 5)}"
    title = str(project.get("title") or "未命名剧本")
    now_ms = int(time.time() * 1000)

    url_to_local: dict[str, Path] = {}
    for local, urls in sources.items():
        for url in urls:
            url_to_local[url] = local

    packed: dict[Path, dict[str, Any]] = {}
    plan: list[tuple[Path, str]] = []

    def pack(url: Any, *, image: bool) -> dict[str, Any] | None:
        """登记一个要打包的文件，返回它在 SHUO 里的路径信息。"""
        local = url_to_local.get(url) if isinstance(url, str) else None
        if local is None or not local.is_file():
            return None
        if local in packed:
            return packed[local]
        suffix = local.suffix.lower() or (".png" if image else ".mp4")
        poster = None
        if image:
            digest = hashlib.sha256()
            with local.open("rb") as src:
                for chunk in iter(lambda: src.read(CHUNK_SIZE), b""):
                    digest.update(chunk)
            rel = f"data/assets/original/{digest.hexdigest()}{suffix}"
        else:
            name = _shuo_rand(str(local), 12)
            rel = f"output/sf_{name}{suffix}"
            # SHUO 列表里显示的是封面图：抽一帧做 VideoThumbs，抽不出来就留空（SHUO 会直接显示视频）
            thumb = thumbs_dir / f"vthumb_{name}.jpg"
            try:
                if storage.grab_frame_at(local, thumb, fraction=0.1):
                    poster = f"output/VideoThumbs/vthumb_{name}.jpg"
                    plan.append((thumb, poster))
            except Exception:  # noqa: BLE001
                poster = None
        info = {"localPath": rel, "url": f"/{rel}", "source": local, "poster": poster}
        packed[local] = info
        plan.append((local, rel))
        return info

    # ---- 素材 ----
    project_assets = [row for row in workspace.get("project_assets") or [] if row.get("kind") in SHUO_KINDS]
    episodes = sorted(workspace.get("episodes") or [], key=lambda row: int(row.get("index") or 0))
    episode_ref = {row.get("id"): f"episode-{int(row.get('index') or 0)}" for row in episodes}
    pills: dict[str, tuple[str, str, str]] = {}
    shuo_assets: list[dict[str, Any]] = []
    ref_of: dict[str, tuple[str, str, str]] = {}
    for order, row in enumerate(project_assets, start=1):
        kind = str(row.get("kind"))
        seed = str(row.get("id"))
        asset_id = f"{kind}-{kind}-{order}-{_shuo_rand(seed)}"
        appearance_id = f"appearance-{asset_id}-{_shuo_rand(seed + ':a')}"
        ref = f"{kind}-{order}"
        appearance_ref = f"{ref}-appearance-1"
        name = str(row.get("name") or f"{kind}{order}")
        description = str(row.get("description") or row.get("prompt") or "")
        image = pack(row.get("image_url"), image=True) if row.get("image_url") else None
        eps = [f"episode-{n}" for n in (row.get("episode_indexes") or []) if isinstance(n, int)]
        occurrences = "、".join(f"第{n}集" for n in (row.get("episode_indexes") or []) if isinstance(n, int))
        prompt = str(row.get("prompt") or description)
        generated = None
        if image:
            generated = {
                "sourceId": "", "thumbId": "",
                "localPath": image["localPath"], "originalLocalPath": image["localPath"],
                "displayLocalPath": image["localPath"], "thumbLocalPath": image["localPath"],
                "imageUrl": image["url"], "sourceUrl": image["url"], "thumbUrl": image["url"], "url": image["url"],
                "outputType": "image", "src": image["url"], "resultUrl": image["url"], "localUrl": image["url"],
            }
        appearance = {
            "ref": appearance_ref, "name": "基础形象", "description": description, "occurrences": occurrences,
            "sourceChapterIds": eps, "prompt": prompt, "id": appearance_id, "planningRef": appearance_ref,
            "imageUrl": image["url"] if image else "", "error": "", "imageOrigin": "library" if image else "",
            "sourceAssetId": "", "sourceItemIndex": 0, "sourceFrameId": "", "scriptFacts": "", "visualDesign": "",
            "referenceImageUrl": "",
        }
        if generated:
            appearance["generatedImage"] = generated
            appearance["generatedImages"] = [generated]
            appearance["activeIndex"] = 0
        shuo_assets.append({
            "ref": ref, "kind": kind, "name": name, "role": "", "description": description,
            "voiceDescription": str(row.get("audio_text") or ""), "occurrences": occurrences, "sourceChapterIds": eps,
            "appearances": [appearance], "prompt": prompt, "id": asset_id, "planningRef": ref, "imageUrl": "",
            "baseAppearanceId": appearance_id, "scriptFacts": "", "visualDesign": "",
        })
        pills[seed] = (asset_id, appearance_id, name)
        ref_of[seed] = (ref, appearance_ref, asset_id)

    # ---- 分集与片段 ----
    clips = workspace.get("clips") or []
    fragments = workspace.get("fragments") or []
    versions = workspace.get("clip_versions") or []
    stamp = now_ms
    shuo_episodes: list[dict[str, Any]] = []
    chapters: list[dict[str, Any]] = []
    for ep in episodes:
        number = int(ep.get("index") or 0)
        ep_ref = episode_ref[ep.get("id")]
        text = str(ep.get("script_text") or "")
        ep_title = str(ep.get("title") or f"第{number}集")
        chapters.append({"id": ep_ref, "title": f"第 {number} 集：{ep_title}", "content": text})
        ep_clips = sorted((c for c in clips if c.get("episode_id") == ep.get("id")), key=lambda c: int(c.get("index") or 0))
        shuo_clips: list[dict[str, Any]] = []
        ep_asset_ids: list[str] = []
        for number_in_ep, clip in enumerate(ep_clips, start=1):
            used = [ref_of[a] for a in clip.get("referenced_asset_ids") or [] if a in ref_of]
            ep_asset_ids.extend(asset_id for _, _, asset_id in used)
            members = sorted((f for f in fragments if f.get("clip_id") == clip.get("id")), key=lambda f: int(f.get("index") or 0))
            shots = [{
                "durationSec": float(f.get("duration_sec") or 0),
                "time": "",
                "assetUsages": [{"assetRef": r, "appearanceRef": ar} for r, ar, _ in used],
                "assetRefs": [r for r, _, _ in used],
                "visual": str(f.get("body") or f.get("prompt") or ""),
                "camera": str(f.get("camera") or ""),
                "transitionFromPrevious": "",
                "dialogue": str(f.get("dialogue") or ""),
                "voiceover": "",
                "audio": str(f.get("sound") or ""),
            } for f in members]
            video_urls = [clip.get("video_url")] + [v.get("video_url") for v in versions if v.get("clip_id") == clip.get("id")]
            results = []
            for url in [u for u in dict.fromkeys(video_urls) if u]:
                packed_video = pack(url, image=False)
                if not packed_video:
                    continue
                video_url = packed_video["url"]
                poster_rel = packed_video.get("poster") or ""
                poster_url = f"/{poster_rel}" if poster_rel else ""
                results.append({
                    "videoUrl": video_url, "sourceUrl": video_url, "url": video_url, "src": video_url,
                    "resultUrl": video_url, "localUrl": video_url, "thumbUrl": poster_url, "posterUrl": poster_url,
                    "localPath": packed_video["localPath"], "posterLocalPath": poster_rel, "thumbLocalPath": poster_rel,
                    "videoThumbSrc": video_url, "outputType": "video", "displayUrl": video_url,
                    "remoteFallbackUrl": "", "localSaveError": "", "thumbId": "", "metadata": {},
                    "previewUrl": poster_url, "thumbnailUrl": poster_url, "taskId": "", "taskStartedAt": now_ms,
                })
            ref = f"scene-1-clip-{number_in_ep}"
            duration = float(clip.get("duration_sec") or 0) or sum(s["durationSec"] for s in shots) or 5.0
            shuo_clips.append({
                "ref": ref,
                "title": str(clip.get("title") or f"片段{number_in_ep:02d}"),
                "script": "；".join(s["visual"] + (f"；{s['dialogue']}" if s["dialogue"] else "") for s in shots),
                "transition": "", "creativeIntent": "",
                "shots": shots,
                "durationSec": duration,
                "assetRefs": [r for r, _, _ in used],
                "id": f"episode-split:{shuo_id}:{ep_ref}:{stamp}:1:{ref}",
                "planningRef": ref,
                "number": number_in_ep,
                "promptMode": "minimax-h3",
                "prompt": _shuo_prompt_from_ours(str(clip.get("prompt") or ""), pills),
                "duration": f"{duration:.1f}s",
                "assetUsages": [{"assetRef": r, "appearanceRef": ar} for r, ar, _ in used],
                "assetIds": [asset_id for _, _, asset_id in used],
                "result": {"status": "idle", "taskId": "", "videoUrl": "", "error": ""},
                "videoGenerationDurationSec": int(round(duration)),
                "inputs": {"image": [], "video": [], "audio": []},
                "video": {"results": results, "activeIndex": 0},
            })
        member_assets = [ref_of[str(r.get("id"))][2] for r in project_assets
                         if number in (r.get("episode_indexes") or []) and str(r.get("id")) in ref_of]
        asset_ids = list(dict.fromkeys(ep_asset_ids + member_assets))
        kinds = {a["id"]: a["kind"] for a in shuo_assets}
        episode = {
            "id": ep_ref, "planningRef": ep_ref, "number": number, "title": ep_title,
            "synopsis": str(ep.get("synopsis") or ""), "hook": "", "sourceChapterIds": [ep_ref],
            "assetRefs": [a["ref"] for a in shuo_assets if a["id"] in asset_ids], "assetIds": asset_ids,
            "scriptStatus": "completed" if text else "pending",
            "script": {"schemaVersion": 1, "source": "upload", "episodeRef": ep_ref, "scenes": [], "fullText": text},
            "clips": shuo_clips, "clipCount": len(shuo_clips),
            "characterCount": sum(1 for a in asset_ids if kinds.get(a) == "character"),
            "sceneCount": sum(1 for a in asset_ids if kinds.get(a) == "scene"),
            "propCount": sum(1 for a in asset_ids if kinds.get(a) == "prop"),
            "duration": "--:--", "status": "待拆分" if not shuo_clips else "已拆分",
            "collaborationDocumentId": f"script:{number}",
            "collaborationSource": {"revision": 1, "text": text},
            "videoModelId": "aicanvas/minimax-h3",
        }
        if shuo_clips:
            episode.update({
                "storyboardStale": False, "promptMode": "minimax-h3",
                "durationSec": int(round(sum(c["durationSec"] for c in shuo_clips))),
            })
        shuo_episodes.append(episode)

    scripts = workspace.get("scripts") or []
    summary_row = next((s for s in reversed(scripts) if s.get("kind") == "summary" and s.get("content_json")), None) \
        or next((s for s in scripts if s.get("kind") == "summary"), None) or {}
    summary = summary_row.get("content_json") or {}
    full_text = "\n\n".join(str(e.get("script_text") or "") for e in episodes).strip() or str(summary_row.get("raw_text") or "")
    setting = str(summary.get("story_setting") or "")
    if not setting:
        lines = ["# 故事设定", ""]
        for label, key in (("一句话故事", "one_sentence_story"), ("类型", "story_type"), ("目标观众", "target_audience"),
                           ("核心梗", "core_hooks"), ("集数规划", "episode_plan_note")):
            value = summary.get(key)
            if value:
                lines += [f"## {label}", "", str(value), ""]
        setting = "\n".join(lines).strip() if len(lines) > 2 else ""
    style = str(config.get("style_prompt") or "")
    narration = config.get("script_mode") == "narration"
    data_project = {
        "id": shuo_id, "title": title, "scriptMode": "narration" if narration else "plot", "storyType": str(summary.get("story_type") or ""),
        "videoStyleId": "custom", "videoStylePrompt": style, "customVideoStylePrompt": style, "videoStyle": style,
        "aspectRatio": str(config.get("aspect_ratio") or config.get("ratio") or "16:9"),
        "planning": {"episodeCount": len(episodes), "sceneMaxSeconds": 15 if int(project.get("shot_tier") or 10) >= 15 else 10, "promptMode": "minimax-h3"},
        "sourceDocument": None, "summary": "", "background": "", "setting": setting,
        "logline": str(summary.get("logline") or summary.get("one_sentence_story") or ""),
        "sourceChapters": [], "chapters": chapters,
        "plotScript": full_text, "narrationScript": full_text,
        "targetAudience": str(summary.get("target_audience") or ""), "coreHook": str(summary.get("core_hooks") or ""),
        "storyContract": {"protagonistGoal": "", "centralConflict": "", "stakes": "", "progressionDriver": "",
                          "constraints": "", "climax": "", "ending": ""},
        "plotBeats": [], "continuityFacts": [], "summaryRevision": 1, "outlineSourceSummaryRevision": 0,
        "characters": [], "originalCreative": str(config.get("seed_text") or ""), "rewriteInstruction": "",
        "summaryStatus": "completed" if summary else "pending", "outlineStatus": "completed" if episodes else "pending",
        "compiledScript": {"revision": 1, "episodeIds": [e["id"] for e in shuo_episodes], "fullText": full_text, "confirmedAt": now_ms},
        "collaboration": {"stage": "confirmed", "idea": str(config.get("seed_text") or ""), "draft": "", "brief": "", "directions": []},
        "backgroundTasks": [],
    }
    first_ep = shuo_episodes[0]["id"] if shuo_episodes else ""
    payload = {
        "payloadVersion": SHUO_PAYLOAD_VERSION,
        "feature": "story",
        "project": {
            "id": shuo_id, "title": title,
            "createdAt": _shuo_epoch_ms(project.get("created_at")), "updatedAt": now_ms,
            "projectTitleEdited": True,
            "ui": {"view": "project", "step": 3 if clips else 2 if project_assets else 1, "assetFilter": "character",
                   "assetSplitRatio": None, "assetDetailSplitRatio": 50, "episodeAssetPanelRatio": 22,
                   "episodeEditorPanelRatio": 34, "episodeAssetRailTab": "assets", "assetAppearanceIndexes": {},
                   "assetBaseReferenceEnabled": {}, "outlineSectionOpenState": {}, "pageScrollPositions": {},
                   "selectedAssetId": shuo_assets[0]["id"] if shuo_assets else "", "selectedEpisodeId": first_ep,
                   "selectedClipId": "", "characterVoiceEditor": None, "assetBreakdownVisibleCount": 0},
            "data": {"project": data_project, "assets": shuo_assets, "episodes": shuo_episodes, "clipFrames": []},
        },
    }

    # ---- 写包：assets/<localPath>，边写边算 sha256 ----
    total = sum(local.stat().st_size for local, _ in plan) or 1
    written_total = 0
    entries: list[dict[str, Any]] = []
    with zipfile.ZipFile(output, "w", allowZip64=True, compression=zipfile.ZIP_STORED) as archive:
        for index, (local, rel) in enumerate(plan, start=1):
            info = zipfile.ZipInfo(f"assets/{rel}", date_time=time.localtime()[:6])
            info.compress_type = zipfile.ZIP_STORED
            info.external_attr = 0o100644 << 16
            digest = hashlib.sha256()
            size = 0
            with local.open("rb") as src, archive.open(info, "w", force_zip64=True) as dst:
                for chunk in iter(lambda: src.read(CHUNK_SIZE), b""):
                    dst.write(chunk)
                    digest.update(chunk)
                    size += len(chunk)
                    written_total += len(chunk)
                    job.update(8 + 87 * written_total / total, f"正在写入项目包… 第 {index}/{len(plan)} 个文件", "writing")
            entries.append({"localPath": rel, "archivePath": f"assets/{rel}", "size": size, "sha256": digest.hexdigest()})
        job.update(96, "正在写入项目索引…", "index")
        project_info = zipfile.ZipInfo(SHUO_PROJECT_FILE, date_time=time.localtime()[:6])
        project_info.compress_type = zipfile.ZIP_DEFLATED
        project_info.external_attr = 0o100644 << 16
        archive.writestr(project_info, json.dumps(payload, ensure_ascii=False, indent=2))
        shuo_manifest = {
            "schemaVersion": SHUO_SCHEMA_VERSION,
            "packageKind": SHUO_PACKAGE_KIND,
            "exportedAt": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.") + f"{int(time.time() * 1000) % 1000:03d}Z",
            "appVersion": SHUO_APP_VERSION,
            "project": {"type": "story", "projectId": shuo_id, "projectName": title},
            "projectFile": SHUO_PROJECT_FILE,
            "assets": entries,
            "warnings": [f"有 {len(manifest.get('missing_media') or [])} 个媒体文件在导出机器上已找不到"]
            if manifest.get("missing_media") else [],
        }
        manifest_info = zipfile.ZipInfo(PACKAGE_MANIFEST, date_time=time.localtime()[:6])
        manifest_info.compress_type = zipfile.ZIP_DEFLATED
        manifest_info.external_attr = 0o100644 << 16
        archive.writestr(manifest_info, json.dumps(shuo_manifest, ensure_ascii=False, indent=2))
    manifest.setdefault("counts", {})["media"] = len(entries)


class _ImportCancelled(Exception):
    """用户在「已导入过」提示里选了取消。"""


def _identity_key(kind: str, raw: str) -> str:
    # 存哈希而不是原 id：落库时 `_rewrite_value` 会把字符串里出现的旧实体 id 换成新 id
    return "pkg-" + hashlib.sha1(f"{kind}:{raw}".encode("utf-8")).hexdigest()[:24]


def _package_identity(upload: Path) -> dict[str, Any] | None:
    """只读小索引，认出「这是哪个项目导出的包」，用来判断是否重复导入。认不出返回 None。"""
    try:
        if not zipfile.is_zipfile(upload):
            return None
        with zipfile.ZipFile(upload) as archive:
            manifest = _read_json(archive, PACKAGE_MANIFEST)
            if manifest and manifest.get("packageKind") == SHUO_PACKAGE_KIND:
                raw = str((manifest.get("project") or {}).get("projectId") or "").strip()
                if not raw:
                    return None
                # 12-24：跨设备同步冲突提示用——只读 manifest 已有的字段，不碰导入主流程
                return {"kind": "shuo", "raw": raw, "key": _identity_key("shuo", raw),
                        "exported_at": manifest.get("exportedAt"), "counts": None}
            case = _shotfilm_case(archive)
            if case is None:
                return None
            raw = str((case.get("source") or {}).get("project_id") or (case.get("project") or {}).get("id") or "").strip()
            if not raw:
                return None
            return {"kind": "shotfilm", "raw": raw, "key": _identity_key("shotfilm", raw),
                    "exported_at": (manifest or {}).get("exported_at"), "counts": (manifest or {}).get("counts")}
    except (CasePackageError, zipfile.BadZipFile, OSError, KeyError, ValueError):
        return None


async def _find_duplicate(user_id: str, ident: dict[str, Any]) -> dict | None:
    async with session_scope() as session:
        rows = (
            await session.execute(
                select(Project).where(Project.user_id == user_id, Project.status != "deleted")
            )
        ).scalars().all()
    hits = []
    for row in rows:
        cfg = row.config_json if isinstance(row.config_json, dict) else {}
        if (
            cfg.get("package_source") == ident["key"]
            or (ident["kind"] == "shuo" and str(cfg.get("shuo_project_id") or "") == ident["raw"])
            or (ident["kind"] == "shotfilm" and row.id == ident["raw"])
        ):
            hits.append(row)
    if not hits:
        return None
    hits.sort(key=lambda row: getattr(row, "updated_at", None) or getattr(row, "created_at", None) or datetime.min, reverse=True)
    best = hits[0]
    stamp = getattr(best, "updated_at", None) or getattr(best, "created_at", None)
    return {
        "id": best.id,
        "title": best.title,
        "status": best.status,
        "updated_at": stamp.isoformat() if stamp else None,
        "count": len(hits),
        # 导入包里自带的概况（只读透传，不代表本机现有项目的真实统计，那个需要另外查数据库——
        # 本轮先只给「包是什么时候导出的 + 包里自己记的条目数」，让用户自己对照着决定，不做自动判断）
        "incoming_exported_at": ident.get("exported_at"),
        "incoming_counts": ident.get("counts"),
    }


async def _ask_duplicate(job: _Job, dup: dict) -> None:
    """挂起导入，等用户在弹窗里选「另存为新项目」或「取消」（上传好的包先留着，不用重传）。"""
    job.duplicate = dup
    job.decision = asyncio.Event()
    job.stage = "duplicate"
    job.message = f"这个项目包之前已导入过（「{dup['title']}」），是否另存为新项目？"
    try:
        await asyncio.wait_for(job.decision.wait(), timeout=DECISION_TIMEOUT_SEC)
    except asyncio.TimeoutError:
        job.choice = "cancel"
    job.duplicate = None
    if job.choice != "new":
        raise _ImportCancelled()
    job.update(5, "好的，另存为新项目，继续导入…", "read")


async def _run_import(job: _Job, upload: Path) -> None:
    job.update(4, "正在读取项目包…", "read")
    user_holder: dict[str, Any] = {}
    new_id = str(uuid.uuid4())
    root = storage.user_dir(job.user_id) / "cases" / new_id
    try:
        ident = await asyncio.to_thread(_package_identity, upload)
        duplicate = await _find_duplicate(job.user_id, ident) if ident else None
        if duplicate:
            await _ask_duplicate(job, duplicate)

        def unpack() -> tuple[dict[str, Any], dict[str, str]]:
            if not zipfile.is_zipfile(upload):
                raise CasePackageError(
                    "这个文件不是 zip 结构的项目包（可能下载不完整或不是 .aicpkg）。"
                    "请重新从 SHUO / ShotFilm 导出一次再导入；仍不行就把文件发给开发者，"
                    "按它的格式做适配"
                )
            try:
                archive = zipfile.ZipFile(upload)
            except zipfile.BadZipFile as exc:
                raise CasePackageError("项目包已损坏，无法打开。请重新导出后再导入") from exc
            with archive:
                case = _shotfilm_case(archive)
                if case is not None:
                    job.update(8, "识别到 ShotFilm 项目包，正在解包素材…", "assets")
                    return case, _extract_media(archive, case, root, job)
                shuo = _shuo_manifest(archive)
                if shuo is not None:
                    user_holder["shuo"] = True
                    job.update(8, "识别到 SHUO 项目包，正在读取剧本和素材…", "read")
                    return _adapt_shuo(archive, shuo, root, job)
                user_holder["foreign"] = True
                job.update(8, "正在识别外部项目包的结构…", "assets")
                return _adapt_foreign(archive, root, job)

        case, replacements = await asyncio.to_thread(unpack)
        if ident:
            project_data = case.setdefault("project", {})
            cfg = dict(project_data.get("config_json") or {})
            cfg["package_source"] = ident["key"]
            project_data["config_json"] = cfg
        suffix = IMPORT_SUFFIX
        if duplicate:
            suffix = f"{IMPORT_SUFFIX} {datetime.now().strftime('%m-%d %H:%M')}"
        job.update(92, "正在写入项目（剧集、素材、片段）…", "persist")
        async with session_scope() as session:
            user = await session.get(User, job.user_id)
            if user is None:
                raise CasePackageError("账号不存在，请重新登录后再导入")
            project, counts = await _persist_case_manifest(
                session, user, case, replacements, project_id=new_id, title_suffix=suffix,
            )
            job.project = project_out(project)
            job.counts = {**(job.counts or {}), **counts}
        if user_holder.get("foreign"):
            job.warnings.append("这是外部项目包，已按通用结构导入剧集和素材；分镜和画布需要重新生成")
        if user_holder.get("shuo") and (job.counts or {}).get("clips"):
            job.warnings.append("分镜提示词沿用 SHUO 的写法，已在分镜脚本里标记「来自 SHUO」，建议点「重新生成」换成我们的格式")
        job.title = str(job.project.get("title") or job.title)
        job.percent = 100
        job.stage = "done"
        job.message = "导入完成"
    except _ImportCancelled:
        shutil.rmtree(root, ignore_errors=True)
        job.stage = "cancelled"
        job.message = "已取消导入，原来的项目没有任何改动"
    except Exception:
        shutil.rmtree(root, ignore_errors=True)
        raise
    finally:
        upload.unlink(missing_ok=True)


@router.post("/project-packages/jobs/{job_id}/decision", summary="重复导入时的选择（另存为新项目 / 取消）")
async def job_decision(job_id: str, user: CurrentUser, body: dict = Body(...)) -> dict:
    job = _job_for(job_id, user)
    action = str((body or {}).get("action") or "")
    if action not in ("new", "cancel"):
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "只能选「另存为新项目」或「取消导入」，请刷新页面后重新选一次")
    if job.decision is None or job.decision.is_set():
        raise HTTPException(status.HTTP_409_CONFLICT, "这个导入任务现在不需要确认")
    job.choice = action
    job.decision.set()
    return {"job": job.out()}


@router.post("/projects/import-package", summary="导入项目包（.aicpkg / .zip）")
async def start_import(user: CurrentUser, file: UploadFile = File(...)) -> dict:
    name = file.filename or "project.aicpkg"
    if Path(name).suffix.lower() not in (".aicpkg", ".zip"):
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "请选择 .aicpkg 项目包（或 .zip 案例包）")
    fd, raw = tempfile.mkstemp(prefix="shotfilm-import-", suffix=Path(name).suffix.lower())
    os.close(fd)
    upload = Path(raw)
    size = 0
    try:
        with upload.open("wb") as out:
            while chunk := await file.read(CHUNK_SIZE):
                size += len(chunk)
                if size > MAX_UPLOAD_BYTES:
                    raise HTTPException(status.HTTP_413_REQUEST_ENTITY_TOO_LARGE, "项目包超过 20GB，无法导入")
                out.write(chunk)
    except BaseException:
        upload.unlink(missing_ok=True)
        raise
    finally:
        await file.close()
    _gc_jobs()
    job = _Job(user.id, "import", Path(name).stem)
    _JOBS[job.id] = job
    _spawn(job, lambda: _run_import(job, upload))
    return {"job": job.out()}
