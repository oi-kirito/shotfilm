"""Standalone worker initialization must load DB-backed provider settings."""

from contextlib import asynccontextmanager

import pytest

from app import worker


@pytest.mark.asyncio
async def test_worker_prepare_refreshes_provider_cache(monkeypatch):
    calls: list[str] = []

    async def fake_init_db():
        calls.append("init_db")

    @asynccontextmanager
    async def fake_scope():
        yield object()

    async def fake_refresh_overlay(_session):
        calls.append("overlay")

    async def fake_seed_defaults(_session):
        calls.append("seed")

    async def fake_ensure_ace_music(_session):
        calls.append("music")

    async def fake_refresh_providers(_session):
        calls.append("providers")

    async def fake_cms_seed(_session):
        calls.append("cms")

    monkeypatch.setattr(worker, "init_db", fake_init_db)
    monkeypatch.setattr(worker, "session_scope", fake_scope)
    monkeypatch.setattr(worker.model_settings, "refresh_overlay", fake_refresh_overlay)
    monkeypatch.setattr(worker, "seed_defaults", fake_seed_defaults)
    monkeypatch.setattr(worker, "ensure_ace_music", fake_ensure_ace_music)
    monkeypatch.setattr(worker.providers, "refresh_active_provider", fake_refresh_providers)
    monkeypatch.setattr(worker.cms_seed, "seed", fake_cms_seed)

    await worker._prepare()

    assert calls == ["init_db", "overlay", "seed", "music", "providers", "cms"]
