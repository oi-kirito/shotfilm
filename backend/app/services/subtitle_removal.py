"""片段去字幕：纯函数部分（本机零 ffmpeg）。

约定（用户 11-24 定）：
- 本机不碰视频，不调用 ffmpeg / ffprobe。视频的读取、音轨、帧率、分辨率全部交给云机
  ComfyUI 工作流（VHS_LoadVideo → … → VHS_VideoCombine，原音轨从 LoadVideo 接回）。
- 本机只做三件事：框选矩形 → mask PNG（PIL）；把上传后的文件名和参数填进工作流；
  按 /object_info 判断云机能不能跑。
- 本模块不发任何网络请求、不读写数据库，方便单测。接入时由 handlers/api 调用。
"""

from __future__ import annotations

import copy
import io
from dataclasses import dataclass

# 默认字幕区域：底部 18%，左右留 4%（坐标都是相对原片的 0–1 比例）
DEFAULT_RECT = {"x": 0.04, "y": 0.80, "w": 0.92, "h": 0.18}
MIN_RECT_SIDE = 0.01

VIDEO_LOADERS = ("VHS_LoadVideo", "VHS_LoadVideoFFmpeg", "LoadVideo")
MASK_LOADERS = ("LoadImageMask", "LoadImage")
VIDEO_OUTPUTS = ("VHS_VideoCombine", "SaveVideo")

# 云机核对：每组里所有节点都要在 /object_info 里。和 docs/交接资料/去字幕/云机核对清单.json 一致。
CORE_MASK_NODES = (
    "LoadImageMask", "MaskToImage", "ImageToMask", "ImageScale",
    "GrowMask", "ImageCompositeMasked", "ImageBlur",
)
VIDEO_IO_GROUPS = {
    "vhs": ("VHS_LoadVideo", "VHS_VideoInfo", "VHS_VideoCombine"),
    "core_video": ("LoadVideo", "GetVideoComponents", "CreateVideo", "SaveVideo", "GetImageSize"),
}
ERASER_GROUPS = {
    "propainter": ("ProPainterInpaint",),
    "minimax_kijai": (
        "WanVideoModelLoader", "WanVideoVAELoader", "WanVideoEncode",
        "WanVideoMiniMaxRemoverEmbeds", "WanVideoSampler", "WanVideoDecode",
    ),
    "minimax_1038lab": ("MinimaxModelLoader", "MinimaxVideoRemover"),
}
INSTALL_HINTS = {
    "vhs": "ComfyUI Manager 搜「ComfyUI-VideoHelperSuite」（作者 Kosinkadink）",
    "propainter": "ComfyUI Manager 搜「ComfyUI ProPainter Nodes」（作者 daniabib）",
    "minimax_kijai": "ComfyUI Manager 搜「ComfyUI-WanVideoWrapper」（作者 kijai）",
    "minimax_1038lab": "ComfyUI Manager 搜「MiniMax-Remover」（作者 1038lab）",
}


class SubtitleRemovalError(ValueError):
    """给用户看的中文错误。"""


# --------------------------------------------------------------------- 矩形

def normalize_rect(rect: dict | None) -> dict:
    """把前端传来的框选矩形整理成 0–1 比例，越界裁回画面内；空值用默认底部 18%。"""
    if not rect:
        return dict(DEFAULT_RECT)
    try:
        x, y, w, h = (float(rect[key]) for key in ("x", "y", "w", "h"))
    except (KeyError, TypeError, ValueError) as exc:
        raise SubtitleRemovalError("字幕区域格式不对，需要 x / y / w / h 四个数") from exc
    if w < 0:
        x, w = x + w, -w
    if h < 0:
        y, h = y + h, -h
    x0, y0 = max(0.0, min(1.0, x)), max(0.0, min(1.0, y))
    x1, y1 = max(0.0, min(1.0, x + w)), max(0.0, min(1.0, y + h))
    if x1 - x0 < MIN_RECT_SIDE or y1 - y0 < MIN_RECT_SIDE:
        raise SubtitleRemovalError("字幕区域太小，请重新框选")
    return {"x": round(x0, 4), "y": round(y0, 4), "w": round(x1 - x0, 4), "h": round(y1 - y0, 4)}


def rect_to_pixels(rect: dict, width: int, height: int, *, pad: int = 0) -> tuple[int, int, int, int]:
    """比例矩形 → 像素 (left, top, right, bottom)，右下不含；pad 向外扩。"""
    if width <= 0 or height <= 0:
        raise SubtitleRemovalError("视频尺寸无效")
    r = normalize_rect(rect)
    left = int(r["x"] * width) - pad
    top = int(r["y"] * height) - pad
    right = int(round((r["x"] + r["w"]) * width)) + pad
    bottom = int(round((r["y"] + r["h"]) * height)) + pad
    return max(0, left), max(0, top), min(width, right), min(height, bottom)


def mask_png(rects: list[dict] | dict | None, width: int, height: int, *, pad: int = 0) -> bytes:
    """生成静态 mask PNG（灰度：白 = 要去掉的区域，黑 = 保留）。可多个矩形。

    尺寸必须和原片一致；工作流里还会再 ImageScale 一次兜底。只用 PIL，不碰视频。
    """
    from PIL import Image, ImageDraw

    items = rects if isinstance(rects, list) else [rects]
    image = Image.new("L", (int(width), int(height)), 0)
    draw = ImageDraw.Draw(image)
    for rect in items or [None]:
        left, top, right, bottom = rect_to_pixels(rect or DEFAULT_RECT, int(width), int(height), pad=pad)
        if right > left and bottom > top:
            draw.rectangle([left, top, right - 1, bottom - 1], fill=255)
    buf = io.BytesIO()
    image.save(buf, format="PNG")
    return buf.getvalue()


def process_size(width: int, height: int, *, short_side: int = 368, multiple: int = 8) -> tuple[int, int]:
    """ProPainter 处理分辨率：短边缩到 short_side（不放大），保持比例，取 multiple 的倍数。

    736×1312 → 368×656。处理完由工作流放回原尺寸，并且只替换 mask 区域。
    """
    if width <= 0 or height <= 0:
        raise SubtitleRemovalError("视频尺寸无效")
    scale = min(1.0, short_side / min(width, height))

    def snap(v: float) -> int:
        return max(multiple, int(round(v * scale / multiple)) * multiple)

    return snap(width), snap(height)


# --------------------------------------------------------------------- 工作流

@dataclass(frozen=True)
class DesubFields:
    video: str            # "1.inputs.video"
    mask: str             # "3.inputs.image"
    output_node: str
    eraser_node: str | None
    loader_type: str


def _nodes(workflow: dict) -> list[tuple[str, dict]]:
    return [(str(k), v) for k, v in (workflow or {}).items() if isinstance(v, dict)]


def detect_fields(workflow: dict) -> DesubFields:
    """在 API 格式工作流里找源视频、mask 图片、输出节点。找不到就报中文错。"""
    nodes = _nodes(workflow)
    video = next(((nid, n) for nid, n in nodes if n.get("class_type") in VIDEO_LOADERS), None)
    if video is None:
        raise SubtitleRemovalError("去字幕工作流里没有读视频的节点（VHS_LoadVideo / LoadVideo）")
    video_key = "video" if "video" in (video[1].get("inputs") or {}) else "file"
    mask_candidates = [(nid, n) for nid, n in nodes if n.get("class_type") in MASK_LOADERS]
    titled = [c for c in mask_candidates if "mask" in str((c[1].get("_meta") or {}).get("title", "")).lower()]
    mask = (titled or [c for c in mask_candidates if c[1].get("class_type") == "LoadImageMask"] or mask_candidates or [None])[0]
    if mask is None:
        raise SubtitleRemovalError("去字幕工作流里没有读 mask 的节点（LoadImageMask）")
    output = next(((nid, n) for nid, n in nodes if n.get("class_type") in VIDEO_OUTPUTS), None)
    if output is None:
        raise SubtitleRemovalError("去字幕工作流里没有视频输出节点（VHS_VideoCombine / SaveVideo）")
    eraser_types = {t for group in ERASER_GROUPS.values() for t in group} | {"ImageBlur"}
    eraser = next((nid for nid, n in nodes if n.get("class_type") in eraser_types), None)
    return DesubFields(
        video=f"{video[0]}.inputs.{video_key}",
        mask=f"{mask[0]}.inputs.image",
        output_node=output[0],
        eraser_node=eraser,
        loader_type=str(video[1].get("class_type")),
    )


def _set(workflow: dict, path: str, value) -> None:
    node_id, _, key = path.split(".", 2)
    workflow[node_id].setdefault("inputs", {})[key] = value


def fill_workflow(
    workflow: dict,
    *,
    video_name: str,
    mask_name: str,
    width: int | None = None,
    height: int | None = None,
    mask_expand: int | None = None,
) -> dict:
    """填入云机上传后的视频 / mask 文件名，返回新的工作流（不改入参）。

    width/height 给了就按原片算 ProPainter 处理分辨率；输出的分辨率、帧率、音轨
    由工作流自己从 VHS_VideoInfo / LoadVideo 取，这里不写死。
    """
    if not video_name or not mask_name:
        raise SubtitleRemovalError("缺少上传到云机的视频或 mask 文件名")
    out = copy.deepcopy(workflow)
    fields = detect_fields(out)
    _set(out, fields.video, video_name)
    _set(out, fields.mask, mask_name)
    if fields.loader_type.startswith("VHS_"):
        inputs = out[fields.video.split(".")[0]]["inputs"]
        # 原片原帧率、全部帧：不在 LoadVideo 里重采样
        inputs.update({"force_rate": 0, "custom_width": 0, "custom_height": 0,
                       "frame_load_cap": 0, "skip_first_frames": 0, "select_every_nth": 1})
    if width and height:
        pw, ph = process_size(int(width), int(height))
        for nid, node in _nodes(out):
            inputs = node.get("inputs") or {}
            if node.get("class_type") == "ProPainterInpaint":
                inputs["width"], inputs["height"] = pw, ph
            elif node.get("class_type") == "ImageScale" and _is_process_scale(out, nid):
                inputs["width"], inputs["height"] = pw, ph
    if mask_expand is not None:
        for _, node in _nodes(out):
            if node.get("class_type") == "GrowMask":
                node["inputs"]["expand"] = max(0, min(64, int(mask_expand)))
    return out


def _is_process_scale(workflow: dict, node_id: str) -> bool:
    """ImageScale 的宽高是写死的数字（不是连线）且下游是 ProPainterInpaint 才算「处理分辨率」节点。"""
    node = workflow.get(node_id) or {}
    if isinstance((node.get("inputs") or {}).get("width"), list):
        return False
    targets = {node_id}
    # 往下游最多走 3 层（ImageScale → ImageToMask → ProPainter）
    for _ in range(3):
        nxt = set()
        for nid, other in _nodes(workflow):
            for value in (other.get("inputs") or {}).values():
                if isinstance(value, list) and len(value) == 2 and str(value[0]) in targets:
                    if other.get("class_type") == "ProPainterInpaint":
                        return True
                    nxt.add(nid)
        targets = nxt
    return False


# --------------------------------------------------------------------- 云机核对

def check_instance(object_info_keys, model_files: dict | None = None) -> dict:
    """按 /object_info 键名判断云机能做到哪一步。

    返回 {"verdict": "ready"|"fast_only"|"install"|"blocked", "video_io", "erasers", "missing", "hints", "message"}。
    model_files 可选：{"diffusion_models": [...], "vae": [...]}（GET /models/<目录> 的结果），
    只用来检查 kijai 版 MiniMax 的权重；ProPainter 权重在插件目录里，接口看不到。
    """
    keys = set(object_info_keys or [])
    missing_core = [n for n in CORE_MASK_NODES if n not in keys]
    video_io = [name for name, group in VIDEO_IO_GROUPS.items() if all(n in keys for n in group)]
    erasers = [name for name, group in ERASER_GROUPS.items() if all(n in keys for n in group)]
    if "minimax_kijai" in erasers and model_files is not None:
        dm = [str(x) for x in model_files.get("diffusion_models") or []]
        vae = [str(x) for x in model_files.get("vae") or []]
        if not any("minimaxremover" in x.lower().replace("-", "").replace("_", "") for x in dm) or not any(
            "wan" in x.lower() for x in vae
        ):
            erasers.remove("minimax_kijai")
    missing = {
        name: [n for n in group if n not in keys]
        for name, group in {**VIDEO_IO_GROUPS, **ERASER_GROUPS}.items()
    }
    hints = []
    if not video_io:
        hints.append(INSTALL_HINTS["vhs"])
    if not erasers:
        hints.append(INSTALL_HINTS["propainter"])
    if missing_core:
        verdict, message = "blocked", "云机 ComfyUI 缺少核心节点（" + "、".join(missing_core) + "），请先升级 ComfyUI"
    elif not video_io:
        verdict, message = "install", "云机不能读写视频：请先安装 VideoHelperSuite 后重启"
    elif not erasers:
        verdict, message = "fast_only", "云机只能做快速模糊；要高质量去字幕请安装 ProPainter 节点"
    else:
        verdict, message = "ready", "云机节点齐全，可以去字幕"
    return {"verdict": verdict, "video_io": video_io, "erasers": erasers,
            "missing": missing, "missing_core": missing_core, "hints": hints, "message": message}


def vhs_combine_ok(object_info: dict) -> bool:
    """VHS_VideoCombine 能不能出带音频的 h264 mp4（云机缺 ffmpeg 时 format 里没有 video/*）。"""
    spec = (object_info or {}).get("VHS_VideoCombine") or {}
    inputs = spec.get("input") or {}
    fmt = (inputs.get("required") or {}).get("format")
    options = fmt[0] if isinstance(fmt, list) and fmt and isinstance(fmt[0], list) else []
    return "video/h264-mp4" in options and "audio" in (inputs.get("optional") or {})
