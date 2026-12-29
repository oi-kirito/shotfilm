"""图像生成任务（文生图 / 图生图）。

Gemini Web 每轮最多生成配置的并发张数，其余模型每轮只出一张，出完把任务退回 pending 再来一轮 ——
这样前端进度条是真实推进的（1/4、2/4…），而不是黑箱等到底。
单张内部：同步出图期间上游不报进度，由 ProgressTicker 按「已等待 / 预计耗时」
估算并节流写库（见 app/services/tasks/progress.py），不再 0% 一直停到完成。
"""

import asyncio
import logging

from sqlalchemy import func, select

from app.models import Asset, Conversation
from app.services.ark import generate_image, get_ark_client
from app.services import storage
from app.services import desktop_gemini
from app.services.tasks.context import HandlerError, TaskContext, TaskOutcome
from app.services.tasks.handlers._shared import (
    check_canvas_model,
    fail_outcome,
    friendly_error,
    image_pixel_size,
    image_protocol_of,
    image_version_of,
    make_asset,
    pick_model,
    ref_urls,
    size_for,
    size_mismatch_note,
)
from app.services.tasks.progress import (
    GEMINI_WEB_CONCURRENCY,
    ProgressTicker,
    batch_progress,
    expected_image_seconds,
    expected_seconds_override,
    image_progress_compute,
    image_slot,
    record_image_seconds,
)
from app.services.tasks.registry import register

logger = logging.getLogger(__name__)


@register
class ImageGenerate:
    domain = "image"
    task_type = "generate"
    async_capable = False

    async def run(self, ctx: TaskContext) -> TaskOutcome:
        try:
            return await self._run(ctx)
        except Exception as exc:  # noqa: BLE001
            return fail_outcome(ctx, exc)

    async def _run(self, ctx: TaskContext) -> TaskOutcome:
        session = ctx.session
        prompt = (ctx.param("prompt") or "").strip()
        if not prompt:
            raise HandlerError("提示词不能为空")

        entry = await pick_model(ctx, "image_generation")
        builtin = entry.provider_key == desktop_gemini.KEY
        total = max(1, min(int(ctx.param("count", 1) or 1), 10 if builtin else 8))
        done_count = int(
            (
                await session.execute(
                    select(func.count(Asset.id)).where(Asset.task_id == ctx.task.id)
                )
            ).scalar()
            or 0
        )

        client = get_ark_client(entry.provider_key)
        check_canvas_model(ctx, entry, client)
        size = size_for(ctx.param("size"), ctx.param("ratio"))
        tier = ctx.param("size") or "2K"
        ratio = ctx.param("ratio")
        refs = await ref_urls(ctx)
        model_ = entry.upstream_model
        protocol = image_protocol_of(entry)
        live_upstream = bool(getattr(client, "enabled", False))
        expected = expected_image_seconds(
            model_, protocol, mock=not live_upstream, override=expected_seconds_override(entry),
        )
        compute = image_progress_compute(
            expected,
            done=done_count,
            total=total,
            label=f"正在生成第 {done_count + 1}/{total} 张" if total > 1 else "正在生成",
        )
        # 出图可能要等几十秒到几分钟：先提交，不让本会话占着写锁，进度才能另开会话写进去
        await session.commit()

        async def generate_one():
            async with image_slot(
                model_, ctx.task.id, ctx.task.progress or 0, provider_key=entry.provider_key,
            ), ProgressTicker(ctx.task.id, compute, floor=ctx.task.progress or 0) as ticker:
                result = await generate_image(
                    client,
                    model=model_,
                    prompt=prompt,
                    size=size,
                    ratio=ratio,
                    tier=tier,
                    ref_images=refs or None,
                    image_protocol=protocol,
                    image_version=image_version_of(entry),
                    on_progress=ticker.report,
                    capabilities=entry.capabilities if isinstance(entry.capabilities, dict) else None,
                )
                return result, ticker

        parallelism = desktop_gemini.slots.limit if builtin else GEMINI_WEB_CONCURRENCY
        count = min(parallelism, total - done_count) if model_ == "gemini-web-image" else 1
        if count > 1:
            results = await asyncio.gather(*(generate_one() for _ in range(count)), return_exceptions=True)
        else:
            results = [await generate_one()]

        # 并发仅限上游请求，按原顺序串行写入同一个数据库会话。
        assets = []
        failure = None
        for item in results:
            if isinstance(item, BaseException):
                failure = item
                continue
            result, ticker = item
            # 方舟按长边换算后真正发出去的尺寸（B1-B）；别的渠道没有就还是 size_for 的值
            sent_size = getattr(result, "requested_size", None)
            if isinstance(sent_size, str) and sent_size:
                size = sent_size
            # 打磨 6：档位被调整（Seedream 5.x 收到 4K → 按 2K）时的说明，并进 size_note
            tier_note = getattr(result, "size_note", None)
            tier_note = tier_note if isinstance(tier_note, str) and tier_note else None

            if result.data is not None:
                path, url = storage.save_bytes(ctx.task.user_id, result.data, ext=".png", prefix="img")
            else:
                from app.services.tasks.handlers._shared import download_to_local

                path, url = await download_to_local(ctx, result.remote_url, ext=".png", prefix="img")
            if live_upstream:
                record_image_seconds(model_, ticker.elapsed)

            asset = await make_asset(
                session,
                ctx,
                path=path,
                url=url,
                asset_type="image",
                prompt=prompt,
                model=entry,
                params={"size": size, "ratio": ctx.param("ratio"), "index": done_count + len(assets) + 1},
            )

            assets.append(asset)
        if failure is not None:
            raise failure

        # 会话封面用最新一张
        conversation_id = ctx.param("conversation_id")
        if conversation_id:
            conv = await session.get(Conversation, conversation_id)
            if conv is not None:
                conv.cover_url = url

        produced = done_count + len(assets)
        if produced < total:
            return TaskOutcome.progress_only(
                # 只进不退：不低于中途写出的估算值
                progress=max(ticker.progress, batch_progress(produced, total)),
                stage=f"已生成 {produced}/{total} 张",
            )

        width, height = asset.width, asset.height
        if not width or not height:
            width, height = image_pixel_size(path)
        size_note = "；".join(n for n in (tier_note, size_mismatch_note(size, width, height)) if n) or None
        return TaskOutcome.done(
            result={
                "prompt": prompt,
                "size": size,
                **({"size_actual": f"{width}x{height}"} if width and height else {}),
                **({"size_note": size_note} if size_note else {}),
                "count": produced,
                "assets": [{"id": a.id, "url": a.cdn_url, "type": "image"} for a in assets],
                "conversation_id": conversation_id,
            },
            asset_ids=[a.id for a in assets],
            progress=100,
            stage=f"已生成 {produced} 张" + (f"；{size_note}" if size_note else ""),
        )

    async def poll(self, ctx: TaskContext) -> TaskOutcome:
        return TaskOutcome.fail("图像任务不支持异步轮询")
