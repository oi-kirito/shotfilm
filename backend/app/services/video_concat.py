"""通用视频拼接：多段视频按顺序拼成一条 mp4（整集导出 / 画布多视频合并共用）。

和 `storage.concat_videos` 的区别：
- 那条是老的「一把梭」（一个 filter_complex 把所有段一次重编），给同步导出和
  自动成片用，中途没有进度、也停不下来；
- 这里改成**逐段归一 + 最后流拷贝拼接**：每段先单独转成同一规格（宽高 / 帧率 /
  像素格式 / 48k 立体声 AAC），没声音的段补静音轨；全部转完再用 concat demuxer
  `-c copy` 秒级拼起来。好处：进度能按「已处理段数 / 总段数」走，每段之间能响应
  取消，单段失败能报出是第几段。

结构：上半部分全是**纯函数**（命令行参数、concat 清单、统一规格、滤镜串、探测结果
解析、缺段规划），不碰文件也不起进程，测试直接对返回值断言；下半部分
`concat_uniform()` 才真正调 ffmpeg，进程执行器可注入（测试里换成假的）。

本模块顶层不 import `app.config`（要 pydantic），这样离线校验 / 设备上的 Python
也能单独导入；真正要读配置时才在函数里延迟导入。
"""

from __future__ import annotations

import json
import os
import shutil
import threading
import time
import uuid
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from pathlib import Path

# 11-25：用户定了本机不装 ffmpeg，文案不再引导安装（前端 EpisodeReelModal / friendlyError 还有旧文案，见交接）
FFMPEG_MISSING_MESSAGE = (
    "本机没有可用的 ffmpeg（视频处理组件），导出视频做不了。"
    "如果电脑上其实已有 ffmpeg，可在 backend\\.env 里用 FFMPEG_PATH / FFPROBE_PATH 指向它，重启后端生效"
)

# 统一输出的音频规格：48k 立体声 AAC（与 storage.concat_videos 的 finish_audio 口径一致）
SAMPLE_RATE = 48000
AUDIO_BITRATE = "160k"
DEFAULT_FPS = 24.0
# 第一段的画幅与项目画幅相差超过这个比例，就按项目画幅重新算输出尺寸
RATIO_TOLERANCE = 0.02
MAX_SIDE = 4096
# 单段归一 / 最终拼接的超时（秒）
PART_TIMEOUT_SEC = 900
CONCAT_TIMEOUT_SEC = 900

# 常见 NTSC 帧率写成分数，避免 29.97 被四舍五入成 29.970 后累计漂移
_NTSC = {23.976: "24000/1001", 29.97: "30000/1001", 59.94: "60000/1001"}


class VideoConcatError(RuntimeError):
    """拼接失败（信息给用户看，中文）。"""


class FfmpegMissingError(VideoConcatError):
    def __init__(self, message: str = FFMPEG_MISSING_MESSAGE) -> None:
        super().__init__(message)


class ConcatCanceled(VideoConcatError):
    def __init__(self) -> None:
        super().__init__("已取消导出")


class MissingSegmentsError(VideoConcatError):
    """有片段没出片、调用方又没确认跳过。"""

    def __init__(self, missing: Sequence["Segment"]) -> None:
        self.missing = list(missing)
        super().__init__(missing_segments_message(self.missing))


# ---------------------------------------------------------------- 数据结构


@dataclass(frozen=True)
class MediaSpec:
    """一段视频的探测结果。width/height/fps 为 0 表示没探测到。"""

    width: int = 0
    height: int = 0
    fps: float = 0.0
    duration: float = 0.0
    has_audio: bool = False


@dataclass(frozen=True)
class TargetSpec:
    """统一后的输出规格。"""

    width: int
    height: int
    fps: float
    sample_rate: int = SAMPLE_RATE


@dataclass
class Segment:
    """时间轴上的一段（整集导出里 = 一个片段）。

    paths 为这一段要按顺序播的本地文件（片段级成片只有一条；没合成时是成员分镜
    的成片）；reason 非空表示这一段不能用（未出片 / 文件丢失 / 部分分镜未出片）。
    """

    index: int
    title: str = ""
    paths: list[Path] = field(default_factory=list)
    reason: str | None = None
    duration: float = 0.0
    source: str = ""  # clip / fragments / ""
    stale: bool = False
    clip_id: str | None = None

    included_shots: list[int] = field(default_factory=list)
    missing_shots: list[int] = field(default_factory=list)

    @property
    def ready(self) -> bool:
        return self.reason is None and bool(self.paths)

    def as_dict(self) -> dict:
        return {
            "index": self.index,
            "clip_id": self.clip_id,
            "title": self.title,
            "duration_sec": round(float(self.duration or 0.0), 3),
            "ready": self.ready,
            "reason": None if self.ready else (self.reason or "未出片"),
            "source": self.source,
            "parts": len(self.paths) if self.ready else 0,
            "included_shots": self.included_shots,
            "missing_shots": self.missing_shots,
            "stale": self.stale,
        }


@dataclass
class ExportPlan:
    included: list[Segment]
    missing: list[Segment]

    @property
    def total(self) -> int:
        return len(self.included) + len(self.missing)


# ---------------------------------------------------------------- 纯函数：ffmpeg 定位


def locate_binary(
    configured: str | None,
    *,
    which: Callable[[str], str | None] = shutil.which,
    is_file: Callable[[str], bool] = os.path.isfile,
) -> str | None:
    """配置值 → 真实可执行文件路径；找不到返回 None（不像 resolve_binary 那样原样返回）。"""
    name = (configured or "").strip().strip('"')
    if not name:
        return None
    if is_file(name):
        return name
    return which(name) or None


def ffmpeg_status(
    ffmpeg_path: str | None = None,
    ffprobe_path: str | None = None,
    *,
    which: Callable[[str], str | None] = shutil.which,
    is_file: Callable[[str], bool] = os.path.isfile,
) -> dict:
    """ffmpeg / ffprobe 是否可用。

    什么都不传：走 media_tools（.env FFMPEG_PATH → PATH → imageio-ffmpeg 自带），结果带来源。
    传了路径或查找器（测试用）：只按传入的找，不碰 imageio，返回原来的 4 个字段。
    q1125d 起 ok 只看 ffmpeg：没有 ffprobe 时取时长 / 分辨率改用 `ffmpeg -i`（media_tools.ffmpeg_probe）。
    """
    if ffmpeg_path is None and ffprobe_path is None and which is shutil.which and is_file is os.path.isfile:
        from app.services import media_tools  # 延迟导入，同上

        st = media_tools.status()
        ok = bool(st.get("ffmpeg"))
        return {
            "ok": ok,
            "ffmpeg": st.get("ffmpeg"),
            "ffprobe": st.get("ffprobe"),
            "message": None if ok else FFMPEG_MISSING_MESSAGE,
            "source": st.get("source"),
            "ffprobe_source": st.get("ffprobe_source"),
            "probe_via": st.get("probe_via"),
            "note": st.get("note"),
        }
    if ffmpeg_path is None or ffprobe_path is None:
        from app.config import get_settings  # 延迟导入：纯函数部分不依赖配置

        settings = get_settings()
        ffmpeg_path = settings.ffmpeg_path if ffmpeg_path is None else ffmpeg_path
        ffprobe_path = settings.ffprobe_path if ffprobe_path is None else ffprobe_path
    ffmpeg = locate_binary(ffmpeg_path, which=which, is_file=is_file)
    ffprobe = locate_binary(ffprobe_path, which=which, is_file=is_file)
    ok = bool(ffmpeg)
    return {
        "ok": ok,
        "ffmpeg": ffmpeg,
        "ffprobe": ffprobe,
        "message": None if ok else FFMPEG_MISSING_MESSAGE,
    }


def no_ffmpeg_text(action: str = "") -> str:
    """没有 ffmpeg 时给用户看的中文说明（不引导安装：用户定了不装 ffmpeg）。"""
    return (
        f"本机没有可用的 ffmpeg / ffprobe（视频处理组件），{action or '这一步视频处理'}做不了"
        "。如果电脑上其实已有 ffmpeg，可在 backend\\.env 里用 FFMPEG_PATH / FFPROBE_PATH 指向它，重启后端生效"
    )


def ffmpeg_missing_message(action: str = "", **kw) -> str | None:
    """ffmpeg / ffprobe 都能用返回 None，否则返回 no_ffmpeg_text(action)。

    给「失败只回 False / 空 dict」的老函数（storage.concat_videos、probe_media 等）的调用方用：
    失败后再问一句是不是缺 ffmpeg，把「拼接失败，请稍后重试」这种误导文案换成真实原因。
    探测本身出错时返回 None（不确定就别乱报）。
    """
    try:
        st = ffmpeg_status(**kw)
    except Exception:  # noqa: BLE001
        return None
    return None if st.get("ok") else no_ffmpeg_text(action)


def require_ffmpeg(**kw) -> tuple[str, str | None]:
    """返回 (ffmpeg, ffprobe)；没有 ffmpeg 抛 FfmpegMissingError。ffprobe 可能是 None（probe 会改用 ffmpeg -i）。"""
    st = ffmpeg_status(**kw)
    if not st["ok"]:
        raise FfmpegMissingError()
    return st["ffmpeg"], st["ffprobe"]


# ---------------------------------------------------------------- 纯函数：规格


def parse_ratio(ratio: str | None) -> tuple[int, int] | None:
    """'9:16' → (9, 16)；'16x9' / '16/9' 也认。非法返回 None。"""
    text = str(ratio or "").strip().lower()
    for sep in (":", "x", "/", "："):
        if sep in text:
            a, _, b = text.partition(sep)
            try:
                w, h = int(float(a)), int(float(b))
            except ValueError:
                return None
            return (w, h) if w > 0 and h > 0 else None
    return None


def _even(value: float) -> int:
    n = int(round(value))
    n -= n % 2
    return max(2, n)


def _default_size(ratio: tuple[int, int] | None) -> tuple[int, int]:
    if ratio is None:
        return 1280, 720
    rw, rh = ratio
    if rw == rh:
        return 1024, 1024
    if rw < rh:
        return 720, _even(720 * rh / rw)
    return _even(720 * rw / rh), 720


def target_spec(first: MediaSpec | None, ratio: str | None = None) -> TargetSpec:
    """统一规格 = **项目画幅** + **第一段的尺寸和帧率**。

    - 第一段画幅和项目画幅一致（误差 2% 内，模型产物常见 736x1312 对 9:16）就原样用第一段的宽高；
    - 不一致时保留第一段的长边，按项目画幅重新算短边（其余段按比例缩放、补黑边）；
    - 第一段探测不到尺寸就按项目画幅给 720p 档；帧率探测不到用 24。
    宽高一律取偶数（yuv420p / libx264 要求）。
    """
    parsed = parse_ratio(ratio)
    w = int(first.width) if first and first.width else 0
    h = int(first.height) if first and first.height else 0
    if not (w and h):
        w, h = _default_size(parsed)
    elif parsed is not None:
        rw, rh = parsed
        want = rw / rh
        if abs(w / h - want) / want > RATIO_TOLERANCE:
            long_side = max(w, h)
            if want >= 1:
                w, h = long_side, long_side / want
            else:
                w, h = long_side * want, long_side
    scale = min(1.0, MAX_SIDE / max(w, h))
    fps = float(first.fps) if first and first.fps else 0.0
    if not (1.0 <= fps <= 120.0):
        fps = DEFAULT_FPS
    return TargetSpec(width=_even(w * scale), height=_even(h * scale), fps=round(fps, 3))


def fps_text(fps: float) -> str:
    """帧率写成 ffmpeg 认的字符串：整数直接写，NTSC 写分数。"""
    for value, text in _NTSC.items():
        if abs(fps - value) < 0.01:
            return text
    if abs(fps - round(fps)) < 0.001:
        return str(int(round(fps)))
    return f"{fps:.3f}".rstrip("0").rstrip(".")


def video_filter(target: TargetSpec) -> str:
    """缩放到框内（不裁切）→ 居中补黑边 → 方形像素 → 统一帧率 → yuv420p。"""
    w, h = target.width, target.height
    return (
        f"scale={w}:{h}:force_original_aspect_ratio=decrease,"
        f"pad={w}:{h}:(ow-iw)/2:(oh-ih)/2:color=black,"
        f"setsar=1,fps={fps_text(target.fps)},format=yuv420p"
    )


def audio_filter(target: TargetSpec) -> str:
    """统一采样率 / 声道；apad 把短音轨补齐到画面长度（配合 -t / -shortest 截住）。"""
    return (
        f"aresample={target.sample_rate},"
        "aformat=sample_fmts=fltp:channel_layouts=stereo,apad"
    )


# ---------------------------------------------------------------- 纯函数：命令行


def build_probe_cmd(ffprobe: str, src: Path | str) -> list[str]:
    return [
        ffprobe, "-v", "error",
        "-show_entries", "stream=codec_type,width,height,avg_frame_rate,r_frame_rate,duration",
        "-show_entries", "format=duration",
        "-of", "json", str(src),
    ]


def _rate(text: str | None) -> float:
    raw = str(text or "")
    if "/" in raw:
        num, _, den = raw.partition("/")
        try:
            return float(num) / float(den) if float(den) else 0.0
        except ValueError:
            return 0.0
    try:
        return float(raw or 0)
    except ValueError:
        return 0.0


def parse_probe(raw: str | bytes | dict | None) -> MediaSpec:
    """ffprobe -of json 的输出 → MediaSpec。解析不了的字段留 0。"""
    if isinstance(raw, (bytes, str)):
        try:
            data = json.loads(raw or "{}")
        except ValueError:
            data = {}
    else:
        data = raw or {}
    streams = data.get("streams") or []
    video = next((s for s in streams if s.get("codec_type") == "video"), None)
    if video is None and streams and "codec_type" not in streams[0]:
        video = streams[0]
    has_audio = any(s.get("codec_type") == "audio" for s in streams)
    width = height = 0
    fps = 0.0
    dur = 0.0
    if video:
        width = int(video.get("width") or 0)
        height = int(video.get("height") or 0)
        fps = _rate(video.get("avg_frame_rate")) or _rate(video.get("r_frame_rate"))
        try:
            dur = float(video.get("duration") or 0)
        except (TypeError, ValueError):
            dur = 0.0
    # 优先用画面流的时长：音轨比画面长时，按容器时长截会让段尾多出一截黑场 / 音画错位
    if dur <= 0:
        try:
            dur = float((data.get("format") or {}).get("duration") or 0)
        except (TypeError, ValueError):
            dur = 0.0
    return MediaSpec(width=width, height=height, fps=round(fps, 3), duration=max(0.0, dur), has_audio=has_audio)


def build_normalize_cmd(
    ffmpeg: str, src: Path | str, dest: Path | str, spec: MediaSpec, target: TargetSpec,
) -> list[str]:
    """把一段转成统一规格。没音轨的段接一路 anullsrc 当静音轨。"""
    cmd = [ffmpeg, "-y", "-hide_banner", "-loglevel", "error", "-i", str(src)]
    if not spec.has_audio:
        cmd += ["-f", "lavfi", "-i", f"anullsrc=r={target.sample_rate}:cl=stereo"]
    cmd += [
        "-map", "0:v:0",
        "-map", "0:a:0" if spec.has_audio else "1:a:0",
        "-vf", video_filter(target),
        "-af", audio_filter(target),
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p",
        "-r", fps_text(target.fps),
        # 所有中间段同一时基，最后才能放心 -c copy 拼接
        "-video_track_timescale", "90000",
        "-c:a", "aac", "-b:a", AUDIO_BITRATE, "-ar", str(target.sample_rate), "-ac", "2",
    ]
    if spec.duration > 0:
        cmd += ["-t", f"{spec.duration:.3f}"]
    # apad 是无限长的，必须有 -shortest 兜底：探测不到时长时以画面结束为准
    cmd += ["-shortest", "-movflags", "+faststart", str(dest)]
    return cmd


def concat_list_text(paths: Sequence[Path | str]) -> str:
    """concat demuxer 清单。路径统一成正斜杠，单引号按 ffconcat 规则转义。"""
    lines = ["ffconcat version 1.0"]
    for p in paths:
        text = Path(p).as_posix().replace("'", "'\\''")
        lines.append(f"file '{text}'")
    return "\n".join(lines) + "\n"


def build_concat_cmd(ffmpeg: str, list_file: Path | str, dest: Path | str) -> list[str]:
    return [
        ffmpeg, "-y", "-hide_banner", "-loglevel", "error",
        "-f", "concat", "-safe", "0", "-i", str(list_file),
        "-map", "0:v:0", "-map", "0:a:0",
        "-c", "copy", "-movflags", "+faststart", str(dest),
    ]


# ---------------------------------------------------------------- 纯函数：缺段规划


def missing_segments_message(missing: Sequence[Segment], *, can_skip: bool = True) -> str:
    if not missing:
        return ""
    names = "、".join(str(s.index) for s in missing[:8])
    more = " 等" if len(missing) > 8 else ""
    shots = "；".join(f"第 {s.index} 段缺第 " + "、".join(map(str, s.missing_shots)) + " 镜"
                     for s in missing if s.missing_shots)
    detail = f"，{shots}" if shots else ""
    action = "确认跳过后才能导出" if can_skip else "请先补齐成片"
    return f"有 {len(missing)} 段未出片（第 {names} 段{more}）{detail}，{action}"


def plan_segments(segments: Sequence[Segment], *, skip_missing: bool) -> ExportPlan:
    """按片段号排好；没出片的段要么跳过（skip_missing），要么整体拒绝。"""
    ordered = sorted(segments, key=lambda s: s.index)
    included = [s for s in ordered if s.ready]
    missing = [s for s in ordered if not s.ready]
    if not included:
        raise VideoConcatError("这一集还没有出片的片段，先出片再导出")
    if missing and not skip_missing:
        raise MissingSegmentsError(missing)
    return ExportPlan(included=included, missing=missing)


def export_summary(segments: Sequence[Segment], status: dict | None = None) -> dict:
    """给前端的导出预检：每段能不能用 + 合计 + ffmpeg 状态。"""
    ordered = sorted(segments, key=lambda s: s.index)
    ready = [s for s in ordered if s.ready]
    missing = [s for s in ordered if not s.ready]
    st = status or {}
    return {
        "segments": [s.as_dict() for s in ordered],
        "total": len(ordered),
        "ready": len(ready),
        "missing": [s.index for s in missing],
        "missing_count": len(missing),
        "stale_count": sum(1 for s in ready if s.stale),
        "ready_seconds": round(sum(float(s.duration or 0) for s in ready), 3),
        "total_seconds": round(sum(float(s.duration or 0) for s in ordered), 3),
        "ffmpeg_ok": bool(st.get("ok")),
        "ffmpeg_message": st.get("message"),
        "warning": missing_segments_message(missing, can_skip=bool(ready)) or None,
    }


# ---------------------------------------------------------------- 执行（真正跑 ffmpeg）

Runner = Callable[[list[str], float, "threading.Event | None"], None]


def _last_line(raw: bytes | str | None) -> str:
    text = raw.decode("utf-8", "ignore") if isinstance(raw, bytes) else str(raw or "")
    lines = [ln.strip() for ln in text.strip().splitlines() if ln.strip()]
    return (lines[-1] if lines else "未知错误")[:200]


def run_ffmpeg(cmd: list[str], timeout: float, cancel: threading.Event | None = None) -> None:
    """起进程跑一条命令；取消 / 超时会 kill 掉进程。失败抛 VideoConcatError。"""
    import subprocess  # 延迟导入：纯函数部分不依赖进程能力（离线校验环境禁用了 subprocess）

    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    try:
        proc = subprocess.Popen(
            cmd, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE, creationflags=flags,
        )
    except FileNotFoundError as exc:
        raise FfmpegMissingError() from exc
    started = time.monotonic()
    stderr = b""
    while True:
        try:
            _, stderr = proc.communicate(timeout=0.5)
            break
        except subprocess.TimeoutExpired:
            if cancel is not None and cancel.is_set():
                proc.kill()
                proc.communicate()
                raise ConcatCanceled() from None
            if time.monotonic() - started > timeout:
                proc.kill()
                proc.communicate()
                raise VideoConcatError("ffmpeg 处理超时") from None
    if proc.returncode != 0:
        raise VideoConcatError(_last_line(stderr))


def probe(ffprobe: str | None, src: Path, *, ffmpeg: str | None = None) -> MediaSpec:
    """读一段视频的规格。有 ffprobe 用 ffprobe；没有（imageio-ffmpeg 不带）就用 `ffmpeg -i` 解析。"""
    import subprocess

    def by_ffmpeg() -> MediaSpec:
        from app.services import media_tools  # 延迟导入

        exe = ffmpeg or media_tools.ffmpeg_exe()
        if not exe:
            raise FfmpegMissingError()
        data = media_tools.ffprobe_like(src, ffmpeg=exe, timeout=60)
        return parse_probe(data) if data else MediaSpec()

    if not ffprobe:
        return by_ffmpeg()
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    try:
        out = subprocess.run(
            build_probe_cmd(ffprobe, src), capture_output=True, timeout=60, check=True,
            creationflags=flags,
        ).stdout
    except FileNotFoundError:
        # 配置里写的 ffprobe 其实不存在：退回 ffmpeg -i；连 ffmpeg 都没有才报缺组件
        return by_ffmpeg()
    except (subprocess.SubprocessError, OSError):
        return MediaSpec()
    return parse_probe(out)


def concat_uniform(
    inputs: Sequence[Path | str | Sequence[Path | str]],
    dest: Path | str,
    *,
    ratio: str | None = None,
    on_progress: Callable[[int, int], None] | None = None,
    cancel: threading.Event | None = None,
    ffmpeg: str | None = None,
    ffprobe: str | None = None,
    runner: Runner | None = None,
    prober: Callable[[Path], MediaSpec] | None = None,
) -> dict:
    """按顺序拼接，统一到「项目画幅 + 第一段规格」，输出 dest（mp4）。

    inputs 的每一项是一「段」：一个文件，或一组按顺序播的文件（片段没合成时的成员分镜）。
    on_progress(已处理段数, 总段数) 在每段归一完成后回调；最后拼接完成再回调一次 (total, total)。
    cancel 被 set 时在下一段开始前 / 当前 ffmpeg 进程里停下，抛 ConcatCanceled。
    返回 {width, height, fps, seconds, parts, segments}。
    """
    groups: list[list[Path]] = []
    for item in inputs:
        if isinstance(item, (str, Path)):
            groups.append([Path(item)])
        else:
            groups.append([Path(p) for p in item])
    groups = [g for g in groups if g]
    if not groups:
        raise VideoConcatError("没有可拼接的视频")
    files = [p for g in groups for p in g]
    lost = [p for p in files if not p.is_file()]
    if lost:
        raise VideoConcatError(f"成片文件不存在：{lost[0].name}")

    if ffmpeg is None or ffprobe is None:
        found_ffmpeg, found_ffprobe = require_ffmpeg()
        ffmpeg = ffmpeg or found_ffmpeg
        ffprobe = ffprobe or found_ffprobe
    run = runner or run_ffmpeg
    look = prober or (lambda p: probe(ffprobe, p, ffmpeg=ffmpeg))

    out = Path(dest)
    out.parent.mkdir(parents=True, exist_ok=True)
    specs = [look(p) for p in files]
    target = target_spec(specs[0] if specs else None, ratio)
    total = len(groups)
    seconds = 0.0
    # 中间段放在输出目录旁边的隐藏目录（同盘，最后 os.replace 不跨盘）。不用 tempfile：
    # Python 3.13 在 Windows 上会给 0o700 目录加「仅当前用户」ACL，换个进程身份就写不进去。
    work = out.parent / f".concat_{uuid.uuid4().hex[:12]}"
    work.mkdir(parents=True, exist_ok=False)
    try:
        parts: list[Path] = []
        k = 0
        for gi, group in enumerate(groups):
            for src in group:
                if cancel is not None and cancel.is_set():
                    raise ConcatCanceled()
                spec = specs[k]
                part = work / f"part_{k:04d}.mp4"
                try:
                    run(build_normalize_cmd(ffmpeg, src, part, spec, target), PART_TIMEOUT_SEC, cancel)
                except (ConcatCanceled, FfmpegMissingError):
                    raise
                except VideoConcatError as exc:
                    raise VideoConcatError(f"第 {gi + 1} 段处理失败：{exc}") from exc
                parts.append(part)
                seconds += float(spec.duration or 0)
                k += 1
            if on_progress is not None:
                on_progress(gi + 1, total)
        if cancel is not None and cancel.is_set():
            raise ConcatCanceled()
        listfile = work / "list.txt"
        listfile.write_text(concat_list_text(parts), encoding="utf-8")
        staging = out.with_name(out.stem + ".part" + out.suffix)
        try:
            run(build_concat_cmd(ffmpeg, listfile, staging), CONCAT_TIMEOUT_SEC, cancel)
        except (ConcatCanceled, FfmpegMissingError):
            staging.unlink(missing_ok=True)
            raise
        except VideoConcatError as exc:
            staging.unlink(missing_ok=True)
            raise VideoConcatError(f"合成整条失败：{exc}") from exc
        if not staging.is_file() or staging.stat().st_size == 0:
            staging.unlink(missing_ok=True)
            raise VideoConcatError("合成整条失败：没有生成文件")
        os.replace(staging, out)
    finally:
        shutil.rmtree(work, ignore_errors=True)
    return {
        "width": target.width,
        "height": target.height,
        "fps": target.fps,
        "seconds": round(seconds, 3),
        "parts": len(files),
        "segments": total,
    }



# ---------------------------------------------------------------- H3 成片开头混入参考图（P4）
# 实测（11-23 U24 Ref2VA，没有首帧）：成片第 0、1 帧是参考图 1（白底定妆半身），
# 第 2 帧起才是正片。Hybrid（有真首帧）不会出现。在落库前按检测到的帧数裁掉开头。

HEAD_PROBE_SIZE = (32, 56)  # 灰度缩略尺寸，只用于比帧差
HEAD_MAX_LEAD = 6            # 最多认定前 6 帧是混入的参考图
HEAD_CUT_DIFF = 40.0         # 相邻帧平均灰度差超过它算硬切（实测混入处 92，正片相邻帧 < 3）
HEAD_STILL_DIFF = 8.0        # 混入的几帧之间几乎不变


def frame_diffs(frames: Sequence[bytes]) -> list[float]:
    """相邻灰度帧的平均绝对差（0~255）。"""
    out = []
    for a, b in zip(frames, frames[1:]):
        n = min(len(a), len(b)) or 1
        out.append(sum(abs(x - y) for x, y in zip(a[:n], b[:n])) / n)
    return out


def leading_cut_frames(
    frames: Sequence[bytes], *, max_lead: int = HEAD_MAX_LEAD,
    cut: float = HEAD_CUT_DIFF, still: float = HEAD_STILL_DIFF,
) -> int:
    """开头有几帧是「静止的另一张画面 + 硬切进正片」。没有返回 0。

    条件：第 k-1→k 帧是硬切；硬切前的帧彼此几乎不变；硬切后正片继续（k→k+1 不是硬切）。
    """
    if len(frames) < 3:
        return 0
    d = frame_diffs(frames)
    for k in range(1, min(max_lead, len(d) - 1) + 1):
        if d[k - 1] > cut and all(x < still for x in d[: k - 1]) and d[k] < cut:
            return k
    return 0


def build_head_gray_cmd(ffmpeg: str, src: Path | str, count: int) -> list[str]:
    w, h = HEAD_PROBE_SIZE
    return [
        ffmpeg, "-v", "error", "-i", str(src), "-map", "0:v:0", "-frames:v", str(count),
        "-vf", f"scale={w}:{h}", "-f", "rawvideo", "-pix_fmt", "gray", "-",
    ]


def build_trim_head_cmd(ffmpeg: str, src: Path | str, dest: Path | str, frames: int, fps: float) -> list[str]:
    """按帧精确裁掉开头 N 帧，音频同步裁掉 N/fps 秒（重编码，保证帧精确）。"""
    start = frames / (fps or DEFAULT_FPS)
    return [
        ffmpeg, "-y", "-v", "error", "-i", str(src), "-map", "0:v:0", "-map", "0:a?",
        "-vf", f"trim=start_frame={frames},setpts=PTS-STARTPTS",
        "-af", f"atrim=start={start:.6f},asetpts=PTS-STARTPTS",
        "-c:v", "libx264", "-preset", "fast", "-crf", "16", "-pix_fmt", "yuv420p",
        "-c:a", "aac", str(dest),
    ]


def trim_leading_reference_frames(
    src: Path, dest: Path, *, fps: float = DEFAULT_FPS, ffmpeg: str | None = None,
) -> int:
    """检测并裁掉开头混入的参考图帧，返回裁掉的帧数；0 表示没动（不生成 dest）。"""
    import subprocess  # 延迟导入，同 run_ffmpeg

    if ffmpeg is None:
        ffmpeg, _ = require_ffmpeg()
    w, h = HEAD_PROBE_SIZE
    count = HEAD_MAX_LEAD + 2
    raw = subprocess.run(
        build_head_gray_cmd(ffmpeg, src, count), capture_output=True, timeout=60,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    ).stdout or b""
    size = w * h
    frames = [raw[i:i + size] for i in range(0, len(raw) - size + 1, size)]
    lead = leading_cut_frames(frames)
    if not lead:
        return 0
    run_ffmpeg(build_trim_head_cmd(ffmpeg, src, dest, lead, fps), PART_TIMEOUT_SEC)
    if not Path(dest).is_file() or Path(dest).stat().st_size == 0:
        Path(dest).unlink(missing_ok=True)
        raise VideoConcatError("裁掉开头参考图帧失败：没有生成文件")
    return lead


# ---------------------------------------------------------------- H3 成片结尾也会混入参考图（P6）
# 实测（11-23 U24 Hybrid，有真首帧）：片段 02 最后 3 帧是参考图 1（林川定妆半身），
# 开头干净。结尾混入会让「上一镜尾帧」变成定妆图，下一镜接戏直接穿帮，所以首尾一起查。

def build_all_gray_cmd(ffmpeg: str, src: Path | str) -> list[str]:
    w, h = HEAD_PROBE_SIZE
    return [
        ffmpeg, "-v", "error", "-i", str(src), "-map", "0:v:0",
        "-vf", f"scale={w}:{h}", "-f", "rawvideo", "-pix_fmt", "gray", "-",
    ]


def reference_cut_frames(frames: Sequence[bytes], *, head: bool = True, tail: bool = True) -> tuple[int, int]:
    """返回 (开头混入帧数, 结尾混入帧数)。结尾按倒序复用开头的判定规则。"""
    lead = leading_cut_frames(frames) if head else 0
    rest = list(frames[lead:])
    trail = leading_cut_frames(rest[::-1]) if tail else 0
    if lead + trail >= len(frames) - 2:  # 防御：不能把正片裁没
        return 0, 0
    return lead, trail


def build_trim_both_cmd(
    ffmpeg: str, src: Path | str, dest: Path | str, lead: int, keep: int, fps: float,
) -> list[str]:
    """保留第 lead 帧起的 keep 帧，音频同步裁剪（重编码，帧精确）。"""
    fps = fps or DEFAULT_FPS
    start, end = lead / fps, (lead + keep) / fps
    return [
        ffmpeg, "-y", "-v", "error", "-i", str(src), "-map", "0:v:0", "-map", "0:a?",
        "-vf", f"trim=start_frame={lead}:end_frame={lead + keep},setpts=PTS-STARTPTS",
        "-af", f"atrim=start={start:.6f}:end={end:.6f},asetpts=PTS-STARTPTS",
        "-c:v", "libx264", "-preset", "fast", "-crf", "16", "-pix_fmt", "yuv420p",
        "-c:a", "aac", str(dest),
    ]


def trim_reference_frames(
    src: Path, dest: Path, *, head: bool = True, tail: bool = True,
    fps: float = DEFAULT_FPS, ffmpeg: str | None = None,
) -> tuple[int, int]:
    """检测并裁掉首尾混入的参考图帧，返回 (开头, 结尾) 帧数；都为 0 时不生成 dest。"""
    import subprocess  # 延迟导入，同 run_ffmpeg

    if ffmpeg is None:
        ffmpeg, _ = require_ffmpeg()
    w, h = HEAD_PROBE_SIZE
    raw = subprocess.run(
        build_all_gray_cmd(ffmpeg, src), capture_output=True, timeout=120,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    ).stdout or b""
    size = w * h
    frames = [raw[i:i + size] for i in range(0, len(raw) - size + 1, size)]
    lead, trail = reference_cut_frames(frames, head=head, tail=tail)
    if not (lead or trail):
        return 0, 0
    keep = len(frames) - lead - trail
    run_ffmpeg(build_trim_both_cmd(ffmpeg, src, dest, lead, keep, fps), PART_TIMEOUT_SEC)
    if not Path(dest).is_file() or Path(dest).stat().st_size == 0:
        Path(dest).unlink(missing_ok=True)
        raise VideoConcatError("裁掉首尾参考图帧失败：没有生成文件")
    return lead, trail
