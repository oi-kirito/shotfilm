from types import SimpleNamespace

import pytest

from app.api import assets


class FakeResult:
    def __init__(self, rows=None, count=0):
        self.rows = rows or []
        self.count = count

    def scalar(self):
        return self.count

    def scalars(self):
        return self

    def all(self):
        return self.rows


class FakeSession:
    def __init__(self):
        self.statements = []

    async def execute(self, statement):
        self.statements.append(str(statement))
        if len(self.statements) == 1:
            return FakeResult()
        return FakeResult()


@pytest.mark.asyncio
async def test_default_library_list_keeps_legacy_project_assets():
    session = FakeSession()

    await assets.list_assets(SimpleNamespace(id="user-1"), session, limit=40, offset=0)

    assert "WHERE assets.library_visible" not in session.statements[0]


@pytest.mark.asyncio
async def test_default_library_stats_keep_legacy_project_assets():
    session = FakeSession()

    await assets.stats(SimpleNamespace(id="user-1"), session)

    assert all("assets.library_visible" not in statement for statement in session.statements)
