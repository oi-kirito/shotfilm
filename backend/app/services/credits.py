"""积分服务：余额、报价、预扣、结算、发放、过期。

对齐参考实现的 `/credits/balance` 返回形态（多钱包 + 最快到期提醒），
以及 `/credits/quote` 的「生成前先报价」流程。

扣费顺序：**先到期先扣**（按 grant.expires_at 升序），无到期时间的最后扣。
"""

import logging
from datetime import datetime, timedelta, timezone

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import get_settings
from app.models import CreditGrant, CreditHold, CreditLedger, CreditWallet
from app.models.credits import WALLET_TYPES

logger = logging.getLogger(__name__)


class InsufficientCredits(RuntimeError):
    def __init__(self, need: float, have: float) -> None:
        super().__init__(f"积分不足：需要 {need:.2f}，当前 {have:.2f}")
        self.need = need
        self.have = have


def _now() -> datetime:
    return datetime.now(timezone.utc)


async def _wallet(session: AsyncSession, user_id: str, wallet_type: str) -> CreditWallet:
    row = (
        await session.execute(
            select(CreditWallet).where(
                CreditWallet.user_id == user_id,
                CreditWallet.wallet_type == wallet_type,
            )
        )
    ).scalar_one_or_none()
    if row is None:
        row = CreditWallet(user_id=user_id, wallet_type=wallet_type, balance=0)
        session.add(row)
        await session.flush()
    return row


async def get_balance(session: AsyncSession, user_id: str) -> dict:
    """余额总览。返回形态与参考实现一致，前端可直接复用。"""
    rows = (
        await session.execute(
            select(CreditWallet).where(CreditWallet.user_id == user_id)
        )
    ).scalars().all()
    by_type = {wt: 0.0 for wt in WALLET_TYPES}
    for r in rows:
        by_type[r.wallet_type] = float(r.balance or 0)

    total = round(sum(by_type.values()), 2)

    # 最快到期的一笔未用完的发放
    soon = (
        await session.execute(
            select(CreditGrant)
            .where(
                CreditGrant.user_id == user_id,
                CreditGrant.remaining > 0,
                CreditGrant.expires_at.is_not(None),
                CreditGrant.expires_at > _now(),
            )
            .order_by(CreditGrant.expires_at.asc())
            .limit(1)
        )
    ).scalar_one_or_none()

    expiring_amount = 0.0
    expiring_at = None
    within_days = 0
    if soon and soon.expires_at:
        expiring_at = soon.expires_at
        within_days = max(0, (soon.expires_at - _now()).days)
        # 统计同一天到期的全部额度
        day_end = soon.expires_at + timedelta(days=1)
        agg = (
            await session.execute(
                select(func.coalesce(func.sum(CreditGrant.remaining), 0)).where(
                    CreditGrant.user_id == user_id,
                    CreditGrant.remaining > 0,
                    CreditGrant.expires_at >= soon.expires_at,
                    CreditGrant.expires_at < day_end,
                )
            )
        ).scalar_one()
        expiring_amount = float(agg or 0)

    return {
        "balance": total,
        "currency": "credits",
        "credit_pack": None,
        "credit_packs": [],
        "by_wallet_type": by_type,
        "expiring_soon_amount": round(expiring_amount, 2),
        "expiring_soon_at": expiring_at.isoformat() if expiring_at else None,
        "expiring_soon_within_days": within_days,
    }


# ---------------------------------------------------------------- 报价

def _price_for(scene: str, params: dict) -> float:
    """按场景与参数估价（积分）。"""
    s = get_settings()
    if scene == "image_generation":
        count = int(params.get("count") or 1)
        multiplier = float(params.get("price_multiplier") or 1.0)
        return round(s.price_image_per_shot * count * multiplier * s.quote_buffer, 2)
    if scene == "video_generation":
        seconds = float(params.get("duration") or s.video_default_duration)
        multiplier = float(params.get("price_multiplier") or 1.0)
        return round(s.price_video_per_second * seconds * multiplier * s.quote_buffer, 2)
    # 文本按预估 token 数
    est_tokens = float(params.get("est_tokens") or 1000)
    return round(s.price_text_per_1k * est_tokens / 1000 * s.quote_buffer, 2)


async def quote(session: AsyncSession, user_id: str, *, scene: str, params: dict) -> dict:
    """生成前报价。前端把 `credits` 显示在按钮上（「约 46 积分」）。"""
    amount = _price_for(scene, params)
    bal = await get_balance(session, user_id)
    return {
        "scene": scene,
        "credits": amount,
        "currency": "credits",
        "balance": bal["balance"],
        "sufficient": (not get_settings().credits_enabled) or bal["balance"] >= amount,
        "breakdown": _breakdown(scene, params),
    }


def _breakdown(scene: str, params: dict) -> list[dict]:
    s = get_settings()
    if scene == "image_generation":
        return [
            {"label": "单张价格", "value": s.price_image_per_shot},
            {"label": "张数", "value": int(params.get("count") or 1)},
        ]
    if scene == "video_generation":
        return [
            {"label": "每秒价格", "value": s.price_video_per_second},
            {"label": "时长(秒)", "value": float(params.get("duration") or s.video_default_duration)},
        ]
    return [{"label": "预估 token", "value": float(params.get("est_tokens") or 1000)}]


# ---------------------------------------------------------------- 预扣 / 结算

async def hold(
    session: AsyncSession, user_id: str, amount: float, *, task_id: str | None = None
) -> CreditHold:
    """冻结一笔积分。余额不足抛 InsufficientCredits。"""
    if not get_settings().credits_enabled or amount <= 0:
        row = CreditHold(user_id=user_id, amount=0, status="settled", task_id=task_id, settled_amount=0)
        session.add(row)
        await session.flush()
        return row

    bal = await get_balance(session, user_id)
    if bal["balance"] < amount:
        raise InsufficientCredits(amount, bal["balance"])

    row = CreditHold(user_id=user_id, amount=amount, status="frozen", task_id=task_id)
    session.add(row)
    await session.flush()
    logger.info("冻结积分 user=%s amount=%.2f hold=%s", user_id, amount, row.id)
    return row


async def settle(
    session: AsyncSession, hold: CreditHold, actual: float, *, reason: str = "generate", ref: dict | None = None
) -> float:
    """结算：按实费扣款，多冻的部分自动退回。返回实扣金额。"""
    if hold.status != "frozen":
        return float(hold.settled_amount or 0)

    actual = max(0.0, round(float(actual), 2))
    charged = await _deduct(session, hold.user_id, min(actual, float(hold.amount)), reason=reason, ref=ref)
    hold.status = "settled"
    hold.settled_amount = charged
    await session.flush()
    return charged


async def release(session: AsyncSession, hold: CreditHold) -> None:
    """释放冻结（任务失败时不扣费）。"""
    if hold.status == "frozen":
        hold.status = "released"
        hold.settled_amount = 0
        await session.flush()


async def _deduct(
    session: AsyncSession, user_id: str, amount: float, *, reason: str, ref: dict | None
) -> float:
    """从各钱包扣钱，先到期先扣。返回实扣金额。"""
    if amount <= 0:
        return 0.0

    remaining = amount
    now = _now()

    # 先扣「有到期时间且未过期」的发放，按到期升序
    grants = (
        await session.execute(
            select(CreditGrant)
            .where(CreditGrant.user_id == user_id, CreditGrant.remaining > 0)
            .order_by(
                CreditGrant.expires_at.is_(None),      # NULL 排最后
                CreditGrant.expires_at.asc(),
            )
        )
    ).scalars().all()

    for g in grants:
        if remaining <= 0:
            break
        if g.expires_at and g.expires_at <= now:
            continue
        avail = float(g.remaining or 0)
        if avail <= 0:
            continue
        take = min(avail, remaining)
        g.remaining = float(g.remaining) - take
        remaining -= take

        w = await _wallet(session, user_id, g.wallet_type)
        w.balance = float(w.balance or 0) - take
        _ledger(session, user_id, g.wallet_type, -take, w.balance, reason, ref)

    # 仍不够：从钱包余额直接扣（兜底，正常流程不会走到）
    if remaining > 0:
        for wt in WALLET_TYPES:
            if remaining <= 0:
                break
            w = await _wallet(session, user_id, wt)
            avail = float(w.balance or 0)
            if avail <= 0:
                continue
            take = min(avail, remaining)
            w.balance = avail - take
            remaining -= take
            _ledger(session, user_id, wt, -take, w.balance, reason, ref)

    await session.flush()
    return round(amount - remaining, 2)


def _ledger(
    session: AsyncSession,
    user_id: str,
    wallet_type: str,
    delta: float,
    balance_after: float,
    reason: str,
    ref: dict | None,
) -> None:
    session.add(
        CreditLedger(
            user_id=user_id,
            wallet_type=wallet_type,
            delta=round(delta, 2),
            balance_after=round(balance_after, 2),
            reason=reason,
            ref_type=(ref or {}).get("type"),
            ref_id=(ref or {}).get("id"),
            detail=(ref or {}).get("detail"),
        )
    )


# ---------------------------------------------------------------- 发放

async def grant(
    session: AsyncSession,
    user_id: str,
    amount: float,
    *,
    wallet_type: str = "legacy",
    source: str = "admin",
    valid_days: int = 0,
    note: str | None = None,
) -> CreditGrant:
    """发放积分。valid_days>0 时带到期时间。"""
    amount = round(float(amount), 2)
    expires_at = _now() + timedelta(days=valid_days) if valid_days > 0 else None

    row = CreditGrant(
        user_id=user_id,
        wallet_type=wallet_type,
        amount=amount,
        remaining=amount,
        source=source,
        note=note,
        expires_at=expires_at,
    )
    session.add(row)

    w = await _wallet(session, user_id, wallet_type)
    w.balance = float(w.balance or 0) + amount
    _ledger(session, user_id, wallet_type, amount, w.balance, source, {"type": "grant", "id": row.id, "detail": note})
    await session.flush()
    return row


async def expire_due(session: AsyncSession) -> int:
    """把已过期但未扣减的发放清零。由调度器周期调用。返回处理条数。"""
    now = _now()
    rows = (
        await session.execute(
            select(CreditGrant).where(
                CreditGrant.remaining > 0,
                CreditGrant.expires_at.is_not(None),
                CreditGrant.expires_at <= now,
            )
        )
    ).scalars().all()

    for g in rows:
        left = float(g.remaining or 0)
        if left <= 0:
            continue
        w = await _wallet(session, g.user_id, g.wallet_type)
        w.balance = max(0.0, float(w.balance or 0) - left)
        g.remaining = 0
        _ledger(session, g.user_id, g.wallet_type, -left, w.balance, "expire", {"type": "grant", "id": g.id})
    if rows:
        await session.flush()
        logger.info("过期清理 %d 笔积分发放", len(rows))
    return len(rows)
