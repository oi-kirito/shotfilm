"""按项目维度取提示词模板。

模板表见 `models/project.py` 的 `PromptTemplate`，索引键是
`(project_type, style, stage[, duration])`。风格取不到精确行时回退到通配 `*`
—— 工具包里分镜阶段的模板就是不分风格的（六个题材的分镜都是 `*`）。

**设计约定（2026-10-08 用户选 A 方案）**：模板是**前置指导层**，不是替换。
库里没配就返回 None，调用方维持原有的硬编码提示词，行为完全不变。
"""

from __future__ import annotations

import hashlib

from sqlalchemy import or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models.project import PromptTemplate

# 提示词模板的三个阶段，与 PROMPT_STAGES 一致
STAGE_SCRIPT = "script"
STAGE_ASSETS = "assets"
STAGE_STORYBOARD = "storyboard"

# 内置层的三个阶段：剧本分析 / 拆镜 / 片段提示词
STAGE_SHOTS = "shots"
STAGE_CLIP = "clip"
BUILTIN_STAGES = (STAGE_SCRIPT, STAGE_ASSETS, STAGE_SHOTS, STAGE_CLIP, "h3")

# 内置层标记：同一张表里区分「正文」和「前置覆盖」
BUILTIN_SCOPE = "builtin"

# 代码内置提示词的版本号。发布新版时改这里，启动时会安全刷新未改造的库行。
PROMPT_PACK_REVISION = "2026-11-10.1"

# 无版本元数据时代的官方默认正文哈希。只在首次迁移时用来区分
# 「官方旧稿」和「管理员改过的稿」，避免自动同步覆盖自定义内容。
LEGACY_BUILTIN_HASHES: dict[tuple[str, str], set[str]] = {
    ("shots", "chuantong_xuanhuan"): {
        "1a39ac29d6cd78541e2dd5dc2fb5b1c3",
        "b39efd93437b4a2793245cd5e7bf9f10",
    },
    ("shots", "dushi_yanqing"): {
        "edec35853d7582a35944ed483a9d954d",
        "bd0cee884380e28de53f7705bd201221",
    },
    ("shots", "guzhuang_chuanyue"): {
        "c9d79f4d4f7cdd5de0e13ececf8a19a0",
        "d258663fd2fbfd7071d5e85f78075229",
    },
    ("shots", "lishi_gudai"): {
        "a3e6968d569dfce559e45e658bc7f49e",
        "3c1063c7bb29a27a40d7390aa231a8b6",
    },
    ("shots", "nongcun_xiangtu"): {
        "88440bfa9bef89a8d9e5eda44746ccf1",
        "2009a45f98be092cd80e11f3f792c071",
    },
    ("shots", "shenmo_xiuxian"): {
        "012f9cbabcb6cdacd4156f08ab313a4e",
        "c23d31ad7aecd8148e03bc8701570038",
    },
    ("clip", "chuantong_xuanhuan"): {
        "2df5555afc61e31e0aaac847bff39370",
        "aa7f7971a63614ad0bc3be0b9f5f6f3a",
    },
    ("clip", "dushi_yanqing"): {
        "53a08debdcaa001cad7e48c80042a8fd",
        "0142075fa6f9aaded4fda8173cf06f04",
    },
    ("clip", "guzhuang_chuanyue"): {
        "ee3c7825fa88d286ec29461f5c4ab9ab",
        "f473e5e3911587cc8c8eda1288ad18e3",
    },
    ("clip", "lishi_gudai"): {
        "7e4d4434b12fd1872272bb5ef49f5c12",
        "a5bf5b3137088f9f1416657216686fda",
    },
    ("clip", "nongcun_xiangtu"): {
        "1436d51014171a3ad72ef54a44a93b47",
        "98cb18efeb5eda30d0ca1cef916cefa8",
    },
    ("clip", "shenmo_xiuxian"): {
        "50248284bda7224dd1159cc427ba8dcd",
        "841ce9215a955bc9ef877a8b34c522d6",
    },
}


async def lookup_prompt_template(
    session: AsyncSession,
    *,
    project_type: str,
    stage: str,
    style: str | None = None,
    duration: int | None = None,
) -> str | None:
    """取启用中的模板正文；没有匹配的返回 None。

    匹配优先级（先精确后通配）：
      1. 精确风格 + 精确时长
      2. 通配风格 `*` + 精确时长
      3. 精确风格 + 时长为空的行
      4. 通配风格 `*` + 时长为空的行
    """
    rows = (
        await session.execute(
            select(PromptTemplate).where(
                PromptTemplate.project_type == project_type,
                PromptTemplate.stage == stage,
                PromptTemplate.enabled.is_(True),
                # 内置层（scope="builtin"）是正文，不算前置覆盖
                or_(
                    PromptTemplate.scope.is_(None),
                    PromptTemplate.scope != BUILTIN_SCOPE,
                ),
            )
        )
    ).scalars().all()
    if not rows:
        return None

    styles = [style, "*"] if style else ["*"]
    durations = [duration, None] if duration else [None]

    for want_style in styles:
        for want_dur in durations:
            for row in rows:
                if row.style == want_style and row.duration == want_dur:
                    return row.body or None
    return None


async def load_builtin_row(
    session: AsyncSession, *, project_type: str, stage: str
) -> PromptTemplate | None:
    """取该题材该阶段的内置行。"""
    if stage not in BUILTIN_STAGES:
        return None
    return (
        await session.execute(
            select(PromptTemplate).where(
                PromptTemplate.project_type == project_type,
                PromptTemplate.stage == stage,
                PromptTemplate.scope == BUILTIN_SCOPE,
            )
        )
    ).scalars().first()


def _body_hash(body: str) -> str:
    return hashlib.md5((body or "").encode("utf-8")).hexdigest()


def refresh_builtin_row(row, *, project_type: str, stage: str) -> bool:
    """把未改造的官方内置行刷到当前代码版本；返回正文是否被更新。"""
    from app.services.prompt_packs import default_system_prompt

    if getattr(row, "builtin_customized", False):
        return False

    current = default_system_prompt(project_type, stage)
    current_hash = _body_hash(current)
    body = row.body or ""
    body_hash = _body_hash(body)
    if body_hash == current_hash:
        row.builtin_revision = PROMPT_PACK_REVISION
        row.builtin_hash = current_hash
        row.builtin_customized = False
        return False

    baseline = getattr(row, "builtin_hash", None)
    if baseline:
        # 上次官方同步之后又被改过：按自定义内容保留。
        if body_hash != baseline:
            row.builtin_customized = True
            return False
    elif body_hash not in LEGACY_BUILTIN_HASHES.get((stage, project_type), set()):
        # 无版本元数据的旧库：认不出是官方稿就按管理员改稿处理。
        row.builtin_customized = True
        return False

    row.body = current
    row.builtin_revision = PROMPT_PACK_REVISION
    row.builtin_hash = current_hash
    row.builtin_customized = False
    return True


async def save_builtin_body(
    session: AsyncSession,
    *,
    project_type: str,
    stage: str,
    body: str,
    customized: bool = False,
) -> PromptTemplate:
    """把内置正文写进库（没有就建）。customized=True 表示后台手工覆盖。"""
    row = await load_builtin_row(session, project_type=project_type, stage=stage)
    if row is None:
        row = PromptTemplate(
            project_type=project_type,
            stage=stage,
            scope=BUILTIN_SCOPE,
            style="*",
            duration=None,
            title=stage,
            body=body,
            enabled=True,
        )
        session.add(row)
    else:
        row.body = body
        row.enabled = True
    if customized:
        row.builtin_customized = True
    else:
        row.builtin_revision = PROMPT_PACK_REVISION
        row.builtin_hash = _body_hash(body)
        row.builtin_customized = False
    await session.flush()
    return row


async def reset_builtin_body(
    session: AsyncSession, *, project_type: str, stage: str
) -> PromptTemplate:
    """把该行正文恢复成代码默认（缺行就补一条）。"""
    from app.services.prompt_packs import default_system_prompt

    return await save_builtin_body(
        session,
        project_type=project_type,
        stage=stage,
        body=default_system_prompt(project_type, stage),
    )


async def ensure_builtin_rows_for_type(
    session: AsyncSession, project_type: str
) -> int:
    """给一个题材补三阶段默认正文，只插缺的。"""
    from app.services.prompt_packs import default_system_prompt

    existing = {
        r.stage
        for r in (
            await session.execute(
                select(PromptTemplate).where(
                    PromptTemplate.scope == BUILTIN_SCOPE,
                    PromptTemplate.project_type == project_type,
                )
            )
        ).scalars().all()
    }
    created = 0
    for stage in BUILTIN_STAGES:
        if stage in existing:
            continue
        await save_builtin_body(
            session,
            project_type=project_type,
            stage=stage,
            body=default_system_prompt(project_type, stage),
        )
        created += 1
    return created


async def ensure_builtin_rows(session: AsyncSession) -> int:
    """启动时补齐：先保证题材落库，再给每个题材补三阶段默认正文。

    只插缺的，不动改过的正文。返回新插入的提示词条数。
    """
    from app.services.project_types import (
        ensure_builtin_project_types,
        list_project_types,
    )

    await ensure_builtin_project_types(session)
    types = await list_project_types(session, include_disabled=True)
    return sum(
        [await ensure_builtin_rows_for_type(session, r.key) for r in types]
    )


async def sync_builtin_rows(session: AsyncSession) -> int:
    """把未改造的官方内置行刷到当前代码版本；自定义行保留。"""
    from app.services.project_types import list_project_types

    updated = 0
    for project_type in await list_project_types(session, include_disabled=True):
        for stage in BUILTIN_STAGES:
            row = await load_builtin_row(
                session, project_type=project_type.key, stage=stage
            )
            if row is not None and refresh_builtin_row(
                row, project_type=project_type.key, stage=stage
            ):
                updated += 1
    await session.flush()
    return updated


async def resolve_system_prompt(
    session: AsyncSession,
    *,
    project_type: str,
    stage: str,
    base: str,
    style: str | None = None,
    duration: int | None = None,
    guide_stage: str | None = None,
) -> str:
    """生成时真正下发的 system 提示词：覆盖层（可选前缀）+ 内置正文。"""
    from app.services.prompt_packs import build_system_prompt

    row = await load_builtin_row(session, project_type=project_type, stage=stage)
    if row is not None and row.enabled and (row.body or "").strip():
        core = row.body.strip()
    else:
        # 行被删或被停用时不至于没提示词
        core = build_system_prompt(base, project_type=project_type, stage=stage)

    guide = await lookup_prompt_template(
        session,
        project_type=project_type,
        stage=guide_stage or stage,
        style=style,
        duration=duration,
    )
    resolved = f"{guide}\n\n---\n\n{core}" if guide else core
    if stage == STAGE_CLIP:
        from app.services.clip_prompt import CLIP_QUALITY_RULES

        if CLIP_QUALITY_RULES.strip() not in resolved:
            resolved += "\n\n" + CLIP_QUALITY_RULES.strip()
    return resolved
