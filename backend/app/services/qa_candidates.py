"""质检候选规则池：把反复出现的出片质检问题聚合起来，人工确认后才进系统提示词。

背景：质检不过就自动改系统级提示词，会把「这一次模型抽风」也当全局规则，
污染所有同题材项目。这里改成两段式：

    质检打回 → 记进候选池（累计命中次数 / 来源项目） → 管理员在后台采纳 → 才进内置提示词

采纳只动对应题材和阶段的内置正文，
并记下追加的原文；撤销按尾串精确回退，不碰模板里的其它改动。
"""

from __future__ import annotations

import re

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models.base import utcnow
from app.models.project import PROJECT_TYPE_LABELS, QaRuleCandidate
from app.services.prompt_templates import (
    BUILTIN_STAGES,
    STAGE_CLIP,
    STAGE_SHOTS,
    load_builtin_row,
    reset_builtin_body,
    save_builtin_body,
)

# 规则原文长度上限，防把池子与提示词撑大
RULE_MAX = 200
# 候选类型：issue = 质检打回的问题（要规避）；good = 用户标记满意的有效做法（要沿用）
KIND_ISSUE = "issue"
KIND_GOOD = "good"
KINDS = (KIND_ISSUE, KIND_GOOD)
# 来源项目最多留几个（够看清影响面就行）
PROJECT_IDS_MAX = 20

_PUNCT = re.compile(r"[\s，。；、,.;:：！!？?“”\"'（）()【】\[\]〈〉《》—–\-…·]+")


class QaCandidateError(ValueError):
    """候选规则操作失败（不存在 / 状态不对 / 模板已改动）。"""


def normalize_rule(text: str) -> str:
    """归一化：去空白与标点、统一小写，用来判「同一条问题又出现了」。"""
    return _PUNCT.sub("", (text or "").strip()).lower()[:RULE_MAX]


def adopt_block(rule_text: str, kind: str = KIND_ISSUE, stage: str = STAGE_CLIP) -> str:
    """采纳时追加进系统提示词的正文块。"""
    when = {STAGE_SHOTS: "拆分镜头时", STAGE_CLIP: "生成片段提示词时"}.get(stage, "生成时")
    text = re.sub(r"\s+", " ", (rule_text or "").strip()).strip("；;，,。 ")
    if kind == KIND_GOOD:
        return (
            "\n\n【同类题材已验证有效做法】"
            + text
            + f"。{when}沿用这条已验证有效的做法；其余要求与正文一致。"
        )
    return (
        "\n\n【质检高频问题｜已确认规避】"
        + text
        + f"。{when}必须规避上述问题；其余要求与正文一致。"
    )


def strip_adopted(body: str, adopted_text: str) -> str | None:
    """撤销用：只有采纳的那段仍在正文末尾（中间没再改）才返回新正文，否则 None。"""
    if not adopted_text or not (body or "").endswith(adopted_text):
        return None
    return body[: -len(adopted_text)]


def candidate_out(row: QaRuleCandidate) -> dict:
    return {
        "id": row.id,
        "project_type": row.project_type,
        "project_type_label": PROJECT_TYPE_LABELS.get(
            row.project_type, row.project_type
        ),
        "stage": row.stage,
        "rule_text": row.rule_text,
        "kind": row.kind or KIND_ISSUE,
        "hits": int(row.hits or 0),
        "projects": len(row.project_ids or []),
        "status": row.status,
        "adopted_at": row.adopted_at.isoformat() if row.adopted_at else None,
        "updated_at": row.updated_at.isoformat() if row.updated_at else None,
    }


async def record_candidate(
    session: AsyncSession,
    *,
    project_type: str,
    stage: str = STAGE_CLIP,
    note: str,
    project_id: str | None = None,
    kind: str = KIND_ISSUE,
) -> QaRuleCandidate | None:
    """把一条候选记进池子：同一条（题材 + 阶段 + 类型 + 归一化文本）累计命中次数。"""
    rule = re.sub(r"\s+", " ", (note or "").strip()).strip("；;，,。 ")
    key = normalize_rule(rule)
    if not key or not project_type:
        return None
    if stage not in BUILTIN_STAGES:
        stage = STAGE_CLIP
    if kind not in KINDS:
        kind = KIND_ISSUE

    row = (
        await session.execute(
            select(QaRuleCandidate).where(
                QaRuleCandidate.project_type == project_type,
                QaRuleCandidate.stage == stage,
                QaRuleCandidate.kind == kind,
                QaRuleCandidate.norm_key == key,
            )
        )
    ).scalars().first()

    if row is None:
        row = QaRuleCandidate(
            project_type=project_type,
            stage=stage,
            kind=kind,
            rule_text=rule[:RULE_MAX],
            norm_key=key,
            hits=1,
            project_ids=[project_id] if project_id else [],
            status="pending",
        )
        session.add(row)
    else:
        row.hits = (row.hits or 0) + 1
        ids = list(row.project_ids or [])
        if project_id and project_id not in ids:
            ids.append(project_id)
        row.project_ids = ids[-PROJECT_IDS_MAX:]
        # 之前被丢弃、现在又反复出现 → 重新摆回待处理；已采纳的保持采纳
        if row.status == "dismissed":
            row.status = "pending"
    await session.flush()
    return row


async def list_candidates(
    session: AsyncSession,
    *,
    status: str | None = None,
    project_type: str | None = None,
    limit: int = 200,
) -> list[dict]:
    stmt = select(QaRuleCandidate).order_by(
        QaRuleCandidate.hits.desc(), QaRuleCandidate.updated_at.desc()
    )
    if status:
        stmt = stmt.where(QaRuleCandidate.status == status)
    if project_type:
        stmt = stmt.where(QaRuleCandidate.project_type == project_type)
    rows = (await session.execute(stmt.limit(limit))).scalars().all()
    return [candidate_out(r) for r in rows]


async def status_counts(session: AsyncSession) -> dict[str, int]:
    rows = (
        await session.execute(
            select(QaRuleCandidate.status, func.count()).group_by(
                QaRuleCandidate.status
            )
        )
    ).all()
    out = {"pending": 0, "adopted": 0, "dismissed": 0}
    for key, count in rows:
        out[str(key or "pending")] = int(count)
    return out


async def _load(session: AsyncSession, candidate_id: str) -> QaRuleCandidate:
    row = await session.get(QaRuleCandidate, candidate_id)
    if row is None:
        raise QaCandidateError("候选规则不存在")
    return row


async def adopt_candidate(session: AsyncSession, candidate_id: str) -> dict:
    """采纳：把规则追加进该题材该阶段的内置提示词正文。"""
    from app.services.prompt_packs import default_system_prompt

    row = await _load(session, candidate_id)
    if row.status == "adopted":
        raise QaCandidateError("这条规则已经采纳过了")

    stage = row.stage if row.stage in BUILTIN_STAGES else STAGE_CLIP
    tmpl = await load_builtin_row(session, project_type=row.project_type, stage=stage)
    current = (tmpl.body or "").strip() if tmpl is not None else ""
    if not current:
        current = default_system_prompt(row.project_type, stage).strip()

    block = adopt_block(row.rule_text, row.kind or KIND_ISSUE, stage=stage)
    if block.strip() in current:
        # 正文里已经有这条了（多半是手动写进去的）：只标状态，不重复追加
        row.status = "adopted"
        row.adopted_text = None
        row.adopted_at = utcnow()
        await session.flush()
        return candidate_out(row)

    await save_builtin_body(
        session,
        project_type=row.project_type,
        stage=stage,
        body=current + block,
        customized=True,
    )
    row.status = "adopted"
    row.adopted_text = block
    row.adopted_at = utcnow()
    await session.flush()
    return candidate_out(row)


async def dismiss_candidate(session: AsyncSession, candidate_id: str) -> dict:
    row = await _load(session, candidate_id)
    row.status = "dismissed"
    await session.flush()
    return candidate_out(row)


async def undo_candidate(session: AsyncSession, candidate_id: str) -> dict:
    """撤销采纳：从模板尾部精确回退这段，回到待处理。"""
    from app.services.prompt_packs import default_system_prompt

    row = await _load(session, candidate_id)
    if row.status != "adopted" or not row.adopted_text:
        raise QaCandidateError("这条规则不是由采纳写进去的，无法自动撤销")

    stage = row.stage if row.stage in BUILTIN_STAGES else STAGE_CLIP
    tmpl = await load_builtin_row(session, project_type=row.project_type, stage=stage)
    body = (tmpl.body or "") if tmpl is not None else ""
    stripped = strip_adopted(body, row.adopted_text)
    if stripped is None:
        raise QaCandidateError(
            "模板在采纳之后又被改过，自动撤销可能覆盖新改动；"
            "请在模板编辑器里手动删掉那一段"
        )

    if stripped.strip() == default_system_prompt(row.project_type, stage).strip():
        await reset_builtin_body(session, project_type=row.project_type, stage=stage)
    else:
        await save_builtin_body(
            session,
            project_type=row.project_type,
            stage=stage,
            body=stripped,
            customized=True,
        )
    row.status = "pending"
    row.adopted_text = None
    row.adopted_at = None
    await session.flush()
    return candidate_out(row)
