"""账号级 ComfyUI 实例、工作流和桌面执行队列。"""

from datetime import datetime

from sqlalchemy import JSON, Boolean, DateTime, Integer, String, Text, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base, Timestamped, UUIDPk


class ComfyInstance(Base, UUIDPk, Timestamped):
    __tablename__ = "comfy_instances"

    user_id: Mapped[str] = mapped_column(String(36), index=True)
    name: Mapped[str] = mapped_column(String(128))
    scope: Mapped[str] = mapped_column(String(16), default="local", index=True)
    base_url: Mapped[str] = mapped_column(String(1024), default="")
    enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    status: Mapped[str] = mapped_column(String(16), default="offline", index=True)
    queue_length: Mapped[int] = mapped_column(Integer, default=0)
    tags: Mapped[list] = mapped_column(JSON, default=list)
    agent_id: Mapped[str | None] = mapped_column(String(128), default=None, index=True)
    last_seen_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), default=None
    )
    # 11-25 打磨 7：晨羽智云 API Key（加密后存，见 services/chenyu_cloud.encrypt_key；接口只回「已填 / 未填」）
    chenyu_api_key_enc: Mapped[str | None] = mapped_column(Text, default=None)
    # 11-25 打磨 8：云平台托管的云机（通用字段，目前只有 "chenyu"）。手填地址、没开放接口的平台都留空，照常能用。
    cloud_provider: Mapped[str | None] = mapped_column(String(32), default=None)
    cloud_instance_id: Mapped[str | None] = mapped_column(String(128), default=None)


class CloudAccountKey(Base, UUIDPk, Timestamped):
    """账号级云平台 API Key（打磨 8）：每个用户每家平台一份，加密存，接口只回「已填 / 未填」。"""

    __tablename__ = "cloud_account_keys"
    __table_args__ = (UniqueConstraint("user_id", "provider", name="uq_cloud_account_keys_user_provider"),)

    user_id: Mapped[str] = mapped_column(String(36), index=True)
    provider: Mapped[str] = mapped_column(String(32))
    api_key_enc: Mapped[str] = mapped_column(Text)


class ComfyWorkflow(Base, UUIDPk, Timestamped):
    __tablename__ = "comfy_workflows"

    user_id: Mapped[str] = mapped_column(String(36), index=True)
    project_id: Mapped[str | None] = mapped_column(String(36), default=None, index=True)
    name: Mapped[str] = mapped_column(String(128))
    workflow_json: Mapped[dict] = mapped_column(JSON, default=dict)
    field_map: Mapped[dict] = mapped_column(JSON, default=dict)
    output_node_id: Mapped[str | None] = mapped_column(String(64), default=None)
    output_type: Mapped[str] = mapped_column(String(16), default="image")
    enabled: Mapped[bool] = mapped_column(Boolean, default=True)


class ComfyJob(Base, UUIDPk, Timestamped):
    __tablename__ = "comfy_jobs"

    user_id: Mapped[str] = mapped_column(String(36), index=True)
    task_id: Mapped[str] = mapped_column(String(36), index=True)
    instance_id: Mapped[str] = mapped_column(String(36), index=True)
    status: Mapped[str] = mapped_column(String(16), default="queued", index=True)
    prompt_json: Mapped[dict] = mapped_column(JSON, default=dict)
    field_values: Mapped[dict] = mapped_column(JSON, default=dict)
    output_type: Mapped[str] = mapped_column(String(16), default="image")
    result_json: Mapped[dict] = mapped_column(JSON, default=dict)
    asset_id: Mapped[str | None] = mapped_column(String(36), default=None)
    error: Mapped[str | None] = mapped_column(Text, default=None)
    claimed_by: Mapped[str | None] = mapped_column(String(128), default=None, index=True)
    lease_expires_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), default=None
    )
