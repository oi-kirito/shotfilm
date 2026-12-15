import subprocess
from types import SimpleNamespace

from app.services import storage


def test_h3_v2v_normalization_adds_silence_and_forces_24fps(
    monkeypatch, tmp_path
):
    source = tmp_path / "source.mov"
    source.write_bytes(b"source")
    dest = tmp_path / "normalized.mp4"
    command: list[str] = []

    monkeypatch.setattr(storage, "has_audio_stream", lambda _path: False)
    monkeypatch.setattr(
        storage,
        "get_settings",
        lambda: SimpleNamespace(ffmpeg_bin="ffmpeg"),
    )

    def fake_run(args, **kwargs):
        command.extend(args)
        assert kwargs["timeout"] == 300
        assert kwargs["check"] is True
        dest.write_bytes(b"video")

    monkeypatch.setattr(subprocess, "run", fake_run)

    assert storage.normalize_h3_v2v_video(source, dest) is True
    assert "anullsrc=r=48000:cl=stereo" in command
    assert command[command.index("-t") + 1] == "5.000"
    assert command[command.index("-vf") + 1] == "fps=24"
    assert command[command.index("-fps_mode") + 1] == "cfr"
    assert command[command.index("-af") + 1] == "apad"
    assert command[command.index("-ar") + 1] == "48000"
    assert "1:a:0" in command
    assert command[-1] == str(dest)


def test_h3_v2v_normalization_keeps_existing_audio(monkeypatch, tmp_path):
    source = tmp_path / "source.mp4"
    source.write_bytes(b"source")
    dest = tmp_path / "normalized.mp4"
    command: list[str] = []

    monkeypatch.setattr(storage, "has_audio_stream", lambda _path: True)
    monkeypatch.setattr(
        storage,
        "get_settings",
        lambda: SimpleNamespace(ffmpeg_bin="ffmpeg"),
    )

    def fake_run(args, **kwargs):
        command.extend(args)
        dest.write_bytes(b"video")

    monkeypatch.setattr(subprocess, "run", fake_run)

    assert storage.normalize_h3_v2v_video(source, dest, seconds=9) is True
    assert command[command.index("-t") + 1] == "5.000"
    assert ["-map", "0:v:0", "-map", "0:a:0"] == command[
        command.index("-map") : command.index("-map") + 4
    ]
    assert "anullsrc=r=48000:cl=stereo" not in command
