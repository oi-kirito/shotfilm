"""出片顺序：接戏帧只能取上一段的末帧，所以必须按片段号一段一段推进。

背景（实测）：片段 2 是单镜片段、片段 3 是多镜片段，旧的出片顺序是「先把所有片段级
候选做完，再回头补单镜」——于是片段 3 先出，它按片段号往前找末帧、跳过还没出片的
片段 2，接到了片段 1 的末帧上，接戏静默串位。这里测的是那个「谁是本轮该出的那一段」。
"""

from types import SimpleNamespace

from app.services.tasks.handlers.comic import (
    _shot_needs_render,
    first_clip_to_render,
    pick_pending_shot,
)


def _clip(index: int, *, video_url=None, video_status="pending") -> SimpleNamespace:
    return SimpleNamespace(
        id=f"c{index}", index=index, video_url=video_url, video_status=video_status
    )


def _shot(index: int, *, video_url=None, status="pending") -> SimpleNamespace:
    return SimpleNamespace(
        id=f"f{index}",
        index=index,
        video_url=video_url,
        status=status,
        clip_id=None,
    )


def _map(*groups) -> dict[str, list[SimpleNamespace]]:
    """(片段, [成员...]) → {片段 id: 成员}，跟 _run 里那份 by_clip 同形。"""
    return {c.id: members for c, members in groups}


# ------------------------------------------------------------------ 逐镜凭据
def test_shot_without_video_needs_render():
    assert _shot_needs_render(_shot(1))


def test_shot_with_stale_video_needs_render():
    """有旧片但稿子改过（stale）：还得重出。"""
    assert _shot_needs_render(_shot(1, video_url="/static/a.mp4", status="stale"))


def test_shot_with_ready_video_is_done():
    assert not _shot_needs_render(_shot(1, video_url="/static/a.mp4", status="ready"))


def test_shot_already_rendering_is_not_picked():
    assert not _shot_needs_render(_shot(1, status="rendering"))


def test_dead_shot_is_not_picked():
    assert not _shot_needs_render(_shot(1, status="failed_hard"))


# ------------------------------------------------------------------ 本轮该出哪一段
def test_single_shot_clip_is_not_jumped_over():
    """那个 bug：片段 2 是单镜（还没出），片段 3 是多镜 —— 先出片段 2。"""
    c1, c2, c3 = _clip(1, video_url="/static/1.mp4", video_status="ready"), _clip(2), _clip(3)
    by_clip = _map((c1, [_shot(1, video_url="/static/1.mp4", status="ready")]), (c2, [_shot(2)]), (c3, [_shot(3), _shot(4)]))
    head = first_clip_to_render([c1, c2, c3], by_clip, {c1.id, c2.id, c3.id})
    assert head is c2


def test_multi_shot_clip_is_not_jumped_over():
    c1, c2 = _clip(1), _clip(2)
    by_clip = _map((c1, [_shot(1)]), (c2, [_shot(2), _shot(3)]))
    assert first_clip_to_render([c1, c2], by_clip, {c1.id, c2.id}) is c1


def test_finished_clips_are_skipped():
    c1 = _clip(1, video_url="/static/1.mp4", video_status="ready")
    c2 = _clip(2, video_status="ready")
    by_clip = _map((c1, [_shot(1)]), (c2, [_shot(2, video_url="/static/2.mp4", status="ready")]))
    assert first_clip_to_render([c1, c2], by_clip, {c1.id, c2.id}) is None


def test_stale_clip_is_redone_in_place():
    """片段 1 稿子改过（stale）：它自己就是本轮该出的那一段，别跳到片段 2。"""
    c1, c2 = _clip(1, video_url="/static/1.mp4", video_status="stale"), _clip(2)
    by_clip = _map((c1, [_shot(1), _shot(2)]), (c2, [_shot(3), _shot(4)]))
    assert first_clip_to_render([c1, c2], by_clip, {c1.id, c2.id}) is c1


def test_scope_only_looks_at_requested_clip():
    """单段重出：范围外的前面几段没出也不该挡着（用户点的是这一段）。"""
    c1, c2 = _clip(1), _clip(2)
    by_clip = _map((c1, [_shot(1)]), (c2, [_shot(2), _shot(3)]))
    assert first_clip_to_render([c1, c2], by_clip, {c2.id}) is c2


def test_rendering_clip_holds_the_queue():
    """正在出片的那一段占住位置，后面的段不许抢跑。"""
    c1 = _clip(1, video_status="rendering")
    c2 = _clip(2)
    by_clip = _map((c1, [_shot(1), _shot(2)]), (c2, [_shot(3), _shot(4)]))
    assert first_clip_to_render([c1, c2], by_clip, {c1.id, c2.id}) is c1


def test_empty_clip_is_skipped():
    """空片段（还没挂分镜）不占顺序。"""
    c1, c2 = _clip(1), _clip(2)
    by_clip = _map((c1, []), (c2, [_shot(2)]))
    assert first_clip_to_render([c1, c2], by_clip, {c1.id, c2.id}) is c2


# ------------------------------------------------------- 逐镜本轮出哪一镜
def test_head_clip_shot_is_picked_not_a_later_clip():
    """实测那个 bug：片段 2 是单镜（还没出）、片段 3 是两镜 —— 必须挑片段 2 那一镜。

    条件写反时每轮都去挑片段 3 的镜，片段 2 永远轮不到（用户问「片段 2 跳过了？」）。
    """
    s3 = _shot(3)  # 片段 2 的成员，还没出
    s4 = _shot(4)  # 片段 3 的成员，也没出
    s3.clip_id = "c2"
    s4.clip_id = "c3"
    picked = pick_pending_shot(
        [s3, s4],
        head_ids={"c2"},
        free_ids=set(),
        clip_level_ids=set(),
    )
    assert picked is s3


def test_other_clips_shots_are_not_picked():
    """最靠前那一段不需要出时，后面的段也不能抢跑。"""
    assert (
        pick_pending_shot(
            [_shot(3)],
            head_ids={"c1"},
            free_ids=set(),
            clip_level_ids=set(),
        )
        is None
    )


def test_free_fragments_are_always_eligible():
    """还没编进片段的分镜不参与排序，但也不能被漏掉。"""
    free = _shot(9)
    picked = pick_pending_shot(
        [free],
        head_ids={"c1"},
        free_ids={free.id},
        clip_level_ids=set(),
    )
    assert picked is free


def test_clip_level_members_are_left_to_the_clip():
    """本轮走片段级出片的那些镜，不要又掉回逐镜重复生成。"""
    assert (
        pick_pending_shot(
            [_shot(1)],
            head_ids={"c1"},
            free_ids=set(),
            clip_level_ids={"c1"},
        )
        is None
    )


def test_rendered_shot_is_skipped():
    picked = pick_pending_shot(
        [_shot(1, video_url="/static/a.mp4", status="ready")],
        head_ids={"c1"},
        free_ids=set(),
        clip_level_ids=set(),
    )
    assert picked is None


def test_image_mode_ignores_the_order():
    """首帧图模式（ordered=False）：不按片段号卡，谁还没出就出谁。"""
    picked = pick_pending_shot(
        [_shot(5)],
        head_ids={"c1"},
        free_ids=set(),
        clip_level_ids=set(),
        ordered=False,
    )
    assert picked is not None and picked.index == 5
