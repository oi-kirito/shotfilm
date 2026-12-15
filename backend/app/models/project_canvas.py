"""可编辑项目画布与增量运行记录。"""

from datetime import datetime

from sqlalchemy import JSON, DateTime, Float, Integer, String, Text
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base, Timestamped, UUIDPk


class ProjectCanvas(Base, UUIDPk, Timestamped):
    __tablename__ = "project_canvases"

    project_id: Mapped[str] = mapped_column(String(36), unique=True, index=True)
    # 旧版只读投影布局仍原样保留，不迁移成可编辑节点。
    layout_json: Mapped[dict] = mapped_column(JSON, default=dict)
    viewport_json: Mapped[dict] = mapped_column(JSON, default=dict)
    # 新版完整画布。空对象表示项目还没保存过可编辑画布。
    graph_json: Mapped[dict] = mapped_column(JSON, default=dict)
    revision: Mapped[int] = mapped_column(Integer, default=0, nullable=False)


class CanvasRun(Base, UUIDPk, Timestamped):
    __tablename__ = "canvas_runs"

    user_id: Mapped[str] = mapped_column(String(36), index=True)
    project_id: Mapped[str] = mapped_column(String(36), index=True)
    canvas_revision: Mapped[int] = mapped_column(Integer, default=0)
    target_node_id: Mapped[str] = mapped_column(String(64))
    mode: Mapped[str] = mapped_column(String(16), default="incremental")
    status: Mapped[str] = mapped_column(String(16), default="pending", index=True)
    graph_json: Mapped[dict] = mapped_column(JSON, default=dict)
    summary_json: Mapped[dict] = mapped_column(JSON, default=dict)
    credits_estimated: Mapped[float] = mapped_column(Float, default=0)
    credits_spent: Mapped[float] = mapped_column(Float, default=0)
    error: Mapped[str | None] = mapped_column(Text, default=None)
    started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=None)
    finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=None)


class CanvasNodeRun(Base, UUIDPk, Timestamped):
    __tablename__ = "canvas_node_runs"

    run_id: Mapped[str] = mapped_column(String(36), index=True)
    node_id: Mapped[str] = mapped_column(String(64), index=True)
    node_type: Mapped[str] = mapped_column(String(32))
    status: Mapped[str] = mapped_column(String(16), default="pending", index=True)
    input_signature: Mapped[str | None] = mapped_column(String(64), default=None, index=True)
    result_version: Mapped[str | None] = mapped_column(String(64), default=None)
    task_id: Mapped[str | None] = mapped_column(String(36), default=None, index=True)
    blocking_reason: Mapped[str | None] = mapped_column(Text, default=None)
    result_json: Mapped[dict] = mapped_column(JSON, default=dict)
    asset_ids: Mapped[list] = mapped_column(JSON, default=list)
    credits_estimated: Mapped[float] = mapped_column(Float, default=0)
    credits_spent: Mapped[float] = mapped_column(Float, default=0)
    error: Mapped[str | None] = mapped_column(Text, default=None)
