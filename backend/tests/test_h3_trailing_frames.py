"""H3 成片结尾混入参考图（11-23 U24 Hybrid 实测：最后 3 帧是定妆图）。"""

from app.services import video_concat as vc


def _frame(v: int) -> bytes:
    w, h = vc.HEAD_PROBE_SIZE
    return bytes([v]) * (w * h)


def _scene(n: int, start: int = 30) -> list[bytes]:
    # 正片：相邻帧变化很小
    return [_frame(start + (i % 3)) for i in range(n)]


def test_trailing_reference_frames_detected():
    frames = _scene(20) + [_frame(128)] * 3
    assert vc.reference_cut_frames(frames, head=False, tail=True) == (0, 3)


def test_head_and_tail_together():
    frames = [_frame(200)] * 2 + _scene(20) + [_frame(128)] * 3
    assert vc.reference_cut_frames(frames) == (2, 3)


def test_clean_clip_untouched():
    assert vc.reference_cut_frames(_scene(40)) == (0, 0)


def test_head_disabled_when_first_frame_given():
    frames = [_frame(200)] * 2 + _scene(20)
    assert vc.reference_cut_frames(frames, head=False, tail=True) == (0, 0)


def test_long_still_tail_is_not_cut():
    # 结尾长时间停在另一幅画面（超过 HEAD_MAX_LEAD 帧）是正片内容，不裁
    frames = _scene(20) + [_frame(128)] * (vc.HEAD_MAX_LEAD + 3)
    assert vc.reference_cut_frames(frames, head=False, tail=True) == (0, 0)


def test_never_trims_whole_clip():
    frames = [_frame(200)] * 2 + [_frame(30)] + [_frame(128)] * 2
    lead, trail = vc.reference_cut_frames(frames)
    assert lead + trail < len(frames) - 2 or (lead, trail) == (0, 0)


def test_trim_both_cmd_keeps_exact_frames():
    cmd = vc.build_trim_both_cmd("ffmpeg", "in.mp4", "out.mp4", 2, 115, 24)
    assert "trim=start_frame=2:end_frame=117,setpts=PTS-STARTPTS" in cmd
    af = cmd[cmd.index("-af") + 1]
    assert af.startswith("atrim=start=0.083333:end=4.875000")
