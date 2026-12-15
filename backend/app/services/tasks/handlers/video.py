"""视频生成任务（Seedance 异步两段式）。

run()  提交上游任务 → awaiting_poll（不占执行槽位）
poll() 由 poller 每 8 秒查一次 → 出片后落库结算
"""

import logging
import re
import uuid
from datetime import datetime, timezone

from sqlalchemy import select
from starlette.concurrency import run_in_threadpool

from app.config import get_settings
from app.models import Asset, Conversation
from app.services import storage
from app.services.ark import create_video_task, get_ark_client, poll_video_task
from app.services.ark.mock import mock_video_bytes
from app.services.tasks.context import HandlerError, TaskContext, TaskOutcome
from app.services.tasks.handlers._shared import (
    download_to_local,
    fail_outcome,
    friendly_error,
    make_asset,
    model_label,
    pick_model,
    ref_urls,
)
from app.services.tasks.handlers._shared import (
    is_transient_error,
    upstream_render_progress,
)
from app.services.tasks.registry import register

logger = logging.getLogger(__name__)

POLL_INTERVAL_SEC = 8.0
# 轮询上限：8 秒 × 150 ≈ 20 分钟，超时判定失败，避免任务永远挂着
MAX_POLLS = 150
MAX_POLL_SECONDS = 20 * 60
# Mock 视频约 14 KB；正常 720P 片段远大于此。过小文件按失败处理，不能入库。
MIN_VIDEO_BYTES = 64 * 1024


def _elapsed_seconds(started_at: datetime, now: datetime | None = None) -> float:
    # SQLite 的 DateTime(timezone=True) 实际会返回 naive UTC；astimezone()
    # 会把这种值误当成本机时间，在东八区直接多算 8 小时。
    if started_at.tzinfo is None:
        started_at = started_at.replace(tzinfo=timezone.utc)
    else:
        started_at = started_at.astimezone(timezone.utc)
    current = now or datetime.now(timezone.utc)
    if current.tzinfo is None:
        current = current.replace(tzinfo=timezone.utc)
    else:
        current = current.astimezone(timezone.utc)
    return (current - started_at).total_seconds()


# 提示词里出现中文就补一句语言约束 —— 视频模型会自己配人声，中文字面描述下也可能
# 开口说英文。纯英文提示词不加，免得把用户本来就要的英文配音拧成中文。
_CJK = re.compile(r"[\u4e00-\u9fff]")

VOICE_RULE = "【声音】角色开口只说中文普通话，不要英文；环境音按画面描述来。"
FRAME_CONTINUITY_RULE = (
    "【首帧连续性】本片段必须从给定首帧的同一人物、服装、场景、构图、光线和动作姿态开始，"
    "首帧就是上一片段的真实结束画面，不得换场或重新设计开场。"
)
SINGING_CONTINUITY_RULE = (
    "【连续唱段｜最高优先级硬约束】本段是上一演唱片段的直接延续，不是新镜头。"
    "本约束无例外覆盖提示词中一切切镜、换机位、换景、硬切、跳切、重新构图或重新开场的要求："
    "必须从给定首帧无缝延续同一人物、同一服装、同一空间、同一主体尺度和同一机位；"
    "只允许连续、轻微、不中断的运镜与自然演唱动作，前后画面不得出现明显构图跳变。"
)
SINGING_SEGMENT_RULE = (
    "【整段连续演唱｜最高优先级硬约束】本片段必须是一镜到底的连续演唱画面。"
    "本约束无例外覆盖提示词中一切切镜、换机位、换景、硬切、跳切、闪白、遮罩转场、"
    "重新构图、淡出或渐隐要求；整段保持同一人物、同一服装、同一空间、同一主体尺度和"
    "稳定机位，只允许轻微连续运镜与自然演唱动作，结尾不得淡出、空镜或提前结束。"
)
VOICE_CONTINUITY_RULE = (
    "【声音连续性】参考音频只用于锁定同一角色的性别、年龄感、音色和音区。"
    "忽略提示词中与参考音频冲突的声音描述，不要换人声、换唱腔或突然改成旁白；"
    "若上游不能使用音频参考，保持与上一段一致的中文普通话声音。"
)
SINGING_MODE_RULE = (
    "【演唱模式｜硬约束】本镜必须演唱，不是朗读台词、念白、朗诵或普通说话。"
    "声音要有清楚、连续、可辨认的旋律音高、节拍、乐句呼吸和伴奏；"
    "歌词按音乐节奏唱出，连续元音保持发声，句子之间由旋律连接。"
    "即使提示词里出现“逐字同步、发声清亮、台词”等字样，也只能唱，不能改为说。"
)
SINGING_REFERENCE_RULE = (
    "【参考演唱同步】画面的开口、闭口、呼吸、表情和身体律动必须跟随给定人声音轨，"
    "每一句都保持同一歌手音色与旋律，不得改词、改调或改成说话；"
    "只保留一个正在演唱的主唱角色，其他角色闭口聆听。"
)
DIALOGUE_MODE_RULE = (
    "【对白模式】本镜只做角色对白，不唱歌；按自然口语节奏说台词，"
    "口型、表情和呼吸与说话同步。"
)
VOICEOVER_MODE_RULE = (
    "【旁白模式】本镜使用画外旁白，画面中的角色闭口不说话；"
    "旁白为自然中文叙述，不唱歌。"
)
SILENT_MODE_RULE = "【静音模式】本镜不产生人声、对白、旁白或演唱，只保留画面与环境音。"


def with_voice_rule(prompt: str) -> str:
    """中文提示词末尾补一句语言约束；纯英文提示词原样返回。"""
    return f"{prompt}\n\n{VOICE_RULE}" if _CJK.search(prompt) else prompt


def _resolved_audio_mode(
    *,
    mode: object,
    generate_audio: bool,
    lyrics: object,
    music_style: object,
    speaker: object,
    dialogue: object,
) -> str:
    explicit = str(mode or "").strip().lower()
    if explicit in {"singing", "dialogue", "voiceover", "silent"}:
        return explicit
    if not generate_audio:
        return "silent"
    if str(lyrics or "").strip() or str(music_style or "").strip():
        return "singing"
    if str(speaker or "").strip() or str(dialogue or "").strip():
        return "dialogue"
    return ""


def audio_mode_rules(
    mode: str,
    *,
    lyrics: object = "",
    music_style: object = "",
) -> str:
    if mode == "singing":
        details = [SINGING_MODE_RULE]
        lyric_text = str(lyrics or "").strip()
        style = str(music_style or "").strip()
        if lyric_text:
            details.append(f"本镜必须唱出的歌词：{lyric_text}")
        if style:
            details.append(f"演唱与配乐风格：{style}")
        return "\n".join(details)
    if mode == "dialogue":
        return DIALOGUE_MODE_RULE
    if mode == "voiceover":
        return VOICEOVER_MODE_RULE
    if mode == "silent":
        return SILENT_MODE_RULE
    return ""


def _video_inputs(
    refs: list[str],
    image_role: str,
    transition_frame: str | None,
) -> tuple[str | None, list[str]]:
    """决定上游首帧与额外参考图。

    Agnes 的 keyframe 与 reference 互斥。上一段末帧要真正成为本段第一帧，
    必须保持单图 keyframe；一旦再塞原首帧作为 reference，模型就会重新构图。
    """
    if transition_frame:
        return (
            storage.inline_image(storage.absolute_url(str(transition_frame))),
            [],
        )
    first_frame = (
        refs[0]
        if refs and image_role in ("first_frame", "last_frame")
        else None
    )
    return first_frame, refs[1:] if first_frame else refs


def _audio_inputs(
    values: list[str] | None,
    *,
    seconds: float = 2.0,
    start_seconds: float | None = None,
) -> list[str]:
    """把本地音频/视频参考压成上游可接收的短音频 data URL。"""
    out: list[str] = []
    for raw in values or []:
        value = str(raw or "").strip()
        if not value:
            continue
        if value.startswith("data:"):
            out.append(value)
            continue
        rel = value[value.index("/static/") :] if "/static/" in value else value
        path = storage.local_path(rel)
        if path is not None and path.is_file():
            inline = storage.voice_sample_data_url(
                path,
                seconds=seconds,
                start_seconds=start_seconds,
            )
            if inline:
                out.append(inline)
                continue
        out.append(value)
    return out[:3]


async def _attach_singing_track(path, ctx: TaskContext) -> None:
    """用画布音频节点里的原唱替换模型临时音轨，保证成片确实含人声。"""
    url = str((ctx.task.result or {}).get("song_audio_url") or "").strip()
    if not url:
        raise HandlerError("演唱视频缺少音频节点结果，请重新运行上游音频")
    source = storage.local_path(url)
    if source is None or not source.is_file():
        raise HandlerError("演唱音频文件已失效，请重新生成音频节点")
    try:
        start = max(
            0.0,
            float((ctx.task.result or {}).get("song_audio_start_seconds") or 0),
        )
    except (TypeError, ValueError):
        start = 0.0
    dest = path.with_name(f"{path.stem}_sing{path.suffix}")
    ok = await run_in_threadpool(
        storage.mix_dubbing,
        path,
        [(source, 0, start)],
        dest,
        normalize=False,
    )
    if not ok:
        dest.unlink(missing_ok=True)
        from app.services.video_concat import ffmpeg_missing_message

        # 11-25：没有 ffmpeg 时重试也不会好，说清原因
        raise HandlerError(ffmpeg_missing_message("把原唱合进演唱视频") or "人声音轨合成失败，请稍后重试")
    dest.replace(path)


def _string_list(value: object) -> list[str]:
    if not isinstance(value, list):
        return []
    return [
        str(item or "").strip()
        for item in value
        if str(item or "").strip()
    ]


def shot_context_rules(
    *,
    scene_key: object = "",
    scene: object = "",
    characters: object = None,
    speaker: object = "",
    dialogue: object = "",
    props: object = None,
    scene_change: object = False,
    continuity_notes: object = "",
) -> str:
    """把镜头级连戏资料变成明确、可执行的视频模型约束。"""
    scene_text = str(scene or "").strip()
    scene_id = str(scene_key or "").strip()
    speaker_text = str(speaker or "").strip()
    dialogue_text = str(dialogue or "").strip()
    notes = str(continuity_notes or "").strip()
    character_names = _string_list(characters)
    prop_names = _string_list(props)
    lines: list[str] = []
    if scene_text or scene_id:
        label = f"（{scene_id}）" if scene_id else ""
        lines.append(f"场景{label}：{scene_text or '沿用本镜提示词中的场景'}")
    if scene_change:
        lines.append(
            "换场：本镜是新场景或新时间点，不延续上一镜的空间、人物站位和尾帧，"
            "按本镜场景重新建立画面。"
        )
    elif scene_id:
        lines.append(
            "同场：保持本镜场景与上一镜的空间、光线和人物站位连续，"
            "不要无理由换地点或重新构图。"
        )
    if character_names:
        lines.append("在场角色：" + "、".join(character_names) + "。")
    if speaker_text:
        lines.append(
            f"本镜唯一主说话人：{speaker_text}。只有{speaker_text}开口并有清晰口型、"
            "眼神和发声动作；其他在场角色闭口、无声，不做对口型表演。"
        )
    if dialogue_text:
        lines.append(f"本镜台词（只由{speaker_text or '指定说话人'}说）：{dialogue_text}")
    if prop_names:
        lines.append(
            "本镜可见道具：" + "、".join(prop_names) + "。"
            "道具的位置、持有人和状态必须连续，不得替换或新增未列出的道具。"
        )
    if notes:
        lines.append(f"人物与道具变化：{notes}")
    return "\n".join(lines)


def _video_protocol_of(entry) -> str | None:
    caps = getattr(entry, "capabilities", None)
    if isinstance(caps, dict):
        value = caps.get("video_protocol")
        if value:
            return str(value)
    return None


def _video_version_of(entry) -> str | None:
    caps = getattr(entry, "capabilities", None)
    if isinstance(caps, dict):
        value = caps.get("video_version")
        if value:
            return str(value)
    return None


@register
class VideoGenerate:
    domain = "video"
    task_type = "generate"
    async_capable = True

    # ------------------------------------------------------------ 提交
    async def run(self, ctx: TaskContext) -> TaskOutcome:
        try:
            return await self._run(ctx)
        except Exception as exc:  # noqa: BLE001
            return fail_outcome(ctx, exc)

    async def _run(self, ctx: TaskContext) -> TaskOutcome:
        prompt = (ctx.param("prompt") or "").strip()
        if not prompt:
            raise HandlerError("提示词不能为空")
        prompt = with_voice_rule(prompt)
        context_rules = shot_context_rules(
            scene_key=ctx.param("scene_key"),
            scene=ctx.param("scene"),
            characters=ctx.param("characters"),
            speaker=ctx.param("speaker"),
            dialogue=ctx.param("dialogue"),
            props=ctx.param("props"),
            scene_change=ctx.param("scene_change", False),
            continuity_notes=ctx.param("continuity_notes"),
        )
        if context_rules:
            prompt += f"\n\n【本镜角色与连戏】\n{context_rules}"

        entry = await pick_model(ctx, "video_generation")
        video_protocol = _video_protocol_of(entry)
        video_version = _video_version_of(entry)
        duration = int(ctx.param("duration", 5) or 5)
        resolution = ctx.param("resolution", "720p") or "720p"
        image_role = ctx.param("image_role", "first_frame") or "first_frame"
        refs = await ref_urls(ctx)
        lyrics = ctx.param("lyrics")
        music_style = ctx.param("music_style")
        audio_mode = _resolved_audio_mode(
            mode=ctx.param("audio_mode"),
            generate_audio=bool(ctx.param("generate_audio", False)),
            lyrics=lyrics,
            music_style=music_style,
            speaker=ctx.param("speaker"),
            dialogue=ctx.param("dialogue"),
        )

        transition_frame = ctx.param("first_frame_url")
        if transition_frame:
            prompt += f"\n\n{FRAME_CONTINUITY_RULE}"
        audio_refs = _audio_inputs(
            ctx.param("ref_audio_urls"),
            seconds=float(ctx.param("ref_audio_seconds", 2) or 2),
            start_seconds=ctx.param("ref_audio_start_seconds"),
        )
        if audio_refs:
            if audio_mode == "singing":
                prompt += "\n\n" + SINGING_REFERENCE_RULE
                prompt += "\n" + audio_mode_rules(
                    "singing",
                    lyrics=lyrics,
                    music_style=music_style,
                )
            elif audio_mode:
                prompt += "\n\n" + audio_mode_rules(audio_mode)
            else:
                prompt += f"\n\n{VOICE_CONTINUITY_RULE}"
        else:
            mode_rule = audio_mode_rules(
                audio_mode,
                lyrics=lyrics,
                music_style=music_style,
            )
            if mode_rule:
                prompt += f"\n\n{mode_rule}"
        if audio_mode == "singing":
            prompt += f"\n\n{SINGING_SEGMENT_RULE}"
        if transition_frame and audio_mode == "singing":
            prompt += f"\n\n{SINGING_CONTINUITY_RULE}"
        first_frame, extra_refs = _video_inputs(
            refs, image_role, transition_frame
        )

        client = get_ark_client(entry.provider_key)
        if getattr(client, "mock", False):
            path, url = await run_in_threadpool(
                self._mock_video,
                ctx,
                prompt,
                max(2, min(30, duration)),
            )
            if path.suffix.lower() != ".mp4":
                path.unlink(missing_ok=True)
                raise HandlerError("演示视频生成失败：本机 FFmpeg 不可用")
            asset = await make_asset(
                ctx.session,
                ctx,
                path=path,
                url=url,
                asset_type="video",
                prompt=prompt,
                model=entry,
                params={
                    "duration": duration,
                    "resolution": resolution,
                    "ratio": ctx.param("ratio"),
                    "last_frame_url": None,
                    "singing_audio": False,
                },
            )
            return TaskOutcome.done(
                result={
                    "prompt": prompt,
                    "model": entry.upstream_model,
                    "model_label": model_label(entry),
                    "duration": duration,
                    "assets": [
                        {"id": asset.id, "url": asset.cdn_url, "type": "video"}
                    ],
                    "conversation_id": ctx.param("conversation_id"),
                    "mock": True,
                },
                asset_ids=[asset.id],
                stage="演示视频已生成",
            )

        last_frame_url = ctx.param("last_frame_url")
        if last_frame_url:
            last_frame_url = await run_in_threadpool(
                storage.inline_image, storage.absolute_url(str(last_frame_url))
            )
            if transition_frame:
                image_role = "first_frame"

        upstream_id = await create_video_task(
            client,
            model=entry.upstream_model,
            prompt=prompt,
            image_url=first_frame,
            image_role=image_role,
            last_frame_url=last_frame_url,
            extra_ref_urls=extra_refs,
            ref_audio_urls=audio_refs,
            duration=duration,
            resolution=resolution,
            ratio=ctx.param("ratio"),
            generate_audio=bool(ctx.param("generate_audio", False)),
            return_last_frame=bool(ctx.param("return_last_frame", True)),
            protocol=video_protocol,
            video_version=video_version,
        )

        ctx.task.upstream_task_id = upstream_id
        ctx.task.result = {
            "upstream_task_id": upstream_id,
            "model": entry.upstream_model,
            # 轮询要回到建任务那条渠道去问
            "provider_key": entry.provider_key,
            "video_protocol": video_protocol,
            "video_version": video_version,
            "singing_audio": bool(
                audio_refs
                and audio_mode == "singing"
                and ctx.param("song_audio_url")
            ),
            "song_audio_url": ctx.param("song_audio_url"),
            "song_audio_start_seconds": ctx.param("song_audio_start_seconds"),
        }
        return TaskOutcome.awaiting(
            upstream_id,
            poll_after_sec=POLL_INTERVAL_SEC,
            progress=15,
            stage="已提交上游，正在排队出片",
        )

    # ------------------------------------------------------------ 轮询
    async def poll(self, ctx: TaskContext) -> TaskOutcome:
        try:
            return await self._poll(ctx)
        except Exception as exc:  # noqa: BLE001
            # 同上：轮询时的网络抖动放回队列重试，不要掐死已经在渲染的上游任务
            if is_transient_error(exc):
                logger.warning("出片轮询网络异常，稍后重试：%s", exc)
                return TaskOutcome.progress_only(
                    progress=ctx.task.progress, stage="上游网络抖动，正在重试…"
                )
            return fail_outcome(ctx, exc)

    async def _poll(self, ctx: TaskContext) -> TaskOutcome:
        upstream_id = ctx.task.upstream_task_id
        if not upstream_id:
            raise HandlerError("任务缺少上游 id")

        started_at = ctx.task.started_at or ctx.task.created_at
        elapsed = _elapsed_seconds(started_at) if started_at else 0
        if ctx.task.poll_count > MAX_POLLS or elapsed > MAX_POLL_SECONDS:
            return TaskOutcome.fail(
                "出片超时（超过 20 分钟），请稍后重试",
                stage="上游排队超时",
            )

        client = get_ark_client((ctx.task.result or {}).get("provider_key"))
        status = await poll_video_task(
            client,
            upstream_id,
            model=(ctx.task.result or {}).get("model"),
            protocol=(ctx.task.result or {}).get("video_protocol"),
        )

        if not status.finished:
            progress, label = upstream_render_progress(
                status,
                ctx.task.poll_count or 0,
                base=20,
                step=6,
                current=ctx.task.progress or 0,
            )
            prefix = "上游排队中" if status.status == "pending" else "正在渲染画面"
            return TaskOutcome.progress_only(
                progress=progress, stage=f"{prefix}…{label}"
            )

        if status.status != "succeeded":
            return TaskOutcome.fail(status.error or "上游出片失败")

        entry = await pick_model(ctx, "video_generation")
        prompt = ctx.param("prompt") or ""
        seconds = int(ctx.param("duration", 5) or 5)

        if not status.video_url:
            raise HandlerError("上游返回成功但没有视频地址")
        if status.video_url.startswith("mock://"):
            raise HandlerError("视频生成未执行：上游渠道未启用")
        path, url = await download_to_local(ctx, status.video_url, ext=".mp4", prefix="vid")
        if (ctx.task.result or {}).get("singing_audio"):
            await _attach_singing_track(path, ctx)
        size = path.stat().st_size
        if size < MIN_VIDEO_BYTES:
            path.unlink(missing_ok=True)
            raise HandlerError(
                f"上游返回的视频文件异常（仅 {size / 1024:.1f} KB），已拒绝保存，请重试"
            )
        quality_issue = await run_in_threadpool(
            storage.video_quality_issue,
            path,
            require_audio=bool((ctx.task.result or {}).get("singing_audio")),
            require_audio_signal=bool(
                (ctx.task.result or {}).get("singing_audio")
            ),
            require_motion=True,
            expected_duration_sec=float(seconds),
            min_bytes_per_second=10 * 1024,
        )
        if quality_issue:
            path.unlink(missing_ok=True)
            raise HandlerError(f"{quality_issue}，请重试")

        asset = await make_asset(
            ctx.session,
            ctx,
            path=path,
            url=url,
            asset_type="video",
            prompt=prompt,
            model=entry,
            params={
                "duration": seconds,
                "resolution": ctx.param("resolution"),
                "ratio": ctx.param("ratio"),
                "last_frame_url": status.last_frame_url,
                "singing_audio": bool((ctx.task.result or {}).get("singing_audio")),
                "audio_start_seconds": (
                    ctx.task.result or {}
                ).get("song_audio_start_seconds"),
            },
        )

        conversation_id = ctx.param("conversation_id")
        if conversation_id:
            conv = await ctx.session.get(Conversation, conversation_id)
            if conv is not None:
                conv.cover_url = url
        if ctx.param("clip_id"):
            try:  # 衔接核验排队（只抽帧比对、不调模型）；失败不影响出片
                from app.services.junction_verify import after_render

                await after_render(ctx)
            except Exception:  # noqa: BLE001
                pass

        return TaskOutcome.done(
            result={
                "prompt": prompt,
                "model": entry.upstream_model,
                "model_label": model_label(entry),
                "duration": seconds,
                "assets": [{"id": asset.id, "url": asset.cdn_url, "type": "video"}],
                "conversation_id": conversation_id,
            },
            asset_ids=[asset.id],
            stage="出片完成",
        )

    # ------------------------------------------------------------ 工具
    def _mock_video(self, ctx: TaskContext, prompt: str, seconds: int):
        """无 Key 时本地造一段占位视频；FFmpeg 缺失则落一张占位图当封面。"""
        settings = get_settings()
        dest = storage.user_dir(ctx.task.user_id) / f"vid_{uuid.uuid4().hex[:16]}.mp4"
        ok = mock_video_bytes(
            dest, prompt=prompt, seconds=max(2, seconds), ffmpeg=settings.ffmpeg_bin
        )
        if ok:
            return dest, storage.public_url(dest)
        logger.warning("FFmpeg 不可用，视频任务降级为占位图")
        from app.services.ark.mock import mock_image_bytes

        return storage.save_bytes(
            ctx.task.user_id, mock_image_bytes(prompt, "2K"), ext=".png", prefix="vidmock"
        )


@register
class VideoCompose:
    domain = "video"
    task_type = "compose"
    async_capable = False

    async def run(self, ctx: TaskContext) -> TaskOutcome:
        try:
            return await self._run(ctx)
        except Exception as exc:  # noqa: BLE001
            return fail_outcome(ctx, exc)

    async def _run(self, ctx: TaskContext) -> TaskOutcome:
        source_ids = [
            str(asset_id)
            for asset_id in (ctx.param("source_asset_ids") or [])
            if asset_id
        ]
        if not source_ids:
            raise HandlerError("没有可合成的视频片段")
        rows = (
            await ctx.session.execute(
                select(Asset).where(
                    Asset.id.in_(source_ids),
                    Asset.user_id == ctx.task.user_id,
                    Asset.type == "video",
                )
            )
        ).scalars().all()
        by_id = {asset.id: asset for asset in rows}
        paths = []
        missing: list[str] = []
        for asset_id in source_ids:
            asset = by_id.get(asset_id)
            source = storage.local_path(
                (asset.cdn_url or asset.url) if asset is not None else ""
            )
            if source is None or not source.is_file():
                missing.append(asset_id)
                continue
            if source.stat().st_size < MIN_VIDEO_BYTES:
                missing.append(asset_id)
                continue
            paths.append(source)
        if missing:
            if ctx.param("canvas_merge"):
                # 画布合并的片段可能是用户上传的，没法「重新生成」：指出是第几段，让用户换一段
                positions = "、".join(str(source_ids.index(asset_id) + 1) for asset_id in missing)
                raise HandlerError(f"第 {positions} 段视频文件缺失或损坏，请换一段再合并")
            raise HandlerError(f"成片缺少 {len(missing)} 段本地视频，请重新生成缺失片段")

        dest = storage.user_dir(ctx.task.user_id) / f"compose_{uuid.uuid4().hex[:16]}.mp4"
        source_durations = [
            float(storage.probe_media(path).get("duration_sec") or 0)
            for path in paths
        ]
        clip_durations = []
        for asset_id, source_duration in zip(source_ids, source_durations):
            requested = float(
                (by_id[asset_id].source_params or {}).get("duration") or 0
            )
            clip_durations.append(
                min(requested, source_duration)
                if requested > 0 and source_duration > 0
                else source_duration
            )
        expected_duration = (
            sum(clip_durations)
            if all(value > 0 for value in clip_durations)
            else None
        )
        if not await run_in_threadpool(
            storage.concat_videos,
            paths,
            dest,
            clip_durations,
        ):
            from app.services.video_concat import ffmpeg_missing_message

            raise HandlerError(
                ffmpeg_missing_message("多段视频合成")
                or "成片合成失败，请检查视频片段是否完整"
            )

        master_audio_id = str(ctx.param("master_audio_asset_id") or "").strip()
        master_audio = (
            await ctx.session.get(Asset, master_audio_id)
            if master_audio_id
            else None
        )
        if master_audio is not None and (
            master_audio.user_id != ctx.task.user_id
            or master_audio.type != "audio"
            or master_audio.deleted_at is not None
        ):
            master_audio = None
        if master_audio is not None:
            master_path = storage.local_path(
                master_audio.cdn_url or master_audio.url
            )
            if master_path is None or not master_path.is_file():
                raise HandlerError("整曲音频文件已失效，请重新生成音频")
            scored = dest.with_name(f"{dest.stem}_score{dest.suffix}")
            ok = await run_in_threadpool(
                storage.mix_dubbing,
                dest,
                [(master_path, 0, 0)],
                scored,
                normalize=False,
            )
            if not ok:
                scored.unlink(missing_ok=True)
                raise HandlerError("整曲人声覆盖失败，请检查音频文件")
            scored.replace(dest)

        require_audio = bool(ctx.param("require_audio", False))
        quality_issue = await run_in_threadpool(
            storage.video_quality_issue,
            dest,
            require_audio=require_audio,
            require_audio_signal=require_audio,
            require_motion=True,
            expected_duration_sec=expected_duration,
            min_bytes_per_second=10 * 1024,
        )
        if quality_issue:
            dest.unlink(missing_ok=True)
            raise HandlerError(
                f"{quality_issue}，请重新生成音频和视频片段"
            )
        url = storage.public_url(dest)
        # 画布「合并视频」复用这条合成任务；用户要求合并结果在素材库里叫「合并视频」，
        # 不和整片成片混在一起
        label = "合并视频" if ctx.param("canvas_merge") else "画布成片"
        asset = await make_asset(
            ctx.session,
            ctx,
            path=dest,
            url=url,
            asset_type="video",
            prompt=label,
            title=label,
            params={
                "source_asset_ids": source_ids,
                "master_audio_asset_id": master_audio_id or None,
                "clip_durations": clip_durations,
                "duration": sum(clip_durations),
            },
        )
        return TaskOutcome.done(
            result={
                "prompt": label,
                "duration": asset.duration_sec,
                "source_asset_ids": source_ids,
                "master_audio_asset_id": master_audio_id or None,
                "assets": [{"id": asset.id, "url": asset.cdn_url, "type": "video"}],
            },
            asset_ids=[asset.id],
            stage="视频已合并" if ctx.param("canvas_merge") else "成片已合成",
        )
