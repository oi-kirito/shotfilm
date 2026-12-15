"""后端日志降噪（p12，11-25）。

为什么要有：`_run_logs/backend.log` 里九成是重复的成功轮询——
- 前端每 1–2 秒 GET 一次 /tasks/active、/projects?limit=100（uvicorn 访问日志）；
- 出片时每 9 秒 GET 一次云机 /history/{id}、/queue，每 15 秒 system_stats + queue + 4 次 object_info（httpx 日志）。
47 分钟攒了 6300 行，真出错的那几行被淹掉，看日志排查很难。

规则（只针对「成功的 GET」，其余照常全记）：
- 同一个请求（方法 + 完整地址 + 状态码）60 秒内只记第一次；
- 4xx / 5xx、POST / PUT / PATCH / DELETE、WARNING 以上永远照记；
- 设环境变量 LOG_QUIET=0 可以整个关掉（排查轮询问题时用）。
- p13：图片 / 视频文件本身的成功请求（/static/、/thumb/、/preview/ 开头，打开一次工作台就是几十行
  307 / 206）不记，只计数；这些地址出错（4xx / 5xx）照记。

过滤器本身出任何错都放行这条日志，绝不吞掉日志或抛异常。
"""

from __future__ import annotations

import logging
import os
import threading
import time

_WINDOW_SEC = 60.0
_MAX_KEYS = 4000
_INSTALLED_ATTR = "_shotfilm_quiet_installed"
# p13：媒体文件路径（成功的就不记）
_MEDIA_PREFIXES = ("/static/", "/thumb/", "/preview/")
_MEDIA_KEY = ("MEDIA",)


class RepeatGetFilter(logging.Filter):
    """同一条成功 GET 在窗口期内只放行一次。"""

    def __init__(self, kind: str, window_sec: float = _WINDOW_SEC, clock=time.monotonic) -> None:
        super().__init__()
        self.kind = kind  # "access"（uvicorn.access）或 "httpx"
        self.window_sec = float(window_sec)
        self.clock = clock
        self._seen: dict[tuple, float] = {}
        self._lock = threading.Lock()
        self.suppressed = 0
        self.media_suppressed = 0  # p13：没记的媒体文件请求数

    def _key(self, record: logging.LogRecord) -> tuple | None:
        """能识别的「成功 GET」返回去重键，其余返回 None（照记）。"""
        if record.levelno >= logging.WARNING:
            return None
        args = record.args
        if not isinstance(args, tuple):
            return None
        if self.kind == "access":
            # uvicorn: '%s - "%s %s HTTP/%s" %d' % (client_addr, method, full_path, http_version, status_code)
            if len(args) < 5:
                return None
            method, path, status = args[1], args[2], args[4]
        else:
            # httpx: 'HTTP Request: %s %s "%s %d %s"' % (method, url, http_version, status_code, reason_phrase)
            if len(args) < 4:
                return None
            method, path, status = args[0], args[1], args[3]
        try:
            code = int(status)
        except (TypeError, ValueError):
            return None
        if str(method).upper() not in ("GET", "HEAD") or code >= 400:
            return None
        if self.kind == "access" and str(path).startswith(_MEDIA_PREFIXES):
            return _MEDIA_KEY
        return (str(method).upper(), str(path), code)

    def filter(self, record: logging.LogRecord) -> bool:  # noqa: A003 - logging 的接口名
        try:
            key = self._key(record)
            if key is None:
                return True
            if key is _MEDIA_KEY:
                self.media_suppressed += 1
                return False
            now = self.clock()
            with self._lock:
                last = self._seen.get(key)
                if last is not None and now - last < self.window_sec:
                    self.suppressed += 1
                    return False
                self._seen[key] = now
                if len(self._seen) > _MAX_KEYS:
                    cutoff = now - self.window_sec
                    self._seen = {k: v for k, v in self._seen.items() if v >= cutoff}
                    if len(self._seen) > _MAX_KEYS:  # 地址太多（每个任务一个 id）时整体清空，最坏多记几行
                        self._seen.clear()
            return True
        except Exception:  # noqa: BLE001 - 过滤器出错就放行，绝不吞日志
            return True


def quiet_enabled(environ=None) -> bool:
    value = str((environ if environ is not None else os.environ).get("LOG_QUIET", "1")).strip().lower()
    return value not in ("0", "false", "no", "off")


def install(environ=None) -> bool:
    """给 uvicorn 访问日志和 httpx 日志挂上去重过滤器。重复调用只挂一次。返回是否挂了。"""
    if not quiet_enabled(environ):
        return False
    installed = False
    for name, kind in (("uvicorn.access", "access"), ("httpx", "httpx")):
        try:
            logger = logging.getLogger(name)
            if getattr(logger, _INSTALLED_ATTR, False):
                continue
            logger.addFilter(RepeatGetFilter(kind))
            setattr(logger, _INSTALLED_ATTR, True)
            installed = True
        except Exception:  # noqa: BLE001
            continue
    return installed
