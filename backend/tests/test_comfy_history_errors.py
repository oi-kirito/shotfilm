from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest

from app.services.tasks.context import HandlerError, TaskContext
from app.services.tasks.handlers import comic, comfyui
from app.services.tasks.handlers.comfyui import ComfyGenerate, _result_media


def test_swap_result_skips_mask_preview_and_reads_final_video():
    final = {"filename": "swap.mp4", "type": "output"}
    outputs = {"54": {"images": [{"filename": "mask.png"}]},
               "67": {"videos": [final]}}
    assert _result_media(outputs, None, "video") == final
    assert _result_media(outputs, "67", "video") == final
    assert _result_media(outputs, "67", "image") is None
    assert _result_media(outputs, "missing", "video") is None


def test_video_result_waits_instead_of_returning_a_mask_image():
    assert _result_media({"54": {"images": [{"filename": "mask.png"}]}}, None, "video") is None


class _Response:
    def __init__(self, data):
        self._data = data

    def raise_for_status(self):
        return None

    def json(self):
        return self._data


class _Client:
    def __init__(self, data):
        self._data = data

    async def __aenter__(self):
        return self

    async def __aexit__(self, exc_type, exc, traceback):
        return None

    async def get(self, _url, **_kwargs):
        return _Response(self._data)


@pytest.mark.asyncio
async def test_remote_history_error_fails_instead_of_waiting_for_output(monkeypatch):
    history = {
        "prompt-1": {
            "status": {
                "status_str": "error",
                "messages": [
                    ["execution_error", {"exception_message": "tcc.exe failed"}]
                ],
            },
            "outputs": {},
        }
    }
    task = type(
        "Task",
        (),
        {
            "result": {
                "mode": "remote",
                "base_url": "http://comfy",
                "prompt_id": "prompt-1",
                "output_node_id": "285",
            },
            "progress": 15,
        },
    )()

    monkeypatch.setattr(
        "app.services.tasks.handlers.comfyui.httpx.AsyncClient",
        lambda *args, **kwargs: _Client(history),
    )

    with pytest.raises(HandlerError, match="tcc.exe failed"):
        await ComfyGenerate()._poll_remote(TaskContext(session=None, task=task, user=None))


@pytest.mark.asyncio
async def test_remote_poll_wrapper_marks_task_failed(monkeypatch):
    task = type(
        "Task",
        (),
        {
            "result": {"mode": "remote"},
            "progress": 15,
        },
    )()

    async def fail_poll(_self, _ctx):
        raise HandlerError("ComfyUI 执行失败：tcc.exe failed")

    monkeypatch.setattr(ComfyGenerate, "_poll_remote", fail_poll)

    outcome = await ComfyGenerate().poll(
        TaskContext(session=None, task=task, user=None)
    )

    assert outcome.status == "failed"
    assert "tcc.exe failed" in outcome.error


@pytest.mark.asyncio
@pytest.mark.parametrize("late", [False, True])
@pytest.mark.parametrize("file_missing", [False, True])
async def test_finished_video_waits_for_output_without_resubmission(monkeypatch, late, file_missing):
    task = SimpleNamespace(progress=80, payload={}, user_id="u", result={
        "mode": "remote", "base_url": "https://comfy", "prompt_id": "p",
        "output_type": "video", "remote_last_state": "pending",
    })
    ctx = TaskContext(None, task, None)
    item = {"status": {"completed": False, "status_str": "running"},
            "outputs": {"1": {"images": [{"filename": "preview.png"}]}}}
    client = httpx.AsyncClient

    def respond(req):
        assert req.method == "GET"
        if req.url.path == "/history/p":
            return httpx.Response(200, json={"p": item})
        assert req.url.path == "/view"
        return httpx.Response(404 if file_missing else 200, content=b"video")

    monkeypatch.setattr(comfyui.httpx, "AsyncClient", lambda **kw: client(transport=httpx.MockTransport(respond)))
    monkeypatch.setattr(comfyui.storage, "save_bytes", lambda *a, **kw: ("path", "/result.mp4"))
    monkeypatch.setattr(comfyui, "make_asset", AsyncMock(return_value=SimpleNamespace(id="v", cdn_url="/result.mp4", type="video")))
    monkeypatch.setattr(ComfyGenerate, "_align_h3_video", AsyncMock(return_value=("path", "/result.mp4")))
    monkeypatch.setattr("app.services.junction_verify.after_render", AsyncMock())
    handler = ComfyGenerate()
    for _ in range(12):  # 真正执行中不适用文件等待上限
        assert (await handler.poll(ctx)).status == "running"
    item["status"] = {"completed": True, "status_str": "success"}
    if file_missing:
        item["outputs"]["2"] = {"videos": [{"filename": "result.mp4"}]}
    checks = [await handler.poll(ctx) for _ in range(10)]
    if late:
        file_missing = False
        item["outputs"]["2"] = {"videos": [{"filename": "result.mp4"}]}
    outcome = await handler.poll(ctx)
    if late:
        assert outcome.status == "succeeded" and outcome.asset_ids == ["v"]
    else:
        assert outcome.status == "failed" and outcome.retryable is False
        assert "输出节点" in outcome.error or "文件" in outcome.error
        assert task.result["prompt_id"] == "p"
    assert all(check.status == "running" and check.poll_after_sec == 3 for check in checks)
    assert task.result["remote_last_state"] != "pending"


@pytest.mark.asyncio
async def test_desktop_queued_is_not_timed_out_but_completed_requires_an_asset():
    job = SimpleNamespace(status="queued", asset_id=None, result_json={})
    task = SimpleNamespace(progress=15, upstream_task_id="j", result={"mode": "desktop"})
    ctx = TaskContext(SimpleNamespace(get=AsyncMock(return_value=job)), task, None)
    for _ in range(12):
        assert (await ComfyGenerate().poll(ctx)).status == "running"
    job.status = "succeeded"
    outcome = await ComfyGenerate().poll(ctx)
    assert outcome.status == "failed" and outcome.retryable is False


@pytest.mark.asyncio
async def test_continuous_generation_stops_on_first_confirmed_comfy_failure(monkeypatch):
    child = SimpleNamespace(status="failed", user_id="u", error="云机离线", result={})
    clip = SimpleNamespace(id="c3", video_status="rendering")
    members = [SimpleNamespace(status="rendering", attempts=1) for _ in range(5)]
    monkeypatch.setattr(comic, "_clip_members", AsyncMock(return_value=members))
    task = SimpleNamespace(user_id="u", progress=20, payload={"follow_chain": True},
                           result={"comfy_child_task_id": "k", "clip_id": clip.id})
    ctx = TaskContext(SimpleNamespace(get=AsyncMock(side_effect=[child, clip]), flush=AsyncMock()), task, None)
    _, outcome = await comic.ComicRenderEpisode()._poll_comfy_child(ctx)
    assert outcome.status == "failed" and outcome.retryable is False
    assert outcome.error == "云机离线"
    assert clip.video_status == "failed" and all(m.status == "failed" for m in members)


@pytest.mark.asyncio
async def test_parent_does_not_resubmit_comfy_job_after_missing_output():
    child = SimpleNamespace(status="failed", error="没有可用成片", user_id="u",
                            result={"failure": {"kind": "missing_output", "retryable": False}})
    fragment = SimpleNamespace(status="rendering", attempts=1)
    task = SimpleNamespace(user_id="u", progress=80, result={"comfy_child_task_id": "k", "fragment_id": "f"})
    ctx = TaskContext(SimpleNamespace(get=AsyncMock(side_effect=[child, fragment]), flush=AsyncMock()), task, None)
    _, outcome = await comic.ComicRenderEpisode()._poll_comfy_child(ctx)
    assert outcome.status == "failed" and outcome.retryable is False
    assert fragment.status != "rendering"
