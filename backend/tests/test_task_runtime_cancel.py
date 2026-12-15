"""取消链路：执行和轮询都必须能被打断，且取消状态不能被写回覆盖。"""

import asyncio
from contextlib import asynccontextmanager
from types import SimpleNamespace

import pytest

from app.services.tasks import runtime as runtime_module
from app.services.tasks.context import TaskOutcome
from app.services.tasks.runtime import TaskRuntime


def test_abort_cancels_running_and_polling_tasks():
    async def scenario():
        runtime = TaskRuntime()
        running = asyncio.create_task(asyncio.sleep(60))
        polling = asyncio.create_task(asyncio.sleep(60))
        runtime._running["task-1"] = running
        runtime._polling["task-1"] = polling

        assert runtime.abort("task-1") is True
        results = await asyncio.gather(running, polling, return_exceptions=True)
        assert all(isinstance(result, asyncio.CancelledError) for result in results)

    asyncio.run(scenario())


def test_apply_if_active_discards_a_canceled_task_before_writeback():
    class CanceledSession:
        rolled_back = False

        async def scalar(self, _statement):
            return "canceled"

        async def rollback(self):
            self.rolled_back = True

    async def scenario():
        runtime = TaskRuntime()
        session = CanceledSession()
        called = False

        async def unexpected_apply(*_args, **_kwargs):
            nonlocal called
            called = True

        runtime._apply = unexpected_apply
        applied = await runtime._apply_if_active(
            session,
            SimpleNamespace(id="task-1"),
            TaskOutcome.done(),
            phase="poll",
        )
        return session, called, applied

    session, called, applied = asyncio.run(scenario())
    assert session.rolled_back is True
    assert called is False
    assert applied is False


@pytest.mark.asyncio
async def test_shutdown_resumes_episode_checkpoint_and_preserves_upstream_id(monkeypatch):
    runtime = TaskRuntime()
    checkpoint = SimpleNamespace(
        id="episode", domain="comic", task_type="auto_episode", status="running",
        attempts=1, max_attempts=1, result={"phase": "prompts", "prompt_done_ids": ["done"]},
        worker_name=runtime.name,
    )
    polling = SimpleNamespace(id="poll", status="awaiting_poll", upstream_task_id="existing-job")
    submitting = SimpleNamespace(
        id="submit", domain="comic", task_type="render_episode", status="running",
        result={}, attempts=1, max_attempts=1,
    )
    rows = [checkpoint, polling, submitting]

    class Session:
        async def execute(self, _statement):
            return SimpleNamespace(scalars=lambda: SimpleNamespace(all=lambda: rows))

        def add(self, _event):
            pass

    @asynccontextmanager
    async def session_scope():
        yield Session()

    monkeypatch.setattr(runtime_module, "session_scope", session_scope)
    runtime._started = True
    runtime._running = {task.id: asyncio.create_task(asyncio.sleep(60)) for task in (checkpoint, submitting)}
    runtime._polling = {polling.id: asyncio.create_task(asyncio.sleep(60))}
    await runtime.stop()

    assert checkpoint.status == "pending"
    assert checkpoint.result["prompt_done_ids"] == ["done"]
    assert polling.status == "awaiting_poll"
    assert polling.upstream_task_id == "existing-job"
    assert polling.next_poll_at <= runtime_module._now()
    assert submitting.status == "running"


@pytest.mark.asyncio
async def test_slow_poll_does_not_hold_other_available_slots(monkeypatch):
    runtime = TaskRuntime()
    slow_started = asyncio.Event()
    fast_finished = asyncio.Event()
    batches = iter([["slow"], ["fast"]])

    async def claim(limit):
        assert limit >= 1
        return next(batches, [])

    async def poll(task_id):
        if task_id == "slow":
            slow_started.set()
            await asyncio.Future()
        else:
            assert slow_started.is_set()
            fast_finished.set()

    monkeypatch.setattr(runtime, "_claim_due_polls", claim)
    monkeypatch.setattr(runtime, "_poll_one", poll)
    monkeypatch.setattr(runtime_module, "get_settings", lambda: SimpleNamespace(task_poll_max_concurrency=2))
    loop = asyncio.create_task(runtime._poller_loop())
    try:
        await asyncio.wait_for(fast_finished.wait(), timeout=1)
    finally:
        tasks = [loop, *runtime._polling.values()]
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
