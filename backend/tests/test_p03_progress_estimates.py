"""p03：官方模式英文稿 / 拆镜预计时长贴近实测；整集出片在上游不报进度时按已跑时间推进（离线，不调上游）。"""

from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest

from app.services.tasks import progress as prog


def test_official_h3_kind_about_90_seconds():
    assert 80 <= prog.default_text_seconds("official_h3", units=5) <= 100
    assert prog.default_text_seconds("official_h3", units=5) > prog.default_text_seconds("h3_compile", units=5) * 2


def test_storyboard_estimates_near_measured():
    assert 180 <= prog.default_text_seconds("storyboard_plan", chars=3000) <= 260
    assert 45 <= prog.default_text_seconds("storyboard", chars=500) <= 75


def test_elapsed_render_fraction_moves_but_caps():
    assert prog.elapsed_render_fraction(0) == 0.0
    assert prog.elapsed_render_fraction("bad") == 0.0
    mid = prog.elapsed_render_fraction(240)
    full = prog.elapsed_render_fraction(480)
    late = prog.elapsed_render_fraction(5000)
    assert 0 < mid < full <= late <= prog.RENDER_ELAPSED_CAP
    assert full == pytest.approx(0.8)
    # 1 段在出、前面已完成：父任务不再停在「已完成镜数」那一格
    assert prog.episode_render_progress(2, 5, [(1, mid)]) > prog.episode_render_progress(2, 5, [(1, 0.0)])


class _Session:
    def __init__(self, rows):
        self.rows = rows

    async def get(self, _model, key):
        return self.rows.get(key)


@pytest.mark.asyncio
async def test_render_child_fraction_uses_elapsed_without_upstream_progress():
    from app.services.tasks.handlers import comic

    started = datetime.now(timezone.utc) - timedelta(seconds=240)
    rows = {
        "a": SimpleNamespace(user_id="u", status="awaiting_poll", progress=55, stage="片段 2 渲染中",
                             result={}, started_at=started, created_at=started),
        "b": SimpleNamespace(user_id="u", status="awaiting_poll", progress=55, stage="",
                             result={"clip_progress": 10}, started_at=started, created_at=started),
        "c": SimpleNamespace(user_id="u", status="failed", progress=55, stage="",
                             result={}, started_at=started, created_at=started),
    }
    frac, stage = await comic._render_child_fraction(_Session(rows), "a")
    assert 0.3 < frac < 0.6 and stage == "片段 2 渲染中"
    # 上游报了进度就用上游的
    frac, _ = await comic._render_child_fraction(_Session(rows), "b")
    assert frac == pytest.approx(0.1)
    frac, _ = await comic._render_child_fraction(_Session(rows), "c")
    assert frac == 0.0
