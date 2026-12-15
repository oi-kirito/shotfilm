"""整集导出任务：comic.export_episode。

一集的各片段（当前版本）按顺序拼成一条 mp4，存进 static，任务中心可下载。
进度 = 已处理段数 / 总段数（ProgressTicker 在独立会话里写回 progress / stage /
result.processed），取消时掐断正在跑的 ffmpeg。拼接本身见 services/video_concat.py。
"""

from __future__ import annotations

import logging
import threading
import uuid
from datetime import datetime

from starlette.concurrency import run_in_threadpool

from app.models import Project, ProjectEpisode
from app.services import storage
from app.services.episode_export import collect_episode_segments, restore_segments
from app.services.tasks.context import HandlerError, TaskContext, TaskOutcome
from app.services.tasks.handlers._shared import make_asset
from app.services.tasks.progress import ProgressTicker
from app.services.tasks.registry import register
from app.services.video_concat import (
    ConcatCanceled,
    FfmpegMissingError,
    VideoConcatError,
    concat_uniform,
    plan_segments,
    require_ffmpeg,
)

logger = logging.getLogger(__name__)

# 素材库「来源」标记：前端按它显示「整集导出」
EXPORT_SOURCE = "episode_export"

# 进度区间：0-5 准备，5-93 逐段处理，93-99 最终合成，100 完成
_START, _SPAN, _FINAL = 5, 88, 95


def export_progress(done: int, total: int) -> tuple[int, str]:
    """(进度, 文案)。纯函数：已处理段数 / 总段数。"""
    total = max(1, int(total or 1))
    done = max(0, min(int(done or 0), total))
    if done >= total:
        return _FINAL, f"已处理 {total}/{total} 段 · 正在合成整集"
    return _START + done * _SPAN // total, f"已处理 {done}/{total} 段"


def _safe_name(text: str) -> str:
    bad = '\\/:*?"<>|\r\n\t'
    cleaned = "".join("_" if ch in bad else ch for ch in str(text or "")).strip()
    return cleaned[:40] or "整集"


@register
class ComicExportEpisode:
    domain = "comic"
    task_type = "export_episode"
    async_capable = False

    async def run(self, ctx: TaskContext) -> TaskOutcome:
        try:
            return await self._run(ctx)
        except FfmpegMissingError as exc:
            return TaskOutcome.fail(str(exc), stage="缺少 ffmpeg")
        except ConcatCanceled as exc:
            return TaskOutcome.fail(str(exc), stage="已取消")
        except (VideoConcatError, HandlerError) as exc:
            return TaskOutcome.fail(str(exc), stage="导出失败")

    async def poll(self, ctx: TaskContext) -> TaskOutcome:  # noqa: ARG002 —— 同步任务不轮询
        return TaskOutcome.fail("导出任务不支持轮询")

    async def _run(self, ctx: TaskContext) -> TaskOutcome:
        session = ctx.session
        project = await session.get(Project, str(ctx.param("project_id") or ""))
        if project is None or project.user_id != ctx.task.user_id:
            raise HandlerError("项目不存在")
        episode = await session.get(ProjectEpisode, str(ctx.param("episode_id") or ""))
        if episode is None or episode.project_id != project.id:
            raise HandlerError("分集不存在")

        # 先查 ffmpeg：缺的话别白跑探测，直接给出安装提示
        ffmpeg, ffprobe = await run_in_threadpool(require_ffmpeg)
        snapshot = ctx.param("segments")
        segments = (restore_segments(snapshot) if snapshot is not None
                    else await collect_episode_segments(session, episode))
        plan = plan_segments(segments, skip_missing=bool(ctx.param("skip_missing")))
        ratio = str(ctx.param("ratio") or "") or None

        stamp = datetime.now().strftime("%m%d%H%M%S")
        # 文件名每次不同：/static 带长缓存，同名重导会让浏览器一直拿旧片
        dest = storage.user_dir(project.user_id) / (
            f"episode_{episode.index}_export_{len(plan.included)}seg_{stamp}_{uuid.uuid4().hex[:8]}.mp4"
        )
        state = {"done": 0, "total": len(plan.included)}

        def on_progress(done: int, _total: int) -> None:
            state["done"] = done

        def compute(_elapsed: float, _real) -> tuple[int, str]:
            return export_progress(state["done"], state["total"])

        cancel = threading.Event()
        try:
            async with ProgressTicker(
                ctx.task.id,
                compute,
                floor=int(ctx.task.progress or 0),
                result_patch=lambda: {"processed": state["done"], "total": state["total"]},
            ):
                info = await run_in_threadpool(
                    concat_uniform,
                    [s.paths for s in plan.included],
                    dest,
                    ratio=ratio,
                    on_progress=on_progress,
                    cancel=cancel,
                    ffmpeg=ffmpeg,
                    ffprobe=ffprobe,
                )
        except BaseException:
            # 用户点了取消（CancelledError）或别的异常：协程停了，线程里的 ffmpeg 还在跑 —— 通知它停下
            cancel.set()
            raise

        warns: list[str] = []
        skipped = [s.index for s in plan.missing]
        if skipped:
            names = "、".join(str(i) for i in skipped[:8]) + (" 等" if len(skipped) > 8 else "")
            warns.append(f"已跳过 {len(skipped)} 段未出片（第 {names} 段）")
        stale = sum(1 for s in plan.included if s.stale)
        if stale:
            warns.append(f"{stale} 段仍是旧稿成片")
        seconds = info.get("seconds") or None
        title = _safe_name(project.title)
        assembly = {
            "url": storage.public_url(dest),
            "filename": f"{title}_第{episode.index}集_粗剪.mp4",
            "warning": "；".join(warns) or None,
            "seconds": seconds,
            "size_bytes": dest.stat().st_size if dest.is_file() else None,
            "clips": len(plan.included),
            "missing_clips": len(skipped),
            "skipped": skipped,
            "stale_clips": stale,
            "width": info.get("width"),
            "height": info.get("height"),
            "fps": info.get("fps"),
        }
        # 进素材库：和「合并视频」「画布成片」并列，标题「第 N 集 · 整集导出」。
        # 宽高时长 concat 已经量过，不再跑一遍 ffprobe；落库失败不影响导出本身（文件已经在了）
        asset_ids: list[str] = []
        label = f"第 {episode.index} 集 · 整集导出"
        try:
            asset = await make_asset(
                session,
                ctx,
                path=dest,
                url=assembly["url"],
                asset_type="video",
                prompt=label,
                title=label,
                project_id=project.id,
                probe=False,
                params={
                    "source": EXPORT_SOURCE,
                    "episode_id": episode.id,
                    "episode_index": episode.index,
                    "clips": len(plan.included),
                    "skipped": skipped,
                    "stale_clips": stale,
                    "ratio": ratio,
                    "duration": seconds,
                },
            )
            asset.width = info.get("width") or asset.width
            asset.height = info.get("height") or asset.height
            if seconds:
                asset.duration_sec = float(seconds)
            if asset.id:
                asset_ids.append(asset.id)
                assembly["asset_id"] = asset.id
        except Exception:  # noqa: BLE001 —— 素材库只是附带，导出结果照常返回
            logger.exception("整集导出：写入素材库失败（导出文件已生成）")

        sec_text = f" · {round(float(seconds))} 秒" if seconds else ""
        return TaskOutcome.done(
            result={
                "project_id": project.id,
                "episode_id": episode.id,
                "episode_index": episode.index,
                "processed": state["total"],
                "total": state["total"],
                "assembly": assembly,
            },
            asset_ids=asset_ids,
            stage=f"已导出 {len(plan.included)} 段{sec_text}",
        )
