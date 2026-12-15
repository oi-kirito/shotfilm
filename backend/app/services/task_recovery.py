"""后端启动时回收上次进程留下、已经没有执行者的任务。

为什么要有：任务运行时（services/tasks/runtime.py）靠「租约 + 续租」发现孤儿 ——
执行进程每 lease/3 秒续一次租，进程被关掉后租约 180 秒 + 宽限 30 秒到期，看门狗
才把它回收，而且回收时按 max_attempts **自动重跑**。用户这边看到的就是：后端重启后，
任务卡在「执行中」三四分钟不动，然后又悄悄再跑一遍（文本 / 出图会再扣一次钱）。

这里在 start_runtime() 之前跑一次，规则：

1. 结果里带 `video_submission_pending` 标记（付费视频已发出、回执没落库）：
   和运行时一样判「提交结果待确认」，不让直接重试，避免重复付费。
2. 已经提交到 ComfyUI 的出片任务：结果里有 prompt_id（远程云机）或 job_id（桌面代理），
   改回 awaiting_poll、立刻轮询 —— 云机那边照常在跑，结果能凭 prompt_id 收回来，不判失败。
3. leased（领了还没开始执行）：放回 pending，领取次数还回去，什么都没做过，不会多花钱。
4. 编排类任务（一键成片 / 整集出片 / 片段出片）：它们的每一步只做「看子任务、派下一步」，
   断点都存在库里，放回 pending 从断点继续（和 runtime.stop() 对分镜断点的处理一致）。
5. 其余 running：标失败，原因「后端重启时中断，可重试」。失败任务可在任务记录里点「重试」
   （POST /tasks/{id}/retry 只认 failed / canceled）。
6. awaiting_poll：轮询本身是幂等的查询。上次进程「占位」时会把 next_poll_at 推后 6 分钟，
   进程一死这条就要白等 6 分钟，这里改成立刻轮询。

怎么判断「没有执行者」：
- SQLite 且本进程跑任务运行时（桌面版 / 本机开发，单进程）：库里所有 leased / running /
  awaiting_poll 都是上一个进程留下的（本进程还没开始领取任务）。
- 其他情况（PostgreSQL，可能多副本）：只回收能确定是孤儿的 ——
  worker_name 与本进程同名（容器重启后 hostname:pid 往往相同），或同一台机器上那个 pid
  已经不在了（POSIX 用 os.kill(pid, 0)；p12 起 Windows 也查，用只读的 OpenProcess），或租约早已过期。
  别的进程正在跑的任务不碰。本机开发就是 Windows + PostgreSQL，以前要等租约过期 3 分半才回收。
- p12：衔接核验、人物检查、导出整集这类本机做、不花钱的任务，重启后直接重新排队。
"""

from __future__ import annotations

import logging
import os
import socket
from datetime import datetime, timedelta, timezone

from sqlalchemy import select

from app.config import get_settings
from app.db import session_scope
from app.models import ProjectAsset, TaskEvent, TaskRun
from app.services.tasks.video_submission import MARKER, UNCERTAIN

logger = logging.getLogger(__name__)

INTERRUPTED_ERROR = "后端重启时中断，可重试"
INTERRUPTED_STAGE = "后端重启时中断"
RESUME_POLL_STAGE = "后端重启后继续回收云机结果"
RESUME_FLOW_STAGE = "后端重启后从断点继续"
CHECKPOINT_STAGE = "从已保存的分镜进度继续"
UNCERTAIN_STAGE = "提交结果待确认"

# p12：失败时写进 task.result.failure（和 handlers/_shared.fail_outcome 同一结构），前端任务卡直接显示「下一步」
INTERRUPTED_NEXT = (
    "点「重试」把这一步重新做一遍。这一步如果要调用模型（写稿、出图、配音等），重试会按次再计费一次；"
    "已经做完的其他步骤不受影响"
)
UNCERTAIN_NEXT = (
    "先到模型渠道的后台看这条视频有没有生成：已经生成就不要重试（避免重复扣费），确认没生成再重新提交"
)

# 编排类任务：run() 每一步只调度子任务 / 推进断点，真正花钱的活在子任务里
_ORCHESTRATORS = {
    ("comic", "auto_episode"),
    ("comic", "render_episode"),
    ("comic", "render_fragment"),
}
# 编排类任务最多因重启续跑这么多次（领取次数到了就判失败，免得反复重启时无限循环）
_ORCHESTRATOR_ATTEMPTS = 3
# p12：只在本机做、不调模型不花钱、重做一遍结果一样的任务：重启后直接重新排队，不让用户再点「重试」
_FREE_REDO = {
    ("comic", "junction_verify"),   # 衔接核验：抽帧 + PIL 比对
    ("comic", "character_check"),   # 人物一致性检查：抽帧 + PIL 比对
    ("comic", "export_episode"),    # 导出整集：本机 ffmpeg 拼接
}
FREE_REDO_STAGE = "后端重启后重新做这一步（不花钱）"
# 一次最多处理这么多条（正常只有个位数）
_BATCH_LIMIT = 500
# p13：启动日志里逐条写「哪条任务 → 怎么处理」，最多写这么多条（再多只写合计）
_LOG_EACH_LIMIT = 30
# p13：summary 键的中文说法（日志用；返回值的键不变，测试和调用方都按英文键读）
SUMMARY_LABELS = {
    "failed": "判失败（可点重试）",
    "uncertain": "付费视频提交结果待确认",
    "resumed_poll": "云机出片继续收结果",
    "requeued": "重新排队",
    "continued": "编排任务从断点继续",
    "poll_now": "等结果的任务立刻查一次",
}


def summary_text(summary: dict[str, int]) -> str:
    """{"failed": 1, "requeued": 2} → 「判失败（可点重试）1 条、重新排队 2 条」。"""
    parts = []
    for key, value in summary.items():
        if not value:
            continue
        label = SUMMARY_LABELS.get(key, key)
        # 中文和数字之间留一个空格；标签以全角括号收尾时括号本身已经隔开，不再加空格
        sep = "" if label.endswith("）") else " "
        parts.append(f"{label}{sep}{value} 条")
    return "、".join(parts)


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _aware(value: datetime | None) -> datetime | None:
    """SQLite 读回来的时间没有时区，按 UTC 补上再比较。"""
    if value is None:
        return None
    return value if value.tzinfo else value.replace(tzinfo=timezone.utc)


def _windows_pid_alive(pid: int) -> bool | None:
    """Windows 上这个 pid 的进程还在不在：True 在 / False 不在 / None 查不了（按「在」处理，不回收）。

    p12（11-25）：本机开发是 Windows + PostgreSQL，以前这里只在 POSIX 上判断，重启后端后上一个进程
    留下的任务要等租约 180 秒 + 宽限 30 秒才被看门狗回收，而且回收时按 max_attempts **悄悄重跑**
    （文本 / 出图会再花一次钱，ComfyUI 出片会重新提交）。这里用只读的 OpenProcess + GetExitCodeProcess
    探测，不会结束进程（os.kill 在 Windows 上会直接结束进程，不能拿来探测）。
    """
    try:
        import ctypes
        from ctypes import wintypes

        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        open_process = kernel32.OpenProcess
        open_process.argtypes = (wintypes.DWORD, wintypes.BOOL, wintypes.DWORD)
        open_process.restype = wintypes.HANDLE
        exit_code_of = kernel32.GetExitCodeProcess
        exit_code_of.argtypes = (wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD))
        exit_code_of.restype = wintypes.BOOL
        close_handle = kernel32.CloseHandle
        close_handle.argtypes = (wintypes.HANDLE,)
        close_handle.restype = wintypes.BOOL

        handle = open_process(0x1000, False, int(pid))  # PROCESS_QUERY_LIMITED_INFORMATION
        if not handle:
            error = ctypes.get_last_error()
            if error == 87:  # ERROR_INVALID_PARAMETER：没有这个 pid
                return False
            return True if error == 5 else None  # 5 = 拒绝访问：进程在，只是不让看
        try:
            code = wintypes.DWORD(0)
            if not exit_code_of(handle, ctypes.byref(code)):
                return None
            return code.value == 259  # STILL_ACTIVE
        finally:
            close_handle(handle)
    except Exception:  # noqa: BLE001 - 查不了就当它还在，退回等租约过期的老规矩
        return None


def _dead_local_worker(worker_name: str | None) -> bool:
    """worker_name 形如 hostname:pid：同一台机器、那个进程已经不在了 → True。

    POSIX 用 os.kill(pid, 0) 探测；Windows 用 _windows_pid_alive（只读探测）。查不了一律 False。
    pid 被别的进程复用时会被当成「还在」，退回等租约过期，不会误回收。
    """
    if not worker_name:
        return False
    host, _, pid_text = worker_name.rpartition(":")
    if not host or host.lower() != socket.gethostname().lower() or not pid_text.isdigit():
        return False
    pid = int(pid_text)
    if pid <= 0:
        return False
    if pid == os.getpid():
        # 名字和本进程相同：本进程还没领取过任务，只能是上一个同名进程留下的
        return True
    if os.name == "nt":
        return _windows_pid_alive(pid) is False
    if os.name != "posix":
        return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return True
    except OSError:
        return False
    return False


def _is_orphan(
    task: TaskRun,
    *,
    single_process: bool,
    own_name: str,
    now: datetime,
    grace: timedelta,
) -> bool:
    if single_process:
        return True
    if task.worker_name and task.worker_name == own_name:
        return True
    if _dead_local_worker(task.worker_name):
        return True
    lease = _aware(task.lease_expires_at)
    return task.status != "awaiting_poll" and lease is not None and lease < now - grace


def _comfy_handle(task: TaskRun) -> str | None:
    """已经提交到 ComfyUI、能继续轮询收结果的凭据（prompt_id / 桌面 job_id）。"""
    if task.domain != "comfyui":
        return None
    result = task.result or {}
    if result.get("mode") == "remote":
        prompt_id = str(result.get("prompt_id") or "").strip()
        base_url = str(result.get("base_url") or "").strip()
        return prompt_id if prompt_id and base_url else None
    job_id = str(result.get("job_id") or "").strip()
    return job_id or None


def _is_checkpoint(task: TaskRun) -> bool:
    return (
        task.domain == "comic"
        and task.task_type == "auto_episode"
        and (task.result or {}).get("phase", "storyboard") in ("storyboard", "clips", "prompts")
    )


async def _release_generating_asset(session, task: TaskRun) -> None:
    """和 runtime._mark_crashed 一致：素材提取任务判失败时，把「生成中」的素材一起放掉。"""
    if task.domain != "comic" or task.task_type != "extract_assets":
        return
    asset_id = (task.result or {}).get("project_asset_id")
    if not asset_id:
        return
    asset = await session.get(ProjectAsset, asset_id)
    if asset is not None and asset.status == "generating":
        asset.status = "failed"


def _fail(session, task: TaskRun, now: datetime, *, error: str, stage: str,
          kind: str = "restart", next_step: str = INTERRUPTED_NEXT, retryable: bool | None = True) -> None:
    result = task.result if isinstance(task.result, dict) else {}
    task.result = {**result, "failure": {
        "reason": error, "kind": kind, "next_step": next_step, "retryable": retryable,
    }}
    task.status = "failed"
    task.error = error
    task.stage = stage[:128]
    task.finished_at = now
    task.lease_expires_at = None
    task.next_poll_at = None
    session.add(TaskEvent(task_id=task.id, event="failed", message=error))


def _requeue(session, task: TaskRun, now: datetime, *, stage: str | None, message: str) -> None:
    task.status = "pending"
    task.next_poll_at = now
    task.lease_expires_at = None
    if stage:
        task.stage = stage[:128]
    session.add(TaskEvent(task_id=task.id, event="recovered", message=message))


async def recover_interrupted_tasks(
    *,
    single_process: bool | None = None,
    runtime_name: str | None = None,
    now: datetime | None = None,
) -> dict[str, int]:
    """回收上次进程留下的任务，返回各类处理条数（日志 / 测试用）。必须在 start_runtime() 之前调用。"""
    settings = get_settings()
    if single_process is None:
        single_process = bool(settings.is_sqlite and settings.task_runtime_enabled)
    own_name = runtime_name if runtime_name is not None else settings.runtime_name
    now = now or _now()
    grace = timedelta(seconds=max(0, int(settings.task_recover_grace_sec or 0)))
    summary = {
        "failed": 0,
        "uncertain": 0,
        "resumed_poll": 0,
        "requeued": 0,
        "continued": 0,
        "poll_now": 0,
    }

    async with session_scope() as session:
        rows = (
            await session.execute(
                select(TaskRun)
                .where(TaskRun.status.in_(("leased", "running", "awaiting_poll")))
                .order_by(TaskRun.created_at.asc())
                .limit(_BATCH_LIMIT)
                .with_for_update(skip_locked=True)
            )
        ).scalars().all()

        skipped = 0
        notes: list[str] = []

        def _note(task: TaskRun, what: str) -> None:
            if len(notes) < _LOG_EACH_LIMIT:
                notes.append(f"{task.id}（{task.domain}/{task.task_type}，原状态 {task.status}，"
                             f"上次进程 {task.worker_name or '未知'}）→ {what}")

        for task in rows:
            if not _is_orphan(task, single_process=single_process, own_name=own_name, now=now, grace=grace):
                skipped += 1
                continue

            # 6. 等结果的任务：立刻查一次（上次进程的 6 分钟占位作废）
            if task.status == "awaiting_poll":
                next_poll = _aware(task.next_poll_at)
                if next_poll is None or next_poll > now:
                    _note(task, "立刻查一次结果")
                    task.next_poll_at = now
                    task.lease_expires_at = None
                    summary["poll_now"] += 1
                continue

            result = task.result or {}

            # 1. 付费视频已发出、回执没落库：不能重试，等用户核对
            if result.get(MARKER):
                _note(task, "付费视频提交结果待确认，不自动重试")
                _fail(session, task, now, error=UNCERTAIN, stage=UNCERTAIN_STAGE,
                      kind="uncertain", next_step=UNCERTAIN_NEXT, retryable=False)
                summary["uncertain"] += 1
                continue

            # 2. 已提交到 ComfyUI：凭 prompt_id / job_id 继续轮询收结果
            handle = _comfy_handle(task)
            if handle:
                _note(task, f"凭 {handle} 继续收云机结果，不重新提交")
                task.status = "awaiting_poll"
                task.upstream_task_id = handle[:128]
                task.next_poll_at = now
                task.lease_expires_at = None
                task.stage = RESUME_POLL_STAGE
                session.add(
                    TaskEvent(task_id=task.id, event="recovered", message=f"{RESUME_POLL_STAGE}（{handle}）")
                )
                summary["resumed_poll"] += 1
                continue

            # 3. 领了还没开始：放回队列，领取次数还回去
            if task.status == "leased":
                _note(task, "还没开始执行，重新排队")
                task.attempts = max(0, (task.attempts or 1) - 1)
                _requeue(session, task, now, stage=None, message="后端重启前尚未开始执行，重新排队")
                summary["requeued"] += 1
                continue

            # 4. 编排类：从断点继续
            if (task.domain, task.task_type) in _ORCHESTRATORS:
                allowed = max(task.max_attempts or 1, _ORCHESTRATOR_ATTEMPTS)
                if (task.attempts or 0) < allowed:
                    _note(task, f"从断点继续（第 {(task.attempts or 0) + 1}/{allowed} 次）")
                    stage = CHECKPOINT_STAGE if _is_checkpoint(task) else RESUME_FLOW_STAGE
                    _requeue(session, task, now, stage=stage, message=f"{RESUME_FLOW_STAGE}（{task.worker_name or '未知进程'}）")
                    summary["continued"] += 1
                    continue

            # 4b. 不花钱的本机任务：重新排队（限次数，免得反复重启时无限循环）
            if (task.domain, task.task_type) in _FREE_REDO and (task.attempts or 0) < max(task.max_attempts or 1, 3):
                _note(task, "不花钱的本机任务，重新排队")
                _requeue(session, task, now, stage=FREE_REDO_STAGE, message=FREE_REDO_STAGE)
                summary["requeued"] += 1
                continue

            # 5. 其余：判失败，可重试
            _note(task, "判失败（用户可点重试，不自动重跑，免得重复花钱）")
            task.result = {**result, "interrupted_by_restart": True}
            _fail(session, task, now, error=INTERRUPTED_ERROR, stage=INTERRUPTED_STAGE)
            await _release_generating_asset(session, task)
            summary["failed"] += 1

    touched = {key: value for key, value in summary.items() if value}
    # p13：每次启动都写一行结论（以前没有被中断的任务时一个字都不写，看日志分不清「查过了没事」还是「根本没跑」）
    mode = "单进程（库里没结束的都算上一个进程留下的）" if single_process else f"多进程（只回收确定没人管的，本进程 {own_name}）"
    if touched:
        logger.warning("启动时回收上次进程留下的任务：%s（%s）", summary_text(summary), mode)
        for line in notes:
            logger.warning("  回收：%s", line)
        if sum(touched.values()) > len(notes):
            logger.warning("  ……另有 %s 条没逐条列出", sum(touched.values()) - len(notes))
    else:
        logger.info("启动时检查中断任务：没有需要回收的（%s）", mode)
    if skipped:
        logger.info("启动时检查中断任务：%s 条还在别的后端进程手里（租约没过期），没动", skipped)
    return summary
