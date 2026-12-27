"""音频生成任务：ACE Music 文生音乐。"""

from __future__ import annotations

from app.services.ark import get_ark_client
from app.services.ark.music import generate_music, music_duration_is_sufficient
from app.services.tasks.context import HandlerError, TaskContext, TaskOutcome
from app.services.tasks.handlers._shared import (
    check_canvas_model,
    fail_outcome,
    friendly_error,
    make_asset,
    pick_model,
)
from app.services.tasks.registry import register
from app.services import storage


class _SkipDurationCheck(Exception):
    """没有 ffprobe：跳过时长核验（内部控制流用）。"""


def _probed_duration(path) -> float:
    info = storage.probe_audio(path)
    duration = info.get("duration_sec")
    if not info.get("codec") or duration is None:
        raise HandlerError("音频文件无法解码或时长探测失败")
    try:
        actual = float(duration)
    except (TypeError, ValueError) as exc:
        raise HandlerError("音频文件时长无效") from exc
    if actual <= 0:
        raise HandlerError("音频文件时长为零")
    return actual


@register
class AudioGenerate:
    domain = "audio"
    task_type = "generate"
    async_capable = False

    async def run(self, ctx: TaskContext) -> TaskOutcome:
        try:
            return await self._run(ctx)
        except Exception as exc:  # noqa: BLE001
            return fail_outcome(ctx, exc)

    async def _run(self, ctx: TaskContext) -> TaskOutcome:
        prompt = str(ctx.param("prompt") or "").strip()
        if not prompt:
            raise HandlerError("音乐提示词不能为空")
        lyrics = str(ctx.param("lyrics") or "")
        requested_duration = int(ctx.param("duration", 30) or 30)

        entry = await pick_model(ctx, "audio_generation")
        if (entry.capabilities or {}).get("audio_protocol") != "acemusic":
            raise HandlerError("音频节点请选择 ACE Music 模型")
        client = get_ark_client(entry.provider_key)
        check_canvas_model(ctx, entry, client)
        result = await generate_music(
            client,
            model=entry.upstream_model,
            prompt=prompt,
            lyrics=lyrics,
            duration=requested_duration,
            instrumental=bool(ctx.param("instrumental", False)),
            language=str(ctx.param("language") or "zh"),
            fmt=str(ctx.param("format") or "mp3"),
            bpm=int(ctx.param("bpm") or 0) or None,
        )
        path, url = storage.save_bytes(
            ctx.task.user_id,
            result.data,
            ext=f".{result.fmt}",
            prefix="music",
        )
        from app.services.video_concat import ffmpeg_missing_message

        # 没有 ffprobe 时量不了时长：以前直接报「音频文件无法解码或时长探测失败」，已经生成（已扣费）
        # 的音乐被丢掉。现在照常交付，时长按请求值记，并标记未核验。
        unverified = bool(ffmpeg_missing_message())
        try:
            if unverified:
                raise _SkipDurationCheck
            actual_duration = _probed_duration(path)
            if actual_duration > requested_duration + 0.25 and storage.trim_audio(
                path, requested_duration
            ):
                actual_duration = _probed_duration(path)
            if not music_duration_is_sufficient(
                actual_duration,
                requested_duration,
            ):
                raise HandlerError(
                    f"音频实际时长 {actual_duration:.2f} 秒，"
                    f"短于请求的 {requested_duration} 秒"
                )
        except _SkipDurationCheck:
            actual_duration = float(requested_duration)
        except Exception:
            path.unlink(missing_ok=True)
            raise
        asset = await make_asset(
            ctx.session,
            ctx,
            path=path,
            url=url,
            asset_type="audio",
            prompt=prompt,
            model=entry,
            title="音频生成",
            params={
                "duration": actual_duration,
                "instrumental": bool(ctx.param("instrumental", False)),
                "language": str(ctx.param("language") or "zh"),
                "format": result.fmt,
                "lyrics": lyrics,
                **({"duration_unverified": True} if unverified else {}),
            },
            project_id=ctx.param("project_id"),
        )
        return TaskOutcome.done(
            result={
                "prompt": prompt,
                "duration": asset.duration_sec or actual_duration,
                "lyrics": lyrics,
                "assets": [{"id": asset.id, "url": asset.cdn_url, "type": "audio"}],
                "model": entry.upstream_model,
            },
            asset_ids=[asset.id],
            stage="音乐已生成",
        )
