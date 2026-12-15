"""Handler 注册表。

**新增任务类型必须在这里登记** —— `HANDLERS[(domain, task_type)]`。
executor / poller 只认注册表，不做 if-else 分支。
"""

import logging
from typing import Protocol

from app.services.tasks.context import TaskContext, TaskOutcome

logger = logging.getLogger(__name__)


class Handler(Protocol):
    domain: str
    task_type: str
    # 该类型是否需要上游异步轮询（False 时 run() 必须同步出结果）
    async_capable: bool

    async def run(self, ctx: TaskContext) -> TaskOutcome:
        """首次执行。"""
        ...

    async def poll(self, ctx: TaskContext) -> TaskOutcome:
        """上游异步任务的轮询回调（async_capable=False 时不会被调用）。"""
        ...


HANDLERS: dict[tuple[str, str], Handler] = {}


def register(cls: type) -> type:
    """类装饰器：把 Handler 注册进表。"""
    instance = cls()
    key = (instance.domain, instance.task_type)
    if key in HANDLERS:
        logger.warning("任务处理器被重复注册，后者覆盖前者: %s", key)
    HANDLERS[key] = instance
    logger.debug("注册任务处理器 %s", key)
    return cls


def get_handler(domain: str, task_type: str) -> Handler | None:
    return HANDLERS.get((domain, task_type))


def known_types() -> list[dict]:
    return [
        {"domain": d, "task_type": t, "async_capable": h.async_capable}
        for (d, t), h in sorted(HANDLERS.items())
    ]
