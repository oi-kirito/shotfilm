"""p05：素材风格 hash 过期判断 + 英文稿预编译防抖 / 官方模式不排队（离线）。"""

from __future__ import annotations

import asyncio
from datetime import datetime, timezone
from types import SimpleNamespace

from app.services import style_presets as sp
from app.services.h3_compile_cache import debounced_run_at, merge_precompile_payload


def test_style_hash_record_and_compare():
    project = SimpleNamespace(config_json={"style_key": "x"})
    sp.record_asset_style(project, "a1", "国漫风格， 干净线条")
    assert project.config_json["style_key"] == "x"
    # style_hash 只把连续空白压成一个、去掉首尾空白（"a  b" == " a b "），不会删掉词间空白
    assert not sp.asset_style_stale_by_hash(project.config_json, "a1", "  国漫风格，   干净线条\n")
    assert sp.asset_style_stale_by_hash(project.config_json, "a1", "写实电影感")
    # 没记录过的素材不判过期（不再按提示词文字猜）
    assert not sp.asset_style_stale_by_hash(project.config_json, "a2", "写实电影感")
    assert not sp.asset_style_stale_by_hash(None, "a1", "x")


def test_precompile_merge_dedupes_clips():
    merged = merge_precompile_payload(None, project_id="p", episode_id="e", clip_ids=["c1"])
    merged = merge_precompile_payload(merged, project_id="p", episode_id="e", clip_ids=["c1", "c2"])
    merged = merge_precompile_payload(merged, project_id="p", episode_id="e", clip_ids=["c1"])
    assert merged["clip_ids"] == ["c1", "c2"]
    now = datetime(2026, 1, 1, tzinfo=timezone.utc)
    assert (debounced_run_at(now, 6) - now).total_seconds() == 6


def test_official_mode_not_queued(monkeypatch):
    from app.services import h3_official
    from app.services.tasks.handlers import h3_precompile as h

    async def fake_u24(*a, **k):
        return object()

    monkeypatch.setattr(h, "u24_text_workflow", fake_u24)
    monkeypatch.setattr(h3_official, "prompt_mode", lambda project: "official")
    assert asyncio.run(h.h3_text_workflow(None, "u", SimpleNamespace(config_json={}))) is None
    monkeypatch.setattr(h3_official, "prompt_mode", lambda project: "fast")
    assert asyncio.run(h.h3_text_workflow(None, "u", SimpleNamespace(config_json={}))) is not None
