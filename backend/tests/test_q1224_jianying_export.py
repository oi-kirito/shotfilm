"""12-24：剪映/CapCut 草稿导出（services/jianying_export.py）。

纯函数测试，不碰数据库；写在这里的断言还没有被我自己跑过 pytest 验证——
需要人工跑一遍 `_test_only.cmd` 确认。
"""

from app.services import jianying_export as je


def test_canvas_config_known_ratio():
    cfg = je.canvas_config_for("16:9")
    assert cfg == {"width": 1920, "height": 1080, "ratio": "16:9"}


def test_canvas_config_unknown_ratio_falls_back_to_9_16():
    cfg = je.canvas_config_for("21:9")
    assert cfg["ratio"] == "9:16"
    assert cfg["width"] == 1080 and cfg["height"] == 1920


def test_build_draft_single_segment_timeline():
    segments = [
        {"index": 1, "duration": 5.0, "paths": ["/tmp/a.mp4"], "reason": None},
        {"index": 2, "duration": 3.0, "paths": ["/tmp/b.mp4"], "reason": None},
    ]
    draft, meta, missing = je.build_jianying_draft(segments, name="测试草稿", aspect_ratio="16:9")

    assert missing == []
    assert draft["name"] == "测试草稿"
    assert draft["canvas_config"]["ratio"] == "16:9"
    assert draft["duration"] == 8_000_000  # 5s + 3s in microseconds

    track = draft["tracks"][0]
    assert track["type"] == "video"
    segs = track["segments"]
    assert len(segs) == 2
    # 第一段从 0 开始，时长 5s；第二段紧接着从 5s 开始，时长 3s——时间线必须连续、不重叠
    assert segs[0]["target_timerange"] == {"start": 0, "duration": 5_000_000}
    assert segs[1]["target_timerange"] == {"start": 5_000_000, "duration": 3_000_000}

    # 每个 segment 的 material_id 必须真的能在 materials.videos 里找到，且 path 对得上
    mat_by_id = {m["id"]: m for m in draft["materials"]["videos"]}
    assert mat_by_id[segs[0]["material_id"]]["path"] == "/tmp/a.mp4"
    assert mat_by_id[segs[1]["material_id"]]["path"] == "/tmp/b.mp4"


def test_build_draft_skips_missing_segment_without_failing_whole_export():
    segments = [
        {"index": 1, "duration": 5.0, "paths": ["/tmp/a.mp4"], "reason": None},
        {"index": 2, "duration": 0.0, "paths": [], "reason": "未出片"},
        {"index": 3, "duration": 4.0, "paths": ["/tmp/c.mp4"], "reason": None},
    ]
    draft, meta, missing = je.build_jianying_draft(segments, name="缺段测试")

    assert missing == [{"index": 2, "reason": "未出片"}]
    track = draft["tracks"][0]
    # 缺的那一段完全不占时间线：只剩两段，首尾相接，没有空白/占位
    assert len(track["segments"]) == 2
    assert track["segments"][0]["target_timerange"]["start"] == 0
    assert track["segments"][1]["target_timerange"]["start"] == 5_000_000
    assert draft["duration"] == 9_000_000


def test_build_draft_multi_path_segment_splits_duration_evenly():
    """没有片段级成片、退回成员分镜拼接时：均分时长是已知简化，这里把断言写清楚，
    免得以后有人以为均分是 bug 想'修'掉。"""
    segments = [
        {"index": 1, "duration": 6.0, "paths": ["/tmp/shot1.mp4", "/tmp/shot2.mp4", "/tmp/shot3.mp4"],
         "reason": None},
    ]
    draft, meta, missing = je.build_jianying_draft(segments, name="均分测试")

    assert missing == []
    segs = draft["tracks"][0]["segments"]
    assert len(segs) == 3
    for seg in segs:
        assert seg["target_timerange"]["duration"] == 2_000_000  # 6s / 3 段 = 2s 一段


def test_build_draft_empty_segments_list_still_returns_valid_shape():
    draft, meta, missing = je.build_jianying_draft([], name="空草稿")
    assert draft["duration"] == 0
    assert draft["tracks"][0]["segments"] == []
    assert draft["materials"]["videos"] == []
    assert missing == []
    assert meta["draft_name"] == "空草稿"
