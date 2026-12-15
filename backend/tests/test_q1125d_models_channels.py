"""打磨 4（11-25）模型与渠道：B1 档位标实际像素、B3 删渠道连带删模型 + 清理孤儿模型。

全部离线：独立的 SQLite 临时库 + 临时备份目录，不调模型、不发网络请求、不碰 .env 里的真实库。
"""

from __future__ import annotations

import json
from types import SimpleNamespace

import pytest
import pytest_asyncio
from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.api import catalog as catalog_api
from app.models import CanvasDocument, ModelEntry, ModelProvider, Project, ProjectCanvas, TaskRun
from app.models.base import Base
from app.services import image_size_preview as isp
from app.services import model_catalog, model_cleanup, providers
from app.services.tasks.handlers import _shared


# ============================================================ B1：档位 → 实际像素


@pytest.mark.parametrize(
    "caps, provider_key",
    [
        ({}, "ark"),
        ({"image_protocol": "grsai"}, "openai-x"),
        ({}, "grsai"),
        ({}, "grsai-2"),
        ({}, "grsai_backup"),
        ({"image_protocol": "aggregator"}, "lk"),
        ({"image_protocol": "media"}, "m"),
        ({}, "agnes"),
    ],
)
def test_image_protocol_matches_shared(caps, provider_key):
    entry = SimpleNamespace(capabilities=caps, provider_key=provider_key)
    assert isp.image_protocol_for(caps, provider_key) == (_shared.image_protocol_of(entry) or "").lower()


def test_ark_exact_pixels_follow_long_edge():
    """B1-B（打磨 5）：方舟档位按长边 1024/2048/4096，和出图时 ark_request_size 同一口径。"""
    from app.services.ark_image_size import ark_request_size

    specs = {"size": ["1K", "2K", "4K"], "ratio": ["1:1", "16:9", "9:16"]}
    out = isp.build_size_preview(capabilities={}, specs=specs, provider_key="ark", provider_protocol="ark")
    assert out["mode"] == "exact"
    assert out["table"]["2K"]["16:9"] == "2048x1152"
    for tier in ("1K", "2K", "4K"):
        for ratio in _shared._RATIO_WH:
            assert out["table"][tier][ratio] == ark_request_size("x", tier, ratio)
    assert "adjusted" not in out  # 认不出代际的模型不夹范围


def test_grsai_marks_model_decides_with_requested_sizes():
    out = isp.build_size_preview(
        capabilities={"image_protocol": "grsai"}, specs={"size": ["1K", "2K"]},
        provider_key="grsai", provider_protocol="openai",
    )
    assert out["mode"] == "model_decides"
    assert out["min_side"] == 1024
    assert "1024" in out["note"]
    assert out["table"]["1K"]["1:1"] == _shared.size_for("1K", "1:1") == "768x768"


@pytest.mark.parametrize(
    "caps, transport, mode",
    [
        ({}, "openai", "tier"),
        ({"image_protocol": "aggregator"}, "openai", "tier"),
        ({"image_protocol": "media"}, "ark", "tier"),
        ({"image_protocol": "muse2api"}, "openai", "ratio_only"),
        ({}, "muse2api", "ratio_only"),
    ],
)
def test_non_pixel_protocols_do_not_invent_numbers(caps, transport, mode):
    out = isp.build_size_preview(capabilities=caps, specs={}, provider_key="x", provider_protocol=transport)
    assert out["mode"] == mode
    assert out["table"] == {}


def test_declared_minimum_scales_up_and_marks_adjusted():
    out = isp.build_size_preview(
        capabilities={"min_image_pixels": 1280 * 720}, specs={"size": ["1K", "2K"]},
        provider_key="ark", provider_protocol="ark",
    )
    assert out["table"]["1K"]["16:9"] == "1280x720"
    assert out["adjusted"]["1K"]["16:9"] == "1024x576"
    assert out["table"]["1K"]["1:1"] == "1024x1024" and "1:1" not in out["adjusted"]["1K"]
    assert out["note"]


def test_scale_up_to_minimum():
    assert isp.scale_up_to_minimum(768, 768, min_side=1024) == (1024, 1024)
    assert isp.scale_up_to_minimum(1280, 720, min_side=1024) == (1824, 1024)
    assert isp.scale_up_to_minimum(1280, 720, min_pixels=1280 * 720) == (1280, 720)
    w, h = isp.scale_up_to_minimum(960, 540, min_pixels=1280 * 720)
    assert w * h >= 1280 * 720 and w % 8 == 0 and h % 8 == 0


def test_preview_never_raises():
    def boom(*_a):
        raise RuntimeError("x")

    assert isp.build_size_preview(capabilities={}, specs={"size": ["3K"]}, provider_key="ark",
                                  provider_protocol="ark", size_fn=boom, known_ratios=["1:1"]) is None


def test_specs_copy_is_not_mutated():
    raw = {"size": ["2K"], "ratio": ["1:1"]}
    img = SimpleNamespace(scene="image_generation", specs=raw, capabilities={}, provider_key="ark")
    out = isp.specs_with_size_preview(img, "ark")
    assert "size_pixels" in out and "size_pixels" not in raw
    vid = SimpleNamespace(scene="video_generation", specs={"duration": [5]}, capabilities={}, provider_key="ark")
    assert isp.specs_with_size_preview(vid, "ark") == {"duration": [5]}


# ============================================================ 临时库


@pytest_asyncio.fixture
async def factory(tmp_path):
    engine = create_async_engine(f"sqlite+aiosqlite:///{tmp_path / 'b3.db'}")
    sessions = async_sessionmaker(engine, expire_on_commit=False, autoflush=False)
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    try:
        yield sessions
    finally:
        await engine.dispose()


@pytest.fixture
def backups(tmp_path, monkeypatch):
    folder = tmp_path / "backups"
    monkeypatch.setattr(model_cleanup, "backup_dir", lambda: folder)
    return folder


def _entry(eid: str, provider_key: str, upstream: str, scene: str = "image_generation", **kw) -> ModelEntry:
    return ModelEntry(
        id=eid, provider_key=provider_key, scene=scene, display_name=upstream, upstream_model=upstream,
        is_default=kw.pop("is_default", False), enabled=True, sort_order=kw.pop("sort_order", 10),
        capabilities=kw.pop("capabilities", {}), access={}, specs=kw.pop("specs", {}), price_multiplier=1.0,
    )


async def _seed(factory):
    async with factory.begin() as s:
        s.add(ModelProvider(key="grsai", name="grsai", base_url="https://g", protocol="openai",
                            enabled=True, api_key_enc="k", sort_order=1, mock_mode="off"))
        s.add(ModelProvider(key="ark2", name="方舟二号", base_url="https://a", protocol="ark",
                            enabled=True, api_key_enc="k", sort_order=2, mock_mode="off"))
        s.add_all([
            _entry("free", "ark", "seedream-free"),
            _entry("proj", "ark", "seedream-proj"),
            _entry("canvas", "ark", "seedream-canvas"),
            _entry("live", "ark", "seedance-live", scene="video_generation"),
            _entry("donetask", "ark", "seedance-done", scene="video_generation"),
            _entry("g1", "grsai", "gpt-image-2", capabilities={"image_protocol": "grsai"},
                   specs={"size": ["1K", "2K"], "ratio": ["1:1"]}),
            _entry("a1", "ark2", "seedream-a", specs={"size": ["2K"], "ratio": ["16:9"]}),
            _entry("a2", "ark2", "seedream-b"),
        ])
        s.add(Project(id="p1", user_id="u", title="雨夜书店",
                      config_json={"asset_model": "ark:seedream-proj", "nested": {"x": ["ark2:seedream-b"]}}))
        s.add(ProjectCanvas(id="c1", project_id="p1",
                            graph_json={"nodes": [{"data": {"model_str": "ark:seedream-canvas"}}]}))
        s.add(CanvasDocument(id="d1", user_id="u", graph_json={"nodes": []}))
        s.add(TaskRun(id="t1", user_id="u", domain="video", task_type="generate", status="running",
                      payload={"model_str": "ark:seedance-live"}))
        s.add(TaskRun(id="t2", user_id="u", domain="video", task_type="generate", status="succeeded",
                      payload={"model_str": "ark:seedance-done"}))


def test_find_strings_exact_only():
    wanted = {"ark:a"}
    assert model_cleanup.find_strings({"x": [{"y": "ark:a"}], "z": "ark:ab"}, wanted) == {"ark:a"}
    assert model_cleanup.find_strings("prefix ark:a", wanted) == set()


@pytest.mark.asyncio
async def test_references_cover_project_canvas_and_active_tasks(factory):
    await _seed(factory)
    async with factory() as s:
        refs = await model_cleanup.model_references(
            s, ["ark:seedream-proj", "ark:seedream-canvas", "ark:seedance-live", "ark:seedance-done", "ark:seedream-free"]
        )
    assert refs["ark:seedream-proj"] == ["项目「雨夜书店」的设置"]
    assert refs["ark:seedream-canvas"] == ["项目「雨夜书店」的画布"]
    assert refs["ark:seedance-live"][0].startswith("进行中的任务")
    assert "ark:seedance-done" not in refs  # 已结束的任务不算引用
    assert "ark:seedream-free" not in refs


@pytest.mark.asyncio
async def test_orphan_plan_keeps_referenced(factory):
    await _seed(factory)
    async with factory() as s:
        plan = await model_cleanup.orphan_plan(s, env_fallback=False)
    assert plan["missing_providers"] == ["ark"]
    assert set(plan["delete_ids"]) == {"free", "donetask"}
    kept = {i["id"]: i["keep_reason"] for i in plan["items"] if not i["deletable"]}
    assert set(kept) == {"proj", "canvas", "live"}
    assert all(kept.values())
    assert "_rows" not in model_cleanup.public_plan(plan)
    json.dumps(model_cleanup.public_plan(plan), ensure_ascii=False)  # 能直接当接口返回


@pytest.mark.asyncio
async def test_orphan_plan_env_fallback_deletes_nothing(factory):
    await _seed(factory)
    async with factory() as s:
        plan = await model_cleanup.orphan_plan(s, env_fallback=True)
    assert plan["delete_count"] == 0 and plan["keep_count"] == 5
    assert all(i["keep_reason"] == model_cleanup.ENV_FALLBACK_REASON for i in plan["items"])


@pytest.mark.asyncio
async def test_delete_with_backup_writes_rows_first(factory, backups):
    await _seed(factory)
    async with factory() as s:
        plan = await model_cleanup.orphan_plan(s, env_fallback=False)
        rows = [r for r in plan["_rows"] if r.id in plan["delete_ids"]]
        done = await model_cleanup.delete_with_backup(s, rows, reason="orphan_cleanup")
        await s.commit()
    assert done["deleted"] == 2
    doc = json.loads(open(done["backup_file"], encoding="utf-8").read())
    assert {r["id"] for r in doc["rows"]} == {"free", "donetask"}
    assert {"provider_key", "upstream_model", "capabilities", "specs", "created_at"} <= set(doc["rows"][0])
    assert (backups / ".gitignore").read_text(encoding="utf-8").strip() == "*"
    async with factory() as s:
        left = set((await s.execute(select(ModelEntry.id))).scalars().all())
    assert "free" not in left and "proj" in left and "g1" in left


@pytest.mark.asyncio
async def test_backup_failure_deletes_nothing(factory, monkeypatch):
    await _seed(factory)

    def fail(*_a, **_k):
        raise OSError("磁盘已满")

    monkeypatch.setattr(model_cleanup, "write_backup", fail)
    monkeypatch.setattr(catalog_api, "_env_fallback", lambda: False)
    async with factory() as s:
        with pytest.raises(HTTPException) as info:
            await catalog_api.orphan_cleanup(None, s, None)
        assert info.value.status_code == 500 and "一条都没删" in info.value.detail
        await s.rollback()
    async with factory() as s:
        assert len((await s.execute(select(ModelEntry.id))).scalars().all()) == 8


@pytest.mark.asyncio
async def test_orphan_cleanup_endpoint_respects_ids_and_recheck(factory, backups, monkeypatch):
    await _seed(factory)
    monkeypatch.setattr(catalog_api, "_env_fallback", lambda: False)
    async with factory() as s:
        # 传了被引用的 proj 也不会删；只删 free
        out = await catalog_api.orphan_cleanup(None, s, catalog_api.OrphanCleanupIn(ids=["free", "proj"]))
        await s.commit()
    assert out["deleted"] == 1
    kept = {k["id"] for k in out["kept"]}
    assert {"proj", "donetask"} <= kept
    async with factory() as s:
        left = set((await s.execute(select(ModelEntry.id))).scalars().all())
    assert "free" not in left and "donetask" in left and "proj" in left


@pytest.mark.asyncio
async def test_provider_delete_cascades_with_backup(factory, backups, monkeypatch):
    await _seed(factory)
    # 不让测试库刷掉进程里的渠道缓存（别的测试还要用）
    async def _no_refresh(_session):
        return None

    monkeypatch.setattr(providers, "refresh_active_provider", _no_refresh)
    monkeypatch.setattr(providers, "_touch", lambda: None)
    async with factory() as s:
        preview = await catalog_api.provider_delete_preview("ark2", None, s)
        assert preview["total"] == 2 and preview["delete_count"] == 1 and preview["keep_count"] == 1
        assert preview["provider_name"] == "方舟二号"
        out = await catalog_api.delete_provider("ark2", None, s)
        await s.commit()
    assert out["deleted_models"] == 1
    assert out["kept_models"][0]["name"] == "seedream-b"
    assert out["backup_file"] and json.loads(open(out["backup_file"], encoding="utf-8").read())["provider"]["key"] == "ark2"
    async with factory() as s:
        keys = set((await s.execute(select(ModelProvider.key))).scalars().all())
        left = set((await s.execute(select(ModelEntry.id))).scalars().all())
    assert "ark2" not in keys
    assert "a1" not in left and "a2" in left  # a2 被项目引用，留着


@pytest.mark.asyncio
async def test_provider_delete_aborts_when_backup_fails(factory, monkeypatch):
    await _seed(factory)

    def fail(*_a, **_k):
        raise OSError("只读目录")

    monkeypatch.setattr(model_cleanup, "write_backup", fail)
    async with factory() as s:
        with pytest.raises(HTTPException) as info:
            await catalog_api.delete_provider("ark2", None, s)
        assert info.value.status_code == 500
        await s.rollback()
    async with factory() as s:
        assert "ark2" in set((await s.execute(select(ModelProvider.key))).scalars().all())
        assert {"a1", "a2"} <= set((await s.execute(select(ModelEntry.id))).scalars().all())


@pytest.mark.asyncio
async def test_list_available_exposes_size_pixels(factory, monkeypatch):
    await _seed(factory)
    monkeypatch.setattr(providers, "usable_channel_keys", lambda: {"grsai", "ark2"})
    user = SimpleNamespace(plan="free", plan_rank=lambda: 0)
    async with factory() as s:
        data = await model_catalog.list_available(s, user, "image_generation")
    by = {m["model_str"]: m for m in data["models"]}
    assert by["ark2:seedream-a"]["specs"]["size_pixels"]["table"]["2K"]["16:9"] == "2048x1152"
    assert by["grsai:gpt-image-2"]["specs"]["size_pixels"]["mode"] == "model_decides"
    assert "ark:seedream-free" not in by  # 孤儿照旧不下发
    async with factory() as s:
        row = await s.get(ModelEntry, "a1")
        assert "size_pixels" not in (row.specs or {})  # 只在下发时算，不写库
