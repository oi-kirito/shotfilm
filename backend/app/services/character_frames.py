"""人物一致性检查（纯算法 + 抽帧）：成片抽几帧，和片段里出场角色的定妆图比服装颜色，不调模型。

思路（只用 Pillow，后端没有 numpy；全部是 0~1 的比例，和分辨率无关）：
1. **定妆图 → 服装签名**（`garment_signature`）：定妆图是白底「大头像 + 正 / 侧 / 背三张全身」。
   按列投影找出每个全身人像（高宽比 > 2.2），取上身（人像高度 22%~45%）和下身（58%~82%）两条带，
   带内前景像素在 Lab 空间做 k-means（k=3），最大那一簇就是这条带的服装主色。
   找不到全身人像（版式不一样）时退回「整张图去掉上 30% 的前景」，结论只作参考。
2. **抽帧**（`grab_frames`）：首 / 中 / 尾各 1 帧，再按视频地址确定性地取 2 帧（同一成片每次取同样位置，
   缓存命中）。复用 junction_frames 的 ffmpeg 查找、执行和缓存写法，落到 static/character_frames/。
3. **比对**（`judge_character`）：某条带的服装主色在一帧里「出现」= 色相差 ≤ 30° 且彩度够、不过亮过暗
   的像素占比超过阈值。阈值 = max(PRESENT_MIN, 场景图里这个颜色占比的一半)，避免背景本来就是这个颜色。
   - 颜色太灰（彩度 < CHROMA_MIN）或在场景图里很常见（> SCENE_COMMON）→ 这条带判断不了；
   - 能判断的带在可用帧里一帧都没出现（或 ≥4 帧里只出现 1 帧）→ 存疑（黄）；出现 ≥ 2 帧 → 通过；
   - 画面太暗、整帧白底（疑似混入定妆图）的帧不算。
   宁可标黄让人看，也不报红：本模块最高只给 warn。

只能抓「颜色明显变了」（靛蓝短褐 → 红衣、褐袍 → 蓝袍）。同色系的款式变化（短褐 → 同色长袍）
代码分辨不出，要靠「AI 复核」。

本模块顶层不 import app.config / 数据库，纯函数部分可以离线测试（tests/test_character_check.py）。
"""

from __future__ import annotations

import hashlib
import math
import os
import threading
from dataclasses import dataclass, field
from pathlib import Path

ALGO_VERSION = "cc1"
CACHE_DIR = "character_frames"
FRAME_WIDTH = 480
FRAME_SAMPLE = (120, 214)      # 比对用的小图（竖屏 9:16 左右；横屏也照样缩，只看比例）
SCENE_SAMPLE = (160, 90)
REF_MAX_WIDTH = 420

# ---------------------------------------------------------------- 阈值
CHROMA_MIN = 5.0            # 服装主色彩度低于它（黑 / 白 / 灰）：颜色没有区分度，这条带不判断
NO_SCENE_CHROMA_MIN = 8.0   # 片段没有带图的场景素材做对照时，要求更鲜明的颜色才判断
HUE_TOL = 30.0              # 色相差（度）
MATCH_CHROMA_ABS = 3.0      # 画面像素至少要有这么多彩度才算「有颜色」
MATCH_CHROMA_RATIO = 0.45   # 且至少是定妆图那件衣服彩度的 45%（暗场景会掉彩度）
PRESENT_MIN = 0.015         # 一帧里至少 1.5% 的像素是这个颜色才算「出现」
SCENE_COMMON = 0.12         # 场景图里这个颜色超过 12%：和场景太接近，判断不了
DARK_P90_L = 18.0           # 一帧亮度的 90 分位低于它：太暗，不算
LEAK_WHITE = 0.35           # 一帧里近白像素超过 35%：疑似混入定妆图（白底），不算
BANDS = (("upper", "上身", 0.22, 0.45), ("lower", "下身", 0.58, 0.82))

_LOCKS = tuple(threading.Lock() for _ in range(16))


# ---------------------------------------------------------------- 颜色换算（纯 Python）
def _lin(c: float) -> float:
    return ((c + 0.055) / 1.055) ** 2.4 if c > 0.04045 else c / 12.92


_LIN = [_lin(i / 255.0) for i in range(256)]
_WX, _WZ = 0.95047, 1.08883


def _f(t: float) -> float:
    return t ** (1.0 / 3.0) if t > 0.008856 else 7.787 * t + 16.0 / 116.0


def rgb_to_lab(r: int, g: int, b: int) -> tuple[float, float, float]:
    rl, gl, bl = _LIN[r], _LIN[g], _LIN[b]
    x = (0.4124 * rl + 0.3576 * gl + 0.1805 * bl) / _WX
    y = 0.2126 * rl + 0.7152 * gl + 0.0722 * bl
    z = (0.0193 * rl + 0.1192 * gl + 0.9505 * bl) / _WZ
    fx, fy, fz = _f(x), _f(y), _f(z)
    return 116.0 * fy - 16.0, 500.0 * (fx - fy), 200.0 * (fy - fz)


def lab_to_hex(lab: tuple[float, float, float]) -> str:
    L, a, b = lab
    fy = (L + 16.0) / 116.0
    fx, fz = fy + a / 500.0, fy - b / 200.0

    def inv(t: float) -> float:
        return t ** 3 if t ** 3 > 0.008856 else (t - 16.0 / 116.0) / 7.787

    x, y, z = inv(fx) * _WX, inv(fy), inv(fz) * _WZ
    rl = 3.2406 * x - 1.5372 * y - 0.4986 * z
    gl = -0.9689 * x + 1.8758 * y + 0.0415 * z
    bl = 0.0557 * x - 0.2040 * y + 1.0570 * z

    def gam(c: float) -> int:
        c = max(0.0, min(1.0, c))
        v = 1.055 * c ** (1 / 2.4) - 0.055 if c > 0.0031308 else 12.92 * c
        return max(0, min(255, round(v * 255)))

    return "#%02x%02x%02x" % (gam(rl), gam(gl), gam(bl))


def chroma_hue(lab: tuple[float, float, float]) -> tuple[float, float]:
    return math.hypot(lab[1], lab[2]), math.degrees(math.atan2(lab[2], lab[1])) % 360.0


def color_name(lab: tuple[float, float, float]) -> str:
    """Lab → 大致的中文颜色名（只给提示用）。"""
    L = lab[0]
    c, h = chroma_hue(lab)
    if c < CHROMA_MIN:
        return "黑色" if L < 22 else "深灰色" if L < 45 else "浅灰色" if L < 80 else "白色"
    if h < 15 or h >= 345:
        base = "玫红"
    elif h < 45:
        base = "红"
    elif h < 75:
        base = "褐" if L < 50 else "橙"
    elif h < 105:
        base = "土黄" if L < 45 else "黄"
    elif h < 170:
        base = "绿"
    elif h < 235:
        base = "青"
    elif h < 300:
        base = "蓝"
    else:
        base = "紫"
    prefix = "深" if L < 35 else "浅" if L > 70 else ""
    return f"{prefix}{base}色"


def lab_pixels(image, size: tuple[int, int] | None = None) -> list[tuple[float, float, float]]:
    from PIL import Image

    im = image.convert("RGB")
    if size:
        im = im.resize(size, Image.BILINEAR)
    cache: dict[tuple[int, int, int], tuple[float, float, float]] = {}
    out = []
    for px in (im.get_flattened_data() if hasattr(im, "get_flattened_data") else im.getdata()):
        v = cache.get(px)
        if v is None:
            v = rgb_to_lab(*px)
            cache[px] = v
        out.append(v)
    return out


# ---------------------------------------------------------------- 定妆图 → 服装签名
def _kmeans(points: list[tuple[float, float, float]], k: int = 3, iters: int = 12):
    """确定性 k-means：按亮度排序取分位点做初值。返回 [(中心, 权重)]，权重从大到小。"""
    if not points:
        return []
    pts = sorted(points)
    k = max(1, min(k, len(pts)))
    centers = [pts[int((i + 0.5) * len(pts) / k)] for i in range(k)]
    labels = [0] * len(pts)
    for _ in range(iters):
        sums = [[0.0, 0.0, 0.0, 0] for _ in range(k)]
        for i, p in enumerate(pts):
            best, bd = 0, 1e18
            for j, c in enumerate(centers):
                d = (p[0] - c[0]) ** 2 + (p[1] - c[1]) ** 2 + (p[2] - c[2]) ** 2
                if d < bd:
                    best, bd = j, d
            labels[i] = best
            s = sums[best]
            s[0] += p[0]
            s[1] += p[1]
            s[2] += p[2]
            s[3] += 1
        centers = [(s[0] / s[3], s[1] / s[3], s[2] / s[3]) if s[3] else centers[j] for j, s in enumerate(sums)]
    counts = [0] * k
    for lab_ in labels:
        counts[lab_] += 1
    pairs = [(centers[j], counts[j] / len(pts)) for j in range(k)]
    return sorted(pairs, key=lambda x: -x[1])


@dataclass
class Figure:
    left: int
    right: int
    top: int
    bottom: int

    @property
    def aspect(self) -> float:
        return (self.bottom - self.top + 1) / max(1, self.right - self.left)


@dataclass
class Signature:
    bands: list[dict] = field(default_factory=list)
    figures: int = 0
    fallback: bool = False


def _subsample(points: list, limit: int = 2400) -> list:
    if len(points) <= limit:
        return points
    step = len(points) / limit
    return [points[int(i * step)] for i in range(limit)]


def garment_signature(image) -> Signature:
    """定妆图（PIL）→ 上身 / 下身服装主色。"""
    w, h = image.size
    scale = max(1.0, w / REF_MAX_WIDTH)
    sw, sh = max(8, int(w / scale)), max(8, int(h / scale))
    px = lab_pixels(image, (sw, sh))
    border = px[: sw * 3] + px[-sw * 3:]
    bg = tuple(sorted(p[i] for p in border)[len(border) // 2] for i in range(3))
    fg = [((p[0] - bg[0]) ** 2 + (p[1] - bg[1]) ** 2 + (p[2] - bg[2]) ** 2) > 100.0 for p in px]
    col_frac = [sum(fg[y * sw + x] for y in range(sh)) / sh for x in range(sw)]
    figures: list[Figure] = []
    start = None
    for x, frac in enumerate(col_frac + [0.0]):
        if frac > 0.02 and start is None:
            start = x
        elif frac <= 0.02 and start is not None:
            rows = [y for y in range(sh) if any(fg[y * sw + xx] for xx in range(start, x))]
            if rows:
                fig = Figure(start, x, rows[0], rows[-1])
                if fig.aspect > 2.2 and (fig.bottom - fig.top) >= 0.5 * sh:
                    figures.append(fig)
            start = None
    sig = Signature(figures=len(figures))
    for key, label, p, q in BANDS:
        pts = []
        if figures:
            for fig in figures:
                fh = fig.bottom - fig.top + 1
                for y in range(int(fig.top + p * fh), int(fig.top + q * fh)):
                    row = y * sw
                    pts.extend(px[row + x] for x in range(fig.left, fig.right) if fg[row + x])
        else:
            sig.fallback = True
            y0, y1 = int(sh * (0.3 + (p - 0.22) * 0.7)), int(sh * (0.3 + (q - 0.22) * 0.7))
            for y in range(y0, min(sh, y1)):
                row = y * sw
                pts.extend(px[row + x] for x in range(sw) if fg[row + x])
        clusters = _kmeans(_subsample(pts))
        if not clusters:
            continue
        center, weight = clusters[0]
        c, hue = chroma_hue(center)
        sig.bands.append({
            "band": key, "label": label, "lab": [round(v, 2) for v in center],
            "chroma": round(c, 2), "hue": round(hue, 1), "weight": round(weight, 3),
            "hex": lab_to_hex(center), "name": color_name(center),
        })
    return sig


# ---------------------------------------------------------------- 画面
def match_ratio(pixels: list[tuple[float, float, float]], band: dict) -> float:
    """一帧里和这条带服装主色同色系的像素占比。"""
    if not pixels:
        return 0.0
    ref_c, ref_h = float(band["chroma"]), float(band["hue"])
    cmin = max(MATCH_CHROMA_ABS, MATCH_CHROMA_RATIO * ref_c)
    cmax = ref_c * 2.5 + 6.0
    hit = 0
    for L, a, b in pixels:
        if L <= 6.0:
            continue
        c = math.hypot(a, b)
        if c < cmin or c > cmax:
            continue
        dh = abs((math.degrees(math.atan2(b, a)) - ref_h + 180.0) % 360.0 - 180.0)
        if dh <= HUE_TOL:
            hit += 1
    return hit / len(pixels)


def frame_quality(pixels: list[tuple[float, float, float]]) -> dict:
    """一帧能不能用：太暗 / 白底（疑似混入定妆图）。"""
    if not pixels:
        return {"usable": False, "reason": "读不到画面"}
    ls = sorted(p[0] for p in pixels)
    p90 = ls[int(len(ls) * 0.9) - 1]
    white = sum(1 for L, a, b in pixels if L > 92 and math.hypot(a, b) < 5) / len(pixels)
    if white > LEAK_WHITE:
        return {"usable": False, "reason": "整帧大面积白底，疑似混进了定妆图，不算", "white": round(white, 3),
                "p90": round(p90, 1), "leak": True}
    if p90 < DARK_P90_L:
        return {"usable": False, "reason": "画面太暗，看不清颜色", "white": round(white, 3), "p90": round(p90, 1)}
    return {"usable": True, "reason": "", "white": round(white, 3), "p90": round(p90, 1)}


def _pct(v: float) -> str:
    return f"{v * 100:.1f}%"


def judge_character(name: str, sig: Signature, frames: list[list], scene_pixels: list[list] | None = None) -> dict:
    """一个角色 → {status: passed|warn|unknown, message, bands:[...]}。frames 只传可用帧的像素。"""
    has_scene = bool(scene_pixels)
    if not sig.bands:
        return {"status": "unknown", "message": f"{name}：定妆图里没认出服装区域，无法比对", "bands": []}
    if not frames:
        return {"status": "unknown", "message": f"{name}：没有可用的画面（太暗或都是白底）", "bands": []}
    bands_out = []
    for band in sig.bands:
        item = dict(band)
        scene = max((match_ratio(sp, band) for sp in scene_pixels), default=0.0) if has_scene else None
        threshold = max(PRESENT_MIN, 0.5 * scene) if scene is not None else PRESENT_MIN
        need_chroma = CHROMA_MIN if has_scene else NO_SCENE_CHROMA_MIN
        ratios = [match_ratio(fp, band) for fp in frames]
        present = sum(1 for r in ratios if r >= threshold)
        item.update({"scene_ratio": None if scene is None else round(scene, 4), "threshold": round(threshold, 4),
                     "ratios": [round(r, 4) for r in ratios], "present": present, "frames": len(frames)})
        label = f"{band['label']}的{band['name']}"
        if band["chroma"] < need_chroma:
            item.update(judged=False, status="unknown",
                        reason=f"{label}偏灰暗，颜色没有区分度" + ("" if has_scene else "（这段没有场景图做对照）"))
        elif scene is not None and scene > SCENE_COMMON:
            item.update(judged=False, status="unknown", reason=f"{label}和场景本身的颜色太接近（场景里占 {_pct(scene)}）")
        elif present == 0 or (len(frames) >= 4 and present == 1):
            item.update(judged=True, status="warn",
                        reason=f"{label}在 {len(frames)} 帧里{'都' if present == 0 else '只有 1 帧'}几乎看不到"
                               f"（最多 {_pct(max(ratios))}，通常应 ≥ {_pct(threshold)}）")
        else:
            item.update(judged=True, status="passed", reason=f"{label}在 {present}/{len(frames)} 帧里出现")
        bands_out.append(item)
    judged = [b for b in bands_out if b["judged"]]
    warns = [b for b in judged if b["status"] == "warn"]
    if warns:
        return {"status": "warn", "bands": bands_out,
                "message": f"{name}：" + "；".join(b["reason"] for b in warns) + "，可能换了衣服或颜色，建议看一眼"}
    if judged:
        return {"status": "passed", "bands": bands_out,
                "message": f"{name}：" + "；".join(b["reason"] for b in judged)}
    return {"status": "unknown", "bands": bands_out,
            "message": f"{name}：" + "；".join(b["reason"] for b in bands_out) + "，代码比对分辨不出，可以用 AI 复核"}


def summarize(characters: list[dict], frames_info: list[dict]) -> dict:
    """各角色结论 → 片段结论。最高只到 warn（黄）。"""
    if not characters:
        return {"status": "skipped", "message": "这段没有带定妆图的角色，不需要检查"}
    usable = sum(1 for f in frames_info if f.get("usable"))
    leaks = sum(1 for f in frames_info if f.get("leak"))
    tail = f"（抽 {len(frames_info)} 帧，可用 {usable} 帧" + (f"，{leaks} 帧疑似混入定妆图" if leaks else "") + "）"
    warns = [c for c in characters if c["status"] == "warn"]
    passed = [c for c in characters if c["status"] == "passed"]
    unknown = [c for c in characters if c["status"] == "unknown"]
    if warns:
        return {"status": "warn", "message": "；".join(c["message"] for c in warns) + tail}
    if passed:
        extra = ("；" + "、".join(c["name"] for c in unknown) + " 代码分辨不出") if unknown else ""
        return {"status": "passed", "message": "服装颜色和定妆图一致：" + "、".join(c["name"] for c in passed) + extra + tail}
    return {"status": "unknown", "message": "；".join(c["message"] for c in unknown) + tail}


def check_images(characters: list[dict], frame_images: list, scene_images: list | None = None) -> dict:
    """纯函数入口（PIL 图）：characters = [{asset_id, name, image}]。返回 summarize + 每帧 / 每角色细节。"""
    frames_info = []
    usable_pixels = []
    for im in frame_images:
        px = lab_pixels(im, FRAME_SAMPLE if im.width <= im.height else (FRAME_SAMPLE[1], FRAME_SAMPLE[0]))
        q = frame_quality(px)
        frames_info.append(q)
        if q["usable"]:
            usable_pixels.append(px)
    scene_pixels = [lab_pixels(s, SCENE_SAMPLE if s.width >= s.height else (SCENE_SAMPLE[1], SCENE_SAMPLE[0]))
                    for s in (scene_images or [])]
    results = []
    for ch in characters:
        sig = garment_signature(ch["image"])
        out = judge_character(ch["name"], sig, usable_pixels, scene_pixels)
        results.append({"asset_id": ch.get("asset_id", ""), "name": ch["name"], "fallback": sig.fallback,
                        "figures": sig.figures, **out})
    return {**summarize(results, frames_info), "characters": results, "frames": frames_info}


# ---------------------------------------------------------------- 抽帧（起进程）
def sample_times(duration: float, video_url: str) -> list[tuple[str, float]]:
    """首 / 中 / 尾 + 两个按地址确定的位置（同一成片每次一样，缓存能命中）。"""
    d = max(0.0, float(duration or 0))
    seed = int(hashlib.sha1((video_url or "").encode("utf-8")).hexdigest()[:8], 16)
    r1 = 0.15 + (seed % 1000) / 1000 * 0.25          # 15%~40%
    r2 = 0.60 + ((seed // 1000) % 1000) / 1000 * 0.25  # 60%~85%
    out = [("head", 0.0)]
    if d > 0.6:
        out += [("t", round(d * r1, 3)), ("t", round(d * 0.5, 3)), ("t", round(d * r2, 3))]
    out.append(("tail", d))
    return out


def build_seek_cmd(ffmpeg: str, src: str, dest: str, at_sec: float, width: int = FRAME_WIDTH) -> list[str]:
    scale = f"scale=w=min({int(width)}\\,iw):h=-2"
    return [ffmpeg, "-y", "-loglevel", "error", "-ss", f"{max(0.0, at_sec):.3f}", "-i", src,
            "-frames:v", "1", "-vf", scale, "-q:v", "3", dest]


@dataclass
class Grabbed:
    kind: str
    at: float
    url: str
    path: Path


def _cache_file(key: str) -> Path:
    from app.services import storage

    return storage.static_root() / CACHE_DIR / key[:2] / f"{key}.jpg"


def grab_frames(video_url: str, duration: float, *, runner=None, ffmpeg: str | None = None) -> list[Grabbed]:
    """按 sample_times 抽帧（带缓存）。失败抛 junction_frames.FrameError / FfmpegMissing（中文消息）。"""
    from app.services import junction_frames as jf
    from app.services import storage

    src, local = jf._source(video_url)  # noqa: SLF001 —— 同一套地址解析
    stamp = jf.file_stamp(local)
    binary = None
    out: list[Grabbed] = []
    for kind, at in sample_times(duration, video_url):
        key = jf.cache_key(video_url, f"cc:{kind}:{at:.3f}", stamp)
        dest = _cache_file(key)
        if not (dest.is_file() and dest.stat().st_size > 0):
            binary = binary or ffmpeg or jf.locate_ffmpeg()
            if not binary:
                raise jf.FfmpegMissing()
            if kind == "head":
                cmd_for = lambda tmp: jf.build_grab_cmd(binary, src, tmp, at="head")  # noqa: E731
            elif kind == "tail":
                cmd_for = lambda tmp: jf.build_grab_cmd(binary, src, tmp, at="tail")  # noqa: E731
            else:
                cmd_for = lambda tmp, at=at: build_seek_cmd(binary, src, tmp, at)  # noqa: E731
            lock = _LOCKS[int(key[:4], 16) % len(_LOCKS)]
            with lock:
                if not (dest.is_file() and dest.stat().st_size > 0):
                    dest.parent.mkdir(parents=True, exist_ok=True)
                    tmp = dest.with_name(f"{key}.{threading.get_ident()}.tmp.jpg")
                    try:
                        (runner or jf._run)(cmd_for(str(tmp)))  # noqa: SLF001
                        if not tmp.is_file() or tmp.stat().st_size == 0:
                            raise jf.FrameError("抽帧失败：ffmpeg 没有输出画面（视频可能没有画面轨）")
                        os.replace(tmp, dest)
                    finally:
                        if tmp.exists():
                            tmp.unlink(missing_ok=True)
        out.append(Grabbed(kind=kind, at=at, url=storage.public_url(dest), path=dest))
    return out


def thresholds() -> dict:
    return {"chroma_min": CHROMA_MIN, "no_scene_chroma_min": NO_SCENE_CHROMA_MIN, "hue_tol": HUE_TOL,
            "present_min": PRESENT_MIN, "scene_common": SCENE_COMMON, "dark_p90_l": DARK_P90_L,
            "leak_white": LEAK_WHITE}
