"""SQLite（桌面端）老库的补列。

桌面端没有 Alembic，而 create_all 对已存在的表不会加列；少了任何一列都会
让查询直接炸（no such column），画布一打开就 500。所以启动补列必须也覆盖
SQLite，不能只跑 Postgres。
"""

import sqlite3

import pytest
from sqlalchemy.ext.asyncio import create_async_engine

from app import main as app_main


@pytest.mark.asyncio
async def test_sqlite_old_database_gets_missing_columns(monkeypatch, tmp_path):
    db = tmp_path / "shotfilm.db"
    con = sqlite3.connect(str(db))
    con.execute(
        "CREATE TABLE project_fragments ("
        "id VARCHAR(36) PRIMARY KEY, project_id VARCHAR(36), prompt TEXT)"
    )
    con.commit()
    con.close()

    engine = create_async_engine(f"sqlite+aiosqlite:///{db.as_posix()}")
    monkeypatch.setattr(app_main, "engine", engine)
    try:
        await app_main._apply_schema_patches()
    finally:
        await engine.dispose()

    con = sqlite3.connect(str(db))
    try:
        columns = {row[1] for row in con.execute("PRAGMA table_info(project_fragments)")}
        assert "first_frame_origin" in columns
        assert "quality_review" in columns
        # 非空列必须带默认值，否则 SQLite 会拒绝加列
        definition = next(
            row for row in con.execute("PRAGMA table_info(project_fragments)")
            if row[1] == "first_frame_origin"
        )
        assert definition[4] == "'auto'"  # dflt_value
    finally:
        con.close()


@pytest.mark.asyncio
async def test_sqlite_patch_is_idempotent(monkeypatch, tmp_path):
    db = tmp_path / "shotfilm.db"
    con = sqlite3.connect(str(db))
    con.execute("CREATE TABLE project_fragments (id VARCHAR(36) PRIMARY KEY)")
    con.commit()
    con.close()

    engine = create_async_engine(f"sqlite+aiosqlite:///{db.as_posix()}")
    monkeypatch.setattr(app_main, "engine", engine)
    try:
        await app_main._apply_schema_patches()
        await app_main._apply_schema_patches()
    finally:
        await engine.dispose()

    con = sqlite3.connect(str(db))
    try:
        names = [row[1] for row in con.execute("PRAGMA table_info(project_fragments)")]
        assert len(names) == len(set(names)), "重复执行不该把列加两遍"
    finally:
        con.close()


def test_non_null_column_without_default_gets_a_fallback():
    from sqlalchemy import Column, String

    from app.main import _sqlite_column_default

    column = Column("x", String(16), nullable=False)
    assert _sqlite_column_default(column) == " DEFAULT ''"

    nullable = Column("y", String(16), nullable=True)
    assert _sqlite_column_default(nullable) == ""


def test_literal_quoting_is_escaped():
    from app.main import _sqlite_literal

    assert _sqlite_literal("auto") == "'auto'"
    assert _sqlite_literal("a'b") == "'a''b'"
    assert _sqlite_literal(True) == "1"
    assert _sqlite_literal(None) == "NULL"
