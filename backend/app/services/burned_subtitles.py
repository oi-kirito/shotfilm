"""成片「烧进字幕」检测（11-27，本地、不调模型、不花钱）。

背景：H3 出片稿里已经写了 without subtitles / captions，模型仍会把对白、旁白烧成画面底部的
白字黑边字幕（维度囚笼第 2 集 03/07/09 每段 3–4 次）。原来的画面质检（clip_qa）按用户决定
不再挡出片，于是这类问题只能靠人眼一段段看。

做法：用 ffmpeg 按 4 fps 抽画面底部中间一条（宽 12%–88%、高 78%–96%），灰度后找「亮白像素
紧挨着深色描边」—— 这就是字幕字形的特征；普通亮处（天空、白墙、衬衫）旁边没有深色描边，
得分很低。实测（11 段成片）：有字幕的帧 10–38，没有的 ≤4.4；阈值 8，连续 ≥3 帧（≥0.75 秒）
才算一条；11-28 再加「命中要集中在一两行」（见 band_score），27 段全部判对，
才算一条，避免一闪而过的高光误报。

只做提醒：结果写进 clip.quality_review（status 仍是 pending_review，不挡衔接、不自动重出），
时间轴卡片上显示「疑似字幕」，用户自己决定要不要重出。检测失败一律当没检测到。
"""

from __future__ import annotations

import logging
import subprocess
from pathlib import Path

logger = logging.getLogger(__name__)

FPS = 4
THRESHOLD = 8.0
MIN_RUN = 3
BAND = (0.12, 0.78, 0.88, 0.96)  # x0, y0, x1, y1（占画面比例）


ROW_CONCENTRATION = 0.35  # 80% 的命中像素要落在底部条高度 35% 以内（字幕是一两行字）


def _subtitle_rows(hit) -> bool:
    """字形要有一定高度，且 80% 的命中集中在一两行内。"""
    from PIL import Image

    h = hit.height
    rows = hit.resize((1, h), Image.BOX).tobytes()
    # 车窗、栏杆的横向亮边可能很长，但通常只有上下各两行，忽略零星噪点。
    noise = max(rows) * 0.05
    if sum(v > noise for v in rows) < h * 0.10:
        return False
    need, acc, a = 0.8 * sum(rows), 0, 0
    for b in range(h):
        acc += rows[b]
        while a < b and acc - rows[a] >= need:
            acc -= rows[a]
            a += 1
        if acc >= need and b - a + 1 <= h * ROW_CONCENTRATION:
            return True
    return False


def band_score(band) -> float:
    """一条灰度图（PIL "L"）的字幕得分：亮白且 2 像素内有深色描边的像素，千分比。

    11-28：命中像素散在整条底部（白球鞋、阳光地砖、白桌腿，第 1 集 17）时记 0 ——
    真字幕集中在一两行里（27 段实测：字幕帧行高占比 0.19–0.24，误报帧 0.60–0.82）。
    """
    from PIL import ImageChops, ImageFilter

    white = band.point(lambda v: 255 if v > 215 else 0)
    dark = band.point(lambda v: 255 if v < 70 else 0).filter(ImageFilter.MaxFilter(5))
    hit = ImageChops.multiply(white, dark)
    total = max(1, band.size[0] * band.size[1])
    count = hit.histogram()[255]
    score = count * 1000.0 / total
    if count >= 30 and not _subtitle_rows(hit):
        return 0.0
    # 两字短句、压缩后的小字实测最低 2.7‰，只补靠近底部、居中且有字间隙的短行。
    if count >= 30 and 2.6 <= score < THRESHOLD:
        w, h = hit.size
        left, top, right, bottom = hit.getbbox()
        line_height = bottom - top
        if (
            top >= h * 0.45 and abs((left + right) / 2 - w / 2) <= w * (0.02 if score < 6 else 0.04)
            and 1.75 * line_height <= right - left <= 5 * line_height
            and hit.getprojection()[0][left:right].count(0) >= 2
        ):
            return THRESHOLD
    return score


def spans_from_scores(scores: list[float], *, fps: int = FPS) -> list[tuple[float, float]]:
    """逐帧得分 → 疑似字幕时段 [(起, 止)] 秒。"""
    spans: list[tuple[float, float]] = []
    start = None
    for i, score in enumerate([*scores, 0.0]):
        if score >= THRESHOLD:
            if start is None:
                start = i
        elif start is not None:
            if i - start >= MIN_RUN:
                spans.append((round(start / fps, 2), round(i / fps, 2)))
            start = None
    return spans


def detect(path: Path, *, ffmpeg_bin: str | None = None) -> list[tuple[float, float]]:
    """返回疑似烧进字幕的时段；出错返回空列表。"""
    try:
        from PIL import Image

        from app.config import get_settings
        from app.services.storage import probe_media

        media = probe_media(Path(path))
        width, height = int(media.get("width") or 0), int(media.get("height") or 0)
        if width <= 0 or height <= 0:
            return []
        x0, y0 = int(width * BAND[0]), int(height * BAND[1])
        cw, ch = int(width * BAND[2]) - x0, int(height * BAND[3]) - y0
        cw -= cw % 2
        ch -= ch % 2
        proc = subprocess.run(
            [
                ffmpeg_bin or get_settings().ffmpeg_bin, "-loglevel", "error", "-i", str(path),
                "-vf", f"fps={FPS},crop={cw}:{ch}:{x0}:{y0},format=gray",
                "-f", "rawvideo", "-pix_fmt", "gray", "-",
            ],
            capture_output=True, timeout=180, check=True,
        )
        size = cw * ch
        data = proc.stdout
        scores = [
            band_score(Image.frombytes("L", (cw, ch), data[i:i + size]))
            for i in range(0, len(data) - size + 1, size)
        ]
        return spans_from_scores(scores)
    except Exception as exc:  # noqa: BLE001
        logger.info("burned subtitle check skipped: %s", exc)
        return []


def review(url: str, version: int | None, spans: list[tuple[float, float]]) -> dict | None:
    """检测结果 → quality_review（只提醒，不挡出片）。没检测到返回 None。"""
    if not spans:
        return None
    text = "、".join(f"{a:g}–{b:g} 秒" for a, b in spans[:6])
    issue = f"疑似烧进字幕：{text}（共 {len(spans)} 处）"
    return {
        "status": "pending_review",
        "reason": issue,
        "issues": [issue],
        "checks": {"burned_subtitles": [list(s) for s in spans]},
        "video_url": url,
        "prompt_version": version,
        "source": "local_subtitle_check",
    }
