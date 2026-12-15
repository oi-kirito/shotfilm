"""任务失败时给用户看的中文文案（数据库忙、程序内部错误）。

以前这两类直接把英文异常贴给用户：「执行器异常：OperationalError: database is locked」、
「生成失败：KeyError: 'x'」。原文仍写进日志，界面上只给能看懂、知道下一步怎么做的话。
"""

import re

_CJK = re.compile(r"[\u4e00-\u9fff]")
_DB_BUSY_HINTS = (
    "database is locked",
    "database table is locked",
    "deadlock detected",
    "could not obtain lock",
    "lock timeout",
    "canceling statement due to lock timeout",
    "could not serialize access",
    "too many connections",
    "remaining connection slots",
    "queuepool limit",
    "connection pool",
)
_DB_BUSY_TYPES = {"OperationalError", "DBAPIError", "TimeoutError", "LockNotAvailableError", "DeadlockDetectedError",
                  "SerializationError", "TooManyConnectionsError"}

DB_BUSY_TEXT = "数据库正忙，任务已中断，请点「重试」；一直这样请稍等片刻或重启后端"


def is_db_busy(exc: BaseException) -> bool:
    """数据库锁超时 / 死锁 / 连接池耗尽：顺着 __cause__ / __context__ 找，最多 5 层。"""
    seen = 0
    current: BaseException | None = exc
    while current is not None and seen < 5:
        text = str(current).lower()
        name = type(current).__name__
        mod = type(current).__module__ or ""
        dbish = name in _DB_BUSY_TYPES or "sqlalchemy" in mod or "asyncpg" in mod or "sqlite" in mod or "psycopg" in mod
        if any(hint in text for hint in _DB_BUSY_HINTS) and (dbish or "lock" in text):
            return True
        if name in ("DeadlockDetectedError", "LockNotAvailableError", "TooManyConnectionsError"):
            return True
        current = current.__cause__ or current.__context__
        seen += 1
    return False


def internal_error_text(exc: BaseException, *, prefix: str = "生成失败") -> str:
    """没归类的异常：带中文的原文照留；纯英文的换成「内部错误（类型）」，原文只进日志。"""
    if is_db_busy(exc):
        return DB_BUSY_TEXT
    raw = str(exc).strip()
    if raw and _CJK.search(raw):
        return f"{prefix}：{raw}"[:500]
    return f"{prefix}：程序内部错误（{type(exc).__name__}），已记录日志。可以点「重试」；一直失败请把任务编号发给开发者"
