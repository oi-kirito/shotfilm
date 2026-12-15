"""任务执行的上下文与结果契约。

Handler 只跟这两个对象打交道，不直接碰 HTTP 或数据库事务边界 ——
这样新增任务类型时只要实现 `run()` / `poll()` 两个方法。
"""

from dataclasses import dataclass, field
from typing import Any

from sqlalchemy.ext.asyncio import AsyncSession

from app.models import TaskRun, User

# Handler 返回的状态
STATUS_SUCCEEDED = "succeeded"
STATUS_FAILED = "failed"
STATUS_RUNNING = "running"
STATUS_AWAITING_POLL = "awaiting_poll"
STATUS_REQUEUE = "requeued"

# runtime 对各状态的处置：
#   run()  phase: succeeded/failed 收尾；running|requeued 都退回 pending 再来一轮
#   poll() phase: succeeded/failed 收尾；running 继续等下一次轮询；
#                 requeued 说明「这一镜做完了，回去跑下一镜」


@dataclass
class TaskContext:
    """一次执行的全部输入。"""

    session: AsyncSession
    task: TaskRun
    user: User
    video_submission_pending: bool = False

    @property
    def payload(self) -> dict[str, Any]:
        return self.task.payload or {}

    def param(self, key: str, default: Any = None) -> Any:
        return self.payload.get(key, default)


@dataclass
class TaskOutcome:
    """一次执行的全部输出。"""

    status: str = STATUS_SUCCEEDED
    result: dict[str, Any] | None = None
    error: str | None = None

    # 进度反馈（executor 会写回 TaskRun，前端轮询可见）
    progress: int = 100
    stage: str | None = None

    # 异步上游
    upstream_task_id: str | None = None
    poll_after_sec: float | None = None

    # 「等一会儿再跑这一小步」（限流退避用）：pending 状态下的延后秒数
    retry_after_sec: float | None = None

    # 计费：本次实际消耗（None 表示用预扣值）
    credits_actual: float | None = None

    # 产出的素材 id，供结算与回溯
    asset_ids: list[str] = field(default_factory=list)

    # 失败后能不能自动重试：None = 按任务 max_attempts（旧行为）；False = 不重试。
    # 上游 400 这类参数错误重发只会白花钱（实测第 1 次出图 400 后又重发了 1 次），
    # 只有网络错误、5xx、429 才值得重试（见 handlers/_shared.upstream_retryable）。
    retryable: bool | None = None

    @classmethod
    def done(cls, result: dict | None = None, **kw) -> "TaskOutcome":
        # 用 setdefault 而不是直接写 progress=100 —— 否则调用方再传 progress 会
        # 报 "got multiple values for keyword argument"
        kw.setdefault("progress", 100)
        return cls(status=STATUS_SUCCEEDED, result=result, **kw)

    @classmethod
    def fail(cls, error: str, **kw) -> "TaskOutcome":
        kw.setdefault("progress", 100)
        # friendly_error() 返回的文案带着异常的可重试判定（FriendlyError.retryable）
        kw.setdefault("retryable", getattr(error, "retryable", None))
        return cls(status=STATUS_FAILED, error=str(error) if error is not None else None, **kw)

    @classmethod
    def awaiting(
        cls, upstream_task_id: str, *, poll_after_sec: float = 8.0, progress: int = 20, stage: str | None = None
    ) -> "TaskOutcome":
        return cls(
            status=STATUS_AWAITING_POLL,
            upstream_task_id=upstream_task_id,
            poll_after_sec=poll_after_sec,
            progress=progress,
            stage=stage,
        )

    @classmethod
    def progress_only(
        cls, progress: int, stage: str | None = None, *, poll_after_sec: float | None = None,
    ) -> "TaskOutcome":
        return cls(status=STATUS_RUNNING, progress=progress, stage=stage, poll_after_sec=poll_after_sec)

    @classmethod
    def requeue(cls, progress: int, stage: str | None = None) -> "TaskOutcome":
        """明确要求退回 pending 再跑一轮（轮询阶段也能用）。"""
        return cls(status=STATUS_REQUEUE, progress=progress, stage=stage)

    @classmethod
    def retry_later(
        cls, delay_sec: float, progress: int = 0, stage: str | None = None
    ) -> "TaskOutcome":
        """限流 / 上游繁忙：隔一段时间再跑这一小步（不是失败）。

        出片一条要几分钟，一集十几条 —— 中间撞一次上游 429 就把整轮判死太亏
        （实测：线上跑到第 7 镜被限流，剩下 12 镜的任务直接 failed）。
        """
        return cls(
            status=STATUS_REQUEUE,
            progress=progress,
            stage=stage,
            retry_after_sec=delay_sec,
        )


class HandlerError(RuntimeError):
    """Handler 主动抛出的可展示错误（会被写进 task.error）。"""
