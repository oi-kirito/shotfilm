"""积分域。

参考实现把余额拆成多个「钱包类型」（membership / energy / sprint / legacy），
每类有各自的到期规则，`/credits/balance` 会返回 by_wallet_type 与最快到期提醒。
这里照抄这套结构 —— 它是商业化的核心（不同来源的积分规则不同）。
"""

from datetime import datetime

from sqlalchemy import Boolean, DateTime, Float, Index, Integer, Numeric, String
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base, Timestamped, UUIDPk

# 钱包类型
WALLET_TYPES = ["membership", "energy", "sprint", "legacy"]
WALLET_LABELS = {
    "membership": "会员积分",
    "energy": "能量积分",
    "sprint": "冲刺积分",
    "legacy": "历史积分",
}


class CreditWallet(Base, UUIDPk, Timestamped):
    """(用户, 钱包类型) → 可用余额。"""

    __tablename__ = "credit_wallets"

    user_id: Mapped[str] = mapped_column(String(36), index=True)
    wallet_type: Mapped[str] = mapped_column(String(16), default="legacy")
    balance: Mapped[float] = mapped_column(Numeric(14, 2), default=0)

    __table_args__ = (
        Index("ix_credit_wallets_user_type", "user_id", "wallet_type", unique=True),
    )


class CreditGrant(Base, UUIDPk, Timestamped):
    """一笔积分的发放记录。带到期时间，扣费时按先到期先扣。"""

    __tablename__ = "credit_grants"

    user_id: Mapped[str] = mapped_column(String(36), index=True)
    wallet_type: Mapped[str] = mapped_column(String(16), default="legacy")
    amount: Mapped[float] = mapped_column(Numeric(14, 2), default=0)
    remaining: Mapped[float] = mapped_column(Numeric(14, 2), default=0)
    # signup / redeem / purchase / admin / refund
    source: Mapped[str] = mapped_column(String(32), default="signup")
    note: Mapped[str | None] = mapped_column(String(255), default=None)
    expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=None)

    __table_args__ = (Index("ix_credit_grants_user_exp", "user_id", "expires_at"),)


class CreditLedger(Base, UUIDPk, Timestamped):
    """积分流水（正负都记），用于「积分明细」页。"""

    __tablename__ = "credit_ledger"

    user_id: Mapped[str] = mapped_column(String(36), index=True)
    wallet_type: Mapped[str] = mapped_column(String(16), default="legacy")
    # 正数入账，负数出账
    delta: Mapped[float] = mapped_column(Numeric(14, 2), default=0)
    balance_after: Mapped[float] = mapped_column(Numeric(14, 2), default=0)
    # signup / generate / refund / redeem / expire / admin
    reason: Mapped[str] = mapped_column(String(32), index=True)
    # 关联对象，便于从流水跳回任务
    ref_type: Mapped[str | None] = mapped_column(String(32), default=None)
    ref_id: Mapped[str | None] = mapped_column(String(64), default=None)
    detail: Mapped[str | None] = mapped_column(String(255), default=None)


class CreditHold(Base, UUIDPk, Timestamped):
    """生成前的预扣（quote → freeze → settle）。

    参考实现的 `POST /credits/quote` 只报价；真正冻结在创建任务时。
    这里把冻结单独成表，任务结束时 settle 或 release。
    """

    __tablename__ = "credit_holds"

    user_id: Mapped[str] = mapped_column(String(36), index=True)
    amount: Mapped[float] = mapped_column(Numeric(14, 2), default=0)
    # frozen / settled / released
    status: Mapped[str] = mapped_column(String(16), default="frozen", index=True)
    task_id: Mapped[str | None] = mapped_column(String(36), default=None, index=True)
    settled_amount: Mapped[float | None] = mapped_column(Numeric(14, 2), default=None)


class RedeemCode(Base, UUIDPk, Timestamped):
    """兑换码。"""

    __tablename__ = "redeem_codes"

    code: Mapped[str] = mapped_column(String(64), unique=True, index=True)
    credits: Mapped[float] = mapped_column(Numeric(14, 2), default=0)
    wallet_type: Mapped[str] = mapped_column(String(16), default="legacy")
    # 兑换后有效期天数；0 表示不过期
    valid_days: Mapped[int] = mapped_column(Integer, default=0)
    max_uses: Mapped[int] = mapped_column(Integer, default=1)
    used_count: Mapped[int] = mapped_column(Integer, default=0)
    enabled: Mapped[bool] = mapped_column(Boolean, default=True)
