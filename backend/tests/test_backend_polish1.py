"""11-24 后端链路打磨（polish1）的回归测试。离线，不调上游、不需要 ffmpeg。"""

from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest

from app.models import Asset, ComfyWorkflow, Project, ProjectAsset, TaskRun
from app.services import storage, video_concat
from app.services.tasks.handlers import comfyui as comfy_handler
from app.services.tasks.handlers import comic
from app.services.tasks.handlers._shared import size_for


# ---------------------------------------------------------------- 尺寸：显式像素原样透传
def test_size_for_keeps_explicit_pixel_size():
    assert size_for("768x768", "1:1") == "768x768"
    assert size_for("768X768", None) == "768x768"
    assert size_for("1024*576", "16:9") == "1024x576"


def test_size_for_tiers_unchanged():
    assert size_for("1K", "1:1") == "768x768"
    assert size_for("2K", "16:9") == "1280x720"
    assert size_for("4K", "9:16") == "1080x1920"
    assert size_for(None, None) == "2K"
    # 不合理的像素值仍按旧规则当未知档位
    assert size_for("99999x5", "1:1") == "1024x1024"


# ---------------------------------------------------------------- 没有 ffmpeg 的中文提示
def test_no_ffmpeg_text_is_chinese_and_does_not_ask_to_install():
    text = video_concat.no_ffmpeg_text("整集拼接")
    assert "整集拼接做不了" in text and "FFMPEG_PATH" in text
    assert "安装" not in text


def test_ffmpeg_missing_message_follows_status():
    missing = video_concat.ffmpeg_missing_message(
        "抽帧", ffmpeg_path="ffmpeg", ffprobe_path="ffprobe", which=lambda _n: None, is_file=lambda _p: False,
    )
    assert missing and "抽帧" in missing
    found = video_concat.ffmpeg_missing_message(
        "抽帧", ffmpeg_path="ffmpeg", ffprobe_path="ffprobe", which=lambda n: f"C:/bin/{n}.exe", is_file=lambda _p: False,
    )
    assert found is None


# ---------------------------------------------------------------- ComfyUI 轮询出错文案
def test_comfy_unreachable_stage_is_readable():
    req = httpx.Request("GET", "https://comfy.example/history/x")
    assert "云机实例可能已关机" in comfy_handler.comfy_unreachable_stage(httpx.ConnectError("", request=req))
    resp = httpx.Response(502, request=req)
    stage = comfy_handler.comfy_unreachable_stage(httpx.HTTPStatusError("bad", request=req, response=resp))
    assert "HTTP 502" in stage
    assert comfy_handler.comfy_unreachable_stage(httpx.ReadTimeout("", request=req)).endswith("ComfyUI 响应超时")
    # 文案稳定：同类错误两次一样（运行时靠文案变化判断有无进展）
    assert comfy_handler.comfy_unreachable_stage(RuntimeError("x")) == comfy_handler.comfy_unreachable_stage(RuntimeError("x"))


# ---------------------------------------------------------------- 没有 ffmpeg 时 H3 成片不被判失败
class _WorkflowSession:
    def __init__(self, graph):
        self.workflow = SimpleNamespace(workflow_json=graph)

    async def get(self, model, key):
        assert model is ComfyWorkflow
        return self.workflow


@pytest.mark.asyncio
async def test_h3_align_skipped_without_ffmpeg_keeps_original(monkeypatch, tmp_path):
    def unexpected(*_a, **_k):
        raise AssertionError("没有 ffmpeg 时不应再裁帧 / 校准")

    monkeypatch.setattr(video_concat, "ffmpeg_missing_message", lambda *a, **k: "no ffmpeg")
    monkeypatch.setattr(video_concat, "trim_reference_frames", unexpected)
    monkeypatch.setattr(storage, "align_h3_duration", unexpected)
    params = {"duration": 5, "workflow_id": "wf"}
    task = SimpleNamespace(id="t", result={})
    ctx = SimpleNamespace(
        task=task, session=_WorkflowSession({"1": {"class_type": "MiniMaxH3FirstLastFrameToVideo"}}),
        param=lambda key, default=None: params.get(key, default),
    )
    path = tmp_path / "src.mp4"
    out = await comfy_handler.ComfyGenerate()._align_h3_video(ctx, path, "/src.mp4")
    assert out == (path, "/src.mp4")
    assert task.result["h3_trim_skipped"] == "no_ffmpeg"


# ---------------------------------------------------------------- ComfyUI 出素材图：进度按本批折算
class _Scalar:
    def __init__(self, value):
        self.value = value

    def scalar(self):
        return self.value


class _AssetPollSession:
    def __init__(self, counts, objects):
        self.counts = list(counts)
        self.objects = objects

    async def execute(self, _stmt):
        return _Scalar(self.counts.pop(0))

    async def get(self, model, key):
        return self.objects.get((model, key))

    async def flush(self):
        pass


def _asset_poll_ctx(progress, asset_ids, counts):
    pa = SimpleNamespace(id="a1", name="沈砚", status="generating", image_url=None, asset_id=None,
                         prompt="", project_id="p")
    child = SimpleNamespace(user_id="u", status="succeeded", result={"assets": [{"id": "g1"}]}, error=None)
    gen = SimpleNamespace(id="g1", cdn_url="/static/x.png", url="/static/x.png")
    project = SimpleNamespace(id="p", cover_url="/static/cover.png")
    session = _AssetPollSession(counts, {
        (ProjectAsset, "a1"): pa, (TaskRun, "c1"): child, (Asset, "g1"): gen, (Project, "p"): project,
    })
    payload = {"project_id": "p", "asset_ids": asset_ids}
    task = SimpleNamespace(id="t", user_id="u", progress=progress, upstream_task_id="c1",
                           result={"project_id": "p", "project_asset_id": "a1", "child_task_id": "c1"})
    return SimpleNamespace(session=session, task=task, param=lambda k, d=None: payload.get(k, d))


@pytest.mark.asyncio
async def test_comfy_asset_single_rerun_does_not_jump_to_100(monkeypatch):
    monkeypatch.setattr(comic, "invalidate_asset_visuals", AsyncMock())
    monkeypatch.setattr(comic, "_record_asset_style_hash", AsyncMock())
    monkeypatch.setattr(comic.ComicExtractAssets, "_scope_counts", staticmethod(AsyncMock(return_value=(1, 1))))
    # 项目 10 个素材、9 个早就就绪，只重出 1 张：以前 (9+1)/10 = 100% 还在跑
    ctx = _asset_poll_ctx(40, ["a1"], counts=[10, 9])
    out = await comic.ComicExtractAssets().poll(ctx)
    assert out.status == "requeued"
    assert out.progress == 99


@pytest.mark.asyncio
async def test_comfy_asset_progress_never_goes_backwards(monkeypatch):
    monkeypatch.setattr(comic, "invalidate_asset_visuals", AsyncMock())
    monkeypatch.setattr(comic, "_record_asset_style_hash", AsyncMock())
    monkeypatch.setattr(comic.ComicExtractAssets, "_scope_counts", staticmethod(AsyncMock(return_value=(2, 4))))
    # 这一批 4 张、已就绪 2 张 = 50%；轮询中已经写到 60%，不能退回去（以前按全项目 2/20 = 10%）
    ctx = _asset_poll_ctx(60, ["a1", "a2", "a3", "a4"], counts=[20, 1])
    out = await comic.ComicExtractAssets().poll(ctx)
    assert out.progress == 60


# ---------------------------------------------------------------- 网络抖动的失败文案
def test_friendly_error_transient_network_is_chinese_and_retryable():
    from app.services.tasks.handlers._shared import friendly_error

    req = httpx.Request("POST", "https://comfy.example/prompt")
    msg = friendly_error(httpx.ConnectError("", request=req))
    assert msg.startswith("网络连接失败或超时") and "ConnectError" in msg
    assert msg.retryable is True


# ---------------------------------------------------------------- ComfyUI 连不上：不再无限挂起
def _poll_ctx(result):
    task = SimpleNamespace(id="t", user_id="u", progress=42, result=result)
    return SimpleNamespace(task=task, session=None, param=lambda k, d=None: None)


@pytest.mark.asyncio
async def test_comfy_poll_keeps_waiting_briefly_then_fails(monkeypatch):
    req = httpx.Request("GET", "https://comfy.example/history/x")

    async def down(self, ctx):
        raise httpx.ConnectError("", request=req)

    monkeypatch.setattr(comfy_handler.ComfyGenerate, "_poll_remote", down)
    ctx = _poll_ctx({"mode": "remote"})
    first = await comfy_handler.ComfyGenerate().poll(ctx)
    assert first.status == "running" and "云机实例可能已关机" in first.stage
    assert "comfy_unreachable_since" in ctx.task.result

    ctx.task.result["comfy_unreachable_since"] -= comfy_handler.COMFY_UNREACHABLE_FAIL_SEC + 1
    out = await comfy_handler.ComfyGenerate().poll(ctx)
    assert out.status == "failed"
    assert "已连续" in out.error and "重试" in out.error
    assert out.retryable is True


@pytest.mark.asyncio
async def test_comfy_poll_success_clears_unreachable_mark(monkeypatch):
    from app.services.tasks.context import TaskOutcome

    async def ok(self, ctx):
        return TaskOutcome.progress_only(progress=50, stage="采样中")

    monkeypatch.setattr(comfy_handler.ComfyGenerate, "_poll_remote", ok)
    ctx = _poll_ctx({"mode": "remote", "comfy_unreachable_since": 1.0})
    out = await comfy_handler.ComfyGenerate().poll(ctx)
    assert out.status == "running"
    assert "comfy_unreachable_since" not in ctx.task.result


# ---------------------------------------------------------------- 没有 ffprobe 时音乐不被丢掉
@pytest.mark.asyncio
async def test_music_kept_without_ffprobe(monkeypatch, tmp_path):
    from app.services.tasks.handlers import audio as audio_handler

    entry = SimpleNamespace(capabilities={"audio_protocol": "acemusic"}, provider_key="ace", upstream_model="ace")
    monkeypatch.setattr(audio_handler, "pick_model", AsyncMock(return_value=entry))
    monkeypatch.setattr(audio_handler, "get_ark_client", lambda _k: object())
    monkeypatch.setattr(audio_handler, "generate_music", AsyncMock(return_value=SimpleNamespace(data=b"mp3", fmt="mp3")))
    path = tmp_path / "music.mp3"
    monkeypatch.setattr(storage, "save_bytes", lambda *a, **k: (path, "/static/music.mp3"))

    def no_probe(*_a, **_k):
        raise AssertionError("没有 ffprobe 时不应再探测时长")

    monkeypatch.setattr(storage, "probe_audio", no_probe)
    monkeypatch.setattr(video_concat, "ffmpeg_missing_message", lambda *a, **k: "no ffmpeg")
    made = AsyncMock(return_value=SimpleNamespace(id="a1", cdn_url="/static/music.mp3", duration_sec=None))
    monkeypatch.setattr(audio_handler, "make_asset", made)
    params = {"prompt": "古风", "duration": 30}
    ctx = SimpleNamespace(session=None, task=SimpleNamespace(id="t", user_id="u"),
                          param=lambda k, d=None: params.get(k, d))
    out = await audio_handler.AudioGenerate().run(ctx)
    assert out.status == "succeeded", out.error
    assert out.result["duration"] == 30.0
    assert made.await_args.kwargs["params"]["duration_unverified"] is True
