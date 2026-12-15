"""数据层：异步引擎、会话工厂、建表。

参考实现的约定（照抄，因为踩过）：
- 没有 Alembic。启动时 `init_db()` 做 `create_all`，新增列必须手写进
  `main.py` 的 `_apply_schema_patches()`（只允许 additive DDL）。
- 线上建议 uvicorn 单 worker，避免 create_all 建表竞态。
"""

from collections.abc import AsyncGenerator
from contextlib import asynccontextmanager

from sqlalchemy import event
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine

from app.config import get_settings
from app.models.base import Base

_settings = get_settings()
_is_sqlite = _settings.is_sqlite

_engine_options = {
    "echo": _settings.sql_echo,
    "pool_pre_ping": True,
}
if _is_sqlite:
    _engine_options["connect_args"] = {"timeout": 30}
else:
    _engine_options.update(
        pool_size=_settings.db_pool_size,
        max_overflow=_settings.db_max_overflow,
        pool_recycle=_settings.db_pool_recycle_sec,
    )

engine = create_async_engine(_settings.database_url, **_engine_options)

if _is_sqlite:
    @event.listens_for(engine.sync_engine, "connect")
    def _set_sqlite_pragmas(dbapi_connection, _connection_record) -> None:
        cursor = dbapi_connection.cursor()
        try:
            cursor.execute("PRAGMA foreign_keys=ON")
            cursor.execute("PRAGMA journal_mode=WAL")
            cursor.execute("PRAGMA synchronous=NORMAL")
            cursor.execute("PRAGMA busy_timeout=30000")
        finally:
            cursor.close()

AsyncSessionLocal = async_sessionmaker(
    engine,
    class_=AsyncSession,
    expire_on_commit=False,
    autoflush=False,
)


async def init_db() -> None:
    """建表。幂等：已存在的表不动。"""
    # 确保所有模型都被 import 过，否则 create_all 看不到它们
    from app import models  # noqa: F401

    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)


async def get_session() -> AsyncGenerator[AsyncSession, None]:
    """FastAPI 依赖：每个请求一个会话。"""
    async with AsyncSessionLocal() as session:
        try:
            yield session
            await session.commit()
        except Exception:
            await session.rollback()
            raise


@asynccontextmanager
async def session_scope() -> AsyncGenerator[AsyncSession, None]:
    """非请求上下文（任务运行时）用的会话作用域。"""
    async with AsyncSessionLocal() as session:
        try:
            yield session
            await session.commit()
        except Exception:
            await session.rollback()
            raise
