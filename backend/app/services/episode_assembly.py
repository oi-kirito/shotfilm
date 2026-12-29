"""Shared episode assembly for workbench exports and automatic production."""

from datetime import datetime
import uuid

from fastapi import HTTPException, status

from app.services.episode_export import collect_episode_segments, snapshot_segments, snapshot_version
from app.services import storage


async def assemble_episode(session, project, episode, body=None, *, require_complete=False) -> dict:
    p, ep = project, episode
    selected = body.clip_ids if body else None
    segments = await collect_episode_segments(session, ep, selected)
    if selected and {seg.clip_id for seg in segments} != set(selected):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "所选片段已不存在或不属于本集，请刷新后重新选择")
    version = snapshot_version(snapshot_segments(segments))
    if body and body.plan_version and body.plan_version != version:
        raise HTTPException(status.HTTP_409_CONFLICT, "片段版本或缺镜情况已变化，请重新预检并导出")
    parts = [path for seg in segments for path in seg.paths]
    issues = []
    missing = sum(not seg.ready for seg in segments)
    stale = sum(seg.stale for seg in segments)
    for seg in segments:
        if not seg.ready:
            reason = seg.reason or "缺少完整成片"
            if seg.missing_shots:
                reason += "（缺第 " + "、".join(map(str, seg.missing_shots)) + " 镜）"
            if seg.included_shots:
                reason += "，预览版包含第 " + "、".join(map(str, seg.included_shots)) + " 镜"
            issues.append({"index": seg.index, "reason": reason, "included_shots": seg.included_shots,
                           "missing_shots": seg.missing_shots})
        if seg.stale:
            issues.append({"index": seg.index, "reason": "成片仍是旧稿"})
    if not parts:
        details = "；".join(f"第 {issue['index']} 段{issue['reason']}" for issue in issues)
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "这一集还没有可下载的成片" + ("：" + details if details else ""))

    warns: list[str] = []
    if missing:
        warns.append(f"{missing} 段未完整出片，导出会缺少情节：" + "；".join(
            f"第 {issue['index']} 段{issue['reason']}" for issue in issues if "missing_shots" in issue
        ))
    if stale:
        warns.append(f"{stale} 段仍是旧稿成片")
    from app.services.video_concat import ffmpeg_missing_message

    no_ffmpeg = ffmpeg_missing_message("整集拼接 / 下载")
    preflight = {
        "clips": len(parts), "missing_clips": missing, "stale_clips": stale,
        "plan_version": version,
        "segments": [seg.as_dict() for seg in segments],
        "review_clips": 0, "issues": issues,
        "requires_confirmation": bool(warns),
        "warning": "；".join(warns) if warns else None,
        # 预检就告诉前端拼不了，免得用户确认完才看到失败（新增字段，前端不认也不影响）
        "ffmpeg_ok": no_ffmpeg is None,
        "ffmpeg_message": no_ffmpeg,
    }
    if require_complete and missing:
        raise HTTPException(status.HTTP_409_CONFLICT, "整集缺少完整成片：" + "；".join(warns))
    if require_complete and stale:
        indices = "、".join(str(seg.index) for seg in segments if seg.stale)
        raise HTTPException(status.HTTP_409_CONFLICT, f"第 {indices} 段仍是旧稿成片")
    if body and body.preflight:
        return preflight
    if no_ffmpeg:
        # 以前没有 ffmpeg 时 concat_videos 返回 False，报「拼接失败，请稍后重试」——重试也不会好
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, no_ffmpeg)
    if warns and not (body and body.allow_preview):
        raise HTTPException(status.HTTP_409_CONFLICT, "导出前需确认预览版：" + "；".join(warns))

    # 文件名必须**每次都不一样**：/static 带一周的 Cache-Control（deploy 里还有
    # immutable），同名文件重导后浏览器 / nginx 会连着 7 天回旧片 —— 用户以为
    # 「重出了还是旧画面」。vo 产物那边早就是这条规矩，导出这里以前漏了。
    stamp = datetime.now().strftime("%m%d%H%M%S")
    dest = storage.user_dir(p.user_id) / (
        f"episode_{ep.index}_{len(parts)}clips_{stamp}_{uuid.uuid4().hex[:8]}.mp4"
    )
    # concat_videos 里面是 subprocess.run（ffmpeg 重编码可能跑几分钟），不能在
    # async def 里直接调 —— 那会把事件循环整个卡住，期间所有请求 / 任务轮询全部停摆。
    # 丢到线程池里跑。
    from starlette.concurrency import run_in_threadpool

    ok = await run_in_threadpool(storage.concat_videos, parts, dest, finish_audio=True)
    if not ok:
        raise HTTPException(
            status.HTTP_500_INTERNAL_SERVER_ERROR,
            ffmpeg_missing_message("整集拼接 / 下载") or "拼接失败：有片段文件可能已损坏或规格异常，请检查后重试",
        )
    info = storage.probe_media(dest)
    return {
        **preflight,
        "url": storage.public_url(dest),
        "clips": len(parts),
        "missing_clips": missing,
        "stale_clips": stale,
        "seconds": info.get("duration_sec"),
        "size_bytes": dest.stat().st_size,
    }
