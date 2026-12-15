"""衔接抽帧核验：上一镜尾帧 ↔ 本镜第 0 秒画面，用代码比对，不调模型。

两部分：
1. **抽帧**（`tail_frame` / `head_frame`）：ffmpeg 取上一镜最后一帧（已有 last_frame_url
   就直接复用）和本镜第 0 秒画面，落到 static 下的 `junction_frames/`。
   缓存键 = 视频 url + 取帧位置 + 本地文件的大小 / 修改时间：视频没变就不重复抽。
   ffmpeg 的查找复用 `video_concat.locate_binary`（不改那个文件）。
2. **比对**（`compare_frames` / `judge`）：PIL 低成本特征（后端没有 numpy 依赖，只用 Pillow）：
   - 同机位连续：尾帧和首帧应几乎是同一张图 → 比感知哈希（dHash）+ 颜色直方图，差异大标红；
   - 同场切镜：构图本来就不同，只比整体亮度和冷暖色调（光线时段一致），差异过大标黄；
   - 换场 / 时间跳跃：不比画面，直接通过。

本模块顶层不 import `app.config` / 数据库：纯函数部分可以离线测试（tests/test_junction_frames.py
用合成图片）；真正要读配置 / 起进程时才在函数里延迟导入。
"""

from __future__ import annotations

import hashlib
import os
import threading
from dataclasses import dataclass
from pathlib import Path

# 11-25：用户定了本机不装 ffmpeg，文案不再引导安装
FFMPEG_MISSING_MESSAGE = (
    "本机没有可用的 ffmpeg（视频处理组件），抽帧核验衔接做不了，衔接请直接看成片判断。"
    "如果电脑上其实已有 ffmpeg，可在 backend\\.env 里把 FFMPEG_PATH 写成 ffmpeg.exe 的完整路径，重启后端生效"
)

CACHE_DIR = "junction_frames"
FRAME_WIDTH = 480          # 抽出来的帧最长只要 480 宽：够浮层并排看，也够比对
GRAB_TIMEOUT_SEC = 60
TAIL_SEEK_SEC = 0.5        # 尾帧：从结尾前 0.5 秒开始解码，-update 1 留下真正的最后一帧

# ---------------------------------------------------------------- 阈值（全部是 0~1 的比例）
# 比对前两张图都缩到同一尺寸，所以阈值和原始分辨率 / 画幅无关。
#
# dHash：灰度缩到 9×8，每行相邻像素比大小得 64 位；两图位不同的比例 = hash 差异。
#   同一帧重编码 ≈ 0～0.06；人物小幅动作 ≈ 0.1～0.2；完全不同的画面 ≈ 0.4～0.6（随机 0.5）。
# 颜色直方图：RGB 各 16 档、归一化后的 L1 距离 / 2，0 = 分布相同，1 = 完全不重叠。
#   同一帧 ≈ 0～0.05；同场景小动作 ≈ 0.1～0.2；换了场景 / 光线 ≈ 0.4 以上。
CONT_HASH_FAIL = 0.32      # 同机位连续：hash 差异超过它 → 红「首帧没接上上一镜」
CONT_HIST_FAIL = 0.45      # 同机位连续：颜色分布差异超过它 → 红
CONT_HASH_WARN = 0.20      # 同机位连续：介于 WARN～FAIL → 黄「有出入，建议看一眼」
CONT_HIST_WARN = 0.25
# 同场切镜：构图、景别都会变，只看整体光线：
#   亮度 = 平均灰度 / 255 的差；同一时段的正反打一般 < 0.1，白天切到夜里 > 0.3。
#   冷暖 = (R-灰度, B-灰度) 均值向量的距离 / 255；暖黄灯光切到冷蓝月光 ≈ 0.15 以上。
CUT_LUMA_WARN = 0.20       # 亮度差超过它 → 黄「光线或色调跳变」
CUT_CAST_WARN = 0.10       # 冷暖偏色差超过它 → 黄「光线或色调跳变」
DARK_LUMA = 14 / 255       # 平均亮度低于它算黑场（淡入淡出）：不比，标黄「画面过暗无法比对」

SAME_SHOT_KINDS = ("continuous",)
SAME_SCENE_CUT_KINDS = ("cut",)
SKIP_KINDS = ("scene_change", "time_jump")

_LOCKS = tuple(threading.Lock() for _ in range(16))


class FrameError(RuntimeError):
    """抽帧失败（消息已是中文，可以直接展示）。"""


class FfmpegMissing(FrameError):
    def __init__(self) -> None:
        super().__init__(FFMPEG_MISSING_MESSAGE)


@dataclass
class Frame:
    url: str            # /static/... 对外地址
    path: Path          # 本地文件
    cached: bool = False
    reused: bool = False  # 复用了片段已有的 last_frame_url


# ---------------------------------------------------------------- 纯函数：命令 / 缓存键
def cache_key(video_url: str, at: str, stamp: str = "") -> str:
    """视频 url + 取帧位置（head / tail）+ 文件指纹 → 缓存文件名。"""
    raw = f"{(video_url or '').strip()}|{at}|{stamp}"
    return hashlib.sha1(raw.encode("utf-8")).hexdigest()[:24]


def file_stamp(path: Path | None) -> str:
    """本地文件的大小 + 修改时间（同名覆盖重出时缓存也会失效）；拿不到返回空串。"""
    try:
        st = Path(path).stat() if path is not None else None
    except OSError:
        return ""
    return f"{st.st_size}-{st.st_mtime_ns}" if st is not None else ""


def build_grab_cmd(ffmpeg: str, src: str, dest: str, *, at: str, width: int = FRAME_WIDTH) -> list[str]:
    """抽一帧的 ffmpeg 命令。at = head（第 0 秒）/ tail（最后一帧）。"""
    scale = f"scale=w=min({int(width)}\\,iw):h=-2"
    if at == "head":
        return [ffmpeg, "-y", "-loglevel", "error", "-i", src,
                "-frames:v", "1", "-vf", scale, "-q:v", "3", dest]
    if at == "tail":
        # -sseof 从结尾前一点开始解，-update 1 让 image2 每帧覆盖写同一张图 → 留下的是最后一帧
        return [ffmpeg, "-y", "-loglevel", "error", "-sseof", f"-{TAIL_SEEK_SEC}", "-i", src,
                "-vf", scale, "-update", "1", "-q:v", "3", dest]
    raise ValueError(f"未知的取帧位置：{at}")


# ---------------------------------------------------------------- 抽帧（起进程）
def locate_ffmpeg(configured: str | None = None) -> str | None:
    """ffmpeg 真实路径，找不到 None。

    不传配置：走 media_tools（.env FFMPEG_PATH → PATH → imageio-ffmpeg 自带，q1125d）；
    传了配置：只按传入的值找（video_concat.locate_binary，测试用）。
    """
    from app.services.video_concat import locate_binary

    if configured is None:
        from app.services import media_tools

        return media_tools.ffmpeg_exe()
    return locate_binary(configured)


def ffmpeg_message() -> str | None:
    """ffmpeg 可用返回 None，不可用返回中文提示。"""
    try:
        return None if locate_ffmpeg() else FFMPEG_MISSING_MESSAGE
    except Exception:  # noqa: BLE001
        return FFMPEG_MISSING_MESSAGE


def _run(cmd: list[str]) -> None:
    import subprocess  # 延迟导入：离线校验环境禁用了 subprocess

    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    try:
        proc = subprocess.run(cmd, capture_output=True, timeout=GRAB_TIMEOUT_SEC, creationflags=flags)
    except FileNotFoundError as exc:
        raise FfmpegMissing() from exc
    except subprocess.TimeoutExpired as exc:
        raise FrameError("抽帧超时（视频文件可能损坏或远程地址太慢）") from exc
    if proc.returncode != 0:
        tail = (proc.stderr or b"").decode("utf-8", "ignore").strip().splitlines()
        raise FrameError("抽帧失败：" + ((tail[-1] if tail else "ffmpeg 返回错误")[:160]))


def _source(video_url: str) -> tuple[str, Path | None]:
    """视频 url → ffmpeg 输入（本地路径或 http 地址）和本地路径。"""
    from app.services import storage

    url = (video_url or "").strip()
    if not url:
        raise FrameError("还没有成片视频")
    local = storage.local_path(url)
    if local is not None:
        if not local.is_file():
            raise FrameError("成片视频文件不存在（可能被删除或移动了）")
        return str(local), local
    if url.startswith(("http://", "https://")):
        return url, None
    raise FrameError("无法识别的视频地址")


def _cache_file(key: str) -> Path:
    from app.services import storage

    return storage.static_root() / CACHE_DIR / key[:2] / f"{key}.jpg"


def grab(video_url: str, at: str, *, runner=None, ffmpeg: str | None = None) -> Frame:
    """抽一帧（带缓存）。失败抛 FrameError / FfmpegMissing（中文消息）。"""
    from app.services import storage

    src, local = _source(video_url)
    key = cache_key(video_url, at, file_stamp(local))
    dest = _cache_file(key)
    if dest.is_file() and dest.stat().st_size > 0:
        return Frame(url=storage.public_url(dest), path=dest, cached=True)
    binary = ffmpeg or locate_ffmpeg()
    if not binary:
        raise FfmpegMissing()
    lock = _LOCKS[int(key[:4], 16) % len(_LOCKS)]
    with lock:
        if dest.is_file() and dest.stat().st_size > 0:
            return Frame(url=storage.public_url(dest), path=dest, cached=True)
        dest.parent.mkdir(parents=True, exist_ok=True)
        tmp = dest.with_name(f"{key}.{threading.get_ident()}.tmp.jpg")
        try:
            (runner or _run)(build_grab_cmd(binary, src, str(tmp), at=at))
            if not tmp.is_file() or tmp.stat().st_size == 0:
                raise FrameError("抽帧失败：ffmpeg 没有输出画面（视频可能没有画面轨）")
            os.replace(tmp, dest)
        finally:
            if tmp.exists():
                tmp.unlink(missing_ok=True)
    return Frame(url=storage.public_url(dest), path=dest)


def tail_frame(video_url: str, last_frame_url: str = "", **kw) -> Frame:
    """上一镜尾帧：片段已有 last_frame_url（出片时存的接戏帧）且文件在 → 直接复用。"""
    from app.services import storage

    existing = (last_frame_url or "").strip()
    if existing:
        local = storage.local_path(existing)
        if local is not None and local.is_file() and local.stat().st_size > 0:
            return Frame(url=storage.public_url(local), path=local, reused=True)
    return grab(video_url, "tail", **kw)


def head_frame(video_url: str, **kw) -> Frame:
    """本镜第 0 秒画面。"""
    return grab(video_url, "head", **kw)


# ---------------------------------------------------------------- 纯函数：特征与比对
def _hist_mean(channel: list[int]) -> float:
    count = sum(channel)
    return sum(i * n for i, n in enumerate(channel)) / count if count else 0.0


def features(image) -> dict:
    """一张 PIL 图 → 比对用的小特征（全部是 Python 列表 / 浮点，不依赖 numpy）。"""
    from PIL import Image

    im = image.convert("RGB")
    small = im.resize((64, 36), Image.BILINEAR)
    gray = small.convert("L")
    _g = gray.resize((9, 8), Image.BILINEAR)
    dh = list(_g.get_flattened_data() if hasattr(_g, "get_flattened_data") else _g.getdata())
    bits = [dh[r * 9 + c] > dh[r * 9 + c + 1] for r in range(8) for c in range(8)]
    hist = small.histogram()  # R 256 + G 256 + B 256
    bins: list[float] = []
    total = 64 * 36
    for ch in range(3):
        channel = hist[ch * 256:(ch + 1) * 256]
        bins.extend(sum(channel[i * 16:(i + 1) * 16]) / total for i in range(16))
    r, g, b = (_hist_mean(hist[ch * 256:(ch + 1) * 256]) for ch in range(3))
    luma = _hist_mean(gray.histogram())
    return {"bits": bits, "hist": bins, "luma": luma / 255.0,
            "cast": ((r - luma) / 255.0, (b - luma) / 255.0)}


def distances(a: dict, b: dict) -> dict:
    """两组特征之间的差异（0~1）。"""
    hash_dist = sum(1 for x, y in zip(a["bits"], b["bits"]) if x != y) / max(1, len(a["bits"]))
    hist_dist = sum(abs(x - y) for x, y in zip(a["hist"], b["hist"])) / 2 / 3
    luma_diff = abs(a["luma"] - b["luma"])
    cast_diff = ((a["cast"][0] - b["cast"][0]) ** 2 + (a["cast"][1] - b["cast"][1]) ** 2) ** 0.5
    return {"hash": round(hash_dist, 4), "hist": round(hist_dist, 4),
            "luma": round(luma_diff, 4), "cast": round(cast_diff, 4),
            "dark": min(a["luma"], b["luma"]) < DARK_LUMA}


def _pct(value: float) -> str:
    return f"{round(value * 100)}%"


def judge(kind: str, d: dict | None) -> dict:
    """衔接类型 + 差异 → {status: passed|warn|failed, message}。d 可为空（换场 / 跳时不比）。"""
    if kind in SKIP_KINDS:
        return {"status": "passed", "message": "换场 / 时间跳跃：重新建立开场，不比画面"}
    if d is None:
        return {"status": "warn", "message": "没有可比对的画面"}
    if d.get("dark"):
        return {"status": "warn", "message": "有一帧几乎全黑（淡入淡出或黑场），无法比对画面，请人工看一眼"}
    if kind in SAME_SHOT_KINDS:
        detail = f"画面结构差 {_pct(d['hash'])}、颜色分布差 {_pct(d['hist'])}"
        if d["hash"] > CONT_HASH_FAIL or d["hist"] > CONT_HIST_FAIL:
            return {"status": "failed", "message": f"首帧没接上上一镜：{detail}"}
        if d["hash"] > CONT_HASH_WARN or d["hist"] > CONT_HIST_WARN:
            return {"status": "warn", "message": f"首帧和上一镜尾帧有出入（{detail}），建议看一眼"}
        return {"status": "passed", "message": "首帧与上一镜尾帧一致"}
    # 同场切镜（以及未知类型）：只比光线
    if d["luma"] > CUT_LUMA_WARN or d["cast"] > CUT_CAST_WARN:
        return {"status": "warn",
                "message": f"光线或色调跳变：亮度差 {_pct(d['luma'])}、冷暖偏色差 {_pct(d['cast'])}（同一场戏通常应保持一致）"}
    return {"status": "passed", "message": "同场切镜：光线和色调一致"}


def compare_frames(prev_image, cur_image, kind: str) -> dict:
    """两张 PIL 图 + 衔接类型 → judge 结果，附 metrics。"""
    if kind in SKIP_KINDS:
        return {**judge(kind, None), "metrics": {}}
    d = distances(features(prev_image), features(cur_image))
    return {**judge(kind, d), "metrics": d}


def compare_files(prev_path: Path, cur_path: Path, kind: str) -> dict:
    from PIL import Image

    try:
        with Image.open(prev_path) as a, Image.open(cur_path) as b:
            return compare_frames(a, b, kind)
    except OSError as exc:
        raise FrameError("抽出的帧无法读取") from exc


def thresholds() -> dict:
    """给界面 / 交接文档看的阈值。"""
    return {
        "continuous": {"hash_fail": CONT_HASH_FAIL, "hist_fail": CONT_HIST_FAIL,
                       "hash_warn": CONT_HASH_WARN, "hist_warn": CONT_HIST_WARN},
        "cut": {"luma_warn": CUT_LUMA_WARN, "cast_warn": CUT_CAST_WARN},
        "dark_luma": round(DARK_LUMA, 4),
    }
