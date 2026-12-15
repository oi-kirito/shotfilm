"""p02：H3 首尾裁帧结果写进 ComfyUI 子任务最终 result（含 0 帧/跳过原因）。离线，不调上游。"""
import asyncio
from types import SimpleNamespace

from app.services.tasks.handlers import comfyui as mod

H = mod.ComfyGenerate


def _ctx(result=None, params=None):
    params = params or {}
    task = SimpleNamespace(id="t1", result=result)
    return SimpleNamespace(task=task, param=lambda k, d=None: params.get(k, d))


def test_trim_result_keeps_zero_frames():
    ctx = _ctx({"h3_leading_trim_frames": 0, "h3_trailing_trim_frames": 0, "prompt_id": "x"})
    assert H._h3_trim_result(ctx) == {"h3_leading_trim_frames": 0, "h3_trailing_trim_frames": 0}


def test_trim_result_empty_when_absent():
    assert H._h3_trim_result(_ctx({})) == {}
    assert H._h3_trim_result(_ctx(None)) == {}


def test_note_merges():
    ctx = _ctx({"a": 1})
    H._note_h3_trim(ctx, h3_trim_skipped="no_duration")
    assert ctx.task.result == {"a": 1, "h3_trim_skipped": "no_duration"}


def test_align_without_duration_records_skip():
    ctx = _ctx({}, {})
    out = asyncio.run(H._align_h3_video(object.__new__(H), ctx, "p", "u"))
    assert out == ("p", "u")
    assert H._h3_trim_result(ctx) == {"h3_trim_skipped": "no_duration"}
