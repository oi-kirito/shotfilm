"""本地媒体存储。

约定（照抄参考实现）：所有生成物**先落本地**，FFmpeg 只读本地文件，
对外返回 `/static/...`；开启 OSS 后再异步入队上传并回填公网 URL。
这样即使 OSS 挂了，生成链路也不受影响。
"""

import mimetypes
import base64
import re
import shutil
import uuid
from pathlib import Path
from urllib.parse import urlsplit

from app.config import BACKEND_DIR, get_settings

IMAGE_EXT = {".png", ".jpg", ".jpeg", ".webp", ".gif"}
VIDEO_EXT = {".mp4", ".mov", ".webm", ".m4v"}
AUDIO_EXT = {".mp3", ".wav", ".m4a", ".aac", ".ogg"}
_STYLE_KEY_RE = re.compile(r"^[a-z0-9-]+$")


def static_root() -> Path:
    root = Path(get_settings().static_dir)
    root.mkdir(parents=True, exist_ok=True)
    return root


def generated_root() -> Path:
    d = static_root() / "generated"
    d.mkdir(parents=True, exist_ok=True)
    return d


def uploads_root() -> Path:
    d = static_root() / "uploads"
    d.mkdir(parents=True, exist_ok=True)
    return d


def user_dir(user_id: str, *, kind: str = "generated") -> Path:
    base = generated_root() if kind == "generated" else uploads_root()
    d = base / user_id
    d.mkdir(parents=True, exist_ok=True)
    return d


def guess_kind(path: Path) -> str:
    ext = path.suffix.lower()
    if ext in IMAGE_EXT:
        return "image"
    if ext in VIDEO_EXT:
        return "video"
    if ext in AUDIO_EXT:
        return "audio"
    return "file"


def public_url(path: Path) -> str:
    """本地文件 → 对外 URL（/static/...）。"""
    # Windows 桌面端可能把 AppData\Roaming 映射到包内 LocalCache。resolve()
    # 会跨过这层映射，导致写文件和 static_root 解析成两条不同的绝对路径。
    # 这里保留调用方传入的词法路径，只做绝对化。
    rel = path.absolute().relative_to(static_root().absolute())
    return "/static/" + rel.as_posix()


def absolute_url(path_or_url: str) -> str:
    """相对 /static 路径 → 绝对 URL，供上游拉取参考图用。"""
    if path_or_url.startswith(("http://", "https://", "data:")):
        return path_or_url
    return get_settings().public_base_url.rstrip("/") + "/" + path_or_url.lstrip("/")


def local_path(url: str) -> Path | None:
    """对外 URL → 本地路径。支持静态媒体和随前端发布的画风图。"""
    path = urlsplit(url).path if "://" in url else url.split("?", 1)[0]
    if path.startswith("/static/"):
        return static_root() / path[len("/static/"):]
    if path.startswith("/comic-styles/"):
        return _style_reference_path(Path(path).stem)
    return None


# 内联前先瘦身：2K PNG 单张 5MB 左右，四张内联成 base64 后请求体接近 28MB。
# 2026-10-17 实测：这么大的体量会把 gk-video-3.5 卡死不回（创下 60s 超时）。
# 参考图只需要锁脸 / 锁场景，不需要 2K 像素：最长边压到 1024 再转 JPEG，体积
# 掉一个数量级，参考效果不变。带透明通道的保留 PNG（不能拿 JPEG 把 alpha 压成黑底）。
_INLINE_MAX_SIDE = 1024
# Agnes 2.5 要求每张参考图宽高都在 256–5760 之间。竖幅角色特写压到最长边
# 1024 后，短边可能只剩两百多；直接发会 400，所以短边不足时补透明/白边。
_INLINE_MIN_SIDE = 256
_INLINE_MIN_RATIO = 0.4  # 上游允许 0.4–2.5；超窄图必须补边
_INLINE_JPEG_QUALITY = 85


def _shrink_for_upstream(raw: bytes, path: Path) -> tuple[bytes, str]:
    """把本地图压小再内联；压不动就原样返回。返回 (bytes, mime)。"""
    try:
        from io import BytesIO

        from PIL import Image

        img = Image.open(BytesIO(raw))
        img.load()
        alpha = img.mode in ("RGBA", "LA") or (
            img.mode == "P" and "transparency" in (img.info or {})
        )
        if max(img.size) > _INLINE_MAX_SIDE:
            img.thumbnail((_INLINE_MAX_SIDE, _INLINE_MAX_SIDE))
        w, h = img.size
        target_w, target_h = max(_INLINE_MIN_SIDE, w), max(_INLINE_MIN_SIDE, h)
        if target_w / target_h < _INLINE_MIN_RATIO:
            target_w = min(_INLINE_MAX_SIDE, int(-(-target_h * _INLINE_MIN_RATIO // 1)))
        elif target_h / target_w < _INLINE_MIN_RATIO:
            target_h = min(_INLINE_MAX_SIDE, int(-(-target_w * _INLINE_MIN_RATIO // 1)))
        if (target_w, target_h) != (w, h):
            canvas = Image.new(
                "RGBA" if alpha else "RGB",
                (target_w, target_h),
                (0, 0, 0, 0) if alpha else (255, 255, 255),
            )
            canvas.paste(
                img.convert("RGBA" if alpha else "RGB"),
                ((target_w - w) // 2, (target_h - h) // 2),
            )
            img = canvas
        buf = BytesIO()
        if alpha:
            img.save(buf, format="PNG", optimize=True)
            return buf.getvalue(), "image/png"
        img.convert("RGB").save(
            buf, format="JPEG", quality=_INLINE_JPEG_QUALITY, optimize=True
        )
        return buf.getvalue(), "image/jpeg"
    except Exception:  # noqa: BLE001 —— 压不动就按原图发，不能因为省体积把请求弄挂
        return raw, mime_of(path)


def inline_image(url: str, *, preserve_original: bool = False) -> str:
    """本地图片就地内联成 base64 data URL；外链原样返回。

    上游（火山 / Agnes）都拉不到 127.0.0.1 这类本地地址，直接传必然 400
    （Agnes：`private URL host is not allowed`；火山：`resource download failed`），
    但它们都认 base64 data URL，所以本地文件就地内联。
    """
    if not url or url.startswith("data:"):
        return url
    # 相对地址和后端自己发出去的绝对地址都要能认出本地文件。
    path = local_path(url)
    if path is None or not path.is_file():
        return url
    raw = path.read_bytes()
    if not raw:
        return url
    data, mime = (raw, mime_of(path)) if preserve_original else _shrink_for_upstream(raw, path)
    return f"data:{mime};base64,{base64.b64encode(data).decode()}"


def _style_reference_path(style_key: str | None) -> Path | None:
    key = (style_key or "").strip().lower()
    if not key or not _STYLE_KEY_RE.fullmatch(key):
        return None
    rel = Path("comic-styles") / f"{key}.webp"
    dist = Path(get_settings().frontend_dist)
    for path in (dist / rel, dist.parent / "public" / rel):
        if path.is_file():
            return path
    return None


def style_reference_url(style_key: str | None) -> str:
    """当前画风预设的参考图；用于让每张资产共享同一套视觉语言。"""
    path = _style_reference_path(style_key)
    if path is not None:
        return "/comic-styles/" + path.name
    return ""


def save_bytes(
    user_id: str,
    data: bytes,
    *,
    ext: str = ".png",
    prefix: str = "gen",
    kind: str = "generated",
) -> tuple[Path, str]:
    """写入本地，返回 (绝对路径, 对外 URL)。"""
    if not ext.startswith("."):
        ext = "." + ext
    name = f"{prefix}_{uuid.uuid4().hex[:16]}{ext}"
    dest = user_dir(user_id, kind=kind) / name
    dest.write_bytes(data)
    return dest, public_url(dest)


def save_upload(user_id: str, filename: str, data: bytes) -> tuple[Path, str]:
    """保存用户上传的素材，保留原扩展名。"""
    ext = Path(filename).suffix.lower() or ".bin"
    return save_bytes(user_id, data, ext=ext, prefix="up", kind="uploads")


def copy_into_static(src: Path, user_id: str, *, prefix: str = "cp") -> tuple[Path, str]:
    ext = src.suffix.lower() or ".bin"
    dest = user_dir(user_id) / f"{prefix}_{uuid.uuid4().hex[:16]}{ext}"
    shutil.copyfile(src, dest)
    return dest, public_url(dest)


def mime_of(path: Path) -> str:
    return mimetypes.guess_type(path.name)[0] or "application/octet-stream"


def grab_frame_at(
    src: Path,
    dest: Path,
    *,
    fraction: float = 0.3,
    at_sec: float | None = None,
) -> bool:
    """抽视频里某个相对位置的一帧（默认 30%）存成图片。失败返回 False。

    接戏帧要的是「人物和场景都看得清」的那一帧：实测拿真正的末帧（常常是手部 /
    脸部大特写）当下一段首帧时，模型没有任何街道线索，会把整条街重编一遍
    （招牌、光线全换）。改成 30% 处的帧之后，下一段跟上一段是同一个场景。
    """
    import subprocess

    src = Path(src)
    if src.suffix.lower() in IMAGE_EXT:
        return False
    dur = float(probe_media(src).get("duration_sec") or 0.0)
    if dur <= 0:
        return False
    requested = dur * fraction if at_sec is None else at_sec
    at = max(0.0, min(dur - 0.05, requested))
    try:
        subprocess.run(
            [
                get_settings().ffmpeg_bin,
                "-y",
                "-loglevel",
                "error",
                "-ss",
                f"{at:.3f}",
                "-i",
                str(src),
                "-frames:v",
                "1",
                "-q:v",
                "2",
                str(dest),
            ],
            capture_output=True,
            timeout=120,
            check=True,
        )
    except Exception:  # noqa: BLE001
        return False
    return dest.is_file() and dest.stat().st_size > 0


def align_h3_duration(src: Path, dest: Path, duration: float) -> bool:
    """把 H3 帧数网格的余量均匀收回，不直接剪掉末帧或对白尾音。"""
    import subprocess

    info = probe_media(src)
    actual = float(info.get('duration_sec') or 0)
    fps = float(info.get('fps') or 24)
    if duration <= 0 or actual <= 0:
        raise ValueError('无法读取视频时长，未替换原成片')
    if abs(actual - duration) <= 0.5 / fps:
        return False
    if abs(actual - duration) > 17 / fps + 0.05:
        raise ValueError('生成时长偏差超过 H3 一组帧数，需检查工作流，未替换原成片')
    factor = duration / actual
    subprocess.run([
        get_settings().ffmpeg_bin, '-y', '-v', 'error', '-i', str(src),
        '-map', '0:v:0', '-map', '0:a?',
        '-vf', f'setpts={factor:.10f}*PTS,fps={fps}',
        '-af', f'atempo={1 / factor:.10f}', '-t', str(duration),
        '-c:v', 'libx264', '-preset', 'fast', '-crf', '18', '-c:a', 'aac', str(dest),
    ], check=True, capture_output=True, timeout=180)
    return True


def grab_last_frame(src: Path, dest: Path, *, back_sec: float = 0.1) -> bool:
    """从本地视频里抽最后一帧存成图片。失败返回 False（不阻塞主流程）。

    上游不是每条渠道都回末帧（Agnes 的轮询就只给 video_url），但成片本来就
    已经落在本地，用 FFmpeg 自己抽一帧最稳 —— 片段之间的接戏靠它。
    往结尾前 `back_sec` 秒取，避开部分编码器的收尾黑帧。
    """
    import subprocess

    settings = get_settings()
    # mock / 降级产物可能是图片，本身就是一帧，抽帧命令对它没有意义。
    if Path(src).suffix.lower() in IMAGE_EXT:
        return False
    cmd = [
        settings.ffmpeg_bin,
        "-y",
        "-loglevel",
        "error",
        "-sseof",
        f"-{back_sec}",
        "-i",
        str(src),
        "-frames:v",
        "1",
        "-q:v",
        "3",
        str(dest),
    ]
    try:
        subprocess.run(cmd, capture_output=True, timeout=60, check=True)
    except Exception:  # noqa: BLE001 —— 抽帧失败不影响这一段出片
        return False
    return dest.is_file() and dest.stat().st_size > 0


def frame_has_content(path: Path) -> bool:
    """忽略宽银幕黑边，用画面本身的明暗变化排除纯色帧，保留有细节的夜景。"""
    from PIL import Image

    try:
        with Image.open(path) as image:
            low, high = image.convert("L").resize((64, 36)).crop((6, 6, 58, 30)).getextrema()
            return high - low >= 8
    except OSError:
        return False


def grab_continuity_frame(src: Path, dest: Path, *, fraction: float = 0.85) -> bool:
    """优先保留收尾动作，遇到渐隐或空帧再向前找接戏画面。"""
    for offset in (0.05, 0.25, 0.6):
        if grab_last_frame(src, dest, back_sec=offset) and frame_has_content(dest):
            return True
    if grab_frame_at(src, dest, fraction=fraction) and frame_has_content(dest):
        return True
    dest.unlink(missing_ok=True)
    return False


def probe_leading_silence(path: Path) -> float:
    """音频开头那段静音有多长（秒）；读不到或开头不是静音就返回 0。

    TTS 出来的音频自带一段前导静音（实测 0.5 秒上下），直接合进去会让旁白比文档写
    的时间晚起 —— 调用方拿这个值把延迟补回来（见 _attach_narration）。
    """
    import re
    import subprocess

    try:
        out = subprocess.run(
            [
                get_settings().ffmpeg_bin,
                "-i",
                str(path),
                "-af",
                "silencedetect=n=-45dB:d=0.15",
                "-f",
                "null",
                "-",
            ],
            capture_output=True,
            text=True,
            timeout=60,
        ).stderr
    except Exception:  # noqa: BLE001
        return 0.0
    start = re.search(r"silence_start: ([\d.]+)", out)
    if not start or float(start.group(1)) > 0.05:
        return 0.0      # 开头不是静音，别乱裁
    end = re.search(r"silence_end: ([\d.]+)", out)
    return float(end.group(1)) if end else 0.0


def audio_mean_volume(path: Path) -> float | None:
    """整段音轨的平均响度（dB），读不出来返回 None。

    用途：台词靠视频模型自己念（_DUBBING_ENABLED=False），它偶尔整段不开口，
    出 -40dB 的「静音对白片」。用平均响度做质检口径 —— 实测分界清晰：
    真开口的对白片 mean ≈ -22 ~ -28dB，静音片 ≈ -40dB 以下。
    """
    import re as _re
    import subprocess

    try:
        out = subprocess.run(
            [
                get_settings().ffmpeg_bin,
                "-i", str(path),
                "-af", "volumedetect",
                "-vn", "-f", "null", "-",
            ],
            capture_output=True,
            text=True,
            timeout=60,
        ).stderr
        m = _re.search(r"mean_volume: (-?[\d.]+) dB", out)
        return float(m.group(1)) if m else None
    except Exception:  # noqa: BLE001 —— 探测失败不挡流程
        return None


def has_audio_stream(path: Path) -> bool:
    """这段媒体里到底有没有音轨。没有 ffprobe 时用 `ffmpeg -i` 看（q1125d）。"""
    import subprocess

    from app.services import media_tools

    probe_exe = media_tools.ffprobe_exe()
    if not probe_exe:
        try:
            return bool(media_tools.ffmpeg_probe(path).get("has_audio"))
        except Exception:  # noqa: BLE001
            return False
    try:
        out = subprocess.run(
            [
                probe_exe,
                "-v",
                "error",
                "-select_streams",
                "a:0",
                "-show_entries",
                "stream=index",
                "-of",
                "csv=p=0",
                str(path),
            ],
            capture_output=True,
            text=True,
            timeout=30,
        ).stdout
    except Exception:  # noqa: BLE001
        return False
    return bool(out.strip())


def normalize_h3_v2v_video(
    source: Path,
    dest: Path,
    *,
    seconds: float = 5.0,
    fps: int = 24,
) -> bool:
    """把 H3 V2V 源视频统一成恒定帧率，并保留原声或补静音。"""
    import subprocess

    duration = max(0.5, min(float(seconds), 5.0))
    has_audio = has_audio_stream(source)
    dest.parent.mkdir(parents=True, exist_ok=True)
    cmd = [
        get_settings().ffmpeg_bin,
        "-y",
        "-loglevel",
        "error",
        "-i",
        str(source),
    ]
    if not has_audio:
        cmd += [
            "-f",
            "lavfi",
            "-i",
            "anullsrc=r=48000:cl=stereo",
        ]
    cmd += [
        "-t",
        f"{duration:.3f}",
        "-vf",
        f"fps={fps}",
        "-fps_mode",
        "cfr",
        "-map",
        "0:v:0",
        "-map",
        "0:a:0" if has_audio else "1:a:0",
        "-af",
        "apad",
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-crf",
        "20",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        "-ar",
        "48000",
        "-b:a",
        "160k",
        "-shortest",
        "-movflags",
        "+faststart",
        str(dest),
    ]
    try:
        subprocess.run(cmd, capture_output=True, timeout=300, check=True)
    except Exception:  # noqa: BLE001
        dest.unlink(missing_ok=True)
        return False
    return dest.is_file() and dest.stat().st_size > 0


def speech_regions(
    path: Path, *, noise_db: int = -35, min_silence: float = 0.15
) -> list[tuple[float, float]]:
    """这一段音轨里「有人在说」的时间段（秒）。

    视频模型的口型和它自己那条音轨是同一次生成的 —— 它开口的时间就是画面动嘴的
    时间。所以给对白配音时要贴到这几段上，不能按文档的理想时间码硬放（实测文档写
    0.30 秒开口，模型 0.97 秒才张嘴，配音就早了一大截）。
    没音轨 / 解析不出来就返回空列表，调用方按原时间码处理。
    """
    import re
    import subprocess

    dur = float(probe_media(path).get("duration_sec") or 0.0)
    if dur <= 0 or not has_audio_stream(path):
        return []
    try:
        out = subprocess.run(
            [
                get_settings().ffmpeg_bin,
                "-i",
                str(path),
                "-af",
                f"silencedetect=n={noise_db}dB:d={min_silence}",
                "-f",
                "null",
                "-",
            ],
            capture_output=True,
            text=True,
            timeout=60,
        ).stderr
    except Exception:  # noqa: BLE001
        return []
    silences: list[tuple[float, float]] = []
    opened: float | None = None
    for line in out.splitlines():
        m = re.search(r"silence_start: ([\d.]+)", line)
        if m:
            opened = float(m.group(1))
            continue
        m = re.search(r"silence_end: ([\d.]+)", line)
        if m and opened is not None:
            silences.append((opened, float(m.group(1))))
            opened = None
    if opened is not None:
        silences.append((opened, dur))
    regions: list[tuple[float, float]] = []
    prev = 0.0
    for a, b in silences:
        if a - prev >= min_silence:
            regions.append((prev, a))
        prev = max(prev, b)
    if dur - prev >= min_silence:
        regions.append((prev, dur))
    return regions


def mix_dubbing(
    video: Path,
    cues: list[tuple[Path, int, float]],
    dest: Path,
    *,
    normalize: bool = True,
    keep_original: float = 0.0,
) -> bool:
    """把若干条 TTS 配音按各自起点混进成片，默认**画面原声整轨丢掉**。

    为什么要连对白一起丢掉：视频模型自己配的对白实测会念成乱语 —— 一段本来没有
    台词的片子，它也照样念了 4 秒 -12dB 的胡话，把 -19dB 的旁白整个盖住（成片
    ASR 出来全是乱码）。所以成片的声音**完全由我们生成**：旁白用主角/归属角色的
    音色，对白用说话人自己的音色。

    `keep_original`（0~1）：把画面原声当**底噪**按这个增益一起混进来。静音对白镜
    的兜底配音走这个模式 —— 原声里没有台词（那正是要兜底的原因），只剩风雪 / 火堆
    这些环境音，丢了可惜；压到 0.3 左右既不抢 TTS，又能留住环境声。

    cues: [(音频文件, 起点毫秒, 开头裁掉多少秒)] —— 裁的是 TTS 自带的前导静音。
    失败返回 False（调用方保留原始成片，不阻塞主流程）。
    """
    import subprocess

    items = [c for c in cues if Path(c[0]).is_file()]
    if not items:
        return False
    settings = get_settings()
    parts: list[str] = []
    heads: list[str] = []
    for i, (audio, delay_ms, trim_start_s) in enumerate(items, start=1):
        chain: list[str] = []
        # TTS 自带的前导静音先裁掉（不裁的话会比文档写的时间晚开口）
        if trim_start_s > 0.02:
            chain.append(f"atrim=start={trim_start_s:.3f},asetpts=N/SR/TB")
        if normalize:
            # 各段响度要一致：不同音色 / 段落实测差 20dB 以上，上下句会一高一低
            chain.append("loudnorm=I=-16:TP=-1.5:LRA=11")
        # 文档给的起点（比如 0.30 秒）要真的生效：把音频往后推这么多
        if int(delay_ms) > 0:
            chain.append(f"adelay={int(delay_ms)}:all=1")
        parts.append(f"[{i}:a]{','.join(chain) or 'anull'}[a{i}]")
        heads.append(f"[a{i}]")
    mix_inputs = len(items)
    if keep_original > 0 and has_audio_stream(video):
        # 原声当底噪：按增益压低后一起进 amix
        parts.append(f"[0:a]volume={keep_original:.2f}[bed]")
        heads.append("[bed]")
        mix_inputs += 1
    parts.append(
        "".join(heads)
        + f"amix=inputs={mix_inputs}:duration=longest:dropout_transition=0:normalize=0,"
        "alimiter=limit=0.97,apad[out]"
    )
    cmd = [settings.ffmpeg_bin, "-y", "-loglevel", "error", "-i", str(video)]
    for audio, _delay, _trim in items:
        cmd += ["-i", str(audio)]
    cmd += [
        "-filter_complex",
        ";".join(parts),
        "-map",
        "0:v:0",
        "-map",
        "[out]",
        "-c:v",
        "copy",
        "-c:a",
        "aac",
        "-b:a",
        "160k",
        "-shortest",
        str(dest),
    ]
    try:
        subprocess.run(cmd, capture_output=True, timeout=180, check=True)
    except Exception:  # noqa: BLE001 —— 合成失败不影响这一段出片
        return False
    return dest.is_file() and dest.stat().st_size > 0


def probe_media(path: Path) -> dict:
    """读宽高/时长/帧率。失败返回空 dict（不阻塞主流程）。

    有 ffprobe 用 ffprobe；没有（imageio-ffmpeg 只带 ffmpeg）就用 `ffmpeg -i` 解析，
    换成同样的 json 形状往下走（media_tools.ffprobe_like，q1125d）。
    """
    import json
    import subprocess

    from app.services import media_tools

    probe_exe = media_tools.ffprobe_exe()
    if probe_exe:
        cmd = [
            probe_exe, "-v", "error",
            "-select_streams", "v:0",
            "-show_entries", "stream=width,height,duration,avg_frame_rate",
            "-show_entries", "format=duration,size",
            "-of", "json", str(path),
        ]
        try:
            out = subprocess.run(cmd, capture_output=True, timeout=30, check=True).stdout
            data = json.loads(out or b"{}")
        except Exception:  # noqa: BLE001 —— 探测失败不影响素材落库
            return {}
    else:
        try:
            data = media_tools.ffprobe_like(path, select="v")
        except Exception:  # noqa: BLE001
            data = None
        if not data:
            return {}

    info: dict = {}
    streams = data.get("streams") or []
    if streams:
        if streams[0].get("width"):
            info["width"] = int(streams[0]["width"])
        if streams[0].get("height"):
            info["height"] = int(streams[0]["height"])
        # 帧率：拼接时判断能不能直接流拷贝要用（只看时长会漏掉帧率不一致的段）
        rate = str(streams[0].get("avg_frame_rate") or "")
        if "/" in rate:
            num, _, den = rate.partition("/")
            try:
                if float(den) > 0:
                    info["fps"] = round(float(num) / float(den), 3)
            except (TypeError, ValueError):
                pass
    fmt = data.get("format") or {}
    dur = fmt.get("duration") or (streams[0].get("duration") if streams else None)
    if dur:
        try:
            info["duration_sec"] = float(dur)
        except (TypeError, ValueError):
            pass
    if fmt.get("size"):
        try:
            info["file_size_bytes"] = int(fmt["size"])
        except (TypeError, ValueError):
            pass
    if "file_size_bytes" not in info and path.is_file():
        info["file_size_bytes"] = path.stat().st_size
    return info


def media_aspect_issue(path: Path, ratio: str) -> str | None:
    """Reject a different canvas format, allowing small upstream size rounding."""
    try:
        rw, rh = (float(value) for value in ratio.split(":"))
        info = probe_media(Path(path))
        width, height = int(info.get("width") or 0), int(info.get("height") or 0)
        if min(rw, rh, width, height) <= 0:
            return None
    except (ValueError, TypeError):
        return None
    if abs((width / height) / (rw / rh) - 1) > 0.03:
        return (
            f"画幅不符：实际 {width}×{height}，要求 {ratio}。"
            "请修正首帧或模型画幅设置后重出，不自动裁切主体"
        )
    return None


def _ydif_samples(path: Path, video_filter: str) -> list[float]:
    """跑一次 FFmpeg，取相邻采样帧的平均亮度差。"""
    import re
    import subprocess

    try:
        proc = subprocess.run(
            [
                get_settings().ffmpeg_bin,
                "-hide_banner",
                "-i",
                str(path),
                "-vf",
                f"{video_filter},tblend=all_mode=difference,signalstats,"
                "metadata=print:key=lavfi.signalstats.YAVG",
                "-an",
                "-f",
                "null",
                "-",
            ],
            capture_output=True,
            timeout=120,
        )
        output = (proc.stdout + proc.stderr).decode("utf-8", "ignore")
        return [float(x) for x in re.findall(r"YAVG=([0-9.]+)", output)]
    except Exception:  # noqa: BLE001
        return []


def _sample_summary(values: list[float]) -> dict:
    """去掉片头两帧后汇总运动幅度，避免首帧黑场把静帧抬成「有运动」。"""
    import statistics

    values = sorted(values[2:] if len(values) > 5 else values)
    if len(values) < 3:
        return {}

    def percentile(frac: float) -> float:
        index = round((len(values) - 1) * frac)
        return values[max(0, min(len(values) - 1, index))]

    return {
        "samples": len(values),
        "avg": round(statistics.mean(values), 3),
        "p50": round(percentile(0.5), 3),
        "p75": round(percentile(0.75), 3),
        "max": round(max(values), 3),
    }


def motion_stats(path: Path) -> dict:
    """粗略量化视频是否真的在动。失败返回空 dict，不影响出片主流程。

    全画面和中心区域各算一次：固定机位的人物对话主要看中心区域，纯色背景 /
    地毯会稀释全画面的帧差。两路都低于阈值才判「接近静帧」。
    """
    full = _sample_summary(_ydif_samples(path, "fps=2"))
    center = _sample_summary(
        _ydif_samples(path, "fps=2,crop=iw*0.6:ih*0.8")
    )
    if not full or not center:
        return {}
    return {"full": full, "center": center}


def _frame_has_detail(path: Path, fraction: float) -> bool | None:
    levels = _frame_levels(path, fraction)
    if levels is None:
        return None
    return max(levels) - min(levels) >= 8


def _frame_levels(path: Path, fraction: float) -> list[int] | None:
    import tempfile

    thumb = Path(
        tempfile.NamedTemporaryFile(suffix=".jpg", delete=False).name
    )
    try:
        if not grab_frame_at(path, thumb, fraction=fraction):
            return None
        from PIL import Image

        with Image.open(thumb) as image:
            pixels = image.convert("L").resize((64, 64))
            return list(pixels.getdata())
    except Exception:  # noqa: BLE001
        return None
    finally:
        thumb.unlink(missing_ok=True)


def _motion_score(path: Path) -> float | None:
    frames = [
        levels
        for fraction in (0.2, 0.5, 0.8)
        if (levels := _frame_levels(path, fraction)) is not None
    ]
    if len(frames) < 2:
        return None
    scores = [
        sum(abs(left - right) for left, right in zip(first, second)) / len(first)
        for first, second in zip(frames, frames[1:])
    ]
    return max(scores)


def video_quality_issue(
    path: Path,
    *,
    require_audio: bool = False,
    require_audio_signal: bool = False,
    require_motion: bool = False,
    expected_duration_sec: float | None = None,
    min_bytes_per_second: int = 0,
) -> str | None:
    """Return a user-facing defect for placeholder, silent, or broken media."""
    path = Path(path)
    if not path.is_file() or path.stat().st_size <= 0:
        return "视频文件不存在或为空"

    duration = float(probe_media(path).get("duration_sec") or 0.0)
    if expected_duration_sec is not None and expected_duration_sec > 0:
        if duration <= 0:
            return "无法读取成片实际时长，已拒绝保存"
        tolerance = max(0.75, expected_duration_sec * 0.02)
        if abs(duration - expected_duration_sec) > tolerance:
            return (
                f"成片时长异常（实际 {duration:.1f} 秒，"
                f"应为 {expected_duration_sec:.1f} 秒）"
            )
    if duration > 0 and min_bytes_per_second > 0:
        bytes_per_second = path.stat().st_size / duration
        if bytes_per_second < min_bytes_per_second:
            return "视频码率异常，疑似占位或纯色画面"

    if require_audio:
        if not has_audio_stream(path):
            return "视频缺少音轨，已拒绝保存"
        if require_audio_signal:
            volume = audio_mean_volume(path)
            if volume is not None and volume <= -45:
                return "视频音轨接近静音，已拒绝保存"

    frames = [
        detail
        for fraction in (0.2, 0.5, 0.8)
        if (detail := _frame_has_detail(path, fraction)) is not None
    ]
    if frames and not any(frames):
        return "视频画面为纯色或近静帧，已拒绝保存"
    if require_motion:
        motion = _motion_score(path)
        if motion is not None and motion < 0.15:
            return "视频画面几乎没有运动，已拒绝保存"
    return None


def probe_audio(path: Path) -> dict:
    """音频时长/体积。

    不能复用 `probe_media` —— 那里固定 `-select_streams v:0`，
    纯音频文件没有视频流，ffprobe 会直接报错、什么都拿不到。
    没有 ffprobe 时用 `ffmpeg -i` 解析（q1125d）。
    """
    import json
    import subprocess

    from app.services import media_tools

    probe_exe = media_tools.ffprobe_exe()
    if probe_exe:
        cmd = [
            probe_exe, "-v", "error",
            "-select_streams", "a:0",
            "-show_entries", "stream=codec_name,duration",
            "-show_entries", "format=duration,size",
            "-of", "json", str(path),
        ]
        try:
            out = subprocess.run(cmd, capture_output=True, timeout=30, check=True).stdout
            data = json.loads(out or b"{}")
        except Exception:  # noqa: BLE001 —— 探测失败不影响落库
            return {}
    else:
        try:
            data = media_tools.ffprobe_like(path, select="a")
        except Exception:  # noqa: BLE001
            data = None
        if not data:
            return {}

    info: dict = {}
    streams = data.get("streams") or []
    if streams and streams[0].get("codec_name"):
        info["codec"] = streams[0]["codec_name"]
    fmt = data.get("format") or {}
    dur = fmt.get("duration") or (streams[0].get("duration") if streams else None)
    if dur:
        try:
            info["duration_sec"] = float(dur)
        except (TypeError, ValueError):
            pass
    if fmt.get("size"):
        try:
            info["file_size_bytes"] = int(fmt["size"])
        except (TypeError, ValueError):
            pass
    if "file_size_bytes" not in info and path.is_file():
        info["file_size_bytes"] = path.stat().st_size
    return info


def trim_audio(path: Path, seconds: float) -> bool:
    """把音频截到指定时长，保留原编码；成功后就地替换文件。"""
    import subprocess

    target = max(0.1, float(seconds))
    temp = path.with_name(f"{path.stem}.trim{path.suffix}")
    temp.unlink(missing_ok=True)
    try:
        subprocess.run(
            [
                get_settings().ffmpeg_bin,
                "-y",
                "-loglevel",
                "error",
                "-i",
                str(path),
                "-map",
                "0:a:0",
                "-c:a",
                "copy",
                "-t",
                f"{target:.3f}",
                str(temp),
            ],
            capture_output=True,
            timeout=180,
            check=True,
        )
        if not temp.is_file() or temp.stat().st_size <= 0:
            return False
        temp.replace(path)
        return True
    except Exception:  # noqa: BLE001 —— 截取失败时保留完整音频
        temp.unlink(missing_ok=True)
        return False


def human_title(prompt: str | None, fallback: str = "未命名") -> str:
    """从提示词里截一个短标题当素材名。"""
    text = (prompt or "").strip().replace("\n", " ")
    if not text:
        return fallback
    return text[:40] + ("…" if len(text) > 40 else "")


def _ass_time(seconds: float) -> str:
    value = max(0.0, float(seconds))
    hours = int(value // 3600)
    minutes = int(value % 3600 // 60)
    secs = value % 60
    return f"{hours}:{minutes:02d}:{secs:05.2f}"


def _ass_text(text: str, width: int = 18) -> str:
    plain = " ".join(str(text or "").split())
    escaped = plain.replace("\\", "\\\\").replace("{", "\\{").replace("}", "\\}")
    return "\\N".join(escaped[i : i + width] for i in range(0, len(escaped), width))


def still_video(
    still: Path,
    dest: Path,
    *,
    seconds: float,
    size: tuple[int, int] = (720, 1280),
    fps: int = 24,
) -> bool:
    """把静帧铺满画布并缓慢推近，输出无音轨视频。"""
    import subprocess

    w, h = size
    frames = max(1, int(round(max(0.5, seconds) * fps)))
    chain = (
        f"[0:v]scale={w * 2}:{h * 2}:force_original_aspect_ratio=increase,"
        f"crop={w * 2}:{h * 2},"
        f"zoompan=z='min(zoom+0.0006,1.12)':d={frames}"
        f":x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':s={w}x{h}:fps={fps},"
        "format=yuv420p[v]"
    )
    dest.parent.mkdir(parents=True, exist_ok=True)
    cmd = [
        get_settings().ffmpeg_bin, "-v", "error", "-y",
        "-loop", "1", "-framerate", str(fps), "-i", str(still),
        "-filter_complex", chain,
        "-map", "[v]", "-an", "-frames:v", str(frames),
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "20",
        "-movflags", "+faststart", str(dest),
    ]
    try:
        subprocess.run(cmd, capture_output=True, timeout=300, check=True)
    except Exception:  # noqa: BLE001
        return False
    return dest.is_file() and dest.stat().st_size > 0


def burn_subtitles(video: Path, cues: list[dict], dest: Path) -> bool:
    """把旁白烧进画面，保留原音轨；字幕不显示说话人。"""
    import subprocess
    import tempfile

    rows = []
    for cue in cues or []:
        text = str(cue.get("text") or "").strip()
        if not text:
            continue
        try:
            start = max(0.0, float(cue.get("start") or 0.0))
            end = max(start + 0.15, float(cue.get("end") or 0.0))
        except (TypeError, ValueError):
            continue
        rows.append((start, end, _ass_text(text)))
    if not rows:
        return False

    info = probe_media(video)
    width = int(info.get("width") or 0) or 1280
    height = int(info.get("height") or 0) or 720
    font_size = max(24, int(min(width, height) * 0.05))
    margin_v = max(36, int(height * 0.08))
    ass = [
        "[Script Info]",
        "ScriptType: v4.00+",
        f"PlayResX: {width}",
        f"PlayResY: {height}",
        "WrapStyle: 0",
        "ScaledBorderAndShadow: yes",

        "[V4+ Styles]",
        "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
        f"Style: Default,Noto Sans CJK SC,{font_size},&H00FFFFFF,&H00FFFFFF,&H00000000,&H80000000,0,0,0,0,100,100,0,0,1,3,1,2,40,40,{margin_v},1",

        "[Events]",
        "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    ]
    ass.extend(
        f"Dialogue: 0,{_ass_time(start)},{_ass_time(end)},Default,,0,0,0,,{text}"
        for start, end, text in rows
    )
    dest.parent.mkdir(parents=True, exist_ok=True)
    try:
        with tempfile.TemporaryDirectory(prefix="comic_subs_") as tmp:
            Path(tmp, "subs.ass").write_text("\n".join(ass), encoding="utf-8")
            subprocess.run(
                [
                    get_settings().ffmpeg_bin, "-v", "error", "-y",
                    "-i", str(Path(video).resolve()),
                    "-vf", "ass=subs.ass",
                    "-map", "0:v:0", "-map", "0:a?",
                    "-c:v", "libx264", "-preset", "veryfast", "-crf", "18",
                    "-c:a", "copy", "-movflags", "+faststart",
                    str(Path(dest).resolve()),
                ],
                cwd=tmp,
                capture_output=True,
                timeout=600,
                check=True,
            )
    except Exception:  # noqa: BLE001
        return False
    return dest.is_file() and dest.stat().st_size > 0


def concat_videos(
    paths: list[Path],
    dest: Path,
    clip_durations: list[float] | None = None,
    *,
    finish_audio: bool = False,
) -> bool:
    """几段视频按顺序拼成一条（本地文件）。失败返回 False。

    本地生成的多段编码参数一致，先试**流拷贝**（秒级完成、不重编、无损）；
    参数不一致时再退回滤镜拼接 + 重编码（统一到第一段的尺寸）。
    """
    import os
    import subprocess
    import tempfile

    if not paths or any(not p for p in paths):
        return False
    files = [Path(p) for p in paths]
    if any(not p.is_file() for p in files):
        return False
    limits = [
        max(0.0, float(value or 0.0))
        for value in (clip_durations or [])
    ]
    if len(limits) != len(files):
        limits = []
    trimmed = any(value > 0 for value in limits)
    if len(files) == 1:
        try:
            if not trimmed and not finish_audio:
                shutil.copyfile(files[0], dest)
            else:
                settings = get_settings()
                duration = float(probe_media(files[0]).get("duration_sec") or 0)
                limit = min(limits[0], duration or limits[0]) if trimmed else duration
                has_audio = has_audio_stream(files[0])
                args = [
                    settings.ffmpeg_bin,
                    "-y",
                    "-loglevel",
                    "error",
                    "-i",
                    str(files[0]),
                    "-t",
                    f"{limit:.3f}",
                    "-c:v",
                    "libx264",
                    "-pix_fmt",
                    "yuv420p",
                    "-preset",
                    "veryfast",
                    "-crf",
                    "20",
                ]
                if has_audio:
                    args += ["-c:a", "aac", "-b:a", "160k"]
                    if finish_audio:
                        args += ["-af", "loudnorm=I=-16:TP=-1.5:LRA=11", "-ar", "48000"]
                else:
                    args += ["-an"]
                args.append(str(dest))
                subprocess.run(args, capture_output=True, timeout=600, check=True)
        except Exception:  # noqa: BLE001
            return False
        return dest.is_file() and dest.stat().st_size > 0

    settings = get_settings()
    # 各段时长之和：拼完拿它当对照。对不上说明时间戳坏了 —— 不同分辨率的片子
    # 直接流拷贝就会出这种事（帧数对、容器时长飙到三倍，实测过一次）。
    metas = [probe_media(p) for p in files]
    total = sum(
        min(limit, float(meta.get("duration_sec") or limit))
        if limit > 0
        else float(meta.get("duration_sec") or 0.0)
        for limit, meta in zip(limits or [0.0] * len(files), metas)
    )
    # **能不能流拷贝**：只有所有段的 宽×高×帧率 完全一致才敢直接 copy。
    # 只看总时长是不够的 —— 尺寸不同的段流拷贝出来的片子时长照样对，
    # 但播放到中段会切 SPS（分辨率中途变化），很多播放器直接判损坏。
    # 实测本项目：视频模型产物 1280x704、静帧旁白产物 1280x720，必须走重编。
    sigs = {
        (int(m.get("width") or 0), int(m.get("height") or 0), round(float(m.get("fps") or 0), 2))
        for m in metas
    }
    audio_presence = [has_audio_stream(p) for p in files]
    # Stream copy can silently drop audio when one clip has no audio stream.
    # Re-encode in that case so every interval gets a valid audio track.
    same_shape = (
        not trimmed
        and not finish_audio
        and len(sigs) == 1
        and all(s[0] and s[1] for s in sigs)
        and all(audio_presence)
    )
    with tempfile.NamedTemporaryFile(
        "w", suffix=".txt", delete=False, encoding="utf-8"
    ) as fh:
        for p in files:
            fh.write(f"file '{p.as_posix()}'\n")
        listfile = fh.name
    try:
        if same_shape:
            try:
                subprocess.run(
                    [
                        settings.ffmpeg_bin, "-y", "-loglevel", "error",
                        "-f", "concat", "-safe", "0", "-i", listfile,
                        "-c", "copy", str(dest),
                    ],
                    capture_output=True,
                    timeout=600,
                    check=True,
                )
                if dest.is_file() and dest.stat().st_size > 0:
                    got = float(probe_media(dest).get("duration_sec") or 0.0)
                    if (
                        (total <= 0 or abs(got - total) <= max(0.5, total * 0.05))
                        and has_audio_stream(dest)
                    ):
                        return True
            except Exception:  # noqa: BLE001 —— 参数不一致时流拷贝会失败，走下面的重编
                pass

        info = metas[0] if metas else {}
        w = int(info.get("width") or 0) or 704
        h = int(info.get("height") or 0) or 1280
        # 帧率也要归一：静帧是 24fps、上游视频多是 25/30fps，混排不归一的话
        # concat 按第一段的时基走，后面的帧落在不匹配的栅格上（卡顿 / 音画渐进漂移）。
        fps = float(info.get("fps") or 0) or 30.0
        args = [settings.ffmpeg_bin, "-y", "-loglevel", "error"]
        for p in files:
            args += ["-i", str(p)]
        parts: list[str] = []
        # 有的段可能压根没有音频流（上游视频无声 / 兜底产物），直接引用 [i:a]
        # 会让整个 filter_complex 报错、导出 500 —— 没声的段补一条静音轨，
        # 时长按该段视频时长对齐，避免后面段 A/V 错位。
        for i, p in enumerate(files):
            limit = limits[i] if limits else 0.0
            clip_length = float(metas[i].get("duration_sec") or 0)
            if limit > 0:
                clip_length = min(limit, clip_length or limit)
            video_trim = (
                f"trim=duration={limit:.3f},setpts=PTS-STARTPTS,"
                if limit > 0
                else "setpts=PTS-STARTPTS," if finish_audio else ""
            )
            parts.append(
                f"[{i}:v]{video_trim}scale={w}:{h}:force_original_aspect_ratio=decrease,"
                f"pad={w}:{h}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps={fps:.3f}[v{i}]"
            )
            sample_rate = 48000 if finish_audio else 44100
            if audio_presence[i]:
                audio_trim = (
                    f"atrim=duration={limit:.3f},asetpts=PTS-STARTPTS,"
                    if limit > 0
                    else ""
                )
                if finish_audio and clip_length > 0:
                    audio_trim = (
                        f"atrim=duration={clip_length:.3f},asetpts=PTS-STARTPTS,"
                        f"aresample={sample_rate},aformat=channel_layouts=stereo,"
                        f"apad,atrim=duration={clip_length:.3f},"
                        "afade=t=in:d=0.005,"
                        f"afade=t=out:st={max(0.0, clip_length - 0.005):.3f}:d=0.005"
                    )
                    parts.append(f"[{i}:a]{audio_trim}[a{i}]")
                else:
                    parts.append(f"[{i}:a]{audio_trim}aresample={sample_rate}[a{i}]")
            else:
                parts.append(
                    f"anullsrc=r={sample_rate}:cl=stereo,atrim=0:{clip_length or 1.0}[a{i}]"
                )
        chain = "".join(f"[v{i}][a{i}]" for i in range(len(files)))
        audio_label = "raw_audio" if finish_audio else "ao"
        parts.append(f"{chain}concat=n={len(files)}:v=1:a=1[vo][{audio_label}]")
        if finish_audio:
            # One timeline-level mix; never overlap dialogue or shorten the picture cuts.
            parts.append("[raw_audio]loudnorm=I=-16:TP=-1.5:LRA=11[ao]")
        args += [
            "-filter_complex", ";".join(parts),
            "-map", "[vo]", "-map", "[ao]",
            "-c:v", "libx264", "-pix_fmt", "yuv420p", "-preset", "veryfast", "-crf", "20",
            "-c:a", "aac", "-b:a", "160k",
        ]
        if finish_audio:
            args += ["-ar", "48000"]
        args.append(str(dest))
        try:
            subprocess.run(args, capture_output=True, timeout=1800, check=True)
        except Exception:  # noqa: BLE001
            return False
        return dest.is_file() and dest.stat().st_size > 0
    finally:
        try:
            os.unlink(listfile)
        except OSError:
            pass
from app.services.image_prompt import CHARACTER_SHEET_BUST



SINGLE_CHARACTER_REF_SUFFIX = "_single_ref"


def is_single_character_reference(src: Path) -> bool:
    """图片是否已是由 PDF 原图裁好的单人角色参考（不再二次硬裁）。"""
    return SINGLE_CHARACTER_REF_SUFFIX in Path(src).stem


def _character_bust_crop_box(src: Path) -> tuple[float, float, float, float] | None:
    """定位角色板第一格的右边界，避免固定比例裁进下一视角。"""
    try:
        from PIL import Image

        with Image.open(src) as raw:
            image = raw.convert("L")
            width, height = image.size
            top = CHARACTER_SHEET_BUST[2]
            crop_height = CHARACTER_SHEET_BUST[3]
            # Locate the gap between heads. Shoulders and full-body poses can
            # touch at the bottom of the board and hide the first separator.
            band = image.crop((
                0, int(height * (top + crop_height * 0.08)),
                width, int(height * (top + crop_height * 0.55)),
            ))
            band.thumbnail((480, 240))
            band_width, band_height = band.size
            if band_width < 40 or band_height < 20:
                return None
            pixels = band.load()
            blank = [
                sum(pixels[x, y] < 245 for y in range(band_height))
                <= max(1, int(band_height * 0.01))
                for x in range(band_width)
            ]
            start = int(band_width * 0.12)
            stop = int(band_width * 0.65)
            min_gap = max(3, int(band_width * 0.012))
            for x in range(start, max(start, stop - min_gap + 1)):
                if any(not column for column in blank[:x]) and all(blank[x : x + min_gap]):
                    right = max(0.16, x / band_width)
                    return (0.0, right, top, crop_height)
    except Exception:  # noqa: BLE001 —— 找不到可靠分隔时交给调用方处理
        pass
    return None


def crop_character_bust(src: Path) -> Path | None:
    """从角色设定板里裁出**单人正面头部特写**那一格，供图模型当参考图。失败回 None。

    为什么要裁：设定板（见 image_prompt 的 _CHARACTER【构图】）一张图里画了同一个人
    的四个视角（头部特写 + 正视 / 侧视 / 后视）。直接整张喂图模型，模型会「照着板
    画」——把侧视 / 后视也当成画面里的人，一个角色出两个（实测镜头 3：前景坐着
    的老周背后又站着一个老周）。裁成单人就没有可以复制的第二个人。

    为什么取头部特写而不是全身正视：全身正视是**站立**姿势，会跟本镜要的坐 /
    蜷缩 / 躺打架；头部特写只带五官、年龄感、发型和服装领口，姿势留给提示词。

    带缓存：源图没更新就直接复用（`<源文件名>_bust_v4.png` 挨着源图放）。
    """
    import subprocess

    src = Path(src)
    if src.suffix.lower() not in IMAGE_EXT or not src.is_file():
        return None
    dest = src.with_name(f"{src.stem}_bust_v4.png")
    try:
        if (
            dest.is_file()
            and dest.stat().st_size > 0
            and dest.stat().st_mtime >= src.stat().st_mtime
        ):
            return dest
    except OSError:
        return None
    box = _character_bust_crop_box(src)
    if box is None:
        return None
    left, width, top, height = box
    vf = f"crop=iw*{width}:ih*{height}:iw*{left}:ih*{top}"
    try:
        subprocess.run(
            [
                get_settings().ffmpeg_bin,
                "-y",
                "-loglevel",
                "error",
                "-i",
                str(src),
                "-vf",
                vf,
                str(dest),
            ],
            capture_output=True,
            timeout=60,
            check=True,
        )
    except Exception:  # noqa: BLE001 —— 裁图失败就回退用整张设定板，不挡出片
        return None
    return dest if dest.is_file() and dest.stat().st_size > 0 else None


def _voice_sample_start(sample: Path, *, duration: float, seconds: float) -> float:
    """在视频中段找一段非静音区域，返回适合截取音色样本的起点。"""
    search_start = max(0.0, duration * 0.25)
    search_end = min(duration, duration * 0.75)
    fallback = max(
        0.0,
        min(duration - seconds, duration * 0.5 - seconds * 0.5),
    )
    if search_end <= search_start:
        return fallback
    try:
        regions = speech_regions(sample)
    except Exception:  # noqa: BLE001 —— 检测失败时回退到中段，不影响取样
        return fallback
    voiced = [
        (max(search_start, start), min(search_end, end))
        for start, end in regions
        if min(search_end, end) > max(search_start, start)
    ]
    if not voiced:
        return fallback

    voice_start = max(voiced, key=lambda item: item[1] - item[0])[0]
    latest_start = max(0.0, duration - seconds)
    return min(voice_start, latest_start)


def _voice_sample_roots() -> tuple[Path, ...]:
    # 兼容旧目录、独立部署的前端和把用户媒体单独挂载到其他磁盘的开发环境。
    public = Path("frontend/public/voice_samples")
    return (
        static_root().parent.parent / public,
        Path(get_settings().frontend_dist) / "voice_samples",
        BACKEND_DIR.parent / public,
    )


def voice_sample_path(key: str | None) -> Path | None:
    """只从内置音色目录和素材包中按音色 key 读取。"""
    name = (key or "").strip()
    if not re.fullmatch(r"[\w-]+", name):
        return None
    for root in _voice_sample_roots():
        for path in (root / f"{name}.mp3", root / "pack" / f"{name}.mp3"):
            if path.is_file():
                return path
    return None


def public_voice_sample_url(sample: Path) -> str:
    """URL for a built-in sample served by ShotFilm's public voice catalog."""
    from urllib.parse import quote, urlsplit

    settings = get_settings()
    base = settings.voice_sample_public_base_url or settings.public_base_url
    endpoint = urlsplit(base)
    if endpoint.scheme not in ("http", "https") or endpoint.hostname in (None, "localhost", "127.0.0.1", "::1"):
        raise ValueError("轻语 H3 需要公网音色试听地址，请配置 VOICE_SAMPLE_PUBLIC_BASE_URL")
    for root in _voice_sample_roots():
        if sample.is_relative_to(root) and ".." not in sample.parts:
            relative = sample.relative_to(root).as_posix()
            return f"{base.rstrip('/')}/voice_samples/{quote(relative)}"
    raise ValueError("请选择内置音色目录中的试听样本")


def voice_sample_data_url(
    sample: Path,
    *,
    seconds: float = 2.0,
    start_seconds: float | None = None,
) -> str | None:
    """角色试听样本 → 2 秒音频 data URL，交给视频模型做音色参考。

    Agnes 的 audios 限制是每段 2–12 秒、最多 3 段；试听包里的样本常超过 10 秒，
    直接叠加会超总时长。这里统一截成 2 秒，只保留音色，不带完整台词。
    未指定 start_seconds 时，优先从视频 25%–75% 的非静音区域取样，避免截到
    片头片尾的静音或环境空镜。
    """
    import subprocess
    import tempfile

    if not sample.is_file():
        return None
    clip_seconds = max(2.0, min(12.0, seconds))
    duration = float(probe_audio(sample).get("duration_sec") or 0.0)
    if start_seconds is None:
        start = _voice_sample_start(
            sample,
            duration=duration,
            seconds=clip_seconds,
        )
    else:
        start = max(0.0, float(start_seconds))
        if duration > 0:
            start = min(start, max(0.0, duration - clip_seconds))
    with tempfile.TemporaryDirectory(prefix="voice_ref_") as tmp:
        dest = Path(tmp) / "voice.mp3"
        cmd = [
            get_settings().ffmpeg_bin,
            "-y", "-loglevel", "error",
            "-i", str(sample),
            "-ss", f"{start:.3f}",
            "-t", f"{clip_seconds:.2f}",
            "-vn", "-ac", "2", "-ar", "32000",
            "-c:a", "libmp3lame", "-b:a", "64k",
            str(dest),
        ]
        try:
            subprocess.run(cmd, capture_output=True, timeout=30, check=True)
            data = dest.read_bytes()
        except Exception:  # noqa: BLE001 —— 截取失败就不要硬塞不合法参考音频
            return None
    if not data:
        return None
    return "data:audio/mpeg;base64," + base64.b64encode(data).decode()
