"""画布文档：每个账号一张无限画布。"""

from sqlalchemy import JSON, String
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base, Timestamped, UUIDPk


class CanvasDocument(Base, UUIDPk, Timestamped):
    __tablename__ = "canvas_documents"

    user_id: Mapped[str] = mapped_column(String(36), unique=True, index=True)
    title: Mapped[str] = mapped_column(String(128), default="未命名画布")
    # {nodes: [...], edges: [...]}
    graph_json: Mapped[dict] = mapped_column(JSON, default=dict)
    viewport_json: Mapped[dict] = mapped_column(JSON, default=dict)
