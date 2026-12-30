"""项目画布的增量调度器。

CanvasRun 是用户可见的一次运行；CanvasNodeRun 是每个节点的持久化状态。
图片/视频仍交给现有 TaskRun 执行，这里只负责 DAG 顺序、依赖和部分失败。
"""

from __future__ import annotations

import asyncio
import hashlib
import logging
import math
import re
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from sqlalchemy import func, select, update
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import (
    Asset,
    CanvasNodeRun,
    CanvasRun,
    ComfyWorkflow,
    Project,
    ProjectAsset,
    TaskRun,
    User,
)
from app.services import linked_models, storage, tasks as task_svc
from app.services.asset_aliases import scene_light, scene_variant
from app.services.asset_images import image_ids_by_url
from app.services.canvas_graph import (
    ancestor_ids,
    build_preview,
    graph_for_execution,
    graph_signatures,
    is_audio_source,
    is_captured_frame,
    is_video_source,
    ordered_video_nodes,
    parent_ids as _parents,
    shot_cut_reason,
    shot_headers,
    topological_order,
)
from app.services.ark import chenyu
from app.services.comfyui import MAX_REFERENCE_AUDIOS, audio_reference_slot_capacity, is_h3_video_workflow
from app.services.dialogue import (
    align_shot_voice_directions, cue_ranges, rehearsal_seconds, shot_speech_lines, single_voice_owner,
)
from app.services.production_prompts import checked_h3_cues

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
        "asset_ids": node_result_asset_ids(row),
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


async def recent_node_runs(
    session: AsyncSession, user_id: str, project_id: str, node_ids: list[str] | None = None, *, successful: bool = False,
) -> dict[str, CanvasNodeRun]:
    """按节点取最新一条，避免热门节点挤掉其他镜头。界面保留失败，复用只选成功版本。"""
    if node_ids == []:
        return {}
    ranked = select(
        CanvasNodeRun.id,
        func.row_number().over(
            partition_by=CanvasNodeRun.node_id,
            order_by=(CanvasNodeRun.created_at.desc(), CanvasRun.started_at.desc().nulls_last(), CanvasNodeRun.id.desc()),
        ).label("rn"),
    ).join(CanvasRun, CanvasRun.id == CanvasNodeRun.run_id).where(
        CanvasRun.user_id == user_id, CanvasRun.project_id == project_id,
    )
    if successful:
        ranked = ranked.where(CanvasNodeRun.status.in_(["succeeded", "reused"]))
    if node_ids is not None:
        ranked = ranked.where(CanvasNodeRun.node_id.in_(node_ids))
    latest = ranked.subquery()
    stmt = select(CanvasNodeRun).join(latest, CanvasNodeRun.id == latest.c.id).where(latest.c.rn == 1)
    return {row.node_id: row for row in (await session.execute(stmt)).scalars().all()}


async def latest_successful_nodes(
    session: AsyncSession, user_id: str, project_id: str, node_ids: list[str] | None = None,
) -> dict[str, dict]:
    latest = await recent_node_runs(session, user_id, project_id, node_ids, successful=True)

    asset_ids = {
        str(asset_id)
        for row in latest.values()
        for asset_id in node_result_asset_ids(row)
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


def node_result_asset_ids(row: CanvasNodeRun) -> list[str]:
    """部分旧任务只在结果中记录素材。复用、画布回显和下游取图必须读到同一组编号。"""
    return _result_ids(row.asset_ids, row.result_json if row.status in ("succeeded", "reused") else None)


def _result_ids(ids: list | None, result: dict | None) -> list[str]:
    if not ids and isinstance(result, dict):
        ids = result.get("asset_ids")
    if not isinstance(ids, list):
        return []
    return [str(asset_id) for asset_id in ids if asset_id]


def _local_media_file(asset: Asset) -> Path | None:
    for url in (asset.url, asset.cdn_url):
        path = storage.local_path(url) if url else None
        if path and path.is_file():
            return path
    return None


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
    ids = node_result_asset_ids(row)
    if not ids:
        return False
    selected = [assets.get(asset_id) for asset_id in ids]
    if row.node_type == "audio_generation":
        audio_assets = [asset for asset in selected if asset and asset.type == "audio"]
        if not audio_assets:
            return False
        for asset in audio_assets:
            path = _local_media_file(asset)
            if path is None or path.stat().st_size <= 0:
                return False
        return True
    video_assets = [asset for asset in selected if asset and asset.type == "video"]
    if row.node_type in ("video_generation", "output") and not video_assets:
        return False
    for asset in video_assets:
        size = int(asset.file_size_bytes or 0)
        if size and size < MIN_REUSABLE_VIDEO_BYTES:
            return False
        path = _local_media_file(asset)
        if path is None or path.stat().st_size < MIN_REUSABLE_VIDEO_BYTES:
            return False
    if row.node_type == "comfyui" and not selected:
        return False
    return True


async def _with_current_looks(session: AsyncSession, user_id: str, project_id: str, graph: dict) -> dict:
    """旧画布中的图片编号可能早于工作台换图。估算和提交都先固定当前形象，再计算缓存签名。"""
    linked = {
        n["id"]: n["data"] for n in graph["nodes"]
        if n["type"] == "project_asset" and (n.get("data") or {}).get("project_asset_id")
        and not is_audio_source(n) and not is_video_source(n)
    }
    if not linked:
        return graph
    rows = await session.execute(
        select(ProjectAsset.id, ProjectAsset.project_id, ProjectAsset.image_url)
        .join(Project, Project.id == ProjectAsset.project_id)
        .where(Project.user_id == user_id,
               ProjectAsset.id.in_({str(data["project_asset_id"]) for data in linked.values()}))
    )
    urls = {(pid, aid): url for aid, pid, url in rows if url}
    images = await image_ids_by_url(session, user_id, set(urls.values()))
    nodes = []
    for node in graph["nodes"]:
        if data := linked.get(node["id"]):
            url = urls.get((str(data.get("asset_project_id") or project_id), str(data["project_asset_id"])))
            current = {**data, "asset_url": url, "asset_id": images.get(url)}
            current.pop("image_url", None)
            node = {**node, "data": current}
        nodes.append(node)
    return {**graph, "nodes": nodes}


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
    graph = await _with_current_looks(session, user_id, project_id, graph)
    previous = {} if all_nodes else await latest_successful_nodes(session, user_id, project_id, [n["id"] for n in graph["nodes"]])
    preview = build_preview(
        graph,
        target_node_id=target_node_id,
        all_nodes=all_nodes,
        previous=previous,
        force_target=force_target,
        target_node_ids=target_node_ids,
    )
    warnings = await _check_video_inputs(session, user_id, graph, preview, previous)
    if warnings:
        preview["reference_warnings"] = warnings
    return preview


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
    sequential: bool = False,
    retry_node_ids: set[str] | None = None,
) -> CanvasRun:
    # 复用判定与写入节点必须来自同一批结果，避免并发出片时把另一个版本带进本次运行。
    graph = await _with_current_looks(session, user.id, project.id, graph)
    previous = {} if all_nodes else await latest_successful_nodes(session, user.id, project.id, [n["id"] for n in graph["nodes"]])
    preview = build_preview(
        graph=graph,
        previous=previous,
        target_node_id=target_node_id,
        all_nodes=all_nodes,
        force_target=force_target,
        target_node_ids=target_node_ids,
        sequential=sequential,
    )
    if retry_node_ids is not None and any(
        item["action"] == "run" and item["node_id"] not in retry_node_ids for item in preview["entries"]
    ):
        raise ValueError("上游已变化，继续会额外生成其他节点。请重新选择镜头并核对生成任务")
    await _check_video_inputs(session, user.id, graph, preview, previous)
    # 批量生成时 target_node_id 列只存第一个目标，全部目标在 summary_json.target_node_ids
    run = CanvasRun(
        user_id=user.id,
        project_id=project.id,
        canvas_revision=revision,
        target_node_id=preview["target_node_id"],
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
                credits_estimated=float(entry["credits"]),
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
            row.asset_ids = _result_ids(task.asset_ids, task.result)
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


def _video_prompt_parents(graph: dict, node_by_id: dict[str, dict]) -> dict[str, list[str]]:
    # 首帧可以承接分镜脚本，接戏、声音、参考图和尾图只提供素材。
    parents: dict[str, list[str]] = {}
    for edge in graph.get("edges") or []:
        source = node_by_id[edge["source"]]
        if source["type"] != "prompt" and (
            is_video_source(source) or is_audio_source(source)
            or edge.get("role") in ("reference", "tail_frame", "source_video")
        ):
            continue
        parents.setdefault(edge["target"], []).append(edge["source"])
    return parents


def _ancestor_text_ids(roots, node_by_id, parents):
    seen: set[str] = set()
    stack = list(roots)
    while stack:
        current = stack.pop()
        if current in seen:
            continue
        seen.add(current)
        if node_by_id[current]["type"] == "prompt":
            yield current
        stack.extend(parents.get(current, []))


def _all_ancestor_prompts(
    node_id: str, node_by_id: dict[str, dict], parents: dict[str, list[str]]
) -> list[str]:
    prompts = []
    for current in _ancestor_text_ids(parents.get(node_id, []), node_by_id, parents):
        text = str((node_by_id[current].get("data") or {}).get("prompt") or "").strip()
        if text:
            prompts.append(text)
    return prompts


def _node_prompt(node_id: str, nodes: dict[str, dict], parents: dict[str, list[str]]) -> str:
    parts = _all_ancestor_prompts(node_id, nodes, parents)
    own = str((nodes[node_id].get("data") or {}).get("prompt") or "").strip()
    if own and parts and nodes[node_id]["type"] == "video_generation":
        # 复制整段上游剧本后再补动作，不应把台词读两遍。保留剧本内部有意重复的句子。
        local = "\n" + own.replace("\r\n", "\n") + "\n"
        parts = [p for p in parts if "\n" not in p or "\n" + p.replace("\r\n", "\n") + "\n" not in local]
    return "\n".join(dict.fromkeys(part for part in [*parts, own] if part))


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
    sources = ordered_video_nodes(graph, node_id)
    if not sources:
        ancestors = ancestor_ids(graph, node_id)
        sources = [key for key in topological_order(graph) if key in ancestors and key != node_id]
    out: list[str] = []
    for current in sources:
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


def _tail_cut_reason(graph: dict, node_id: str, parents: list[str]) -> str:
    current = _shot_params(graph, node_id)
    reasons = {shot_cut_reason(_shot_params(graph, parent), current) for parent in parents}
    return "scene_change" if "scene_change" in reasons else "cast_change" if "cast_change" in reasons else ""


def _tail_frame_allowed(graph: dict, node_id: str) -> bool:
    parents = _tail_frame_parent_ids(graph, node_id)
    return bool(parents) and not _tail_cut_reason(graph, node_id, parents)


def _tail_audio_allowed(graph: dict, node_id: str) -> bool:
    previous = _tail_frame_parent_ids(graph, node_id)
    if len(previous) != 1 or _tail_cut_reason(graph, node_id, previous):
        return False
    current = _shot_params(graph, node_id)
    prior = _shot_params(graph, previous[0])
    speaker = str(current.get("speaker") or "").strip()
    if str(prior.get("speaker") or "").strip() != speaker:
        return False
    for shot in (prior, current):
        if shot.get("audio_mode") == "silent" or shot.get("generate_audio") is False:
            return False
        if not speaker and shot.get("audio_mode") in ("voiceover", "dialogue"):
            return False
    if "singing" in (prior.get("audio_mode"), current.get("audio_mode")):
        return prior.get("audio_mode") == current.get("audio_mode")
    # 上一镜改过剧本后，保存的主讲人可能已过时。混声和未标归属的成片不能拿来锁音色。
    nodes = {n["id"]: n for n in graph["nodes"]}
    source = _node_prompt(previous[0], nodes, _video_prompt_parents(graph, nodes))
    if "<d>" in source or _direct_audio_parent_nodes(graph, previous[0], nodes):
        return False
    cues = shot_speech_lines(speaker, str(prior.get("dialogue") or ""), str(prior.get("audio_mode") or ""),
                             source=source, characters=prior.get("characters"))
    return not cues or bool(speaker and single_voice_owner(cues) == speaker)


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
        if is_audio_source(nodes.get(parent, {}))
    ]


def _voice_inputs(incoming: list[dict], nodes: dict[str, dict], data: dict, prompt: str) -> list[tuple[str, str]]:
    """按连线顺序把声音样本绑定到本镜台词，不能拿出镜角色或上一版说话人猜。"""
    voices = [(edge["source"], str(edge.get("voice_actor") or "").strip())
              for edge in incoming if edge.get("role") == "voice_reference"]
    if not voices:
        return []
    if len(voices) > MAX_REFERENCE_AUDIOS:
        raise ValueError(f"每镜最多绑定 {MAX_REFERENCE_AUDIOS} 段角色音色，请拆分镜头。")
    if any(edge.get("role") != "voice_reference" and is_audio_source(nodes[edge["source"]]) for edge in incoming):
        raise ValueError("角色音色不能混用演唱或伴奏，请逐条设置音频用途。")
    params = data.get("params") or {}
    mode = str(params.get("audio_mode") or "")
    if mode in {"silent", "singing"} or params.get("generate_audio") is False:
        raise ValueError("请开启声音并使用对白或画外音，或移除角色音色连线。")
    if "<d>" in prompt:
        raise ValueError("请在中文分镜中设置角色音色，已编译的 H3 稿无法重新确认台词归属。")
    cues = shot_speech_lines(str(params.get("speaker") or ""), str(params.get("dialogue") or ""),
                            mode, source=prompt, characters=params.get("characters"))
    assigned = set()
    for source, actor in voices:
        if not actor:
            raise ValueError("请为每段参考音频选择台词角色。")
        if actor in assigned:
            raise ValueError(f"「{actor}」重复绑定了音色，请只留一段。")
        if not any(line.kind != "broadcast" and line.speaker == actor and line.text in prompt for line in cues):
            raise ValueError(f"「{actor}」没有匹配的台词，请检查音色或写成「角色名：台词」。")
        if (nodes[source].get("data", {}).get("params") or {}).get("instrumental"):
            raise ValueError(f"「{actor}」连接的是纯伴奏，请换成人声样本。")
        assigned.add(actor)
    if (data.get("execution_engine") != "comfyui"
            and not chenyu.is_target(data.get("model_str") or params.get("model_str"))
            and not single_voice_owner(cues)):
        raise ValueError("当前接口仅支持单人音色参考，多人对话请拆镜或选择 H3 工作流。")
    return voices


def _available_media_urls(assets: list[Asset]) -> dict[str, str]:
    available = {}
    for asset in assets:
        url = asset.cdn_url or asset.url
        if not url:
            continue
        # 只检查本地文件，不向外部存储发探测请求。
        if url.startswith(("/static/", "/comic-styles/")):
            path = storage.local_path(url)
            try:
                if not path or not path.is_file() or not path.stat().st_size:
                    continue
            except OSError:
                continue
        available[asset.id] = url
    return available


async def _voice_sample_urls(session: AsyncSession, user_id: str, ids: set[str]) -> dict[str, str]:
    if not ids:
        return {}
    samples = (await session.execute(select(Asset).where(
        Asset.id.in_(ids), Asset.user_id == user_id, Asset.type == "audio", Asset.deleted_at.is_(None),
    ))).scalars().all()
    return await asyncio.to_thread(_available_media_urls, [a for a in samples if not (a.source_params or {}).get("instrumental")])


def _shot_asset_names(params: dict) -> tuple[str, list[str], list[str]]:
    def names(key):
        raw = params.get(key)
        return [str(s).strip().removeprefix("@") for s in raw if s] if isinstance(raw, list) else []

    scene = str(params.get("scene_name") or params.get("scene") or "").strip().removeprefix("@")
    return scene, names("characters"), names("props")


def _script_conflict(text, scene, scene_time, actors):
    fields = shot_headers(text)
    other, other_light = scene_variant(fields.get("scene", ""))
    local, local_light = scene_variant(scene)
    if other and local and other != local:
        return f"场景是「{other}」，本镜是「{local}」"
    when = fields.get("scene_time") or other_light
    now = scene_time or local_light
    if {scene_light(when), scene_light(now)} == {"日", "夜"}:
        return f"时段是「{when}」，本镜是「{now}」"
    cast = fields.get("characters")
    if actors and cast and set(cast) != set(actors):
        return "出镜名单与本镜不同"
    return ""


def _reference_issues(node_id, nodes, parents, incoming, scene, actors, props=(), scene_time=""):
    # 首帧也会传递脚本。如果还有间接路径，断开直连无法去掉该稿，只提供定位。
    texts = {e["source"]: e for e in incoming if nodes[e["source"]]["type"] == "prompt"}
    ancestors = [a for p in parents.get(node_id, []) for a in parents.get(p, [])]
    for source_id in _ancestor_text_ids(ancestors, nodes, parents):
        texts[source_id] = {"source": source_id, "id": ""}
    for source_id, edge in texts.items():
        source = nodes[source_id].get("data") or {}
        if conflict := _script_conflict(str(source.get("prompt") or ""), scene, scene_time, actors):
            name = source.get("label") or "文本"
            yield edge, name, f"上游文本「{name}」的{conflict}。两份内容会一起发送，请核对。"
    for edge in incoming:
        if edge.get("role") != "reference":
            continue
        source = nodes[edge["source"]].get("data") or {}
        kind = source.get("production_role") or source.get("asset_kind")
        name = re.sub(r"^(角色|场景|道具)\s*·\s*", "", str(source.get("label") or "").strip()).removeprefix("@")
        if not name:
            continue
        if kind == "character" and actors and name not in actors:
            yield edge, name, f"参考角色「{name}」不在出镜名单里，检查角色连线。"
        elif kind == "scene" and scene:
            base, light = scene_variant(name)
            planned, marked = scene_variant(scene)
            wanted = scene_light(scene_time) or marked
            if base == planned and light and wanted and light != wanted:
                yield edge, name, f"场景图「{name}」与本镜时段「{scene_time or marked}」不一致，请核对光线。"
            elif base != planned and name not in scene and scene not in name:
                yield edge, name, f"场景图「{name}」和本镜「{scene}」名称不同，确认是否要沿用。"
        elif kind == "prop" and props and name not in props:
            yield edge, name, f"参考道具「{name}」不在本镜道具清单里，确认是否要保留。"


_UNASSIGNED_SPEAKER = "有对白未指定说话人，建议写成「角色名：台词」。"


async def _check_video_inputs(
    session: AsyncSession, user_id: str, graph: dict, preview: dict, previous: dict,
) -> list[str]:
    inputs: dict[str, list[dict]] = {
        e["node_id"]: [] for e in preview["entries"]
        if e["action"] == "run" and e["node_type"] == "video_generation"
    }
    if not inputs:
        return []
    graph = graph_for_execution(graph)
    nodes = {node["id"]: node for node in graph["nodes"]}
    actions = {e["node_id"]: e["action"] for e in preview["entries"]}
    images: dict[str, dict] = {}
    for edge in graph["edges"]:
        if edge["target"] not in inputs:
            continue
        inputs[edge["target"]].append(edge)
        source = nodes[edge["source"]]
        if is_video_source(source) or is_audio_source(source):
            continue
        # 将要生成的图片还没有结果，只检查已绑定和本次要复用的图片。
        action = actions.get(source["id"])
        if action == "pass" and (source["type"] == "project_asset" or is_captured_frame(source)):
            if asset_id := (source.get("data") or {}).get("asset_id"):
                images.setdefault(str(asset_id), edge)
            elif (source.get("data") or {}).get("project_asset_id"):
                target = nodes[edge["target"]]["data"].get("label") or edge["target"]
                label = source["data"].get("label") or source["id"]
                raise ValueError(f"「{target}」的素材「{label}」缺少可用图片，请先生成或上传图片，或断开该连线。")
        elif action == "reuse" and source["type"] == "image_generation":
            for asset_id in previous[source["id"]].get("asset_ids") or []:
                images.setdefault(asset_id, edge)
    if images:
        assets = (await session.execute(select(Asset).where(
            Asset.id.in_(images.keys()), Asset.user_id == user_id,
            Asset.type == "image", Asset.deleted_at.is_(None),
        ))).scalars().all()
        available = await asyncio.to_thread(_available_media_urls, assets)
        for asset_id, edge in images.items():
            if asset_id in available:
                continue
            target = nodes[edge["target"]]["data"].get("label") or edge["target"]
            source = nodes[edge["source"]]["data"].get("label") or edge["source"]
            role = {"first_frame": "首帧", "tail_frame": "尾帧"}.get(edge.get("role"), "参考图")
            raise ValueError(f"「{target}」的{role}「{source}」已删除或文件缺失，请恢复素材或更换连线。")
    parents = _video_prompt_parents(graph, nodes)
    checked = set()
    bound_voices = []
    warnings = []
    for node_id, incoming in inputs.items():
        data = nodes[node_id]["data"]
        # 仅对要实际提交的镜头提醒角色和地点，道具清单常有省略，留给连戏检查。
        params = data.get("params") or {}
        scene, actors, _ = _shot_asset_names(params)
        for _, _, message in _reference_issues(node_id, nodes, parents, incoming, scene, actors,
                                               scene_time=params.get("scene_time") or ""):
            warnings.append(f"「{data.get('label') or node_id}」{message}")
        has_voices = any(edge.get("role") == "voice_reference" for edge in incoming)
        enabled = params.get("generate_audio", _uses_comfy_engine("video_generation", data))
        if not enabled and not has_voices:
            continue
        prompt = _node_prompt(node_id, nodes, parents)
        if enabled and "<d>" not in prompt and ("指定说话人" in prompt or (params.get("dialogue") and not params.get("speaker"))):
            cues = shot_speech_lines(str(params.get("speaker") or ""), str(params.get("dialogue") or ""),
                                     str(params.get("audio_mode") or ""), source=prompt, characters=actors)
            if any(line.kind == "dialogue" and not line.speaker for line in cues):
                warnings.append(f"「{data.get('label') or node_id}」{_UNASSIGNED_SPEAKER}")
        if not has_voices:
            continue
        try:
            voices = _voice_inputs(incoming, nodes, data, prompt)
            workflow_id = data.get("workflow_id")
            if data.get("execution_engine") == "comfyui" and workflow_id not in checked:
                workflow = await session.get(ComfyWorkflow, workflow_id) if workflow_id else None
                if (not workflow or workflow.user_id != user_id
                        or not is_h3_video_workflow(workflow.workflow_json)
                        or not audio_reference_slot_capacity(workflow.workflow_json)):
                    raise ValueError("角色音色需要带参考音频输入的 H3 视频工作流。")
                checked.add(workflow_id)
            for source, actor in voices:
                # 仅预检本次要沿用的声音。新生成的人声等到提交视频前再核对。
                if actions.get(source) == "pass":
                    source_data = nodes[source]["data"]
                    if source_data.get("project_asset_id") and "asset_id" not in source_data:
                        continue
                    ids = [str(source_data.get("asset_id") or "")]
                elif actions.get(source) == "reuse":
                    ids = previous[source].get("asset_ids") or []
                else:
                    continue
                bound_voices.append((data.get("label") or node_id, actor, ids))
        except ValueError as exc:
            raise ValueError(f"「{data.get('label') or node_id}」{exc}") from exc
    samples = await _voice_sample_urls(session, user_id, {i for _, _, ids in bound_voices for i in ids if i})
    for target, actor, ids in bound_voices:
        if not any(i in samples for i in ids):
            raise ValueError(f"「{target}」的「{actor}」缺少可用人声，请恢复样本或更换角色音色。")
    return warnings


def review_canvas_shots(graph: dict) -> list[dict]:
    """只检查当前草稿，不保存项目或创建任务。与出片共用上游正文、换场和台词规则。"""
    graph = graph_for_execution(graph)
    nodes = {n["id"]: n for n in graph["nodes"]}
    parents = _video_prompt_parents(graph, nodes)
    by_target: dict[str, list[dict]] = {}
    for edge in graph["edges"]:
        by_target.setdefault(edge["target"], []).append(edge)
    items = []
    for node_id in topological_order(graph):
        node = nodes[node_id]
        data = node.get("data") or {}
        params = data.get("params") or {}
        if is_video_source(node) and not isinstance(params, dict):
            raise ValueError(f"「{data.get('label') or node_id}」的视频设置格式不正确")
        if node["type"] != "video_generation" or data.get("workspace_id"):
            continue
        try:
            duration = float(params.get("duration") or 5)
        except (TypeError, ValueError, OverflowError):
            duration = 0
        if not math.isfinite(duration) or duration < 0:
            duration = 0
        scene, actors, props = _shot_asset_names(params)
        prompt = _node_prompt(node_id, nodes, parents)
        # 角色图、音轨和尾帧只看直连关系，避免每个镜头再扫一次整张画布。
        incoming = by_target.get(node_id, [])
        local = {"nodes": [node, *(nodes[e["source"]] for e in incoming)], "edges": incoming}
        mode = str(params.get("audio_mode") or "")
        speaker, dialogue = str(params.get("speaker") or ""), str(params.get("dialogue") or "")
        warnings = []
        repairs = {}
        compiled = "<d>" in prompt
        cues = shot_speech_lines(speaker, dialogue, mode, source=prompt, characters=actors)
        if compiled and mode not in {"silent", "singing"}:
            mode = "compiled"
            try:
                cues = checked_h3_cues(prompt, cues)
                if not cues and dialogue:
                    warnings.append("编译稿与原台词未能逐句对应，已跳过旧音色。请核对台词顺序和说话人。")
            except ValueError as exc:
                cues = []
                warnings.append(str(exc))
        if mode == "silent" and (compiled or shot_speech_lines(speaker, dialogue, source=prompt, characters=actors)):
            warnings.append("已设为无人声，但稿中有台词。需要朗读时请调整声音设置。")
        has_voices = any(edge.get("role") == "voice_reference" for edge in incoming)
        voice_inputs = []
        if has_voices:
            try:
                voice_inputs = _voice_inputs(incoming, nodes, data, prompt)
            except ValueError as exc:
                warnings.append(str(exc))
        if cues:
            if not has_voices and _direct_audio_parent_nodes(local, node_id, nodes):
                warnings.append("直连音频会按歌曲或伴奏处理，请核对是否要用于本镜对白。")
            elif not has_voices and not params.get("generate_audio", _uses_comfy_engine(node["type"], data)):
                warnings.append("有台词但生成音频已关闭，需要声音时请开启。")
                repairs["can_enable_audio"] = True
            if any(line.kind == "dialogue" and not line.speaker for line in cues):
                warnings.append(_UNASSIGNED_SPEAKER)
        seconds = rehearsal_seconds(cues)
        if duration and seconds > duration + 0.5:
            warnings.append(f"台词预计需要 {seconds:g} 秒，超过本镜时长，建议拆句或延长镜头。")
            if seconds <= 30:
                repairs["min_duration"] = max(2, math.ceil(seconds))
        lines = [cue._asdict() for cue in cues]
        ranges = [] if compiled else cue_ranges(prompt, cues)
        for i, (start, end) in enumerate(ranges):
            if end <= start:
                warnings.append(f"第 {i + 1} 句的结束时间应晚于开始时间，预演暂按语速估时。")
                break
            if i and start < ranges[i - 1][1]:
                warnings.append(f"第 {i + 1} 句与上一句时间重叠，请核对是否需要同时开口。预演暂按语速估时。")
                break
        else:
            if ranges and ranges[-1][1] > duration:
                end = ranges[-1][1]
                warnings.append(f"末句到 {end:g} 秒，超出本镜时长，请调整时间码或延长镜头。")
                if end <= 30:
                    repairs["min_duration"] = max(2, math.ceil(end), repairs.get("min_duration", 0))
            else:
                for i, (start, end) in enumerate(ranges):
                    lines[i]["planned"] = {"start": start, "end": end}
                    need = rehearsal_seconds([cues[i]])
                    if need > end - start + 0.5:
                        warnings.append(f"第 {i + 1} 句只留了 {end - start:g} 秒，预计需要 {need:g} 秒，请放宽这句的时间或精简台词。")
        previous = _tail_frame_parent_ids(local, node_id)
        cut = _tail_cut_reason(local, node_id, previous) if previous else ""
        transition = ""
        if cut:
            transition = "换场，不接尾帧" if cut == "scene_change" else "换人，不接尾帧"
        elif previous:
            if params.get("continuity_reference"):
                transition = "尾帧作参考图"
            else:
                transition = "使用指定首帧" if any(e.get("role") == "first_frame" for e in incoming) else "尾帧接首帧"
        # 解绑会改变后续图片编号。编号稿和自定义行内布局只提示，不提供快捷解绑。
        can_detach = not compiled and not data.get("prompt_reference_layout") and not re.search(
            r"(?:[<@【\[]\s*(?:Picture|Image|图)|(?:参考图|图片))\s*\d", prompt, re.I,
        )
        issues = []
        for edge, name, message in _reference_issues(node_id, nodes, parents, incoming, scene, actors, props,
                                                    params.get("scene_time") or ""):
            warnings.append(message)
            text = nodes[edge["source"]]["type"] == "prompt"
            if text or (can_detach and edge.get("id")):
                detachable = can_detach and (not text or str(data.get("prompt") or "").strip())
                issues.append({"index": len(warnings) - 1, "edge": edge["id"] if detachable else "",
                               "source": edge["source"], "name": name})
        if issues:
            repairs["reference_issues"] = issues
        items.append({
            "id": node_id, "label": str(data.get("label") or "视频镜头"),
            "scene": scene or str(params.get("scene_key") or ""), "scene_time": str(params.get("scene_time") or "").strip(),
            "characters": actors, "transition": transition,
            "props": props,
            "mode": mode, "duration": duration, "speech_seconds": seconds,
            "lines": lines, "warnings": warnings,
            "voice_inputs": [{"source": source, "actor": actor} for source, actor in voice_inputs],
            **repairs,
        })
    return items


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
                Asset.deleted_at.is_(None),
            )
        )
    ).scalars().all()
    assets = {asset.id: asset for asset in rows}
    for asset_id in asset_ids:
        asset = assets.get(asset_id)
        if asset is None:
            continue
        source = _local_media_file(asset)
        if (
            source is not None
            and source.stat().st_size >= MIN_REUSABLE_VIDEO_BYTES
        ):
            extension = "png" if exact_tail else "jpg"
            dest = storage.user_dir(user_id) / f"tail_{uuid.uuid4().hex[:16]}.{extension}"

            def extract_continuity_media() -> tuple[bool, str | None]:
                if not storage.grab_continuity_frame(source, dest, fraction=fraction):
                    return False, None
                audio = (
                    storage.voice_sample_data_url(
                        source,
                        seconds=2.0,
                        start_seconds=None,
                    )
                    if include_audio and not exact_tail
                    else None
                )
                return True, audio

            saved, audio = await asyncio.to_thread(extract_continuity_media)
            if saved:
                return storage.public_url(dest), audio
        upstream_frame = (asset.source_params or {}).get("last_frame_url")
        if upstream_frame:
            frame_path = storage.local_path(str(upstream_frame))
            if frame_path is None or await asyncio.to_thread(storage.frame_has_content, frame_path):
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
    sample = storage.voice_sample_path(asset.voice_key)
    if sample is not None:
        sources.append(sample)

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
    video_parents = _video_prompt_parents(graph, nodes)
    active = sum(1 for row in rows if row.status == "running" and row.task_id)
    if active >= MAX_ACTIVE_NODES:
        return
    user = await session.get(User, run.user_id)
    if user is None:
        return
    project = await session.get(Project, run.project_id)
    if project is None:
        return

    summary = getattr(run, "summary_json", None) or {}
    if isinstance(summary, dict) and summary.get("sequential"):
        if any(row.status in ("claiming", "running") for row in rows):
            return
        failed = next((row for row in rows if row.status in ("failed", "blocked", "canceled")), None)
        if failed:
            label = nodes[failed.node_id]["data"].get("label") or failed.node_id
            for row in rows:
                if row.status == "pending":
                    row.status = "blocked"
                    row.blocking_reason = f"「{label}」未完成，逐镜生成已停止"
            return
        # 顺序随运行快照保存。可以一次处理多个文本或素材节点，但只发出一个生成任务。
        order = []
        for entry in summary["entries"]:
            key = entry["node_id"]
            if row_by_node[key].status == "pending":
                order.append(key)
                if entry["action"] == "run":
                    break
    else:
        order = _selected_topological_order(graph, row_by_node)
    for node_id in order:
        if active >= MAX_ACTIVE_NODES:
            break
        row = row_by_node[node_id]
        if row.status != "pending":
            continue
        # 单镜出片保留完整画布用于判断场景和音轨起点，但不调度已切断的上一镜。
        parent_rows = [row_by_node[parent] for parent in parents.get(node_id, []) if parent in row_by_node]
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
            if project_asset_id and "asset_id" not in data:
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
                row.result_json["stage"] = "视频截帧"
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

        prompt = _node_prompt(node_id, nodes, video_parents if node_type == "video_generation" else parents)
        params = dict(data.get("params") or {})
        if node_type == "video_generation" or params.get("reference_scope") == "direct":
            # 素材编号与画布直连顺序一致，上一镜只通过专用接戏槽传递。
            ref_ids = _direct_asset_ids_by_type(
                graph, node_id, row_by_node, nodes,
                {"image_generation", "project_asset", "comfyui"},
            )
        else:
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
            params.pop("canvas_voice_actors", None)
            try:
                voices = _voice_inputs([e for e in graph["edges"] if e["target"] == node_id], nodes, data, prompt)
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
            previous = _tail_frame_parent_ids(graph, node_id)
            previous_ids = {item for parent in previous if parent in row_by_node for item in (row_by_node[parent].asset_ids or [])}
            ref_ids = [
                asset_id
                for asset_id in ref_ids
                if asset_id not in direct_audio_asset_ids and asset_id not in previous_ids
            ]
            cut = _tail_cut_reason(graph, node_id, previous)
            if cut:
                params[cut] = True
            if not previous or cut:
                params.pop("continuity_reference", None)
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
            # API 未打开生成音频时不会用到音色；ComfyUI 默认由工作流决定。
            voice_enabled = params.get("audio_mode") != "silent" and params.get(
                "generate_audio", _uses_comfy_engine(node_type, data)
            )
            speaker_audio = None
            inherit_voice = False
            saved_speaker = str(params.get("speaker") or "").strip()
            cues = shot_speech_lines(
                saved_speaker, str(params.get("dialogue") or ""),
                str(params.get("audio_mode") or ""), source=prompt, characters=params.get("characters"),
            )
            compiled = "<d>" in prompt
            if compiled:
                try:
                    cues = checked_h3_cues(prompt, cues)
                except ValueError as exc:
                    row.status = "failed"
                    row.error = str(exc)
                    continue
                if not cues:
                    params.pop("dialogue", None)
            speaker = single_voice_owner(cues) if cues or compiled else saved_speaker
            if speaker != saved_speaker:
                params["speaker"] = speaker
            prompt = align_shot_voice_directions(prompt, cues, speaker, str(params.get("audio_mode") or ""))
            if voice_enabled and not audio_parent_nodes and (not compiled or cues):
                if speaker:
                    speaker_audio = await _speaker_audio_reference(session, project.id, speaker)
                # 优先使用角色原声，避免先提取上一段混音再丢弃，或换人后仍用上一镜音色。
                inherit_voice = not speaker_audio and (not cues or bool(speaker and speaker == saved_speaker))
            first_frame_url, audio_ref = await _video_continuity_urls(
                session,
                user.id,
                tail_asset_ids,
                include_audio=inherit_voice and not continuity_reference and _tail_audio_allowed(graph, node_id),
                fraction=tail_fraction,
                exact_tail=continuity_reference,
            )
            if (tail_asset_ids or continuity_reference) and not first_frame_url:
                row.status = "failed"
                row.error = "上一镜尾帧缺失或画面为空，请检查接戏视频，或断开接戏后指定首帧"
                continue
            if continuity_reference:
                # Ref2VA uploads the direct asset images first, then this numbered anchor.
                reference_image_urls = [first_frame_url]
                first_frame_url = None
            direct_audio = None
            if voices:
                # SQL IN 不保序，不能把第二个人的声音补到缺失的第一槽。
                audio_by_id = await _voice_sample_urls(session, user.id, direct_audio_asset_ids)
                for source, actor in voices:
                    url = next((audio_by_id[key] for key in row_by_node[source].asset_ids or [] if audio_by_id.get(key)), None)
                    if not url:
                        row.status = "failed"
                        row.error = f"「{actor}」的人声样本缺失，请检查参考音频。"
                        break
                    ref_audio_urls.append(url)
                if row.status == "failed":
                    continue
                for key in ("song_audio_url", "song_audio_start_seconds", "lyrics", "music_style",
                            "ref_audio_seconds", "ref_audio_start_seconds"):
                    params.pop(key, None)
                params.update(
                    canvas_voice_actors=[actor for _, actor in voices],
                    audio_mode="dialogue" if any(line.kind == "dialogue" for line in cues) else "voiceover",
                    generate_audio=True,
                )
            elif audio_parent_nodes:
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
                        *_all_ancestor_prompts(str(parent["id"]), nodes, parents),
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
                            *_all_ancestor_prompts(str(image_node["id"]), nodes, parents),
                            str((image_node.get("data") or {}).get("prompt") or ""),
                        ]
                    )
                )
                for image_node in image_parents
            )
            image_role = _video_image_role(
                parent_types,
                has_tail_frame=bool(first_frame_url),
                has_reference_edge=continuity_reference or any(
                    edge.get("target") == node_id and edge.get("role") == "reference"
                    for edge in graph.get("edges") or []
                ),
                has_reference_sheet=has_reference_sheet,
                configured=params.get("image_role")
                or ("reference_image" if cut else None),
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
        }
        if node_type == "video_generation":
            # 旧节点参数不能盖过当前连线，也不能把已经移除的帧重新带进任务。
            payload.update(first_frame_url=first_frame_url, last_frame_url=last_frame_url, image_role=image_role)
            # 先按资产 ID 记录素材名，等接口或工作流排好首帧与接戏图后再确定编号。
            labels = {}
            for parent in node_parents:
                card = nodes[parent].get("data") or {}
                kind = card.get("production_role") or card.get("asset_kind")
                if kind not in {"character", "scene", "prop"}:
                    continue
                name = str(card.get("label") or "").strip()
                if card.get("production_role"):
                    name = name.split(" · ", 1)[-1].strip()
                for asset_id in row_by_node[parent].asset_ids or []:
                    if name and asset_id in ref_ids:
                        labels[asset_id] = name
            payload["canvas_reference_labels"] = labels
            if _uses_comfy_engine(node_type, data) or chenyu.is_target(payload.get("model_str")):
                payload["canvas_manual_first_frame"] = "first_frame" in frames
                text_model = (getattr(project, "config_json", None) or {}).get("text_model")
                if str(text_model).partition(":")[0] in linked_models.PROVIDERS:
                    payload["canvas_text_model"] = text_model
            params = {key: value for key, value in params.items() if key not in payload}
        payload.update(params)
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
        self._next_run: str | None = None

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

    async def _tick(self) -> None:
        from app.db import session_scope
        from app.services.tasks.error_text import is_db_busy

        # 先只取 ID，长视频还在等待上游时也要让排在后面的项目得到调度。
        async with session_scope() as session:
            run_ids = (await session.execute(
                select(CanvasRun.id).where(CanvasRun.status.in_(["pending", "running"]))
                .order_by(CanvasRun.created_at, CanvasRun.id)
            )).scalars().all()
        live = set(run_ids)
        for key in self._run_errors.keys() - live:
            self._run_errors.pop(key)
        if self._next_run in live:
            start = run_ids.index(self._next_run)
            run_ids = run_ids[start:] + run_ids[:start]
        self._next_run = run_ids[20] if len(run_ids) > 20 else None

        for run_id in run_ids[:20]:
            try:
                # 每个画布用独立事务。保存点内重新读取状态，避免覆盖并发的取消操作。
                async with session_scope() as session, session.begin_nested():
                    run = await session.get(CanvasRun, run_id)
                    if run is not None:
                        await refresh_run(session, run)
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001
                if is_db_busy(exc):
                    logger.debug("画布 %s 遇到数据库写入冲突，下一轮重读", run_id)
                    self._run_errors.pop(run_id, None)
                    continue
                logger.exception("画布运行 %s 调度出错", run_id)
                count, first = self._run_errors.get(run_id, (0, loop_time()))
                self._run_errors[run_id] = (count + 1, first)
                if count + 1 < RUN_ERROR_LIMIT or loop_time() - first < RUN_ERROR_GRACE_SEC:
                    continue
                # 数据库异常可能带 SQL 和整份参数，不能写进用户可见的任务错误。
                reason = "数据库操作失败" if isinstance(exc, SQLAlchemyError) else str(exc) or type(exc).__name__
                try:
                    async with session_scope() as session:
                        await fail_broken_run(session, run_id, reason)
                except SQLAlchemyError:
                    logger.exception("画布 %s 暂未写入失败状态，下一轮重试", run_id)
                    continue
            self._run_errors.pop(run_id, None)

    async def _loop(self) -> None:
        while not self._stopping:
            try:
                await self._tick()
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
