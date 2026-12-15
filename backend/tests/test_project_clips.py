"""片段（clip）层：分镜 → 片段两级（对齐参考站 aimetis）。

只测两件不连库的事：
  1. 分组 —— 分镜按 clip_index 归到哪个片段（`_clip_groups`）；
  2. 成片凭据 —— 一镜到底算不算出过片（`_fragment_is_rendered`）；
  3. 下发形态 —— 片段的 JSON 字段（`clip_out`）。
对账（`_sync_episode_clips`）要真的读写库，靠 8100 起来后的实测验证，不在这里假造 session。
"""

from types import SimpleNamespace

from app.api.projects import _clip_groups
from app.api.projects import _fragment_is_rendered
from app.api._ser import clip_out


def _frag(index: int, clip_index=None, duration_sec=4.0) -> SimpleNamespace:
    return SimpleNamespace(index=index, clip_index=clip_index, duration_sec=duration_sec)


# ------------------------------------------------------------------ 分组
def test_default_one_shot_per_clip():
    """没合并过时，一镜一片段（clip_index == index）。"""
    groups = _clip_groups([_frag(1), _frag(2), _frag(3)])
    assert sorted(groups) == [1, 2, 3]
    assert all(len(v) == 1 for v in groups.values())


def test_merged_shots_share_the_smallest_clip_index():
    """合并后几个分镜共用一个片段号（= 最小的那个，等于并进最靠前的片段）。"""
    groups = _clip_groups([_frag(1), _frag(2, clip_index=1), _frag(3, clip_index=1)])
    assert list(groups) == [1]
    assert [f.index for f in groups[1]] == [1, 2, 3]


def test_null_clip_index_falls_back_to_shot_index():
    """老行 clip_index 是空的（补列之前建的）→ 退回镜号，不会全糊成一片。"""
    groups = _clip_groups([_frag(7, clip_index=None), _frag(8, clip_index=None)])
    assert sorted(groups) == [7, 8]


def test_zero_clip_index_means_unassigned():
    """clip_index=0 = 还没编进片段（拆完镜就是这样）→ 不进分组、不成片段。

    注意与「null 退回镜号」的区别：null 是老数据，0 是新流程里的「待选」。
    """
    groups = _clip_groups(
        [_frag(1, clip_index=0), _frag(2, clip_index=0), _frag(3, clip_index=5)]
    )
    assert sorted(groups) == [5]
    assert [f.index for f in groups[5]] == [3]


# ------------------------------------------------------------------ 成片凭据
def _shot(video_url=None, status="pending") -> SimpleNamespace:
    return SimpleNamespace(video_url=video_url, status=status)


def test_own_video_counts_as_rendered():
    """逐镜成片的凭据就是分镜自己的 video_url。"""
    assert _fragment_is_rendered(_shot(video_url="/static/a.mp4", status="ready"), None)
    assert not _fragment_is_rendered(_shot(), None)


def test_clip_level_video_covers_its_members():
    """片段级成片挂在片段行上：成员自己没片也算有片。"""
    clip = SimpleNamespace(video_url="/static/clip.mp4")
    assert _fragment_is_rendered(_shot(status="ready"), clip)
    assert not _fragment_is_rendered(
        _shot(status="ready"), SimpleNamespace(video_url=None)
    )


def test_ready_status_alone_is_not_evidence():
    """实测那个 bug：片段解散后分镜的 ready 留着，片段级成片却随片段行一起没了 ——
    这时不能再当「已出片」，否则底部片段条装成出了片、连「开始创作」都不给。
    """
    assert not _fragment_is_rendered(_shot(status="ready"), None)
    assert not _fragment_is_rendered(
        _shot(status="ready"), SimpleNamespace(video_url=None)
    )



# ------------------------------------------------------------------ 下发形态
def _clip(**kw) -> SimpleNamespace:
    base = dict(
        id="c1",
        project_id="p1",
        episode_id="e1",
        index=1,
        title="钓鱼换饭",
        duration_sec=5.5,
        prompt="# 片段描述\n\n## 片段1｜总时长：5.50秒｜镜头1至镜头2",
        shots=None,
        base_settings=None,
        atmosphere_and_image_quality=None,
        referenced_asset_ids=None,
        version=1,
        is_current=True,
        status="pending",
        video_status="pending",
        created_at=None,
    )
    base.update(kw)
    return SimpleNamespace(**base)


def test_clip_out_carries_the_prompt_document():
    out = clip_out(_clip(), ["f1", "f2"])
    assert out["prompt"].startswith("# 片段描述")
    assert out["duration_sec"] == 5.5
    assert out["version"] == 1
    assert out["is_current"] is True


def test_clip_out_defaults_empty_json_fields():
    """生成之前那几栏都是空的 —— 要下发空列表 / 空对象，前端不用各自兜底。"""
    out = clip_out(_clip())
    assert out["shots"] == []
    assert out["base_settings"] == {}
    assert out["atmosphere_and_image_quality"] == {}
    assert out["referenced_asset_ids"] == []
    assert out["source_segment_ids"] == []


def test_clip_out_source_segment_ids_are_the_members():
    """成员分镜 id 是**现算**的（不落库），免得和分镜的 clip_id 两处真相。"""
    out = clip_out(_clip(), ["f3", "f1"])
    assert out["source_segment_ids"] == ["f3", "f1"]
