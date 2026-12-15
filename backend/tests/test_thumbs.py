"""按需缩略图：/thumb/<宽>/<路径> 后面那个函数。

锁三件事：大图变小 JPEG、同一条路径第二次不再重算、路径不能越出 static。
"""

from pathlib import Path

from PIL import Image

from app.services import storage, thumbs


def _dir() -> Path:
    d = storage.static_root() / "_test_thumbs"
    d.mkdir(parents=True, exist_ok=True)
    return d


def _cleanup() -> None:
    d = _dir()
    for p in d.glob("*"):
        p.unlink(missing_ok=True)
    d.rmdir()
    cache = storage.static_root() / thumbs.CACHE_DIR
    if cache.is_dir():
        for p in sorted(cache.rglob("*"), reverse=True):
            p.unlink() if p.is_file() else p.rmdir()
        cache.rmdir()


def test_big_png_becomes_small_modern_image():
    png = _dir() / "big.png"
    try:
        Image.new("RGB", (1600, 1200), (40, 80, 120)).save(png)
        assert png.stat().st_size > 4096

        dest = thumbs.thumb_for("_test_thumbs/big.png", 320)
        assert dest is not None and dest.is_file()
        with Image.open(dest) as im:
            assert im.format in ("WEBP", "JPEG")
            assert im.width == 320 and im.height == 240
        assert dest.suffix == (".webp" if thumbs._webp_available() else ".jpg")
        assert thumbs.media_type(dest) == ("image/webp" if dest.suffix == ".webp" else "image/jpeg")
        # 真的小了，不是换了个后缀
        assert dest.stat().st_size < png.stat().st_size
    finally:
        _cleanup()


def test_second_call_reuses_cache():
    png = _dir() / "reuse.png"
    try:
        Image.new("RGB", (800, 600), (10, 20, 30)).save(png)
        first = thumbs.thumb_for("_test_thumbs/reuse.png", 200)
        assert first is not None
        stamp = first.stat().st_mtime_ns
        again = thumbs.thumb_for("_test_thumbs/reuse.png", 200)
        assert again == first and again is not None
        assert again.stat().st_mtime_ns == stamp  # 没重算
    finally:
        _cleanup()


def test_small_image_keeps_its_size():
    """比目标宽还小的图不放大 —— 放大只会更糊更费流量。"""
    png = _dir() / "small.png"
    try:
        Image.new("RGB", (120, 90), (200, 200, 200)).save(png)
        dest = thumbs.thumb_for("_test_thumbs/small.png", 600)
        assert dest is not None
        with Image.open(dest) as im:
            assert im.size == (120, 90)
    finally:
        _cleanup()


def test_non_image_and_escape_are_rejected():
    vid = _dir() / "clip.mp4"
    try:
        vid.write_bytes(b"not-an-image")
        assert thumbs.thumb_for("_test_thumbs/clip.mp4", 320) is None
        assert thumbs.thumb_for("_test_thumbs/missing.png", 320) is None
        assert thumbs.thumb_for("../../etc/passwd", 320) is None
        assert thumbs.thumb_for("/etc/passwd", 320) is None
        assert thumbs.thumb_for("", 320) is None
    finally:
        _cleanup()


def test_width_is_clamped():
    png = _dir() / "wide.png"
    try:
        Image.new("RGB", (2400, 1200), (0, 0, 0)).save(png)
        dest = thumbs.thumb_for("_test_thumbs/wide.png", 99999)
        assert dest is not None
        with Image.open(dest) as im:
            assert im.width == thumbs.MAX_WIDTH
    finally:
        _cleanup()


def test_transparent_png_goes_on_ui_background():
    """全透明的图不能压成黑块 —— 要贴到界面底色上，否则角色定妆图四周发黑。"""
    png = _dir() / "alpha.png"
    try:
        Image.new("RGBA", (600, 400), (255, 0, 0, 0)).save(png)
        dest = thumbs.thumb_for("_test_thumbs/alpha.png", 300)
        assert dest is not None
        with Image.open(dest) as im:
            assert im.mode == "RGB"
            # JPEG 有损，给几个色阶的余量
            px = im.getpixel((5, 5))
            assert all(abs(a - b) <= 6 for a, b in zip(px, thumbs.BACKGROUND)), px
    finally:
        _cleanup()
