"""B3（11-25 打磨 4）：删渠道时连带删它的模型 + 清理「孤儿模型」。

孤儿模型 = 模型行上的 provider_key 指向一条已经不存在的渠道。以前删渠道只删渠道行，
模型行留在库里：列表里藏起来了（`model_availability` 返回不下发），但默认位、引用都还挂着，
越积越多，用户也看不到。

规则（两处共用）：
- **被引用的只提示、不删**：项目设置（config_json）、项目画布 / 旧画布节点、进行中的任务 payload
  里出现了这个模型的 model_str（`渠道:上游模型名`），就保留。重新添加同名渠道后这些模型会自动回来，
  项目不用重新选。
- **没有可用渠道、但 .env 配了 ARK_API_KEY** 时，指向已删渠道的模型其实还在靠 .env 跑
  （见 `model_availability` 的例外），这时孤儿一律不删。
- **删之前先把要删的行整行导出成 JSON 备份**，写不出备份就一行都不删。
  备份目录：网页 / 开发机是 `backend/data/backups/`，桌面安装包是数据目录（static 的上一级）下的 `backups/`。
  目录里会放一个只含 `*` 的 .gitignore，备份不会被推到 Gitee。
"""

from __future__ import annotations

import json
import logging
import os
from datetime import date, datetime, timezone
from pathlib import Path
from typing import Any, Iterable

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import CanvasDocument, ModelEntry, ModelProvider, Project, ProjectCanvas, TaskRun
from app.models.task import ACTIVE_STATUSES

logger = logging.getLogger(__name__)

SCENE_LABELS = {
    "text_generation": "文本生成",
    "image_generation": "图像生成",
    "video_generation": "视频生成",
    "audio_generation": "音频生成",
}

# JSON 里找引用时最多往下钻几层（画布节点 data.params 之类一般 4–6 层）
MAX_SCAN_DEPTH = 16
# 每个模型最多列几处引用，够用户判断就行
MAX_REFS_PER_MODEL = 5

ENV_FALLBACK_REASON = "现在没有可用渠道，这些模型正靠 .env 里的 ARK_API_KEY 在用，先不删"


# ------------------------------------------------------------------ 引用扫描（纯函数）


def find_strings(value: Any, wanted: set[str], found: set[str] | None = None, depth: int = 0) -> set[str]:
    """在任意 JSON 里找出现过的 wanted 字符串（只认整值相等，不做子串匹配）。"""
    found = set() if found is None else found
    if not wanted or depth > MAX_SCAN_DEPTH:
        return found
    if isinstance(value, str):
        text = value.strip()
        if text in wanted:
            found.add(text)
    elif isinstance(value, dict):
        for item in value.values():
            find_strings(item, wanted, found, depth + 1)
    elif isinstance(value, (list, tuple)):
        for item in value:
            find_strings(item, wanted, found, depth + 1)
    return found


def add_refs(refs: dict[str, list[str]], found: Iterable[str], label: str) -> None:
    for key in found:
        bucket = refs.setdefault(key, [])
        if label not in bucket and len(bucket) < MAX_REFS_PER_MODEL:
            bucket.append(label)


def _title(text: Any, fallback: str = "未命名项目") -> str:
    value = str(text or "").strip() or fallback
    return value if len(value) <= 24 else value[:23] + "…"


async def model_references(session: AsyncSession, model_strs: Iterable[str]) -> dict[str, list[str]]:
    """model_str → 引用它的地方（中文描述，最多 5 条）。没被引用的不在结果里。只读。"""
    wanted = {s for s in model_strs if s}
    refs: dict[str, list[str]] = {}
    if not wanted:
        return refs

    titles: dict[str, str] = {}
    for pid, title, config in (
        await session.execute(select(Project.id, Project.title, Project.config_json))
    ).all():
        titles[pid] = _title(title)
        add_refs(refs, find_strings(config or {}, wanted), f"项目「{titles[pid]}」的设置")

    for pid, graph in (
        await session.execute(select(ProjectCanvas.project_id, ProjectCanvas.graph_json))
    ).all():
        add_refs(refs, find_strings(graph or {}, wanted), f"项目「{titles.get(pid, '已删除的项目')}」的画布")

    for (graph,) in (await session.execute(select(CanvasDocument.graph_json))).all():
        add_refs(refs, find_strings(graph or {}, wanted), "旧版画布")

    for task_id, task_type, payload in (
        await session.execute(
            select(TaskRun.id, TaskRun.task_type, TaskRun.payload).where(
                TaskRun.status.in_(ACTIVE_STATUSES)
            )
        )
    ).all():
        add_refs(refs, find_strings(payload or {}, wanted), f"进行中的任务（{task_type}）")
    return refs


# ------------------------------------------------------------------ 计划（只读）


def entry_item(row: Any, refs: dict[str, list[str]], *, protect_reason: str = "") -> dict:
    model_str = f"{row.provider_key}:{row.upstream_model}"
    used_by = list(refs.get(model_str) or [])
    reason = protect_reason or (f"正被{used_by[0]}等使用" if len(used_by) > 1 else f"正被{used_by[0]}使用" if used_by else "")
    return {
        "id": row.id,
        "provider_key": row.provider_key,
        "scene": row.scene,
        "scene_label": SCENE_LABELS.get(row.scene, row.scene),
        "name": row.display_name or row.upstream_model,
        "upstream_model": row.upstream_model,
        "model_str": model_str,
        "enabled": bool(row.enabled),
        "is_default": bool(row.is_default),
        "used_by": used_by,
        "deletable": not reason,
        "keep_reason": reason,
    }


def split_plan(items: list[dict]) -> dict:
    delete = [i for i in items if i["deletable"]]
    keep = [i for i in items if not i["deletable"]]
    return {
        "items": items,
        "delete_count": len(delete),
        "keep_count": len(keep),
        "delete_ids": [i["id"] for i in delete],
    }


def is_orphan(provider_key: Any, known_keys: set[str]) -> bool:
    key = str(provider_key or "").strip()
    return bool(key) and key not in known_keys


async def provider_delete_plan(session: AsyncSession, key: str) -> dict:
    """删渠道前的预览：这条渠道下有哪些模型，哪些会一起删、哪些因为被引用先留着。只读。"""
    rows = list(
        (
            await session.execute(
                select(ModelEntry)
                .where(ModelEntry.provider_key == key)
                .order_by(ModelEntry.scene.asc(), ModelEntry.sort_order.asc())
            )
        ).scalars().all()
    )
    refs = await model_references(session, [f"{r.provider_key}:{r.upstream_model}" for r in rows])
    plan = split_plan([entry_item(r, refs) for r in rows])
    plan["provider_key"] = key
    plan["total"] = len(rows)
    plan["_rows"] = rows
    return plan


async def orphan_plan(session: AsyncSession, *, env_fallback: bool) -> dict:
    """孤儿模型预览。只读。env_fallback=True（没有可用渠道但 .env 有 Key）时全部保留。"""
    known = set((await session.execute(select(ModelProvider.key))).scalars().all())
    rows = [
        r
        for r in (
            await session.execute(
                select(ModelEntry).order_by(
                    ModelEntry.provider_key.asc(), ModelEntry.scene.asc(), ModelEntry.sort_order.asc()
                )
            )
        ).scalars().all()
        if is_orphan(r.provider_key, known)
    ]
    refs = await model_references(session, [f"{r.provider_key}:{r.upstream_model}" for r in rows])
    reason = ENV_FALLBACK_REASON if env_fallback else ""
    plan = split_plan([entry_item(r, refs, protect_reason=reason) for r in rows])
    plan["total"] = len(rows)
    plan["missing_providers"] = sorted({r.provider_key for r in rows})
    plan["env_fallback"] = env_fallback
    plan["_rows"] = rows
    return plan


def public_plan(plan: dict) -> dict:
    return {k: v for k, v in plan.items() if not k.startswith("_")}


# ------------------------------------------------------------------ 备份 + 删除


def backup_dir() -> Path:
    from app.config import BACKEND_DIR, get_settings

    settings = get_settings()
    if getattr(settings, "desktop_mode", False):
        return Path(settings.static_dir).resolve().parent / "backups"
    return BACKEND_DIR / "data" / "backups"


def _json_value(value: Any) -> Any:
    if isinstance(value, (datetime, date)):
        return value.isoformat()
    return value


def entry_snapshot(row: Any) -> dict:
    """整行导出（所有列），恢复时照着插回去就行。"""
    table = getattr(row, "__table__", None)
    names = [c.name for c in table.columns] if table is not None else [
        k for k in vars(row) if not k.startswith("_")
    ]
    return {name: _json_value(getattr(row, name, None)) for name in names}


def write_backup(rows: list[Any], *, reason: str, directory: Path | None = None, extra: dict | None = None) -> Path:
    """把要删的行写成 JSON。先写临时文件再改名，写不出来就抛 OSError（调用方据此不删）。"""
    folder = Path(directory) if directory is not None else backup_dir()
    folder.mkdir(parents=True, exist_ok=True)
    ignore = folder / ".gitignore"
    if not ignore.exists():
        try:
            ignore.write_text("*\n", encoding="utf-8")
        except OSError:
            logger.warning("备份目录写不了 .gitignore：%s", folder)
    stamp = datetime.now(timezone.utc).astimezone().strftime("%Y%m%d-%H%M%S")
    safe_reason = "".join(c if c.isalnum() or c in "-_" else "_" for c in reason)[:40] or "cleanup"
    path = folder / f"model_entries_{safe_reason}_{stamp}.json"
    n = 1
    while path.exists():
        n += 1
        path = folder / f"model_entries_{safe_reason}_{stamp}_{n}.json"
    doc = {
        "kind": "model_entries_backup",
        "reason": reason,
        "created_at": datetime.now(timezone.utc).isoformat(),
        "count": len(rows),
        "how_to_restore": "这是被删除的 model_entries 行（整行）。要恢复时按 rows 里的字段原样插回 model_entries 表。",
        **(extra or {}),
        "rows": [entry_snapshot(r) for r in rows],
    }
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(doc, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, path)
    return path


async def delete_with_backup(session: AsyncSession, rows: list[Any], *, reason: str, extra: dict | None = None) -> dict:
    """先备份再删；备份失败直接抛出，一行都不删。返回 {deleted, backup_file}。"""
    if not rows:
        return {"deleted": 0, "backup_file": None}
    path = write_backup(rows, reason=reason, extra=extra)
    for row in rows:
        await session.delete(row)
    await session.flush()
    logger.info("已删除 %d 条模型（%s），备份：%s", len(rows), reason, path)
    return {"deleted": len(rows), "backup_file": str(path)}
