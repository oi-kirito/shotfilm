"""生图进度：估算函数（单调、封顶、批量折算）+ 节流写库 + 失败保留进度。"""

import asyncio
from types import SimpleNamespace

import pytest

from app.services.tasks import progress as prog
from app.services.tasks.context import TaskOutcome
from app.services.tasks.progress import (
    ESTIMATE_CAP,
    SUBMIT_PROGRESS,
    ProgressTicker,
    batch_progress,
    estimate_progress,
    expected_image_seconds,
    image_item_progress,
    image_progress_compute,
    image_wait_stage,
)


@pytest.mark.parametrize("expected", [3, 15, 30, 60, 90, 600])
def test_estimate_is_monotonic_and_capped(expected):
    values = [estimate_progress(t / 4, expected) for t in range(0, expected * 4 * 6)]
    assert values[0] == SUBMIT_PROGRESS
    assert all(b >= a for a, b in zip(values, values[1:]))
    assert max(values) <= ESTIMATE_CAP
    # 等到预计耗时的一半时已经明显在走，不会一直停在起点
    assert estimate_progress(expected / 2, expected) >= 35
    # 远超预计耗时也不会自己走到 100
    assert estimate_progress(expected * 1000, expected) == ESTIMATE_CAP


def test_estimate_handles_bad_inputs():
    assert estimate_progress(-5, 30) == SUBMIT_PROGRESS
    assert SUBMIT_PROGRESS <= estimate_progress(10, 0) <= ESTIMATE_CAP
    assert estimate_progress(10, 30, start=50, cap=40) == 50


def test_batch_progress_counts_finished_images():
    assert batch_progress(0, 4) == 0
    assert batch_progress(1, 4) == 25
    assert batch_progress(2, 4, 50) == 62
    assert batch_progress(3, 4, 100) == 99  # 最后一张还没真正落库，不显示 100
    assert batch_progress(4, 4) == 100
    assert batch_progress(9, 4) == 100
    assert batch_progress(0, 0, 50) == 50  # total 非法按 1 张算


def test_batch_progress_is_monotonic_across_images():
    total, expected, seq = 3, 20, []
    for done in range(total):
        for t in range(0, 200):
            inner = estimate_progress(t / 2, expected)
            seq.append(batch_progress(done, total, inner))
        seq.append(batch_progress(done + 1, total))
    assert all(b >= a for a, b in zip(seq, seq[1:]))
    assert seq[-1] == 100


def test_real_upstream_progress_maps_into_estimate_band():
    assert image_item_progress(0, 0, 30)[0] == SUBMIT_PROGRESS
    assert image_item_progress(0, 100, 30)[0] == ESTIMATE_CAP
    value, stage = image_item_progress(999, 50, 30)
    assert SUBMIT_PROGRESS < value < ESTIMATE_CAP
    assert "上游进度 50%" in stage


def test_stage_text_is_chinese_and_stable():
    assert image_wait_stage(1, 30) == "正在生成 · 预计约 30 秒"
    assert image_wait_stage(29, 30) == image_wait_stage(2, 30)  # 不随秒数跳动
    assert image_wait_stage(31, 30) == "正在生成 · 比预计慢，请稍候"


def test_expected_seconds_priority():
    prog._observed.clear()
    assert expected_image_seconds("gpt-image-2.6", "grsai", mock=True) == 3.0
    assert expected_image_seconds("gpt-image-2.6", None) == 60.0
    assert expected_image_seconds("anything", "muse2api") == 90.0
    assert expected_image_seconds("unknown-model") == prog.DEFAULT_IMAGE_SECONDS
    assert expected_image_seconds("gpt-image-2.6", override=12) == 12.0
    prog.record_image_seconds("gpt-image-2.6", 40)
    assert expected_image_seconds("gpt-image-2.6", None) == 40.0
    prog.record_image_seconds("gpt-image-2.6", 50)
    assert 40 < expected_image_seconds("gpt-image-2.6", None) < 50
    prog._observed.clear()


@pytest.mark.asyncio
async def test_ticker_throttles_writes_and_never_goes_back(monkeypatch):
    writes: list[tuple[int, str]] = []

    async def fake_write(self, progress, stage):
        writes.append((progress, stage))

    monkeypatch.setattr(ProgressTicker, "_write", fake_write)
    compute = image_progress_compute(1.0, done=1, total=2)
    async with ProgressTicker("task-1", compute, floor=60, interval=0.2) as ticker:
        await asyncio.sleep(1.1)
    assert writes, "等待期间应该至少写一次进度"
    assert len(writes) <= 7  # 1.1s / 0.2s 节流，不会每次估算都写库
    values = [p for p, _ in writes]
    assert values[0] >= 60  # floor：不低于开始时库里已有的进度
    assert all(b >= a for a, b in zip(values, values[1:]))
    assert all(v < 100 for v in values)
    assert ticker.progress == values[-1]


@pytest.mark.asyncio
async def test_ticker_skips_unchanged_values(monkeypatch):
    writes = []

    async def fake_write(self, progress, stage):
        writes.append(progress)

    monkeypatch.setattr(ProgressTicker, "_write", fake_write)
    async with ProgressTicker("t", lambda _e, _r: (42, "正在生成"), interval=0.05):
        await asyncio.sleep(0.4)
    assert writes == [42]


@pytest.mark.asyncio
async def test_ticker_write_failure_does_not_break_generation(monkeypatch):
    async def broken_write(self, progress, stage):
        raise RuntimeError("database is locked")

    monkeypatch.setattr(ProgressTicker, "_write", broken_write)
    async with ProgressTicker("t", image_progress_compute(30), interval=0.05) as ticker:
        await asyncio.sleep(0.15)
    assert ticker.writes == 0
    assert ticker.progress >= SUBMIT_PROGRESS


@pytest.mark.asyncio
async def test_ticker_uses_real_upstream_progress(monkeypatch):
    async def fake_write(self, progress, stage):
        pass

    monkeypatch.setattr(ProgressTicker, "_write", fake_write)
    ticker = ProgressTicker("t", image_progress_compute(600), interval=10)
    ticker.report(70)
    ticker.report(40)  # 上游抖动不让进度倒退
    progress, stage = ticker.snapshot()
    assert progress == image_item_progress(0, 70, 600)[0]
    assert "上游进度 70%" in stage


@pytest.mark.asyncio
async def test_failed_outcome_keeps_last_progress():
    from app.services.tasks.runtime import TaskRuntime

    events = []
    session = SimpleNamespace(add=events.append)
    task = SimpleNamespace(
        id="t", progress=47, stage="正在生成 · 预计约 60 秒", upstream_task_id=None,
        asset_ids=[], attempts=1, max_attempts=1, task_type="generate",
        status="running", error=None, finished_at=None, lease_expires_at=None, result=None,
    )
    await TaskRuntime()._apply(session, task, TaskOutcome.fail("上游超时"), phase="run")
    assert task.status == "failed"
    assert task.progress == 47
    assert task.error == "上游超时"


@pytest.mark.asyncio
async def test_gemini_queue_reports_wait_and_releases(monkeypatch):
    monkeypatch.setattr(prog, "_gemini_image_slot", asyncio.Semaphore(2))
    waiting = asyncio.Event()

    async def write(self, progress, stage):
        if progress == 12 and "排队" in stage:
            waiting.set()

    monkeypatch.setattr(ProgressTicker, "_write", write)

    async def second():
        async with prog.image_slot("gemini-web-image", "second", 12):
            return True

    async with (
        prog.image_slot("gemini-web-image", "first", 0),
        prog.image_slot("gemini-web-image", "parallel", 0),
    ):
        task = asyncio.create_task(second())
        await asyncio.wait_for(waiting.wait(), 2)
        assert not task.done()
        async with prog.image_slot("other", "other", 0):
            assert not task.done()
    assert await asyncio.wait_for(task, 2)

@pytest.mark.asyncio
async def test_gemini_batch_parallel_order(monkeypatch):
    from unittest.mock import AsyncMock
    from app.services.tasks.handlers import image

    monkeypatch.setattr(image, "GEMINI_WEB_CONCURRENCY", 2)
    monkeypatch.setattr(prog, "_gemini_image_slot", asyncio.Semaphore(2))
    monkeypatch.setattr(ProgressTicker, "_write", AsyncMock())
    session = AsyncMock()
    session.execute.return_value = SimpleNamespace(scalar=lambda: 0)
    ctx = SimpleNamespace(session=session, task=SimpleNamespace(id="t", user_id="u", progress=0),
                          param={"count": 2, "prompt": "a cup"}.get)
    entry = SimpleNamespace(upstream_model="gemini-web-image", provider_key="local", capabilities={})
    monkeypatch.setattr(image, "pick_model", AsyncMock(return_value=entry))
    monkeypatch.setattr(image, "ref_urls", AsyncMock(return_value=[]))
    monkeypatch.setattr(image, "get_ark_client", lambda _: None)
    second = asyncio.Event()
    started = []

    async def generate(*args, **kwargs):
        index = len(started)
        started.append(index)
        if index == 0:
            await asyncio.wait_for(second.wait(), 2)
        else:
            second.set()
        return SimpleNamespace(data=bytes([index]))

    async def save(*args, url, params, **kwargs):
        assert params["index"] == int(url) + 1
        return SimpleNamespace(id=url, cdn_url=url, width=512, height=512)

    monkeypatch.setattr(image, "generate_image", generate)
    monkeypatch.setattr(image.storage, "save_bytes", lambda _, data, **kw: ("path", str(data[0])))
    monkeypatch.setattr(image, "make_asset", save)
    outcome = await image.ImageGenerate()._run(ctx)
    assert outcome.asset_ids == ["0", "1"]
    assert outcome.result["count"] == 2
