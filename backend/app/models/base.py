"""ORM 基类与公共 Mixin。"""

import uuid
from datetime import datetime, timezone

from sqlalchemy import DateTime, func
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column


class Base(DeclarativeBase):
    # updated_at 是库端 onupdate=now()，UPDATE 之后 SQLAlchemy 默认把它标成
    # 「过期」，下次读会触发懒加载 —— 在 async session 里直接抛 MissingGreenlet。
    # 打开 eager_defaults 后走 UPDATE ... RETURNING 把新值一次拿回来，不再过期。
    __mapper_args__ = {"eager_defaults": True}


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


def new_uuid() -> str:
    """字符串主键，全站统一 uuid4 —— 与参考实现的 id 形态一致。"""
    return str(uuid.uuid4())


class UUIDPk:
    """字符串 uuid 主键。"""

    id: Mapped[str] = mapped_column(primary_key=True, default=new_uuid)


class Timestamped:
    """创建/更新时间。用数据库时钟，避免多进程时钟漂移。"""

    created_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), nullable=False
    )
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True),
        server_default=func.now(),
        onupdate=func.now(),
        nullable=False,
    )
