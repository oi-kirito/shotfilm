"""视频卡片首帧缩略图：不加载整段视频也能显示画面。"""

from __future__ import annotations

import subprocess
from pathlib import Path

import pytest
from PIL import Image

from app.config import get_settings
from app.services import storage, thumbs


def test_video_first_frame_thumbnail():
    ffmpeg = get_settings().ffmpeg_bin
    try:
        subprocess.run(
            [ffmpeg, "-version"],
            capture_output=True,
            timeout=10,
            check=True,
        )
    except Exception:
        pytest.skip("ffmpeg 不可用")

    source_dir = storage.static_root() / "_test_video_thumbnails"
    source = source_dir / "source.mp4"
    cache_dir = storage.static_root() / thumbs.CACHE_DIR / "240" / "_test_video_thumbnails"
    source_dir.mkdir(parents=True, exist_ok=True)
    try:
        subprocess.run(
            [
                ffmpeg,
                "-y",
                "-loglevel",
                "error",
                "-f",
                "lavfi",
                "-i",
                "testsrc=size=640x360:rate=24",
                "-t",
                "1",
                "-c:v",
                "libx264",
                "-pix_fmt",
                "yuv420p",
                str(source),
            ],
            check=True,
            timeout=30,
        )
        preview = thumbs.thumb_for("_test_video_thumbnails/source.mp4", 240)
        assert preview is not None and preview.is_file()
        with Image.open(preview) as image:
            assert image.width == 240
            assert abs(image.height - 135) <= 1
    finally:
        source.unlink(missing_ok=True)
        if source_dir.is_dir():
            source_dir.rmdir()
        if cache_dir.is_dir():
            for item in cache_dir.iterdir():
                item.unlink(missing_ok=True)
            cache_dir.rmdir()
