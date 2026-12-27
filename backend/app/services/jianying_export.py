"""草稿：剪映/CapCut 导出的核心构建函数（纯函数，不依赖 DB/会话，方便单测）。

剪映草稿本质是一对 JSON 文件放在一个文件夹里：
    draft_content.json   完整时间线（tracks + materials），本模块的主要产出
    draft_meta_info.json 草稿库索引用的小元数据（名字、时长、封面等）

格式参考（2026-12 查证，社区逆向文档，非 ByteDance 官方）：
- 顶层字段：id / name / duration(微秒) / fps / canvas_config{width,height,ratio} /
  platform{app_source, app_version} / tracks[] / materials{videos[], audios[], texts[], ...}
- segment 四要素：material_id（指向 materials.* 的某一条）、target_timerange（在时间线上的位置，微秒）、
  source_timerange（取素材的哪一段，微秒）、extra_material_refs（配套素材，如转场/特效，这版不用）
- **已知兼容性边界**（必须讲清楚，不能含糊）：
  1. CapCut 国际版 6.x-9.x 和剪映（国内）5.9 的草稿是明文 JSON；剪映 6.0 起本地草稿会被加密，
     加密格式未逆向。本模块只负责"生成一份全新的明文草稿"，不处理"读取/修改已有的加密草稿"——
     如果用户的剪映版本 >= 6.0 且已经打开过这个目录，行为未知，建议导出到一个全新、从未被剪映打开过的文件夹。
  2. 本模块只生成视频轨（每个片段成片按顺序接排），不生成字幕轨/音频轨/转场——这些留作后续增强，
     已在交接记录里写明，不在这版范围内。
  3. 路径：`materials.videos[].path` 直接写本机真实绝对路径（ShotFilm 渲染产物所在的 static 目录），
     不把视频文件复制进草稿文件夹——优点是导出快、不占双倍磁盘；代价是如果把导出的 json 挪到别的机器，
     会找不到素材，剪映会提示"媒体丢失"。这个权衡写进了文档，没有偷偷隐瞒。
"""

from __future__ import annotations

import time
import uuid
from typing import Any

# 常见画幅 -> 剪映 canvas_config。超出这个表的宽高比例，按 9:16 兜底（不报错）。
_CANVAS_BY_RATIO: dict[str, tuple[int, int]] = {
    "16:9": (1920, 1080),
    "9:16": (1080, 1920),
    "1:1": (1080, 1080),
    "4:5": (1080, 1350),
}

_US_PER_SEC = 1_000_000


def _uid() -> str:
    return str(uuid.uuid4())


def canvas_config_for(ratio: str | None) -> dict[str, Any]:
    width, height = _CANVAS_BY_RATIO.get((ratio or "").strip(), _CANVAS_BY_RATIO["9:16"])
    key = ratio if ratio in _CANVAS_BY_RATIO else "9:16"
    return {"width": width, "height": height, "ratio": key}


def build_jianying_draft(
    segments: list[dict[str, Any]],
    *,
    name: str,
    aspect_ratio: str | None = None,
    fps: int = 30,
) -> tuple[dict[str, Any], dict[str, Any], list[dict[str, Any]]]:
    """把一批片段（按顺序）拼成一份剪映草稿。

    segments 的每一项是跟 `app.services.episode_export.collect_episode_segments()` /
    `video_concat.Segment` 同一套字段的 dict（API 层用 `dataclasses.asdict(seg)` 转一下）：
        {"index": int, "duration": float, "paths": list[str], "reason": str|None, "stale": bool}

    - paths 为空或 reason 非空（包括只出了一部分分镜）：整段跳过时间线，计入 missing[]，reason 直接透传
      episode_export 已经给好的中文原因（"未出片" / "成片文件丢失" / "部分分镜未出片"），
      不是这边自己编的措辞——跟工作台其它地方的提示保持一致。
    - paths 有且只有 1 条：片段级成片，直接整段接上时间线。
    - media 和 paths 一一对应，优先采用实际素材尺寸和时长，缺少时长时按片段计划时长均分。

    返回：(draft_content, draft_meta_info, missing)
    """
    canvas = canvas_config_for(aspect_ratio)
    draft_id = _uid()
    video_track_id = _uid()

    video_materials: list[dict[str, Any]] = []
    video_segments: list[dict[str, Any]] = []
    missing: list[dict[str, Any]] = []
    cursor_us = 0

    ordered = sorted(segments or [], key=lambda s: s.get("index") or 0)
    for seg in ordered:
        index = seg.get("index")
        paths = [str(p) for p in (seg.get("paths") or []) if p]
        duration_sec = float(seg.get("duration") or 0.0)
        if not paths or seg.get("reason"):
            missing.append({"index": index, "reason": seg.get("reason") or "未出片"})
            continue
        media = seg.get("media") or [{} for _ in paths]
        durations = [
            info["duration_sec"] if (info.get("duration_sec") or 0) > 0 else duration_sec / len(paths)
            for info in media
        ]
        if any(d <= 0 for d in durations):
            missing.append({"index": index, "reason": "时长为 0，跳过"})
            continue

        for i, path in enumerate(paths):
            duration_us = int(round(durations[i] * _US_PER_SEC))
            if duration_us <= 0:
                continue
            material_id = _uid()
            suffix = f"-{i + 1}" if len(paths) > 1 else ""
            video_materials.append({
                "id": material_id,
                "type": "video",
                "path": path,
                "duration": duration_us,
                "width": media[i].get("width") or canvas["width"],
                "height": media[i].get("height") or canvas["height"],
                "has_audio": True,
                # 剪映认素材名只作展示用，不影响能不能打开；放片段号方便用户在剪映里认出是哪一段
                "material_name": f"片段{index if index is not None else '?'}{suffix}",
            })
            video_segments.append({
                "id": _uid(),
                "material_id": material_id,
                "target_timerange": {"start": cursor_us, "duration": duration_us},
                "source_timerange": {"start": 0, "duration": duration_us},
                "extra_material_refs": [],
                "clip": {"rotation": 0, "alpha": 1.0},
                "speed": 1.0,
                "volume": 1.0,
                "visible": True,
                "render_index": len(video_segments),
            })
            cursor_us += duration_us

    draft_content = {
        "id": draft_id,
        "name": name,
        "duration": cursor_us,
        "fps": fps,
        "canvas_config": canvas,
        "platform": {"app_source": "lv", "app_version": "unknown", "os": "windows"},
        "tracks": [
            {"id": video_track_id, "type": "video", "name": "ShotFilm 成片", "segments": video_segments},
        ],
        "materials": {
            "videos": video_materials,
            "audios": [],
            "texts": [],
            "stickers": [],
            "video_effects": [],
            "material_animations": [],
            "transitions": [],
            "common_masks": [],
            "canvases": [],
            "speeds": [],
            "audio_fades": [],
            "placeholder_infos": [],
        },
        "extra_info": {"source": "shotfilm-export", "exported_at": int(time.time())},
        "free_render_index_mode_on": False,
    }

    draft_meta_info = {
        "draft_id": draft_id,
        "draft_name": name,
        "draft_fold_path": "",  # 由用户把导出的文件夹放到剪映草稿目录后，由剪映自己回填
        "draft_duration": cursor_us,
        "draft_cover": "",
        "tm_draft_create": int(time.time() * 1000),
        "tm_draft_modified": int(time.time() * 1000),
    }

    return draft_content, draft_meta_info, missing
