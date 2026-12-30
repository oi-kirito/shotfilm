"""ComfyUI 任务：远程由服务器执行，本机/局域网进入桌面代理队列。"""

from __future__ import annotations

import os
import base64
import secrets
import uuid
import asyncio
import json
import time
import websockets
from contextlib import AsyncExitStack
from pathlib import Path
from urllib.parse import urlsplit

import httpx
import logging
from sqlalchemy import select, update
from starlette.concurrency import run_in_threadpool

# prompt_id → 执行状态（当前节点、每个采样节点的步数和每步耗时，见 progress.note_comfy_event）
_remote_progress: dict[str, dict] = {}
# 刚跑完的执行状态：WebSocket 先收到「执行完」，/history 稍后才有结果；落库时还要用它算分段耗时
_remote_finished: dict[str, dict] = {}
_REMOTE_FINISHED_KEEP = 32
_progress_listeners: set[asyncio.Task] = set()


async def _listen_progress(socket, prompt_id: str) -> None:
    state: dict = {}
    _remote_progress[prompt_id] = state
    try:
        async with asyncio.timeout(3600):
            async for message in socket:
                if not isinstance(message, str):
                    continue
                event = json.loads(message)
                if not isinstance(event, dict):
                    continue
                data = event.get("data") or {}
                if not isinstance(data, dict) or data.get("prompt_id") != prompt_id:
                    continue
                try:
                    note_comfy_event(state, event, time.time())
                except Exception:  # noqa: BLE001 —— 进度记录出错不能影响出片
                    pass
                if event.get("type") in ("execution_success", "execution_error", "execution_interrupted"):
                    break
    except (TimeoutError, OSError, websockets.exceptions.WebSocketException, ValueError):
        pass
    finally:
        _remote_progress.pop(prompt_id, None)
        if state.get("started") or state.get("steps"):
            _remote_finished[prompt_id] = state
            while len(_remote_finished) > _REMOTE_FINISHED_KEEP:
                _remote_finished.pop(next(iter(_remote_finished)), None)
        await socket.close()


# 没有 WebSocket 采样进度时（连不上 /ws 或工作流里没有采样节点）的预计耗时，仅用于估算
_REMOTE_EXPECTED_SEC = {"image": 60.0, "video": 300.0}


def _queue_ahead(queue: dict | None, prompt_id: str) -> int | None:
    """远程 ComfyUI 队列里排在这条前面的任务数（正在跑的 + 编号更小的待跑）。"""
    if not isinstance(queue, dict):
        return None
    pending = [row for row in queue.get("queue_pending") or [] if isinstance(row, (list, tuple)) and len(row) > 1]
    mine = next((row for row in pending if row[1] == prompt_id), None)
    if mine is None:
        return None
    try:
        ahead = sum(1 for row in pending if row[1] != prompt_id and float(row[0]) < float(mine[0]))
    except (TypeError, ValueError):
        ahead = 0
    return ahead + len(queue.get("queue_running") or [])


def _remote_plan(result: dict) -> dict:
    is_video = str(result.get("output_type") or "image") == "video"
    plan = dict(result.get("progress_plan") or {})
    plan.setdefault("kind", "video" if is_video else "image")
    return plan


def _remote_state(prompt_id: str) -> dict | None:
    return _remote_progress.get(prompt_id) or _remote_finished.get(prompt_id)


def _remote_wait_progress(ctx, queue, prompt_id: str, *, running: bool, pending: bool) -> tuple[int, str]:
    """远程 ComfyUI 还没出结果时的 (进度, 文案)，只进不退，封顶 97（落库才 100）。

    - 有 WebSocket 执行状态：按**整条流程**算（progress.comfy_stage_progress）——
      提交 15 → 准备 18 → 各段采样（两段时 18–55、55–85，段内按 k/N 并在步间平滑）→ 解码合成 85–97；
      阶段文字「第 2 段采样 3/5 步」「正在解码视频」，预计剩余秒数写进 result.progress_eta_sec；
    - 在跑但没有执行状态（连不上 /ws、后端重启过）：按整条流程的预计总耗时**估算**（封顶 85）；
    - 排队中：显示前面还有几个，进度不动。
    """
    current = int(ctx.task.progress or 0)
    result = ctx.task.result or {}
    plan = _remote_plan(result)
    workflow_key = str(result.get("progress_workflow") or "") or None
    state = _remote_state(prompt_id)
    finished = bool(state and state.get("finished_at"))
    if running or finished:
        since = float(result.get("running_since") or 0) or time.time()
        if not result.get("running_since"):
            result = {**result, "running_since": since}
        now = time.time()
        if state and (state.get("started") or state.get("steps")):
            progress, stage, info = comfy_stage_progress(
                plan, state, now, workflow_key=workflow_key, current=current, running_since=since,
            )
            ctx.task.result = {**result, **info}
            return progress, stage
        expected = comfy_total_seconds(plan, workflow_key)
        elapsed = max(0.0, now - since)
        estimated = estimate_progress(elapsed, expected, start=COMFY_SUBMIT_PROGRESS, cap=85)
        ctx.task.result = {
            **result,
            "progress_phase": {"kind": "estimate"},
            "progress_eta_sec": int(max(0.0, expected - elapsed)),
            "progress_eta_at": round(now, 1),
            "progress_slow": elapsed > expected,
        }
        return max(current, estimated), "远程 ComfyUI 正在生成" + (" · 比预计慢，请稍候" if elapsed > expected else "")
    if pending:
        ahead = _queue_ahead(queue, prompt_id)
        return max(current, 15), (
            f"远程 ComfyUI 排队中（前面还有 {ahead} 个）" if ahead else "远程 ComfyUI 排队中"
        )
    return current, "正在确认远程任务状态"


from app.models import Asset, ComfyJob, ComfyWorkflow, TaskRun
from app.services import storage
from app.services.ark import get_ark_client
from app.services.comfyui import (
    MAX_REFERENCE_AUDIOS,
    MAX_REFERENCE_IMAGES,
    VIDEO_FILE_EXTENSIONS,
    apply_fields,
    audio_reference_slot_capacity,
    cancel_remote_prompt,
    choose_instance,
    detect_fields,
    h3_dynamic_frame_slots,
    h3_task_type,
    is_h3_video_workflow,
    is_h3_u30_workflow,
    is_h3_v2v_workflow,
    is_openjutsu_workflow,
    rebuild_audio_reference_slots,
    rebuild_frame_slots,
    rebuild_reference_slots,
    reference_slot_capacity,
    set_h3_task_type,
)
from app.services import krea_sheet
from app.services.model_catalog import resolve as resolve_model_entry
from app.services.dialogue import silent_visual_prompt
from app.services.production_prompts import compile_canvas_h3
from app.services.tasks.context import STATUS_AWAITING_POLL, HandlerError, TaskContext, TaskOutcome
from app.services.tasks.handlers._shared import fail_outcome, friendly_error, make_asset, size_for
from app.services.tasks.handlers.video import audio_mode_rules, task_shot_rules
from app.services.tasks.progress import (
    COMFY_DECODE_HI,
    COMFY_SUBMIT_PROGRESS,
    comfy_progress_plan,
    comfy_stage_progress,
    comfy_stats_known,
    comfy_timing,
    comfy_total_seconds,
    estimate_progress,
    note_comfy_event,
    record_comfy_timing,
)
from app.services.tasks.registry import register

logger = logging.getLogger(__name__)

_ASPECT_RATIO_LABELS = {
    "1:1": "1:1 (Square)",
    "4:3": "4:3 (Standard Landscape)",
    "3:4": "3:4 (Standard Portrait)",
    "16:9": "16:9 (Widescreen)",
    "9:16": "9:16 (Portrait Widescreen)",
    "21:9": "21:9 (Ultrawide)",
}
_MEGAPIXELS = {
    "480p": 0.4,
    "720p": 0.92,
    "1080p": 2.07,
}
def _h3_two_pass_upscale(workflow: dict | None) -> bool:
    """H3 两段式工作流（带潜空间放大节点，如 U24）：清晰度钉在工作流自带的 megapixels。

    项目「720p」会映射成 0.92MP，再经 PASS 2 放大 1.5x 变成 1120x1984，既不是用户要的
    0.4MP 档（736x1312），在 5090 上跑长时长还会 OOM。11-23 P4 实测发现。
    """
    return any(
        isinstance(node, dict)
        and str(node.get("class_type") or "").startswith("MiniMaxH3LearnedLatentUpscale")
        for node in (workflow or {}).values()
    )


def _character_sheet_prompt(picture_number: int) -> str:
    return (
        "主体定义：\n"
        f"<Picture {picture_number}> 是 <Subject 1> 的多视图角色参考拼图，"
        "包含同一角色的正面、侧面、背面或服装细节。\n"
        f"<Subject 1> 锁定为 <Picture {picture_number}> 中的同一个角色，"
        "只用于核对身份、发型、服装与造型。\n\n"
        "执行约束：\n"
        "本镜只出现一个 <Subject 1>。不要把参考拼图并排复刻到画面，"
        "不要把正面、侧面、背面拆成不同角色，也不要生成多个相似人物。"
    )


def _mapped_input_value(workflow: dict, field_map: dict, key: str):
    raw_map = field_map.get(key)
    path = raw_map.get("path") if isinstance(raw_map, dict) else None
    parts = path.split(".") if isinstance(path, str) else []
    if len(parts) < 3 or parts[1] != "inputs":
        return None
    node = workflow.get(parts[0])
    inputs = node.get("inputs") if isinstance(node, dict) else None
    return inputs.get(".".join(parts[2:])) if isinstance(inputs, dict) else None


def _aspect_ratio_value(workflow: dict, field_map: dict, ratio: object) -> str:
    wanted = str(ratio or "").strip()
    current = _mapped_input_value(workflow, field_map, "aspect_ratio")
    if wanted and isinstance(current, str) and current.startswith(f"{wanted} "):
        return current
    return _ASPECT_RATIO_LABELS.get(wanted, wanted)


def _reference_paths(field_map: dict) -> list[str]:
    raw_map = field_map.get("reference_images")
    if isinstance(raw_map, dict):
        paths = raw_map.get("paths")
        if isinstance(paths, list):
            return [path for path in paths if isinstance(path, str) and path]
    raw_map = field_map.get("reference_image")
    path = raw_map.get("path") if isinstance(raw_map, dict) else raw_map
    return [path] if isinstance(path, str) and path else []


def _merged_field_map(workflow: dict, saved: dict) -> dict:
    detected = detect_fields(workflow)
    merged = {**detected, **saved}
    detected_refs = detected.get("reference_images")
    saved_refs = saved.get("reference_images")
    if isinstance(detected_refs, dict) and isinstance(saved_refs, dict):
        detected_paths = detected_refs.get("paths")
        saved_paths = saved_refs.get("paths")
        if (
            isinstance(detected_paths, list)
            and isinstance(saved_paths, list)
            and len(detected_paths) == len(saved_paths)
            and set(detected_paths) == set(saved_paths)
        ):
            merged["reference_images"] = {
                **saved_refs,
                "paths": detected_paths,
            }
    return merged


def _with_slot_paths(field_map: dict, paths: list[str]) -> dict:
    """把参考图字段映射改成最新重建出来的槽位路径。

    保存下来的路径是旧槽位数的：张数一变就得整体覆盖，否则新建出来的槽位
    会留空，ComfyUI 那边就会拿空路径当素材去解码。
    """

    merged = dict(field_map or {})
    merged["reference_images"] = {
        **(
            merged.get("reference_images")
            if isinstance(merged.get("reference_images"), dict)
            else {}
        ),
        "paths": list(paths),
    }
    if paths:
        merged["reference_image"] = {
            **(
                merged.get("reference_image")
                if isinstance(merged.get("reference_image"), dict)
                else {}
            ),
            "path": paths[0],
        }
    else:
        merged.pop("reference_image", None)
    return merged


def _require_slots_written(prompt: dict, paths: list[str]) -> None:
    """提交前自检：每个参考图槽位都必须已经写上真实文件名。

    槽位留空时 ComfyUI 会把 input 目录本身当成素材去解码，报出很难懂的
    Permission denied，所以这里提前拦下来，别把问题丢给用户猜。
    """

    for index, path in enumerate(paths):
        parts = str(path).split(".")
        if len(parts) < 3 or parts[1] != "inputs":
            continue
        node = prompt.get(parts[0])
        inputs = node.get("inputs") if isinstance(node, dict) else None
        value = inputs.get(".".join(parts[2:])) if isinstance(inputs, dict) else None
        if not isinstance(value, str) or not value.strip():
            raise HandlerError(
                f"第 {index + 1} 张参考图没写进工作流槽位（{path} 还是空的）；"
                "已停止提交，避免 ComfyUI 误用工作流里的示例图"
            )


def _require_reference_uploads(paths: list[str], uploaded: int) -> None:
    missing = len(paths) - uploaded
    if missing > 0:
        raise HandlerError(
            f"这次要用 {len(paths)} 张参考图，实际只准备好了 {uploaded} 张；"
            f"已停止，避免误用工作流里的示例图"
        )


def _require_audio_uploads(paths: list[str], uploaded: int) -> None:
    missing = len(paths) - uploaded
    if missing > 0:
        raise HandlerError(
            f"这次要用 {len(paths)} 段参考音频，实际只准备好了 {uploaded} 段；"
            "已停止，避免生成无声视频"
        )


def _write_path_values(prompt: dict, paths: list[str], values: list[str]) -> None:
    for path, value in zip(paths, values):
        parts = str(path).split(".")
        if len(parts) < 3 or parts[1] != "inputs":
            continue
        node = prompt.get(parts[0])
        inputs = node.get("inputs") if isinstance(node, dict) else None
        if not isinstance(inputs, dict):
            continue
        inputs[".".join(parts[2:])] = value


def _require_audio_slots_written(prompt: dict, paths: list[str]) -> None:
    for index, path in enumerate(paths):
        parts = str(path).split(".")
        if len(parts) < 3 or parts[1] != "inputs":
            continue
        node = prompt.get(parts[0])
        inputs = node.get("inputs") if isinstance(node, dict) else None
        value = inputs.get(".".join(parts[2:])) if isinstance(inputs, dict) else None
        if not isinstance(value, str) or not value.strip():
            raise HandlerError(
                f"第 {index + 1} 段参考音频没写进工作流槽位（{path} 还是空的）；"
                "已停止提交，避免生成无声视频"
            )


def _audio_url_filename(url: str, index: int) -> str:
    ext = os.path.splitext(urlsplit(url).path)[1].lower()
    return f"shotfilm_audio_{index + 1}{ext or '.mp3'}"


def _ordered_references(
    assets: list[Asset], urls: list[str], *, continuity_url: str = ""
) -> list[tuple[str, Asset | None]]:
    """接戏帧占 Picture 1，资产和其余直传图片沿用各自顺序。"""
    asset_by_url = {
        storage.absolute_url(asset.cdn_url or asset.url or ""): asset
        for asset in assets
    }
    ordered: dict[str, tuple[str, Asset | None]] = {}
    if continuity_url:
        absolute = storage.absolute_url(continuity_url)
        ordered[absolute] = (continuity_url, asset_by_url.get(absolute))
    for absolute, asset in asset_by_url.items():
        ordered.setdefault(absolute, (asset.cdn_url or asset.url or "", asset))
    for url in urls:
        ordered.setdefault(storage.absolute_url(url), (url, None))
    return list(ordered.values())


# 轮询 ComfyUI 连续出错多久判失败（秒）。云机偶尔抖一下、网关 502 几十秒都不算；
# 10 分钟还连不上基本是实例关了或地址变了。
COMFY_UNREACHABLE_FAIL_SEC = 600.0
# q1125o：排队中的段，原云机连续连不上这么久就改投别的在线云机
COMFY_REROUTE_PENDING_SEC = 60.0


def _missing_output(ctx: TaskContext, message: str) -> TaskOutcome:
    """上游已执行，不能把收不到文件当成生成失败再花一次钱。"""
    outcome = fail_outcome(ctx, message, retryable=False, stage="未收到生成结果")
    ctx.task.result["failure"].update(
        kind="missing_output", retryable=False, next_step="先检查工作流输出节点和已生成的文件，避免重复生成",
    )
    return outcome


def _wait_for_output(ctx: TaskContext) -> TaskOutcome:
    """只在确认执行结束后计数，给输出节点和文件同步留十轮回查。"""
    result = ctx.task.result
    checks = int(result.get("output_wait_polls") or 0)
    if checks >= 10:
        kind = "视频" if result.get("output_type") == "video" else "图片"
        return _missing_output(ctx, f"ComfyUI 已完成，但未能从输出节点取得{kind}文件")
    ctx.task.result = {**result, "output_wait_polls": checks + 1}
    return TaskOutcome.progress_only(
        progress=max(int(ctx.task.progress or 0), COMFY_DECODE_HI),
        stage=f"ComfyUI 已完成，等待结果文件（{checks + 1}/10）",
        poll_after_sec=3,
    )


def _note_unreachable(ctx: TaskContext, *, now: float | None = None) -> float:
    """记下第一次连不上的时间（存在 task.result 里，重启后端也不丢），返回已连续不可用的秒数。"""
    now = time.time() if now is None else now
    task = ctx.task
    result = dict(getattr(task, "result", None) or {})
    since = result.get("comfy_unreachable_since")
    try:
        since = float(since)
    except (TypeError, ValueError):
        since = now
        result["comfy_unreachable_since"] = now
        task.result = result
    return max(0.0, now - since)


async def _checkpoint_submission(ctx: TaskContext, result: dict) -> bool:
    """E2（11-25）：云机收下任务、拿到 prompt_id（远程）或 job_id（桌面代理）后，马上单独提交一次。

    以前 prompt_id 要等 run() 整个结束、和 awaiting_poll 状态一起才落库；这几秒里后端被重启，
    task_recovery 在库里找不到 prompt_id，只能判失败 —— 云机白跑一次，重试还会再交一次。
    现在先把结果写进库（task_recovery._comfy_handle 认 prompt_id / job_id），重启后能接着轮询收回来。

    和 video_submission 一样只在「这条任务还归本次执行」时写（id + worker_name + attempts + running），
    被取消 / 被接管时不写，交给 runtime 最后的 _apply_if_active 判断。写不进去只打日志，不影响出片。
    返回是否已提交。
    """
    task = ctx.task
    task.result = result
    session = getattr(ctx, "session", None)
    task_id = getattr(task, "id", None)
    if session is None or not task_id:
        return False

    def _same(column, value):
        return column.is_(None) if value is None else column == value

    try:
        saved = await session.execute(
            update(TaskRun)
            .where(
                TaskRun.id == task_id,
                _same(TaskRun.worker_name, getattr(task, "worker_name", None)),
                _same(TaskRun.attempts, getattr(task, "attempts", None)),
                TaskRun.status == "running",
            )
            .values(result=result)
            .execution_options(synchronize_session=False)
        )
        if saved.rowcount != 1:
            logger.warning("ComfyUI 已收下任务，但这条任务已不归本次执行，跳过提前落库 id=%s", task_id)
            return False
        await session.commit()
        return True
    except Exception:  # noqa: BLE001 - 提前落库只是保险，失败了照旧等 run() 结束一起写
        logger.warning("ComfyUI 提交凭据提前落库失败 id=%s", task_id, exc_info=True)
        return False


def _clear_unreachable(ctx: TaskContext) -> None:
    task = getattr(ctx, "task", None)
    result = getattr(task, "result", None)
    if isinstance(result, dict) and "comfy_unreachable_since" in result:
        task.result = {k: v for k, v in result.items() if k != "comfy_unreachable_since"}


async def _instance_change(ctx: TaskContext) -> tuple[str, str] | None:
    """轮询云端 ComfyUI 连不上时，看看是不是实例本身变了（11-25）。

    - ("moved", 新地址)：设置里这台实例的地址改了（云机换了端口 / 隧道地址）。同一台机器换地址后
      /history 里还查得到这次的 prompt_id，改用新地址继续查；换的是另一台机器就查不到，
      连续 3 次不在队列里会明确失败（_poll_remote 的 remote_missing_polls）。
    - ("gone", 原因)：实例已删除或停用，结果拿不回来，马上明确失败，不再等 10 分钟。
    - None：没变化 / 查不了（照旧按连不上处理）。
    """
    result = getattr(getattr(ctx, "task", None), "result", None) or {}
    instance_id = result.get("instance_id")
    session = getattr(ctx, "session", None)
    if result.get("mode") != "remote" or not instance_id or session is None:
        return None
    try:
        from app.models import ComfyInstance

        row = await session.get(ComfyInstance, instance_id)
    except Exception:  # noqa: BLE001 - 查不了就按原来的「连不上」处理
        return None
    if row is None:
        return ("gone", "这台 ComfyUI 实例已在设置里删除")
    if getattr(row, "enabled", True) is False:
        return ("gone", "这台 ComfyUI 实例已在设置里停用")
    new = str(getattr(row, "base_url", "") or "").strip().rstrip("/")
    old = str(result.get("base_url") or "").strip().rstrip("/")
    if new and new != old:
        return ("moved", new)
    return None


def comfy_unreachable_stage(exc: BaseException) -> str:
    """轮询 ComfyUI 出错时的阶段文案（中文、稳定）。

    以前直接拼 str(exc)[:80]：连不上时常是空串或「[Errno 11001] getaddrinfo failed」，
    用户看不出是云机关了还是地址错了。文案按错误类别固定，不随秒数变化（运行时靠文案判断有无进展）。
    """
    if isinstance(exc, httpx.HTTPStatusError):
        code = exc.response.status_code if exc.response is not None else 0
        why = f"ComfyUI 返回 HTTP {code}"
        if code in (404, 502, 503, 504):
            why += "（云机实例可能已关机或地址变了）"
    elif isinstance(exc, (httpx.ConnectError, httpx.ConnectTimeout)):
        why = "连不上 ComfyUI（云机实例可能已关机，或地址不对）"
    elif isinstance(exc, httpx.TimeoutException):
        why = "ComfyUI 响应超时"
    elif isinstance(exc, httpx.TransportError):
        why = "和 ComfyUI 的连接中断"
    else:
        why = (str(exc).strip() or type(exc).__name__)[:80]
    return f"ComfyUI 暂时不可用，稍后自动重试：{why}"


def _moved_stage(old_name: object, new_name: object) -> str:
    """q1125o：换机后进度里显示的一句人话。"""
    old = f"云机 {old_name}" if old_name else "原来的云机"
    new = f"云机 {new_name}" if new_name else "另一台云机"
    return f"{old}掉线了，已改到{new}继续出"


def _field_path(field_map: dict, key: str) -> str | None:
    raw_map = field_map.get(key)
    path = raw_map.get("path") if isinstance(raw_map, dict) else raw_map
    return path if isinstance(path, str) and path else None


def _pixel_dimensions(size: object, ratio: object) -> tuple[int, int] | None:
    value = str(size or "").strip().lower()
    if "x" not in value:
        value = size_for(value, str(ratio or "")).lower()
    width, separator, height = value.partition("x")
    if not separator:
        return None
    try:
        dimensions = (int(width), int(height))
    except ValueError:
        return None
    return dimensions if min(dimensions) > 0 else None


def _field_values(
    ctx: TaskContext, workflow: dict, field_map: dict, *, randomize_seed: bool = False,
) -> dict:
    data = dict(ctx.param("params") or {})
    width = ctx.param("width")
    height = ctx.param("height")
    if width in (None, "") or height in (None, ""):
        dimensions = _pixel_dimensions(ctx.param("size"), ctx.param("ratio"))
        resolution = str(ctx.param('resolution') or '').lower()
        if ctx.param('size') in (None, '') and is_h3_video_workflow(workflow) and not is_h3_u30_workflow(workflow) and resolution in _MEGAPIXELS:
            parts = str(ctx.param('ratio') or '16:9').split(':')
            if len(parts) == 2 and all(part.isdigit() and int(part) > 0 for part in parts):
                rw, rh = map(int, parts)
                scale = int(resolution[:-1]) / min(rw, rh)
                dimensions = tuple(max(32, int(side * scale / 32 + 0.5) * 32) for side in (rw, rh))
        if dimensions:
            width, height = dimensions
    seed = ctx.param("seed")
    if seed in (None, ""):
        seed = data.get("seed")
    if randomize_seed or seed in (None, ""):
        # ComfyUI 的 API 工作流不会保留前端 randomize 控件。每次任务换种子，
        # 否则同提示词、同参考图会命中执行缓存，看起来像复制了上一次结果。
        seed = secrets.randbelow(2**53)
    data.update(
        {
            "positive_prompt": ctx.param("prompt") or "",
            "negative_prompt": ctx.param("negative_prompt") or "",
            "seed": seed,
            "width": width,
            "height": height,
            "duration": ctx.param("duration"),
        }
    )
    ratio = ctx.param("ratio")
    if ratio:
        data["aspect_ratio"] = _aspect_ratio_value(workflow, field_map, ratio)
    resolution = str(ctx.param("resolution") or "").strip().lower()
    if (resolution in _MEGAPIXELS and not is_h3_u30_workflow(workflow)
            and not _h3_two_pass_upscale(workflow)):
        data["megapixels"] = _MEGAPIXELS[resolution]
    # 字段映射里带 value 的键视为「固定值」：工作流导进来时的原始参数就是准的，
    # 项目侧的清晰度/采样档位不该把它顶掉。典型是 U24 这类 5090 上跑 15 秒的
    # 工作流，清晰度必须钉在 0.4MP，否则 PASS 2 的 2x 潜空间放大直接 OOM。
    for key, spec in (field_map or {}).items():
        if isinstance(spec, dict) and spec.get("value") is not None and not (
            key == "seed" and randomize_seed
        ):
            data[key] = spec["value"]
    return {key: value for key, value in data.items() if value not in (None, "")}


def _prompt_with_character_reference(
    prompt: object,
    field_map: dict,
    *,
    has_references: bool,
    first_reference_is_continuity: bool = False,
    h3: bool = False,
    h3_has_first_frame: bool = False,
) -> str:
    text = str(prompt or "").strip()
    if h3:
        if text.startswith(("subject_definitions:", "integrated_multimodal_description:", "How the reference pictures align with the target video", "For the target video, at 0.00 seconds",
                            "<Picture ", "<Audio ", "Scene：", "Scene:")):  # 后四个：官方模式母提示词原样格式
            return text
        if first_reference_is_continuity:
            alignment = (
                "For the target video, at 0.00 seconds into the target video, "
                "<Picture 1> (from [Shot 1]) is fully referenced. "
                "<Picture 1> is the continuity frame; referenced subjects start "
                "from <Picture 2>."
            )
        elif h3_has_first_frame:
            alignment = (
                "For the target video, at 0.00 seconds into the target video, "
                "<Picture 1> (from [Shot 1]) is fully referenced."
            )
        else:
            return text
        return f"{alignment}\n\n{text}" if text else alignment
    blocks: list[str] = []
    if first_reference_is_continuity:
        blocks.append(
            "【图片编号校正】本次 <Picture 1> 是开场接戏帧；"
            "下方参考图定义中的主体1 / 场景1从 <Picture 2> 开始，依次顺延。"
        )
    if (
        field_map.get("character_reference_mode") == "sheet"
        and has_references
        and not first_reference_is_continuity
    ):
        blocks.append(_character_sheet_prompt(1))
    if not blocks:
        return text
    if text:
        blocks.append(f"片段描述：\n{text}")
    return "\n\n".join(blocks)


async def _reference_assets(
    ctx: TaskContext,
    capacity: int,
    *,
    exclude_ids: set[str] | None = None,
) -> list[Asset]:
    ids = [str(item) for item in (ctx.param("ref_asset_ids") or []) if item]
    if exclude_ids:
        ids = [item for item in ids if item not in exclude_ids]
    if not ids or capacity <= 0:
        return []
    rows = (
        await ctx.session.execute(
            select(Asset).where(
                Asset.id.in_(ids),
                Asset.user_id == ctx.task.user_id,
                Asset.type == "image",
                Asset.deleted_at.is_(None),
            )
        )
    ).scalars().all()
    by_id = {row.id: row for row in rows}
    return [by_id[item] for item in ids if item in by_id][
        : max(0, min(capacity, MAX_REFERENCE_IMAGES))
    ]


async def _source_video_asset(ctx: TaskContext) -> Asset:
    asset_id = str(ctx.param("source_video_asset_id") or "").strip()
    if not asset_id:
        raise HandlerError("视频编辑需要先连接一个源视频")
    asset = (
        await ctx.session.execute(
            select(Asset).where(
                Asset.id == asset_id,
                Asset.user_id == ctx.task.user_id,
                Asset.type == "video",
                Asset.deleted_at.is_(None),
            )
        )
    ).scalar_one_or_none()
    if asset is None:
        raise HandlerError("源视频不存在或已删除")
    return asset


async def _normalized_source_video(
    ctx: TaskContext,
    asset: Asset,
) -> Path:
    source_path = storage.local_path(asset.url or asset.cdn_url or "")
    temporary_source: Path | None = None
    if source_path is None or not source_path.is_file():
        url = storage.absolute_url(asset.cdn_url or asset.url or "")
        if not url:
            raise HandlerError("H3 V2V 源视频没有可读取的文件地址")
        temporary_source = (
            storage.user_dir(ctx.task.user_id, kind="uploads")
            / f"h3_v2v_source_{uuid.uuid4().hex[:12]}"
        )
        async with httpx.AsyncClient(timeout=120) as client:
            response = await client.get(url)
            response.raise_for_status()
            temporary_source.write_bytes(response.content)
        source_path = temporary_source
    dest = (
        storage.user_dir(ctx.task.user_id, kind="uploads")
        / f"h3_v2v_{uuid.uuid4().hex[:12]}.mp4"
    )
    try:
        ok = storage.normalize_h3_v2v_video(source_path, dest)
    finally:
        if temporary_source is not None:
            temporary_source.unlink(missing_ok=True)
    if not ok:
        from app.services.video_concat import ffmpeg_missing_message

        raise HandlerError(
            ffmpeg_missing_message("H3 V2V 源视频预处理")
            or "H3 V2V 源视频预处理失败，请检查视频文件是否完整"
        )
    return dest


def _asset_filename(asset: Asset, index: int) -> str:
    path = storage.local_path(asset.url or asset.cdn_url or "")
    if path is not None and path.name:
        return path.name
    ext = os.path.splitext(str(asset.cdn_url or asset.url or ""))[1]
    return f"shotfilm_ref_{index + 1}{ext or '.png'}"


async def _asset_bytes(client: httpx.AsyncClient, asset: Asset) -> bytes:
    path = storage.local_path(asset.url or asset.cdn_url or "")
    if path is not None and path.is_file():
        return path.read_bytes()
    url = storage.absolute_url(asset.cdn_url or asset.url or "")
    response = await client.get(url)
    response.raise_for_status()
    return response.content


async def _upload_remote_image(
    client: httpx.AsyncClient,
    base_url: str,
    *,
    filename: str,
    data: bytes,
    mime: str,
) -> str:
    source_name = Path(filename)
    filename = f'{source_name.stem}_{uuid.uuid4().hex}{source_name.suffix}'
    response = await client.post(
        f"{base_url.rstrip('/')}/upload/image",
        files={"image": (filename, data, mime)},
        data={"overwrite": "false", "type": "input"},
    )
    response.raise_for_status()
    payload = response.json()
    name = str(payload.get("name") or filename)
    subfolder = str(payload.get("subfolder") or "").strip("/")
    return f"{subfolder}/{name}" if subfolder else name


async def _upload_remote_image_url(
    client: httpx.AsyncClient,
    base_url: str,
    url: str,
    *,
    filename: str,
) -> str:
    path = storage.local_path(url)
    if path is not None and path.is_file():
        data = path.read_bytes()
        mime = storage.mime_of(path)
    else:
        response = await client.get(storage.absolute_url(url))
        response.raise_for_status()
        data = response.content
        mime = response.headers.get("content-type", "image/png").split(";")[0]
    return await _upload_remote_image(
        client,
        base_url,
        filename=filename,
        data=data,
        mime=mime,
    )


async def _upload_remote_audio_urls(
    client: httpx.AsyncClient,
    base_url: str,
    urls: list[str],
) -> list[str]:
    names: list[str] = []
    for index, url in enumerate(urls):
        path = storage.local_path(url)
        if url.startswith("data:audio/"):
            header, encoded = url.split(",", 1)
            if not header.endswith(";base64"):
                raise HandlerError("音色参考必须是 base64 编码音频")
            mime = header[5:].split(";", 1)[0]
            data = base64.b64decode(encoded, validate=True)
        elif path is not None and path.is_file():
            data = path.read_bytes()
            mime = storage.mime_of(path)
        else:
            response = await client.get(storage.absolute_url(url))
            response.raise_for_status()
            data = response.content
            mime = response.headers.get(
                "content-type", "audio/mpeg"
            ).split(";")[0]
        names.append(
            await _upload_remote_image(
                client,
                base_url,
                filename=_audio_url_filename(url, index),
                data=data,
                mime=mime,
            )
        )
    return names


def _result_media(outputs: dict, node_id: str | None, output_type: str) -> dict | None:
    candidates = [outputs.get(node_id)] if node_id else list(outputs.values())
    for output in candidates:
        if not isinstance(output, dict):
            continue
        for key in ("videos", "gifs", "images"):
            rows = output.get(key)
            if not isinstance(rows, list):
                continue
            for media in rows:
                if not isinstance(media, dict):
                    continue
                filename = str(media.get("filename") or "").lower()
                if not filename:
                    continue
                is_video = filename.endswith(VIDEO_FILE_EXTENSIONS)
                if is_video == (output_type == "video"):
                    return media
    return None


@register
class ComfyGenerate:
    domain = "comfyui"
    task_type = "generate"
    async_capable = True

    async def run(self, ctx: TaskContext) -> TaskOutcome:
        try:
            return await self._run(ctx)
        except Exception as exc:  # noqa: BLE001
            return fail_outcome(ctx, exc)

    async def _run(
        self,
        ctx: TaskContext,
        exclude_instance_ids: set[str] | None = None,
        *,
        allow_reroute: bool = True,
    ) -> TaskOutcome:
        picked: dict = {}
        try:
            async with AsyncExitStack() as submission:
                return await self._generate(
                    ctx, submission, exclude_instance_ids=exclude_instance_ids, picked=picked,
                )
        except (httpx.ConnectError, httpx.ConnectTimeout) as exc:
            # q1125o：选中的云机在上传参考图 / 提交时连不上（刚被空闲关机、掉线）。连接都没建立，
            # 云机肯定没收下这一段，换一台在线的重提一次不会重复出片；只换一次，换不了就照旧报错。
            if not (allow_reroute and picked.get("scope") == "remote" and picked.get("id")
                    and not picked.get("prompt_id")):
                raise
            excluded = set(exclude_instance_ids or ()) | {str(picked["id"])}
            logger.warning("ComfyUI 实例 %s 提交时连不上，改投其它在线实例", picked.get("name"))
            try:
                outcome = await self._run(ctx, excluded, allow_reroute=False)
            except ValueError:
                raise exc from None
            result = getattr(ctx.task, "result", None)
            if isinstance(result, dict) and result.get("mode") == "remote":
                ctx.task.result = {**result, "rerouted_on_submit_from": picked.get("name") or picked["id"]}
                outcome.stage = _moved_stage(picked.get("name"), result.get("instance_name"))
            return outcome

    async def _generate(
        self,
        ctx: TaskContext,
        submission: AsyncExitStack,
        *,
        exclude_instance_ids: set[str] | None = None,
        picked: dict | None = None,
    ) -> TaskOutcome:
        workflow_id = ctx.param("workflow_id")
        if not workflow_id:
            raise HandlerError("ComfyUI 节点还没有选择工作流")
        workflow = await ctx.session.get(ComfyWorkflow, workflow_id)
        if workflow is None or workflow.user_id != ctx.task.user_id:
            raise HandlerError("ComfyUI 工作流不存在")
        expected_output_type = str(ctx.param("expected_output_type") or "").strip()
        actual_output_type = workflow.output_type or "image"
        if expected_output_type and expected_output_type != actual_output_type:
            expected_label = "图片" if expected_output_type == "image" else "视频"
            raise HandlerError(f"请选择 ComfyUI {expected_label}工作流")
        sheet = workflow_id == krea_sheet.WORKFLOW_ID
        if sheet and not workflow.enabled:
            raise HandlerError("本地角色三视图工作流已停用")
        instance = await choose_instance(
            ctx.session,
            user_id=ctx.task.user_id,
            pool="remote" if sheet else ctx.param("connection_pool"),
            required_tags=[krea_sheet.INSTANCE_TAG] if sheet else list(ctx.param("required_tags") or []),
            workflow=workflow.workflow_json,
            submission=submission,
            **({"exclude_instance_ids": exclude_instance_ids} if exclude_instance_ids else {}),
        )
        if picked is not None:
            # 只记下改投要用的几项；老测试里的假实例可能没有 name / scope，取不到就留空
            picked.update(id=getattr(instance, "id", None), name=getattr(instance, "name", None),
                          scope=getattr(instance, "scope", None))
        field_map = _merged_field_map(
            workflow.workflow_json,
            dict(workflow.field_map or {}),
        )
        is_v2v = is_h3_v2v_workflow(workflow.workflow_json)
        is_swap = is_openjutsu_workflow(workflow.workflow_json)
        if is_swap:
            field_map = detect_fields(workflow.workflow_json)
        source_video_path = _field_path(field_map, "source_video")
        source_video_asset: Asset | None = None
        normalized_source_video: Path | None = None
        if is_v2v or is_swap:
            if not source_video_path:
                raise HandlerError(
                    "H3 V2V 工作流缺少 VHS_LoadVideo 源视频节点"
                )
            source_video_asset = await _source_video_asset(ctx)
        elif str(ctx.param("source_video_asset_id") or "").strip():
            raise HandlerError("当前 ComfyUI 工作流不是 H3 V2V，不能使用源视频")
        # 参考图数量按本次实际素材来定：工作流里画了几个槽位不代表必须传几张。
        capacity = reference_slot_capacity(
            workflow.workflow_json, fallback=len(_reference_paths(field_map))
        )
        reference_assets = await _reference_assets(
            ctx,
            capacity,
            exclude_ids=(
                {source_video_asset.id} if source_video_asset is not None else None
            ),
        )
        first_frame_path = _field_path(field_map, "first_frame")
        first_frame_url = str(ctx.param("first_frame_url") or "").strip()
        last_frame_path = _field_path(field_map, "last_frame")
        last_frame_url = str(ctx.param("last_frame_url") or "").strip()
        reference_urls = list(
            dict.fromkeys(
                str(url).strip()
                for url in (ctx.param("reference_image_urls") or [])
                if str(url).strip()
            )
        )
        # H3 T8 条件节点能按需接首帧/尾帧时，接戏帧走 first_frame，不再挤占 <Picture 1>。
        dynamic_frames = not is_swap and h3_dynamic_frame_slots(workflow.workflow_json)
        first_reference_is_continuity = bool(
            first_frame_url and not first_frame_path and not dynamic_frames
        )
        manual_opening = first_reference_is_continuity and ctx.param("canvas_manual_first_frame") is True
        h3_mode: str | None = None
        raw_audio_urls = ctx.param("ref_audio_urls") or []
        if isinstance(raw_audio_urls, str):
            raw_audio_urls = [raw_audio_urls]
        # Audio ordinals belong to named speakers, even when two speakers use
        # the same sample. Deduplication would shift every later voice binding.
        audio_urls = [str(url).strip() for url in raw_audio_urls if str(url).strip()]
        if len(audio_urls) > MAX_REFERENCE_AUDIOS:
            raise HandlerError("参考音频超过3段，请拆分视频片段；不能截断角色音色绑定")
        references = _ordered_references(
            reference_assets,
            reference_urls,
            continuity_url=first_frame_url if first_reference_is_continuity else "",
        )
        wanted = len(references)
        picture_names = {}
        if ctx.param("canvas_node_id") and is_h3_video_workflow(workflow.workflow_json) and not is_swap:
            labels = ctx.param("canvas_reference_labels") or {}
            submitted_ids = {asset.id for url, asset in references if asset and url}
            missing = [name for key, name in labels.items() if key not in submitted_ids]
            if missing:
                raise HandlerError("参考图缺失、重复或超出槽位：" + "、".join(missing) + "。请检查连线后再生成")
            picture_names = {i: labels[asset.id] for i, (_, asset) in enumerate(references, 1)
                             if asset and asset.id in labels}
        if is_swap and (wanted != 1 or first_frame_url or last_frame_url or audio_urls):
            raise HandlerError("OpenJutsu 单角色替换需要恰好一张目标角色图，原声从源视频保留；请移除其他参考输入")
        if last_frame_url and not last_frame_path and not dynamic_frames:
            raise HandlerError("当前 ComfyUI 工作流不支持指定尾帧，请移除尾帧或切换到支持尾帧的工作流后再生成")
        # 槽位数量 = 本次实际张数：0 张就是纯文本，N 张就是图片1…图片N。
        if is_swap:
            base_workflow, slot_paths = workflow.workflow_json, None
        else:
            base_workflow, slot_paths = rebuild_reference_slots(
                workflow.workflow_json, wanted
            )
        if audio_urls and audio_reference_slot_capacity(base_workflow) <= 0:
            raise HandlerError(
                "当前 ComfyUI 工作流没有 H3 参考音频输入；"
                "请连接 MiniMaxH3ReferenceToVideo 的 ref_audios 后再生成"
            )
        if is_swap:
            audio_slot_paths = None
        else:
            base_workflow, audio_slot_paths = rebuild_audio_reference_slots(
                base_workflow, len(audio_urls)
            )
        if dynamic_frames:
            # 本次带了首帧/尾帧才新建 LoadImage，并同时接到所有 T8 条件节点；
            # 没带就去掉这两个输入。task_type 跟着实际输入走（见 h3_task_type）。
            base_workflow, first_frame_path, last_frame_path = rebuild_frame_slots(
                base_workflow,
                first=bool(first_frame_url),
                last=bool(last_frame_url),
            )
            h3_mode = h3_task_type(
                wanted, first=bool(first_frame_url), last=bool(last_frame_url)
            )
            base_workflow = set_h3_task_type(base_workflow, h3_mode)
        if slot_paths is None:
            # 老式工作流没有动态槽位，沿用保存下来的字段映射。
            reference_paths = _reference_paths(field_map)
        else:
            # 槽位变了，字段（尤其是参考图注入路径）要按新工作流重算。
            field_map = _merged_field_map(
                base_workflow, dict(workflow.field_map or {})
            )
            field_map = _with_slot_paths(field_map, slot_paths)
            reference_paths = slot_paths
        if dynamic_frames:
            field_map = dict(field_map)
            for key, path, label in (
                ("first_frame", first_frame_path, "首帧"),
                ("last_frame", last_frame_path, "尾帧"),
            ):
                if path:
                    field_map[key] = {"path": path, "label": label}
                else:
                    field_map.pop(key, None)
        field_values = _field_values(
            ctx, base_workflow, field_map,
            randomize_seed=(
                actual_output_type == "video"
                and (workflow.name or "").strip().upper().startswith("U24")
                and is_h3_video_workflow(base_workflow)
            ),
        )
        if sheet:
            if wanted or ctx.param("ref_asset_ids"):
                raise HandlerError("本地角色三视图仅支持文字描述")
            base_workflow = krea_sheet.build_sheet(
                base_workflow, field_values["positive_prompt"], ctx.param("size") or "1K",
                int(field_values["seed"]),
            )
            # 固定输出尺寸和构图，不再让通用字段映射覆盖局部重绘节点。
            field_map = {}
        prompt_result = {}
        if is_swap:
            field_values["seed"] = int(field_values["seed"]) % (2**32)
            resolution = str(field_values.get("swap_resolution") or "480p")
            if resolution not in {"480p", "576p", "736p", "768p", "1080p"}:
                raise HandlerError("OpenJutsu 替换清晰度无效")
            field_values["swap_resolution"] = resolution
        else:
            field_values["positive_prompt"] = _prompt_with_character_reference(
                field_values.get("positive_prompt"),
                field_map,
                has_references=wanted > int(first_reference_is_continuity),
                first_reference_is_continuity=first_reference_is_continuity,
                h3=is_h3_video_workflow(base_workflow),
                # Hybrid 时 <Picture 1> 是参考图，首帧走独立输入，不能再写成 Picture 1。
                h3_has_first_frame=bool(first_frame_path and first_frame_url)
                and not (dynamic_frames and wanted),
            )
        canvas_prompt = str(ctx.param("prompt") or "").strip() if (
            ctx.param("canvas_node_id") and actual_output_type == "video" and not is_swap
        ) else ""
        if canvas_prompt and is_h3_video_workflow(base_workflow):
            duration = field_values.get("duration")
            if duration is None and (path := _field_path(field_map, "duration")):
                node_id, _, key = path.partition(".inputs.")
                duration = (base_workflow.get(node_id) or {}).get("inputs", {}).get(key)
            entry = await resolve_model_entry(ctx.session, ctx.param("canvas_text_model"), scene="text_generation")
            pictures = [
                "actual opening frame" if manual_opening and index == 0
                else "previous frame for physical continuity"
                if (first_reference_is_continuity and index == 0)
                or (ctx.param("continuity_reference") is True and reference_urls and url == reference_urls[-1])
                else f"visual reference ({picture_names[index + 1]})" if index + 1 in picture_names
                else f"visual reference ({asset.title})" if asset and asset.title
                else "visual reference"
                for index, (url, asset) in enumerate(references)
            ]
            try:
                field_values["positive_prompt"] = await compile_canvas_h3(
                    canvas_prompt,
                    float(duration or 5),
                    get_ark_client(entry.provider_key) if entry else None,
                    entry.upstream_model if entry else None,
                    pictures=pictures,
                    picture_names=picture_names,
                    audio_count=len(audio_urls),
                    voice_actors=ctx.param("canvas_voice_actors"),
                    has_video=source_video_asset is not None,
                    first_frame=bool(first_frame_path and first_frame_url),
                    last_frame=bool(last_frame_path and last_frame_url),
                    speaker=str(ctx.param("speaker") or "").strip(),
                    dialogue=str(ctx.param("dialogue") or "").strip(),
                    audio_mode=str(ctx.param("audio_mode") or "").strip(),
                    characters=ctx.param("characters"),
                    scene=ctx.param("scene_name") or ctx.param("scene"),
                    scene_time=ctx.param("scene_time"),
                )
            except ValueError as exc:
                raise HandlerError(str(exc)) from exc
            prompt_result = {
                "h3_execution_prompt": field_values["positive_prompt"],
                "h3_workflow_id": workflow.id,
            }
        elif canvas_prompt and ctx.param("audio_mode") != "singing":
            spec = field_map.get("positive_prompt")
            if not isinstance(spec, dict) or spec.get("value") is None:
                rules, mode = task_shot_rules(ctx, canvas_prompt, str(ctx.param("audio_mode") or ""))
                if mode == "silent":
                    field_values["positive_prompt"] = silent_visual_prompt(
                        field_values["positive_prompt"], str(ctx.param("speaker") or ""), ctx.param("characters")
                    )
                field_values["positive_prompt"] += rules
                if mode_rule := audio_mode_rules(mode):
                    field_values["positive_prompt"] += "\n\n" + mode_rule
        prompt_json = apply_fields(
            base_workflow,
            field_map,
            field_values,
        )
        if source_video_asset is not None:
            normalized_source_video = await _normalized_source_video(ctx, source_video_asset)
        if instance.scope == "remote":
            try:
                async with httpx.AsyncClient(timeout=60) as client:
                    uploaded_references: list[str] = []
                    for index, (url, asset) in enumerate(references[:len(reference_paths)]):
                        if asset is None:
                            uploaded = await _upload_remote_image_url(
                                client,
                                instance.base_url,
                                url,
                                filename=f"shotfilm_ref_{index + 1}.png",
                            )
                        else:
                            filename = _asset_filename(asset, index)
                            uploaded = await _upload_remote_image(
                                client,
                                instance.base_url,
                                filename=filename,
                                data=await _asset_bytes(client, asset),
                                mime=storage.mime_of(Path(filename)),
                            )
                        uploaded_references.append(uploaded)
                    _require_reference_uploads(
                        reference_paths,
                        len(uploaded_references),
                    )
                    if uploaded_references:
                        field_values["reference_images"] = uploaded_references[
                            : len(reference_paths)
                        ]
                    if first_frame_path and first_frame_url:
                        field_values["first_frame"] = (
                            await _upload_remote_image_url(
                                client,
                                instance.base_url,
                                first_frame_url,
                                filename="shotfilm_first_frame.png",
                            )
                        )
                    if last_frame_path and last_frame_url:
                        field_values["last_frame"] = await _upload_remote_image_url(
                            client,
                            instance.base_url,
                            last_frame_url,
                            filename="shotfilm_last_frame.png",
                        )
                    if normalized_source_video is not None and source_video_path:
                        field_values["source_video"] = await _upload_remote_image(
                            client,
                            instance.base_url,
                            filename="shotfilm_source_video.mp4",
                            data=normalized_source_video.read_bytes(),
                            mime="video/mp4",
                        )
                    prompt_json = apply_fields(
                        base_workflow,
                        field_map,
                        field_values,
                    )
                    uploaded_audio: list[str] = []
                    if audio_slot_paths:
                        uploaded_audio = await _upload_remote_audio_urls(
                            client,
                            instance.base_url,
                            audio_urls,
                        )
                        _require_audio_uploads(
                            audio_slot_paths,
                            len(uploaded_audio),
                        )
                        _write_path_values(
                            prompt_json,
                            audio_slot_paths,
                            uploaded_audio,
                        )
                    _require_slots_written(prompt_json, reference_paths)
                    _require_audio_slots_written(
                        prompt_json,
                        audio_slot_paths or [],
                    )
                    for label, path, url in (
                        ("首帧", first_frame_path, first_frame_url),
                        ("尾帧", last_frame_path, last_frame_url),
                    ):
                        if not (path and url):
                            continue
                        node_id, _, key = str(path).partition(".inputs.")
                        written = (prompt_json.get(node_id) or {}).get("inputs", {}).get(key)
                        if not isinstance(written, str) or not written.strip():
                            raise HandlerError(
                                f"{label}没写进工作流槽位（{path} 还是空的）；"
                                "已停止提交，避免 ComfyUI 读到空图"
                            )
                    picture_submission = [
                        {
                            "picture": index,
                            "kind": (
                                ("first_frame" if manual_opening else "continuity_frame")
                                if first_reference_is_continuity and index == 1
                                else "reference"
                            ),
                            "field_path": path,
                            "file_name": os.path.basename(urlsplit(url).path),
                            "uploaded_path": uploaded_references[index - 1],
                        }
                        for index, (path, (url, _)) in enumerate(
                            zip(reference_paths, references), start=1
                        )
                    ]
                    for item, (_, asset) in zip(picture_submission, references):
                        if asset is None:
                            continue
                        item["asset_id"] = asset.id
                        item["reference_name"] = asset.title
                        item["source_file_name"] = os.path.basename(
                            str(asset.url or asset.cdn_url or "")
                        )
                    frame_picture = len(reference_paths) + 1
                    if first_frame_path and first_frame_url:
                        picture_submission.append({
                            "picture": frame_picture,
                            "kind": "first_frame",
                            "field_path": first_frame_path,
                            "file_name": field_values.get("first_frame", ""),
                        })
                        frame_picture += 1
                    if last_frame_path and last_frame_url:
                        picture_submission.append({
                            "picture": frame_picture,
                            "kind": "last_frame",
                            "field_path": last_frame_path,
                            "file_name": field_values.get("last_frame", ""),
                        })
                    prompt_id = await self._submit_remote(
                        client,
                        instance.base_url,
                        prompt_json,
                    )
                    if picked is not None:
                        picked["prompt_id"] = prompt_id
            finally:
                if normalized_source_video is not None:
                    normalized_source_video.unlink(missing_ok=True)
            remote_result = {
                "provider": "comfyui",
                "mode": "remote",
                "instance_id": instance.id,
                "instance_name": getattr(instance, "name", None),  # 换机提示用；老测试的假实例没有 name
                "base_url": instance.base_url,
                "prompt_id": prompt_id,
                "picture_submission": picture_submission,
                "output_node_id": workflow.output_node_id,
                "output_type": actual_output_type,
                # 整条流程进度用：采样段 / 解码 / 合成节点（按执行先后），以及按工作流记的分段耗时
                "progress_plan": comfy_progress_plan(prompt_json, actual_output_type),
                "progress_workflow": workflow.id,
                **({"h3_task_type": h3_mode} if h3_mode else {}),
                **prompt_result,
            }
            # E2：prompt_id 一拿到就单独落库，重启后 task_recovery 能接着收结果
            await _checkpoint_submission(ctx, remote_result)
            return TaskOutcome.awaiting(
                prompt_id,
                poll_after_sec=3,
                progress=15,
                stage="已提交远程 ComfyUI",
            )

        if len(reference_paths) != wanted:
            raise HandlerError(
                f"参考图槽位与实际素材不一致：需要 {wanted} 张，工作流映射为 {len(reference_paths)} 个槽位"
            )
        if any(not str(path).strip() for path in reference_paths):
            raise HandlerError("参考图工作流仍包含空槽，已停止提交")
        reference_uploads = [
            {
                "url": storage.absolute_url(url),
                "path": path,
                "filename": (
                    _asset_filename(asset, index)
                    if asset is not None
                    else f"shotfilm_ref_{index + 1}{os.path.splitext(urlsplit(url).path)[1] or '.png'}"
                ),
            }
            for index, ((url, asset), path) in enumerate(
                zip(references, reference_paths)
            )
        ]
        _require_reference_uploads(reference_paths, len(reference_uploads))
        if first_frame_path and first_frame_url:
            reference_uploads.append(
                {
                    "url": storage.absolute_url(first_frame_url),
                    "path": first_frame_path,
                    "filename": "shotfilm_first_frame.png",
                }
            )
        if last_frame_path and last_frame_url:
            reference_uploads.append(
                {
                    "url": storage.absolute_url(last_frame_url),
                    "path": last_frame_path,
                    "filename": "shotfilm_last_frame.png",
                }
            )
        if normalized_source_video is not None and source_video_path:
            reference_uploads.append(
                {
                    "url": storage.absolute_url(
                        storage.public_url(normalized_source_video)
                    ),
                    "path": source_video_path,
                    "filename": "shotfilm_source_video.mp4",
                    "kind": "video",
                }
            )
        for index, (url, path) in enumerate(
            zip(audio_urls, audio_slot_paths or [])
        ):
            reference_uploads.append(
                {
                    "url": storage.absolute_url(url),
                    "path": path,
                    "filename": _audio_url_filename(url, index),
                    "kind": "audio",
                }
            )
        _require_audio_uploads(audio_slot_paths or [], len(audio_urls))
        job = ComfyJob(
            user_id=ctx.task.user_id,
            task_id=ctx.task.id,
            instance_id=instance.id,
            status="queued",
            prompt_json=prompt_json,
            field_values={
                **field_values,
                "reference_uploads": reference_uploads,
            },
            output_type=actual_output_type,
        )
        ctx.session.add(job)
        await ctx.session.flush()
        instance.queue_length = (instance.queue_length or 0) + 1
        desktop_result = {
            "provider": "comfyui",
            "mode": instance.scope,
            "instance_id": instance.id,
            "job_id": job.id,
            # 桌面代理不回报步数：按这个工作流的整条流程预计耗时估算进度（远程实测过的分段耗时会被用上）
            "progress_plan": comfy_progress_plan(prompt_json, actual_output_type),
            "progress_workflow": workflow.id,
            **({"h3_task_type": h3_mode} if h3_mode else {}),
            **prompt_result,
        }
        # E2：job_id 和桌面队列里的 ComfyJob 一起先落库，重启后 task_recovery 能接着轮询
        await _checkpoint_submission(ctx, desktop_result)
        return TaskOutcome.awaiting(
            job.id,
            poll_after_sec=2,
            progress=10,
            stage="等待桌面代理领取",
        )

    async def poll(self, ctx: TaskContext) -> TaskOutcome:
        try:
            result = ctx.task.result or {}
            if result.get("mode") == "remote":
                outcome = await self._poll_remote(ctx)
            else:
                outcome = await self._poll_desktop(ctx)
            _clear_unreachable(ctx)
            return outcome
        except HandlerError as exc:
            return fail_outcome(ctx, exc)
        except Exception as exc:  # noqa: BLE001
            # 以前这里无限期「稍后重试」：云机实例关机 / 地址变了时任务一直挂着，
            # 整集出片也跟着停在这一段。现在连续不可用超过 COMFY_UNREACHABLE_FAIL_SEC 就明确失败（可重试）。
            change = await _instance_change(ctx)
            if change is not None and change[0] == "gone":
                failed = fail_outcome(
                    ctx,
                    f"{change[1]}，这一段的出片结果拿不回来了。请在「设置 → ComfyUI」重新添加或启用实例后，"
                    "点「重试」或从当前分镜继续"
                )
                failed.retryable = False  # 自动重试会重新提交（占云机时间），让用户确认实例后手动点
                return failed
            if change is not None and change[0] == "moved":
                moved = dict(ctx.task.result or {})
                moved["base_url_before"] = moved.get("base_url")
                moved["base_url"] = change[1]
                moved["remote_missing_polls"] = 0
                moved.pop("comfy_unreachable_since", None)
                ctx.task.result = moved
                return TaskOutcome.progress_only(
                    progress=ctx.task.progress,
                    stage="ComfyUI 地址已在设置里更新，改用新地址继续查询这一段的结果",
                    poll_after_sec=2,
                )
            waited = _note_unreachable(ctx)
            stage = comfy_unreachable_stage(exc)
            if waited >= COMFY_REROUTE_PENDING_SEC:
                rerouted = await self._reroute_pending(ctx)
                if rerouted is not None:
                    return rerouted
            if waited >= COMFY_UNREACHABLE_FAIL_SEC:
                failed = fail_outcome(
                    ctx,
                    f"{stage.replace('，稍后自动重试', '')}；已连续 {int(waited // 60)} 分钟连不上，"
                    "本段已停止等待。确认云机实例已开机、设置里的地址正确后，点「重试」或从当前分镜继续"
                )
                failed.retryable = True
                return failed
            return TaskOutcome.progress_only(
                progress=ctx.task.progress,
                stage=stage,
                poll_after_sec=3,
            )

    async def _reroute_pending(self, ctx: TaskContext) -> TaskOutcome | None:
        """q1125o：这一段还在原云机上**排队没开跑**，原云机却连续连不上（掉线 / 被空闲关机）→ 改投另一台。

        只在上次查到的状态是「排队中」时才换（已经在跑的照旧等 / 按失败处理，避免重复花钱）；
        只换一次；换之前再探一次原机，还活着就不换；尽量把原机上的这一单撤掉，
        之后每次轮询也会再试着撤（原机回来时不会把同一段再出一遍）。
        """
        from app.services import comfyui as comfy_service

        result = dict(getattr(ctx.task, "result", None) or {})
        if (result.get("mode") != "remote" or result.get("remote_last_state") != "pending"
                or result.get("rerouted_from") or not result.get("instance_id")):
            return None
        old_base = str(result.get("base_url") or "").rstrip("/")
        old_prompt = str(result.get("prompt_id") or "")
        try:
            online, _queue, _detail = await comfy_service.probe_instance(old_base)
        except Exception:  # noqa: BLE001
            online = False
        if online:
            return None
        cancelled = False
        try:
            await cancel_remote_prompt(old_base, old_prompt, timeout_seconds=3)
            cancelled = True
        except Exception:  # noqa: BLE001 - 原机连不上很正常，之后轮询时再撤
            pass
        try:
            outcome = await self._run(ctx, {str(result["instance_id"])}, allow_reroute=False)
        except Exception:  # noqa: BLE001
            outcome = None
        new = getattr(ctx.task, "result", None)
        if (outcome is None or outcome.status != STATUS_AWAITING_POLL or not isinstance(new, dict)
                or new.get("mode") != "remote" or not new.get("prompt_id")
                or str(new.get("prompt_id")) == old_prompt):
            ctx.task.result = result  # 没有别的可用云机：照旧等原机 / 到时间按失败处理
            return None
        ctx.task.result = {
            **new,
            "rerouted_from": {
                "instance_id": result.get("instance_id"),
                "base_url": old_base,
                "prompt_id": old_prompt,
                "cancelled": cancelled,
            },
        }
        outcome.stage = _moved_stage(result.get("instance_name"), new.get("instance_name"))
        return outcome

    @staticmethod
    async def _cancel_abandoned(ctx: TaskContext) -> None:
        """改投过的段：原机若又连上了，把原来那一单撤掉（排队中删掉、在跑就中断），不让同一段出两遍。"""
        result = getattr(ctx.task, "result", None)
        stale = result.get("rerouted_from") if isinstance(result, dict) else None
        if not isinstance(stale, dict) or stale.get("cancelled"):
            return
        tries = int(stale.get("cancel_tries") or 0)
        if tries >= 200:
            return
        done = False
        try:
            await cancel_remote_prompt(stale.get("base_url") or "", stale.get("prompt_id") or "", timeout_seconds=3)
            done = True
        except Exception:  # noqa: BLE001
            pass
        ctx.task.result = {**result, "rerouted_from": {**stale, "cancelled": done, "cancel_tries": tries + 1}}

    async def _submit_remote(
        self,
        client: httpx.AsyncClient,
        base_url: str,
        prompt: dict,
    ) -> str:
        if not base_url:
            raise HandlerError("远程 ComfyUI 地址为空")
        client_id = uuid.uuid4().hex
        socket = None
        try:
            ws_url = base_url.rstrip("/").replace("https://", "wss://", 1).replace("http://", "ws://", 1)
            socket = await websockets.connect(f"{ws_url}/ws?clientId={client_id}", open_timeout=5)
        except (OSError, TimeoutError, websockets.exceptions.WebSocketException):
            pass
        try:
            response = await client.post(
                f"{base_url.rstrip('/')}/prompt",
                json={"prompt": prompt, "client_id": client_id},
            )
        except Exception:
            if socket is not None:
                await socket.close()
            raise
        if not response.is_success:
            if socket is not None:
                await socket.close()
            detail = response.text.strip()
            raise HandlerError(
                "ComfyUI 拒绝了工作流"
                + (f"：{detail[:1200]}" if detail else f"（HTTP {response.status_code}）")
            )
        prompt_id = response.json().get("prompt_id")
        if not prompt_id:
            if socket is not None:
                await socket.close()
            raise HandlerError("ComfyUI 没有返回 prompt_id")
        if socket is not None:
            listener = asyncio.create_task(_listen_progress(socket, str(prompt_id)))
            _progress_listeners.add(listener)
            listener.add_done_callback(_progress_listeners.discard)
        return str(prompt_id)

    @staticmethod
    async def _seed_comfy_timing(ctx: TaskContext) -> None:
        """后端重启后进程内的分段耗时没了：从这个工作流最近几次成功出片的 comfy_timing 补回（每个任务只查一次）。"""
        result = ctx.task.result or {}
        key = str(result.get("progress_workflow") or "")
        if not key or result.get("timing_seeded") or comfy_stats_known(key):
            return
        ctx.task.result = {**result, "timing_seeded": True}
        try:
            from app.models import TaskRun

            rows = (await ctx.session.execute(
                select(TaskRun.result)
                .where(
                    TaskRun.domain == "comfyui",
                    TaskRun.status == "succeeded",
                    TaskRun.result["progress_workflow"].as_string() == key,
                )
                .order_by(TaskRun.finished_at.desc())
                .limit(5)
            )).scalars().all()
            for row in reversed(list(rows)):
                record_comfy_timing(key, (row or {}).get("comfy_timing"))
        except Exception:  # noqa: BLE001 —— 补不回来就用默认预计耗时
            pass

    async def _poll_remote(self, ctx: TaskContext) -> TaskOutcome:
        await self._seed_comfy_timing(ctx)
        await self._cancel_abandoned(ctx)
        result = ctx.task.result or {}
        base_url = str(result.get("base_url") or "").rstrip("/")
        prompt_id = str(result.get("prompt_id") or "")
        async with httpx.AsyncClient(timeout=60) as client:
            response = await client.get(f"{base_url}/history/{prompt_id}")
            response.raise_for_status()
            history = response.json()
            item = history.get(prompt_id) if isinstance(history, dict) else None
            if not item:
                queued = await client.get(f"{base_url}/queue")
                queued.raise_for_status()
                queue = queued.json()
                valid_queue = isinstance(queue, dict) and all(
                    isinstance(queue.get(key), list) for key in ("queue_running", "queue_pending")
                )
                running = valid_queue and any(
                    isinstance(row, (list, tuple)) and len(row) > 1 and row[1] == prompt_id
                    for row in queue["queue_running"]
                )
                pending = valid_queue and any(
                    isinstance(row, (list, tuple)) and len(row) > 1 and row[1] == prompt_id
                    for row in queue["queue_pending"]
                )
                present = running or pending
                missing = 0 if present else int(result.get("remote_missing_polls") or 0)
                if valid_queue and not present:
                    missing += 1
                # q1125o：记下上次看到的是「排队中」还是「在跑」，原机掉线时只改投还没开跑的
                last_state = "running" if running else ("pending" if pending else result.get("remote_last_state"))
                ctx.task.result = {**result, "remote_missing_polls": missing,
                                   **({"remote_last_state": last_state} if last_state else {})}
                if missing >= 3:
                    # A completion may move from the queue to history between requests.
                    response = await client.get(f"{base_url}/history/{prompt_id}")
                    response.raise_for_status()
                    history = response.json()
                    item = history.get(prompt_id) if isinstance(history, dict) else None
                    if not item:
                        raise HandlerError("远程 ComfyUI 任务已不在队列或结果记录中，可能被取消或服务重启；可从当前分镜继续")
                if not item:
                    progress, stage = _remote_wait_progress(
                        ctx, queue if valid_queue else None, prompt_id,
                        running=running, pending=pending,
                    )
                    return TaskOutcome.progress_only(progress=progress, stage=stage)
            status = item.get("status") if isinstance(item, dict) else None
            if isinstance(status, dict) and status.get("status_str") == "error":
                error_message = ""
                for message in status.get("messages") or []:
                    if (
                        isinstance(message, (list, tuple))
                        and len(message) >= 2
                        and message[0] == "execution_error"
                        and isinstance(message[1], dict)
                    ):
                        error_message = str(
                            message[1].get("exception_message")
                            or message[1].get("exception_type")
                            or ""
                        ).strip()
                        break
                raise HandlerError(
                    "ComfyUI 执行失败"
                    + (f"：{error_message[:1200]}" if error_message else "")
                )
            completed = isinstance(status, dict) and (
                status.get("completed") is True
                or (status.get("completed") is None and status.get("status_str") == "success")
            )
            if completed:
                # 生成已结束，下载期间断线也不能按之前的排队状态改投其他云机。
                ctx.task.result = {**ctx.task.result, "remote_last_state": "completed"}
            outputs = item.get("outputs") or {}
            node_id = result.get("output_node_id")
            media = _result_media(outputs, node_id, str(result.get("output_type") or "image"))
            if not isinstance(media, dict):
                if completed:
                    return _wait_for_output(ctx)
                return TaskOutcome.progress_only(
                    progress=max(int(ctx.task.progress or 0), COMFY_DECODE_HI),
                    stage="ComfyUI 正在生成结果文件",
                )
            filename = str(media.get("filename") or "")
            if not filename:
                raise HandlerError("ComfyUI 结果缺少文件名")
            download = await client.get(
                f"{base_url}/view",
                params={
                    "filename": filename,
                    "subfolder": media.get("subfolder") or "",
                    "type": media.get("type") or "output",
                },
            )
            if completed and download.status_code == 404:
                return _wait_for_output(ctx)
            download.raise_for_status()
        ext = os.path.splitext(filename)[1] or ".png"
        path, url = storage.save_bytes(
            ctx.task.user_id, download.content, ext=ext, prefix="comfy"
        )
        original_url = url
        if result.get("output_type") == "video":
            path, url = await self._align_h3_video(ctx, path, url)
        asset = await make_asset(
            ctx.session,
            ctx,
            path=path,
            url=url,
            asset_type=str(result.get("output_type") or "image"),
            prompt=ctx.param("prompt"),
            params={"provider": "comfyui", "remote": True,
                    **({"original_video_url": original_url} if url != original_url else {})},
        )
        if asset.type == "video":
            try:  # 衔接核验排队（只抽帧比对、不调模型）；失败不影响出片
                from app.services.junction_verify import after_render

                await after_render(ctx)
            except Exception:  # noqa: BLE001
                pass
        return TaskOutcome.done(
            result={"assets": [{"id": asset.id, "url": asset.cdn_url, "type": asset.type}],
                    **self._h3_prompt_result(ctx), **self._h3_trim_result(ctx), **self._record_timing(ctx)},
            asset_ids=[asset.id],
            stage="ComfyUI 完成",
        )

    @staticmethod
    def _record_timing(ctx: TaskContext) -> dict:
        """成片落库时记下这次每段的实测耗时（滑动平均），下次的平滑推进和预计剩余时间更准。"""
        result = ctx.task.result or {}
        prompt_id = str(result.get("prompt_id") or "")
        key = str(result.get("progress_workflow") or "")
        state = _remote_finished.pop(prompt_id, None) or _remote_progress.get(prompt_id)
        if not key or not state:
            return {"progress_workflow": key} if key else {}
        try:
            timing = comfy_timing(
                _remote_plan(result), state, time.time(),
                running_since=float(result.get("running_since") or 0) or None,
            )
            record_comfy_timing(key, timing)
        except Exception:  # noqa: BLE001
            return {"progress_workflow": key}
        return {"progress_workflow": key, "comfy_timing": timing}

    @staticmethod
    def _h3_prompt_result(ctx: TaskContext) -> dict:
        result = ctx.task.result or {}
        return {key: result[key] for key in ("h3_execution_prompt", "h3_workflow_id") if key in result}

    _H3_TRIM_KEYS = ("h3_leading_trim_frames", "h3_trailing_trim_frames", "h3_trim_skipped")

    @classmethod
    def _h3_trim_result(cls, ctx: TaskContext) -> dict:
        """首尾裁帧结果带进最终 result（done 会整体替换 result，以前这里丢了）。"""
        result = ctx.task.result or {}
        return {key: result[key] for key in cls._H3_TRIM_KEYS if key in result}

    @staticmethod
    def _note_h3_trim(ctx: TaskContext, **values) -> None:
        task = getattr(ctx, "task", None)
        if task is None:  # 测试替身 / 没有任务行时只是不记，不影响出片
            return
        task.result = {**(getattr(task, "result", None) or {}), **values}

    async def _align_h3_video(self, ctx: TaskContext, path: Path, url: str) -> tuple[Path, str]:
        duration = ctx.param("duration")
        if duration is None:
            self._note_h3_trim(ctx, h3_trim_skipped="no_duration")
            return path, url
        workflow = await ctx.session.get(ComfyWorkflow, ctx.param("workflow_id"))
        if (workflow is None or not is_h3_video_workflow(workflow.workflow_json or {})
                or is_h3_v2v_workflow(workflow.workflow_json or {})):
            self._note_h3_trim(ctx, h3_trim_skipped="not_h3_workflow")
            return path, url
        from app.services.video_concat import ffmpeg_missing_message

        if ffmpeg_missing_message():
            # 没有 ffmpeg：首尾裁帧和时长校准都做不了。以前会在 align_h3_duration 里读不到时长
            # 抛错，整条已经出好（已花钱）的片被判失败；现在原片照常交付，记下跳过原因。
            self._note_h3_trim(ctx, h3_trim_skipped="no_ffmpeg")
            return path, url
        # H3 会把参考图 1 混进成片：没有真首帧时混在开头 1~2 帧（Ref2VA），有真首帧时可能混在结尾
        # 2~3 帧（Hybrid 实测）。结尾混入会让下一镜接到定妆图，所以首尾一起检测、按帧裁掉。
        trimmed = path.with_name(f"reftrim_{uuid.uuid4().hex}.mp4")
        try:
            from app.services.video_concat import trim_reference_frames

            lead, trail = await run_in_threadpool(
                trim_reference_frames, path, trimmed, head=not ctx.param("first_frame_url"), tail=True,
            )
        except Exception as exc:  # noqa: BLE001 —— 裁不了就保留原片，不影响出片
            trimmed.unlink(missing_ok=True)
            lead = trail = 0
            import logging

            logging.getLogger(__name__).warning("H3 首尾参考图帧检测失败 task=%s: %s", ctx.task.id, exc)
        # 0 帧也记，方便排查（检测确实跑过）
        self._note_h3_trim(ctx, h3_leading_trim_frames=int(lead or 0), h3_trailing_trim_frames=int(trail or 0))
        if lead or trail:
            path, url = trimmed, storage.public_url(trimmed)
        aligned = path.with_name(f"aligned_{uuid.uuid4().hex}.mp4")
        try:
            changed = await run_in_threadpool(storage.align_h3_duration, path, aligned, float(duration))
        except Exception as exc:
            aligned.unlink(missing_ok=True)
            raise HandlerError(f"H3 时长校准失败，原片已保留：{exc}") from exc
        return (aligned, storage.public_url(aligned)) if changed else (path, url)

    async def _poll_desktop(self, ctx: TaskContext) -> TaskOutcome:
        job_id = ctx.task.upstream_task_id
        if not job_id:
            raise HandlerError("ComfyUI 队列任务缺少 job id")
        job = await ctx.session.get(ComfyJob, job_id)
        if job is None:
            raise HandlerError("ComfyUI 队列任务不存在")
        if job.status == "failed":
            return TaskOutcome.fail(job.error or "桌面 ComfyUI 执行失败")
        if job.status != "succeeded":
            current = max(20, int(ctx.task.progress or 0))
            if job.status != "running":
                return TaskOutcome.progress_only(progress=current, stage="等待桌面代理领取")
            # 桌面代理不回报采样进度：按开始执行后的耗时估算（封顶 85），只进不退。
            # 预计耗时用这个工作流的整条流程（远程实测过的分段耗时优先，否则默认值），
            # 并写 progress_phase / 预计剩余，前端和远程出片一样显示进度条和「预计还要约 N 分钟」
            await self._seed_comfy_timing(ctx)
            result = ctx.task.result or {}
            since = float(result.get("running_since") or 0) or time.time()
            if result.get("progress_plan") is not None:
                plan = dict(result.get("progress_plan") or {})
                plan.setdefault("kind", "video" if job.output_type == "video" else "image")
                expected = comfy_total_seconds(plan, str(result.get("progress_workflow") or "") or None)
            else:  # 重启前提交的旧任务没有 plan
                expected = _REMOTE_EXPECTED_SEC["video" if job.output_type == "video" else "image"]
            now = time.time()
            elapsed = max(0.0, now - since)
            slow = elapsed > expected
            ctx.task.result = {
                **result, "running_since": since,
                "progress_phase": {"kind": "estimate"},
                "progress_eta_sec": int(max(0.0, expected - elapsed)),
                "progress_eta_at": round(now, 1),
                "progress_slow": slow,
            }
            return TaskOutcome.progress_only(
                progress=max(current, estimate_progress(elapsed, expected, start=20, cap=85)),
                stage="桌面代理正在执行" + (" · 比预计慢，请稍候" if slow else ""),
            )
        if not job.asset_id:
            return _missing_output(ctx, "桌面 ComfyUI 已完成，但未返回结果素材编号")
        asset = await ctx.session.get(Asset, job.asset_id)
        if asset is None:
            return _missing_output(ctx, "ComfyUI 结果素材已不存在")
        if asset.type == "video":
            path = storage.local_path(asset.url)
            if path is not None and path.is_file():
                aligned, url = await self._align_h3_video(ctx, path, asset.url)
                if aligned != path:
                    info = await run_in_threadpool(storage.probe_media, aligned)
                    asset.source_params = {**(asset.source_params or {}), "original_video_url": asset.url}
                    asset.url = asset.cdn_url = url
                    asset.duration_sec = info.get("duration_sec")
                    asset.file_size_bytes = info.get("file_size_bytes")
                    asset.thumbnail_url = None
                    await ctx.session.flush()
        if asset.type == "video":
            try:  # 衔接核验排队（只抽帧比对、不调模型）；失败不影响出片
                from app.services.junction_verify import after_render

                await after_render(ctx)
            except Exception:  # noqa: BLE001
                pass
        return TaskOutcome.done(
            result={
                "assets": [
                    {"id": asset.id, "url": asset.cdn_url, "type": asset.type}
                ],
                **self._h3_prompt_result(ctx),
                **self._h3_trim_result(ctx),
            },
            asset_ids=[asset.id],
            stage="ComfyUI 完成",
        )
