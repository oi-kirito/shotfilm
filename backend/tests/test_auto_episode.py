"""一键生成整集：分镜自动装箱成片段的规则。

纯函数，不打上游、不连库。背景：视频模型一次只能出有限秒数（现在最长 12 秒），
所以要把「相邻镜头时长相加不超上限」的分镜贪心装箱成片段；一键生成还要卡「同场景
同机位连续」（连续机位组号）—— 只有能无缝接着演的相邻镜才并进同一段。
"""

from types import SimpleNamespace

from app.services.tasks.handlers.comic import (
    _can_reuse_episode_prompts,
    _reusable_clip_prompt,
    _mark_clip_for_rerender,
    effective_continuity_keys,
    pack_clip_lengths,
    pack_continuity_clips,
)


def test_pairs_short_shots_up_to_the_cap():
    # 5+5=10 装得下；再加一个 5 就超 12 → 另起一箱
    assert pack_clip_lengths([5, 5, 5, 5], 12) == [2, 2]


def test_long_shot_gets_its_own_clip():
    assert pack_clip_lengths([10, 5, 5], 12) == [1, 2]


def test_single_shot_over_the_cap_still_forms_a_clip():
    # 一镜本身就超上限：那也是上游能出的最长档了，不能再砍，自己成一个片段
    assert pack_clip_lengths([15], 12) == [1]


def test_empty_input():
    assert pack_clip_lengths([], 12) == []


def test_the_episode_shots_from_the_report():
    # 实测那一集的分镜时长：5 5 8 5 5 5 5 8 5
    assert pack_clip_lengths([5, 5, 8, 5, 5, 5, 5, 8, 5], 12) == [2, 1, 2, 2, 1, 1]


def test_continuity_packs_same_group_up_to_the_cap():
    # 同一连续机位组：5+5=10 装得下，再加一个 5 超 12 → 另起一箱
    assert pack_continuity_clips(["1", "1", "1", "1"], [5, 5, 5, 5], 12) == [2, 2]


def test_continuity_breaks_when_the_group_changes():
    # 组号一变（切机位 / 换景别 / 换场景）就必须断开，哪怕时长还装得下
    assert pack_continuity_clips(["1", "2", "2"], [5, 5, 5], 12) == [1, 2]


def test_continuity_falls_back_to_one_shot_per_clip_without_a_group():
    # 老数据 / 模型没给组号：退回一镜一段，不硬并
    assert pack_continuity_clips(["", "", ""], [5, 5, 5], 12) == [1, 1, 1]


def test_continuity_keeps_the_duration_cap_inside_one_group():
    # 同组内也要卡 12 秒：5+5=10，再 +8 超了 → 分两箱
    assert pack_continuity_clips(["1", "1", "1"], [5, 5, 8], 12) == [2, 1]


def test_continuity_mixed_groups():
    assert pack_continuity_clips(
        ["1", "1", "2", "1", "1"], [5, 5, 5, 5, 5], 12
    ) == [2, 1, 2]


def test_continuity_long_shot_alone_in_its_group():
    # 同组但单镜就超上限：还是只能自己成一段（上游最长档）
    assert pack_continuity_clips(["1", "1"], [15, 5], 12) == [1, 1]


def _fragment(group, kind, size, camera):
    return SimpleNamespace(
        continuity_key=group,
        kind=kind,
        video_prompt=f"【景别】{size}\n【运镜】{camera}\n其余内容",
        prompt=None,
    )


def test_effective_keys_keep_matching_same_camera_continuity():
    rows = [
        _fragment("1", "对白", "中景", "固定机位"),
        _fragment("1", "对白", "中景", "固定机位"),
    ]
    assert effective_continuity_keys(rows) == ["1", "1"]


def test_effective_keys_force_action_shot_size_change_apart():
    rows = [
        _fragment("1", "动作", "中景", "固定机位"),
        _fragment("1", "动作", "近景", "固定机位"),
    ]
    keys = effective_continuity_keys(rows)
    assert keys[0] != keys[1]
    assert pack_continuity_clips(keys, [4, 4], 12) == [1, 1]


def test_effective_keys_split_action_when_camera_fields_are_missing():
    rows = [
        _fragment("1", "动作", "中景", ""),
        _fragment("1", "动作", "中景", "固定机位"),
    ]
    keys = effective_continuity_keys(rows)
    assert keys[0] != keys[1]


def _clip(**kw):
    base = dict(prompt="当前稿", video_url="/static/clip.mp4", video_status="ready")
    base.update(kw)
    return SimpleNamespace(**base)


def test_one_click_reuses_any_existing_prompt():
    assert _reusable_clip_prompt(_clip())
    assert _reusable_clip_prompt(_clip(video_url=None, video_status="pending"))
    assert _reusable_clip_prompt(_clip(video_status="stale"))


def test_one_click_only_rewrites_missing_prompts():
    assert not _reusable_clip_prompt(_clip(prompt=None))
    assert not _reusable_clip_prompt(_clip(prompt="   "))


def test_episode_skips_prompt_phase_when_every_clip_has_a_prompt():
    assert _can_reuse_episode_prompts([_clip(), _clip(video_url=None)])
    assert not _can_reuse_episode_prompts([_clip(), _clip(prompt=None)])
    assert not _can_reuse_episode_prompts([])


def test_single_clip_rerender_marks_the_old_video_stale():
    clip = _clip()
    _mark_clip_for_rerender(clip)
    assert clip.video_status == "stale"
    assert clip.video_url == "/static/clip.mp4"


def test_single_clip_rerender_without_a_previous_video_is_pending():
    clip = _clip(video_url=None, video_status="ready")
    _mark_clip_for_rerender(clip)
    assert clip.video_status == "pending"
