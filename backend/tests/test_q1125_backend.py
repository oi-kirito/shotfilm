"""11-25 后端链路打磨第二轮（q1125）的回归测试。离线：不调上游、不提交任务、不需要 ffmpeg。

覆盖：文本流请求层退避重试、生成看板（拆镜 / 官方写稿 / 任务接口）、一键成片单段失败不中断、
ComfyUI 实例删除 / 停用 / 改地址、失败原因 + 下一步、图片尺寸提示、stage 截断、ffmpeg 文案、管理端重置任务。
"""

import asyncio
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest

from app.services import generation_stream as gs
from app.services.ark import client as ark_client
from app.services.ark.client import ArkClient, ArkError, stream_retry_wait
from app.services.tasks.context import HandlerError
from app.services.tasks.handlers import comfyui as comfy_handler
from app.services.tasks.handlers import comic
from app.services.tasks.handlers._shared import (
    fail_outcome,
    failure_info,
    image_pixel_size,
    size_mismatch_note,
)


@pytest.fixture
def no_wait(monkeypatch):
    waits = []

    async def fake_sleep(sec):
        waits.append(sec)

    monkeypatch.setattr(ark_client, "_retry_sleep", fake_sleep)
    return waits


def _bare_client():
    return object.__new__(ArkClient)


# ---------------------------------------------------------------- 1. 文本流：429 / 5xx / 断流按次数退避重试
def test_stream_retry_wait_policy():
    assert stream_retry_wait(ArkError("x", status_code=503), 0) == 3.0
    assert stream_retry_wait(ArkError("x", status_code=502), 1) == 9.0
    assert stream_retry_wait(ArkError("x", status_code=429), 0) == 5.0
    assert stream_retry_wait(ArkError("x", status_code=524), 0) == 3.0
    assert stream_retry_wait(ArkError("断流", transient=True), 0) == 3.0
    # 400 / 401 / 403 / 404、截断、普通错误都不重试
    for code in (400, 401, 403, 404):
        assert stream_retry_wait(ArkError("x", status_code=code), 0) is None
    assert stream_retry_wait(ArkError("上游未完整生成文本（length）"), 0) is None


def test_stream_chat_retries_5xx_then_succeeds(monkeypatch, no_wait):
    calls = []

    async def once(self, body, *, read_sec=None):
        calls.append(1)
        if len(calls) < 3:
            raise ArkError("上游服务异常（503）", status_code=503)
        return {"choices": [{"message": {"content": "ok"}}]}

    monkeypatch.setattr(ArkClient, "_stream_chat_once", once)
    retries = []
    out = asyncio.run(ArkClient.stream_chat(_bare_client(), {"model": "m"},
                                            on_retry=lambda n, why: retries.append((n, why))))
    assert out["choices"][0]["message"]["content"] == "ok"
    assert len(calls) == 3 and no_wait == [3.0, 9.0]
    assert [n for n, _ in retries] == [1, 2]


def test_stream_chat_gives_up_after_retries(monkeypatch, no_wait):
    calls = []

    async def once(self, body, *, read_sec=None):
        calls.append(1)
        raise ArkError("上游限流", status_code=429)

    monkeypatch.setattr(ArkClient, "_stream_chat_once", once)
    with pytest.raises(ArkError, match="限流"):
        asyncio.run(ArkClient.stream_chat(_bare_client(), {"model": "m"}))
    assert len(calls) == 1 + ark_client.STREAM_RETRIES
    assert no_wait == [5.0, 15.0]


def test_stream_chat_does_not_retry_400_or_truncation(monkeypatch, no_wait):
    for exc in (ArkError("参数错误", status_code=400, raw="invalid max_tokens"),
                ArkError("上游未完整生成文本（length）")):
        calls = []

        async def once(self, body, *, read_sec=None, _exc=exc):
            calls.append(1)
            raise _exc

        monkeypatch.setattr(ArkClient, "_stream_chat_once", once)
        with pytest.raises(ArkError):
            asyncio.run(ArkClient.stream_chat(_bare_client(), {"model": "m"}))
        assert len(calls) == 1
    assert no_wait == []


def test_stream_chat_retries_dropped_connection(monkeypatch, no_wait):
    calls = []

    async def once(self, body, *, read_sec=None):
        calls.append(1)
        if len(calls) == 1:
            raise ArkError("上游文本流提前结束，未收到完整结果", transient=True)
        return {"choices": [{"message": {"content": "ok"}}]}

    monkeypatch.setattr(ArkClient, "_stream_chat_once", once)
    asyncio.run(ArkClient.stream_chat(_bare_client(), {"model": "m"}))
    assert len(calls) == 2 and no_wait == [3.0]


def test_stream_transport_error_is_chinese_and_transient():
    async def boom(request):
        raise httpx.ConnectError("All connection attempts failed", request=request)

    client = ArkClient(base_url="https://provider.example/v1", api_key="k", mock=False)
    real = httpx.AsyncClient

    async def run():
        import app.services.ark.client as mod

        orig = mod.httpx.AsyncClient
        mod.httpx.AsyncClient = lambda **kw: real(transport=httpx.MockTransport(boom), **kw)
        try:
            await client._stream_chat_once({"model": "m", "messages": []})
        finally:
            mod.httpx.AsyncClient = orig

    with pytest.raises(ArkError) as err:
        asyncio.run(run())
    assert err.value.transient is True
    assert "连接中断" in str(err.value) and "ConnectError" in str(err.value)


def test_official_retry_connect_not_stacked_on_request_retries():
    # 请求层已经退避重试过（transient=True），官方写稿那一层不再叠加
    assert comic._official_h3_retry_connect(ArkError("和模型服务的连接中断", transient=True)) is False
    assert comic._official_h3_retry_connect(ArkError("上游文本流提前结束，未收到完整结果")) is True


# ---------------------------------------------------------------- 2. text.chat 把看板回调传下去（不传时调用不变）
@pytest.mark.asyncio
async def test_text_chat_passes_hooks_only_when_given():
    from app.services.ark.text import chat

    seen = []

    class Fake:
        enabled = True
        protocol = "openai"
        base_url = "https://x.example/v1"

        async def stream_chat(self, body, *, read_sec=None, **hooks):
            seen.append(sorted(hooks))
            if "on_delta" in hooks:
                hooks["on_delta"]("你好")
            return {"choices": [{"message": {"content": "你好"}}]}

    got = []
    await chat(Fake(), model="m", messages=[], stream=True)
    await chat(Fake(), model="m", messages=[], stream=True, on_delta=got.append)
    assert seen == [[], ["on_delta"]]
    assert got == ["你好"]


# ---------------------------------------------------------------- 3. 生成看板：拆镜 / 官方写稿 / 共用
def _board_ctx(task_id="task-q1125"):
    return SimpleNamespace(task=SimpleNamespace(id=task_id, stage=None, progress=0, result={}))


def test_board_helpers_are_noops_without_task_id():
    ctx = SimpleNamespace(task=SimpleNamespace(user_id="u"))
    assert comic._board_hooks(ctx) == {}
    comic._board_step(ctx, "split")  # 不报错
    comic._board_attempt(ctx, "x")


@pytest.mark.asyncio
async def test_split_episode_shots_opens_board_and_closes_done(monkeypatch):
    ctx = _board_ctx("task-split")
    seen = {}

    async def inner(session, project, episode, c, tracker=None):
        board = gs.get_board("task-split")
        seen["steps"] = [s["key"] for s in board.steps]
        hooks = comic._board_hooks(c)
        hooks["on_delta"]('{"shots":[{"body":"甲"}')
        comic._board_step(c, "split", detail="正在拆镜 1/2")
        seen["detail"] = next(s for s in board.steps if s["key"] == "split").get("detail")
        return 3, []

    monkeypatch.setattr(comic, "_split_episode_shots", inner)
    out = await comic.split_episode_shots(None, None, None, ctx)
    assert out == (3, [])
    assert seen["steps"] == ["plan", "split", "check"]
    assert seen["detail"] == "正在拆镜 1/2"
    board = gs.get_board("task-split")
    assert board is not None and board.status == "done"
    assert board.items and board.items[0]["body"] == "甲"


@pytest.mark.asyncio
async def test_board_reused_inside_same_task(monkeypatch):
    ctx = _board_ctx("task-reuse")

    async def inner(*_a, **_k):
        return 1, []

    monkeypatch.setattr(comic, "_split_episode_shots", inner)
    async with comic._task_board(ctx, (("outer", "外层"),)) as outer:
        await comic.split_episode_shots(None, None, None, ctx)
        # 内层共用外层看板，不会把它关掉
        assert gs.get_board("task-reuse") is outer and outer.status == "running"
        assert [s["key"] for s in outer.steps] == ["outer", "plan", "split", "check"]
    assert gs.get_board("task-reuse").status == "done"


@pytest.mark.asyncio
async def test_board_marks_error_when_inner_fails(monkeypatch):
    ctx = _board_ctx("task-err")

    async def inner(*_a, **_k):
        raise HandlerError("模型没有拆出镜头，请重试")

    monkeypatch.setattr(comic, "_split_episode_shots", inner)
    with pytest.raises(HandlerError):
        await comic.split_episode_shots(None, None, None, ctx)
    board = gs.get_board("task-err")
    assert board.status == "error" and "没有拆出镜头" in board.error


@pytest.mark.asyncio
async def test_official_h3_wrapper_keeps_signature_and_board(monkeypatch):
    import inspect

    assert "tracker" in inspect.signature(comic._generate_official_h3).parameters
    ctx = _board_ctx("task-official")

    async def impl(c, project, clip, members, assets, workflow, tracker=None):
        assert [s["key"] for s in gs.get_board("task-official").steps] == ["write", "check", "save"]
        return {"mode": "official"}

    monkeypatch.setattr(comic, "_generate_official_h3_impl", impl)
    out = await comic._generate_official_h3(ctx, None, SimpleNamespace(index=5), [], [], None)
    assert out == {"mode": "official"}
    assert gs.get_board("task-official").status == "done"


# ---------------------------------------------------------------- 4. 任务接口：看板快照 / SSE / 本机能力
@pytest.mark.asyncio
async def test_task_live_and_stream(monkeypatch):
    from fastapi import HTTPException

    from app.api import tasks as tasks_api

    task = SimpleNamespace(id="task-live", task_type="storyboard", status="running", stage="正在拆镜 1/2", progress=30)

    async def get_task(_session, _uid, task_id):
        return task if task_id == "task-live" else None

    monkeypatch.setattr(tasks_api.task_svc, "get_task", get_task)
    user = SimpleNamespace(id="u")
    session = SimpleNamespace(close=AsyncMock())

    with pytest.raises(HTTPException) as err:
        await tasks_api.task_live("nope", user, session)
    assert err.value.status_code == 404

    gs.close_board("task-live")
    gs._CLOSED.pop("task-live", None)
    with pytest.raises(HTTPException) as err:
        await tasks_api.task_live("task-live", user, session)
    assert err.value.status_code == 404 and "没有实时生成内容" in err.value.detail

    board = gs.open_board("task-live", steps=[("split", "拆分镜")])
    board.feed("第一段")
    snap = await tasks_api.task_live("task-live", user, session)
    assert snap["text"] == "第一段" and snap["stage"] == "正在拆镜 1/2" and snap["task_status"] == "running"

    board.finish("done")
    response = await tasks_api.task_stream("task-live", user, session)
    session.close.assert_awaited()  # 推送前先把数据库连接还回去
    chunks = [chunk async for chunk in response.body_iterator]
    events = [json.loads(c.decode()[len("data: "):]) for c in chunks if c.startswith(b"data: ")]
    assert events[0]["type"] == "snapshot" and events[0]["text"] == "第一段"
    assert events[-1]["type"] == "end" and events[-1]["status"] == "done"
    gs.close_board("task-live")


@pytest.mark.asyncio
async def test_capabilities_reports_ffmpeg_without_install_hint(monkeypatch):
    from app.api import tasks as tasks_api
    from app.services import video_concat

    monkeypatch.setattr(video_concat, "ffmpeg_status",
                        lambda **_kw: {"ok": False, "ffmpeg": None, "ffprobe": None})
    out = await tasks_api.capabilities(SimpleNamespace(id="u"))
    assert out["ffmpeg"]["ok"] is False and out["ffmpeg"]["affected"]
    assert "安装" not in out["ffmpeg"]["message"]
    monkeypatch.setattr(video_concat, "ffmpeg_status",
                        lambda **_kw: {"ok": True, "ffmpeg": "ffmpeg", "ffprobe": "ffprobe"})
    out = await tasks_api.capabilities(SimpleNamespace(id="u"))
    assert out["ffmpeg"]["ok"] is True and out["ffmpeg"]["message"] is None and out["ffmpeg"]["affected"] == []


# ---------------------------------------------------------------- 5. 一键成片：单段写稿失败不中断
class _Rows:
    def __init__(self, rows):
        self._rows = rows

    def scalars(self):
        return self

    def all(self):
        return self._rows


class _Session:
    def __init__(self, rows, get_value=None):
        self._rows = rows
        self._get_value = get_value

    async def execute(self, _stmt):
        return _Rows(self._rows)

    async def get(self, _model, _row_id):
        return self._get_value

    async def flush(self):
        pass

    async def commit(self):
        pass


def _clip(index):
    return SimpleNamespace(id=f"c{index}", index=index, status="pending", title=f"片段{index}",
                           referenced_asset_ids=[], shots=[], video_url=None)


def _auto_ctx(session):
    payload = {"episode_id": "e1", "reuse_prompts": False, "models": {"video_generation": "test:video"}}
    return SimpleNamespace(session=session, task=SimpleNamespace(result={"phase": "prompts"}, progress=16),
                           param=lambda key, default=None: payload.get(key, default))


def _auto_patch(monkeypatch, rewrite):
    monkeypatch.setattr("app.services.model_catalog.resolve", AsyncMock(return_value=None))

    async def project(_ctx):
        return SimpleNamespace(id="p1")

    async def plan(*_args):
        return None

    monkeypatch.setattr(comic, "_get_project", project)
    monkeypatch.setattr(comic, "_ensure_episode_direction", plan)
    monkeypatch.setattr(comic, "_rewrite_episode_prompts", rewrite)


@pytest.mark.asyncio
async def test_auto_episode_handler_error_on_one_clip_does_not_stop_others(monkeypatch):
    clips = [_clip(1), _clip(2)]
    calls = []

    async def rewrite(_ctx, _project, _episode, targets):
        calls.append(targets[0].id)
        if targets[0].id == "c1":
            raise HandlerError("片段 01 官方模式缺少说话人")

    _auto_patch(monkeypatch, rewrite)
    ctx = _auto_ctx(_Session(clips, get_value=SimpleNamespace(id="e1", project_id="p1")))
    handler = comic.ComicAutoEpisode()
    # 激活 c1 → c1 失败记下 → 激活 c2 → c2 写完 → 转出片
    for _ in range(5):
        out = await handler.run(ctx)
        assert out.status == "requeued"
    assert calls == ["c1", "c2"]
    assert ctx.task.result["phase"] == "render"
    assert "缺少说话人" in ctx.task.result["prompt_failures"]["c1"]


@pytest.mark.asyncio
async def test_auto_episode_stops_when_every_clip_fails_the_same_way(monkeypatch):
    clips = [_clip(i) for i in range(1, 6)]
    calls = []

    async def rewrite(_ctx, _project, _episode, targets):
        calls.append(targets[0].id)
        raise HandlerError("没有可用的文本模型，请在顶栏「模型服务」里配置文本模型的 API Key 后重试")

    _auto_patch(monkeypatch, rewrite)
    ctx = _auto_ctx(_Session(clips, get_value=SimpleNamespace(id="e1", project_id="p1")))
    handler = comic.ComicAutoEpisode()
    out = None
    for _ in range(10):
        out = await handler.run(ctx)
        if out.status == "failed":
            break
    assert out.status == "failed"
    assert calls == ["c1", "c2", "c3"]  # 前 3 段原因相同就停，不再空转剩下的
    assert "原因相同" in out.error and "没有可用的文本模型" in out.error
    assert ctx.task.result["failure"]["kind"] == "config"


def test_prompt_failures_look_systemic():
    assert comic.prompt_failures_look_systemic({"a": "x", "b": "x", "c": "x"}, {"a", "b", "c"})
    assert not comic.prompt_failures_look_systemic({"a": "x", "b": "x"}, {"a", "b"})
    assert not comic.prompt_failures_look_systemic({"a": "x", "b": "y", "c": "x"}, {"a", "b", "c"})
    assert not comic.prompt_failures_look_systemic({"a": "x", "b": "x", "c": "x"}, {"a", "b", "c", "d"})


# ---------------------------------------------------------------- 6. ComfyUI：实例删除 / 停用 / 改地址
def _comfy_ctx(instance, result=None):
    task = SimpleNamespace(id="t", user_id="u", progress=42, result=result or {
        "mode": "remote", "instance_id": "i1", "base_url": "https://old.example", "prompt_id": "p"})

    class S:
        async def get(self, _model, _id):
            return instance

    return SimpleNamespace(task=task, session=S(), param=lambda k, d=None: None)


async def _down(self, ctx):
    raise httpx.ConnectError("", request=httpx.Request("GET", "https://old.example/history/p"))


@pytest.mark.asyncio
async def test_comfy_poll_follows_changed_address(monkeypatch):
    monkeypatch.setattr(comfy_handler.ComfyGenerate, "_poll_remote", _down)
    ctx = _comfy_ctx(SimpleNamespace(enabled=True, base_url="https://new.example/"))
    out = await comfy_handler.ComfyGenerate().poll(ctx)
    assert out.status == "running" and "地址已在设置里更新" in out.stage
    assert ctx.task.result["base_url"] == "https://new.example"
    assert ctx.task.result["base_url_before"] == "https://old.example"
    assert "comfy_unreachable_since" not in ctx.task.result


@pytest.mark.asyncio
@pytest.mark.parametrize("instance, word", [(None, "删除"), (SimpleNamespace(enabled=False, base_url="https://old.example"), "停用")])
async def test_comfy_poll_fails_fast_when_instance_gone(monkeypatch, instance, word):
    monkeypatch.setattr(comfy_handler.ComfyGenerate, "_poll_remote", _down)
    ctx = _comfy_ctx(instance)
    out = await comfy_handler.ComfyGenerate().poll(ctx)
    assert out.status == "failed" and word in out.error and out.retryable is False
    assert ctx.task.result["failure"]["kind"] == "comfy"


@pytest.mark.asyncio
async def test_comfy_poll_same_address_keeps_old_behaviour(monkeypatch):
    monkeypatch.setattr(comfy_handler.ComfyGenerate, "_poll_remote", _down)
    ctx = _comfy_ctx(SimpleNamespace(enabled=True, base_url="https://old.example"))
    out = await comfy_handler.ComfyGenerate().poll(ctx)
    assert out.status == "running" and "comfy_unreachable_since" in ctx.task.result


# ---------------------------------------------------------------- 7. 失败原因 + 下一步写进 task.result.failure
def test_failure_info_kinds():
    cases = {
        "模型服务余额不足（剩余 0）：请到模型服务商充值": "quota",
        "模型服务 API Key 无效或已过期": "auth",
        "上游限流：请求过于频繁，请稍后重试": "busy",
        "提示词或参考图没有通过上游内容审核": "moderation",
        "本机没有可用的 ffmpeg（视频处理组件），导出视频做不了": "no_ffmpeg",
        "ComfyUI 暂时不可用：连不上 ComfyUI": "comfy",
        "数据库正忙，任务已中断": "db_busy",
        "网络连接失败或超时（ConnectError）": "network",
        "生成失败：程序内部错误（KeyError），已记录日志": "internal",
        "完全没见过的错误": "other",
    }
    for text, kind in cases.items():
        info = failure_info(text)
        assert info["kind"] == kind, text
        assert info["reason"] == text and info["next_step"]


def test_fail_outcome_records_failure_and_keeps_state():
    ctx = SimpleNamespace(task=SimpleNamespace(result={"phase": "render", "done_ids": ["c1"]}))
    out = fail_outcome(ctx, HandlerError("分集不存在"))
    assert out.status == "failed" and out.error == "分集不存在"
    assert ctx.task.result["phase"] == "render" and ctx.task.result["done_ids"] == ["c1"]
    assert ctx.task.result["failure"]["reason"] == "分集不存在"
    # 没有 task / result 不是 dict 也不报错
    assert fail_outcome(SimpleNamespace(), "x").error == "x"
    weird = SimpleNamespace(task=SimpleNamespace(result=None))
    fail_outcome(weird, "x")
    assert weird.task.result["failure"]["reason"] == "x"


def test_fail_outcome_keeps_retryable_from_friendly_error():
    out = fail_outcome(SimpleNamespace(task=SimpleNamespace(result={})), ArkError("上游服务异常（503）", status_code=503))
    assert out.retryable is True


# ---------------------------------------------------------------- 8. 图片：请求 768 拿到 1024 时说清楚
def test_size_mismatch_note():
    assert size_mismatch_note("768x768", 1024, 1024) == "实际出图 1024x1024（请求 768x768；这个模型不按指定像素出图）"
    assert size_mismatch_note("768x768", 768, 768) is None
    assert size_mismatch_note("2K", 1024, 1024) is None  # 档位不比
    assert size_mismatch_note("768x768", None, None) is None


def test_image_pixel_size_reads_png(tmp_path):
    from PIL import Image

    path = tmp_path / "a.png"
    Image.new("RGB", (1024, 768)).save(path)
    assert image_pixel_size(path) == (1024, 768)
    assert image_pixel_size(tmp_path / "missing.png") == (None, None)


# ---------------------------------------------------------------- 9. stage 列 128 字：线上 PostgreSQL 超长会报错
def test_task_stage_is_clipped_to_column_length():
    from app.models import TaskRun
    from app.models.task import STAGE_MAX

    task = TaskRun(user_id="u", domain="comic", task_type="auto_episode")
    task.stage = "正在按官方模式写英文提示词 3/8（" + "很长的片段标题" * 40 + "）"
    assert len(task.stage) == STAGE_MAX and task.stage.endswith("…")
    task.stage = "正在拆镜 1/3"
    assert task.stage == "正在拆镜 1/3"
    task.stage = None
    assert task.stage is None


# ---------------------------------------------------------------- 10. ffmpeg 文案不再引导安装
def test_ffmpeg_messages_do_not_ask_to_install():
    from app.services import junction_frames, video_concat

    for text in (video_concat.FFMPEG_MISSING_MESSAGE, junction_frames.FFMPEG_MISSING_MESSAGE,
                 video_concat.no_ffmpeg_text("导出整集")):
        assert "没有可用的 ffmpeg" in text and "安装" not in text


# ---------------------------------------------------------------- 11. 管理端重置任务清掉旧的运行状态
@pytest.mark.asyncio
async def test_admin_retry_clears_stale_result():
    from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

    from app.api import admin
    from app.models import Base, TaskRun

    engine = create_async_engine("sqlite+aiosqlite://")
    try:
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)
        async with async_sessionmaker(engine, expire_on_commit=False)() as session:
            session.add(TaskRun(id="t1", user_id="u", domain="comic", task_type="extract_assets", status="failed",
                                error="旧错误", payload={"project_id": "p"},
                                result={"project_id": "p", "child_task_id": "old", "project_asset_id": "a"}))
            await session.flush()
            out = await admin.retry_task("t1", SimpleNamespace(id="admin", is_admin=True), session)
            task = await session.get(TaskRun, "t1")
            assert task.status == "pending" and task.error is None
            assert task.result == {"project_id": "p"}
            assert out["task"]["id"] == "t1"
    finally:
        await engine.dispose()


# ---------------------------------------------------------------- 12. AI 创作助手：正文里的 <think> 不再露出来
@pytest.mark.asyncio
async def test_workspace_assistant_hides_think_tags(monkeypatch):
    from app.api import workspace_assistant as wa

    events = [
        {"choices": [{"delta": {"content": "<think>先想"}}]},
        {"choices": [{"delta": {"content": "一想</think>\n你好"}}]},
        {"choices": [{"delta": {"content": "，世界"}, "finish_reason": "stop"}]},
    ]

    async def upstream(request):
        class Body(httpx.AsyncByteStream):
            async def __aiter__(self):
                for event in events:
                    yield f"data: {json.dumps(event, ensure_ascii=False)}\n\n".encode()

        return httpx.Response(200, stream=Body(), headers={"Content-Type": "text/event-stream"})

    real = httpx.AsyncClient
    monkeypatch.setattr(httpx, "AsyncClient", lambda **kw: real(transport=httpx.MockTransport(upstream), **kw))
    client = ArkClient(base_url="https://provider.example/v1", api_key="k", mock=False)
    client.protocol = "openai"
    out = [item async for item in wa._stream_completion(client, {"model": "m", "messages": []})]
    text = "".join(chunk for kind, chunk in out if kind == "delta")
    assert text == "你好，世界"
    assert ("thinking", "") in out
