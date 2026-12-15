"""用户域。"""

from sqlalchemy import Boolean, Index, String
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base, Timestamped, UUIDPk

# 会员等级，由低到高。门控模型时按序比较。
PLAN_ORDER = ["free", "vip", "svip", "ssvip"]
PLAN_LABELS = {"free": "免费", "vip": "VIP", "svip": "SVIP", "ssvip": "SSVIP"}


class User(Base, UUIDPk, Timestamped):
    __tablename__ = "users"

    email: Mapped[str] = mapped_column(String(255), unique=True, index=True)
    # 邮箱注册用户有密码；第三方登录用户为 None
    password_hash: Mapped[str | None] = mapped_column(String(255), default=None)
    nickname: Mapped[str] = mapped_column(String(64), default="创作者")
    avatar_url: Mapped[str | None] = mapped_column(String(512), default=None)
    # free / vip / svip / ssvip
    plan: Mapped[str] = mapped_column(String(16), default="free", index=True)
    plan_expires_at: Mapped[str | None] = mapped_column(String(64), default=None)
    is_admin: Mapped[bool] = mapped_column(Boolean, default=False)
    is_active: Mapped[bool] = mapped_column(Boolean, default=True)
    # 登录来源：email / wechat
    login_provider: Mapped[str] = mapped_column(String(16), default="email")

    __table_args__ = (Index("ix_users_plan_active", "plan", "is_active"),)

    def plan_rank(self) -> int:
        try:
            return PLAN_ORDER.index(self.plan)
        except ValueError:
            return 0


class UserApiKey(Base, UUIDPk, Timestamped):
    """开放 API 的密钥（Bearer / X-Api-Key）。"""

    __tablename__ = "user_api_keys"

    user_id: Mapped[str] = mapped_column(String(36), index=True)
    name: Mapped[str] = mapped_column(String(64), default="默认密钥")
    # 只存哈希，明文仅在创建时返回一次
    key_hash: Mapped[str] = mapped_column(String(128), unique=True, index=True)
    # 明文前缀，用于列表里辨识（如 sf-3f9a…）
    key_prefix: Mapped[str] = mapped_column(String(16))
    last_used_at: Mapped[str | None] = mapped_column(String(64), default=None)
    revoked: Mapped[bool] = mapped_column(Boolean, default=False)
