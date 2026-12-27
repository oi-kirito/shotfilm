"""素材中心：列表 / 上传 / 收藏 / 回收站。"""

import asyncio
import os
import re
import tempfile
import zipfile
from datetime import datetime, timezone
from pathlib import Path

from fastapi import APIRouter, File, Form, HTTPException, Query, UploadFile, status
from fastapi.responses import FileResponse
from sqlalchemy import delete, func, select, update
from starlette.background import BackgroundTask

from app.api._ser import asset_out
from app.config import get_settings
from app.deps import CurrentUser, SessionDep
from app.models import Asset, Project, ProjectClip, ProjectEpisode, ProjectFragment
from app.schemas import AssetBatchIds, AssetPatch
from app.services import storage

router = APIRouter(prefix="/assets", tags=["素材"])

# 出片落库时标题只有「片段 1」「镜 3」，几个项目、几集都有片段 1 时分不清。
# 展示层补一个 display_title（「第 2 集 · 片段 1」），原 title 不动；用户改过名的不覆盖。
_DEFAULT_CLIP_TITLE = re.compile(r"^\s*(片段|镜)\s*\d+\s*$")


def clip_display_title(
    asset: dict,
    clips: dict[str, tuple[int, int]],
    fragments: dict[str, tuple[int, int]],
) -> str | None:
    """纯函数：asset_out 的 dict + {clip_id: (集号, 片段号)} + {fragment_id: (集号, 镜号)} → 展示标题。"""
    params = asset.get("source_params") or {}
    if not isinstance(params, dict):
        return None
    title = str(asset.get("title") or "")
    if params.get("source") == "episode_export" and params.get("episode_index"):
        return title or f"第 {params['episode_index']} 集 · 整集导出"
    if title and not _DEFAULT_CLIP_TITLE.match(title):
        return None
    clip_id = str(params.get("clip_id") or "")
    if clip_id and clip_id in clips:
        ep, idx = clips[clip_id]
        return f"第 {ep} 集 · 片段 {idx}"
    frag_id = str(params.get("fragment_id") or "")
    if frag_id and frag_id in fragments:
        ep, idx = fragments[frag_id]
        return f"第 {ep} 集 · 镜 {idx}"
    return None


async def with_display_titles(session, items: list[dict]) -> list[dict]:
    """批量补 display_title：片段、分镜各最多一条 SQL（没有相关素材就不查）。"""
    def ids_of(key: str) -> list[str]:
        out = set()
        for it in items:
            p = it.get("source_params") or {}
            if isinstance(p, dict) and p.get(key):
                out.add(str(p[key]))
        return sorted(out)

    clip_ids, frag_ids = ids_of("clip_id"), ids_of("fragment_id")
    clips: dict[str, tuple[int, int]] = {}
    fragments: dict[str, tuple[int, int]] = {}
    if clip_ids:
        rows = (
            await session.execute(
                select(ProjectClip.id, ProjectEpisode.index, ProjectClip.index)
                .join(ProjectEpisode, ProjectEpisode.id == ProjectClip.episode_id)
                .where(ProjectClip.id.in_(clip_ids))
            )
        ).all()
        clips = {str(cid): (int(ep or 0), int(idx or 0)) for cid, ep, idx in rows}
    if frag_ids:
        rows = (
            await session.execute(
                select(ProjectFragment.id, ProjectEpisode.index, ProjectFragment.index)
                .join(ProjectEpisode, ProjectEpisode.id == ProjectFragment.episode_id)
                .where(ProjectFragment.id.in_(frag_ids))
            )
        ).all()
        fragments = {str(fid): (int(ep or 0), int(idx or 0)) for fid, ep, idx in rows}
    for it in items:
        it["display_title"] = clip_display_title(it, clips, fragments)
    return items


@router.get("", summary="素材列表")
async def list_assets(
    user: CurrentUser,
    session: SessionDep,
    type: str | None = None,
    favorited: bool | None = None,
    trashed: bool = False,
    q: str | None = None,
    project_id: str | None = None,
    limit: int = Query(40, ge=1, le=200),
    offset: int = Query(0, ge=0),
) -> dict:
    stmt = select(Asset).where(Asset.user_id == user.id)
    stmt = stmt.where(Asset.deleted_at.is_not(None) if trashed else Asset.deleted_at.is_(None))
    if type:
        stmt = stmt.where(Asset.type == type)
    if favorited is not None:
        stmt = stmt.where(Asset.is_favorited.is_(favorited))
    if project_id:
        stmt = stmt.where(Asset.project_id == project_id)
    if q:
        stmt = stmt.where(Asset.title.ilike(f"%{q}%") | Asset.source_prompt.ilike(f"%{q}%"))

    total = (await session.execute(select(func.count()).select_from(stmt.subquery()))).scalar() or 0
    rows = (
        await session.execute(stmt.order_by(Asset.created_at.desc()).limit(limit).offset(offset))
    ).scalars().all()
    return {"total": total, "items": await with_display_titles(session, [asset_out(a) for a in rows])}


@router.get("/stats", summary="素材统计")
async def stats(
    user: CurrentUser,
    session: SessionDep,
    trashed: bool = False,
    project_id: str | None = None,
) -> dict:
    scope = [
        Asset.user_id == user.id,
        Asset.deleted_at.is_not(None) if trashed else Asset.deleted_at.is_(None),
    ]
    if project_id:
        scope.append(Asset.project_id == project_id)
    rows = (
        await session.execute(
            select(Asset.type, func.count(Asset.id))
            .where(*scope)
            .group_by(Asset.type)
        )
    ).all()
    by_type = {t: c for t, c in rows}
    fav = (
        await session.execute(
            select(func.count(Asset.id)).where(*scope, Asset.is_favorited.is_(True))
        )
    ).scalar() or 0
    return {"by_type": by_type, "total": sum(by_type.values()), "favorited": fav}


@router.get("/projects", summary="素材来源项目（筛选 / 显示项目名用）")
async def asset_projects(user: CurrentUser, session: SessionDep, trashed: bool = False) -> dict:
    """列出用户的全部项目及各自的素材数量。

    素材库按项目筛选、卡片 / 详情显示「来源项目」、任务记录显示项目名都用它；
    只取 id / 标题 / 类型，不走项目列表那套重查询。
    """
    counts = dict(
        (
            await session.execute(
                select(Asset.project_id, func.count(Asset.id))
                .where(
                    Asset.user_id == user.id,
                    Asset.project_id.is_not(None),
                    Asset.deleted_at.is_not(None) if trashed else Asset.deleted_at.is_(None),
                )
                .group_by(Asset.project_id)
            )
        ).all()
    )
    rows = (
        await session.execute(
            select(Project.id, Project.title, Project.type, Project.status)
            .where(Project.user_id == user.id)
            .order_by(Project.updated_at.desc())
        )
    ).all()
    items = [
        {
            "id": pid,
            "title": title or "未命名项目",
            "type": ptype,
            "deleted": pstatus == "deleted",
            "count": int(counts.get(pid, 0)),
        }
        for pid, title, ptype, pstatus in rows
        if pstatus != "deleted" or counts.get(pid)
    ]
    return {"items": items}


def _zip_name(asset: Asset, used: set[str]) -> str:
    """压缩包里的文件名：用素材标题，去掉文件系统不认的字符，重名时加序号。"""
    path = storage.local_path(asset.url or "") if asset.url else None
    ext = (path.suffix if path else Path((asset.url or "").split("?", 1)[0]).suffix) or ""
    base = re.sub(r'[\\/:*?"<>|\r\n\t]+', " ", (asset.title or "").strip()).strip(" .") or asset.id[:8]
    base = base[:60]
    name = f"{base}{ext}"
    n = 2
    while name.lower() in used:
        name = f"{base} ({n}){ext}"
        n += 1
    used.add(name.lower())
    return name


@router.get("/batch-download", summary="批量下载（打包为 zip）")
async def batch_download(
    user: CurrentUser,
    session: SessionDep,
    ids: str = Query(..., description="逗号分隔的素材 id，最多 200 个"),
) -> FileResponse:
    wanted = [i for i in dict.fromkeys(x.strip() for x in ids.split(",")) if i][:200]
    if not wanted:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "没有选中要下载的素材")
    rows = (
        await session.execute(select(Asset).where(Asset.user_id == user.id, Asset.id.in_(wanted)))
    ).scalars().all()
    order = {aid: i for i, aid in enumerate(wanted)}
    rows = sorted(rows, key=lambda a: order.get(a.id, 0))
    fd, tmp = tempfile.mkstemp(prefix="shotfilm-assets-", suffix=".zip")
    os.close(fd)
    used: set[str] = set()
    packed = 0
    missing: list[str] = []
    try:
        with zipfile.ZipFile(tmp, "w", compression=zipfile.ZIP_STORED, allowZip64=True) as zf:
            for a in rows:
                path = storage.local_path(a.url) if a.url else None
                if path is None or not path.is_file():
                    missing.append(a.title or a.id)
                    continue
                zf.write(path, _zip_name(a, used))
                packed += 1
            if missing:
                zf.writestr(
                    "未能打包的素材.txt",
                    "以下素材的文件不在本机（可能已被删除或是外链），未放进压缩包：\n"
                    + "\n".join(missing),
                )
    except Exception:
        Path(tmp).unlink(missing_ok=True)
        raise
    if packed == 0:
        Path(tmp).unlink(missing_ok=True)
        raise HTTPException(status.HTTP_404_NOT_FOUND, "选中的素材文件都不在本机，无法打包下载")
    stamp = datetime.now().strftime("%Y%m%d-%H%M")
    return FileResponse(
        tmp,
        media_type="application/zip",
        filename=f"素材-{packed}个-{stamp}.zip",
        background=BackgroundTask(lambda: Path(tmp).unlink(missing_ok=True)),
    )


@router.post("/upload", summary="上传素材")
async def upload(
    user: CurrentUser,
    session: SessionDep,
    file: UploadFile = File(...),
    project_id: str | None = Form(None),
) -> dict:
    settings = get_settings()
    project = await session.get(Project, project_id) if project_id else None
    if project_id and (project is None or project.user_id != user.id):
        raise HTTPException(status.HTTP_404_NOT_FOUND, "项目不存在")
    filename = file.filename or "upload.bin"
    extension = Path(filename).suffix.lower()
    if extension not in storage.IMAGE_EXT | storage.VIDEO_EXT | storage.AUDIO_EXT:
        raise HTTPException(
            status.HTTP_415_UNSUPPORTED_MEDIA_TYPE,
            "仅支持图片、视频和音频文件",
        )
    data = await file.read()
    if len(data) > settings.upload_max_mb * 1024 * 1024:
        raise HTTPException(
            status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
            f"文件超过 {settings.upload_max_mb}MB 上限",
        )
    path, url = storage.save_upload(user.id, filename, data)
    asset = await register_media(
        session, user.id, project.id if project else None, path, url, filename, len(data)
    )
    return {"asset": asset}


async def register_media(
    session: SessionDep, user_id: str, project_id: str | None, path: Path, url: str, title: str, size: int,
) -> dict:
    """上传和画布处理共用已写好的文件，媒体探测不阻塞其他请求。"""
    kind = storage.guess_kind(path)
    # 音频没有视频流，probe_media 固定选 v:0 会直接失败
    info = await asyncio.to_thread(storage.probe_audio if kind == "audio" else storage.probe_media, path)
    asset = Asset(
        user_id=user_id,
        type=kind,
        url=url,
        cdn_url=url,
        width=info.get("width"),
        height=info.get("height"),
        duration_sec=info.get("duration_sec"),
        file_size_bytes=info.get("file_size_bytes") or size,
        mime_type=storage.mime_of(path),
        title=storage.human_title(title, "上传素材"),
        project_id=project_id,
        library_visible=not bool(project_id),
    )
    session.add(asset)
    await session.flush()
    return asset_out(asset)


@router.post("/batch-delete", summary="批量移入回收站")
async def batch_delete(
    body: AssetBatchIds, user: CurrentUser, session: SessionDep
) -> dict:
    ids = [i for i in dict.fromkeys(body.ids) if i]
    if not ids:
        return {"ok": True, "deleted": 0, "deleted_ids": []}
    changed = (await session.scalars(
        update(Asset).where(Asset.user_id == user.id, Asset.id.in_(ids), Asset.deleted_at.is_(None))
        .values(deleted_at=datetime.now(timezone.utc)).returning(Asset.id)
    )).all()
    return {"ok": True, "deleted": len(changed), "deleted_ids": list(changed)}


async def _purge_trashed(session, user_id, ids):
    rows = (await session.execute(
        delete(Asset).where(Asset.user_id == user_id, Asset.id.in_(ids), Asset.deleted_at.is_not(None))
        .returning(Asset.id, Asset.url)
    )).all()
    if rows:
        urls = {row.url for row in rows}
        shared = set(await session.scalars(select(Asset.url).where(Asset.url.in_(urls))))
        await session.commit()
        for url in urls - shared:
            path = storage.local_path(url)
            if path is not None and path.is_file():
                try:
                    path.unlink()
                except OSError:
                    pass
    return [row.id for row in rows]


@router.post("/batch-purge", summary="批量彻底删除（不可恢复）")
async def batch_purge(
    body: AssetBatchIds, user: CurrentUser, session: SessionDep
) -> dict:
    ids = [i for i in dict.fromkeys(body.ids) if i]
    if not ids:
        return {"ok": True, "deleted": 0, "deleted_ids": []}
    deleted = await _purge_trashed(session, user.id, ids)
    return {"ok": True, "deleted": len(deleted), "deleted_ids": deleted}


@router.get("/{asset_id}", summary="素材详情")
async def detail(asset_id: str, user: CurrentUser, session: SessionDep) -> dict:
    asset = await session.get(Asset, asset_id)
    if asset is None or asset.user_id != user.id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "素材不存在")
    return {"asset": (await with_display_titles(session, [asset_out(asset)]))[0]}


@router.patch("/{asset_id}", summary="改标题 / 收藏")
async def patch_asset(asset_id: str, body: AssetPatch, user: CurrentUser, session: SessionDep) -> dict:
    asset = await session.get(Asset, asset_id)
    if asset is None or asset.user_id != user.id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "素材不存在")
    if body.title is not None:
        asset.title = body.title[:255]
    if body.is_favorited is not None:
        asset.is_favorited = body.is_favorited
    if body.library_visible is not None:
        asset.library_visible = body.library_visible
    await session.flush()
    # 改名后前端会用返回值覆盖本地那条：这里也带上 display_title，免得旧的展示标题盖住新名字
    return {"asset": (await with_display_titles(session, [asset_out(asset)]))[0]}


@router.post("/{asset_id}/library", summary="把项目产物放进全局素材库")
async def add_to_library(
    asset_id: str, user: CurrentUser, session: SessionDep
) -> dict:
    asset = await session.get(Asset, asset_id)
    if asset is None or asset.user_id != user.id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "素材不存在")
    asset.library_visible = True
    await session.flush()
    return {"asset": asset_out(asset)}


@router.delete("/{asset_id}", summary="移入回收站")
async def trash(asset_id: str, user: CurrentUser, session: SessionDep) -> dict:
    asset = await session.get(Asset, asset_id)
    if asset is None or asset.user_id != user.id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "素材不存在")
    asset.deleted_at = datetime.now(timezone.utc)
    await session.flush()
    return {"ok": True}


@router.post("/{asset_id}/restore", summary="从回收站恢复")
async def restore(asset_id: str, user: CurrentUser, session: SessionDep) -> dict:
    asset = await session.get(Asset, asset_id)
    if asset is None or asset.user_id != user.id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "素材不存在")
    asset.deleted_at = None
    await session.flush()
    return {"asset": asset_out(asset)}


@router.delete("/{asset_id}/purge", summary="彻底删除（不可恢复）")
async def purge(asset_id: str, user: CurrentUser, session: SessionDep) -> dict:
    if await _purge_trashed(session, user.id, [asset_id]):
        return {"ok": True}
    asset = await session.get(Asset, asset_id)
    if asset is None or asset.user_id != user.id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "素材不存在")
    raise HTTPException(status.HTTP_409_CONFLICT, "素材已不在回收站，已保留")
