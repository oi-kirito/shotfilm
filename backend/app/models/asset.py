"""素材域。

字段严格对齐参考实现 `/api/v1/assets` 的返回：
id / type / cdn_url / thumbnail_url / width / height / file_size_bytes /
mime_type / source_model / source_model_label / source_prompt / title /
is_favorited / created_at
另加软删除（回收站）。
"""

from datetime import datetime

from sqlalchemy import JSON, BigInteger, Boolean, DateTime, Float, Index, Integer, String, Text
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base, Timestamped, UUIDPk

ASSET_TYPES = ["image", "video", "audio"]


class Asset(Base, UUIDPk, Timestamped):
    __tablename__ = "assets"

    user_id: Mapped[str] = mapped_column(String(36), index=True)
    type: Mapped[str] = mapped_column(String(16), default="image", index=True)
    # 本地相对路径（/static/...）；上传 OSS 后回填为公网 URL
    url: Mapped[str] = mapped_column(String(1024))
    # 对外展示地址（本地=url，OSS 开启后=公网地址）
    cdn_url: Mapped[str] = mapped_column(String(1024), default="")
    thumbnail_url: Mapped[str | None] = mapped_column(String(1024), default=None)
    width: Mapped[int | None] = mapped_column(Integer, default=None)
    height: Mapped[int | None] = mapped_column(Integer, default=None)
    duration_sec: Mapped[float | None] = mapped_column(Float, default=None)
    file_size_bytes: Mapped[int | None] = mapped_column(BigInteger, default=None)
    mime_type: Mapped[str | None] = mapped_column(String(64), default=None)

    # 来源信息：从哪个模型、什么提示词生成
    source_model: Mapped[str | None] = mapped_column(String(128), default=None)
    source_model_label: Mapped[str | None] = mapped_column(String(64), default=None)
    source_prompt: Mapped[str | None] = mapped_column(Text, default=None)
    source_params: Mapped[dict | None] = mapped_column(JSON, default=None)
    # 生成该素材的任务/会话，便于回溯
    task_id: Mapped[str | None] = mapped_column(String(36), default=None, index=True)
    conversation_id: Mapped[str | None] = mapped_column(String(36), default=None, index=True)
    # 归属项目（短剧工作台产出的素材）
    project_id: Mapped[str | None] = mapped_column(String(36), default=None, index=True)
    # 项目产物默认只在项目内可见；用户可显式放进全局素材库。
    library_visible: Mapped[bool] = mapped_column(Boolean, default=True, index=True)

    title: Mapped[str] = mapped_column(String(255), default="")
    is_favorited: Mapped[bool] = mapped_column(Boolean, default=False, index=True)
    # 回收站：软删除
    deleted_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=None, index=True)

    __table_args__ = (
        Index("ix_assets_user_type_created", "user_id", "type", "created_at"),
    )
