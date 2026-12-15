"""统一任务平台的数据模型。

参考实现没有独立 worker 进程：FastAPI 启动时拉起 scheduler / executor /
poller 三件套，任务状态机在库里流转。

状态机：
    pending ──lease──> leased ──run──> running ──┬─> succeeded
       ↑                                          ├─> failed
       └────────── 孤儿回收 / 重排队 ──────────────┘
                    上游异步（如 Seedance）时：
    running ──submit 成功──> awaiting_poll ──上游完成──> succeeded/failed

`awaiting_poll` 是这套设计的关键：视频生成要等几十秒到几分钟，
把它挂在这个状态上由 poller 集中非阻塞轮询，不占执行槽位。
"""

from datetime import datetime

from sqlalchemy import JSON, DateTime, Float, Index, Integer, String, Text
from sqlalchemy.orm import Mapped, mapped_column, validates

from app.models.base import Base, Timestamped, UUIDPk

# 任务域（与 services/tasks/handlers.py 的 HANDLERS 注册表对应）
DOMAINS = ["chat", "image", "video", "audio", "comic", "comfyui", "api"]

TASK_STATUSES = [
    "pending",         # 待调度
    "leased",          # 已领取，等待执行
    "running",         # 执行中
    "awaiting_poll",   # 已提交上游，等异步结果
    "succeeded",
    "failed",
    "canceled",
]
ACTIVE_STATUSES = ["pending", "leased", "running", "awaiting_poll"]


class TaskRun(Base, UUIDPk, Timestamped):
    __tablename__ = "task_runs"

    user_id: Mapped[str] = mapped_column(String(36), index=True)
    domain: Mapped[str] = mapped_column(String(16), index=True)
    task_type: Mapped[str] = mapped_column(String(32), index=True)
    status: Mapped[str] = mapped_column(String(16), default="pending", index=True)

    # 入参快照（前端提交什么就存什么，便于复现）
    payload: Mapped[dict] = mapped_column(JSON, default=dict)
    # 结果：产物 URL、用量、上游原始返回
    result: Mapped[dict | None] = mapped_column(JSON, default=None)
    error: Mapped[str | None] = mapped_column(Text, default=None)

    # 0-100，供前端进度条
    progress: Mapped[int] = mapped_column(Integer, default=0)
    # 当前步骤的人类可读描述，如「正在生成分镜图 2/6」
    stage: Mapped[str | None] = mapped_column(String(128), default=None)

    attempts: Mapped[int] = mapped_column(Integer, default=0)
    max_attempts: Mapped[int] = mapped_column(Integer, default=3)

    # 上游异步任务 id（Seedance 等）
    upstream_task_id: Mapped[str | None] = mapped_column(String(128), default=None, index=True)
    # 轮询下次检查时间，poller 按此排序
    next_poll_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=None, index=True)
    poll_count: Mapped[int] = mapped_column(Integer, default=0)

    # 租约与心跳：看门狗据此判定孤儿
    lease_expires_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=None, index=True)
    heartbeat_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=None)
    # 领取该任务的进程标识（hostname:pid）——多副本部署时用来定位是哪台机器在跑
    worker_name: Mapped[str | None] = mapped_column(String(128), default=None, index=True)

    started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=None)
    finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), default=None)

    # 计费
    credits_hold_id: Mapped[str | None] = mapped_column(String(36), default=None)
    credits_quoted: Mapped[float] = mapped_column(Float, default=0)
    credits_settled: Mapped[float | None] = mapped_column(Float, default=None)

    # 产物归属（素材/项目），结算时回填
    asset_ids: Mapped[list | None] = mapped_column(JSON, default=None)

    __table_args__ = (
        Index("ix_task_runs_status_next", "status", "next_poll_at"),
        Index("ix_task_runs_user_status", "user_id", "status"),
    )

    @validates("stage")
    def _clip_stage(self, _key, value):
        """stage 列是 VARCHAR(128)。handler 里不少地方直接 `ctx.task.stage = f"…{片段标题}…"`，
        SQLite 不管长度，线上 PostgreSQL 超长会直接报错让任务崩掉（11-25 核对）。这里统一截断。"""
        if isinstance(value, str) and len(value) > STAGE_MAX:
            return value[: STAGE_MAX - 1] + "…"
        return value


STAGE_MAX = 128


class TaskStep(Base, UUIDPk, Timestamped):
    """任务内部步骤，用于前端展示「第几步」。"""

    __tablename__ = "task_steps"

    task_id: Mapped[str] = mapped_column(String(36), index=True)
    index: Mapped[int] = mapped_column(Integer, default=0)
    name: Mapped[str] = mapped_column(String(64))
    status: Mapped[str] = mapped_column(String(16), default="pending")
    detail: Mapped[str | None] = mapped_column(Text, default=None)


class TaskEvent(Base, UUIDPk, Timestamped):
    """任务事件流（审计 + 前端实时日志）。"""

    __tablename__ = "task_events"

    task_id: Mapped[str] = mapped_column(String(36), index=True)
    # created / leased / started / progress / poll / succeeded / failed / retry
    event: Mapped[str] = mapped_column(String(32), index=True)
    message: Mapped[str | None] = mapped_column(Text, default=None)
    payload: Mapped[dict | None] = mapped_column(JSON, default=None)


class TaskTarget(Base, UUIDPk, Timestamped):
    """任务产出的目标对象，便于「这个素材是哪次任务生成的」双向查询。"""

    __tablename__ = "task_targets"

    task_id: Mapped[str] = mapped_column(String(36), index=True)
    target_type: Mapped[str] = mapped_column(String(32))   # asset / project_asset / fragment
    target_id: Mapped[str] = mapped_column(String(36), index=True)
