from types import SimpleNamespace

import pytest

import app.services.tasks.handlers.audio as audio_handler
from app.services.ark.music import MusicResult


class _Context:
    def __init__(self, payload: dict) -> None:
        self.task = SimpleNamespace(
            id="task-1",
            user_id="user-1",
            payload=payload,
        )
        self.session = SimpleNamespace()

    def param(self, key: str, default=None):
        return self.task.payload.get(key, default)


def _patch_pipeline(monkeypatch, tmp_path, probe_info):
    path = tmp_path / "music.mp3"
    saved_assets = []

    async def fake_pick_model(*args, **kwargs):
        return SimpleNamespace(
            capabilities={"audio_protocol": "acemusic"},
            provider_key="ace",
            upstream_model="ace-music",
            display_name="ACE Music",
        )

    async def fake_generate_music(*args, **kwargs):
        return MusicResult(data=b"audio", fmt="mp3", seconds=30)

    def fake_save_bytes(user_id, data, *, ext, prefix):
        path.write_bytes(data)
        return path, "http://example.test/music.mp3"

    async def fake_make_asset(*args, **kwargs):
        saved_assets.append(kwargs)
        return SimpleNamespace(
            id="asset-1",
            duration_sec=kwargs["params"]["duration"],
            cdn_url="http://example.test/music.mp3",
        )

    monkeypatch.setattr(audio_handler, "pick_model", fake_pick_model)
    monkeypatch.setattr(
        audio_handler,
        "get_ark_client",
        lambda provider_key: SimpleNamespace(),
    )
    monkeypatch.setattr(audio_handler, "generate_music", fake_generate_music)
    monkeypatch.setattr(audio_handler.storage, "save_bytes", fake_save_bytes)
    monkeypatch.setattr(
        audio_handler.storage,
        "probe_audio",
        lambda candidate: probe_info,
    )
    monkeypatch.setattr(audio_handler, "make_asset", fake_make_asset)
    return path, saved_assets


@pytest.mark.asyncio
async def test_audio_generation_fails_for_audio_shorter_than_requested(
    monkeypatch,
    tmp_path,
) -> None:
    path, saved_assets = _patch_pipeline(
        monkeypatch,
        tmp_path,
        {"codec": "mp3", "duration_sec": 2.0},
    )
    ctx = _Context({"prompt": "用户歌曲", "lyrics": "用户歌词", "duration": 30})

    outcome = await audio_handler.AudioGenerate().run(ctx)

    assert outcome.status == "failed"
    assert "短于请求的 30 秒" in (outcome.error or "")
    assert saved_assets == []
    assert not path.exists()


@pytest.mark.asyncio
async def test_audio_generation_fails_when_audio_probe_cannot_decode(
    monkeypatch,
    tmp_path,
) -> None:
    path, saved_assets = _patch_pipeline(monkeypatch, tmp_path, {})
    ctx = _Context({"prompt": "用户歌曲", "duration": 30})

    outcome = await audio_handler.AudioGenerate().run(ctx)

    assert outcome.status == "failed"
    assert "无法解码或时长探测失败" in (outcome.error or "")
    assert saved_assets == []
    assert not path.exists()
