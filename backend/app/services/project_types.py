"""题材（项目类型）落库。

内置六种启动时补齐；后台新增的题材也走同一张表。前端新建项目按
`enabled=True` 的题材出下拉，提示词管理页按全部题材展示（含停用）。
"""

from __future__ import annotations

import re
from uuid import uuid4

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models.project import PROJECT_TYPE_LABELS, PROJECT_TYPES, ProjectType

KEY_MAX = 32
KEY_RE = re.compile(r"^[a-z][a-z0-9_]*$")


def _builtin_rows() -> list[ProjectType]:
    return [
        ProjectType(
            key=key,
            label=PROJECT_TYPE_LABELS[key],
            sort_order=index,
            enabled=True,
            builtin=True,
        )
        for index, key in enumerate(PROJECT_TYPES)
    ]


async def ensure_builtin_project_types(session: AsyncSession) -> int:
    """补建内置题材行，只插缺的，不动后台改过的名称 / 启停状态。"""
    existing = {
        r.key
        for r in (await session.execute(select(ProjectType))).scalars().all()
    }
    created = 0
    for row in _builtin_rows():
        if row.key in existing:
            continue
        session.add(row)
        created += 1
    if created:
        await session.flush()
    return created


async def list_project_types(
    session: AsyncSession, *, include_disabled: bool = False
) -> list[ProjectType]:
    stmt = select(ProjectType).order_by(ProjectType.sort_order, ProjectType.key)
    if not include_disabled:
        stmt = stmt.where(ProjectType.enabled.is_(True))
    return list((await session.execute(stmt)).scalars().all())


async def first_enabled_key(session: AsyncSession) -> str | None:
    rows = await list_project_types(session)
    return rows[0].key if rows else (PROJECT_TYPES[0] if PROJECT_TYPES else None)


async def is_enabled_type(session: AsyncSession, key: str | None) -> bool:
    if not key:
        return False
    row = await session.get(ProjectType, key)
    if row is not None:
        return bool(row.enabled)
    # 兼容没跑过启动种子的测试 / 脚本环境
    return key in PROJECT_TYPES


async def create_project_type(
    session: AsyncSession, *, key: str, label: str
) -> ProjectType:
    raw_key = (key or "").strip().lower()
    raw_label = (label or "").strip()
    if not raw_label:
        raise ValueError("题材名称不能为空")
    if not raw_key:
        raw_key = f"ct_{uuid4().hex[:8]}"
    if not KEY_RE.match(raw_key):
        raise ValueError("题材标识只能用小写字母开头，包含小写字母、数字、下划线")
    if len(raw_key) > KEY_MAX:
        raise ValueError(f"题材标识最长 {KEY_MAX} 个字符")
    if await session.get(ProjectType, raw_key) is not None:
        raise ValueError("题材标识已存在")
    rows = await list_project_types(session, include_disabled=True)
    row = ProjectType(
        key=raw_key,
        label=raw_label[:64],
        sort_order=(rows[-1].sort_order + 1) if rows else 0,
        enabled=True,
        builtin=False,
    )
    session.add(row)
    await session.flush()
    return row


async def patch_project_type(
    session: AsyncSession,
    key: str,
    *,
    label: str | None = None,
    enabled: bool | None = None,
) -> ProjectType:
    row = await session.get(ProjectType, key)
    if row is None:
        raise ValueError("题材不存在")
    if label is not None:
        raw_label = label.strip()
        if not raw_label:
            raise ValueError("题材名称不能为空")
        row.label = raw_label[:64]
    if enabled is not None:
        row.enabled = enabled
    await session.flush()
    return row


def type_out(row: ProjectType) -> dict:
    return {
        "key": row.key,
        "label": row.label,
        "sort_order": row.sort_order,
        "enabled": bool(row.enabled),
        "builtin": bool(row.builtin),
        "updated_at": row.updated_at,
    }
