from types import SimpleNamespace

import pytest

from app.services.tasks import service as task_service
from app.services import comfyui as comfy_service


@pytest.mark.asyncio
async def test_cancel_task_keeps_last_progress_and_marks_stage(monkeypatch) -> None:
    task = SimpleNamespace(
        id="task-1",
        user_id="user-1",
        status="awaiting_poll",
        progress=28,
        stage="正在渲染画面… 10%",
        finished_at=None,
    )
    events = []

    async def get_task(_session, _user_id, _task_id):
        return task

    class Session:
        def add(self, value):
            events.append(value)

        async def flush(self):
            return None

    monkeypatch.setattr(task_service, "get_task", get_task)

    result = await task_service.cancel_task(
        Session(),
        SimpleNamespace(id="user-1"),
        "task-1",
    )

    assert result is task
    assert task.status == "canceled"
    assert task.progress == 28
    assert task.stage == "已取消"
    assert events[0].event == "canceled"


@pytest.mark.asyncio
async def test_cancel_task_propagates_remote_comfy_prompt(monkeypatch) -> None:
    task = SimpleNamespace(
        id="task-1",
        user_id="user-1",
        domain="comfyui",
        task_type="generate",
        status="awaiting_poll",
        progress=15,
        stage="远程 ComfyUI 正在生成",
        result={
            "mode": "remote",
            "base_url": "http://comfy",
            "prompt_id": "prompt-1",
        },
        finished_at=None,
    )

    async def get_task(_session, _user_id, _task_id):
        return task

    cancelled = []

    async def cancel_remote_prompt(base_url, prompt_id):
        cancelled.append((base_url, prompt_id))

    class Session:
        def add(self, value):
            return None

        async def flush(self):
            return None

    monkeypatch.setattr(task_service, "get_task", get_task)
    monkeypatch.setattr(comfy_service, "cancel_remote_prompt", cancel_remote_prompt)

    await task_service.cancel_task(
        Session(),
        SimpleNamespace(id="user-1"),
        "task-1",
    )

    assert cancelled == [("http://comfy", "prompt-1")]
