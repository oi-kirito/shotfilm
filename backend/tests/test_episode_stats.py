"""整部剧分集完成度应由一次聚合计算得出。"""

from app.api.projects import _episode_stats


def _fragment(
    episode_id,
    *,
    clip_id=None,
    clip_index=1,
    index=1,
    video_url=None,
    status="pending",
    last_frame_url=None,
    first_frame_url=None,
):
    return (
        episode_id,
        clip_id,
        clip_index,
        index,
        video_url,
        status,
        last_frame_url,
        first_frame_url,
    )


def _clip(
    episode_id,
    *,
    id,
    index,
    video_status="pending",
    last_frame_url=None,
):
    return (episode_id, id, index, video_status, last_frame_url)


def test_episode_stats_uses_clip_level_video_and_clip_frame():
    rows = _episode_stats(
        ["e1"],
        [
            _fragment(
                "e1",
                clip_id="c1",
                clip_index=1,
                video_url="member.mp4",
                status="ready",
                last_frame_url="member-last",
                first_frame_url="member-first",
            ),
        ],
        [
            _clip("e1", id="c1", index=1, video_status="ready", last_frame_url="clip-last"),
        ],
    )

    assert rows[0] == {
        "episode_id": "e1",
        "total": 1,
        "ready": 1,
        "ok": True,
        "pct": 100,
        "thumb": "clip-last",
    }


def test_episode_stats_keeps_unassigned_fragments_alongside_clips():
    rows = _episode_stats(
        ["e1"],
        [
            _fragment("e1", clip_id="c1", clip_index=1, index=1, video_url="member.mp4"),
            _fragment(
                "e1",
                clip_id=None,
                clip_index=0,
                index=2,
                video_url="loose.mp4",
                status="ready",
            ),
            _fragment(
                "e1",
                clip_id=None,
                clip_index=0,
                index=3,
                status="ready",
            ),
        ],
        [_clip("e1", id="c1", index=1, video_status="ready")],
    )

    assert rows[0]["total"] == 3
    assert rows[0]["ready"] == 2
    assert rows[0]["ok"] is False
    assert rows[0]["pct"] == 67


def test_episode_stats_requires_every_member_for_clip_fallback():
    rows = _episode_stats(
        ["e1"],
        [
            _fragment("e1", clip_id="c1", clip_index=1, index=1, video_url="one.mp4"),
            _fragment("e1", clip_id="c1", clip_index=1, index=2),
        ],
        [_clip("e1", id="c1", index=1)],
    )

    assert rows[0]["total"] == 1
    assert rows[0]["ready"] == 0
    assert rows[0]["ok"] is False


def test_episode_stats_prefers_real_clip_id_over_matching_index():
    rows = _episode_stats(
        ["e1"],
        [
            _fragment("e1", clip_id="c1", clip_index=2, index=1, video_url="one.mp4"),
            _fragment("e1", clip_id="c1", clip_index=2, index=2),
            _fragment("e1", clip_id="c2", clip_index=2, index=3, video_url="two.mp4"),
        ],
        [
            _clip("e1", id="c1", index=1),
            _clip("e1", id="c2", index=2),
        ],
    )

    # c1 有两个成员且只出了一半，c2 的唯一成员已出片；按 index 会把三镜都塞进 c2。
    assert rows[0]["total"] == 2
    assert rows[0]["ready"] == 1
    assert rows[0]["pct"] == 50


def test_episode_stats_falls_back_to_clip_index_when_clip_id_is_missing():
    rows = _episode_stats(
        ["e1"],
        [
            _fragment(
                "e1",
                clip_id=None,
                clip_index=4,
                index=1,
                video_url="old.mp4",
            )
        ],
        [_clip("e1", id="c4", index=4)],
    )

    assert rows[0]["total"] == 1
    assert rows[0]["ready"] == 1


def test_episode_stats_never_counts_stale_video_as_ready():
    rows = _episode_stats(
        ["e1"],
        [
            _fragment("e1", clip_id="c1", clip_index=1, index=1, video_url="stale.mp4"),
            _fragment(
                "e1",
                clip_id="c2",
                clip_index=2,
                index=2,
                video_url="old.mp4",
                status="stale",
            ),
            _fragment(
                "e1",
                clip_id=None,
                clip_index=0,
                index=3,
                video_url="loose-old.mp4",
                status="stale",
            ),
        ],
        [
            _clip("e1", id="c1", index=1, video_status="stale"),
            _clip("e1", id="c2", index=2),
        ],
    )

    assert rows[0]["total"] == 3
    assert rows[0]["ready"] == 0
    assert rows[0]["ok"] is False
    assert rows[0]["pct"] == 0


def test_episode_stats_keeps_stale_clip_last_frame_as_thumbnail():
    rows = _episode_stats(
        ["e1"],
        [
            _fragment("e1", clip_id="c1", clip_index=1, index=1),
        ],
        [
            _clip(
                "e1",
                id="c1",
                index=1,
                video_status="stale",
                last_frame_url="stale-but-usable-last-frame",
            ),
        ],
    )

    assert rows[0]["ready"] == 0
    assert rows[0]["ok"] is False
    assert rows[0]["thumb"] == "stale-but-usable-last-frame"


def test_episode_stats_falls_back_to_fragment_level_and_keeps_empty_episode():
    rows = _episode_stats(
        ["e1", "e2"],
        [
            _fragment(
                "e1",
                clip_index=1,
                index=1,
                status="stale",
                first_frame_url="first-frame",
            ),
            _fragment(
                "e1",
                clip_index=2,
                index=2,
                video_url="ready.mp4",
                status="ready",
                last_frame_url="last-frame",
            ),
        ],
        [],
    )

    assert rows[0] == {
        "episode_id": "e1",
        "total": 2,
        "ready": 1,
        "ok": False,
        "pct": 50,
        "thumb": "last-frame",
    }
    assert rows[1] == {
        "episode_id": "e2",
        "total": 0,
        "ready": 0,
        "ok": False,
        "pct": 0,
        "thumb": None,
    }
