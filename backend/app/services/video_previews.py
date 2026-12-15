"""按需低码率视频预览。

线上成片常是 720p / 2-3Mbps：十几秒就 3-4MB，小带宽下 `video` 会一直缓冲。
原片必须保留（下载、导出、上游参考都用它），所以播放时统一走这里：

    /preview/video/<静态路径>
        -> 没有缓存就先 ffmpeg 转 480p / 800k 左右
        -> 落盘到 static/previews/v1/<同路径>.mp4
        -> 307 到 /static/previews/...，继续由 StaticFiles 处理 Range

第一次播放会多几秒转码，之后都是小文件；下载仍走原片。
"""

from __future__ import annotations

import subprocess
import threading
from pathlib import Path

from app.config import get_settings
from app.services import storage

CACHE_DIR = "previews"
VERSION = "v2"
MAX_WIDTH = 854
MAX_HEIGHT = 480
CRF = 27
MAXRATE = "800k"
BUFSIZE = "1600k"
AUDIO_BITRATE = "80k"

# Several canvas cards can request the same preview at once. They must share one
# ffmpeg process instead of writing the same temporary file concurrently.
_BUILD_LOCKS = tuple(threading.Lock() for _ in range(32))


def source(rel: str) -> Path | None:
    """`/preview/video` 后面的相对路径 → 原视频；越界 / 非视频 / 不存在返回 None。"""
    rel = (rel or "").strip().lstrip("/")
    parts = [p for p in rel.split("/") if p]
    if not parts or any(p == ".." for p in parts):
        return None
    root = storage.static_root().resolve()
    try:
        src = (root / Path(*parts)).resolve()
        src.relative_to(root)
    except (OSError, ValueError):
        return None
    if not src.is_file() or src.suffix.lower() not in storage.VIDEO_EXT:
        return None
    return src


def cache_path(src: Path) -> Path:
    root = storage.static_root().resolve()
    rel = src.resolve().relative_to(root)
    return root / CACHE_DIR / VERSION / rel.with_suffix(".mp4")


def preview_url(dest: Path) -> str:
    # Keep the lexical AppData path. On Windows, resolve() can follow Codex /
    # packaged-app redirection into LocalCache even though StaticFiles serves
    # the configured Roaming path.
    root = storage.static_root().absolute()
    rel = dest.absolute().relative_to(root)
    return "/static/" + rel.as_posix()


def _probe_playable(path: Path) -> bool:
    """转好的预览能不能播。有 ffprobe 用 ffprobe；没有（imageio-ffmpeg 不带）用 `ffmpeg -i` 看（q1125d）。"""
    from app.services import media_tools

    probe_exe = media_tools.ffprobe_exe()
    if not probe_exe:
        try:
            info = media_tools.ffmpeg_probe(path)
        except Exception:  # noqa: BLE001
            return False
        return bool(info.get("ok") and info.get("has_video") and (info.get("duration") or 0) > 0)
    try:
        probe = subprocess.run(
            [
                probe_exe,
                "-v",
                "error",
                "-show_entries",
                "format=duration",
                "-of",
                "default=nw=1:nk=1",
                str(path),
            ],
            capture_output=True,
            text=True,
            timeout=30,
        )
    except Exception:
        return False
    return (
        probe.returncode == 0
        and bool(probe.stdout.strip())
        and not probe.stderr.strip()
    )


def build(src: Path) -> Path:
    """生成（或复用）预览，失败抛异常，由调用方回退原片。"""
    dest = cache_path(src)
    lock = _BUILD_LOCKS[hash(str(dest)) % len(_BUILD_LOCKS)]
    with lock:
        if dest.is_file() and dest.stat().st_mtime >= src.stat().st_mtime:
            return dest

        dest.parent.mkdir(parents=True, exist_ok=True)
        tmp = dest.with_name(
            f"{dest.stem}.{threading.get_ident()}.tmp.mp4"
        )
        settings = get_settings()
        vf = (
            "scale=w=min(854\\,iw):h=min(480\\,ih):force_original_aspect_ratio=decrease,"
            "scale=trunc(iw/2)*2:trunc(ih/2)*2"
        )
        cmd = [
            settings.ffmpeg_bin,
            "-y",
            "-loglevel",
            "error",
            "-i",
            str(src),
            "-vf",
            vf,
            "-c:v",
            "libx264",
            "-preset",
            "veryfast",
            "-crf",
            str(CRF),
            "-maxrate",
            MAXRATE,
            "-bufsize",
            BUFSIZE,
            "-profile:v",
            "main",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            "-b:a",
            AUDIO_BITRATE,
            "-movflags",
            "+faststart",
            "-f",
            "mp4",
            str(tmp),
        ]
        try:
            subprocess.run(cmd, check=True, timeout=180)
            if not _probe_playable(tmp):
                raise RuntimeError("视频预览转码结果不可播放")
            tmp.replace(dest)
        except Exception:
            tmp.unlink(missing_ok=True)
            raise
        return dest


def preview_for(rel: str) -> Path | None:
    """能转就返回缓存文件路径，否则 None（调用方回退原片）。"""
    src = source(rel)
    if src is None:
        return None
    try:
        return build(src)
    except Exception:
        return None
