"""U24 / MiniMax H3 英文稿后台预编译（comic/precompile_h3）。

片段提示词一生成完、或用户保存片段后，就在后台把工作台稿编译成英文六段式并写进缓存
（services/h3_compile_cache.py）。出片时 `_queue_comfy_video` 先查缓存，命中就不用再等文本模型。

- 只做文本编译，不提交视频，不改片段的任何字段；同场连续链的出片顺序仍由出片调度决定。
- 输入严格复现出片时的 U24 路径（见 h3_compile_inputs），键对不上时只是出片时再同步编译，结果仍正确。
- 多个片段用信号量并发（PRECOMPILE_CONCURRENCY），每个片段一次请求（后台不赶时间，省 token）。
"""

from __future__ import annotations

import asyncio
import time
import logging
from dataclasses import dataclass

from sqlalchemy import select

from app.models import ComfyWorkflow, Project, ProjectAsset, ProjectClip, ProjectFragment
from app.services import comfyui as comfy_service
from app.services.ark import chenyu
from app.services.h3_compile_cache import (
    PRECOMPILE_CONCURRENCY,
    PRECOMPILE_TASK_TYPE,
    cache_get,
    clip_status_put,
    compile_workbench_cached,
)
from app.services.tasks.context import HandlerError, TaskContext, TaskOutcome
from app.services.tasks.registry import register

logger = logging.getLogger(__name__)

COMFY_VIDEO_PREFIX = "__comfy_workflow__:"


def video_target(project, episode_id: str | None = None, models: dict | None = None) -> str:
    """和出片同一口径：任务指定 → 本集单独设置 → 项目视频模型。"""
    config = getattr(project, "config_json", None) or {}
    per_episode = config.get("episode_video_models") or {}
    raw = (models or {}).get("video_generation") if isinstance(models, dict) else None
    if not raw and isinstance(per_episode, dict):
        raw = per_episode.get(str(episode_id or ""))
    return str(raw or config.get("video_model") or "")


def is_api_h3(entry) -> bool:
    """与出片按同一模型配置和渠道协议识别 H3，不依赖显示名称。"""
    from app.services.ark import get_ark_client
    from app.services.video_prompt_profiles import H3, resolve_video_prompt_profile

    if not getattr(entry, "upstream_model", None):
        return False
    if chenyu.is_entry(entry):
        return True
    provider = getattr(entry, "provider_key", None)
    protocol = getattr(get_ark_client(provider), "protocol", None) if provider else None
    return resolve_video_prompt_profile(entry, protocol) is H3


async def api_h3_entry(session, target=""):
    """仅在未指定目标时使用可用的默认模型，避免覆盖本集的选择。"""
    from app.services.model_catalog import resolve

    if (target and ":" not in target) or (not target and session is None):
        return None
    entry = await resolve(session, target or None, scene="video_generation")
    if target and getattr(entry, "model_str", target) != target:
        return None
    return entry if is_api_h3(entry) else None


def needs_text_compile(fields: dict) -> bool:
    """U24 多参考工作流且走文本模型编译（不是原生首帧、不是直提工作台稿、不是本地看图）。"""
    if fields.get("first_frame"):
        return False
    return fields.get("prompt_optimizer") not in ("workbench", "local_vision")


async def h3_text_workflow(session, user_id: str, project, episode_id: str | None = None,
                           models: dict | None = None):
    """当前目标视频是否需要 H3 英文编译：需要时返回工作流，否则 None。

    官方模式（h3_official）下英文稿由「生成提示词」一次写好，不再预编译，返回 None。
    """
    from app.services.h3_official import prompt_mode

    workflow = await u24_text_workflow(session, user_id, project, episode_id, models)
    if workflow is not None and prompt_mode(project) == "official":
        return None
    return workflow


async def u24_text_workflow(session, user_id: str, project, episode_id: str | None = None,
                            models: dict | None = None):
    """返回需要 H3 文本编译的本地工作流或 API 模型条目。"""
    target = video_target(project, episode_id, models)
    if not target.startswith(COMFY_VIDEO_PREFIX):
        return await api_h3_entry(session, target)
    workflow = await session.get(ComfyWorkflow, target[len(COMFY_VIDEO_PREFIX):].strip())
    if workflow is None or workflow.user_id != user_id or (workflow.output_type or "") != "video":
        return None
    graph = workflow.workflow_json or {}
    if not comfy_service.is_h3_video_workflow(graph):
        return None
    fields = {**comfy_service.detect_fields(graph), **(workflow.field_map or {})}
    return workflow if needs_text_compile(fields) else None


@dataclass
class H3Inputs:
    source: str
    pictures: list[str]
    h3_system: str
    known_names: list[str]
    live_action: bool

    def key(self) -> str:
        from app.services.h3_fast_compile import compile_key, fast_system

        system = fast_system(self.h3_system, live_action=self.live_action)
        return compile_key(self.source, self.pictures, system, self.known_names, self.live_action)


async def h3_known_names(session, project_id: str) -> list[str]:
    names = (await session.execute(select(ProjectAsset.name).where(
        ProjectAsset.project_id == project_id, ProjectAsset.kind == "character",
    ))).scalars().all()
    return [name for name in names if isinstance(name, str)]


async def h3_system_prompt(session, project) -> str:
    from app.services.h3_prompt_template import H3_REF2VA_SYSTEM
    from app.services.tasks.handlers import comic as comic_handlers

    # 走 comic 模块里的同一个引用：出片和预编译拿到的 system 一致（测试也只需替换一处）
    return await comic_handlers.resolve_system_prompt(
        session, project_type=project.type, stage="h3", base=H3_REF2VA_SYSTEM,
        style=project.prod_style,
    )


async def h3_compile_inputs(session, project, clip, workflow, *,
                            require_workbench: bool = True) -> H3Inputs | None:
    """复现出片时 U24 路径交给编译器的输入；稿件不是六段式（不需要编译）时返回 None。

    出片：native_frames → reference_offset=0；reference_limit=_comfy_reference_limit；
    人物参考方式取自工作流字段或视频模型配置；include_saved_edits=True；
    附加参考图 = 成员 ref_image_urls 的绝对地址去重后接在身份参考图后面。
    参考图超过工作流上限时抛 ValueError（中文原因，与出片时相同）。
    """
    from app.services.production_prompts import bind_additional_pictures
    from app.services.tasks.handlers import comic as comic_handlers
    from app.services.video_prompt_profiles import H3, resolve_character_reference_mode

    fields = comic_handlers._h3_target_fields(workflow)
    members = (await session.execute(select(ProjectFragment).where(
        ProjectFragment.clip_id == clip.id,
    ).order_by(ProjectFragment.index.asc()))).scalars().all()
    if not members:
        return None
    limit = comic_handlers.ComicRenderEpisode._comfy_reference_limit(workflow)
    mode = resolve_character_reference_mode(workflow, fields)
    clip_cast = await comic_handlers._clip_character_override(session, clip, members)
    source, _ = await comic_handlers._clip_video_prompt(
        session, clip, list(members), profile=H3, project=project, reference_limit=limit,
        override_character_ids=clip_cast,
        character_reference_mode=mode, reference_offset=0,
        include_reference_definitions=True, include_saved_edits=True, t8=chenyu.is_entry(workflow),
    )
    if require_workbench and not source.startswith("subject_definitions:"):
        return None
    extras = []
    pictures = await comic_handlers._h3_reference_images(
        session, clip, limit=limit, crop_bust=mode == "bust",
        override_character_ids=clip_cast, members=members, extra_images=extras,
    )
    pictures = list(dict.fromkeys(url for url in pictures if url))
    extras = [url for url in extras if url not in set(pictures)]
    if extras:
        start = len(pictures) + 1
        total = start - 1 + len(extras)
        if limit is not None and total > limit:
            raise ValueError(f"H3 需要 {total} 张参考图，工作流最多支持 {limit} 张，请移除多余参考图")
        source = bind_additional_pictures(source, range(start, start + len(extras)),
                                          float(clip.duration_sec or 5))
        pictures = pictures + extras
    return H3Inputs(
        source=source,
        pictures=pictures,
        h3_system=await h3_system_prompt(session, project),
        known_names=await h3_known_names(session, project.id),
        live_action=getattr(project, "prod_style", None) == "realistic",
    )


def legacy_system_of(h3_system: str, live_action: bool) -> str:
    """旧整段编译用的 system（写实项目拼轻语母提示词），只在快速编译失败时用。"""
    if not live_action:
        return h3_system
    from app.services.production_rules import LIVE_ACTION_H3, LIVE_ACTION_H3_OUTPUT

    return h3_system + "\n\n" + LIVE_ACTION_H3 + "\n\n" + LIVE_ACTION_H3_OUTPUT


def precompile_stage(done: int, total: int, failed: int = 0) -> str:
    text = f"英文稿预编译 {done}/{total}"
    return text + (f"（{failed} 段未通过，出片时会重新编译）" if failed else "")


@register
class ComicPrecompileH3:
    domain = "comic"
    task_type = PRECOMPILE_TASK_TYPE
    async_capable = False

    async def run(self, ctx: TaskContext) -> TaskOutcome:
        try:
            return await self._run(ctx)
        except HandlerError as exc:
            return TaskOutcome.fail(str(exc))
        except Exception as exc:  # noqa: BLE001
            from app.services.tasks.handlers._shared import fail_outcome, friendly_error  # noqa: F401

            logger.exception("英文稿预编译失败 task=%s", ctx.task.id)
            return fail_outcome(ctx, exc)

    async def _run(self, ctx: TaskContext) -> TaskOutcome:
        from app.services.ark import get_ark_client
        from app.services.tasks.handlers._shared import pick_model
        from app.services.tasks.progress import (
            TEXT_START,
            ProgressTicker,
            concurrent_progress,
            expected_text_seconds,
            record_text_seconds,
        )

        session = ctx.session
        project = await session.get(Project, ctx.param("project_id"))
        if project is None or project.user_id != ctx.task.user_id:
            raise HandlerError("项目不存在或无权访问")
        ids = [str(item) for item in (ctx.param("clip_ids") or []) if item]
        workflow = await h3_text_workflow(
            session, ctx.task.user_id, project, ctx.param("episode_id"), ctx.param("models"),
        )
        if workflow is None:
            for clip_id in ids:
                clip_status_put(clip_id, state="n/a")
            return TaskOutcome.done(
                result={"compiled": 0, "cached": 0, "failed": {}, "skipped": len(ids)},
                stage="当前视频模型不需要预编译英文稿",
            )
        rows = (await session.execute(select(ProjectClip).where(
            ProjectClip.project_id == project.id, ProjectClip.id.in_(ids),
        ).order_by(ProjectClip.index.asc()))).scalars().all() if ids else []
        jobs: list[tuple[ProjectClip, H3Inputs]] = []
        cached, skipped = 0, 0
        failed: dict[str, str] = {}
        for clip in rows:
            try:
                inputs = await h3_compile_inputs(session, project, clip, workflow)
            except ValueError as exc:
                failed[clip.id] = str(exc)[:300]
                clip_status_put(clip.id, state="failed", key="", error=str(exc)[:300])
                continue
            if inputs is None:
                skipped += 1
                clip_status_put(clip.id, state="n/a")
                continue
            key = inputs.key()
            if cache_get(key):
                cached += 1
                clip_status_put(clip.id, state="ready", key=key)
                continue
            jobs.append((clip, inputs))
        total = len(jobs)
        if not total:
            return TaskOutcome.done(
                result={"compiled": 0, "cached": cached, "failed": failed, "skipped": skipped},
                stage="英文稿已就绪" if not failed else precompile_stage(0, 0, len(failed)),
            )
        entry = await pick_model(ctx, "text_generation")
        client = get_ark_client(entry.provider_key)
        gate = asyncio.Semaphore(PRECOMPILE_CONCURRENCY)
        progress = {"done": 0, "failed": len(failed)}
        compiled: dict[str, dict] = {}
        # 平滑进度：已完成段数 + 正在编译的每一段按「已等待 / 预计耗时」折算（3 路并发）
        mock = not bool(getattr(client, "enabled", False))
        running: dict[str, float] = {}
        avg_shots = round(sum(len(c.shots or []) for c, _ in jobs) / total)
        expected = expected_text_seconds("h3_compile", units=avg_shots, model=entry.upstream_model, mock=mock)

        async def one(clip: ProjectClip, inputs: H3Inputs) -> None:
            async with gate:
                running[clip.id] = time.monotonic()
                try:
                    _prompt, info = await compile_workbench_cached(
                        inputs.source, inputs.pictures, client=client, model=entry.upstream_model,
                        h3_system=inputs.h3_system, known_names=inputs.known_names,
                        live_action=inputs.live_action, clip_id=clip.id,
                        legacy_system=legacy_system_of(inputs.h3_system, inputs.live_action),
                        wait_sec=0, parallel=False,
                    )
                    compiled[clip.id] = {"mode": info.get("mode"), "seconds": info.get("seconds")}
                    if not mock and info.get("mode") not in ("cache", "precompiled", "legacy-cache"):
                        record_text_seconds(
                            "h3_compile", time.monotonic() - running[clip.id],
                            units=len(clip.shots or []), model=entry.upstream_model,
                        )
                except Exception as exc:  # noqa: BLE001 —— 单段失败不影响其他段
                    failed[clip.id] = str(exc)[:300]
                    progress["failed"] += 1
                finally:
                    running.pop(clip.id, None)
                    progress["done"] += 1

        def compute(_elapsed, _real):
            done = progress["done"]
            now = time.monotonic()
            value = concurrent_progress(done, total, [now - t for t in running.values()], expected)
            stage = precompile_stage(done, total, progress["failed"])
            if done < total:
                stage += f" · 每段预计约 {int(round(expected))} 秒"
            return min(99, max(TEXT_START, value)), stage

        async with ProgressTicker(ctx.task.id, compute, floor=ctx.task.progress or 0):
            await asyncio.gather(*(one(clip, inputs) for clip, inputs in jobs))
        return TaskOutcome.done(
            result={"compiled": compiled, "cached": cached, "failed": failed, "skipped": skipped,
                    "model": entry.upstream_model},
            stage=precompile_stage(total, total, progress["failed"]),
        )
