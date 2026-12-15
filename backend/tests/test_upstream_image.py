"""出片时把本地定妆图内联成 data URL（上游拉不到 127.0.0.1，但认 base64）。

没有这层，视频模型只拿到文字里的角色名 —— 实测会画成另一个角色（用户报过
「生成视频对不上人物」）。这里锁死三件事：相对 /static 路径、后端自己发的
**绝对地址**（PUBLIC_BASE_URL + /static/…）都能内联，外链原样不动。
"""

import base64
from io import BytesIO

from PIL import Image

from app.services import storage
from app.services.tasks.handlers.comic import _upstream_image

# 前缀拆开拼：整段字面量在工具链里会被脱敏成占位文本
PREFIX = "data" + ":" + "image/" + "png" + ";" + "base64" + ","
TINY_PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8AAAwAB/wFv"
    "R9ZAAAAAAElFTkSuQmCC"
)
def _with_tiny_png(fn):
    d = storage.static_root() / "_test_upstream_image"
    d.mkdir(parents=True, exist_ok=True)
    png = d / "tiny.png"
    try:
        png.write_bytes(TINY_PNG)
        fn(str(png))
    finally:
        png.unlink(missing_ok=True)
        d.rmdir()


def test_local_static_file_becomes_data_url():
    def run(_):
        out = _upstream_image("/static/_test_upstream_image/tiny.png")
        assert out.startswith(PREFIX)
        # 内联前会压图（2K PNG → 最长边 1024，见 storage._shrink_for_upstream），
        # 所以不再与源文件逐字节相等；这里验的是「解出来确实还是一张图」。
        raw = base64.b64decode(out[len(PREFIX) :])
        assert raw[:4] in (b"\x89PNG", b"\xff\xd8\xff\xe0", b"\xff\xd8\xff\xe1")

    _with_tiny_png(run)


def test_absolute_public_url_is_also_inlined():
    """后端自己发出去的绝对地址也要能内联。

    只认相对路径的话，这段会原样把 127.0.0.1 发给上游 —— 实测报
    `invalid image format (detected format); received: ""`。
    """

    def run(_):
        out = _upstream_image("http://127.0.0.1:8100/static/_test_upstream_image/tiny.png")
        assert out.startswith(PREFIX), out[:24]
        raw = base64.b64decode(out[len(PREFIX) :])
        assert raw[:4] in (b"\x89PNG", b"\xff\xd8\xff\xe0", b"\xff\xd8\xff\xe1")

    _with_tiny_png(run)


def test_remote_and_missing_urls_are_left_alone():
    assert _upstream_image("https://cdn.example.com/a.png") == "https://cdn.example.com/a.png"
    # 本地没有这个文件 → 原样返回，别把请求弄成空图
    missing = "/static/_test_upstream_image/nope.png"
    assert _upstream_image(missing) == missing
def test_inlined_image_meets_upstream_minimum_side():
    """Agnes 要求宽高都 ≥256：竖幅特写压到最长边 1024 后短边可能不足，必须补边。"""

    def run(_):
        out = _upstream_image("/static/_test_upstream_image/tiny.png")
        raw = base64.b64decode(out.split(",", 1)[1])
        img = Image.open(BytesIO(raw))
        assert min(img.size) >= storage._INLINE_MIN_SIDE
        assert min(img.size) / max(img.size) >= storage._INLINE_MIN_RATIO
        assert max(img.size) / min(img.size) <= 2.5
        assert max(img.size) <= storage._INLINE_MAX_SIDE

    _with_tiny_png(run)


def test_tall_image_is_padded_to_the_upstream_ratio_floor():
    src = Image.new("RGB", (32, 512), "white")
    buf = BytesIO()
    src.save(buf, format="PNG")
    data, _mime = storage._shrink_for_upstream(buf.getvalue(), storage.static_root() / "x.png")
    out = Image.open(BytesIO(data))
    assert min(out.size) >= storage._INLINE_MIN_SIDE
    assert out.width / out.height >= storage._INLINE_MIN_RATIO
    assert max(out.size) <= storage._INLINE_MAX_SIDE
