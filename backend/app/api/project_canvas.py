"""项目画布：项目实体是唯一事实源，画布只持久化节点坐标。"""

from __future__ import annotations

import asyncio
import math
import tempfile
import uuid
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlparse

import httpx
from fastapi import APIRouter, HTTPException, status
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import defer

from app.api.assets import register_media
from app.deps import CurrentUser, SessionDep
from app.models import (
    CanvasNodeRun,
    CanvasRun,
    ComfyWorkflow,
    Project,
    ProjectAsset,
    ProjectCanvas as ProjectCanvasRow,
    ProjectClip,
    ProjectEpisode,
    ProjectFragment,
    TaskRun,
)
from app.schemas import (
    CanvasAgentIn,
    CanvasFrameIn,
    CanvasMediaOpIn,
    CanvasPreviewIn,
    CanvasRunIn,
    ProjectCanvasIn,
)
from app.services import storage
from app.services.canvas_agent import canvas_agent_reply
from app.services.comfyui import detect_fields, is_h3_u30_workflow, is_h3_video_workflow
from app.services.canvas_graph import (
    blank_graph,
    normalize_graph,
    plan_retry_targets,
    starter_graph,
    strip_untouched_starter,
    validate_graph,
)
from app.services.canvas_runtime import (
    cancel_run,
    create_run,
    node_result_asset_ids,
    preview_run,
    recent_node_runs as _recent_node_runs,
    review_canvas_shots,
    run_target_ids,
    serialize_run,
)

router = APIRouter(prefix="/projects", tags=["项目画布"])

COLUMN_X = {
    "asset": 72,
    "episode": 442,
    "clip": 812,
    "fragment": 1182,
    "output": 1552,
}
ROW_Y = 72
ROW_GAP = 318

ASSET_KIND_LABELS = {"character": "角色", "scene": "场景", "prop": "道具"}
ASSET_KIND_ORDER = {"character": 0, "scene": 1, "prop": 2}
WORKSPACE_NODE_PREFIX = "workspace-video:"


def _iso(value: datetime | None) -> str | None:
    return value.isoformat() if value else None


def _number(value: object) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    number = float(value)
    return number if math.isfinite(number) else None


def _point(raw: object, fallback_x: float, fallback_y: float) -> tuple[float, float]:
    if isinstance(raw, dict):
        x = _number(raw.get("x"))
        y = _number(raw.get("y"))
        if x is not None and y is not None:
            return x, y
    return fallback_x, fallback_y


def _viewport(raw: object) -> dict[str, float]:
    if isinstance(raw, dict):
        x = _number(raw.get("x"))
        y = _number(raw.get("y"))
        zoom = _number(raw.get("zoom"))
        if x is not None and y is not None and zoom is not None:
            return {"x": x, "y": y, "zoom": min(2.5, max(0.25, zoom))}
    return {"x": 24, "y": 18, "zoom": 1}


def _preview(value: str | None, limit: int = 260) -> str:
    text = " ".join((value or "").split())
    return text[:limit]


def clean_layout_positions(
    positions: dict[str, object], node_ids: set[str]
) -> dict[str, dict[str, float]]:
    """只保留当前投影里仍存在的节点，避免项目删改后留下僵尸坐标。"""
    out: dict[str, dict[str, float]] = {}
    for node_id, raw in positions.items():
        if node_id not in node_ids or not isinstance(raw, dict):
            continue
        x = _number(raw.get("x"))
        y = _number(raw.get("y"))
        if x is not None and y is not None:
            out[node_id] = {"x": x, "y": y}
    return out


def strip_workspace_media(graph: dict) -> dict:
    """移除只读投影，确保工作台视频只保存在项目实体里。"""
    graph = normalize_graph(graph)
    nodes = [
        node
        for node in graph["nodes"]
        if not str(node.get("id") or "").startswith(WORKSPACE_NODE_PREFIX)
    ]
    edges = [
        edge
        for edge in graph["edges"]
        if not str(edge.get("source") or "").startswith(WORKSPACE_NODE_PREFIX)
        and not str(edge.get("target") or "").startswith(WORKSPACE_NODE_PREFIX)
    ]
    return {
        "nodes": nodes,
        "edges": edges,
        "viewport": graph["viewport"],
    }


def merge_workspace_media(
    graph: dict,
    assets: list[ProjectAsset],
    clips: list[ProjectClip],
    fragments: list[ProjectFragment],
    aspect_ratio: str = "16:9",
) -> dict:
    """把工作台已生成的成片投影为稳定的只读视频节点。

    视频仍只存在于 project_clips / project_fragments，不在画布表里复制一份。
    每次读取都先移除上一轮投影，再按当前项目实体重建，删除或替换成片后不会留下僵尸节点。
    """
    graph = strip_workspace_media(graph)
    existing = {str(node.get("id")): node for node in graph["nodes"]}
    nodes = list(graph["nodes"])
    edges = list(graph["edges"])
    output_id = next(
        (
            str(node.get("id"))
            for node in nodes
            if node.get("type") == "output" and node.get("id")
        ),
        "",
    )

    valid_asset_ids = {asset.id for asset in assets}
    clips_with_video = {clip.id for clip in clips if clip.video_url}
    projected_clips = sorted(
        (clip for clip in clips if clip.video_url),
        key=lambda item: (item.episode_id, item.index, item.id),
    )
    workspace_items: list[tuple[str, ProjectClip | ProjectFragment]] = []
    workspace_items.extend(("clip", clip) for clip in projected_clips)
    workspace_items.extend(
        ("fragment", fragment)
        for fragment in sorted(
            fragments,
            key=lambda item: (item.episode_id, item.index, item.id),
        )
        if fragment.video_url and fragment.clip_id not in clips_with_video
    )
    if not workspace_items:
        return graph

    body_by_clip: dict[str, list[ProjectFragment]] = defaultdict(list)
    for fragment in fragments:
        if fragment.clip_id:
            body_by_clip[fragment.clip_id].append(fragment)

    max_y = max(
        (
            float(node.get("position", {}).get("y", 0))
            for node in nodes
            if isinstance(node.get("position"), dict)
        ),
        default=0,
    )
    base_y = max(900.0, max_y + 360.0)

    for index, (kind, item) in enumerate(workspace_items):
        node_id = f"{WORKSPACE_NODE_PREFIX}{kind}:{item.id}"
        if kind == "clip":
            clip = item
            members = body_by_clip.get(clip.id, [])
            title = clip.title or f"片段 {clip.index}"
            prompt = (clip.prompt or "").strip() or "\n".join(
                part
                for part in (
                    (member.video_prompt or member.prompt or "").strip()
                    for member in members
                )
                if part
            )
            duration = clip.duration_sec
            poster_url = clip.last_frame_url or next(
                (
                    member.last_frame_url or member.first_frame_url
                    for member in members
                    if member.last_frame_url or member.first_frame_url
                ),
                None,
            )
            referenced_asset_ids = list(clip.referenced_asset_ids or [])
            status = clip.video_status
        else:
            fragment = item
            title = (
                f"镜头 {fragment.shot_no}"
                if fragment.shot_no
                else f"分镜 {fragment.index}"
            )
            prompt = (fragment.video_prompt or fragment.prompt or "").strip()
            duration = fragment.duration_sec
            poster_url = fragment.last_frame_url or fragment.first_frame_url
            referenced_asset_ids = []
            status = fragment.status

        previous = existing.get(node_id)
        position = previous.get("position") if previous else None
        if not isinstance(position, dict):
            position = {
                "x": 40 + (index % 3) * 340,
                "y": base_y + (index // 3) * 420,
            }
        nodes.append(
            {
                "id": node_id,
                "type": "video_generation",
                "position": position,
                "data": {
                    "label": title,
                    "prompt": prompt,
                    "source_prompt": prompt,
                    "video_url": item.video_url,
                    "poster_url": poster_url,
                    "params": {
                        "ratio": aspect_ratio,
                        "duration": max(2, round(float(duration or 5))),
                        "resolution": "720p",
                    },
                    "status": "succeeded" if item.video_url else status,
                    "workspace_source": kind,
                    "workspace_prompt": (item.prompt or "") if kind == "clip" else (item.video_prompt or item.prompt or ""),
                    "workspace_video_status": status,
                    "workspace_id": item.id,
                    "workspace_episode_id": item.episode_id,
                    "workspace_fragment_ids": (
                        [member.id for member in members]
                        if kind == "clip"
                        else [item.id]
                    ),
                },
            }
        )
        for asset_id in dict.fromkeys(referenced_asset_ids):
            if asset_id not in valid_asset_ids:
                continue
            edge_id = f"workspace-edge:{asset_id}:{node_id}"
            if len(edge_id) > 128:
                continue
            edges.append(
                {
                    "id": edge_id,
                    "source": f"asset:{asset_id}",
                    "target": node_id,
                    "kind": "workspace_asset_video",
                }
            )
        if output_id:
            edge_id = f"workspace-output:{kind}:{item.id}:{output_id}"
            if len(edge_id) <= 128:
                edges.append(
                    {
                        "id": edge_id,
                        "source": node_id,
                        "target": output_id,
                        "kind": "workspace_video_output",
                    }
                )

    previous_by_episode: dict[str, ProjectClip] = {}
    for clip in projected_clips:
        previous = previous_by_episode.get(clip.episode_id)
        previous_by_episode[clip.episode_id] = clip
        if previous is None:
            continue
        edge_id = f"workspace-tail:{previous.id}:{clip.id}"
        if len(edge_id) > 128:
            continue
        edges.append(
            {
                "id": edge_id,
                "source": f"{WORKSPACE_NODE_PREFIX}clip:{previous.id}",
                "target": f"{WORKSPACE_NODE_PREFIX}clip:{clip.id}",
                "kind": "workspace_video_tail",
                "role": "tail_frame",
            }
        )

    return {
        "nodes": nodes,
        "edges": edges,
        "viewport": graph["viewport"],
    }


def _media_box(aspect_ratio: str) -> tuple[float, float]:
    """和前端 BeefCanvas.mediaLayout 同一口径：横版 480 宽、方形 360、竖版 300。"""
    try:
        w_str, h_str = str(aspect_ratio or "16:9").split(":", 1)
        aspect = float(w_str) / float(h_str)
    except (ValueError, ZeroDivisionError):
        aspect = 16 / 9
    if aspect < 0.85:
        return 300.0, round(300 / aspect)
    if aspect < 1.15:
        return 360.0, round(360 / aspect)
    return 480.0, round(480 / aspect)


def add_workspace_episode_groups(graph: dict, aspect_ratio: str = "16:9") -> dict:
    """工作台成片投影成的「片段 N」节点按集套一个分组框（用户：片段没框在一起）。

    分组框也是投影（id 带 workspace-video: 前缀）：每次读取按成员当前位置重算大小，保存时被剥掉，不落库。
    用户自己已经拿分组框把这些片段框住了，就不再重复加。
    """
    nodes = graph.get("nodes") or []
    by_episode: dict[str, list[dict]] = defaultdict(list)
    for node in nodes:
        data = node.get("data") or {}
        if str(node.get("id") or "").startswith(f"{WORKSPACE_NODE_PREFIX}clip:") and data.get("workspace_episode_id"):
            by_episode[str(data["workspace_episode_id"])].append(node)
    if not by_episode:
        return graph
    covered: set[str] = set()
    for node in nodes:
        if node.get("type") == "group" and not str(node.get("id") or "").startswith(WORKSPACE_NODE_PREFIX):
            covered.update(str(x) for x in ((node.get("data") or {}).get("group_member_ids") or []))
    width, height = _media_box(aspect_ratio)
    groups: list[dict] = []
    for episode_id, members in by_episode.items():
        ids = [str(m["id"]) for m in members]
        if all(i in covered for i in ids):
            continue
        xs = [float((m.get("position") or {}).get("x", 0)) for m in members]
        ys = [float((m.get("position") or {}).get("y", 0)) for m in members]
        left, top = min(xs) - 40, min(ys) - 64
        right, bottom = max(xs) + width + 40, max(ys) + height + 40
        groups.append({
            "id": f"{WORKSPACE_NODE_PREFIX}group:episode:{episode_id}",
            "type": "group",
            "position": {"x": left, "y": top},
            "data": {
                "label": f"成片 · {len(members)} 段",
                "width": round(right - left),
                "height": round(bottom - top),
                "group_member_ids": ids,
                "workspace_source": "episode_group",
                "workspace_episode_id": episode_id,
                "params": {},
            },
        })
    if not groups:
        return graph
    # 分组框放在最前面：画布按顺序叠放，框要压在成员下面
    return {**graph, "nodes": [*groups, *nodes]}


def build_project_canvas(
    project: Project,
    assets: list[ProjectAsset],
    episodes: list[ProjectEpisode],
    clips: list[ProjectClip],
    fragments: list[ProjectFragment],
    positions: dict[str, object] | None = None,
    viewport: object = None,
    *,
    layout_saved: bool = False,
    updated_at: datetime | None = None,
) -> dict:
    """把项目实体投影成节点和边。节点文字与状态不在画布表里复制一份。"""
    positions = positions or {}
    assets = sorted(
        assets,
        key=lambda a: (ASSET_KIND_ORDER.get(a.kind, 9), a.sort_order or 0, a.name),
    )
    episodes = sorted(episodes, key=lambda e: (e.index, e.id))
    episode_order = {episode.id: index for index, episode in enumerate(episodes)}
    clips = sorted(
        clips,
        key=lambda c: (episode_order.get(c.episode_id, 10_000), c.index, c.id),
    )
    fragments = sorted(
        fragments,
        key=lambda f: (episode_order.get(f.episode_id, 10_000), f.index, f.id),
    )

    fragments_by_clip: dict[str, list[ProjectFragment]] = defaultdict(list)
    fragments_by_episode: dict[str, list[ProjectFragment]] = defaultdict(list)
    for fragment in fragments:
        fragments_by_episode[fragment.episode_id].append(fragment)
        if fragment.clip_id:
            fragments_by_clip[fragment.clip_id].append(fragment)

    nodes: list[dict] = []
    edges: list[dict] = []
    edge_ids: set[str] = set()

    def add_node(
        node_id: str,
        node_type: str,
        column: str,
        row: int,
        data: dict,
    ) -> None:
        x, y = _point(positions.get(node_id), COLUMN_X[column], ROW_Y + row * ROW_GAP)
        nodes.append({"id": node_id, "type": node_type, "x": x, "y": y, "data": data})

    def add_edge(source: str, target: str, kind: str) -> None:
        edge_id = f"edge:{source}->{target}"
        if edge_id in edge_ids:
            return
        edge_ids.add(edge_id)
        edges.append({"id": edge_id, "source": source, "target": target, "kind": kind})

    for index, asset in enumerate(assets):
        add_node(
            f"asset:{asset.id}",
            "asset",
            "asset",
            index,
            {
                "name": asset.name,
                "kind": asset.kind,
                "kind_label": ASSET_KIND_LABELS.get(asset.kind, asset.kind),
                "description": _preview(asset.description),
                "status": asset.status,
                "image_url": asset.image_url,
                "audio_url": asset.audio_url,
                "audio_status": asset.audio_status,
            },
        )

    clip_ids = {clip.id for clip in clips}
    output_clips = {clip.id for clip in clips if clip.video_url}

    for index, episode in enumerate(episodes):
        episode_clips = [clip for clip in clips if clip.episode_id == episode.id]
        episode_fragments = fragments_by_episode.get(episode.id, [])
        add_node(
            f"episode:{episode.id}",
            "episode",
            "episode",
            index,
            {
                "index": episode.index,
                "title": episode.title,
                "synopsis": _preview(episode.synopsis),
                "status": episode.status,
                "clip_count": len(episode_clips),
                "fragment_count": len(episode_fragments),
            },
        )

    for index, clip in enumerate(clips):
        members = fragments_by_clip.get(clip.id, [])
        add_node(
            f"clip:{clip.id}",
            "clip",
            "clip",
            index,
            {
                "index": clip.index,
                "title": clip.title,
                "duration_sec": clip.duration_sec,
                "prompt": _preview(clip.prompt),
                "status": clip.status,
                "video_status": clip.video_status,
                "video_url": clip.video_url,
                "last_frame_url": clip.last_frame_url,
                "fragment_count": len(members),
                "asset_count": len(clip.referenced_asset_ids or []),
            },
        )

    for index, fragment in enumerate(fragments):
        add_node(
            f"fragment:{fragment.id}",
            "fragment",
            "fragment",
            index,
            {
                "index": fragment.index,
                "shot_no": fragment.shot_no,
                "kind": fragment.kind,
                "episode_id": fragment.episode_id,
                "body": _preview(fragment.body),
                "video_prompt": _preview(fragment.video_prompt or fragment.prompt),
                "frame_prompt": _preview(fragment.frame_prompt),
                "duration_sec": fragment.duration_sec,
                "status": fragment.status,
                "audio_status": fragment.audio_status,
                "first_frame_url": fragment.first_frame_url,
                "video_url": fragment.video_url,
            },
        )

    output_row = 0
    for clip in clips:
        if not clip.video_url:
            continue
        add_node(
            f"output:clip:{clip.id}",
            "output",
            "output",
            output_row,
            {
                "title": clip.title or f"片段 {clip.index}",
                "video_url": clip.video_url,
                "poster_url": clip.last_frame_url,
                "status": clip.video_status,
            },
        )
        output_row += 1

    valid_asset_ids = {asset.id for asset in assets}
    for clip in clips:
        add_edge(f"episode:{clip.episode_id}", f"clip:{clip.id}", "episode_clip")
        for asset_id in dict.fromkeys(clip.referenced_asset_ids or []):
            if asset_id in valid_asset_ids:
                add_edge(f"asset:{asset_id}", f"clip:{clip.id}", "asset_clip")

    for fragment in fragments:
        target = f"fragment:{fragment.id}"
        has_clip = bool(fragment.clip_id and fragment.clip_id in clip_ids)
        if fragment.clip_index == 0 or not has_clip:
            add_edge(f"episode:{fragment.episode_id}", target, "episode_fragment")
        else:
            add_edge(f"clip:{fragment.clip_id}", target, "clip_fragment")

    for clip in clips:
        if clip.id in output_clips:
            add_edge(f"clip:{clip.id}", f"output:clip:{clip.id}", "clip_output")

    return {
        "project": {
            "id": project.id,
            "title": project.title,
            "description": project.description,
        },
        "nodes": nodes,
        "edges": edges,
        "viewport": _viewport(viewport),
        "layout_saved": layout_saved,
        "updated_at": _iso(updated_at),
    }


async def _own_project(session, user, project_id: str) -> Project:
    project = await session.get(Project, project_id)
    if project is None or project.user_id != user.id or project.status == "deleted":
        raise HTTPException(status.HTTP_404_NOT_FOUND, "项目不存在")
    return project


async def _load_graph(session, project: Project):
    assets = (
        await session.execute(
            select(ProjectAsset).where(ProjectAsset.project_id == project.id)
        )
    ).scalars().all()
    episodes = (
        await session.execute(
            select(ProjectEpisode).where(ProjectEpisode.project_id == project.id)
        )
    ).scalars().all()
    clips = (
        await session.execute(
            select(ProjectClip).where(ProjectClip.project_id == project.id)
        )
    ).scalars().all()
    fragments = (
        await session.execute(
            select(ProjectFragment).where(ProjectFragment.project_id == project.id)
        )
    ).scalars().all()
    return list(assets), list(episodes), list(clips), list(fragments)


async def _project_has_script(session, project_id: str) -> bool:
    """项目里有剧本内容（分集 / 素材 / 片段任意一样）。"""
    for model in (ProjectEpisode, ProjectAsset, ProjectClip):
        found = (
            await session.execute(select(model.id).where(model.project_id == project_id).limit(1))
        ).first()
        if found is not None:
            return True
    return False


def _base_graph(row: ProjectCanvasRow | None, has_script: bool) -> dict:
    """画布底图。11-26：有剧本的项目第一次打开不放入门模板；已经存进去、但一直没动过的模板也去掉
    （见 strip_untouched_starter）。纯空白项目照旧给 4 个入门节点。"""
    if row is None:
        return normalize_graph(blank_graph() if has_script else starter_graph())
    graph = normalize_graph(row.graph_json)
    return strip_untouched_starter(graph) if has_script else graph


async def _canvas_row(
    session, project_id: str, *, lock: bool = False
) -> ProjectCanvasRow | None:
    stmt = select(ProjectCanvasRow).where(ProjectCanvasRow.project_id == project_id)
    if lock:
        stmt = stmt.with_for_update()
    return (await session.execute(stmt)).scalar_one_or_none()


ASSET_TASK_TYPES = ("extract_assets",)
FAILURE_ERROR_LIMIT = 600


def _task_time(task) -> datetime | None:
    return task.finished_at or task.updated_at or task.created_at


def _failure_info(task) -> dict:
    error = str(task.error or "").strip()
    if len(error) > FAILURE_ERROR_LIMIT:
        error = error[:FAILURE_ERROR_LIMIT] + "…"
    at = _task_time(task)
    # SQLite 读回来的时间没有时区，库里存的是 UTC：补上，前端才能换成本地时间
    if at is not None and at.tzinfo is None:
        at = at.replace(tzinfo=timezone.utc)
    return {"error": error, "task_id": task.id, "failed_at": _iso(at)}


def asset_failure_map(project_id: str, assets, tasks) -> dict[str, dict]:
    """素材节点的失败原因：每个当前失败的素材 → 最近一次相关失败任务。

    失败原因记在出图任务上（extract_assets），素材本身只有 status=failed。
    - 失败任务：优先算到 result.project_asset_id（失败时正在出的那张），再看 payload.asset_ids；
      两者都没有（整项目出图一上来就失败，如没配模型）→ 算到当前所有失败的素材。
    - 成功任务：payload.asset_ids 指定的那几张，没指定就是整个项目，清掉更早的失败。
    - 按时间从旧到新扫，后来的覆盖先前的；最后只保留现在仍是 failed 的素材。
    """
    failed_ids = {a.id for a in assets if a.status == "failed"}
    if not failed_ids:
        return {}
    all_ids = {a.id for a in assets}
    relevant = [
        task
        for task in tasks
        if str((task.payload or {}).get("project_id") or "") == project_id
        and task.status in ("failed", "succeeded")
    ]
    relevant.sort(key=lambda task: (_task_time(task) or datetime.min).replace(tzinfo=None))
    out: dict[str, dict] = {}
    for task in relevant:
        payload_ids = [
            str(x) for x in ((task.payload or {}).get("asset_ids") or []) if str(x) in all_ids
        ]
        if task.status == "succeeded":
            for asset_id in payload_ids or all_ids:
                out.pop(asset_id, None)
            continue
        claimed = str((task.result or {}).get("project_asset_id") or "")
        targets = [
            asset_id
            for asset_id in dict.fromkeys(([claimed] if claimed else []) + payload_ids)
            if asset_id in failed_ids
        ]
        if not targets and not payload_ids:
            targets = sorted(failed_ids)
        info = _failure_info(task)
        if not info["error"]:
            continue
        for asset_id in targets:
            out[asset_id] = info
    return {asset_id: info for asset_id, info in out.items() if asset_id in failed_ids}


async def _asset_failures(session, project: Project, assets) -> dict[str, dict]:
    """一次查询取本项目最近的出图任务，再在内存里按素材归并；没有失败素材时不查库。"""
    if not any(asset.status == "failed" for asset in assets):
        return {}
    tasks = (
        await session.execute(
            select(TaskRun)
            .where(
                TaskRun.user_id == project.user_id,
                TaskRun.domain == "comic",
                TaskRun.task_type.in_(ASSET_TASK_TYPES),
                TaskRun.status.in_(("failed", "succeeded")),
            )
            .order_by(TaskRun.created_at.desc())
            .limit(300)
        )
    ).scalars().all()
    return asset_failure_map(project.id, assets, list(tasks))


WORKSHOP_FAILURE_LIMIT = 20


def parse_workshop_ids(raw: str | None, host_id: str) -> list[str]:
    """`?workshops=a,b`：去空、去重、去掉主项目自己，最多 WORKSHOP_FAILURE_LIMIT 个。"""
    out: list[str] = []
    for part in str(raw or "").split(","):
        pid = part.strip()
        if pid and pid != host_id and pid not in out:
            out.append(pid)
    return out[:WORKSHOP_FAILURE_LIMIT]


def workshop_failure_maps(project_ids, assets, tasks) -> dict[str, dict[str, dict]]:
    """画布上挂的其他剧本工坊：按项目分别归并素材失败原因（复用 asset_failure_map）。

    没有失败素材的项目不出现在结果里。
    """
    by_project: dict[str, list] = defaultdict(list)
    for asset in assets:
        by_project[str(asset.project_id)].append(asset)
    out: dict[str, dict[str, dict]] = {}
    for pid in project_ids:
        items = by_project.get(pid) or []
        if not any(a.status == "failed" for a in items):
            continue
        found = asset_failure_map(pid, items, tasks)
        if found:
            out[pid] = found
    return out


async def _workshop_failures(session, user, project_ids: list[str]) -> dict[str, dict[str, dict]]:
    """批量：最多三条 SQL（本人项目 → 这些项目的素材 → 最近出图任务），没有失败素材时不查任务。"""
    if not project_ids:
        return {}
    owned = (
        await session.execute(
            select(Project.id).where(
                Project.id.in_(project_ids),
                Project.user_id == user.id,
                Project.status != "deleted",
            )
        )
    ).scalars().all()
    owned_ids = [pid for pid in project_ids if pid in set(owned)]
    if not owned_ids:
        return {}
    assets = (
        await session.execute(
            select(ProjectAsset).where(ProjectAsset.project_id.in_(owned_ids))
        )
    ).scalars().all()
    if not any(asset.status == "failed" for asset in assets):
        return {}
    tasks = (
        await session.execute(
            select(TaskRun)
            .where(
                TaskRun.user_id == user.id,
                TaskRun.domain == "comic",
                TaskRun.task_type.in_(ASSET_TASK_TYPES),
                TaskRun.status.in_(("failed", "succeeded")),
            )
            .order_by(TaskRun.created_at.desc())
            .limit(300 + 100 * len(owned_ids))
        )
    ).scalars().all()
    return workshop_failure_maps(owned_ids, list(assets), list(tasks))


async def _node_task_errors(session, node_runs: dict[str, CanvasNodeRun]) -> dict[str, str]:
    """画布运行里失败却没记原因的节点：批量回查它关联的任务的 error。"""
    task_ids = sorted({
        run.task_id
        for run in node_runs.values()
        if run.status == "failed" and not run.error and run.task_id
    })
    if not task_ids:
        return {}
    rows = (
        await session.execute(select(TaskRun).where(TaskRun.id.in_(task_ids)))
    ).scalars().all()
    return {row.id: str(row.error) for row in rows if row.error}


async def _owned_run(session, user, project_id: str, run_id: str) -> CanvasRun:
    run = await session.get(CanvasRun, run_id)
    if run is None or run.user_id != user.id or run.project_id != project_id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "运行记录不存在")
    return run


async def _active_canvas_run(
    session, user_id: str, project_id: str
) -> CanvasRun | None:
    return (
        await session.execute(
            select(CanvasRun)
            .where(
                CanvasRun.user_id == user_id,
                CanvasRun.project_id == project_id,
                CanvasRun.status.in_(["pending", "running"]),
            )
            .order_by(CanvasRun.created_at.desc())
            .limit(1)
        )
    ).scalars().first()


async def _run_payload(session, run: CanvasRun) -> dict:
    nodes = (
        await session.execute(
            select(CanvasNodeRun)
            .where(CanvasNodeRun.run_id == run.id)
            .order_by(CanvasNodeRun.created_at.asc())
        )
    ).scalars().all()
    return serialize_run(run, list(nodes))


async def _interrupted_sequence(session, user_id: str, project_id: str) -> dict | None:
    # 只恢复最后一次运行的手动重试入口，不能越过更新的任务或用户主动停止的整批。
    latest = await session.scalar(
        select(CanvasRun).options(defer(CanvasRun.graph_json))
        .where(CanvasRun.user_id == user_id, CanvasRun.project_id == project_id)
        .order_by(CanvasRun.created_at.desc(), CanvasRun.started_at.desc().nulls_last()).limit(1)
    )
    if (latest and latest.status in ("failed", "partial_failed")
            and isinstance(latest.summary_json, dict) and latest.summary_json.get("sequential")):
        return await _run_payload(session, latest)
    return None


async def _frame_source(url: str, workdir: Path) -> Path:
    parsed = urlparse(url)
    source_url = parsed.path if "/static/" in parsed.path else url
    if "/static/" in source_url:
        local = storage.local_path(source_url[source_url.index("/static/") :])
        if local is not None and local.is_file():
            return local

    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise ValueError("视频地址不可读取")

    suffix = Path(parsed.path).suffix.lower()
    if suffix not in storage.VIDEO_EXT:
        suffix = ".mp4"
    dest = workdir / f"source{suffix}"
    total = 0
    async with httpx.AsyncClient(
        follow_redirects=True,
        timeout=httpx.Timeout(connect=15, read=180, write=30, pool=15),
    ) as client:
        async with client.stream("GET", url) as response:
            response.raise_for_status()
            declared = int(response.headers.get("content-length") or 0)
            if declared > 512 * 1024 * 1024:
                raise ValueError("视频文件过大，暂时无法截帧")
            with dest.open("wb") as file:
                async for chunk in response.aiter_bytes():
                    total += len(chunk)
                    if total > 512 * 1024 * 1024:
                        raise ValueError("视频文件过大，暂时无法截帧")
                    file.write(chunk)
    if not dest.is_file() or dest.stat().st_size == 0:
        raise ValueError("视频下载失败")
    return dest


def _canvas_payload(
    project: Project,
    row: ProjectCanvasRow | None,
    node_runs: dict[str, CanvasNodeRun] | None = None,
    workspace_entities: tuple[
        list[ProjectAsset],
        list[ProjectClip],
        list[ProjectFragment],
    ]
    | None = None,
    task_errors: dict[str, str] | None = None,
    asset_failures: dict[str, dict] | None = None,
) -> dict:
    has_script = bool(workspace_entities is not None and any(len(items) for items in workspace_entities))
    graph = _base_graph(row, has_script)
    if workspace_entities is not None:
        graph = merge_workspace_media(
            graph, *workspace_entities,
            aspect_ratio=str((project.config_json or {}).get("aspect_ratio") or "16:9"),
        )
        positions = clean_layout_positions(
            (row.layout_json or {}) if row is not None else {},
            {node["id"] for node in graph["nodes"]},
        )
        for node in graph["nodes"]:
            if node["id"].startswith(WORKSPACE_NODE_PREFIX) and node["id"] in positions:
                node["position"] = positions[node["id"]]
            settings = ((row.layout_json or {}).get("workspace_settings", {}).get(node["id"], {})
                        if row is not None else {})
            if node["id"].startswith(WORKSPACE_NODE_PREFIX) and isinstance(settings, dict):
                node["data"]["model_str"] = settings.get("model_str", "")
                node["data"]["params"].update({
                    key: value for key, value in settings.items()
                    if key in ("ratio", "resolution")
                })
        # 成员位置都定下来以后再按集套分组框（框的大小跟着成员走）
        graph = add_workspace_episode_groups(
            graph, str((project.config_json or {}).get("aspect_ratio") or "16:9"),
        )
    by_node = node_runs or {}
    nodes = []
    for node in graph["nodes"]:
        current = dict(node)
        latest = by_node.get(str(node.get("id")))
        if latest is not None:
            data = dict(current.get("data") or {})
            data["status"] = latest.status
            result = latest.result_json or {}
            data["run_state"] = {
                "run_id": latest.run_id,
                "status": latest.status,
                "signature": latest.input_signature,
                "result_version": latest.result_version,
                "task_id": latest.task_id,
                "asset_ids": node_result_asset_ids(latest),
                "error": latest.error or (task_errors or {}).get(latest.task_id or ""),
                "blocking_reason": latest.blocking_reason,
                "progress": result.get("progress"),
                "stage": result.get("stage"),
                "started_at": result.get("started_at"),
            }
            current["data"] = data
        else:
            data = dict(current.get("data") or {})
            stale_status = str(
                data.get("status") or (data.get("run_state") or {}).get("status") or ""
            )
            if stale_status in ("pending", "queued", "running"):
                data["status"] = "idle"
                data["run_state"] = {
                    **(data.get("run_state") or {}),
                    "status": "idle",
                    "task_id": None,
                    "progress": 0,
                    "stage": None,
                }
                current["data"] = data
        nodes.append(current)
    return {
        "project": {
            "id": project.id,
            "title": project.title,
            "description": project.description,
        },
        "nodes": nodes,
        "edges": graph["edges"],
        "viewport": graph["viewport"],
        "revision": row.revision if row is not None else 0,
        "graph_saved": bool(row is not None and row.graph_json),
        "updated_at": _iso(row.updated_at) if row is not None else None,
        # 素材节点在前端按项目素材生成，失败原因按「项目素材 id」给
        "asset_failures": asset_failures or {},
    }


@router.get("/{project_id}/canvas", summary="读取项目画布")
async def read_project_canvas(
    project_id: str, user: CurrentUser, session: SessionDep
) -> dict:
    project = await _own_project(session, user, project_id)
    row = await _canvas_row(session, project.id)
    assets, _episodes, clips, fragments = await _load_graph(session, project)
    node_ids = [node["id"] for node in _base_graph(row, bool(assets or clips or fragments))["nodes"]]
    node_runs = await _recent_node_runs(session, user.id, project.id, node_ids)
    canvas = _canvas_payload(
        project,
        row,
        node_runs,
        (assets, clips, fragments),
        task_errors=await _node_task_errors(session, node_runs),
        asset_failures=await _asset_failures(session, project, assets),
    )
    if any(node.status in ("failed", "blocked", "canceled") for node in node_runs.values()):
        canvas["retry_run"] = await _interrupted_sequence(session, user.id, project.id)
    return {"canvas": canvas}


@router.get("/{project_id}/canvas/failures", summary="画布素材节点的失败原因")
async def read_project_canvas_failures(
    project_id: str, user: CurrentUser, session: SessionDep, workshops: str | None = None
) -> dict:
    """素材在抽屉 / 工作台里重出失败后，画布不重读整张图也能拿到原因。

    `workshops=a,b`：顺带批量查画布上挂的其他剧本工坊（只认本人的项目），
    结果在 `workshop_failures`（项目 id → 素材 id → 原因）。
    """
    project = await _own_project(session, user, project_id)
    assets = (
        await session.execute(
            select(ProjectAsset).where(ProjectAsset.project_id == project.id)
        )
    ).scalars().all()
    out: dict = {"asset_failures": await _asset_failures(session, project, list(assets))}
    if workshops is not None:
        out["workshop_failures"] = await _workshop_failures(
            session, user, parse_workshop_ids(workshops, project.id)
        )
    return out


@router.post("/{project_id}/canvas/frame", summary="从画布视频截取当前帧")
async def capture_project_canvas_frame(
    project_id: str,
    body: CanvasFrameIn,
    user: CurrentUser,
    session: SessionDep,
) -> dict:
    await _own_project(session, user, project_id)
    missing = _media_tools_missing("截取画面")
    if missing:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, missing)
    dest = storage.user_dir(user.id) / f"frame_{uuid.uuid4().hex[:16]}.jpg"
    try:
        with tempfile.TemporaryDirectory(prefix="shotfilm-frame-") as temp:
            source = await _frame_source(body.url, Path(temp))
            ok = await asyncio.to_thread(
                storage.grab_frame_at,
                source,
                dest,
                at_sec=body.time_sec,
            )
        if not ok:
            raise ValueError("这一帧读取失败，请换一个时间点")
    except (httpx.HTTPError, ValueError) as exc:
        dest.unlink(missing_ok=True)
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, str(exc)) from exc
    return await _media_result(session, user.id, project_id, dest, body.asset_title)


async def _media_result(session, user_id: str, project_id: str, path: Path, title: str | None) -> dict:
    url = storage.public_url(path)
    # 抽帧宫格等临时预览只要 URL，不逐张加入项目。
    if not title:
        return {"url": url}
    asset = await register_media(session, user_id, project_id, path, url, title, path.stat().st_size)
    return {"url": url, "asset": asset}


# 倒放要把整段解码进内存，过长的视频直接拒绝，免得把机器卡死
_REVERSE_MAX_SEC = 60.0

_MEDIA_OP_LABELS = {
    "reverse": "倒放",
    "extract_audio": "提取音频",
    "mute": "去掉声音",
    "trim": "剪辑",
}


def no_media_tools_text(action: str) -> str:
    """本机没有 ffmpeg / ffprobe 时的说明（11-25）：不引导安装（用户定了不装），只说清做不了什么。"""
    return (
        f"本机没有视频处理组件（ffmpeg / ffprobe），{action or '这一步视频处理'}做不了，画布里其他功能不受影响。"
        "如果电脑上其实已有 ffmpeg，可在 backend\\.env 里用 FFMPEG_PATH / FFPROBE_PATH 指向它，重启后端生效"
    )


def _media_tools_missing(action: str) -> str | None:
    """倒放 / 截帧 / 合并前先看一眼本机有没有 ffmpeg：没有就一开始说清楚，
    不再等跑完了才报「文件可能已损坏」「换一个时间点」这类误导的原因。有就返回 None。"""
    try:
        ready = _ffmpeg_ready()
    except Exception:  # noqa: BLE001 - 探测本身出错时不确定，别乱报，照常往下走
        return None
    return None if ready else no_media_tools_text(action)


def _run_media_op(source: Path, dest: Path, body: CanvasMediaOpIn) -> None:
    """同步执行 ffmpeg（在线程里跑）。失败抛 ValueError，信息给用户看。"""
    import subprocess

    from app.config import get_settings

    info = storage.probe_media(source)
    duration = float(info.get("duration_sec") or 0.0)
    if duration <= 0:
        raise ValueError("读不到视频时长，文件可能已损坏")
    has_audio = storage.has_audio_stream(source)
    ffmpeg = get_settings().ffmpeg_bin
    video_codec = ["-c:v", "libx264", "-preset", "fast", "-crf", "18", "-pix_fmt", "yuv420p"]
    if body.op == "reverse":
        if duration > _REVERSE_MAX_SEC:
            raise ValueError(f"倒放只支持 {int(_REVERSE_MAX_SEC)} 秒以内的视频，先剪短再倒放")
        cmd = [ffmpeg, "-y", "-loglevel", "error", "-i", str(source), "-map", "0:v:0", "-vf", "reverse", *video_codec]
        if has_audio:
            cmd += ["-map", "0:a:0", "-af", "areverse", "-c:a", "aac"]
        else:
            cmd += ["-an"]
    elif body.op == "extract_audio":
        if not has_audio:
            raise ValueError("这个视频没有声音，无法提取音频")
        # aac 是 ffmpeg 内置编码器，不依赖 libmp3lame，任何构建都能用
        cmd = [ffmpeg, "-y", "-loglevel", "error", "-i", str(source), "-vn", "-map", "0:a:0",
               "-c:a", "aac", "-b:a", "192k"]
    elif body.op == "mute":
        cmd = [ffmpeg, "-y", "-loglevel", "error", "-i", str(source), "-map", "0:v:0", "-an", "-c:v", "copy"]
    else:
        start = max(0.0, min(body.start_sec, duration))
        end = duration if body.end_sec is None else max(0.0, min(body.end_sec, duration))
        if end - start < 0.2:
            raise ValueError("剪辑范围太短，至少保留 0.2 秒")
        cmd = [ffmpeg, "-y", "-loglevel", "error", "-ss", f"{start:.3f}", "-to", f"{end:.3f}",
               "-i", str(source), "-map", "0:v:0", *video_codec]
        if has_audio:
            cmd += ["-map", "0:a:0", "-c:a", "aac"]
        else:
            cmd += ["-an"]
        # -ss 放在 -i 前时 -to 按输入时间轴解释，这里换成时长更稳
        index = cmd.index("-to")
        cmd[index:index + 2] = ["-t", f"{end - start:.3f}"]
    cmd.append(str(dest))
    try:
        subprocess.run(cmd, capture_output=True, timeout=600, check=True)
    except subprocess.CalledProcessError as exc:
        detail = (exc.stderr or b"").decode("utf-8", "ignore").strip().splitlines()[-1:] or ["未知错误"]
        raise ValueError(f"处理失败：{detail[0][:160]}") from exc
    except subprocess.TimeoutExpired as exc:
        raise ValueError("处理超时，视频可能太长") from exc
    if not dest.is_file() or dest.stat().st_size == 0:
        raise ValueError("处理失败，没有生成文件")


@router.post("/{project_id}/canvas/media", summary="画布视频处理（倒放 / 提取音频 / 去声 / 剪辑）")
async def process_project_canvas_media(
    project_id: str,
    body: CanvasMediaOpIn,
    user: CurrentUser,
    session: SessionDep,
) -> dict:
    await _own_project(session, user, project_id)
    missing = _media_tools_missing(_MEDIA_OP_LABELS.get(body.op, "视频处理"))
    if missing:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, missing)
    kind = "audio" if body.op == "extract_audio" else "video"
    suffix = ".m4a" if kind == "audio" else ".mp4"
    dest = storage.user_dir(user.id) / f"{body.op}_{uuid.uuid4().hex[:16]}{suffix}"
    try:
        with tempfile.TemporaryDirectory(prefix="shotfilm-media-") as temp:
            source = await _frame_source(body.url, Path(temp))
            await asyncio.to_thread(_run_media_op, source, dest, body)
    except (httpx.HTTPError, ValueError) as exc:
        dest.unlink(missing_ok=True)
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, str(exc)) from exc
    result = await _media_result(session, user.id, project_id, dest, body.asset_title)
    return {**result, "kind": kind}


def lite_save_payload(row) -> dict:
    """自动保存的精简回包（打磨 12）：只有版本号、保存时间。

    大画布（500+ 节点）每次自动保存原来都要把素材 / 片段 / 分镜 / 运行记录全查一遍、整张画布再发回去，
    前端其实只用 revision 和 updated_at。
    """
    return {
        "revision": int(getattr(row, "revision", 0) or 0),
        "updated_at": _iso(getattr(row, "updated_at", None)),
        "graph_saved": True,
        "lite": True,
    }


@router.put("/{project_id}/canvas", summary="保存项目画布布局")
async def save_project_canvas(
    project_id: str,
    body: ProjectCanvasIn,
    user: CurrentUser,
    session: SessionDep,
    # 打磨 12：画布自动保存带 ?lite=1，只回版本号和保存时间（前端只用这两个）。
    # 不带时照旧回整张画布（含工作台片段、运行记录），老前端不受影响。
    lite: bool = False,
) -> dict:
    project = await _own_project(session, user, project_id)
    row = await _canvas_row(session, project.id, lock=True)
    current_revision = row.revision if row is not None else 0
    if body.revision != current_revision:
        raise HTTPException(
            status.HTTP_409_CONFLICT,
            f"画布已被其他窗口更新（当前版本 {current_revision}），请刷新后重试",
        )
    graph = strip_workspace_media(
        {
            "nodes": [node.model_dump() for node in body.nodes],
            "edges": [edge.model_dump() for edge in body.edges],
            "viewport": body.viewport.model_dump(),
        }
    )
    workspace_positions = clean_layout_positions(
        {node.id: node.position.model_dump() for node in body.nodes},
        {node.id for node in body.nodes if node.id.startswith(WORKSPACE_NODE_PREFIX)},
    )
    workspace_settings = {}
    for node in body.nodes:
        if not node.id.startswith(WORKSPACE_NODE_PREFIX):
            continue
        params = node.data.get("params")
        if params is not None and not isinstance(params, dict):
            raise HTTPException(422, f"「{node.data.get('label') or node.id}」的节点设置格式不正确")
        workspace_settings[node.id] = {
            "model_str": str(node.data.get("model_str") or "")[:128],
            **{key: str(value)[:32] for key, value in (params or {}).items() if key in ("ratio", "resolution")},
        }
    workspace_positions["workspace_settings"] = workspace_settings
    try:
        validate_graph(graph)
    except ValueError as exc:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, str(exc)) from exc

    if row is None:
        row = ProjectCanvasRow(
            project_id=project.id,
            layout_json=workspace_positions,
            viewport_json=graph["viewport"],
            graph_json=graph,
            revision=1,
        )
        session.add(row)
    else:
        row.layout_json = {**(row.layout_json or {}), **workspace_positions}
        row.graph_json = graph
        row.viewport_json = graph["viewport"]
        row.revision = current_revision + 1
    await session.flush()
    if lite:
        return {"canvas": lite_save_payload(row)}
    assets, _episodes, clips, fragments = await _load_graph(session, project)
    return {
        "canvas": _canvas_payload(
            project,
            row,
            await _recent_node_runs(session, user.id, project.id, [node["id"] for node in graph["nodes"]]),
            (assets, clips, fragments),
        )
    }


@router.post("/{project_id}/canvas/check-shots", summary="检查当前画布的台词、参考图与接戏方式")
async def check_canvas_shots(
    project_id: str, body: ProjectCanvasIn, user: CurrentUser, session: SessionDep,
) -> dict:
    await _own_project(session, user, project_id)
    graph = strip_workspace_media(body.model_dump())
    try:
        validate_graph(graph)
        return {"items": review_canvas_shots(graph)}
    except ValueError as exc:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, str(exc)) from exc


@router.post("/{project_id}/canvas/preview", summary="预览项目画布增量生成")
async def preview_project_canvas_run(
    project_id: str,
    body: CanvasPreviewIn,
    user: CurrentUser,
    session: SessionDep,
) -> dict:
    project = await _own_project(session, user, project_id)
    row = await _canvas_row(session, project.id)
    graph = _base_graph(row, await _project_has_script(session, project.id))
    try:
        preview = await preview_run(
            session,
            user_id=user.id,
            project_id=project.id,
            graph=graph,
            target_node_id=body.target_node_id,
            all_nodes=body.all,
            force_target=body.force_target,
            target_node_ids=body.target_node_ids,
        )
    except ValueError as exc:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, str(exc)) from exc
    return {
        "preview": preview,
        "revision": row.revision if row is not None else 0,
    }


@router.post("/{project_id}/canvas/assistant", summary="通过内置 Agent 操作项目画布")
async def project_canvas_assistant(
    project_id: str,
    body: CanvasAgentIn,
    user: CurrentUser,
    session: SessionDep,
) -> dict:
    project = await _own_project(session, user, project_id)
    row = await _canvas_row(session, project.id)
    graph = _base_graph(row, await _project_has_script(session, project.id))
    if body.graph is not None:
        graph = normalize_graph(body.graph)
    available_workflows = None
    if any(word in body.message for word in ("一键", "全流程", "整片", "多镜头", "完整短片", "快捷生成")):
        workflows = (await session.execute(select(ComfyWorkflow).where(
            ComfyWorkflow.user_id == user.id, ComfyWorkflow.enabled.is_(True),
        ))).scalars().all()
        available_workflows = [{"id": item.id, "name": item.name, "output_type": item.output_type,
            "prompt_profile": "h3" if is_h3_video_workflow(item.workflow_json or {}) else None,
            "quality_u30": is_h3_u30_workflow(item.workflow_json or {}),
        } for item in workflows if not detect_fields(item.workflow_json or {}).get("source_video")]
    result = await canvas_agent_reply(
        session,
        graph=graph,
        message=body.message.strip(),
        selected_node_ids=body.selected_node_ids,
        model_str=body.model_str,
        history=[item.model_dump() for item in body.history],
        project_title=project.title,
        available_workflows=available_workflows,
    )
    return {
        **result,
        "revision": row.revision if row is not None else 0,
    }


@router.post("/{project_id}/canvas/runs", summary="启动项目画布增量生成")
async def start_project_canvas_run(
    project_id: str,
    body: CanvasRunIn,
    user: CurrentUser,
    session: SessionDep,
) -> dict:
    project = await _own_project(session, user, project_id)
    row = await _canvas_row(session, project.id, lock=True)
    current_revision = row.revision if row is not None else 0
    if body.revision != current_revision:
        raise HTTPException(
            status.HTTP_409_CONFLICT,
            f"画布已更新（当前版本 {current_revision}），请重新预览",
        )
    if not body.confirmed:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "请先确认运行摘要")
    active_run = await _active_canvas_run(session, user.id, project.id)
    if active_run is not None:
        return {
            "run": await _run_payload(session, active_run),
            "deduplicated": True,
        }
    graph = _base_graph(row, await _project_has_script(session, project.id))
    try:
        run = await create_run(
            session,
            user=user,
            project=project,
            graph=graph,
            revision=current_revision,
            target_node_id=body.target_node_id,
            all_nodes=body.all,
            force_target=body.force_target,
            target_node_ids=body.target_node_ids,
            sequential=body.sequential,
        )
    except ValueError as exc:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, str(exc)) from exc
    return {"run": await _run_payload(session, run)}


@router.get("/{project_id}/canvas/runs/{run_id}", summary="查询项目画布运行")
async def get_project_canvas_run(
    project_id: str,
    run_id: str,
    user: CurrentUser,
    session: SessionDep,
) -> dict:
    await _own_project(session, user, project_id)
    run = await _owned_run(session, user, project_id, run_id)
    nodes = (
        await session.execute(
            select(CanvasNodeRun)
            .where(CanvasNodeRun.run_id == run.id)
            .order_by(CanvasNodeRun.created_at.asc())
        )
    ).scalars().all()
    return {"run": serialize_run(run, list(nodes))}


@router.post("/{project_id}/canvas/runs/{run_id}/cancel", summary="取消项目画布运行")
async def cancel_project_canvas_run(
    project_id: str,
    run_id: str,
    user: CurrentUser,
    session: SessionDep,
) -> dict:
    await _own_project(session, user, project_id)
    run = await _owned_run(session, user, project_id, run_id)
    wait_rows = (
        await session.execute(
            select(CanvasNodeRun).where(CanvasNodeRun.run_id == run.id)
        )
    ).scalars().all()
    await cancel_run(session, user=user, run=run)
    return {"run": serialize_run(run, list(wait_rows))}


class CanvasRetryIn(BaseModel):
    """C1：前端先保存画布再重试，带上保存后的版本号；不带（旧前端）也照样按最新画布重试。"""

    revision: int | None = Field(default=None, ge=0)


async def _run_failed_node_ids(session, run_id: str, *, include_canceled: bool = False) -> list[str]:
    statuses = ["failed", "blocked"]
    if include_canceled:
        statuses.append("canceled")
    rows = (
        await session.execute(
            select(CanvasNodeRun.node_id).where(
                CanvasNodeRun.run_id == run_id,
                CanvasNodeRun.status.in_(statuses),
            )
        )
    ).scalars().all()
    return [str(item) for item in rows if item]


@router.post(
    "/{project_id}/canvas/runs/{run_id}/retry-failed",
    summary="只重试项目画布失败项",
)
async def retry_failed_project_canvas_nodes(
    project_id: str,
    run_id: str,
    user: CurrentUser,
    session: SessionDep,
    body: CanvasRetryIn | None = None,
) -> dict:
    project = await _own_project(session, user, project_id)
    old = await _owned_run(session, user, project_id, run_id)
    row = await _canvas_row(session, project.id)
    revision = row.revision if row is not None else 0
    active_run = await _active_canvas_run(session, user.id, project.id)
    if active_run is not None:
        return {
            "run": await _run_payload(session, active_run),
            "deduplicated": True,
        }
    if body is not None and body.revision is not None and body.revision != revision:
        raise HTTPException(
            status.HTTP_409_CONFLICT,
            f"画布刚有新改动还没存好（当前版本 {revision}），请等一两秒再点「重试失败项」",
        )
    # C1（11-25）：按最新画布重试，不再用运行那一刻的旧快照（改了提示词再重试，跑的还是旧提示词）。
    # 画布从没存过时才退回旧快照。目标节点被删掉的跳过，并把原因带回前端。
    old_graph = normalize_graph(old.graph_json)
    graph = normalize_graph(row.graph_json) if row is not None else old_graph
    try:
        validate_graph(graph)
    except ValueError as exc:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, str(exc)) from exc
    sequential = isinstance(old.summary_json, dict) and bool(old.summary_json.get("sequential"))
    failed = await _run_failed_node_ids(session, old.id, include_canceled=sequential)
    requested = run_target_ids(old)
    if sequential:
        requested = [key for key in requested if key in failed]
        videos = {node["id"] for node in graph["nodes"] if node["type"] == "video_generation"}
        if not requested or not videos.issuperset(requested):
            raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "原来的逐镜生成目标已变化，请重新选择要生成的镜头")
    plan = plan_retry_targets(
        graph,
        requested,
        failed_node_ids=failed,
        old_graph=old_graph,
    )
    targets: list[str] = plan["target_node_ids"]
    if not targets:
        raise HTTPException(
            status.HTTP_422_UNPROCESSABLE_ENTITY,
            "上次失败的生成目标已经从画布上删掉了（或改成了不能生成的节点），没有可以重试的。"
            "要重新生成，请选中节点后点「生成」",
        )
    try:
        run = await create_run(
            session,
            user=user,
            project=project,
            graph=graph,
            revision=revision,
            target_node_id=targets[0],
            all_nodes=False,
            target_node_ids=targets if len(targets) > 1 else None,
            sequential=sequential,
            retry_node_ids=set(failed) if sequential else None,
        )
    except ValueError as exc:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, str(exc)) from exc
    payload: dict = {"run": await _run_payload(session, run)}
    if plan["skipped"]:
        payload["skipped"] = plan["skipped"]
    return payload


# ---------------------------------------------------------------- 画布工具条「解析」
class CanvasDescribeImageIn(BaseModel):
    url: str = Field(min_length=1, max_length=4000)
    model_str: str | None = Field(default=None, max_length=256)


_DESCRIBE_IMAGE_SYSTEM = """你是资深 AI 绘画提示词工程师。看图后只输出一个 JSON 对象，不要 markdown：
{"description": "用 2-4 句中文客观描述画面：主体、外观、动作、场景、构图景别、光线、色调、风格",
 "prompt": "可直接用于文生图 / 图生图的中文提示词，80-180 字，按 主体 → 外观 → 动作 → 场景 → 构图 → 光线 → 风格 组织，逗号分隔"}
不要凭空加人名、品牌；看不清的部分不要编。"""


def _image_data_url(path: Path) -> str:
    import base64
    import mimetypes

    mime = mimetypes.guess_type(path.name)[0] or "image/png"
    return f"data:{mime};base64," + base64.b64encode(path.read_bytes()).decode()


@router.post("/{project_id}/canvas/describe-image", summary="画布：视觉模型反推图片描述和提示词")
async def describe_project_canvas_image(
    project_id: str,
    body: CanvasDescribeImageIn,
    user: CurrentUser,
    session: SessionDep,
) -> dict:
    import json as _json
    import re as _re

    from app.services.ark import get_ark_client
    from app.services.ark.text import chat as ark_chat
    from app.services.model_catalog import resolve

    await _own_project(session, user, project_id)
    parsed = urlparse(body.url)
    image_url = body.url
    source_path = parsed.path if "/static/" in parsed.path else body.url
    if "/static/" in source_path:
        local = storage.local_path(source_path[source_path.index("/static/") :])
        local = local.resolve() if local is not None else None
        if local is None or not local.is_relative_to(storage.static_root().resolve()) or not local.is_file():
            raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "找不到这张图片的文件，可能已被删除")
        if local.stat().st_size > 15 * 1024 * 1024:
            raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "图片太大（超过 15MB），请先压缩再解析")
        image_url = await asyncio.to_thread(_image_data_url, local)
    elif parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "图片地址不可读取")

    entry = await resolve(session, body.model_str, scene="text_generation")
    client = get_ark_client(entry.provider_key if entry else None)
    if body.model_str and (not entry or entry.model_str != body.model_str or client.provider_key != entry.provider_key):
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, "所选模型或渠道不可用，请重新选择支持图片输入的模型")
    if entry is None or not client.enabled:
        raise HTTPException(
            status.HTTP_503_SERVICE_UNAVAILABLE,
            "还没有配置可用的文本 / 视觉模型，请到「设置 → 模型服务」配置后再解析",
        )
    try:
        result = await ark_chat(
            client,
            model=entry.upstream_model,
            messages=[{"role": "user", "content": [
                {"type": "text", "text": _DESCRIBE_IMAGE_SYSTEM},
                {"type": "image_url", "image_url": {"url": image_url}},
            ]}],
            temperature=0.3,
            json_mode=True,
            disable_thinking=True,
            timeout_sec=120,
        )
    except Exception as exc:  # noqa: BLE001
        message = str(exc) or exc.__class__.__name__
        if _re.search(r"image|vision|multimodal|多模态|图片", message, _re.I):
            message = (
                f"当前文本模型（{entry.model_str}）可能不支持看图，请在设置里换一个支持图片输入的模型。"
                f"原始信息：{message[:120]}"
            )
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, f"解析失败：{message[:240]}") from exc
    text = (result.text or "").strip()
    data: dict = {}
    match = _re.search(r"\{.*\}", text, _re.S)
    if match:
        try:
            data = _json.loads(match.group(0))
        except ValueError:
            data = {}
    description = str(data.get("description") or "").strip()
    prompt = str(data.get("prompt") or "").strip()
    if not description and not prompt:
        if not text:
            raise HTTPException(status.HTTP_502_BAD_GATEWAY, "模型没有返回内容，请重试")
        description, prompt = text[:600], text[:600]
    return {"description": description, "prompt": prompt or description, "model_str": entry.model_str}


# ---------------------------------------------------------------- 多段视频合并
# 复用成片那条 video/compose 后台任务（storage.concat_videos：参数一致时流拷贝；
# 分辨率 / 帧率不一致统一到第一段的规格；没有声音的段补静音），进度在任务中心可见。
_MERGE_MAX_CLIPS = 30


class CanvasMergeVideosIn(BaseModel):
    asset_ids: list[str] = Field(default_factory=list, max_length=_MERGE_MAX_CLIPS)


def _ffmpeg_ready() -> bool:
    """有 ffmpeg 就行（.env → PATH → imageio-ffmpeg 自带，q1125d）。ffprobe 不是必需的：
    没有时 storage.probe_media / has_audio_stream 改用 ffmpeg -i 读时长和音轨。"""
    from app.services import media_tools

    return media_tools.ffmpeg_exe() is not None


_MERGE_MIN_VIDEO_BYTES = 64 * 1024


@router.post("/{project_id}/canvas/merge-videos", summary="画布：多段视频按顺序合并成一条（后台任务）")
async def merge_project_canvas_videos(
    project_id: str,
    body: CanvasMergeVideosIn,
    user: CurrentUser,
    session: SessionDep,
) -> dict:
    from app.api._ser import task_out
    from app.models import Asset
    from app.services import tasks as task_svc

    await _own_project(session, user, project_id)
    ids = [str(item).strip() for item in body.asset_ids if str(item or "").strip()]
    if len(ids) < 2:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "至少选两段视频才能合并")
    missing = _media_tools_missing("合并视频")
    if missing:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, missing)
    rows = (
        await session.execute(
            select(Asset).where(
                Asset.id.in_(set(ids)),
                Asset.user_id == user.id,
                Asset.deleted_at.is_(None),
            )
        )
    ).scalars().all()
    by_id = {row.id: row for row in rows}
    problems: list[str] = []
    for index, asset_id in enumerate(ids, start=1):
        asset = by_id.get(asset_id)
        if asset is None:
            problems.append(f"第 {index} 段的素材已被删除")
        elif asset.type != "video":
            problems.append(f"第 {index} 段不是视频")
        else:
            local = storage.local_path(asset.cdn_url or asset.url or "")
            if local is None or not local.is_file():
                problems.append(f"第 {index} 段的视频文件不在本机，无法合并")
            elif local.stat().st_size < _MERGE_MIN_VIDEO_BYTES:
                # 和合成任务（handlers/video.py 的 MIN_VIDEO_BYTES）同一口径：提前拦下，免得排队后才失败
                problems.append(f"第 {index} 段视频文件太小（可能已损坏或没下载完整），换一段再合并")
    if problems:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "；".join(problems[:3]))
    try:
        task = await task_svc.create_task(
            session,
            user,
            domain="video",
            task_type="compose",
            payload={"project_id": project_id, "source_asset_ids": ids, "canvas_merge": True},
            max_attempts=1,
        )
    except ValueError as exc:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, str(exc)) from exc
    return {"task": task_out(task)}
