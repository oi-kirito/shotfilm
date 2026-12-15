"""q1125o：多台 ComfyUI 云机同时在线时，出片任务均衡分配。全部 mock，不连真实云机、不提交真实出片。"""
import asyncio
import time
from contextlib import AsyncExitStack
from types import SimpleNamespace

import httpx
import pytest

from app.models import ComfyInstance, Project, ProjectClip, ProjectEpisode, ProjectFragment, TaskRun
from app.services import comfyui
from app.services.tasks.context import STATUS_AWAITING_POLL, TaskContext, TaskOutcome
from app.services.tasks.handlers import comfyui as handler_mod
from app.services.tasks.handlers import comic


@pytest.fixture(autouse=True)
def _clean_counters():
    comfyui._remote_submissions.clear()
    comfyui._recent_releases.clear()
    comfyui._READY_COUNT_CACHE.clear()
    yield
    comfyui._remote_submissions.clear()
    comfyui._recent_releases.clear()
    comfyui._READY_COUNT_CACHE.clear()


def _inst(name, *, queue=0, status="offline"):
    return ComfyInstance(
        id=f"id-{name}", user_id="u", name=name, scope="remote", base_url=f"https://{name}.test",
        enabled=True, status=status, tags=[], queue_length=queue,
    )


class _Rows:
    def __init__(self, rows):
        self.rows = rows

    def scalars(self):
        return self

    def all(self):
        return list(self.rows)


class _Session:
    def __init__(self, rows, workflow=None):
        self.rows = rows
        self.workflow = workflow

    async def execute(self, _statement):
        return _Rows(self.rows)

    async def get(self, _model, _key):
        return self.workflow


def _fake_queue(monkeypatch, queues, *, slow_first=0, delay=0.05):
    calls = {"n": 0}

    async def probe(base_url):
        calls["n"] += 1
        snapshot = queues.get(base_url.rstrip("/"), 0)
        if calls["n"] <= slow_first:
            await asyncio.sleep(delay)
        return True, snapshot, {}

    monkeypatch.setattr(comfyui, "probe_instance", probe)


async def _submit_one(session, queues):
    async with AsyncExitStack() as stack:
        chosen = await comfyui.choose_instance(session, user_id="u", pool="remote", submission=stack)
        await asyncio.sleep(0)
        queues[chosen.base_url] = queues.get(chosen.base_url, 0) + 1  # 云机收下这一单
    return chosen.name


@pytest.mark.asyncio
async def test_idle_instances_take_turns(monkeypatch):
    rows = [_inst("a"), _inst("b"), _inst("c")]
    queues = {}
    _fake_queue(monkeypatch, queues)
    session = _Session(rows)
    names = [await _submit_one(session, queues) for _ in range(3)]
    assert names == ["a", "b", "c"]


@pytest.mark.asyncio
async def test_busy_instance_is_skipped(monkeypatch):
    rows = [_inst("a"), _inst("b")]
    queues = {"https://a.test": 3, "https://b.test": 1}
    _fake_queue(monkeypatch, queues)
    assert await _submit_one(_Session(rows), queues) == "b"


@pytest.mark.asyncio
async def test_concurrent_choices_spread_across_instances(monkeypatch):
    rows = [_inst("a"), _inst("b"), _inst("c")]
    _fake_queue(monkeypatch, {})
    stacks = [AsyncExitStack() for _ in range(3)]
    for stack in stacks:
        await stack.__aenter__()
    try:
        chosen = await asyncio.gather(*(
            comfyui.choose_instance(_Session(rows), user_id="u", pool="remote", submission=stack)
            for stack in stacks
        ))
        assert sorted(row.name for row in chosen) == ["a", "b", "c"]
    finally:
        for stack in stacks:
            await stack.aclose()


@pytest.mark.asyncio
async def test_stale_probe_still_sees_submission_that_just_finished(monkeypatch):
    """B 先探测（还看不到 A 的单）；A 在 B 探测期间提交完并释放计数 → B 仍应选另一台。"""
    rows = [_inst("a"), _inst("b")]
    queues = {}
    _fake_queue(monkeypatch, queues, slow_first=2)
    session = _Session(rows)

    async def late():
        async with AsyncExitStack() as stack:
            return (await comfyui.choose_instance(session, user_id="u", pool="remote", submission=stack)).name

    b_task = asyncio.create_task(late())
    await asyncio.sleep(0.01)  # B 的探测已发出，快照里两台都是 0
    first = await _submit_one(session, queues)
    assert first == "a"
    assert await b_task == "b"


@pytest.mark.asyncio
async def test_excluded_instance_is_not_chosen(monkeypatch):
    rows = [_inst("a"), _inst("b")]
    _fake_queue(monkeypatch, {})
    chosen = await comfyui.choose_instance(_Session(rows), user_id="u", pool="remote",
                                           exclude_instance_ids={"id-a"})
    assert chosen.name == "b"


@pytest.mark.asyncio
async def test_ready_count_uses_live_probe_and_workflow_models(monkeypatch):
    # 库里：a 显示在线但其实关了；b 显示离线但刚开机；c 在线但缺模型
    rows = [_inst("a", status="online"), _inst("b", status="offline"), _inst("c", status="online")]

    async def probe(base_url):
        return ("a.test" not in base_url), 0, {}

    async def supports(row, _workflow):
        return row.name != "c"

    monkeypatch.setattr(comfyui, "probe_instance", probe)
    monkeypatch.setattr(comfyui, "instance_supports_workflow_models", supports)
    workflow = SimpleNamespace(user_id="u", workflow_json={"1": {"class_type": "X", "inputs": {}}})
    count = await comfyui.ready_remote_count(_Session(rows, workflow), "u", "__comfy_workflow__:wf")
    assert count == 1


@pytest.mark.asyncio
async def test_ready_count_returns_none_for_unknown_rows():
    assert await comfyui.ready_remote_count(_Session(["https://a.test"]), "u", "__comfy_workflow__:wf") is None


# ---------------------------------------------------------------- 整集排程：parallel_limit 按探测结果
def _clip(index):
    c = SimpleNamespace(
        id=f"c{index}", index=index, video_status="pending", version=1, shots=[], prompt=f"clip {index}",
        video_url=None, last_frame_url=None, quality_review={},
    )
    f = SimpleNamespace(
        id=f"f{index}", index=index, clip_index=index, clip_id=c.id, status="pending",
        video_url=None, first_frame_origin="none", first_frame_url=None,
    )
    return c, f


class _EpisodeSession:
    def __init__(self, clips, fragments):
        self.clips, self.fragments, self.children = clips, fragments, {}
        self.cloud_addresses = ["https://only-one-in-db.test"]
        self.episode = SimpleNamespace(id="episode", project_id="project", status="partial")

    async def execute(self, statement):
        model = statement.column_descriptions[0]["entity"]
        if model is TaskRun:
            return _Rows([])
        if model is ComfyInstance:
            return _Rows(self.cloud_addresses)
        return _Rows(self.clips if model is ProjectClip else self.fragments)

    def get_bind(self):
        return SimpleNamespace(dialect=SimpleNamespace(name="postgresql"))

    async def get(self, model, key):
        if model is TaskRun:
            return self.children.get(key)
        if model is ProjectEpisode:
            return self.episode
        if model is Project:
            return SimpleNamespace(id="project", user_id="user", config_json={})
        raise AssertionError(model)

    async def flush(self):
        pass


@pytest.mark.asyncio
@pytest.mark.parametrize("ready, expected", [(3, 3), (0, 1), (None, 1)])
async def test_episode_parallel_limit_follows_probe(monkeypatch, ready, expected):
    from unittest.mock import AsyncMock
    from app.api import projects

    pairs = [_clip(i) for i in (1, 2, 3)]
    for c, _f in pairs:
        c.shots = [{"scene_name": f"s{c.index}", "transition_type": "scene_change"}]
    session = _EpisodeSession([p[0] for p in pairs], [p[1] for p in pairs])
    monkeypatch.setattr(projects, "_lock_episode_render_submission", AsyncMock())
    created = []

    async def create(_session, _user, **kwargs):
        child = SimpleNamespace(id=f"child-{len(created) + 1}", status="pending",
                                payload=kwargs["payload"], result={}, asset_ids=[], error=None)
        session.children[child.id] = child
        created.append(child)
        return child

    async def no_dependency(*_args):
        return False

    async def online(*_args):
        return ""

    async def ready_count(*_args, **_kwargs):
        return ready

    monkeypatch.setattr(comic, "create_task_run", create)
    monkeypatch.setattr(comic, "_requires_previous_frame", no_dependency)
    monkeypatch.setattr(comic, "_comfy_offline_reason", online)
    monkeypatch.setattr(comic.comfy_service, "ready_remote_count", ready_count)
    ctx = TaskContext(
        session=session, user=SimpleNamespace(id="user"),
        task=SimpleNamespace(id="parent", user_id="user", result={"phase": "render"}, asset_ids=[],
                             payload={"project_id": "project", "episode_id": "episode",
                                      "model_str": "__comfy_workflow__:video"}),
    )
    await comic.ComicRenderEpisode()._schedule_videos(ctx)
    assert len(created) == expected


# ---------------------------------------------------------------- 掉线改投
def _ctx(result=None):
    return TaskContext(
        session=None, user=SimpleNamespace(id="u"),
        task=SimpleNamespace(id=None, user_id="u", result=dict(result or {}), progress=20, payload={},
                             worker_name=None, attempts=1),
    )


@pytest.mark.asyncio
async def test_submit_connect_error_reroutes_once(monkeypatch):
    calls = []

    async def fake_generate(self, ctx, submission, *, exclude_instance_ids=None, picked=None):
        calls.append(set(exclude_instance_ids or ()))
        if len(calls) == 1:
            picked.update(id="id-a", name="a", scope="remote")
            raise httpx.ConnectError("down")
        picked.update(id="id-b", name="b", scope="remote", prompt_id="p-b")
        ctx.task.result = {"mode": "remote", "instance_id": "id-b", "prompt_id": "p-b"}
        return TaskOutcome.awaiting("p-b")

    monkeypatch.setattr(handler_mod.ComfyGenerate, "_generate", fake_generate)
    ctx = _ctx()
    outcome = await handler_mod.ComfyGenerate()._run(ctx)
    assert outcome.status == STATUS_AWAITING_POLL
    assert calls == [set(), {"id-a"}]
    assert ctx.task.result["prompt_id"] == "p-b"
    assert outcome.stage == "云机 a掉线了，已改到另一台云机继续出"


@pytest.mark.asyncio
async def test_submit_reroute_only_once_and_not_after_prompt_or_read_timeout(monkeypatch):
    calls = []

    async def always_down(self, ctx, submission, *, exclude_instance_ids=None, picked=None):
        calls.append(1)
        picked.update(id=f"id-{len(calls)}", name="x", scope="remote")
        raise httpx.ConnectError("down")

    monkeypatch.setattr(handler_mod.ComfyGenerate, "_generate", always_down)
    with pytest.raises(httpx.ConnectError):
        await handler_mod.ComfyGenerate()._run(_ctx())
    assert len(calls) == 2  # 原机 + 改投一次

    calls.clear()

    async def read_timeout(self, ctx, submission, *, exclude_instance_ids=None, picked=None):
        calls.append(1)
        picked.update(id="id-a", name="a", scope="remote")
        raise httpx.ReadTimeout("maybe accepted")  # 可能已收下：不改投，避免重复出片

    monkeypatch.setattr(handler_mod.ComfyGenerate, "_generate", read_timeout)
    with pytest.raises(httpx.ReadTimeout):
        await handler_mod.ComfyGenerate()._run(_ctx())
    assert len(calls) == 1


def _pending_result(state="pending", **extra):
    return {
        "mode": "remote", "instance_id": "id-a", "base_url": "https://a.test", "prompt_id": "p-a",
        "remote_last_state": state, "comfy_unreachable_since": time.time() - 120, **extra,
    }


def _setup_poll(monkeypatch, *, old_online=False):
    runs, cancels = [], []

    async def down(self, ctx):
        raise httpx.ConnectError("down")

    async def probe(_base_url):
        return old_online, 0, {}

    async def cancel(base_url, prompt_id, timeout_seconds=5.0):
        cancels.append((base_url, prompt_id))
        raise httpx.ConnectError("still down")

    async def fake_run(self, ctx, exclude_instance_ids=None, *, allow_reroute=True):
        runs.append(set(exclude_instance_ids or ()))
        ctx.task.result = {"mode": "remote", "instance_id": "id-b", "base_url": "https://b.test", "prompt_id": "p-b"}
        return TaskOutcome.awaiting("p-b")

    monkeypatch.setattr(handler_mod.ComfyGenerate, "_poll_remote", down)
    monkeypatch.setattr(comfyui, "probe_instance", probe)
    monkeypatch.setattr(handler_mod, "cancel_remote_prompt", cancel)
    monkeypatch.setattr(handler_mod.ComfyGenerate, "_run", fake_run)
    return runs, cancels


@pytest.mark.asyncio
async def test_pending_segment_moves_to_other_instance_when_original_goes_offline(monkeypatch):
    runs, cancels = _setup_poll(monkeypatch)
    ctx = _ctx(_pending_result())
    outcome = await handler_mod.ComfyGenerate().poll(ctx)
    assert outcome.status == STATUS_AWAITING_POLL
    assert runs == [{"id-a"}]  # 只重提一次，且避开原机
    assert cancels == [("https://a.test", "p-a")]  # 先试着撤掉原机上的那一单
    assert ctx.task.result["prompt_id"] == "p-b"
    assert ctx.task.result["rerouted_from"]["prompt_id"] == "p-a"
    assert "掉线了，已改到" in outcome.stage and "prompt" not in outcome.stage
    # 再掉线也不会换第二次
    ctx.task.result["comfy_unreachable_since"] = time.time() - 120
    ctx.task.result["remote_last_state"] = "pending"
    out2 = await handler_mod.ComfyGenerate().poll(ctx)
    assert out2.status != STATUS_AWAITING_POLL and runs == [{"id-a"}]


@pytest.mark.asyncio
@pytest.mark.parametrize("state, old_online", [("running", False), (None, False), ("pending", True)])
async def test_running_or_alive_segment_is_not_resubmitted(monkeypatch, state, old_online):
    runs, _cancels = _setup_poll(monkeypatch, old_online=old_online)
    result = _pending_result(state)
    if state is None:
        result.pop("remote_last_state")
    ctx = _ctx(result)
    outcome = await handler_mod.ComfyGenerate().poll(ctx)
    assert outcome.status != STATUS_AWAITING_POLL
    assert runs == []
    assert ctx.task.result["prompt_id"] == "p-a"


@pytest.mark.asyncio
async def test_abandoned_prompt_is_cancelled_when_old_instance_returns(monkeypatch):
    cancels = []

    async def cancel(base_url, prompt_id, timeout_seconds=5.0):
        cancels.append((base_url, prompt_id))

    monkeypatch.setattr(handler_mod, "cancel_remote_prompt", cancel)
    ctx = _ctx({"mode": "remote", "prompt_id": "p-b",
                "rerouted_from": {"base_url": "https://a.test", "prompt_id": "p-a", "cancelled": False}})
    await handler_mod.ComfyGenerate._cancel_abandoned(ctx)
    await handler_mod.ComfyGenerate._cancel_abandoned(ctx)
    assert cancels == [("https://a.test", "p-a")]
    assert ctx.task.result["rerouted_from"]["cancelled"] is True


# ---------------------------------------------------------------- 接末帧跨机器：从存储读，上传给新机器
@pytest.mark.asyncio
async def test_previous_tail_frame_is_uploaded_from_storage_to_new_instance(monkeypatch, tmp_path):
    tail = tmp_path / "tail.png"
    tail.write_bytes(b"PNG-tail-from-machine-a")
    seen = []

    def respond(request):
        seen.append((request.url.host, request.url.path, request.content))
        return httpx.Response(200, json={"name": "shotfilm_first_frame_x.png", "subfolder": ""})

    monkeypatch.setattr(handler_mod.storage, "local_path", lambda url: tail)
    async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
        name = await handler_mod._upload_remote_image_url(
            client, "https://b.test", "/static/clips/1_last.png", filename="shotfilm_first_frame.png",
        )
    assert name == "shotfilm_first_frame_x.png"
    assert len(seen) == 1 and seen[0][0] == "b.test" and seen[0][1] == "/upload/image"
    assert b"PNG-tail-from-machine-a" in seen[0][2]
