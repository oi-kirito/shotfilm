from types import SimpleNamespace

import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.models import AppSetting, ModelEntry, ModelProvider, User
from app.services.desktop_defaults import (
    AGNES_SEED_MARKER_KEY,
    MUSIC_SEED_MARKER_KEY,
    ensure_desktop_agnes,
    ensure_desktop_codex,
    ensure_desktop_music,
)


class FakeResult:
    def __init__(self, rows=None, scalar=None):
        self._rows = rows
        self._scalar = scalar

    def scalar_one_or_none(self):
        return self._scalar

    def scalars(self):
        return self

    def all(self):
        return self._rows


class FakeSession:
    def __init__(self, *, marker=None, provider=None, entries=None):
        self.marker = marker
        self.provider = provider
        self.entries = entries or []
        self.added = []
        self.flushed = 0
        self.queries = 0

    async def get(self, model, key):
        if model is AppSetting and key in {
            AGNES_SEED_MARKER_KEY,
            MUSIC_SEED_MARKER_KEY,
        }:
            return self.marker
        return None

    async def execute(self, _stmt):
        self.queries += 1
        if self.queries == 1:
            return FakeResult(scalar=self.provider)
        return FakeResult(rows=self.entries)

    def add(self, row):
        self.added.append(row)

    async def flush(self):
        self.flushed += 1


@pytest.mark.asyncio
async def test_fresh_desktop_seeds_agnes_models_without_credentials():
    old_defaults = [
        SimpleNamespace(scene="text_generation", is_default=True),
        SimpleNamespace(scene="image_generation", is_default=True),
        SimpleNamespace(scene="video_generation", is_default=True),
    ]
    session = FakeSession(entries=old_defaults)

    assert await ensure_desktop_agnes(session) is True

    providers = [row for row in session.added if isinstance(row, ModelProvider)]
    entries = [row for row in session.added if isinstance(row, ModelEntry)]
    assert len(providers) == 1
    assert providers[0].key == "agnes"
    assert providers[0].base_url == "https://api.agnes-ai.cn/v1"
    assert not providers[0].api_key_enc
    assert providers[0].enabled is True
    assert {row.scene for row in entries} == {
        "text_generation",
        "image_generation",
        "video_generation",
    }
    assert all(row.provider_key == "agnes" and not row.is_default for row in entries)
    assert all(row.is_default for row in old_defaults)
    assert any(
        isinstance(row, AppSetting) and row.key == AGNES_SEED_MARKER_KEY
        for row in session.added
    )


@pytest.mark.asyncio
async def test_desktop_seed_does_not_overwrite_existing_agnes():
    provider = SimpleNamespace(key="agnes")
    session = FakeSession(provider=provider)

    assert await ensure_desktop_agnes(session) is False

    assert [type(row) for row in session.added] == [AppSetting]
    assert session.flushed == 1


@pytest.mark.asyncio
async def test_desktop_seed_is_noop_after_first_run():
    session = FakeSession(marker=SimpleNamespace(key=AGNES_SEED_MARKER_KEY))

    assert await ensure_desktop_agnes(session) is False

    assert session.added == []
    assert session.flushed == 0


@pytest.mark.asyncio
async def test_desktop_music_sets_ace_default_without_credentials():
    provider = SimpleNamespace(key="acemusic", api_key_enc="")
    qiniu_audio = SimpleNamespace(
        provider_key="qiniu",
        scene="audio_generation",
        upstream_model="FunAudioLLM/CosyVoice2-0.5B",
        is_default=False,
    )
    ace_audio = SimpleNamespace(
        provider_key="acemusic",
        scene="audio_generation",
        upstream_model="acemusic/acestep-v1.5-turbo",
        is_default=False,
    )
    session = FakeSession(provider=provider, entries=[qiniu_audio, ace_audio])

    assert await ensure_desktop_music(session) is True

    assert not provider.api_key_enc
    assert ace_audio.is_default is True
    assert qiniu_audio.is_default is False
    assert any(
        isinstance(row, AppSetting) and row.key == MUSIC_SEED_MARKER_KEY
        for row in session.added
    )


@pytest.mark.asyncio
async def test_desktop_music_keeps_a_user_configured_key():
    provider = SimpleNamespace(key="acemusic", api_key_enc="user-key")
    ace_audio = SimpleNamespace(
        provider_key="acemusic",
        scene="audio_generation",
        upstream_model="acemusic/acestep-v1.5-turbo",
        is_default=True,
    )
    session = FakeSession(provider=provider, entries=[ace_audio])

    assert await ensure_desktop_music(session) is True

    assert provider.api_key_enc == "user-key"
    assert session.flushed == 1


@pytest.mark.asyncio
async def test_desktop_music_seed_is_one_time():
    session = FakeSession(marker=SimpleNamespace(key=MUSIC_SEED_MARKER_KEY))

    assert await ensure_desktop_music(session) is False

    assert session.added == []
    assert session.flushed == 0


@pytest.mark.asyncio
@pytest.mark.parametrize("existing", [False, True])
async def test_desktop_codex_follows_port_and_preserves_user_choices(tmp_path, existing, monkeypatch):
    from unittest.mock import AsyncMock
    monkeypatch.setattr("app.services.desktop_codex.authorize", AsyncMock(return_value=True))
    binary = tmp_path / "codex.exe"
    settings = SimpleNamespace(codex_image_bin=str(binary), codex_image_token="one", port=18765)
    engine = create_async_engine("sqlite+aiosqlite://")
    async with engine.begin() as conn:
        for model in (AppSetting, ModelProvider, ModelEntry, User):
            await conn.run_sync(model.__table__.create)
    try:
        async with async_sessionmaker(engine, expire_on_commit=False)() as db:
            if existing:
                db.add(User(email="admin", is_admin=True))
            await ensure_desktop_agnes(db)
            await ensure_desktop_codex(db, settings)
            query = select(ModelProvider).where(ModelProvider.key == "codex-local")
            assert await db.scalar(query) is None
            binary.touch()
            await ensure_desktop_codex(db, settings)
            provider = await db.scalar(query)
            assert provider.base_url == "http://127.0.0.1:18765/api/v1/codex-image"
            rows = list(await db.scalars(select(ModelEntry).where(ModelEntry.provider_key == "codex-local")))
            assert {row.upstream_model for row in rows} == {"codex-text", "codex-image"}
            assert all(row.is_default != existing for row in rows)
            provider.enabled = False
            settings.port = 18766
            settings.codex_image_token = "two"
            await ensure_desktop_codex(db, settings)
            assert not provider.enabled and provider.api_key_enc == "two"
            assert provider.base_url == "http://127.0.0.1:18766/api/v1/codex-image"
            await db.delete(provider)
            await db.flush()
            await ensure_desktop_codex(db, settings)
            assert await db.scalar(query) is None
            replacement = ModelProvider(key="codex-local", base_url="http://localhost:1234/v1")
            db.add(replacement)
            await db.flush()
            await ensure_desktop_codex(db, settings)
            assert replacement.base_url == "http://localhost:1234/v1"
            with pytest.raises(ValueError, match="手动"):
                await ensure_desktop_codex(db, settings, setup=True)
            assert replacement.base_url == "http://localhost:1234/v1"
    finally:
        await engine.dispose()


@pytest.mark.asyncio
async def test_one_click_reuses_login_and_restores_only_the_managed_codex(tmp_path, monkeypatch):
    from app.api import catalog
    from app.services import providers
    binary = tmp_path / "codex.exe"
    binary.touch()
    settings = SimpleNamespace(desktop_mode=True, codex_image_bin=str(binary), codex_image_token="private", port=18765)
    monkeypatch.setattr(catalog, "get_settings", lambda: settings)
    monkeypatch.setattr(providers, "_ACTIVE", None)
    monkeypatch.setattr(providers, "_CHANNELS", {})
    monkeypatch.setenv("SECRET_KEY", "do-not-forward")
    calls = []
    def run(argv, **kwargs):
        assert argv[:2] == [str(binary), "login"]
        assert "SECRET_KEY" not in kwargs["env"]
        calls.append(argv[2:])
        return SimpleNamespace(returncode=0 if [] in calls else 1)
    monkeypatch.setattr("app.services.desktop_codex.subprocess.run", run)
    engine = create_async_engine("sqlite+aiosqlite://")
    async with engine.begin() as conn:
        for model in (AppSetting, ModelProvider, ModelEntry, User):
            await conn.run_sync(model.__table__.create)
    try:
        async with async_sessionmaker(engine, expire_on_commit=False)() as db:
            await ensure_desktop_agnes(db)
            await ensure_desktop_codex(db, settings)
            provider = await providers.get_provider(db, "codex-local")
            assert provider and not provider.api_key_enc and calls == [["status"]]
            db.add(User(email="admin", is_admin=True))
            await db.commit()
            for _ in range(2):
                info = await catalog.setup_desktop_codex(None, db)
                assert info["connected"] and "private" not in str(info)
            assert calls.count([]) == 1
            assert "codex-local" in providers.usable_channel_keys()
            await db.delete(provider)
            await db.flush()
            await ensure_desktop_codex(db, settings)
            assert await providers.get_provider(db, "codex-local") is None
            await catalog.setup_desktop_codex(None, db)
            rows = (await db.scalars(select(ModelEntry).where(ModelEntry.provider_key == "codex-local"))).all()
            assert len(rows) == 2 and not any(row.is_default for row in rows)
            assert calls.count([]) == 1
            settings.desktop_mode = False
            with pytest.raises(catalog.HTTPException) as error:
                await catalog.setup_desktop_codex(None, db)
            assert error.value.status_code == 404
    finally:
        await engine.dispose()
