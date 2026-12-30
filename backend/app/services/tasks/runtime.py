"""任务运行时：调度 / 执行 / 轮询三个循环 + 看门狗。

**为什么不用 Celery**：这个平台的任务量级（单机每秒几次）用进程内循环完全够，
省掉 broker、省掉一套部署。代价是要自己处理并发与多副本。

## 多进程安全（Linux 部署的核心）

单进程跑没问题；一旦 `uvicorn --workers 4`，四个进程各跑一套循环，同一个任务会被
执行四次。三处防线：

1. **领取任务走数据库行锁** —— `SELECT ... FOR UPDATE SKIP LOCKED`，
   同一行同一时刻只能被一个事务拿到，其他进程直接跳过。这是强保证。
2. **看门狗 / 孤儿回收 / 租约清理**是全站唯一的活，用 `pg_try_advisory_lock`
   选举：抢到锁的进程做，其他进程这一轮直接返回。
3. **进程角色开关** `TASK_RUNTIME_ENABLED` —— 想彻底隔离就让 web 进程关掉运行时，
   单独跑 `python -m app.worker`，一个进程专门执行任务。

三者叠加：即使运维把开关配错、起了 8 个 worker，也不会重复执行任务。
"""

import asyncio
import contextlib
import logging
from datetime import datetime, timedelta, timezone

from sqlalchemy import case, or_, select, text, update
from sqlalchemy.orm import load_only

from app.config import get_settings
from app.db import engine, session_scope
from app.models import ProjectAsset, TaskEvent, TaskRun, User
from app.services import desktop_gemini
from app.services.linked_models import as_user

# 续租周期数：连续这么多轮 stage / progress 都没变，就停止续租。
# lease=180s 时一轮 60s，即约 12 分钟无进展 → 停止续租 → 租约 180s + 宽限 30s 后回收。
_STALL_TICKS = 12
from app.services.tasks.context import (
    STATUS_AWAITING_POLL,
    STATUS_FAILED,
    STATUS_REQUEUE,
    STATUS_RUNNING,
    STATUS_SUCCEEDED,
    TaskContext,
    TaskOutcome,
)
from app.services.tasks.video_submission import MARKER, UNCERTAIN, submission_context
from app.services.tasks.registry import get_handler
from app.services.tasks.error_text import internal_error_text, is_db_busy

logger = logging.getLogger(__name__)

# advisory lock 的键，随便取一个不会撞的值（'SFM1'）
_MAINTENANCE_LOCK_KEY = 0x53464D31

# 轮询没有显式给间隔时的兜底
_DEFAULT_POLL_SEC = 8.0
# 取回视频可能需要数分钟，轮询期间应保留领取权。
_POLL_CLAIM_SEC = 360.0
# 任务失败后的重试退避
_RETRY_BACKOFF_SEC = 10.0
_EPISODE_CHECKPOINT_ATTEMPTS = 3
# p12：轮询阶段碰到数据库忙 / 网络抖动（不是上游真失败）时，不判死、隔一会儿再查，最多连续这么多次
_POLL_CRASH_LIMIT = 5
_POLL_CRASH_DELAY_SEC = 15.0
POLL_CRASH_STAGE = "暂时查不到结果（数据库或网络忙），稍后自动再查"
RESUME_COMFY_STAGE = "云机已收下这一段，继续收结果"


def transient_crash(exc: BaseException) -> bool:
    """执行器兜底时这个异常是不是「忙 / 抖一下」：数据库锁、连接池满、连接中途断、网络超时。"""
    try:
        if is_db_busy(exc):
            return True
    except Exception:  # noqa: BLE001
        pass
    seen = 0
    current: BaseException | None = exc
    while current is not None and seen < 5:
        name = type(current).__name__
        text = str(current).lower()
        if name in {"ConnectionDoesNotExistError", "InterfaceError", "ConnectionResetError",
                    "ConnectionAbortedError", "ConnectionRefusedError", "TimeoutError"}:
            return True
        if "connection was closed" in text or "server closed the connection" in text:
            return True
        current = current.__cause__ or current.__context__
        seen += 1
    try:
        from app.services.tasks.handlers._shared import is_transient_error

        return bool(is_transient_error(exc))
    except Exception:  # noqa: BLE001
        return False


def _comfy_resume_handle(task: TaskRun) -> str | None:
    """已提交到 ComfyUI、能凭 prompt_id / job_id 接着收结果的凭据（和 task_recovery 同一口径）。"""
    try:
        from app.services.task_recovery import _comfy_handle

        return _comfy_handle(task)
    except Exception:  # noqa: BLE001
        return None


def _resume_comfy_poll(session, task: TaskRun, handle: str, now: datetime, why: str) -> None:
    """云机已经收下的出片：改回 awaiting_poll 立刻查，不重提（重提会重复占云机、重复花钱）。"""
    task.status = "awaiting_poll"
    task.upstream_task_id = handle[:128]
    task.next_poll_at = now
    task.lease_expires_at = None
    task.error = None
    task.stage = RESUME_COMFY_STAGE
    session.add(TaskEvent(task_id=task.id, event="recovered", message=f"{why}，凭 {handle} 继续收结果"))


def _with_failure(task: TaskRun) -> None:
    """失败时把原因和下一步写进 task.result.failure（和 handlers/_shared.fail_outcome 同一结构）。"""
    try:
        from app.services.tasks.handlers._shared import failure_info

        result = task.result if isinstance(task.result, dict) else {}
        existing = result.get("failure")
        reason = str(task.error or "").strip()[:500]
        # handler 自己写好的（fail_outcome）原样保留；上一次失败留下的旧原因换成这次的
        if not isinstance(existing, dict) or str(existing.get("reason") or "").strip() != reason:
            task.result = {**result, "failure": failure_info(task.error)}
    except Exception:  # noqa: BLE001 - 记不上不影响失败本身
        logger.debug("写入失败原因失败", exc_info=True)


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _is_episode_checkpoint(task: TaskRun) -> bool:
    return (
        task.domain == "comic"
        and task.task_type == "auto_episode"
        and (task.result or {}).get("phase", "storyboard") in ("storyboard", "clips", "prompts")
    )


class TaskRuntime:
    """一个进程一套循环。用 start()/stop() 挂在 FastAPI lifespan 上。"""

    def __init__(self) -> None:
        self.name = get_settings().runtime_name
        self._loops: list[asyncio.Task] = []
        self._running: dict[str, asyncio.Task] = {}
        self._polling: dict[str, asyncio.Task] = {}
        self._stop = asyncio.Event()
        self._started = False
        # 统计，供后台任务中心展示
        self.stats: dict = {"started": 0, "succeeded": 0, "failed": 0, "polled": 0}

    # ================================================================ 生命周期
    async def start(self) -> None:
        settings = get_settings()
        if not settings.task_runtime_enabled:
            logger.info("任务运行时已关闭（TASK_RUNTIME_ENABLED=false），本进程只提供 HTTP")
            return
        if self._started:
            return
        self._started = True
        self._stop.clear()
        self.name = settings.runtime_name
        self._loops = [
            asyncio.create_task(self._scheduler_loop(), name="sf-scheduler"),
            asyncio.create_task(self._poller_loop(), name="sf-poller"),
            asyncio.create_task(self._watchdog_loop(), name="sf-watchdog"),
        ]
        logger.info(
            "任务运行时已启动 worker=%s 并发=%s 轮询并发=%s",
            self.name,
            settings.task_runtime_max_concurrency,
            settings.task_poll_max_concurrency,
        )

    async def stop(self) -> None:
        if not self._started:
            return
        self._started = False
        self._stop.set()
        for loop in self._loops:
            loop.cancel()
        for loop in self._loops:
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await loop
        self._loops.clear()
        inflight_ids = [*self._running, *self._polling]
        inflight = [*self._running.values(), *self._polling.values()]
        for t in inflight:
            t.cancel()
        if inflight:
            await asyncio.gather(*inflight, return_exceptions=True)
        if inflight_ids:
            try:
                await self._recover_orphans(get_settings(), stopped_task_ids=inflight_ids)
            except Exception:  # noqa: BLE001 - 未写回时由租约回收接手
                logger.exception("停止时无法归还分镜任务租约")
        self._running.clear()
        self._polling.clear()
        logger.info("任务运行时已停止 worker=%s", self.name)

    # ================================================================ 调度 + 执行
    async def _scheduler_loop(self) -> None:
        """领取 pending 任务并并发执行。"""
        settings = get_settings()
        while not self._stop.is_set():
            try:
                free = settings.task_runtime_max_concurrency - len(self._running)
                # 额外名额只给明确指定了内置 Gemini 的任务，其他模型仍遵守原并发数。
                gemini_only = free <= 0 and desktop_gemini.installed(settings)
                if gemini_only:
                    free = desktop_gemini.slots.limit - len(self._running)
                if free <= 0:
                    await self._sleep(0.5)
                    continue
                claimed = await self._claim_pending(free, gemini_only=gemini_only)
                if not claimed:
                    await self._sleep(1.0)
                    continue
                for task_id in claimed:
                    t = asyncio.create_task(self._execute(task_id), name=f"sf-run-{task_id[:8]}")
                    self._running[task_id] = t
                    t.add_done_callback(lambda _t, tid=task_id: self._running.pop(tid, None))
            except asyncio.CancelledError:
                raise
            except Exception:  # noqa: BLE001
                logger.exception("调度循环异常，1s 后继续")
                await self._sleep(1.0)

    async def _claim_pending(self, limit: int, *, gemini_only: bool = False) -> list[str]:
        """原子领取。SKIP LOCKED 是这里的关键 —— 多进程不会抢到同一条。"""
        if limit <= 0:
            return []
        settings = get_settings()
        now = _now()
        async with session_scope() as session:
            stmt = (
                select(TaskRun)
                # _execute 会重新加载完整任务，领取时只读调度字段。
                .options(load_only(TaskRun.id, TaskRun.attempts, TaskRun.started_at, TaskRun.error))
                .where(
                    TaskRun.status == "pending",
                    or_(TaskRun.next_poll_at.is_(None), TaskRun.next_poll_at <= now),
                )
                .order_by(
                    # 优先级：轻量快速任务（人物检查/衔接核验）> comfyui > 其他
                    # character_check/junction_verify 运行不到 1 秒，不应因为槽被耗时任务占着而等 15-21 秒
                    case(
                        (TaskRun.task_type.in_(("character_check", "junction_verify")), 0),
                        (TaskRun.domain == "comfyui", 1),
                        else_=2,
                    ),
                    TaskRun.created_at.asc(),
                )
                .limit(limit)
                .with_for_update(skip_locked=True)
            )
            if gemini_only:
                stmt = stmt.where(
                    TaskRun.payload["model_str"].as_string().in_((desktop_gemini.IMAGE, desktop_gemini.TEXT)),
                    TaskRun.domain.in_(("comic", "image", "text", "chat")),
                    TaskRun.task_type.not_in(("render_episode", "render_fragment")),
                )
            if self._running:
                stmt = stmt.where(TaskRun.id.not_in(self._running))
            rows = (await session.execute(stmt)).scalars().all()
            ids: list[str] = []
            for task in rows:
                if session.get_bind().dialect.name == "sqlite":
                    # SQLite ignores FOR UPDATE. Only the worker that wins this write may execute.
                    claimed = await session.execute(
                        update(TaskRun).where(TaskRun.id == task.id, TaskRun.status == "pending")
                        .values(status="leased").execution_options(synchronize_session=False)
                    )
                    if not claimed.rowcount:
                        continue
                task.status = "leased"
                task.worker_name = self.name
                task.attempts = (task.attempts or 0) + 1
                task.lease_expires_at = now + timedelta(seconds=settings.task_lease_sec)
                task.heartbeat_at = now
                # p12：编排类任务（整集 / 片段出片）每 2 秒一轮 requeue，以前每轮都记一条「已领取」，
                # 一次出片能攒几千条事件。只在第一次领取、失败后重试时记。
                if task.started_at is None or task.error:
                    session.add(TaskEvent(task_id=task.id, event="leased", message=f"已领取（第 {task.attempts} 次）"))
                ids.append(task.id)
            return ids

    async def _execute(self, task_id: str) -> None:
        """执行一次 handler.run()。

        注意：整个 run() 期间持有数据库会话。这是有意的 —— handler 需要在同一个
        事务里写素材/消息。代价是峰值会话数 ≈ 并发数，所以 `db_pool_size` 要
        ≥ `task_runtime_max_concurrency`。

        「已开始」这一步会**单独提交**（见下方 commit 注释）：handler 可能长时间
        阻塞（一次 LLM 调用动辄几分钟），若不提交，别的连接在 READ COMMITTED 下
        直到 handler 结束都只能看到 leased，前端就会一直显示「已领取 0%」像卡死。
        """
        settings = get_settings()
        attempt = None
        try:
            async with session_scope() as session:
                task = await session.get(TaskRun, task_id)
                if task is None or task.status != "leased" or task.worker_name != self.name:
                    return  # 被别人接管或已取消
                attempt = task.attempts
                user = await session.get(User, task.user_id)
                handler = get_handler(task.domain, task.task_type)
                if handler is None or user is None:
                    task.status = "failed"
                    task.error = "任务处理器缺失或用户不存在"
                    task.finished_at = _now()
                    return

                first_start = task.started_at is None or bool(task.error)
                task.status = "running"
                task.error = None
                task.started_at = task.started_at or _now()
                task.heartbeat_at = _now()
                task.lease_expires_at = _now() + timedelta(seconds=settings.task_lease_sec)
                if first_start:  # p12：requeue 回来的续跑轮次不再重复记「开始执行」
                    session.add(TaskEvent(task_id=task.id, event="started", message="开始执行"))
                await session.flush()
                # 立刻提交「已开始」，让外部读到的状态从 leased 变成 running。
                # handler 的写入与其最终状态仍在后面同一个事务里，原子性不变。
                await session.commit()

                self.stats["started"] += 1
                ctx = TaskContext(session=session, task=task, user=user)
                # run() 可能几分钟（LLM / 出图）。期间定期续租（独立会话，不能碰 run 那个）：
                # 不续的话进程一挂，这条任务要等整段租约过期才被回收 —— 看着就是卡死。
                renewer = asyncio.create_task(self._renew_lease(task_id))
                token = submission_context.set(ctx)
                try:
                    with as_user(user.id if user.is_active else None):
                        outcome = await handler.run(ctx)
                    if ctx.video_submission_pending:
                        if outcome.status == STATUS_AWAITING_POLL and outcome.upstream_task_id:
                            task.result = {k: v for k, v in (task.result or {}).items() if k != MARKER}
                        else:
                            task.result = {**(task.result or {}), MARKER: task.id}
                            outcome = TaskOutcome.fail(UNCERTAIN, stage="提交结果待确认", retryable=False)
                finally:
                    submission_context.reset(token)
                    renewer.cancel()
                    with contextlib.suppress(asyncio.CancelledError):
                        await renewer
                await self._apply_if_active(session, task, outcome, phase="run")
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001 —— handler 内部应自行兜底，这里是最后防线
            logger.exception("任务执行崩溃 id=%s", task_id)
            await self._mark_crashed(task_id, exc, phase="run", attempt=attempt)

    def abort(self, task_id: str) -> bool:
        """中断本进程里正在执行的这条任务（用户取消时调用）。

        只翻数据库状态是不够的：执行协程还 parked 在在途请求上，socket 不会关、
        上游那条任务照跑，重试还会再开一条。2026-10-17 实测取消之后留下两条
        指向云云的连接，一直是 ESTABLISHED。

        `_execute` 碰到 CancelledError 只 raise、不写库，所以这里 cancel 不会把
        cancel_task 刚写好的 canceled 状态覆写掉。
        """
        canceled = False
        for tasks in (self._running, self._polling):
            t = tasks.get(task_id)
            if t is not None and not t.done():
                t.cancel()
                canceled = True
        if canceled:
            logger.info("已中断在途执行或轮询 id=%s", task_id)
        return canceled

    # ================================================================ 轮询
    async def _poller_loop(self) -> None:
        """Selector 风格：一次性取出所有到期的 awaiting_poll 任务，并发查一遍。"""
        settings = get_settings()
        while not self._stop.is_set():
            try:
                free = settings.task_poll_max_concurrency - len(self._polling)
                if free <= 0:
                    await self._sleep(0.5)
                    continue
                ids = await self._claim_due_polls(free)
                if not ids:
                    await self._sleep(1.0)
                    continue
                self.stats["polled"] += len(ids)
                for task_id in ids:
                    t = asyncio.create_task(
                        self._poll_one(task_id), name=f"sf-poll-{task_id[:8]}"
                    )
                    self._polling[task_id] = t
                    t.add_done_callback(
                        lambda _t, tid=task_id: self._polling.pop(tid, None)
                    )
            except asyncio.CancelledError:
                raise
            except Exception:  # noqa: BLE001
                logger.exception("轮询循环异常，1s 后继续")
                await self._sleep(1.0)

    async def _claim_due_polls(self, limit: int) -> list[str]:
        """把到期的等待任务「占位」—— 推进 next_poll_at，避免其他进程重复查。"""
        now = _now()
        claim_until = now + timedelta(seconds=_POLL_CLAIM_SEC)
        due = (TaskRun.status == "awaiting_poll", TaskRun.next_poll_at <= now)
        async with session_scope() as session:
            stmt = (
                select(TaskRun)
                .options(load_only(TaskRun.id))
                .where(*due)
                .order_by(TaskRun.next_poll_at.asc())
                .limit(limit)
                .with_for_update(skip_locked=True)
            )
            if self._polling:
                stmt = stmt.where(TaskRun.id.not_in(self._polling))
            rows = (await session.execute(stmt)).scalars().all()
            ids = [task.id for task in rows]
            if ids and session.get_bind().dialect.name == "sqlite":
                # SQLite 忽略 FOR UPDATE，写入时再核对到期条件，只轮询抢到的任务。
                claimed = await session.execute(
                    update(TaskRun).where(TaskRun.id.in_(ids), *due)
                    .values(next_poll_at=claim_until, worker_name=self.name)
                    .returning(TaskRun.id).execution_options(synchronize_session=False)
                )
                won = set(claimed.scalars())
                return [task_id for task_id in ids if task_id in won]
            for task in rows:
                task.next_poll_at = claim_until
                task.worker_name = self.name
            return ids

    async def _poll_one(self, task_id: str) -> None:
        settings = get_settings()
        try:
            async with session_scope() as session:
                task = await session.get(TaskRun, task_id)
                if task is None or task.status != "awaiting_poll" or task.worker_name != self.name:
                    return
                user = await session.get(User, task.user_id)
                handler = get_handler(task.domain, task.task_type)
                if handler is None or user is None:
                    return
                task.poll_count = (task.poll_count or 0) + 1
                task.heartbeat_at = _now()
                task.lease_expires_at = _now() + timedelta(seconds=settings.task_lease_sec)
                ctx = TaskContext(session=session, task=task, user=user)
                with as_user(user.id if user.is_active else None):
                    outcome = await handler.poll(ctx)
                await self._apply_if_active(session, task, outcome, phase="poll")
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001
            logger.exception("任务轮询崩溃 id=%s", task_id)
            await self._mark_crashed(task_id, exc, phase="poll")

    # ================================================================ 状态落库
    async def _apply_if_active(
        self, session, task: TaskRun, outcome: TaskOutcome, *, phase: str
    ) -> bool:
        """落库前锁住任务行，避免覆盖用户刚提交的取消。"""
        stmt = select(TaskRun.status).where(TaskRun.id == task.id, TaskRun.worker_name == self.name)
        if phase == "run":
            stmt = stmt.where(TaskRun.attempts == task.attempts)
        status = await session.scalar(stmt.with_for_update())
        if status != ("running" if phase == "run" else "awaiting_poll"):
            await session.rollback()
            logger.info("任务已取消或由其他轮次接管，丢弃本轮写回 id=%s phase=%s", task.id, phase)
            return False
        await self._apply(session, task, outcome, phase=phase)
        return True
    async def _apply(self, session, task: TaskRun, outcome: TaskOutcome, *, phase: str) -> None:
        """把 handler 的返回写回任务状态机。"""
        # 失败（含失败后自动重试）保留最后的进度：TaskOutcome.fail 默认带 progress=100，
        # 照写的话失败任务会显示成「100%」。中途进度可能由 ProgressTicker 另开会话写过，
        # 这里不碰 progress，库里那份就是失败前最后的真实值。
        prev_stage, prev_upstream = task.stage, task.upstream_task_id
        if phase == "poll" and isinstance(task.result, dict) and task.result.get("poll_crashes"):
            task.result = {k: v for k, v in task.result.items() if k != "poll_crashes"}  # 这次查成了，计数清零
        if outcome.status != STATUS_FAILED:
            task.progress = max(0, min(100, int(outcome.progress)))
        if outcome.stage:
            # stage 列是 varchar(128)：质检类提示会把模型写的长句子拼进来，
            # 超长时整条 UPDATE 报错、任务被判「执行器异常」而死（实测 2026-10-13
            # 片段 3 画面质检未过那条 200+ 字，直接崩掉整个集渲染任务）。
            task.stage = outcome.stage[:128]
        if outcome.upstream_task_id:
            task.upstream_task_id = outcome.upstream_task_id
        if outcome.asset_ids:
            merged = list(dict.fromkeys([*(task.asset_ids or []), *outcome.asset_ids]))
            task.asset_ids = merged

        status = outcome.status

        if status == STATUS_SUCCEEDED:
            task.status = "succeeded"
            task.finished_at = _now()
            task.error = None
            if outcome.result is not None:
                task.result = outcome.result
            task.lease_expires_at = None
            self.stats["succeeded"] += 1
            session.add(TaskEvent(task_id=task.id, event="succeeded", message=task.stage or "完成"))
            return

        if status == STATUS_FAILED:
            if (
                phase == "run"
                and outcome.retryable is not False
                and (task.attempts or 0) < (task.max_attempts or 1)
            ):
                task.status = "pending"
                if task.task_type == "analyze_script":
                    task.stage = "本次分析未完成，等待自动重试"
                task.next_poll_at = _now() + timedelta(seconds=_RETRY_BACKOFF_SEC * (task.attempts or 1))
                task.error = outcome.error
                session.add(
                    TaskEvent(
                        task_id=task.id,
                        event="retry",
                        message=f"第 {task.attempts} 次失败，稍后重试：{outcome.error}",
                    )
                )
                return
            task.status = "failed"
            task.error = outcome.error or "任务失败"
            task.finished_at = _now()
            task.lease_expires_at = None
            _with_failure(task)  # p12：没走 fail_outcome 的失败也带上「原因 + 下一步」（已有的不覆盖）
            self.stats["failed"] += 1
            session.add(TaskEvent(task_id=task.id, event="failed", message=task.error))
            return

        if status == STATUS_AWAITING_POLL:
            task.status = "awaiting_poll"
            interval = outcome.poll_after_sec or _DEFAULT_POLL_SEC
            task.next_poll_at = _now() + timedelta(seconds=interval)
            task.lease_expires_at = None
            # p12：编排任务轮询时每 2 秒返回一次 awaiting，以前每次都记一条「已提交上游」。
            # 只在真正提交（run 阶段）或换了上游任务时记。
            if phase == "run" or task.upstream_task_id != prev_upstream:
                session.add(TaskEvent(task_id=task.id, event="submitted", message=task.stage or "已提交上游"))
            return

        # ---- 还需要再来一轮 ----
        if phase == "run" or status == STATUS_REQUEUE:
            # run 阶段返回 running/requeued，或 poll 阶段明确要求 requeue：
            # 都表示「这一小步做完了，回去跑下一步」
            task.status = "pending"
            # 限流退避：outcome 明确要求等一会儿（retry_later）就按它延后，其余立即重排
            task.next_poll_at = _now() + timedelta(
                seconds=max(0.0, outcome.retry_after_sec or 0.0)
            )
            task.lease_expires_at = None
            # requeue 是「这一小步做完了」，不是失败：把领取时 +1 的次数还回去。
            # 不还的话，长流程（分块通读 / 逐集写剧本 / 逐镜出片）走十几轮就把
            # max_attempts 用光，之后 worker 一断就被孤儿回收判死
            # （实测「通读原文 5/10 块」时进程中断，任务直接 failed）。
            task.attempts = max(0, (task.attempts or 1) - 1)
            if task.domain == "comic" and task.task_type == "auto_episode" and outcome.retry_after_sec is None:
                task.attempts = 0
            if task.stage != prev_stage:  # p12：阶段文字没变的续跑轮次不再记事件
                session.add(TaskEvent(task_id=task.id, event="progress", message=task.stage or "继续处理"))
            return

        # poll 阶段返回 running：上游还没好，继续等
        task.status = "awaiting_poll"
        task.next_poll_at = _now() + timedelta(seconds=outcome.poll_after_sec or _DEFAULT_POLL_SEC)
        task.lease_expires_at = None

    async def _mark_crashed(
        self, task_id: str, exc: Exception, *, phase: str | None = None, attempt: int | None = None,
    ) -> None:
        try:
            async with session_scope() as session:
                task = (
                    await session.get(TaskRun, task_id, with_for_update=True)
                    if phase else await session.get(TaskRun, task_id)
                )
                if task is None or task.status in ("succeeded", "failed", "canceled"):
                    return
                if phase and task.worker_name != self.name:
                    return
                if phase == "run" and (task.status not in ("leased", "running") or task.attempts != attempt):
                    return
                if phase == "poll" and task.status != "awaiting_poll":
                    return
                if phase == "poll" and transient_crash(exc):
                    # p12：轮询只是「去问一下结果」，问的时候数据库忙 / 网络断一下不该把整条任务判死
                    # （云机那边照常在出，判死后结果就丢了，重试还要再花一次钱）。
                    result = dict(task.result or {})
                    crashes = int(result.get("poll_crashes") or 0) + 1
                    if crashes <= _POLL_CRASH_LIMIT:
                        result["poll_crashes"] = crashes
                        task.result = result
                        task.next_poll_at = _now() + timedelta(seconds=_POLL_CRASH_DELAY_SEC * crashes)
                        task.stage = POLL_CRASH_STAGE
                        logger.warning("任务 %s 轮询时数据库或网络忙（第 %d 次），稍后再查：%s: %s",
                                       task_id, crashes, type(exc).__name__, exc)
                        return
                if phase == "run" and not (task.result or {}).get(MARKER):
                    handle = _comfy_resume_handle(task)
                    if handle:
                        logger.warning("任务 %s 提交云机后写回出错，改为继续收结果：%s: %s",
                                       task_id, type(exc).__name__, exc)
                        _resume_comfy_poll(session, task, handle, _now(), "提交后写回出错")
                        return
                task.status = "failed"
                logger.warning("任务 %s 执行器异常：%s: %s", task_id, type(exc).__name__, exc)
                if (task.result or {}).get(MARKER):
                    task.stage = "提交结果待确认"
                    task.error = UNCERTAIN
                else:
                    task.error = internal_error_text(exc, prefix="任务中断")[:500]
                task.finished_at = _now()
                task.lease_expires_at = None
                if task.domain == "comic" and task.task_type == "extract_assets":
                    asset_id = (task.result or {}).get("project_asset_id")
                    asset = await session.get(ProjectAsset, asset_id) if asset_id else None
                    if asset is not None and asset.status == "generating":
                        asset.status = "failed"
                _with_failure(task)
                session.add(TaskEvent(task_id=task.id, event="failed", message=task.error))
                self.stats["failed"] += 1
        except Exception:  # noqa: BLE001
            logger.exception("写回崩溃状态也失败了 id=%s", task_id)

    # ================================================================ 看门狗
    async def _watchdog_loop(self) -> None:
        """租约过期回收 + 卡死清理。全站唯一，靠 advisory lock 选举。"""
        settings = get_settings()
        while not self._stop.is_set():
            await self._sleep(settings.task_watchdog_interval_sec)
            if self._stop.is_set():
                break
            if not settings.task_maintenance_enabled:
                continue
            try:
                await self._run_maintenance(settings)
            except asyncio.CancelledError:
                raise
            except Exception:  # noqa: BLE001
                logger.exception("看门狗异常")

    async def _run_maintenance(self, settings) -> None:
        """只有抢到 advisory lock 的进程才执行。"""
        if engine.dialect.name != "postgresql":
            # 桌面版是单进程 + SQLite，不存在多 worker 竞争，直接执行维护。
            await self._recover_orphans(settings)
            return
        async with engine.connect() as conn:
            got = (
                await conn.execute(
                    text("SELECT pg_try_advisory_lock(:k)"), {"k": _MAINTENANCE_LOCK_KEY}
                )
            ).scalar()
            if not got:
                return
            try:
                await self._recover_orphans(settings)
            finally:
                with contextlib.suppress(Exception):
                    await conn.execute(
                        text("SELECT pg_advisory_unlock(:k)"), {"k": _MAINTENANCE_LOCK_KEY}
                    )

    async def _renew_lease(self, task_id: str) -> None:
        """run() 期间定期续租。

        进程真挂了就不会再续，租约一到期就由 _recover_orphans 回收重排 —— 这就是
        「快速发现卡死」的机制，所以 task_lease_sec 不用再迁就最长单次执行。
        """
        lease = get_settings().task_lease_sec
        # 无进展保护：handler 卡住但**进程还活着**时，租约会一直被续下去，
        # 于是 _recover_orphans 永远不触发（2026-10-17 实测两条 render_episode
        # 各挂着不动半小时，状态一直 running、无上游请求、也不失败）。
        last: tuple[int, str] | None = None
        stalled = 0
        while True:
            await asyncio.sleep(max(10, lease // 3))
            try:
                async with session_scope() as session:
                    task = await session.get(TaskRun, task_id)
                    if task is None or task.worker_name != self.name:
                        return
                    if task.status not in ("leased", "running"):
                        return
                    now = _now()
                    current = (int(task.progress or 0), str(task.stage or ""))
                    if last is None or current != last:
                        last, stalled = current, 0
                    else:
                        stalled += 1
                    if stalled >= _STALL_TICKS:
                        logger.warning(
                            "任务连续 %d 个周期无进展，停止续租等回收 id=%s stage=%s",
                            stalled, task_id, current[1],
                        )
                        return
                    task.lease_expires_at = now + timedelta(seconds=lease)
                    task.heartbeat_at = now
            except Exception:  # noqa: BLE001
                logger.exception("续租失败 id=%s", task_id)


    async def _recover_orphans(self, settings, *, stopped_task_ids: list[str] | None = None) -> None:
        """租约过期说明执行进程挂了（重启 / 被 kill）—— 回收重排或判失败。"""
        now = _now()
        grace = timedelta(seconds=settings.task_recover_grace_sec)
        async with session_scope() as session:
            stmt = select(TaskRun)
            if stopped_task_ids is None:
                stmt = stmt.where(
                    TaskRun.status.in_(("leased", "running")),
                    TaskRun.lease_expires_at.is_not(None),
                    TaskRun.lease_expires_at < now - grace,
                )
            else:
                stmt = stmt.where(
                    TaskRun.status.in_(("leased", "running", "awaiting_poll")),
                    TaskRun.id.in_(stopped_task_ids), TaskRun.worker_name == self.name,
                )
            stmt = stmt.limit(50).with_for_update(skip_locked=True)
            rows = (await session.execute(stmt)).scalars().all()
            for task in rows:
                if task.status == "awaiting_poll":
                    task.next_poll_at = now
                    task.lease_expires_at = None
                    continue
                if (task.result or {}).get(MARKER):
                    task.status = "failed"
                    task.stage = "提交结果待确认"
                    task.error = UNCERTAIN
                    task.finished_at = now
                    task.lease_expires_at = None
                    session.add(TaskEvent(task_id=task.id, event="failed", message=UNCERTAIN))
                    continue
                handle = _comfy_resume_handle(task)
                if handle:
                    # p12：云机已收下的出片，租约过期 / 停机时不重排（会重新提交）也不判失败（结果会丢）
                    _resume_comfy_poll(session, task, handle, now, "执行进程中断")
                    continue
                checkpoint = _is_episode_checkpoint(task)
                if stopped_task_ids is not None and not checkpoint:
                    continue
                attempts_allowed = max(task.max_attempts or 1, _EPISODE_CHECKPOINT_ATTEMPTS if checkpoint else 1)
                if (task.attempts or 0) < attempts_allowed:
                    task.status = "pending"
                    task.next_poll_at = now
                    task.lease_expires_at = None
                    if checkpoint:
                        task.stage = "从已保存的分镜进度继续"
                    session.add(
                        TaskEvent(
                            task_id=task.id,
                            event="recovered",
                            message=f"租约过期，回收重排（{task.worker_name}）",
                        )
                    )
                else:
                    task.status = "failed"
                    task.error = "执行进程中断（后端重启或卡住），这一步没做完。可以点「重试」"
                    task.finished_at = now
                    task.lease_expires_at = None
                    _with_failure(task)
                    session.add(TaskEvent(task_id=task.id, event="failed", message=task.error))
            if rows:
                logger.warning("孤儿回收 %d 条", len(rows))

    # ================================================================ 工具
    async def _sleep(self, seconds: float) -> None:
        """可被 stop() 立刻打断的 sleep。"""
        with contextlib.suppress(asyncio.TimeoutError):
            await asyncio.wait_for(self._stop.wait(), timeout=seconds)

    def describe(self) -> dict:
        return {
            "worker": self.name,
            "running": len(self._running),
            "stats": dict(self.stats),
        }


runtime = TaskRuntime()


async def start_runtime() -> None:
    await runtime.start()


async def stop_runtime() -> None:
    await runtime.stop()
