"""按需缩略图。

列表封面、资产宫格、片段卡这些小位置只显示一两百像素，以前直接下原图 ——
线上实测一张生成图 ~800KB（PNG 无损），列表页两张封面就 1.8MB，而卡片只有
132px 高；用户报的「线上卡」大头就在这里。

原图不能动（上游拉参考图、放大查看都要它），所以这里只在
`/thumb/<宽>/<路径>` 上现算一张小 WebP（不支持时退回 JPEG）并落盘缓存：
第一次算，之后直接发文件。
缓存放 static 卷里，容器重建不丢；写的是 .tmp 再 rename，两个请求同时来也不会
读到半张图。
"""

from __future__ import annotations

import subprocess
import threading
from pathlib import Path

from app.config import get_settings
from app.services import storage

# 再大就不值得在浏览器里缩放，直接回原图
MAX_WIDTH = 1600
MIN_WIDTH = 64
QUALITY = 82
WEBP_QUALITY = 78
BACKGROUND = (11, 13, 18)  # 透明图贴到界面底色上（就是 app.css 的 --bg）
CACHE_DIR = ".thumbs"
_BUILD_LOCKS = tuple(threading.Lock() for _ in range(32))


def source(rel: str) -> Path | None:
    """`/thumb` 后面那段相对路径 → 磁盘上的图片或视频。越界 / 不存在返回 None。"""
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
    if (
        not src.is_file()
        or src.suffix.lower() not in storage.IMAGE_EXT | storage.VIDEO_EXT
    ):
        return None
    return src


def cache_path(src: Path, width: int) -> Path:
    root = storage.static_root().resolve()
    rel = src.resolve().relative_to(root)
    if src.suffix.lower() in storage.VIDEO_EXT:
        ext = ".jpg"
    else:
        ext = ".webp" if _webp_available() else ".jpg"
    return root / CACHE_DIR / str(width) / rel.with_suffix(ext)


def _webp_available() -> bool:
    """Pillow 的 WebP 支持不是所有轻量构建都有；没有就继续用 JPEG。"""
    from PIL import features

    return bool(features.check("webp"))


def media_type(dest: Path) -> str:
    return "image/webp" if dest.suffix.lower() == ".webp" else "image/jpeg"


def _flatten(im):
    """JPEG 只认 RGB：带 alpha 的先贴到界面底色上，别把透明区压成黑边。"""
    from PIL import Image

    if im.mode in ("RGBA", "LA", "P", "PA"):
        im = im.convert("RGBA")
        flat = Image.new("RGB", im.size, BACKGROUND)
        flat.paste(im, mask=im.split()[-1])
        return flat
    return im.convert("RGB")


def build(src: Path, width: int) -> Path:
    """生成（或复用）缩略图并返回路径。失败就抛，由调用方兜。"""
    dest = cache_path(src, width)
    lock = _BUILD_LOCKS[hash(str(dest)) % len(_BUILD_LOCKS)]
    with lock:
        if dest.is_file() and dest.stat().st_mtime >= src.stat().st_mtime:
            return dest

        dest.parent.mkdir(parents=True, exist_ok=True)
        tmp = dest.with_name(
            f"{dest.stem}.{threading.get_ident()}.tmp{dest.suffix}"
        )
        try:
            if src.suffix.lower() in storage.VIDEO_EXT:
                settings = get_settings()
                vf = f"scale=w=min({width}\\,iw):h=-2"
                subprocess.run(
                    [
                        settings.ffmpeg_bin,
                        "-y",
                        "-loglevel",
                        "error",
                        "-i",
                        str(src),
                        "-frames:v",
                        "1",
                        "-vf",
                        vf,
                        "-an",
                        "-q:v",
                        "3",
                        "-f",
                        "image2",
                        str(tmp),
                    ],
                    check=True,
                    timeout=30,
                )
            else:
                # 只有真要出图才 import：没装 Pillow 时其它功能照常
                from PIL import Image

                with Image.open(src) as im:
                    im = _flatten(im)
                    if im.width > width:
                        height = max(1, round(im.height * width / im.width))
                        im = im.resize((width, height), Image.Resampling.LANCZOS)
                    if dest.suffix.lower() == ".webp":
                        im.save(tmp, "WEBP", quality=WEBP_QUALITY, method=6)
                    else:
                        im.save(
                            tmp,
                            "JPEG",
                            quality=QUALITY,
                            optimize=True,
                            progressive=True,
                        )
            tmp.replace(dest)
        except Exception:
            tmp.unlink(missing_ok=True)
            raise
        return dest


def thumb_for(rel: str, width: int) -> Path | None:
    """能出缩略图就返回文件路径，否则 None（调用方回原图）。"""
    src = source(rel)
    if src is None:
        return None
    width = max(MIN_WIDTH, min(int(width), MAX_WIDTH))
    try:
        return build(src, width)
    except Exception:  # 坏图 / 缺 Pillow：都不该让页面挂
        return None
