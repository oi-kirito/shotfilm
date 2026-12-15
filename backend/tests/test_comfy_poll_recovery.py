from types import SimpleNamespace

import httpx
import pytest

from app.services.tasks.context import TaskContext
from app.services.tasks.handlers.comfyui import ComfyGenerate


@pytest.mark.asyncio
async def test_network_timeout_keeps_the_existing_remote_job_polling(monkeypatch):
    task = SimpleNamespace(progress=15, result={'mode': 'remote', 'prompt_id': 'existing-prompt'})

    async def timeout(self, ctx):
        raise httpx.ReadTimeout('temporary network timeout')

    monkeypatch.setattr(ComfyGenerate, '_poll_remote', timeout)
    outcome = await ComfyGenerate().poll(TaskContext(session=None, task=task, user=None))
    assert outcome.status == 'running'
    assert outcome.progress == 15
    assert outcome.poll_after_sec == 3
    assert task.result['prompt_id'] == 'existing-prompt'


@pytest.mark.asyncio
@pytest.mark.parametrize('queued', [False, True])
async def test_missing_history_checks_queue_before_declaring_job_lost(monkeypatch, queued):
    from app.services.tasks.context import HandlerError
    task = SimpleNamespace(progress=15, result={'base_url': 'https://comfy', 'prompt_id': 'job'})
    responses = []

    class Client:
        async def __aenter__(self): return self
        async def __aexit__(self, *_args): pass
        async def get(self, url):
            responses.append(url)
            data = ({'queue_running': [[0, 'job']] if queued else [], 'queue_pending': []}
                    if url.endswith('/queue') else {})
            return httpx.Response(200, json=data, request=httpx.Request('GET', url))

    monkeypatch.setattr('app.services.tasks.handlers.comfyui.httpx.AsyncClient', lambda **_kwargs: Client())
    ctx = TaskContext(None, task, None)
    for _ in range(2):
        await ComfyGenerate()._poll_remote(ctx)
    if queued:
        await ComfyGenerate()._poll_remote(ctx)
        assert task.result['remote_missing_polls'] == 0
    else:
        with pytest.raises(HandlerError, match='可能被取消'):
            await ComfyGenerate()._poll_remote(ctx)
        assert responses[-1].endswith('/history/job')
