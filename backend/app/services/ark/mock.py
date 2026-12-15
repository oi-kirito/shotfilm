"""Mock 素材生成器（无 API Key 时用）。

不依赖 Pillow —— 直接手写 PNG 字节流，保证「没装任何图像库也能跑起来」。
视频 mock 用 FFmpeg 生成纯色片段；FFmpeg 缺失时返回 None，由调用方降级。
"""

import hashlib
import re
import struct
import subprocess
import zlib
from pathlib import Path

# 站点主色（与前端 sf-* 主题一致），mock 图用它做渐变
_PALETTE = [
    (59, 130, 246),   # blue
    (139, 92, 246),   # violet
    (16, 185, 129),   # emerald
    (245, 158, 11),   # amber
    (236, 72, 153),   # pink
    (6, 182, 212),    # cyan
]


def _png_bytes(width: int, height: int, pixel) -> bytes:
    """最小 PNG 编码器。pixel(x, y) -> (r, g, b)。"""

    def chunk(typ: bytes, data: bytes) -> bytes:
        return (
            struct.pack(">I", len(data))
            + typ
            + data
            + struct.pack(">I", zlib.crc32(typ + data) & 0xFFFFFFFF)
        )

    raw = bytearray()
    for y in range(height):
        raw.append(0)  # filter type 0
        for x in range(width):
            raw.extend(pixel(x, y))

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", ihdr)
        + chunk(b"IDAT", zlib.compress(bytes(raw), 6))
        + chunk(b"IEND", b"")
    )


def _size_to_wh(size: str, *, default: tuple[int, int] = (768, 768)) -> tuple[int, int]:
    s = (size or "").strip().lower()
    if "x" in s:
        try:
            w, h = s.split("x", 1)
            return max(64, int(w)), max(64, int(h))
        except ValueError:
            return default
    tier = {"1k": 768, "2k": 1024, "3k": 1280, "4k": 1536}.get(s)
    if tier:
        return tier, tier
    return default


def mock_image_bytes(prompt: str, size: str = "2K") -> bytes:
    """按 prompt 哈希生成一张确定性的渐变色块图 —— 同样的 prompt 得同样的图。"""
    w, h = _size_to_wh(size)
    # 大图降采样，避免 mock 生成太慢
    w, h = min(w, 768), min(h, 768)

    digest = hashlib.md5((prompt or "mock").encode("utf-8")).digest()
    c1 = _PALETTE[digest[0] % len(_PALETTE)]
    c2 = _PALETTE[digest[1] % len(_PALETTE)]
    stripe = 24 + digest[2] % 40

    def pixel(x: int, y: int) -> tuple[int, int, int]:
        t = (x / max(1, w - 1) + y / max(1, h - 1)) / 2
        r = int(c1[0] + (c2[0] - c1[0]) * t)
        g = int(c1[1] + (c2[1] - c1[1]) * t)
        b = int(c1[2] + (c2[2] - c1[2]) * t)
        # 叠一层斜条纹，让 mock 图一眼能认出是占位图
        if ((x + y) // stripe) % 2 == 0:
            r, g, b = int(r * 0.85), int(g * 0.85), int(b * 0.85)
        return r, g, b

    return _png_bytes(w, h, pixel)


def mock_video_bytes(dest: Path, *, prompt: str = "", seconds: int = 4, ffmpeg: str = "ffmpeg") -> bool:
    """用 FFmpeg 生成一段纯色带时间码的 mp4。失败返回 False。"""
    digest = hashlib.md5((prompt or "mock").encode("utf-8")).digest()
    c = _PALETTE[digest[0] % len(_PALETTE)]
    color = f"0x{c[0]:02x}{c[1]:02x}{c[2]:02x}"
    dest.parent.mkdir(parents=True, exist_ok=True)
    cmd = [
        ffmpeg, "-y", "-loglevel", "error",
        "-f", "lavfi", "-i", f"color=c={color}:s=1280x720:d={seconds}:r=25",
        "-vf", "drawtext=text='MOCK':fontsize=96:fontcolor=white:x=(w-text_w)/2:y=(h-text_h)/2",
        "-pix_fmt", "yuv420p",
        str(dest),
    ]
    try:
        subprocess.run(cmd, check=True, capture_output=True, timeout=120)
        return True
    except (subprocess.SubprocessError, FileNotFoundError, OSError):
        # 没装 FFmpeg 或 drawtext 滤镜缺失时，退一步生成纯色
        try:
            subprocess.run(
                [ffmpeg, "-y", "-loglevel", "error",
                 "-f", "lavfi", "-i", f"color=c={color}:s=1280x720:d={seconds}:r=25",
                 "-pix_fmt", "yuv420p", str(dest)],
                check=True, capture_output=True, timeout=120,
            )
            return True
        except Exception:  # noqa: BLE001
            return False


# 音色 → 基频（Hz）。不同音色听起来高低不同，但都不刺耳。
_VOICE_HZ = {
    "female_bright": 392.0,   # 清亮女声
    "female_warm": 330.0,     # 温柔女声
    "female_mature": 294.0,   # 成熟女声
    "male_deep": 165.0,       # 低沉男声
    "male_young": 220.0,      # 青年男声
    "male_steady": 196.0,     # 沉稳男声
    "child": 523.0,           # 童声
    "narrator": 262.0,        # 旁白
}


def estimate_speech_seconds(text: str, *, min_sec: float = 2.0, max_sec: float = 20.0) -> float:
    """按字数估一个像样的时长，让播放器显示的秒数不是假的。

    中文按 ~4.5 字/秒，英文按 ~2.6 词/秒，取两者里更大的那个。
    """
    s = (text or "").strip()
    if not s:
        return min_sec
    han = len(re.findall(r"[一-鿿]", s))
    words = len(re.findall(r"[A-Za-z']+", s))
    sec = max(han / 4.5, words / 2.6)
    return max(min_sec, min(max_sec, round(sec, 2)))


def mock_audio_bytes(
    dest: Path,
    *,
    text: str = "",
    voice: str = "female_bright",
    ffmpeg: str = "ffmpeg",
) -> bool:
    """用 FFmpeg 合成一段「像人声节奏」的占位音频。

    真 TTS 在离线环境里没有，所以这里用基频 + 语速包络拼一段可播放的音；
    时长按字数估算，播放器上的秒数才是可信的。
    优先出 mp3（体积小），没有 libmp3lame 就退回 wav。
    """
    dest.parent.mkdir(parents=True, exist_ok=True)
    seconds = estimate_speech_seconds(text)
    hz = _VOICE_HZ.get(voice, 330.0)
    digest = hashlib.md5(f"{voice}|{text}".encode("utf-8")).digest()
    # 每个音色再加一点固定偏移，避免同音色不同台词听起来一模一样
    hz *= 1.0 + (digest[0] % 7 - 3) * 0.012

    # 用 tremolo 模拟音节起伏，再叠一个低八度的和声，比纯正弦更像说话
    src = (
        f"sine=frequency={hz:.1f}:duration={seconds},"
        f"tremolo=f=5.2:d=0.75,"
        f"volume=0.35"
    )
    base = [
        ffmpeg, "-y", "-loglevel", "error",
        "-f", "lavfi", "-i", src,
        "-ac", "1", "-ar", "22050",
    ]
    for codec in (["-codec:a", "libmp3lame", "-q:a", "6"], ["-codec:a", "pcm_s16le"]):
        try:
            subprocess.run([*base, *codec, str(dest)], check=True, capture_output=True, timeout=60)
            return True
        except (subprocess.SubprocessError, FileNotFoundError, OSError):
            continue
    return False

