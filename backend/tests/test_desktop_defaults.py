from types import SimpleNamespace

import pytest

from app.models import AppSetting, ModelEntry, ModelProvider
from app.services import desktop_defaults
from app.services.desktop_defaults import (
    AGNES_SEED_MARKER_KEY,
    MUSIC_SEED_MARKER_KEY,
    ensure_desktop_agnes,
    ensure_desktop_music,
)


AGNES_API_KEY = "test-agnes"
MUSIC_API_KEY = "test-music"


@pytest.fixture(autouse=True)
def provider_keys(monkeypatch):
    monkeypatch.setattr(desktop_defaults, "AGNES_API_KEY", AGNES_API_KEY)
    monkeypatch.setattr(desktop_defaults, "MUSIC_API_KEY", MUSIC_API_KEY)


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
async def test_fresh_desktop_seeds_working_agnes_and_models():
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
    assert providers[0].api_key_enc == AGNES_API_KEY
    assert providers[0].enabled is True
    assert {row.scene for row in entries} == {
        "text_generation",
        "image_generation",
        "video_generation",
    }
    assert all(row.provider_key == "agnes" and row.is_default for row in entries)
    assert not any(row.is_default for row in old_defaults)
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
async def test_desktop_music_fills_only_a_blank_key_and_sets_ace_default():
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

    assert provider.api_key_enc == MUSIC_API_KEY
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
async def test_missing_keys_skip_provider_setup(monkeypatch):
    monkeypatch.setattr(desktop_defaults, "AGNES_API_KEY", "")
    monkeypatch.setattr(desktop_defaults, "MUSIC_API_KEY", "")
    assert await ensure_desktop_agnes(FakeSession()) is False
    assert await ensure_desktop_music(FakeSession()) is False
