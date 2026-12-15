"""上游限流（429）要退避重试，不能把整轮出片判死。

实测（2026-10-11 线上刀剑神域）：一集 19 镜跑到第 7 镜撞上「上游限流：请求过于频繁」，
任务直接 failed，剩下 12 镜全没跑 —— 一条几分钟的出片链路不该被一次 429 打断。
"""

from types import SimpleNamespace

import httpx
import pytest

from app.services.ark import ArkError
from app.services.tasks.context import STATUS_REQUEUE, TaskOutcome
from app.services.tasks.handlers.comic import (
    ComicRenderEpisode,
    RATE_LIMIT_DELAYS,
    _is_rate_limit,
    rate_limit_outcome,
)


@pytest.mark.asyncio
async def test_video_download_gateway_errors_retry_the_same_job(monkeypatch):
    task = SimpleNamespace(result={}, progress=72, upstream_task_id="submitted-video")
    ctx = SimpleNamespace(task=task)
    seen = []

    async def poll(_self, context):
        seen.append(context.task.upstream_task_id)
        if len(seen) <= 2:
            response = httpx.Response(503, request=httpx.Request("GET", "https://cdn.invalid/video.mp4"))
            response.raise_for_status()
        return TaskOutcome.progress_only(progress=76)

    monkeypatch.setattr(ComicRenderEpisode, "_poll", poll)
    handler = ComicRenderEpisode()
    assert (await handler.poll(ctx)).poll_after_sec == 8
    assert (await handler.poll(ctx)).poll_after_sec == 15
    assert (await handler.poll(ctx)).progress == 76
    assert task.result == {}
    assert seen == ["submitted-video"] * 3


def test_429_is_recognised():
    assert _is_rate_limit(
        ArkError("上游限流：请求过于频繁，请稍后重试", status_code=429)
    )


def test_rate_limit_is_recognised_even_without_status_code():
    """有的渠道把限流写进文案里，没给状态码也认。"""
    assert _is_rate_limit(ArkError("上游限流：请求过于频繁，请稍后重试"))


def test_other_errors_are_not_rate_limits():
    assert not _is_rate_limit(ArkError("上游服务异常（503），请稍后重试", status_code=503))
    assert not _is_rate_limit(ValueError("分集不存在"))


def test_retry_later_carries_the_delay():
    out = TaskOutcome.retry_later(60, progress=42, stage="上游限流，60 秒后继续")
    assert out.status == STATUS_REQUEUE
    assert out.retry_after_sec == 60
    assert out.progress == 42


def test_backoff_grows_then_gives_up():
    ctx = SimpleNamespace(task=SimpleNamespace(result=None, progress=55))
    delays: list[float] = []
    for _ in range(len(RATE_LIMIT_DELAYS) + 2):
        out = rate_limit_outcome(ctx, ArkError("429", status_code=429))
        if out is None:
            break
        delays.append(out.retry_after_sec)
    assert delays == list(RATE_LIMIT_DELAYS)
    # 梯度用完：交给调用方判失败（不再无限重试）
    assert rate_limit_outcome(ctx, ArkError("429", status_code=429)) is None


def test_backoff_counter_survives_across_rounds():
    """计数存在 task.result 里：退避过一次之后下一次从更大的间隔开始。"""
    ctx = SimpleNamespace(task=SimpleNamespace(result=None, progress=55))
    first = rate_limit_outcome(ctx, ArkError("429", status_code=429))
    second = rate_limit_outcome(ctx, ArkError("429", status_code=429))
    assert first.retry_after_sec == RATE_LIMIT_DELAYS[0]
    assert second.retry_after_sec == RATE_LIMIT_DELAYS[1]
    assert ctx.task.result["rate_limit_wait"] == 2
