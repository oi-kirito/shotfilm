"""P4：H3 成片开头混入参考图帧的检测 + U24 清晰度钉死。纯函数，不需要 ffmpeg。"""
from app.services import video_concat as vc
from app.services.tasks.handlers.comfyui import _h3_two_pass_upscale


def _frame(v, n=32 * 56):
    return bytes([v]) * n


def test_leading_two_reference_frames_detected():
    # 实测片段 01：帧差 [1.0, 92.3, 0.2, 0.1, ...] → 裁 2 帧
    frames = [_frame(200), _frame(201), _frame(25), _frame(25), _frame(26), _frame(26), _frame(26), _frame(27)]
    assert vc.leading_cut_frames(frames) == 2


def test_single_leading_frame_detected():
    frames = [_frame(220), _frame(30), _frame(31), _frame(31), _frame(32)]
    assert vc.leading_cut_frames(frames) == 1


def test_smooth_hybrid_start_untouched():
    # 实测片段 02（Hybrid）：帧差都 < 2
    frames = [_frame(18 + i) for i in range(8)]
    assert vc.leading_cut_frames(frames) == 0


def test_cut_after_max_lead_ignored():
    frames = [_frame(200)] * 8 + [_frame(20)] * 2
    assert vc.leading_cut_frames(frames[:8]) == 0


def test_moving_frames_before_cut_not_trimmed():
    # 硬切前的帧本身在动，不是一张静止参考图 → 不裁
    frames = [_frame(100), _frame(130), _frame(160), _frame(20), _frame(21), _frame(21)]
    assert vc.leading_cut_frames(frames) == 0


def test_trim_cmd_is_frame_exact_and_syncs_audio():
    cmd = vc.build_trim_head_cmd("ffmpeg", "a.mp4", "b.mp4", 2, 24.0)
    assert "trim=start_frame=2,setpts=PTS-STARTPTS" in cmd
    assert "atrim=start=0.083333,asetpts=PTS-STARTPTS" in cmd
    assert cmd[-1] == "b.mp4"


def test_u24_two_pass_keeps_workflow_megapixels():
    u24 = {"13": {"class_type": "MiniMaxH3LearnedLatentUpscaleT8Advanced"},
           "29": {"class_type": "ResolutionSelector", "inputs": {"megapixels": 0.4}}}
    assert _h3_two_pass_upscale(u24)
    assert not _h3_two_pass_upscale({"29": {"class_type": "ResolutionSelector"}})
    assert not _h3_two_pass_upscale(None)
