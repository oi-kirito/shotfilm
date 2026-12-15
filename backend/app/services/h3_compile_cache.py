"""H3 英文稿缓存、预编译排队（防抖）和出片时的「先查缓存再编译」。

缓存放在 backend/cache/h3_compiled/（不在 static 下，不对外提供）。键见
h3_fast_compile.compile_key：工作台稿全文 + 参考图有序 URL + 实际系统提示词 + 角色名 + 写实标志。
每次使用前仍按当前稿重新跑 validate_workbench_h3，所以缓存只省时间，不放宽校验。
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

logger = logging.getLogger(__name__)

PRECOMPILE_TASK_TYPE = "precompile_h3"
PRECOMPILE_DEBOUNCE_SEC = 6.0
PRECOMPILE_CONCURRENCY = 3
WAIT_FOR_PRECOMPILE_SEC = 150.0


_TEST_DIR: list[Path] = []


def _cache_dir() -> Path:
    override = os.environ.get("SHOTFILM_H3_CACHE_DIR")
    if override:
        root = Path(override)
    elif os.environ.get("PYTEST_CURRENT_TEST"):
        # 测试进程用独立临时目录：上一轮 pytest 写下的缓存不能让本轮跳过编译断言
        if not _TEST_DIR:
            import tempfile

            _TEST_DIR.append(Path(tempfile.mkdtemp(prefix="sf_h3_cache_")))
        root = _TEST_DIR[0]
    else:
        from app.config import get_settings

        root = Path(get_settings().static_dir).resolve().parent / "cache" / "h3_compiled"
    root.mkdir(parents=True, exist_ok=True)
    return root


def _write_json(path: Path, data: dict) -> None:
    tmp = path.with_name(path.name + f".{os.getpid()}.tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
    os.replace(tmp, path)


def _read_json(path: Path) -> dict | None:
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    return data if isinstance(data, dict) else None


def cache_get(key: str) -> str | None:
    data = _read_json(_cache_dir() / f"{key}.json")
    prompt = (data or {}).get("prompt")
    return prompt if isinstance(prompt, str) and prompt.strip() else None


def cache_put(key: str, prompt: str, **meta) -> None:
    try:
        _write_json(_cache_dir() / f"{key}.json", {"prompt": prompt, "created_at": time.time(), **meta})
    except OSError as exc:  # 缓存写不进去不影响出片
        logger.warning("H3 英文稿缓存写入失败：%s", exc)


def clip_status_get(clip_id: str) -> dict:
    return _read_json(_cache_dir() / f"clip_{clip_id}.json") or {}


def clip_status_put(clip_id: str, **fields) -> None:
    if not clip_id:
        return
    try:
        current = clip_status_get(clip_id)
        current.update(fields, updated_at=time.time())
        _write_json(_cache_dir() / f"clip_{clip_id}.json", current)
    except OSError as exc:
        logger.warning("H3 英文稿状态写入失败：%s", exc)


QUEUED_STALE_SEC = 15 * 60
COMPILING_STALE_SEC = 10 * 60


def compile_state(key: str, clip_id: str, *, now: float | None = None) -> dict:
    """当前稿件（key）的英文稿状态：ready / compiling / queued / failed / missing。

    - 缓存里有这份 key → ready；
    - 片段状态里 key 相同 → compiling / failed（带中文原因）；
    - 刚排队、还没轮到（排队时还没算 key）且不超过 15 分钟 → queued；
    - 其余 → missing（出片时会先同步编译）。
    """
    if key and cache_get(key):
        return {"state": "ready"}
    status = clip_status_get(clip_id)
    state = status.get("state")
    current = time.time() if now is None else now
    age = current - float(status.get("updated_at") or 0)
    if state == "compiling" and age > COMPILING_STALE_SEC:
        state = None  # 进程重启等原因留下的「编译中」，不再算数
    if status.get("key") == key and state in ("compiling", "failed"):
        out = {"state": state}
        if state == "failed" and status.get("error"):
            out["error"] = str(status["error"])[:300]
        return out
    if state == "queued" and age < QUEUED_STALE_SEC:
        return {"state": "queued", "task_id": status.get("task_id")}
    return {"state": "missing"}


# ---------------------------------------------------------------- 预编译排队（防抖）
def merge_precompile_payload(payload: dict | None, *, project_id: str, episode_id: str | None,
                             clip_ids: list[str], models: dict | None = None) -> dict:
    """同一集只保留一条待执行的预编译任务：新的编辑只合并片段 id。"""
    merged = dict(payload or {})
    merged["project_id"] = project_id
    merged["episode_id"] = episode_id
    ids = [str(item) for item in (merged.get("clip_ids") or []) if item]
    for clip_id in clip_ids:
        if clip_id and str(clip_id) not in ids:
            ids.append(str(clip_id))
    merged["clip_ids"] = ids
    if models:
        merged["models"] = models
    return merged


def debounced_run_at(now: datetime, delay_sec: float) -> datetime:
    """每次编辑都把执行时间推到「最后一次编辑 + delay」，连续输入不会触发多次编译。"""
    return now + timedelta(seconds=max(0.0, float(delay_sec)))


async def schedule_precompile(session, user, *, project_id: str, episode_id: str | None,
                              clip_ids: list[str], delay_sec: float = PRECOMPILE_DEBOUNCE_SEC,
                              models: dict | None = None):
    """排队（或合并进已排队的）预编译任务。返回 TaskRun；没有要编译的片段返回 None。"""
    from sqlalchemy import select

    from app.models import TaskRun
    from app.services.tasks.service import create_task

    clip_ids = [str(item) for item in clip_ids if item]
    if not clip_ids:
        return None
    now = datetime.now(timezone.utc)
    rows = (await session.execute(select(TaskRun).where(
        TaskRun.user_id == user.id,
        TaskRun.domain == "comic",
        TaskRun.task_type == PRECOMPILE_TASK_TYPE,
        TaskRun.status == "pending",
    ).order_by(TaskRun.created_at.desc()).limit(20))).scalars().all()
    for task in rows:
        payload = task.payload or {}
        if payload.get("project_id") == project_id and payload.get("episode_id") == episode_id:
            task.payload = merge_precompile_payload(
                payload, project_id=project_id, episode_id=episode_id, clip_ids=clip_ids, models=models,
            )
            task.next_poll_at = debounced_run_at(now, delay_sec)
            await session.flush()
            _mark_queued(clip_ids, task.id)
            return task
    task = await create_task(
        session, user, domain="comic", task_type=PRECOMPILE_TASK_TYPE,
        payload=merge_precompile_payload(
            None, project_id=project_id, episode_id=episode_id, clip_ids=clip_ids, models=models,
        ),
        max_attempts=1,
    )
    task.next_poll_at = debounced_run_at(now, delay_sec)
    await session.flush()
    _mark_queued(clip_ids, task.id)
    return task


def _mark_queued(clip_ids: list[str], task_id: str) -> None:
    for clip_id in clip_ids:
        if clip_status_get(clip_id).get("state") != "compiling":
            clip_status_put(clip_id, state="queued", task_id=task_id)


async def active_precompile_for(session, user_id: str, clip_id: str):
    """包含这个片段、还没结束的预编译任务（出片时可以等它，而不是重复调模型）。"""
    from sqlalchemy import select

    from app.models import TaskRun
    from app.models.task import ACTIVE_STATUSES

    rows = (await session.execute(select(TaskRun).where(
        TaskRun.user_id == user_id,
        TaskRun.domain == "comic",
        TaskRun.task_type == PRECOMPILE_TASK_TYPE,
        TaskRun.status.in_(ACTIVE_STATUSES),
    ).order_by(TaskRun.created_at.desc()).limit(20))).scalars().all()
    return next((task for task in rows
                 if clip_id in ((getattr(task, "payload", None) or {}).get("clip_ids") or [])), None)


def _upstream_failure(exc: BaseException) -> bool:
    """上游没接通 / 报错（不是快速编译自身的校验问题）：这类错误回退旧编译也没用。"""
    if isinstance(exc, ValueError) and "演示素材" in str(exc):
        return True
    try:
        from app.services.ark.client import ArkError
    except Exception:  # noqa: BLE001
        return False
    # 「未完整生成（length）」是快速编译的输出上限估小了，整段编译上限更大，值得回退
    return isinstance(exc, ArkError) and "未完整生成" not in str(exc)


# ---------------------------------------------------------------- 出片 / 预览共用的编译入口
async def compile_workbench_cached(
    source: str,
    pictures: list[str],
    *,
    client,
    model: str,
    h3_system: str,
    known_names: list[str] | None,
    live_action: bool,
    clip_id: str | None = None,
    session=None,
    user_id: str | None = None,
    legacy_system: str | None = None,
    legacy_lookup=None,
    on_stage=None,
    wait_sec: float = WAIT_FOR_PRECOMPILE_SEC,
    parallel: bool = True,
) -> tuple[str, dict]:
    """返回 (通过校验的英文六段式, 信息)。

    顺序：本地缓存 → 旧 TaskRun 缓存（legacy_lookup）→ 等正在跑的预编译 → 快速编译 → 旧整段编译（保底）。
    """
    from app.services.h3_fast_compile import compile_key, compile_workbench_fast, fast_system
    from app.services.production_prompts import compile_workbench_h3, validate_workbench_h3

    system = fast_system(h3_system, live_action=live_action)
    key = compile_key(source, pictures, system, known_names, live_action)
    started = time.monotonic()

    def validated(text: str) -> str:
        return validate_workbench_h3(
            source, text, len(pictures), known_names=known_names,
            reference_paths=pictures, allow_film_reference=live_action,
        )

    async def stage(text: str) -> None:
        if on_stage is not None:
            await on_stage(text)

    def from_cache(source_name: str) -> tuple[str, dict] | None:
        cached = cache_get(key)
        if not cached:
            return None
        try:
            prompt = validated(cached)
        except ValueError as exc:
            logger.warning("H3 缓存稿已不符合当前输入，重新编译：%s", exc)
            return None
        return prompt, {"key": key, "mode": source_name, "seconds": round(time.monotonic() - started, 2)}

    hit = from_cache("cache")
    if hit:
        if clip_id:
            clip_status_put(clip_id, state="ready", key=key)
        return hit
    if legacy_lookup is not None:
        legacy = await legacy_lookup()
        if legacy:
            try:
                prompt = validated(legacy)
                cache_put(key, prompt, clip_id=clip_id, mode="legacy-cache")
                return prompt, {"key": key, "mode": "legacy-cache", "seconds": 0}
            except ValueError:
                pass
    if session is not None and user_id and clip_id and wait_sec > 0:
        task = await active_precompile_for(session, user_id, clip_id)
        if task is not None:
            await stage("英文稿正在后台预编译，等待结果")
            deadline = time.monotonic() + wait_sec
            while time.monotonic() < deadline:
                await asyncio.sleep(2.0)
                hit = from_cache("precompiled")
                if hit:
                    return hit
                status = clip_status_get(clip_id)
                if status.get("key") == key and status.get("state") == "failed":
                    break
                await session.refresh(task)
                if task.status not in ("pending", "leased", "running", "awaiting"):
                    hit = from_cache("precompiled")
                    if hit:
                        return hit
                    break
    if clip_id:
        clip_status_put(clip_id, state="compiling", key=key)
    await stage("正在编译英文视频提示词（快速模式，只翻译中文部分）")
    try:
        prompt, stats = await compile_workbench_fast(
            source, len(pictures), client, model, h3_system=h3_system, live_action=live_action,
            known_names=known_names, reference_paths=pictures, allow_film_reference=live_action,
            parallel=parallel,
        )
    except Exception as exc:  # noqa: BLE001
        if _upstream_failure(exc):
            # 文本模型没接通（返回演示素材）或上游报错：整段编译走同一个上游，回退也拿不到真结果
            if clip_id:
                clip_status_put(clip_id, state="failed", key=key, error=str(exc)[:300])
            raise
        logger.warning("H3 快速编译未通过，回退整段编译：%s", exc)
        await stage("快速编译未通过校验，改用完整编译")
        try:
            prompt = await compile_workbench_h3(
                source, len(pictures), client, model, known_names=known_names,
                system_prompt=legacy_system or h3_system, reference_paths=pictures,
                allow_film_reference=live_action,
            )
        except Exception as legacy_exc:
            if clip_id:
                clip_status_put(clip_id, state="failed", key=key, error=str(legacy_exc)[:300])
            raise
        stats = {"mode": "legacy", "fast_error": str(exc)[:300]}
    seconds = round(time.monotonic() - started, 2)
    cache_put(key, prompt, clip_id=clip_id, seconds=seconds, mode=stats.get("mode"))
    if clip_id:
        clip_status_put(clip_id, state="ready", key=key, seconds=seconds, error=None)
    return prompt, {"key": key, "seconds": seconds, **stats}
