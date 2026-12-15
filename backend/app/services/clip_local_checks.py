"""出片后的本地画面检查（11-27，本机跑、不调模型、不花钱，只提醒不挡出片）。

两项：
- 烧进字幕：见 burned_subtitles.py。
- 镜头没切：英文稿写了 N 个 [Shot]，成片却几乎没切镜（维度囚笼第 2 集片段 03 写 4 镜、出来一个
  15 秒固定全景）。ffmpeg 把整段缩成 64×36 灰度逐帧，相邻帧平均差 > 22 记一次切镜（0.5 秒内只算一次，
  首尾 0.3 秒不算）。11 段实测：正常段检测到的镜头数 = 写的镜头数或少 1；有问题的两段是 1/4、2/4。
  检测到的镜头数 ×2 ≤ 写的镜头数（且写了 ≥3 镜）才提醒。

结果写成 clip.quality_review（status 仍 pending_review，source=local_check），卡片上显示短标签。
"""

from __future__ import annotations

import logging
import re
import subprocess
from pathlib import Path

from app.services import burned_subtitles

logger = logging.getLogger(__name__)

CUT_DIFF = 22.0
_SHOT_TAG = re.compile(r"\[Shot \d+\]")


def expected_shots(prompt: str | None) -> int:
    return len(_SHOT_TAG.findall(prompt or ""))


def cuts_from_diffs(diffs: list[float], *, fps: float = 24.0, duration: float | None = None) -> list[float]:
    """相邻帧差 → 切镜时刻（秒）。diffs[k] 是第 k 帧和第 k+1 帧的差。"""
    end = (duration if duration else (len(diffs) + 1) / fps) - 0.3
    out: list[float] = []
    for k, value in enumerate(diffs):
        t = (k + 1) / fps
        if value > CUT_DIFF and 0.3 < t < end and (not out or t - out[-1] > 0.5):
            out.append(round(t, 2))
    return out


def detect_cuts(path: Path) -> list[float] | None:
    try:
        from app.config import get_settings

        proc = subprocess.run(
            [get_settings().ffmpeg_bin, "-loglevel", "error", "-i", str(path),
             "-vf", "scale=64:36:flags=bilinear,format=gray", "-f", "rawvideo", "-pix_fmt", "gray", "-"],
            capture_output=True, timeout=180, check=True,
        )
        data, size = proc.stdout, 64 * 36
        frames = [data[i:i + size] for i in range(0, len(data) - size + 1, size)]
        if len(frames) < 10:
            return None
        diffs = [sum(abs(a - b) for a, b in zip(x, y)) / size for x, y in zip(frames, frames[1:])]
        from app.services.storage import probe_media

        media = probe_media(Path(path))
        duration = float(media.get("duration_sec") or 0) or None
        fps = (len(frames) / duration) if duration else 24.0
        return cuts_from_diffs(diffs, fps=fps, duration=duration)
    except Exception as exc:  # noqa: BLE001
        logger.info("cut check skipped: %s", exc)
        return None


def build_review(url: str, version: int | None, *, subtitles: list, cuts: list[float] | None,
                 expected: int) -> dict | None:
    issues, labels, checks = [], [], {}
    if subtitles:
        text = "、".join(f"{a:g}–{b:g} 秒" for a, b in subtitles[:6])
        issues.append(f"疑似烧进字幕：{text}（共 {len(subtitles)} 处）")
        labels.append("疑似字幕")
        checks["burned_subtitles"] = [list(s) for s in subtitles]
    if cuts is not None and expected >= 3 and (len(cuts) + 1) * 2 <= expected:
        issues.append(f"稿子写了 {expected} 个镜头，成片只切出 {len(cuts) + 1} 个（镜头没按稿切）")
        labels.append("镜头没切")
        checks["shots"] = {"expected": expected, "detected": len(cuts) + 1, "cuts": cuts}
    if not issues:
        return None
    return {
        "status": "pending_review",
        "reason": "；".join(issues),
        "issues": issues,
        "label": "·".join(labels),
        "checks": checks,
        "video_url": url,
        "prompt_version": version,
        "source": "local_check",
    }


def run(path: Path, url: str, *, version: int | None, prompt: str | None) -> dict | None:
    subtitles = burned_subtitles.detect(Path(path))
    expected = expected_shots(prompt)
    cuts = detect_cuts(Path(path)) if expected >= 3 else None
    return build_review(url, version, subtitles=subtitles, cuts=cuts, expected=expected)
