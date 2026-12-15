"""项目画布的增量调度器。

CanvasRun 是用户可见的一次运行；CanvasNodeRun 是每个节点的持久化状态。
图片/视频仍交给现有 TaskRun 执行，这里只负责 DAG 顺序、依赖和部分失败。
"""

from __future__ import annotations

import asyncio
import hashlib
import logging
import uuid
from datetime import datetime, timezone
from typing import Any

from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import (
    Asset,
    CanvasNodeRun,
    CanvasRun,
    Project,
    ProjectAsset,
    TaskRun,
    User,
)
from app.services import storage, tasks as task_svc
from app.services.canvas_graph import (
    ancestor_ids,
    build_preview,
    choose_output,
    graph_for_execution,
    graph_signatures,
    is_captured_frame,
    is_video_source,
    topological_order,
    validate_graph,
)

logger = logging.getLogger(__name__)

TICK_SEC = 1.0
MAX_ACTIVE_NODES = 2
TERMINAL_NODE = {"succeeded", "reused", "failed", "blocked", "canceled"}
# 旧 Mock 产物只有 14 KB 左右；低于此值的视频不能再被画布当成有效缓存。
MIN_REUSABLE_VIDEO_BYTES = 64 * 1024


def _now() -> datetime:
    return datetime.now(timezone.utc)


def loop_time() -> float:
    return asyncio.get_running_loop().time()


def _iso(value: datetime | None) -> str | None:
    return value.isoformat() if value else None


def task_result_version(task: TaskRun) -> str:
    """任务 ID 已唯一标识一次结果，也适配 result_version 的 64 字符上限。"""
    return task.id


def serialize_node_run(row: CanvasNodeRun) -> dict:
    return {
        "id": row.id,
        "run_id": row.run_id,
        "node_id": row.node_id,
        "node_type": row.node_type,
        "status": row.status,
        "input_signature": row.input_signature,
        "result_version": row.result_version,
        "task_id": row.task_id,
        "blocking_reason": row.blocking_reason,
        "result": row.result_json or {},
        "asset_ids": row.asset_ids or [],
        "credits_estimated": row.credits_estimated,
        "credits_spent": row.credits_spent,
        "error": row.error,
        "created_at": _iso(row.created_at),
        "updated_at": _iso(row.updated_at),
    }


def run_target_ids(run: CanvasRun) -> list[str]:
    """这次运行的全部目标节点：批量生成时存在 summary_json.target_node_ids，单个时就是 target_node_id。"""
    summary = run.summary_json or {}
    raw = summary.get("target_node_ids") if isinstance(summary, dict) else None
    if not isinstance(raw, list):  # 旧运行记录没有这个字段；脏数据（字符串等）也当没有
        raw = []
    targets = [str(item) for item in raw if item]
    return targets or ([run.target_node_id] if run.target_node_id else [])


def serialize_run(run: CanvasRun, nodes: list[CanvasNodeRun] | None = None) -> dict:
    return {
        "id": run.id,
        "project_id": run.project_id,
        "canvas_revision": run.canvas_revision,
        "target_node_id": run.target_node_id,
        "target_node_ids": run_target_ids(run),
        "mode": run.mode,
        "status": run.status,
        "summary": run.summary_json or {},
        "credits_estimated": run.credits_estimated,
        "credits_spent": run.credits_spent,
        "error": run.error,
        "started_at": _iso(run.started_at),
        "finished_at": _iso(run.finished_at),
        "created_at": _iso(run.created_at),
        "nodes": [serialize_node_run(row) for row in (nodes or [])],
    }


async def latest_successful_nodes(
    session: AsyncSession, user_id: str, project_id: str
) -> dict[str, dict]:
    rows = (
        await session.execute(
            select(CanvasNodeRun)
            .join(CanvasRun, CanvasRun.id == CanvasNodeRun.run_id)
            .where(
                CanvasRun.user_id == user_id,
                CanvasRun.project_id == project_id,
                CanvasNodeRun.status.in_(["succeeded", "reused"]),
            )
            .order_by(CanvasNodeRun.created_at.desc())
            .limit(800)
        )
    ).scalars().all()
    latest: dict[str, CanvasNodeRun] = {}
    for row in rows:
        if row.node_id not in latest:
            latest[row.node_id] = row

    asset_ids = {
        str(asset_id)
        for row in latest.values()
        for asset_id in _cached_asset_ids(row)
    }
    assets: dict[str, Asset] = {}
    if asset_ids:
        asset_rows = (
            await session.execute(
                select(Asset).where(
                    Asset.id.in_(asset_ids),
                    Asset.user_id == user_id,
                    Asset.deleted_at.is_(None),
                )
            )
        ).scalars().all()
        assets = {asset.id: asset for asset in asset_rows}

    out: dict[str, dict] = {}
    for node_id, row in latest.items():
        if not _cached_media_is_valid(row, assets):
            continue
        out[node_id] = serialize_node_run(row)
    return out


def _cached_asset_ids(row: CanvasNodeRun) -> list[str]:
    ids = [str(asset_id) for asset_id in (row.asset_ids or []) if asset_id]
    if ids:
        return ids
    result = row.result_json or {}
    return [
        str(asset_id)
        for asset_id in (result.get("asset_ids") or [])
        if asset_id
    ]


def _cached_media_is_valid(
    row: CanvasNodeRun, assets: dict[str, Asset]
) -> bool:
    """生成结果缓存必须仍有本地文件；失效时强制重新生成。"""
    if row.node_type not in (
        "video_generation",
        "audio_generation",
        "output",
        "comfyui",
    ):
        return True
    ids = _cached_asset_ids(row)
    if not ids:
        return False
    selected = [assets.get(asset_id) for asset_id in ids]
    if row.node_type == "audio_generation":
        audio_assets = [asset for asset in selected if asset and asset.type == "audio"]
        if not audio_assets:
            return False
        for asset in audio_assets:
            path = storage.local_path(asset.cdn_url or asset.url)
            if path is None or not path.is_file() or path.stat().st_size <= 0:
                return False
        return True
    video_assets = [asset for asset in selected if asset and asset.type == "video"]
    if row.node_type in ("video_generation", "output") and not video_assets:
        return False
    for asset in video_assets:
        size = int(asset.file_size_bytes or 0)
        if size and size < MIN_REUSABLE_VIDEO_BYTES:
            return False
        path = storage.local_path(asset.cdn_url or asset.url)
        if path is None or not path.is_file():
            return False
        if path.stat().st_size < MIN_REUSABLE_VIDEO_BYTES:
            return False
    if row.node_type == "comfyui" and not selected:
        return False
    return True


async def preview_run(
    session: AsyncSession,
    *,
    user_id: str,
    project_id: str,
    graph: dict,
    target_node_id: str | None,
    all_nodes: bool,
    force_target: bool = False,
    target_node_ids: list[str] | None = None,
) -> dict:
    previous = await latest_successful_nodes(session, user_id, project_id)
    return build_preview(
        graph,
        target_node_id=target_node_id,
        all_nodes=all_nodes,
        previous=previous,
        force_target=force_target,
        target_node_ids=target_node_ids,
    )


async def create_run(
    session: AsyncSession,
    *,
    user: User,
    project: Project,
    graph: dict,
    revision: int,
    target_node_id: str | None,
    all_nodes: bool,
    force_target: bool = False,
    target_node_ids: list[str] | None = None,
) -> CanvasRun:
    validate_graph(graph)
    preview = await preview_run(
        session,
        user_id=user.id,
        project_id=project.id,
        graph=graph,
        target_node_id=target_node_id,
        all_nodes=all_nodes,
        force_target=force_target,
        target_node_ids=target_node_ids,
    )
    previous = await latest_successful_nodes(session, user.id, project.id)
    # 批量生成时 target_node_id 列只存第一个目标，全部目标在 summary_json.target_node_ids
    target = (
        preview["target_node_id"]
        if target_node_ids
        else choose_output(graph, target_node_id)
    )
    run = CanvasRun(
        user_id=user.id,
        project_id=project.id,
        canvas_revision=revision,
        target_node_id=target,
        mode="all" if all_nodes else "incremental",
        status="running",
        graph_json=graph,
        summary_json=preview,
        credits_estimated=float(preview["estimated_seconds"] and preview["estimated_credits"] or 0),
        started_at=_now(),
    )
    session.add(run)
    await session.flush()

    nodes = {node["id"]: node for node in graph.get("nodes") or []}
    preview_by_id = {entry["node_id"]: entry for entry in preview["entries"]}
    for entry in preview["entries"]:
        node = nodes[entry["node_id"]]
        cached = previous.get(entry["node_id"]) or {}
        status = "pending"
        result_json: dict = {}
        asset_ids: list = []
        version = None
        if entry["action"] == "reuse":
            status = "reused"
            result_json = cached.get("result") or {}
            asset_ids = list(cached.get("asset_ids") or [])
            version = cached.get("result_version")
        session.add(
            CanvasNodeRun(
                run_id=run.id,
                node_id=entry["node_id"],
                node_type=node["type"],
                status=status,
                input_signature=entry["signature"],
                result_version=version,
                result_json=result_json,
                asset_ids=asset_ids,
                credits_estimated=float(preview_by_id[entry["node_id"]]["credits"]),
            )
        )
    await session.flush()
    return run


async def cancel_run(
    session: AsyncSession, *, user: User, run: CanvasRun
) -> None:
    # 已经结束的运行（连点「停止」、或刚好跑完）不再改写成「已取消」
    if run.status not in ("pending", "running"):
        return
    nodes = (
        await session.execute(
            select(CanvasNodeRun).where(CanvasNodeRun.run_id == run.id)
        )
    ).scalars().all()
    for node in nodes:
        if node.task_id:
            try:
                await task_svc.cancel_task(session, user, node.task_id)
            except ValueError:
                pass
        if node.status not in ("succeeded", "reused"):
            node.status = "canceled"
            node.error = "运行已取消"
    run.status = "canceled"
    run.finished_at = _now()
    await session.flush()


async def _load_run_nodes(session: AsyncSession, run_id: str) -> list[CanvasNodeRun]:
    return list(
        (
            await session.execute(
                select(CanvasNodeRun)
                .where(CanvasNodeRun.run_id == run_id)
                .order_by(CanvasNodeRun.created_at.asc())
            )
        ).scalars().all()
    )


async def _refresh_tasks(
    session: AsyncSession, rows: list[CanvasNodeRun]
) -> dict[str, TaskRun]:
    task_ids = [row.task_id for row in rows if row.task_id]
    if not task_ids:
        return {}
    tasks = (
        await session.execute(select(TaskRun).where(TaskRun.id.in_(task_ids)))
    ).scalars().all()
    by_id = {task.id: task for task in tasks}
    for row in rows:
        task = by_id.get(row.task_id or "")
        if task is None:
            # 任务记录被清理掉了：不再一直卡在「运行中」，标失败让用户重试
            if row.status == "running":
                row.status = "failed"
                row.error = "生成任务记录已不存在，请重新生成"
            continue
        if task.status == "succeeded":
            row.status = "succeeded"
            row.result_json = task.result or {}
            row.asset_ids = list(task.asset_ids or [])
            row.result_version = task_result_version(task)
            row.credits_spent = float(task.credits_settled or 0)
        elif task.status in ("failed", "canceled"):
            row.status = "failed" if task.status == "failed" else "canceled"
            row.error = task.error or ("任务已取消" if task.status == "canceled" else "任务失败")
            row.result_json = {
                **(row.result_json or {}),
                "progress": task.progress,
                "stage": task.stage,
                "started_at": _iso(task.started_at or task.created_at),
            }
        else:
            row.status = "running"
            row.result_json = {
                **(row.result_json or {}),
                "progress": task.progress,
                "stage": task.stage,
                "started_at": _iso(task.started_at or task.created_at),
            }
    return by_id


def _parents(graph: dict) -> dict[str, list[str]]:
    out: dict[str, list[str]] = {}
    for edge in graph.get("edges") or []:
        out.setdefault(edge["target"], []).append(edge["source"])
    return out


def _selected_topological_order(
    graph: dict, row_by_node: dict[str, CanvasNodeRun]
) -> list[str]:
    """Only order nodes that belong to this run.

    The canvas can contain groups and unrelated branches that are intentionally
    absent from CanvasNodeRun when generating a single node.
    """
    return [
        node_id
        for node_id in topological_order(graph)
        if node_id in row_by_node
    ]


def _all_ancestor_prompts(
    graph: dict, node_id: str, node_by_id: dict[str, dict]
) -> list[str]:
    parents = _parents(graph)
    seen: set[str] = set()
    stack = list(parents.get(node_id, []))
    prompts: list[str] = []
    while stack:
        current = stack.pop()
        if current in seen:
            continue
        seen.add(current)
        node = node_by_id[current]
        if node["type"] == "prompt":
            text = str((node.get("data") or {}).get("prompt") or "").strip()
            if text:
                prompts.append(text)
        stack.extend(parents.get(current, []))
    return prompts


def _upstream_assets(
    graph: dict, node_id: str, rows_by_node: dict[str, CanvasNodeRun]
) -> list[str]:
    parents = _parents(graph)
    stack = list(parents.get(node_id, []))
    seen: set[str] = set()
    out: list[str] = []
    while stack:
        current = stack.pop()
        if current in seen:
            continue
        seen.add(current)
        row = rows_by_node.get(current)
        if row:
            out.extend(row.asset_ids or [])
        stack.extend(parents.get(current, []))
    return list(dict.fromkeys(out))


def _direct_asset_ids_by_type(
    graph: dict,
    node_id: str,
    rows_by_node: dict[str, CanvasNodeRun],
    nodes: dict[str, dict],
    node_types: set[str],
) -> list[str]:
    out: list[str] = []
    for parent in _parents(graph).get(node_id, []):
        node = nodes.get(parent) or {}
        row = rows_by_node.get(parent)
        if node.get("type") in node_types and row:
            out.extend(row.asset_ids or [])
    return list(dict.fromkeys(out))


def _role_asset_ids(
    graph: dict,
    node_id: str,
    rows_by_node: dict[str, CanvasNodeRun],
    role: str,
) -> list[str]:
    out: list[str] = []
    for edge in graph.get("edges") or []:
        if edge.get("target") != node_id or edge.get("role") != role:
            continue
        row = rows_by_node.get(str(edge.get("source") or ""))
        if row:
            out.extend(row.asset_ids or [])
    return list(dict.fromkeys(out))


def _ordered_upstream_assets(
    graph: dict, node_id: str, rows_by_node: dict[str, CanvasNodeRun]
) -> list[str]:
    """按画布拓扑顺序返回输出节点的上游素材。"""
    nodes = {str(node.get("id")): node for node in graph.get("nodes") or []}
    direct_videos = [
        str(edge.get("source"))
        for edge in graph.get("edges") or []
        if edge.get("target") == node_id
        and edge.get("source")
        and (nodes.get(str(edge["source"])) or {}).get("type")
        == "video_generation"
    ]
    if direct_videos:
        ordered: list[str] = []
        topology = topological_order(graph)
        for source_id in dict.fromkeys(direct_videos):
            source_ancestors = ancestor_ids(graph, source_id)
            for current in topology:
                if current not in source_ancestors:
                    continue
                if (nodes.get(current) or {}).get("type") != "video_generation":
                    continue
                row = rows_by_node.get(current)
                if row:
                    ordered.extend(row.asset_ids or [])
        return list(dict.fromkeys(ordered))

    ancestors: set[str] = set()
    stack = list(_parents(graph).get(node_id, []))
    while stack:
        current = stack.pop()
        if current in ancestors:
            continue
        ancestors.add(current)
        stack.extend(_parents(graph).get(current, []))
    out: list[str] = []
    for current in topological_order(graph):
        if current not in ancestors:
            continue
        row = rows_by_node.get(current)
        if row:
            out.extend(row.asset_ids or [])
    return list(dict.fromkeys(out))


def _tail_frame_parent_ids(graph: dict, node_id: str) -> list[str]:
    # 视频的末帧接到本镜开头；图片连到尾帧槽则指定本镜结尾。
    video_ids = {node["id"] for node in graph.get("nodes") or [] if is_video_source(node)}
    tail_parents = [
        str(edge.get("source") or "")
        for edge in graph.get("edges") or []
        if edge.get("target") == node_id
        and edge.get("role") == "tail_frame"
        and edge.get("source") in video_ids
    ]
    if tail_parents:
        return list(dict.fromkeys(tail_parents))
    # 兼容旧画布：未写 role 的 video -> video 连线按顺序接戏。
    node_types = {
        str(node.get("id")): str(node.get("type") or "")
        for node in graph.get("nodes") or []
    }
    legacy_video_parents = [
        str(edge.get("source") or "")
        for edge in graph.get("edges") or []
        if edge.get("target") == node_id
        and edge.get("source")
        and edge.get("role") in (None, "")
        and node_types.get(str(edge["source"])) == "video_generation"
    ]
    return list(dict.fromkeys(legacy_video_parents))


async def _image_frames(
    session: AsyncSession,
    user_id: str,
    graph: dict,
    node_id: str,
    nodes: dict[str, dict],
    rows: dict[str, CanvasNodeRun],
) -> dict[str, Asset]:
    ids = {}
    labels = {"first_frame": "首帧", "tail_frame": "尾帧"}
    for edge in graph.get("edges") or []:
        role = edge.get("role")
        if edge.get("target") != node_id or role not in labels:
            continue
        source = edge["source"]
        if role == "tail_frame" and is_video_source(nodes[source]):
            continue
        if role in ids:
            raise ValueError(f"当前片段连接了多张{labels[role]}，请只保留一张")
        asset_ids = rows[source].asset_ids or []
        if not asset_ids:
            raise ValueError(f"{labels[role]}没有可用图片，请重新连接")
        ids[role] = asset_ids[0]
    if not ids:
        return {}
    images = (await session.execute(
        select(Asset).where(
            Asset.id.in_(list(ids.values())),
            Asset.user_id == user_id,
            Asset.type == "image",
            Asset.deleted_at.is_(None),
        )
    )).scalars().all()
    by_id = {asset.id: asset for asset in images if asset.cdn_url or asset.url}
    for role, asset_id in ids.items():
        if asset_id not in by_id:
            raise ValueError(f"{labels[role]}图片不可用或已删除，请重新连接")
    return {role: by_id[asset_id] for role, asset_id in ids.items()}


def _shot_params(graph: dict, node_id: str) -> dict[str, Any]:
    node = next(
        (item for item in graph.get("nodes") or [] if item.get("id") == node_id),
        {},
    )
    return dict((node.get("data") or {}).get("params") or {})


def _uses_comfy_engine(node_type: str, data: dict) -> bool:
    return (
        node_type in ("image_generation", "video_generation")
        and data.get("execution_engine") == "comfyui"
    )


def _tail_frame_allowed(graph: dict, node_id: str) -> bool:
    parents = _tail_frame_parent_ids(graph, node_id)
    if not parents:
        return False
    current = _shot_params(graph, node_id)
    if current.get("scene_change") is True:
        return False
    current_scene = str(current.get("scene_key") or "").strip()
    if not current_scene:
        return True
    for parent in parents:
        parent_scene = str(_shot_params(graph, parent).get("scene_key") or "").strip()
        if parent_scene and parent_scene != current_scene:
            return False
    return True


def _tail_audio_allowed(graph: dict, node_id: str) -> bool:
    if not _tail_frame_allowed(graph, node_id):
        return False
    current_speaker = str(_shot_params(graph, node_id).get("speaker") or "").strip()
    if not current_speaker:
        return True
    for parent in _tail_frame_parent_ids(graph, node_id):
        parent_speaker = str(_shot_params(graph, parent).get("speaker") or "").strip()
        if parent_speaker and parent_speaker != current_speaker:
            return False
    return True


def _audio_start_seconds(graph: dict, node_id: str) -> float:
    """Resolve a singing segment's offset in the one shared full-song track."""
    explicit = _shot_params(graph, node_id).get("audio_start_seconds")
    if isinstance(explicit, (int, float)) and not isinstance(explicit, bool):
        if explicit >= 0:
            return float(explicit)
    if isinstance(explicit, str):
        try:
            value = float(explicit)
        except ValueError:
            value = -1
        if value >= 0:
            return value

    def prior_duration(current: str, seen: set[str]) -> float:
        if current in seen:
            return 0.0
        seen.add(current)
        total = 0.0
        for parent in _tail_frame_parent_ids(graph, current):
            try:
                duration = float(_shot_params(graph, parent).get("duration") or 5)
            except (TypeError, ValueError):
                duration = 5.0
            total = max(
                total,
                max(0.0, duration) + prior_duration(parent, set(seen)),
            )
        return total

    return round(prior_duration(node_id, set()), 3)


def _resolved_video_lyrics(
    node_params: dict,
    parent_params: list[dict],
    source_params: dict,
) -> str:
    """视频节点自己的分段歌词优先，整曲歌词只供音频节点使用。"""
    own = str(node_params.get("lyrics") or "").strip()
    if own:
        return own
    from_parents = "\n".join(
        str(item.get("lyrics") or "").strip()
        for item in parent_params
        if str(item.get("lyrics") or "").strip()
    )
    return from_parents or str(source_params.get("lyrics") or "").strip()


async def _claim_node_for_start(
    session: AsyncSession, row: CanvasNodeRun
) -> bool:
    """Only one poller/scheduler may turn a pending node into a task."""
    result = await session.execute(
        update(CanvasNodeRun)
        .where(
            CanvasNodeRun.id == row.id,
            CanvasNodeRun.status == "pending",
            CanvasNodeRun.task_id.is_(None),
        )
        .values(status="claiming")
        .execution_options(synchronize_session=False)
    )
    if result.rowcount != 1:
        return False
    row.status = "claiming"
    return True


def _tail_frame_asset_ids(
    graph: dict,
    node_id: str,
    rows_by_node: dict[str, CanvasNodeRun],
) -> list[str]:
    """只读取显式 tail_frame 连线，避免把旁支视频也当成本镜上一段。"""
    if not _tail_frame_allowed(graph, node_id):
        return []
    tail_parents = _tail_frame_parent_ids(graph, node_id)
    out: list[str] = []
    for parent in tail_parents:
        row = rows_by_node.get(parent)
        if row:
            out.extend(row.asset_ids or [])
    return list(dict.fromkeys(out))


def _direct_audio_parent_nodes(
    graph: dict,
    node_id: str,
    nodes: dict[str, dict],
) -> list[dict]:
    """返回直接接到视频节点的音频节点，不递归带上旁支音乐。"""
    return [
        nodes[parent]
        for parent in _parents(graph).get(node_id, [])
        if (
            nodes.get(parent, {}).get("type") == "audio_generation"
            or (
                nodes.get(parent, {}).get("type") == "project_asset"
                and (nodes.get(parent, {}).get("data") or {}).get("asset_kind")
                == "audio"
            )
        )
    ]


async def _video_continuity_urls(
    session: AsyncSession,
    user_id: str,
    asset_ids: list[str],
    *,
    include_audio: bool = True,
    fraction: float = 0.85,
    exact_tail: bool = False,
) -> tuple[str | None, str | None]:
    """上一段的尾帧与短音频参考，分别锁画面和音色。"""
    if not asset_ids:
        return None, None
    rows = (
        await session.execute(
            select(Asset).where(
                Asset.id.in_(asset_ids),
                Asset.user_id == user_id,
                Asset.type == "video",
            )
        )
    ).scalars().all()
    assets = {asset.id: asset for asset in rows}
    for asset_id in asset_ids:
        asset = assets.get(asset_id)
        if asset is None:
            continue
        source = storage.local_path(asset.cdn_url or asset.url)
        if (
            source is not None
            and source.is_file()
            and source.stat().st_size >= MIN_REUSABLE_VIDEO_BYTES
        ):
            extension = "png" if exact_tail else "jpg"
            dest = storage.user_dir(user_id) / f"tail_{uuid.uuid4().hex[:16]}.{extension}"

            def extract_continuity_media() -> tuple[bool, str | None]:
                # 不少模型会按提示词把最后几帧渐隐到白/黑。接戏要取末端
                # 仍能看清人物和场景的帧，而不是渐隐后的空画面。
                if exact_tail:
                    return storage.grab_last_frame(source, dest, back_sec=0.05), None
                saved = storage.grab_frame_at(source, dest, fraction=fraction)
                if not saved and fraction != 0.85:
                    saved = storage.grab_frame_at(source, dest, fraction=0.85)
                if not saved:
                    saved = storage.grab_last_frame(source, dest)
                audio = (
                    storage.voice_sample_data_url(
                        source,
                        seconds=2.0,
                        start_seconds=None,
                    )
                    if include_audio
                    else None
                )
                return saved, audio

            saved, audio = await asyncio.to_thread(extract_continuity_media)
            if saved:
                return storage.public_url(dest), audio
        upstream_frame = (asset.source_params or {}).get("last_frame_url")
        if upstream_frame:
            return str(upstream_frame), None
    return None, None


async def _speaker_audio_reference(
    session: AsyncSession,
    project_id: str,
    speaker: str,
) -> str | None:
    """按角色资产取原生音色；多人对话换说话人时不沿用上一镜声音。"""
    name = speaker.strip()
    if not name:
        return None
    asset = (
        await session.execute(
            select(ProjectAsset).where(
                ProjectAsset.project_id == project_id,
                ProjectAsset.kind == "character",
                ProjectAsset.name == name,
            )
        )
    ).scalars().first()
    if asset is None:
        return None

    sources = []
    audio_source = storage.local_path(asset.audio_url) if asset.audio_url else None
    if audio_source is not None and audio_source.is_file():
        sources.append(audio_source)
    voice_key = str(asset.voice_key or "").strip()
    if voice_key:
        voice_root = (
            storage.static_root().parents[1] / "frontend" / "public" / "voice_samples"
        )
        for candidate in (
            voice_root / f"{voice_key}.mp3",
            voice_root / "pack" / f"{voice_key}.mp3",
        ):
            if candidate.is_file():
                sources.append(candidate)
                break

    for source in sources:
        data_url = await asyncio.to_thread(
            storage.voice_sample_data_url,
            source,
            seconds=2.0,
            start_seconds=None,
        )
        if data_url:
            return data_url
    return None


def _video_image_role(
    parent_types: set[str],
    *,
    has_tail_frame: bool,
    has_reference_edge: bool = False,
    has_reference_sheet: bool = False,
    configured: str | None = None,
) -> str:
    if has_tail_frame:
        return "first_frame"
    if configured:
        return configured
    if has_reference_edge or has_reference_sheet or "project_asset" in parent_types:
        return "reference_image"
    return "first_frame"


def _is_reference_sheet_prompt(prompt: str) -> bool:
    text = prompt.lower()
    return any(
        marker in text
        for marker in (
            "三视图",
            "角色设定板",
            "角色参考图",
            "多视图",
            "正面、侧面与背面",
            "正面/侧面/背面",
            "character sheet",
        )
    )


async def _start_runnable_nodes(
    session: AsyncSession,
    run: CanvasRun,
    rows: list[CanvasNodeRun],
) -> None:
    graph = graph_for_execution(run.graph_json or {})
    nodes = {node["id"]: node for node in graph.get("nodes") or []}
    row_by_node = {row.node_id: row for row in rows}
    parents = _parents(graph)
    active = sum(1 for row in rows if row.status == "running" and row.task_id)
    if active >= MAX_ACTIVE_NODES:
        return
    user = await session.get(User, run.user_id)
    if user is None:
        return
    project = await session.get(Project, run.project_id)
    if project is None:
        return

    for node_id in _selected_topological_order(graph, row_by_node):
        if active >= MAX_ACTIVE_NODES:
            break
        row = row_by_node[node_id]
        if row.status != "pending":
            continue
        parent_rows = [row_by_node[parent] for parent in parents.get(node_id, [])]
        if any(parent.status in ("failed", "blocked", "canceled") for parent in parent_rows):
            row.status = "blocked"
            failed = next(
                parent for parent in parent_rows
                if parent.status in ("failed", "blocked", "canceled")
            )
            row.blocking_reason = f"上游节点 {failed.node_id} 未完成"
            continue
        if any(parent.status not in ("succeeded", "reused") for parent in parent_rows):
            continue

        node = nodes[node_id]
        node_type = node["type"]
        data = node.get("data") or {}
        if node_type == "prompt":
            row.status = "succeeded"
            row.result_json = {"prompt": str(data.get("prompt") or "")}
            row.result_version = row.input_signature
            continue
        captured_frame = is_captured_frame(node)
        if node_type == "project_asset" or captured_frame:
            asset_id = str(data.get("asset_id") or "")
            project_asset_url = ""
            project_asset_id = str(data.get("project_asset_id") or "")
            if project_asset_id:
                project_asset = await session.get(ProjectAsset, project_asset_id)
                if project_asset and project_asset.project_id == run.project_id:
                    asset_id = asset_id or str(project_asset.asset_id or "")
                    project_asset_url = str(project_asset.image_url or "")
            if asset_id:
                row.asset_ids = [asset_id]
            row.status = "succeeded"
            row.result_json = {
                "asset_id": asset_id or None,
                "asset_url": (
                    data.get("asset_url")
                    or data.get("image_url")
                    or project_asset_url
                    or None
                ),
            }
            if captured_frame:
                row.result_json["stage"] = data["run_state"]["stage"]
            row.result_version = row.input_signature
            continue
        if node_type in ("group", "note"):
            row.status = "succeeded"
            row.result_version = row.input_signature
            continue
        if node_type == "output":
            source_ids = _ordered_upstream_assets(graph, node_id, row_by_node)
            source_rows = (
                await session.execute(
                    select(Asset).where(
                        Asset.id.in_(source_ids),
                        Asset.user_id == user.id,
                        Asset.deleted_at.is_(None),
                    )
                )
            ).scalars().all()
            source_by_id = {asset.id: asset for asset in source_rows}
            video_by_id = {
                asset.id: asset
                for asset in source_rows
                if asset.type == "video"
            }
            video_ids = [asset_id for asset_id in source_ids if asset_id in video_by_id]
            audio_ids = [
                asset_id
                for asset_id in source_ids
                if asset_id in source_by_id
                and source_by_id[asset_id].type == "audio"
            ]
            if not video_ids:
                row.status = "failed"
                row.error = "输出节点没有可合成的上游视频"
                continue
            if not await _claim_node_for_start(session, row):
                continue
            try:
                task = await task_svc.create_task(
                    session,
                    user,
                    domain="video",
                    task_type="compose",
                    payload={
                        "project_id": project.id,
                        "canvas_run_id": run.id,
                        "canvas_node_id": node_id,
                        "source_asset_ids": video_ids,
                        "master_audio_asset_id": (
                            audio_ids[0] if len(audio_ids) == 1 else None
                        ),
                        "require_audio": any(
                            bool(
                                (video_by_id[asset_id].source_params or {}).get(
                                    "singing_audio"
                                )
                            )
                            for asset_id in video_ids
                        ),
                    },
                    max_attempts=1,
                )
            except ValueError as exc:
                row.status = "failed"
                row.error = str(exc)
                continue
            row.status = "running"
            row.task_id = task.id
            row.result_json = {"progress": 0, "stage": "成片排队合成"}
            active += 1
            continue

        prompt_parts = _all_ancestor_prompts(graph, node_id, nodes)
        own_prompt = str(data.get("prompt") or "").strip()
        prompt = "\n".join(
            dict.fromkeys(part for part in [*prompt_parts, own_prompt] if part)
        )
        params = dict(data.get("params") or {})
        ref_ids = _upstream_assets(graph, node_id, row_by_node)
        source_video_asset_ids = _role_asset_ids(
            graph,
            node_id,
            row_by_node,
            "source_video",
        )
        if len(source_video_asset_ids) > 1:
            row.status = "failed"
            row.error = "H3 V2V 只能连接一个源视频，请移除多余的视频引用"
            continue
        source_video_ids = set(source_video_asset_ids)
        if source_video_ids:
            ref_ids = [
                asset_id
                for asset_id in ref_ids
                if asset_id not in source_video_ids
            ]
        frames: dict[str, Asset] = {}
        first_frame_url = None
        last_frame_url = None
        reference_image_urls: list[str] = []
        ref_audio_urls: list[str] = []
        image_role = "first_frame"
        if node_type == "video_generation":
            try:
                frames = await _image_frames(session, user.id, graph, node_id, nodes, row_by_node)
            except ValueError as exc:
                row.status = "failed"
                row.error = str(exc)
                continue
            audio_parent_nodes = _direct_audio_parent_nodes(
                graph, node_id, nodes
            )
            direct_audio_asset_ids = {
                str(asset_id)
                for parent in audio_parent_nodes
                for asset_id in (
                    row_by_node[parent["id"]].asset_ids or []
                )
                if asset_id
            }
            direct_image_asset_ids = [
                asset_id
                for asset_id in _direct_asset_ids_by_type(
                    graph,
                    node_id,
                    row_by_node,
                    nodes,
                    {"image_generation", "project_asset", "comfyui"},
                )
                if asset_id not in source_video_ids
            ]
            ref_ids = [
                asset_id
                for asset_id in ref_ids
                if asset_id not in direct_audio_asset_ids
            ]
            ref_ids = list(
                dict.fromkeys([*direct_image_asset_ids, *ref_ids])
            )
            tail_asset_ids = _tail_frame_asset_ids(graph, node_id, row_by_node)
            continuity_reference = params.get("continuity_reference") is True
            if "first_frame" in frames and not continuity_reference:
                tail_asset_ids = []
            tail_fraction = (
                0.95
                if str(params.get("audio_mode") or "").strip().lower()
                == "singing"
                else 0.85
            )
            first_frame_url, audio_ref = await _video_continuity_urls(
                session,
                user.id,
                tail_asset_ids,
                include_audio=not continuity_reference and _tail_audio_allowed(graph, node_id),
                fraction=tail_fraction,
                exact_tail=continuity_reference,
            )
            if continuity_reference:
                if not first_frame_url:
                    row.status = "failed"
                    row.error = "未能提取上一镜的尾帧，请检查接戏连线和视频结果后重试"
                    continue
                # Ref2VA uploads the direct asset images first, then this numbered anchor.
                reference_image_urls = [first_frame_url]
                first_frame_url = None
            speaker_audio = await _speaker_audio_reference(
                session,
                project.id,
                str(params.get("speaker") or ""),
            )
            direct_audio = None
            if audio_parent_nodes:
                audio_asset_ids = [
                    str(asset_id)
                    for parent in audio_parent_nodes
                    for asset_id in (
                        row_by_node[parent["id"]].asset_ids or []
                    )
                    if asset_id
                ]
                if audio_asset_ids:
                    direct_audio = (
                        await session.execute(
                            select(Asset).where(
                                Asset.id.in_(audio_asset_ids),
                                Asset.user_id == user.id,
                                Asset.type == "audio",
                                Asset.deleted_at.is_(None),
                            )
                        )
                    ).scalars().first()
                if direct_audio is None:
                    row.status = "failed"
                    row.error = "音频节点没有可用的人声结果，请先重新生成音频"
                    continue
                parent_data = [
                    parent.get("data") or {}
                    for parent in audio_parent_nodes
                ]
                parent_params = [
                    item.get("params") or {} for item in parent_data
                ]
                source_params = direct_audio.source_params or {}
                instrumental = any(
                    bool(item.get("instrumental")) for item in parent_params
                ) or bool(source_params.get("instrumental", False))
                audio_start_seconds = _audio_start_seconds(graph, node_id)
                lyrics = _resolved_video_lyrics(
                    params, parent_params, source_params
                )
                music_style = "\n".join(
                    part
                    for parent in audio_parent_nodes
                    for part in [
                        *_all_ancestor_prompts(
                            graph, str(parent["id"]), nodes
                        ),
                        str((parent.get("data") or {}).get("prompt") or "").strip(),
                    ]
                    if part
                )
                direct_audio_url = direct_audio.cdn_url or direct_audio.url
                ref_audio_urls = [direct_audio_url]
                params.update(
                    {
                        "audio_mode": "silent" if instrumental else "singing",
                        "lyrics": lyrics,
                        "music_style": music_style,
                        "ref_audio_seconds": min(
                            12, max(2, int(params.get("duration", 5) or 5))
                        ),
                        "ref_audio_start_seconds": audio_start_seconds,
                    }
                )
                if not instrumental:
                    params.update(
                        {
                            "song_audio_url": direct_audio_url,
                            "song_audio_start_seconds": audio_start_seconds,
                            "generate_audio": True,
                        }
                    )
            elif speaker_audio:
                ref_audio_urls = [speaker_audio]
            elif audio_ref:
                ref_audio_urls = [audio_ref]
            node_parents = parents.get(node_id, [])
            parent_types = {
                nodes[parent]["type"] for parent in node_parents
            }
            image_parents = [
                nodes[parent]
                for parent in node_parents
                if nodes[parent]["type"] == "image_generation"
            ]
            has_reference_sheet = any(
                _is_reference_sheet_prompt(
                    "\n".join(
                        [
                            *_all_ancestor_prompts(graph, str(image_node["id"]), nodes),
                            str((image_node.get("data") or {}).get("prompt") or ""),
                        ]
                    )
                )
                for image_node in image_parents
            )
            image_role = _video_image_role(
                parent_types,
                has_tail_frame=bool(first_frame_url),
                has_reference_edge=any(
                    edge.get("target") == node_id and edge.get("role") == "reference"
                    for edge in graph.get("edges") or []
                ),
                has_reference_sheet=has_reference_sheet,
                configured=params.get("image_role")
                or (
                    "reference_image"
                    if params.get("scene_change") is True
                    and _tail_frame_parent_ids(graph, node_id)
                    else None
                ),
            )
        if params.get("reference_scope") == "direct":
            ref_ids = _direct_asset_ids_by_type(
                graph, node_id, row_by_node, nodes,
                {"image_generation", "project_asset", "comfyui"},
            )
        if frames:
            frame_ids = {frame.id for frame in frames.values()}
            ref_ids = [item for item in ref_ids if item not in frame_ids]
            if first := frames.get("first_frame"):
                if _uses_comfy_engine(node_type, data):
                    first_frame_url = first.cdn_url or first.url
                else:
                    ref_ids.insert(0, first.id)
            if last := frames.get("tail_frame"):
                last_frame_url = last.cdn_url or last.url
            image_role = "first_frame" if first or first_frame_url else "reference_image"
        payload: dict[str, Any] = {
            "prompt": prompt,
            "project_id": project.id,
            "canvas_run_id": run.id,
            "canvas_node_id": node_id,
            "model_str": data.get("model_str") or params.get("model_str"),
            "ref_asset_ids": ref_ids,
            "source_video_asset_id": (
                source_video_asset_ids[0] if source_video_asset_ids else None
            ),
            "reference_image_urls": reference_image_urls,
            "ref_audio_urls": ref_audio_urls,
            **params,
        }
        if node_type == "video_generation":
            # 旧节点参数不能盖过当前连线，也不能把已经移除的帧重新带进任务。
            payload.update(ref_asset_ids=ref_ids, first_frame_url=first_frame_url, last_frame_url=last_frame_url)
            if frames or first_frame_url:
                payload["image_role"] = image_role
        if not await _claim_node_for_start(session, row):
            continue
        try:
            if _uses_comfy_engine(node_type, data):
                workflow_id = str(data.get("workflow_id") or "").strip()
                if not workflow_id:
                    raise ValueError("请先选择 ComfyUI 工作流")
                payload["workflow_id"] = workflow_id
                payload["connection_pool"] = data.get("connection_pool") or "local"
                payload["params"] = params
                payload["expected_output_type"] = (
                    "image" if node_type == "image_generation" else "video"
                )
                task = await task_svc.create_task(
                    session, user, domain="comfyui", task_type="generate",
                    payload=payload, max_attempts=1,
                )
            elif node_type == "image_generation":
                payload.setdefault("size", "2K")
                payload.setdefault("ratio", "9:16")
                payload.setdefault("count", 1)
                task = await task_svc.create_task(
                    session, user, domain="image", task_type="generate",
                    payload=payload, max_attempts=2,
                )
            elif node_type == "video_generation":
                payload.setdefault("duration", 5)
                payload.setdefault("resolution", "720p")
                payload.setdefault("ratio", "9:16")
                payload.setdefault("image_role", image_role)
                task = await task_svc.create_task(
                    session, user, domain="video", task_type="generate",
                    payload=payload, max_attempts=1,
                )
            elif node_type == "audio_generation":
                payload.setdefault("duration", 30)
                payload.setdefault("instrumental", False)
                payload.setdefault("language", "zh")
                payload.setdefault("format", "mp3")
                task = await task_svc.create_task(
                    session, user, domain="audio", task_type="generate",
                    payload=payload, max_attempts=1,
                )
            else:
                payload["workflow_id"] = data.get("workflow_id")
                payload["connection_pool"] = data.get("connection_pool")
                task = await task_svc.create_task(
                    session, user, domain="comfyui", task_type="generate",
                    payload=payload, max_attempts=1,
                )
        except ValueError as exc:
            row.status = "failed"
            row.error = str(exc)
            continue
        row.status = "running"
        row.task_id = task.id
        row.result_json = {"progress": 0, "stage": "已进入任务队列"}
        active += 1


async def refresh_run(session: AsyncSession, run: CanvasRun) -> None:
    if run.status not in ("running", "pending"):
        return
    rows = await _load_run_nodes(session, run.id)
    if not rows:
        # 没有任何节点记录的运行永远不会结束，还会挡住这个项目的下一次生成
        run.status = "failed"
        run.error = "运行记录不完整，请重新生成"
        run.finished_at = _now()
        await session.flush()
        return
    await _refresh_tasks(session, rows)
    await _start_runnable_nodes(session, run, rows)
    completed = sum(1 for row in rows if row.status in TERMINAL_NODE)
    failed = sum(1 for row in rows if row.status in ("failed", "blocked", "canceled"))
    run.credits_spent = sum(float(row.credits_spent or 0) for row in rows)
    if rows and completed == len(rows):
        run.status = "partial_failed" if failed else "succeeded"
        run.finished_at = _now()
    await session.flush()


# 某次运行在调度时连续出错：至少这么多次、且持续这么久，才判它失败（避免一次偶发错误就判死）
RUN_ERROR_LIMIT = 5
RUN_ERROR_GRACE_SEC = 30.0


async def fail_broken_run(session: AsyncSession, run_id: str, reason: str) -> None:
    """调度一直出错的运行：整次标失败，没跑完的节点标失败（可「重试失败项」）。用 UPDATE，不碰可能已过期的 ORM 对象。"""
    message = f"画布调度出错，已停止这次运行，可点「重试失败项」：{reason}"[:600]
    await session.execute(
        update(CanvasNodeRun)
        .where(
            CanvasNodeRun.run_id == run_id,
            CanvasNodeRun.status.in_(["pending", "claiming", "running"]),
        )
        .values(status="failed", error=message)
        .execution_options(synchronize_session=False)
    )
    await session.execute(
        update(CanvasRun)
        .where(CanvasRun.id == run_id, CanvasRun.status.in_(["pending", "running"]))
        .values(status="failed", error=message, finished_at=_now())
        .execution_options(synchronize_session=False)
    )


class CanvasRuntime:
    def __init__(self) -> None:
        self._job: asyncio.Task | None = None
        self._stopping = False
        # run_id -> (连续出错次数, 第一次出错的 monotonic 时间)
        self._run_errors: dict[str, tuple[int, float]] = {}

    async def start(self) -> None:
        if self._job and not self._job.done():
            return
        self._stopping = False
        self._job = asyncio.create_task(self._loop(), name="canvas-runtime")

    async def stop(self) -> None:
        self._stopping = True
        if self._job:
            self._job.cancel()
            try:
                await self._job
            except asyncio.CancelledError:
                pass
            self._job = None

    async def _loop(self) -> None:
        from app.db import session_scope

        while not self._stopping:
            try:
                async with session_scope() as session:
                    runs = (
                        await session.execute(
                            select(CanvasRun)
                            .where(CanvasRun.status.in_(["pending", "running"]))
                            .order_by(CanvasRun.created_at.asc())
                            .limit(20)
                        )
                    ).scalars().all()
                    run_ids = [run.id for run in runs]
                    for run, run_id in zip(runs, run_ids):
                        # 每个运行放在自己的保存点里：一个运行出错只回滚它自己，不拖住别的项目
                        try:
                            async with session.begin_nested():
                                await refresh_run(session, run)
                        except asyncio.CancelledError:
                            raise
                        except Exception as exc:  # noqa: BLE001
                            logger.exception("画布运行 %s 调度出错", run_id)
                            count, first = self._run_errors.get(run_id, (0, loop_time()))
                            count += 1
                            self._run_errors[run_id] = (count, first)
                            if count >= RUN_ERROR_LIMIT and loop_time() - first >= RUN_ERROR_GRACE_SEC:
                                await fail_broken_run(session, run_id, str(exc) or type(exc).__name__)
                                self._run_errors.pop(run_id, None)
                            # 保存点回滚后其余 ORM 对象可能已过期，剩下的运行下一轮再处理
                            break
                        else:
                            self._run_errors.pop(run_id, None)
                    live = set(run_ids)
                    for stale_id in [key for key in self._run_errors if key not in live]:
                        self._run_errors.pop(stale_id, None)
            except asyncio.CancelledError:
                raise
            except Exception:  # noqa: BLE001
                logger.exception("画布调度器异常")
            await asyncio.sleep(TICK_SEC)


canvas_runtime = CanvasRuntime()


async def start_canvas_runtime() -> None:
    await canvas_runtime.start()


async def stop_canvas_runtime() -> None:
    await canvas_runtime.stop()
