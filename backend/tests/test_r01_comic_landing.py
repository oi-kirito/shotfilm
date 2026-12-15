"""r01：comic.py 集中落地（离线，不调上游、不碰数据库）。

1) p05：素材生成出图成功后记风格 hash（素材列表据此判「需重新生成」）。
2) p02：ComfyUI 子任务的裁帧结果带回片段任务，整集父任务按 clip_id 汇总到 h3_by_clip。
3) p03：在出片段的完成度不回退、不超过 1；测试替身缺字段也不报错。
"""

import inspect
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest

from app.services import style_presets
from app.services.tasks.handlers import comic


class _Session:
    def __init__(self, rows=None):
        self.rows = rows or {}

    async def get(self, _model, key):
        return self.rows.get(key)


# ---------------------------------------------------------------- 1) 风格 hash
@pytest.mark.asyncio
async def test_record_asset_style_hash_marks_current_style():
    project = SimpleNamespace(config_json={"style_prompt": "赛璐璐动画，平涂"}, prod_style=None)
    await comic._record_asset_style_hash(_Session(), project, SimpleNamespace(id="a1"))
    style = comic._style_of(project)
    assert project.config_json[style_presets.ASSET_STYLE_HASH_KEY]["a1"] == style_presets.style_hash(style)
    assert not style_presets.asset_style_stale_by_hash(project.config_json, "a1", style)
    assert style_presets.asset_style_stale_by_hash(project.config_json, "a1", style + "，写实")


@pytest.mark.asyncio
async def test_record_asset_style_hash_tolerates_missing_fields():
    await comic._record_asset_style_hash(_Session(), None, SimpleNamespace(id="a1"))
    project = SimpleNamespace()  # 替身缺 config_json / prod_style
    await comic._record_asset_style_hash(_Session(), project, SimpleNamespace(id="a1"))
    assert "a1" in project.config_json[style_presets.ASSET_STYLE_HASH_KEY]
    untouched = SimpleNamespace(config_json={})
    await comic._record_asset_style_hash(_Session(), untouched, SimpleNamespace())  # 没有 id 不记
    assert untouched.config_json == {}


def test_both_generation_paths_record_style_hash():
    src = inspect.getsource(comic.ComicExtractAssets)
    assert "await _record_asset_style_hash(session, project, nxt)" in src  # 文生图 / 图生图
    assert "await _record_asset_style_hash(ctx.session, project, project_asset)" in src  # ComfyUI


# ---------------------------------------------------------------- 2) 裁帧结果回传
def test_carry_h3_report_into_clip_task():
    ctx = SimpleNamespace(task=SimpleNamespace(result={
        "clip_id": "c1", "h3_official_warnings": ["w1"], "h3_trim_skipped": "旧值",
    }))
    child = SimpleNamespace(result={"assets": [{"id": "v"}], "h3_leading_trim_frames": 2,
                                    "h3_trailing_trim_frames": 0})
    comic._carry_h3_report(ctx, child)
    result = ctx.task.result
    assert result["h3_leading_trim_frames"] == 2 and result["h3_trailing_trim_frames"] == 0
    assert "h3_trim_skipped" not in result  # 上一次的旧值不留
    assert result["h3_by_clip"]["c1"] == {
        "h3_leading_trim_frames": 2, "h3_trailing_trim_frames": 0, "h3_official_warnings": ["w1"],
    }
    bare = SimpleNamespace(task=SimpleNamespace())
    comic._carry_h3_report(bare, SimpleNamespace())  # 替身缺 result
    assert bare.task.result == {}


def test_collect_h3_report_by_clip():
    by_clip = {}
    comic._collect_h3_report(by_clip, "c1", SimpleNamespace(result={
        "clip_id": "c1", "h3_by_clip": {"c1": {"h3_leading_trim_frames": 1}},
    }))
    comic._collect_h3_report(by_clip, "c2", SimpleNamespace(result={"h3_trim_skipped": "no_duration"}))
    comic._collect_h3_report(by_clip, "c3", SimpleNamespace(result={"h3_official_warnings": ["缺参考"]}))
    comic._collect_h3_report(by_clip, "c4", SimpleNamespace())
    comic._collect_h3_report(by_clip, "c5", SimpleNamespace(result={"assets": []}))
    assert by_clip == {
        "c1": {"h3_leading_trim_frames": 1},
        "c2": {"h3_trim_skipped": "no_duration"},
        "c3": {"h3_official_warnings": ["缺参考"]},
    }


@pytest.mark.asyncio
async def test_poll_comfy_child_success_carries_trim():
    child = SimpleNamespace(status="succeeded", user_id="u", result={
        "assets": [{"id": "v1"}], "h3_leading_trim_frames": 2, "h3_trailing_trim_frames": 3,
    })
    video = SimpleNamespace(id="v1", type="video")
    ctx = SimpleNamespace(
        session=_Session({"k": child, "v1": video}),
        task=SimpleNamespace(result={"comfy_child_task_id": "k", "clip_id": "c1"},
                             upstream_task_id=None, user_id="u", asset_ids=[], progress=60),
    )
    asset, outcome = await comic.ComicRenderEpisode()._poll_comfy_child(ctx)
    assert asset is video and outcome is None
    assert ctx.task.asset_ids == ["v1"]
    assert ctx.task.result["h3_by_clip"]["c1"] == {"h3_leading_trim_frames": 2, "h3_trailing_trim_frames": 3}
    assert ctx.task.result["comfy_child_task_id"] == "k" and ctx.task.result["clip_id"] == "c1"


def test_parent_aggregates_and_submit_clears_trim():
    src = inspect.getsource(comic.ComicRenderEpisode._schedule_videos)
    assert "_collect_h3_report(h3_by_clip, clip_id, child)" in src
    assert '"h3_by_clip": h3_by_clip' in src
    submit = inspect.getsource(comic.ComicRenderEpisode._queue_comfy_video)
    assert "for _key in _H3_TRIM_REPORT_KEYS" in submit


# ---------------------------------------------------------------- 3) 进度不回退
def test_monotonic_child_fraction():
    seq, prev = [], None
    for value in (0.4, 0.55, 0.1, 0.2, 0.97, 1.5):  # 时间估算 → 上游开始报小进度 → 完成
        prev = comic._monotonic_child_fraction(prev, value)
        seq.append(prev)
    assert seq == sorted(seq) and max(seq) <= 0.99
    assert comic._monotonic_child_fraction("bad", None) == 0.0


@pytest.mark.asyncio
async def test_render_child_fraction_bounds_with_sparse_doubles():
    started = datetime.now(timezone.utc) - timedelta(seconds=240)
    rows = {
        "a": SimpleNamespace(user_id="u", status="awaiting_poll", result={}, started_at=started),
        "b": SimpleNamespace(status="running"),  # 缺 result / stage / 时间
        "c": SimpleNamespace(user_id="u", status="running", result={"comfy_child_task_id": "k"}),
        "k": SimpleNamespace(user_id="u", status="running", progress=150),
        "d": SimpleNamespace(user_id="u", status="running", result={}, started_at="2026-01-01"),
        "e": SimpleNamespace(user_id="u", status="running", result={},
                             started_at=datetime.utcnow() - timedelta(days=3)),  # naive UTC
    }
    values = {}
    for key in "abcde":
        values[key], _ = await comic._render_child_fraction(_Session(rows), key)
        assert 0.0 <= values[key] <= 0.99
    assert 0.3 < values["a"] < 0.6
    assert values["b"] == 0.0 and values["d"] == 0.0
    assert values["c"] == pytest.approx(0.99)
    assert values["e"] == pytest.approx(0.9)  # 估算封顶 0.9
    assert await comic._render_child_fraction(_Session(rows), "missing") == (0.0, "")


def test_official_h3_tracker_kind():
    src = inspect.getsource(comic)
    assert 'kind="official_h3"' in src
