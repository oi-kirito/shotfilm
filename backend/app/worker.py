"""独立任务执行进程（多副本部署时用）。

    python -m app.worker

与 web 进程共用同一份代码和同一个数据库，只是**只跑任务循环、不提供 HTTP**。
配合 web 进程 `TASK_RUNTIME_ENABLED=false`，就能做到：
    - web 进程随便水平扩（gunicorn -w 8）
    - 任务执行者只有这一个（或固定几个），不会重复执行
    - 执行崩溃只影响任务，不影响接口可用性

即使运维配错、起了多个 worker，DB 层的 `FOR UPDATE SKIP LOCKED` 也不会让同一个
任务被领两次 —— 多起的进程只是空转。
"""

import asyncio
import contextlib
import logging
import signal

from app.config import get_settings
from app.db import engine, init_db, session_scope
from app.services import cms_seed, model_settings, providers
from app.services.model_catalog import ensure_ace_music, seed_defaults
from app.services.tasks.runtime import runtime

logger = logging.getLogger(__name__)


async def _prepare() -> None:
    """worker 也要确保表在、种子在（首次部署可能先起 worker）。"""
    await init_db()
    async with session_scope() as session:
        await model_settings.refresh_overlay(session)
        await seed_defaults(session)
        await ensure_ace_music(session)
        # Channel config lives in the DB. Without this refresh, a standalone
        # worker falls back to env ARK_MOCK and silently generates mock videos.
        await providers.refresh_active_provider(session)
        await cms_seed.seed(session)


async def main() -> None:
    settings = get_settings()
    logging.basicConfig(
        level=getattr(logging, settings.log_level.upper(), logging.INFO),
        format="%(asctime)s %(levelname)s [%(name)s] %(message)s",
    )

    # worker 必须开运行时，否则这个进程什么都不干
    if not settings.task_runtime_enabled:
        logger.error(
            "TASK_RUNTIME_ENABLED=false，worker 无事可做。"
            "请给 worker 进程单独设 TASK_RUNTIME_ENABLED=true"
        )
        return

    await _prepare()
    await runtime.start()
    logger.info("worker 已就绪：%s", runtime.describe())

    stop = asyncio.Event()

    def _signal_handler(*_args) -> None:
        logger.info("收到退出信号，准备停止")
        stop.set()

    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        with contextlib.suppress(NotImplementedError, AttributeError):
            loop.add_signal_handler(sig, _signal_handler)

    try:
        await stop.wait()
    finally:
        await runtime.stop()
        await engine.dispose()
        logger.info("worker 已退出")


if __name__ == "__main__":
    with contextlib.suppress(KeyboardInterrupt):
        asyncio.run(main())
