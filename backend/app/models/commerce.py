"""交易域：订单、充值包、订阅。"""

from datetime import datetime

from sqlalchemy import JSON, Boolean, DateTime, Integer, Numeric, String
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base, Timestamped, UUIDPk


class CreditPack(Base, UUIDPk, Timestamped):
    """可购买的积分包 / 会员套餐，后台可配。"""

    __tablename__ = "credit_packs"

    # 展示名，如「SVIP 月卡」
    name: Mapped[str] = mapped_column(String(64))
    # pack（积分包） / membership（会员订阅）
    kind: Mapped[str] = mapped_column(String(16), default="pack", index=True)
    # 售价（分）
    price_fen: Mapped[int] = mapped_column(Integer, default=0)
    # 原价（分），用于划线价
    original_price_fen: Mapped[int | None] = mapped_column(Integer, default=None)
    # 到账积分
    credits: Mapped[float] = mapped_column(Numeric(14, 2), default=0)
    # 到账钱包类型
    wallet_type: Mapped[str] = mapped_column(String(16), default="energy")
    # 有效期天数；0 = 不过期
    valid_days: Mapped[int] = mapped_column(Integer, default=0)
    # 订阅类：时长与升级到的等级
    duration_days: Mapped[int] = mapped_column(Integer, default=0)
    plan: Mapped[str | None] = mapped_column(String(16), default=None)
    # 角标文案，如「最超值」
    badge: Mapped[str | None] = mapped_column(String(32), default=None)
    features: Mapped[list | None] = mapped_column(JSON, default=None)
    enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    sort_order: Mapped[int] = mapped_column(Integer, default=0)


class Order(Base, UUIDPk, Timestamped):
    __tablename__ = "orders"

    user_id: Mapped[str] = mapped_column(String(36), index=True)
    out_trade_no: Mapped[str] = mapped_column(String(64), unique=True, index=True)
    pack_id: Mapped[str | None] = mapped_column(String(36), default=None)
    # 快照，避免套餐改价后历史订单对不上
    title: Mapped[str] = mapped_column(String(128), default="")
    amount_fen: Mapped[int] = mapped_column(Integer, default=0)
    credits: Mapped[float] = mapped_column(Numeric(14, 2), default=0)
    # pending / paid / failed / refunded / canceled
    status: Mapped[str] = mapped_column(String(16), default="pending", index=True)
    pay_provider: Mapped[str | None] = mapped_column(String(32), default=None)
    paid_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=None)
    # 支付平台回调原文，便于对账
    callback_json: Mapped[dict | None] = mapped_column(JSON, default=None)
