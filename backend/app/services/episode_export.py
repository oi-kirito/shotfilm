"""整集导出 / 整集预览：收集一集里每个片段「当前版本」的本地成片。

取片规则与 `episode_assembly.assemble_episode`（老的同步导出）一致：
- 片段级成片（ProjectClip.video_url，也就是版本历史里当前选中的那一版）优先，文件真在才算；
- 没有片段级成片时，退回成员分镜的成片（按镜号顺序），**成员全部有片**才算这一段可用。

缺镜时保留已有文件和缺失镜号。后台导出按整段跳过，手工预览版可按确认范围合并。
"""

from __future__ import annotations

import hashlib
import json
from dataclasses import asdict

from sqlalchemy import or_, select
from sqlalchemy.orm import load_only

from app.models import ProjectClip, ProjectFragment
from app.services import storage
from app.services.video_concat import Segment, VideoConcatError


def _file(url: str | None):
    if not url:
        return None
    path = storage.local_path(url)
    return path if path is not None and path.is_file() else None


async def episode_clips_with_members(session, episode, clip_ids=None):
    """工作台和导出共用当前片段及其成员。旧数据未写 clip_id 时按本集片段号归组。"""
    project_id = getattr(episode, "project_id", None)
    stmt = select(ProjectClip).where(
        ProjectClip.episode_id == episode.id, ProjectClip.is_current.is_(True),
    )
    if project_id:
        stmt = stmt.where(ProjectClip.project_id == project_id)
    if clip_ids:
        stmt = stmt.where(ProjectClip.id.in_(clip_ids))
    clips = (await session.execute(stmt.order_by(ProjectClip.index, ProjectClip.id))).scalars().all()
    if not clips:
        return [], {}
    by_clip = {c.id: [] for c in clips}
    by_index = {c.index: c.id for c in clips if c.index > 0}
    members = select(ProjectFragment).where(
        ProjectFragment.episode_id == episode.id,
        or_(ProjectFragment.clip_id.in_(list(by_clip)), ProjectFragment.clip_id.is_(None)),
    ).options(load_only(
        ProjectFragment.id, ProjectFragment.index, ProjectFragment.clip_id, ProjectFragment.clip_index,
        ProjectFragment.duration_sec, ProjectFragment.status, ProjectFragment.video_url,
    ))
    if project_id:
        members = members.where(ProjectFragment.project_id == project_id)
    frags = (await session.execute(members.order_by(ProjectFragment.index, ProjectFragment.id))).scalars().all()
    for f in frags:
        # 已绑定的镜头始终以真实 ID 为准。片段号 0 是用户主动解散的镜头。
        key = f.clip_id or by_index.get(f.index if f.clip_index is None else f.clip_index)
        if key in by_clip:
            by_clip[key].append(f)
    return clips, by_clip


async def collect_episode_segments(session, episode, clip_ids=None) -> list[Segment]:
    clips, by_clip = await episode_clips_with_members(session, episode, clip_ids)

    out: list[Segment] = []
    for c in clips:
        members = by_clip.get(c.id, [])
        duration = float(c.duration_sec or 0) or sum(float(f.duration_sec or 0) for f in members)
        seg = Segment(
            index=int(c.index or 0),
            title=str(c.title or ""),
            duration=duration,
            clip_id=c.id,
        )
        if c.video_url:
            # 整段已选定版本时，分镜可能是更早的单镜成片。文件丢失不能偷偷改用另一版。
            clip_file = _file(c.video_url)
            if clip_file is None:
                seg.reason = "成片文件丢失"
            else:
                seg.paths = [clip_file]
                seg.source = "clip"
                seg.stale = c.video_status != "ready"
        else:
            urls = [f.video_url for f in members]
            files = [_file(u) for u in urls]
            seg.paths = [p for p in files if p is not None]
            seg.included_shots = [f.index for f, path in zip(members, files) if path]
            seg.missing_shots = [f.index for f, path in zip(members, files) if not path]
            # 逐镜项目的片段状态可以一直是 pending，成员是否就绪才是出片依据。
            # 重出中或重出失败时 video_url 会保留旧片，仍可预览但必须标明旧版。
            seg.stale = bool(seg.paths) and (
                c.video_status in ("stale", "rendering", "failed", "failed_hard")
                or any(f.status != "ready" for f, path in zip(members, files) if path)
            )
            if members and all(files):
                seg.source = "fragments"
            elif any(files):
                seg.reason = "部分分镜未出片"
            elif any(urls):
                seg.reason = "成片文件丢失"
            else:
                seg.reason = "未出片"
        out.append(seg)
    return out


def snapshot_segments(segments: list[Segment]) -> list[dict]:
    rows = []
    for segment in segments:
        row = asdict(segment)
        row["paths"] = [storage.public_url(path) for path in segment.paths]
        rows.append(row)
    return rows


def snapshot_version(rows: list[dict], *, ratio: str | None = None) -> str:
    data = {"segments": rows, "ratio": ratio} if ratio is not None else rows
    return hashlib.sha256(json.dumps(data, sort_keys=True, ensure_ascii=False).encode()).hexdigest()


def restore_segments(rows: list[dict]) -> list[Segment]:
    segments = []
    for row in rows:
        paths = [] if row["reason"] else [_file(url) for url in row["paths"]]
        if any(path is None for path in paths):
            raise VideoConcatError(f"第 {row['index']} 段提交时选中的成片文件已丢失，请重新预检并导出")
        segments.append(Segment(**{**row, "paths": paths}))
    return segments
