"""统一决定用哪个 ffmpeg / ffprobe（11-25 q1125d：本机不单独装 ffmpeg，改用 imageio-ffmpeg 自带的程序）。

查找顺序（ffmpeg）：
1. `.env` 里的 FFMPEG_PATH —— 只有写的不是默认的 `ffmpeg` 时才算「明确指定」（来源 env）；
   写了但找不到，记一句说明，继续往下找，不抛错；
2. PATH 里的 `ffmpeg`（来源 path；Linux 容器 apt 装的就是这条）；
3. `imageio_ffmpeg.get_ffmpeg_exe()`，pip 包 imageio-ffmpeg 自带的程序（来源 imageio）。

ffprobe：imageio-ffmpeg **不带 ffprobe**。顺序是 `.env` 的 FFPROBE_PATH → PATH →
ffmpeg 同目录下的 ffprobe（来源 sibling）；都没有就是 None，取时长 / 分辨率 / 帧率 /
有没有音轨时改用 `ffmpeg -hide_banner -i 文件` 解析 stderr（`parse_ffmpeg_info`，纯函数）。

结果缓存在进程里（找不到的结果 60 秒后重查一次，找到的一直用）；任何一步出错都不抛异常。
本模块顶层不 import `app.config`（要 pydantic），设备上的 Python / 离线测试也能单独导入。
"""

from __future__ import annotations

import logging
import os
import re
import shutil
import threading
import time
from collections.abc import Callable
from pathlib import Path

log = logging.getLogger(__name__)

SOURCE_ENV = "env"
SOURCE_PATH = "path"
SOURCE_IMAGEIO = "imageio"
SOURCE_SIBLING = "sibling"

SOURCE_TEXT = {
    SOURCE_ENV: "backend\\.env 里的 FFMPEG_PATH / FFPROBE_PATH",
    SOURCE_PATH: "系统 PATH",
    SOURCE_IMAGEIO: "Python 包 imageio-ffmpeg 自带",
    SOURCE_SIBLING: "和 ffmpeg 同一个文件夹",
}

# 这些写法等于「没指定」，走 PATH / imageio
_DEFAULT_NAMES = {"", "ffmpeg", "ffmpeg.exe", "ffprobe", "ffprobe.exe"}
_NEGATIVE_TTL_SEC = 60.0

_lock = threading.Lock()
_cache: dict[tuple[str, str], tuple[float, dict]] = {}


def _clean(value: object) -> str:
    return str(value or "").strip().strip('"').strip("'").strip()


def _imageio_exe() -> str | None:
    """imageio-ffmpeg 自带的 ffmpeg；包没装 / 程序缺失 / 跑不起来都返回 None。"""
    try:
        import imageio_ffmpeg  # type: ignore[import-not-found]
    except Exception:  # noqa: BLE001 —— 没装就是没有
        return None
    try:
        exe = imageio_ffmpeg.get_ffmpeg_exe()
    except Exception:  # noqa: BLE001 —— RuntimeError: No ffmpeg exe could be found
        return None
    exe = _clean(exe)
    try:
        return exe if exe and os.path.isfile(exe) else None
    except Exception:  # noqa: BLE001
        return None


def _safe(fn: Callable[[str], object], arg: str) -> object:
    try:
        return fn(arg)
    except Exception:  # noqa: BLE001
        return None


# ---------------------------------------------------------------- 纯函数：查找（查找器可注入）


def find_ffmpeg(
    configured: str | None,
    *,
    which: Callable[[str], str | None] = shutil.which,
    is_file: Callable[[str], bool] = os.path.isfile,
    imageio: Callable[[], str | None] = _imageio_exe,
) -> dict:
    """返回 {"path": 路径或 None, "source": env/path/imageio/None, "note": 说明或 None}。不抛异常。"""
    name = _clean(configured)
    note = None
    if name.lower() not in _DEFAULT_NAMES:
        if _safe(is_file, name):
            return {"path": name, "source": SOURCE_ENV, "note": None}
        hit = _safe(which, name)
        if hit:
            return {"path": str(hit), "source": SOURCE_ENV, "note": None}
        note = f"backend\\.env 里的 FFMPEG_PATH（{name}）找不到这个文件，已改用别的 ffmpeg"
    hit = _safe(which, name if name.lower() in ("ffmpeg", "ffmpeg.exe") else "ffmpeg")
    if hit:
        return {"path": str(hit), "source": SOURCE_PATH, "note": note}
    try:
        exe = imageio()
    except Exception:  # noqa: BLE001
        exe = None
    if exe:
        return {"path": str(exe), "source": SOURCE_IMAGEIO, "note": note}
    return {"path": None, "source": None, "note": note}


def find_ffprobe(
    configured: str | None,
    ffmpeg_path: str | None = None,
    *,
    which: Callable[[str], str | None] = shutil.which,
    is_file: Callable[[str], bool] = os.path.isfile,
) -> dict:
    """ffprobe：.env → PATH → ffmpeg 同目录。找不到 path=None（调用方改用 ffmpeg -i 解析）。"""
    name = _clean(configured)
    note = None
    if name.lower() not in _DEFAULT_NAMES:
        if _safe(is_file, name):
            return {"path": name, "source": SOURCE_ENV, "note": None}
        hit = _safe(which, name)
        if hit:
            return {"path": str(hit), "source": SOURCE_ENV, "note": None}
        note = f"backend\\.env 里的 FFPROBE_PATH（{name}）找不到这个文件"
    hit = _safe(which, name if name.lower() in ("ffprobe", "ffprobe.exe") else "ffprobe")
    if hit:
        return {"path": str(hit), "source": SOURCE_PATH, "note": note}
    if ffmpeg_path:
        try:
            ff = Path(ffmpeg_path)
            candidate = str(ff.with_name("ffprobe" + ff.suffix))
        except Exception:  # noqa: BLE001
            candidate = ""
        if candidate and _safe(is_file, candidate):
            return {"path": candidate, "source": SOURCE_SIBLING, "note": note}
    return {"path": None, "source": None, "note": note}


# ---------------------------------------------------------------- 带缓存的查找


def _configured() -> tuple[str, str]:
    try:
        from app.config import get_settings  # 延迟导入：纯函数部分不依赖配置

        s = get_settings()
        return str(s.ffmpeg_path or ""), str(s.ffprobe_path or "")
    except Exception:  # noqa: BLE001 —— 配置读不出来时按环境变量 / 默认名找
        return os.environ.get("FFMPEG_PATH", "ffmpeg"), os.environ.get("FFPROBE_PATH", "ffprobe")


def _empty() -> dict:
    return {"ffmpeg": None, "source": None, "ffprobe": None, "ffprobe_source": None, "note": None}


def tools(ffmpeg_cfg: str | None = None, ffprobe_cfg: str | None = None, *, refresh: bool = False) -> dict:
    """{"ffmpeg", "source", "ffprobe", "ffprobe_source", "note"}。不传配置就读 .env / 后台配置。不抛异常。"""
    try:
        if ffmpeg_cfg is None or ffprobe_cfg is None:
            a, b = _configured()
            ffmpeg_cfg = a if ffmpeg_cfg is None else ffmpeg_cfg
            ffprobe_cfg = b if ffprobe_cfg is None else ffprobe_cfg
        key = (_clean(ffmpeg_cfg), _clean(ffprobe_cfg))
        now = time.monotonic()
        with _lock:
            hit = _cache.get(key)
        if hit and not refresh:
            stamp, value = hit
            if value.get("ffmpeg") or now - stamp < _NEGATIVE_TTL_SEC:
                return dict(value)
        ff = find_ffmpeg(key[0])
        fp = find_ffprobe(key[1], ff.get("path"))
        notes = [n for n in (ff.get("note"), fp.get("note")) if n]
        value = {
            "ffmpeg": ff.get("path"),
            "source": ff.get("source"),
            "ffprobe": fp.get("path"),
            "ffprobe_source": fp.get("source"),
            "note": "；".join(notes) or None,
        }
        with _lock:
            first = key not in _cache
            _cache[key] = (now, value)
        if first or refresh:
            try:
                log.info(
                    "视频处理组件：ffmpeg=%s（来源 %s），ffprobe=%s%s",
                    value["ffmpeg"] or "没有",
                    value["source"] or "-",
                    value["ffprobe"] or "没有（取时长 / 分辨率改用 ffmpeg -i）",
                    f"；{value['note']}" if value["note"] else "",
                )
            except Exception:  # noqa: BLE001
                pass
        return dict(value)
    except Exception:  # noqa: BLE001
        return _empty()


def refresh() -> dict:
    """清缓存重查（改了 .env 又不想重启时用；正常重启后端即可）。"""
    with _lock:
        _cache.clear()
    return tools(refresh=True)


def ffmpeg_exe(configured: str | None = None) -> str | None:
    return tools(configured, None).get("ffmpeg") if configured is not None else tools().get("ffmpeg")


def ffprobe_exe(configured: str | None = None) -> str | None:
    return tools(None, configured).get("ffprobe") if configured is not None else tools().get("ffprobe")


def ffmpeg_bin(configured: str | None = None) -> str:
    """给老调用方：找到了返回路径；找不到原样返回配置值（起进程时报 FileNotFoundError，由调用方降级）。"""
    return ffmpeg_exe(configured) or _clean(configured) or "ffmpeg"


def ffprobe_bin(configured: str | None = None) -> str:
    return ffprobe_exe(configured) or _clean(configured) or "ffprobe"


def status() -> dict:
    """给 /tasks/_/capabilities 用：ok = 有 ffmpeg（ffprobe 不是必需的，没有就用 ffmpeg -i）。"""
    t = tools()
    ok = bool(t.get("ffmpeg"))
    return {
        "ok": ok,
        "ffmpeg": t.get("ffmpeg"),
        "source": t.get("source"),
        "source_text": SOURCE_TEXT.get(t.get("source") or ""),
        "ffprobe": t.get("ffprobe"),
        "ffprobe_source": t.get("ffprobe_source"),
        "probe_via": ("ffprobe" if t.get("ffprobe") else "ffmpeg") if ok or t.get("ffprobe") else None,
        "note": t.get("note"),
    }


# ---------------------------------------------------------------- 纯函数：解析 ffmpeg -i 的 stderr

_DURATION_RE = re.compile(r"Duration:\s*(N/A|(\d+):(\d{1,2}):(\d{1,2}(?:\.\d+)?))")
_STREAM_RE = re.compile(
    r"^\s*Stream\s+#\d+:(\d+)(?:\[[^\]]*\])?(?:\([^)]*\))?:\s*(Video|Audio|Subtitle|Data|Attachment):\s*(.*)$",
    re.M,
)
_SIZE_RE = re.compile(r"(?:^|[\s,])(\d{1,5})x(\d{1,5})(?=$|[\s,\[])")
_FPS_RE = re.compile(r"(?:^|[\s,])(\d+(?:\.\d+)?)(k?)\s+fps\b")
_TBR_RE = re.compile(r"(?:^|[\s,])(\d+(?:\.\d+)?)(k?)\s+tbr\b")
# ffmpeg 打印帧率保留两位小数：23.98 其实是 24000/1001
_NTSC_DISPLAY = {23.98: 23.976, 29.97: 29.97, 47.95: 47.952, 59.94: 59.94, 119.88: 119.88}
_ERROR_HINTS = (
    "No such file or directory",
    "Invalid data found when processing input",
    "moov atom not found",
    "Permission denied",
    "does not contain any stream",
    "Error opening input",
    "Invalid argument",
)


def _num(text: str, kilo: str = "") -> float:
    try:
        value = float(text)
    except (TypeError, ValueError):
        return 0.0
    return value * 1000 if kilo else value


def parse_ffmpeg_info(stderr: str | bytes | None) -> dict:
    """`ffmpeg -hide_banner -i 文件` 的 stderr → 媒体信息。纯函数，不抛异常。

    返回 {"ok", "duration", "width", "height", "fps", "has_video", "has_audio",
          "video_codec", "audio_codec", "streams", "error"}：
    - ok：认出了 `Input #0`；
    - duration：秒（`Duration: N/A` 时 None）；fps：优先 `xx fps`，没有用 `xx tbr`；
    - 封面图（mp3 里的 `(attached pic)`）不算画面流。
    """
    info: dict = {
        "ok": False, "duration": None, "width": 0, "height": 0, "fps": 0.0,
        "has_video": False, "has_audio": False, "video_codec": None, "audio_codec": None,
        "streams": [], "error": None,
    }
    try:
        text = stderr.decode("utf-8", "replace") if isinstance(stderr, bytes) else str(stderr or "")
        # 只看输入部分：后面的 Output / Stream mapping 是输出流
        for marker in ("\nOutput #", "\nStream mapping:"):
            cut = text.find(marker)
            if cut >= 0:
                text = text[:cut]
        if "Input #" not in text:
            lines = [ln.strip() for ln in text.splitlines() if ln.strip()]
            hint = next((ln for ln in reversed(lines) if any(h in ln for h in _ERROR_HINTS)), None)
            info["error"] = (hint or (lines[-1] if lines else "ffmpeg 没有返回媒体信息"))[:200]
            return info
        info["ok"] = True
        m = _DURATION_RE.search(text)
        if m and m.group(1) != "N/A":
            info["duration"] = round(int(m.group(2)) * 3600 + int(m.group(3)) * 60 + float(m.group(4)), 3)
        for sm in _STREAM_RE.finditer(text):
            kind = sm.group(2).lower()
            body = sm.group(3).strip()
            codec = re.split(r"[\s,]", body, maxsplit=1)[0] if body else ""
            stream = {"index": int(sm.group(1)), "type": kind, "codec": codec or None}
            if kind == "video":
                attached = "(attached pic)" in body
                stream["attached_pic"] = attached
                size = _SIZE_RE.search(body)
                if size:
                    stream["width"], stream["height"] = int(size.group(1)), int(size.group(2))
                fm = _FPS_RE.search(body) or _TBR_RE.search(body)
                fps = _num(fm.group(1), fm.group(2)) if fm else 0.0
                fps = _NTSC_DISPLAY.get(round(fps, 2), fps)
                stream["fps"] = round(fps, 3) if 0 < fps < 1000 else 0.0
                if not attached and not info["has_video"]:
                    info["has_video"] = True
                    info["video_codec"] = stream["codec"]
                    info["width"] = stream.get("width", 0)
                    info["height"] = stream.get("height", 0)
                    info["fps"] = stream["fps"]
            elif kind == "audio":
                if not info["has_audio"]:
                    info["has_audio"] = True
                    info["audio_codec"] = stream["codec"]
            info["streams"].append(stream)
        if not info["streams"]:
            info["error"] = "文件里没有可识别的音视频流"
    except Exception as exc:  # noqa: BLE001 —— 解析不了就当读不到
        info["ok"] = False
        info["error"] = f"解析媒体信息失败：{exc}"[:200]
    return info


def _rate_text(fps: float) -> str:
    """帧率 → ffprobe 风格的分数字符串（storage.probe_media 只认带 / 的）。"""
    if not fps or fps <= 0:
        return "0/0"
    for exact, frac in ((23.976, "24000/1001"), (29.97, "30000/1001"), (47.952, "48000/1001"),
                        (59.94, "60000/1001"), (119.88, "120000/1001")):
        if abs(fps - exact) < 0.002:
            return frac
    if abs(fps - round(fps)) < 1e-6:
        return f"{int(round(fps))}/1"
    return f"{int(round(fps * 1000))}/1000"


def info_to_probe_json(info: dict, select: str | None = None) -> dict:
    """parse_ffmpeg_info 的结果 → ffprobe `-of json` 的形状（streams + format），老解析代码直接复用。

    select="v" / "a" 模拟 `-select_streams v:0 / a:0`：只留第一条画面流 / 音频流。
    """
    streams = []
    for s in info.get("streams") or []:
        if s.get("type") == "video":
            if s.get("attached_pic"):
                continue
            rate = _rate_text(float(s.get("fps") or 0))
            streams.append({
                "codec_type": "video", "codec_name": s.get("codec"),
                "width": s.get("width") or 0, "height": s.get("height") or 0,
                "avg_frame_rate": rate, "r_frame_rate": rate,
            })
        elif s.get("type") == "audio":
            streams.append({"codec_type": "audio", "codec_name": s.get("codec")})
    if select in ("v", "a"):
        want = "video" if select == "v" else "audio"
        streams = [s for s in streams if s["codec_type"] == want][:1]
    fmt: dict = {}
    if info.get("duration"):
        fmt["duration"] = f"{float(info['duration']):.6f}"
    return {"streams": streams, "format": fmt}


# ---------------------------------------------------------------- 起进程：ffmpeg -i 探测


def build_info_cmd(ffmpeg: str, src: Path | str) -> list[str]:
    return [ffmpeg, "-hide_banner", "-nostdin", "-i", str(src)]


def ffmpeg_probe(path: Path | str, *, ffmpeg: str | None = None, timeout: float = 30, runner=None) -> dict:
    """没有 ffprobe 时用 `ffmpeg -i` 读媒体信息。不抛异常；读不到时 ok=False，error 里写原因。

    ffmpeg -i 不给输出文件会以返回码 1 退出，这是正常的，信息在 stderr 里。
    runner(cmd, timeout) -> stderr 文本，测试里可注入。
    """
    exe = ffmpeg or ffmpeg_exe()
    if not exe:
        out = parse_ffmpeg_info("")
        out["error"] = "本机没有可用的 ffmpeg"
        return out
    cmd = build_info_cmd(exe, path)
    try:
        if runner is not None:
            stderr = runner(cmd, timeout)
        else:
            import subprocess

            flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
            proc = subprocess.run(
                cmd, capture_output=True, timeout=timeout, stdin=subprocess.DEVNULL, creationflags=flags,
            )
            stderr = proc.stderr
    except Exception as exc:  # noqa: BLE001 —— 超时 / 程序跑不起来
        out = parse_ffmpeg_info("")
        out["error"] = f"ffmpeg 读取媒体信息失败：{exc}"[:200]
        return out
    return parse_ffmpeg_info(stderr)


def ffprobe_like(path: Path | str, *, select: str | None = None, ffmpeg: str | None = None,
                 timeout: float = 30, runner=None) -> dict | None:
    """ffmpeg -i 探测结果换成 ffprobe json 形状；读不到返回 None。"""
    info = ffmpeg_probe(path, ffmpeg=ffmpeg, timeout=timeout, runner=runner)
    if not info.get("ok"):
        return None
    return info_to_probe_json(info, select)
