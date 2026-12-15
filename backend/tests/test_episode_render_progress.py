"""P8 进度对齐：整集出片父任务按「已完成镜数 + 在出片段完成度」加权；拆镜在一键成片 / 整集出片里平滑走进度。

前端 lib/taskFamily.ts 的 episodeRenderPercent 是同一个算法（taskFamily.test.ts 里有同样的数）。
"""

from types import SimpleNamespace

import pytest

from app.services.tasks.progress import (
    EPISODE_RENDER_HI,
    EPISODE_RENDER_LO,
    TextProgress,
    child_render_fraction,
    episode_render_progress,
)


def test_episode_render_progress_matches_frontend_numbers():
    assert episode_render_progress(0, 8, []) == EPISODE_RENDER_LO == 55
    assert episode_render_progress(4, 8, []) == 75
    assert episode_render_progress(2, 8, [(2, 0.5)]) == 70
    assert episode_render_progress(7, 8, [(1, 0.99)]) == 94
    assert episode_render_progress(8, 8, [(1, 0.99)]) == EPISODE_RENDER_HI
    # 和前端 taskFamily.test.ts 的例子同一个数：55 + 40 × (2 + 2×0.73 + 0.3) / 8 → 73
    assert episode_render_progress(2, 8, [(2, 0.73), (1, 0.3)], floor=65) == 73


def test_episode_render_progress_never_goes_back():
    assert episode_render_progress(2, 8, [(2, 0.5)], floor=80) == 80
    values, floor = [], 0
    for completed, frac in [(0, 0.0), (0, 0.2), (0, 0.6), (0, 0.97), (1, 0.0), (1, 0.4), (2, 0.0)]:
        floor = episode_render_progress(completed, 4, [(1, frac)], floor=floor)
        values.append(floor)
    assert values == sorted(values)
    # 片段在出的那几分钟父任务也在走（以前一直停在 55）
    assert values[3] > values[0]


def test_single_clip_scope_uses_clip_progress_directly():
    # 范围里只有这一个片段（单镜重出 / 一集只有一段）：和片段卡同一个数
    assert episode_render_progress(0, 2, [(2, 0.42)]) == 42
    assert episode_render_progress(0, 2, [(2, 0.42)], floor=50) == 50
    assert episode_render_progress(0, 2, [(2, 0.995)]) == 99


def test_child_render_fraction_sources():
    assert child_render_fraction(comfy_progress=73) == pytest.approx(0.73)
    assert child_render_fraction(comfy_progress=100) == pytest.approx(0.99)
    assert child_render_fraction(comfy_done=True) == pytest.approx(0.99)
    assert child_render_fraction(clip_progress=50) == pytest.approx(0.5)
    assert child_render_fraction(clip_progress="bad") == 0.0
    # 片段任务自己的 progress（起点 55）不当完成度用
    assert child_render_fraction(child_progress=55) == 0.0


def test_text_progress_band_maps_into_slice():
    clock = SimpleNamespace(now=0.0)
    tracker = TextProgress(label="正在拆分镜", kind="storyboard", band=(4, 15), clock=lambda: clock.now)
    tracker.step(lo=6, hi=90, done=0, total=1)
    first = tracker.compute()[0]
    clock.now = tracker.expected  # 到预计耗时
    later = tracker.compute()[0]
    clock.now = tracker.expected * 20
    last = tracker.compute()[0]
    assert 4 <= first <= later <= last < 15
    assert tracker.map(100) == 15 and tracker.map(0) == 4
    assert tracker.at_least(15) == 15
    # 没有 band 时和以前一样
    plain = TextProgress(label="x", kind="storyboard", clock=lambda: 0.0)
    assert plain.map(42) == 42


class _Session:
    def __init__(self, rows):
        self.rows = rows

    async def get(self, _model, key):
        return self.rows.get(key)


def _task(**kw):
    base = dict(user_id="u", status="awaiting_poll", progress=0, stage="", result={})
    base.update(kw)
    return SimpleNamespace(**base)


@pytest.mark.asyncio
async def test_render_child_fraction_reads_comfy_grandchild():
    from app.services.tasks.handlers import comic

    rows = {
        "c1": _task(progress=55, stage="第 1 段采样 4/4 步", result={"comfy_child_task_id": "g1"}),
        "g1": _task(progress=73, stage="第 2 段采样 3/5 步"),
        "c2": _task(progress=55, stage="正在保存", result={"comfy_child_task_id": "g2"}),
        "g2": _task(status="succeeded", progress=100),
        "c3": _task(progress=70, stage="片段 3 渲染中", result={"clip_progress": 40}),
        "c4": _task(progress=55, stage="ComfyUI 正在生成首帧"),
    }
    session = _Session(rows)
    frac, stage = await comic._render_child_fraction(session, "c1")
    assert frac == pytest.approx(0.73) and stage == "第 2 段采样 3/5 步"
    frac, _ = await comic._render_child_fraction(session, "c2")
    assert frac == pytest.approx(0.99)
    frac, _ = await comic._render_child_fraction(session, "c3")
    assert frac == pytest.approx(0.4)
    frac, stage = await comic._render_child_fraction(session, "c4")
    assert frac == 0.0 and stage == "ComfyUI 正在生成首帧"
    assert await comic._render_child_fraction(session, "missing") == (0.0, "")
