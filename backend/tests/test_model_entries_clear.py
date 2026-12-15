"""Bulk clearing one provider's model entries must stay scoped to that provider."""

from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from app.api import catalog
from app.services import model_catalog


class FakeSession:
    def __init__(self):
        self.deleted = []
        self.flushes = 0

    async def delete(self, row):
        self.deleted.append(row)

    async def flush(self):
        self.flushes += 1


@pytest.mark.asyncio
async def test_delete_entries_for_provider_only_deletes_returned_rows(monkeypatch):
    session = FakeSession()
    rows = [SimpleNamespace(id="one"), SimpleNamespace(id="two")]
    seen = {}

    async def fake_list_entries(current_session, provider_key=None):
        seen["session"] = current_session
        seen["provider_key"] = provider_key
        return rows

    monkeypatch.setattr(model_catalog, "list_entries", fake_list_entries)

    deleted = await model_catalog.delete_entries_for_provider(session, "ark")

    assert deleted == 2
    assert session.deleted == rows
    assert session.flushes == 1
    assert seen == {"session": session, "provider_key": "ark"}


@pytest.mark.asyncio
async def test_clear_entries_rejects_unknown_provider(monkeypatch):
    async def missing_provider(session, key):
        return None

    monkeypatch.setattr(catalog.providers, "get_provider", missing_provider)

    with pytest.raises(HTTPException) as exc:
        await catalog.clear_entries("missing", None, FakeSession())

    assert exc.value.status_code == 404


class ResolveResult:
    def __init__(self, row):
        self.row = row

    def scalar_one_or_none(self):
        return self.row


class ResolveSession:
    def __init__(self, rows):
        self.rows = iter(rows)

    async def execute(self, _stmt):
        return ResolveResult(next(self.rows, None))


@pytest.mark.asyncio
async def test_resolve_ignores_models_from_unavailable_providers(monkeypatch):
    stalled = SimpleNamespace(
        provider_key="ark",
        scene="image_generation",
        enabled=True,
        model_str="ark:stale-image",
    )
    live = SimpleNamespace(
        provider_key="agnes",
        scene="image_generation",
        enabled=True,
        model_str="agnes:agnes-image-2.5-flash",
    )
    monkeypatch.setattr(model_catalog.providers, "usable_channel_keys", lambda: {"agnes"})

    session = ResolveSession([stalled, live])
    resolved = await model_catalog.resolve(
        session, "ark:stale-image", scene="image_generation"
    )

    assert resolved is live

    session = ResolveSession([stalled])
    assert await model_catalog.resolve(session, None, scene="image_generation") is None
