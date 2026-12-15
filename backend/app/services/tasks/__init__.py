"""进程内任务平台。

对外只需要记住四个名字：
    create_task / get_task / list_active / cancel_task   —— service.py
    start_runtime / stop_runtime                         —— runtime.py

新增任务类型：在 handlers/ 下实现 `run()` / `poll()` 并用 @register 注册。
"""

from app.services.tasks.service import (
    cancel_task,
    create_task,
    get_task,
    list_active,
    list_recent,
    serialize,
)

# 必须 import 一次，让 @register 生效
from app.services.tasks import handlers  # noqa: E402,F401

__all__ = [
    "create_task",
    "get_task",
    "list_active",
    "list_recent",
    "cancel_task",
    "serialize",
]
