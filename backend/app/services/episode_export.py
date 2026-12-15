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

from sqlalchemy import select

from app.models import ProjectClip, ProjectFragment
from app.services import storage
from app.services.video_concat import Segment, VideoConcatError


def _file(url: str | None):
    if not url:
        return None
    path = storage.local_path(url)
    return path if path is not None and path.is_file() else None


async def collect_episode_segments(session, episode, clip_ids=None) -> list[Segment]:
    stmt = select(ProjectClip).where(ProjectClip.episode_id == episode.id)
    if clip_ids:
        stmt = stmt.where(ProjectClip.id.in_(clip_ids))
    clips = (await session.execute(stmt.order_by(ProjectClip.index.asc()))).scalars().all()
    if not clips:
        return []
    frags = (
        await session.execute(
            select(ProjectFragment)
            .where(ProjectFragment.clip_id.in_([c.id for c in clips]))
            .order_by(ProjectFragment.index.asc())
        )
    ).scalars().all()
    by_clip: dict[str, list] = {}
    for f in frags:
        by_clip.setdefault(f.clip_id, []).append(f)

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
        clip_file = _file(c.video_url)
        if clip_file is not None:
            seg.paths = [clip_file]
            seg.source = "clip"
            seg.stale = str(c.video_status or "") == "stale"
        else:
            urls = [f.video_url for f in members]
            files = [_file(u) for u in urls]
            seg.paths = [p for p in files if p is not None]
            seg.included_shots = [f.index for f, path in zip(members, files) if path]
            seg.missing_shots = [f.index for f, path in zip(members, files) if not path]
            seg.stale = bool(seg.paths) and (str(c.video_status or "") == "stale" or any(
                str(f.status or "") == "stale" for f, path in zip(members, files) if path
            ))
            if members and all(files):
                seg.source = "fragments"
            elif any(files):
                seg.reason = "部分分镜未出片"
            elif c.video_url or any(urls):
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
