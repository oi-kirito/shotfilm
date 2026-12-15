"""低码率视频预览：路径隔离 + 真转码后体积和分辨率下降。"""

from __future__ import annotations

import subprocess
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest

from app.config import get_settings
from app.services import storage, video_previews


def _dir() -> Path:
    d = storage.static_root() / "_test_video_previews"
    d.mkdir(parents=True, exist_ok=True)
    return d


def _cleanup() -> None:
    d = _dir()
    for p in d.glob("*"):
        p.unlink(missing_ok=True)
    d.rmdir()
    cache = (
        storage.static_root()
        / video_previews.CACHE_DIR
        / video_previews.VERSION
        / "_test_video_previews"
    )
    if cache.is_dir():
        for p in cache.glob("*"):
            p.unlink(missing_ok=True)
        cache.rmdir()


def _ffmpeg() -> str:
    exe = get_settings().ffmpeg_bin
    try:
        subprocess.run([exe, "-version"], capture_output=True, timeout=10, check=True)
    except Exception:
        pytest.skip("ffmpeg 不可用")
    return exe


def _ffprobe(ffmpeg: str) -> str:
    candidate = Path(ffmpeg).with_name("ffprobe" + Path(ffmpeg).suffix)
    return str(candidate) if candidate.is_file() else "ffprobe"


def test_rejects_non_video_and_escape():
    assert video_previews.source("../../etc/passwd") is None
    assert video_previews.source("/etc/passwd") is None
    assert video_previews.source("") is None


def test_builds_low_bitrate_preview():
    ff = _ffmpeg()
    src = _dir() / "source.mp4"
    try:
        subprocess.run(
            [
                ff,
                "-y",
                "-loglevel",
                "error",
                "-f",
                "lavfi",
                "-i",
                "testsrc=size=1280x720:rate=24",
                "-f",
                "lavfi",
                "-i",
                "sine=frequency=440:sample_rate=44100",
                "-t",
                "2",
                "-c:v",
                "libx264",
                "-preset",
                "veryfast",
                "-b:v",
                "2500k",
                "-c:a",
                "aac",
                "-shortest",
                str(src),
            ],
            check=True,
            timeout=60,
        )
        dest = video_previews.preview_for("_test_video_previews/source.mp4")
        assert dest is not None and dest.is_file()
        assert dest.stat().st_size < src.stat().st_size

        probe = subprocess.run(
            [
                _ffprobe(ff),
                "-v",
                "error",
                "-select_streams",
                "v:0",
                "-show_entries",
                "stream=width,height",
                "-of",
                "csv=p=0",
                str(dest),
            ],
            capture_output=True,
            text=True,
            check=True,
            timeout=30,
        )
        width, height = [int(x) for x in probe.stdout.strip().split(",")]
        assert width <= video_previews.MAX_WIDTH
        assert height <= video_previews.MAX_HEIGHT
    finally:
        _cleanup()


def test_concurrent_requests_share_one_preview_build(monkeypatch):
    # q1125d：ffmpeg 可能来自 imageio-ffmpeg（文件名 ffmpeg-win-x86_64-v9.0.2.exe，stem 不是 ffmpeg），
    # 这里固定成名字就叫 ffmpeg / ffprobe，下面的假 subprocess.run 才能按 stem 分清两条命令
    from app.services import media_tools

    monkeypatch.setattr(media_tools, "tools", lambda *_a, **_k: {
        "ffmpeg": "ffmpeg", "source": "path", "ffprobe": "ffprobe", "ffprobe_source": "path", "note": None,
    })
    src = _dir() / "concurrent.mp4"
    src.write_bytes(b"source")
    calls: list[list[str]] = []

    def fake_run(cmd, **_kwargs):
        calls.append(cmd)
        if Path(cmd[0]).stem == "ffmpeg":
            Path(cmd[-1]).write_bytes(b"preview")
            return subprocess.CompletedProcess(cmd, 0, "", "")
        return subprocess.CompletedProcess(cmd, 0, "1.0\n", "")

    monkeypatch.setattr(video_previews.subprocess, "run", fake_run)
    try:
        with ThreadPoolExecutor(max_workers=4) as pool:
            results = list(
                pool.map(
                    video_previews.preview_for,
                    ["_test_video_previews/concurrent.mp4"] * 4,
                )
            )
        assert all(result is not None for result in results)
        assert len([cmd for cmd in calls if Path(cmd[0]).stem == "ffmpeg"]) == 1
    finally:
        _cleanup()
