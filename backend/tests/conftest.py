"""pytest 全局收尾。

生图 / ComfyUI 任务现在会用 ProgressTicker 写进度，部分测试因此会打开 SQLite（aiosqlite）连接。
aiosqlite 每个连接带一个非守护线程，测试结束后连接池没关，进程就卡在退出阶段：
结果已经打印完，但 `_check_and_run.cmd` 一直停在「[2/4] backend pytest ...」。

这里在会话结束时先尽量关掉数据库引擎，再按 pytest 的退出码直接结束进程，保证脚本能往下走。
"""

from __future__ import annotations

import os
import sys

import pytest

_EXIT_STATUS = 0


async def _noop_progress_write(self, progress: int, stage: str) -> None:
    """测试用的空写库：ProgressTicker 默认会用 app.db 的独立会话写进度。

    app.db 连的是 .env 里的真实库（PostgreSQL），不是测试自己建的 sqlite 内存引擎。
    这样既会碰真实业务库（隔离漏洞），测试结束取消 ticker 时 asyncpg 还会留下
    「coroutine 'Connection._cancel' was never awaited」警告。这里统一换成空实现。
    """
    return None


@pytest.fixture(autouse=True)
def _isolate_progress_ticker(monkeypatch):
    # 只替换写库那一步：估算 / 节流 / 只进不退逻辑照常运行。
    # test_image_progress、test_text_progress 等会在测试体里再 setattr 自己的 fake_write，
    # 测试体里的 setattr 晚于本 fixture，会覆盖这里的空实现，不受影响。
    try:
        from app.services.tasks import progress as _progress
    except Exception:  # noqa: BLE001 - 导入失败时交给具体测试自己报错
        yield
        return
    ticker = getattr(_progress, "ProgressTicker", None)
    if ticker is not None and hasattr(ticker, "_write"):
        monkeypatch.setattr(ticker, "_write", _noop_progress_write)
    yield


@pytest.fixture(autouse=True)
def _isolate_story_partial(monkeypatch):
    """打磨 5：「帮我写故事」流式结束时会用 app.db 的独立会话存 / 清 config.story_draft_partial。
    app.db 连的是 .env 里的真实库，测试默认换成「不存」；要测存稿的测试自己再 setattr 一个临时库。"""
    try:
        from app.api import projects as _projects
    except Exception:  # noqa: BLE001 - 导入失败时交给具体测试自己报错
        yield
        return
    if hasattr(_projects, "_story_partial_sessions"):
        monkeypatch.setattr(_projects, "_story_partial_sessions", lambda: None)
    yield


def pytest_sessionfinish(session, exitstatus):  # noqa: D401
    global _EXIT_STATUS
    _EXIT_STATUS = int(exitstatus)
    try:
        import asyncio

        from app import db as _db

        engine = getattr(_db, "engine", None)
        if engine is not None and hasattr(engine, "dispose"):
            loop = asyncio.new_event_loop()
            try:
                loop.run_until_complete(asyncio.wait_for(engine.dispose(), timeout=5))
            finally:
                loop.close()
    except Exception:
        pass


def pytest_unconfigure(config):
    # 终端摘要在这之前已经输出；刷新缓冲后直接退出，不等残留的后台线程
    try:
        sys.stdout.flush()
        sys.stderr.flush()
    finally:
        os._exit(_EXIT_STATUS)
