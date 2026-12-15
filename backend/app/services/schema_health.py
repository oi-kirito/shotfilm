"""启动补列（PostgreSQL）和只读的表结构自检（11-25 打磨 3）。

为什么拆出来：
- 以前 PostgreSQL 的 SCHEMA_PATCHES 在**同一个事务**里逐条执行。中间任何一条失败（锁超时、类型冲突），
  PostgreSQL 会把整个事务标成 aborted，后面每一条都报 “current transaction is aborted”，只留下一串
  「schema patch 跳过」日志，新列（例如 project_assets.aliases）一列都补不上。
  现在每条语句单独一个事务：一条失败只影响它自己，失败原因写进日志，下次启动会再试一次（语句本身是幂等的）。
- 自检只读：用 SQLAlchemy inspector 查列是否存在，不写库、不改结构。启动日志里能直接看到关键列在不在，
  不用再登服务器手查 information_schema。
"""

from __future__ import annotations

import logging
import re
from typing import Iterable, Sequence

from sqlalchemy import inspect, text

logger = logging.getLogger(__name__)

# 一定要在的列：缺了相关功能会直接 500（自检时单独点名）
KEY_COLUMNS: tuple[tuple[str, str], ...] = (
    ("project_assets", "aliases"),
    ("task_runs", "worker_name"),
    ("project_canvases", "graph_json"),
    ("project_canvases", "revision"),
    ("assets", "library_visible"),
)

_ADD_COLUMN = re.compile(
    r"ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?\"?(\w+)\"?\s+ADD\s+COLUMN\s+(?:IF\s+NOT\s+EXISTS\s+)?\"?(\w+)\"?",
    re.IGNORECASE,
)


def patched_columns(patches: Iterable[str]) -> list[tuple[str, str]]:
    """从补列语句里解析出 (表, 列)，按出现顺序去重。只认 ALTER TABLE … ADD COLUMN。"""
    seen: dict[tuple[str, str], None] = {}
    for ddl in patches:
        match = _ADD_COLUMN.search(str(ddl or ""))
        if match:
            seen[(match.group(1).lower(), match.group(2).lower())] = None
    return list(seen)


async def apply_postgres_patches(engine, patches: Sequence[str]) -> dict:
    """逐条执行补列语句，每条单独一个事务。一条失败不影响后面的；失败打 warning 日志。

    返回 {"applied": 成功条数, "failed": [失败的语句]}（日志 / 测试用）。
    """
    applied = 0
    failed: list[str] = []
    for ddl in patches:
        try:
            async with engine.begin() as conn:
                await conn.execute(text(ddl))
            applied += 1
        except Exception as exc:  # noqa: BLE001 —— 补列失败不该挡住启动，也不该连累后面的语句
            failed.append(ddl)
            logger.warning("schema patch 失败（只影响这一条，后面的照常执行；下次启动会再试）：%s（%s）", ddl, exc)
    if failed:
        logger.warning("schema patch：%s 条成功，%s 条失败（见上面的日志）", applied, len(failed))
    else:
        logger.info("schema patch：%s 条全部执行完", applied)
    return {"applied": applied, "failed": failed}


def _model_columns() -> set[tuple[str, str]] | None:
    """模型里声明过的 (表, 列)。补列语句里有、模型里早就删掉的列没人查，自检时不报。"""
    try:
        from app import models  # noqa: F401  —— 保证所有模型都注册进 metadata
        from app.models.base import Base
    except Exception:  # noqa: BLE001
        return None
    return {
        (table.name.lower(), column.name.lower())
        for table in Base.metadata.sorted_tables
        for column in table.columns
    }


def wanted_columns(patches: Iterable[str], model_columns: set[tuple[str, str]] | None = None) -> list[tuple[str, str]]:
    """要检查的列：关键列 + 补列语句里加过、模型里也还在用的列。"""
    extra = patched_columns(patches)
    if model_columns is not None:
        extra = [item for item in extra if item in model_columns]
    return list(dict.fromkeys([*KEY_COLUMNS, *extra]))


def _inspect_columns(sync_conn, wanted: Sequence[tuple[str, str]]) -> dict:
    """只读：查每张表现有的列。返回 {"missing": [...], "no_table": [...], "checked": n}。"""
    inspector = inspect(sync_conn)
    tables = {name.lower() for name in inspector.get_table_names()}
    columns: dict[str, set[str]] = {}
    missing: list[str] = []
    no_table: list[str] = []
    for table, column in wanted:
        if table not in tables:
            no_table.append(f"{table}.{column}")
            continue
        if table not in columns:
            columns[table] = {str(col["name"]).lower() for col in inspector.get_columns(table)}
        if column not in columns[table]:
            missing.append(f"{table}.{column}")
    return {"missing": missing, "no_table": no_table, "checked": len(wanted)}


def summarize(report: dict) -> tuple[int, str]:
    """把自检结果写成一行中文日志，返回 (日志级别, 文案)。纯函数，测试用。"""
    missing = list(report.get("missing") or [])
    no_table = list(report.get("no_table") or [])
    checked = int(report.get("checked") or 0)
    aliases = "project_assets.aliases"
    if aliases in missing or aliases in no_table:
        aliases_text = f"{aliases} 缺"
    else:
        aliases_text = f"{aliases} 在"
    if missing:
        return logging.ERROR, (
            f"表结构自检：查了 {checked} 列，缺 {len(missing)} 列：{', '.join(missing[:20])}"
            f"{' 等' if len(missing) > 20 else ''}（{aliases_text}）。用到这些列的功能会报错；"
            "先看上面「schema patch 失败」那几条日志的原因，处理后重启后端会自动再补"
        )
    tail = f"；另有 {len(no_table)} 列所在的表不存在：{', '.join(no_table[:10])}" if no_table else ""
    level = logging.WARNING if no_table else logging.INFO
    return level, f"表结构自检：查了 {checked} 列，关键列都在（{aliases_text}）{tail}"


async def check_schema_columns(engine, patches: Sequence[str]) -> dict:
    """只读自检：启动日志里打出关键列是否存在。不写库、不改结构。"""
    wanted = wanted_columns(patches, _model_columns())
    async with engine.connect() as conn:
        report = await conn.run_sync(_inspect_columns, wanted)
    level, message = summarize(report)
    logger.log(level, message)
    return report
