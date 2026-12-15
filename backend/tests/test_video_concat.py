"""整集导出 / 视频拼接：命令构造、concat 清单、统一规格、缺段规划、ffmpeg 缺失。

全部是纯函数或注入了假执行器，不需要真的装 ffmpeg。
"""

import json
import threading
from pathlib import Path

import pytest

from app.services import video_concat as vc
from app.services.video_concat import (
    FFMPEG_MISSING_MESSAGE,
    ConcatCanceled,
    FfmpegMissingError,
    MediaSpec,
    MissingSegmentsError,
    Segment,
    TargetSpec,
    VideoConcatError,
)


# ---------------------------------------------------------------- 统一规格


def test_target_keeps_first_clip_size_when_ratio_matches() -> None:
    # 模型实际产物 736x1312（≈0.561）对 9:16（0.5625）在容差内，原样沿用
    t = vc.target_spec(MediaSpec(736, 1312, 24.0, 8.0, True), "9:16")
    assert (t.width, t.height, t.fps) == (736, 1312, 24.0)


def test_target_follows_project_ratio_when_first_clip_differs() -> None:
    # 第一段是横屏 1280x720，项目是竖屏 9:16：保留长边 1280，短边按画幅算
    t = vc.target_spec(MediaSpec(1280, 720, 30.0, 5.0, True), "9:16")
    assert (t.width, t.height) == (720, 1280)
    assert t.fps == 30.0


def test_target_defaults_when_probe_failed() -> None:
    assert (vc.target_spec(None, "9:16").width, vc.target_spec(None, "9:16").height) == (720, 1280)
    assert (vc.target_spec(MediaSpec(), "16:9").width, vc.target_spec(MediaSpec(), "16:9").height) == (1280, 720)
    assert vc.target_spec(MediaSpec(), "1:1").width == 1024
    assert vc.target_spec(MediaSpec(), None).fps == vc.DEFAULT_FPS


def test_target_dimensions_are_even_and_fps_sane() -> None:
    t = vc.target_spec(MediaSpec(735, 1311, 0.0, 1.0, False), None)
    assert t.width % 2 == 0 and t.height % 2 == 0
    assert t.fps == vc.DEFAULT_FPS
    assert vc.target_spec(MediaSpec(720, 1280, 500.0, 1.0, False), None).fps == vc.DEFAULT_FPS


def test_parse_ratio_variants() -> None:
    assert vc.parse_ratio("9:16") == (9, 16)
    assert vc.parse_ratio("16x9") == (16, 9)
    assert vc.parse_ratio("16：9") == (16, 9)
    assert vc.parse_ratio("") is None
    assert vc.parse_ratio("abc") is None
    assert vc.parse_ratio("0:9") is None


def test_fps_text() -> None:
    assert vc.fps_text(24.0) == "24"
    assert vc.fps_text(29.97) == "30000/1001"
    assert vc.fps_text(23.976) == "24000/1001"
    assert vc.fps_text(12.5) == "12.5"


def test_filters() -> None:
    t = TargetSpec(720, 1280, 24.0)
    assert vc.video_filter(t) == (
        "scale=720:1280:force_original_aspect_ratio=decrease,"
        "pad=720:1280:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,fps=24,format=yuv420p"
    )
    assert vc.audio_filter(t) == "aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,apad"


# ---------------------------------------------------------------- 命令构造


def test_normalize_cmd_with_audio() -> None:
    t = TargetSpec(720, 1280, 24.0)
    cmd = vc.build_normalize_cmd("ffmpeg", Path("a.mp4"), Path("out.mp4"), MediaSpec(736, 1312, 24.0, 8.0, True), t)
    assert cmd == [
        "ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-i", "a.mp4",
        "-map", "0:v:0", "-map", "0:a:0",
        "-vf", vc.video_filter(t), "-af", vc.audio_filter(t),
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p",
        "-r", "24", "-video_track_timescale", "90000",
        "-c:a", "aac", "-b:a", "160k", "-ar", "48000", "-ac", "2",
        "-t", "8.000", "-shortest", "-movflags", "+faststart", "out.mp4",
    ]


def test_normalize_cmd_without_audio_adds_silence() -> None:
    t = TargetSpec(720, 1280, 24.0)
    cmd = vc.build_normalize_cmd("ffmpeg", "b.mp4", "out.mp4", MediaSpec(720, 1280, 30.0, 0.0, False), t)
    i = cmd.index("-f")
    assert cmd[i:i + 4] == ["-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo"]
    assert cmd[cmd.index("-map") + 1] == "0:v:0"
    assert "1:a:0" in cmd and "0:a:0" not in cmd
    # 时长探测不到：不写 -t，靠 -shortest 以画面结束为准（apad 是无限长的）
    assert "-t" not in cmd and "-shortest" in cmd
    assert cmd[-1] == "out.mp4"


def test_concat_list_text_escapes_and_uses_forward_slashes() -> None:
    text = vc.concat_list_text([Path("D:/shot videos/a.mp4"), "C:/x/it's.mp4"])
    assert text == (
        "ffconcat version 1.0\n"
        "file 'D:/shot videos/a.mp4'\n"
        "file 'C:/x/it'\\''s.mp4'\n"
    )


def test_concat_cmd() -> None:
    assert vc.build_concat_cmd("ff", "list.txt", "o.mp4") == [
        "ff", "-y", "-hide_banner", "-loglevel", "error",
        "-f", "concat", "-safe", "0", "-i", "list.txt",
        "-map", "0:v:0", "-map", "0:a:0", "-c", "copy", "-movflags", "+faststart", "o.mp4",
    ]


def test_probe_cmd_and_parse() -> None:
    assert vc.build_probe_cmd("ffprobe", "a.mp4")[-1] == "a.mp4"
    raw = json.dumps({
        "streams": [
            {"codec_type": "video", "width": 736, "height": 1312, "avg_frame_rate": "24/1", "duration": "8.041667"},
            {"codec_type": "audio", "duration": "8.2"},
        ],
        "format": {"duration": "8.2"},
    })
    spec = vc.parse_probe(raw)
    assert (spec.width, spec.height, spec.fps, spec.has_audio) == (736, 1312, 24.0, True)
    # 用画面流时长，不用更长的容器时长
    assert abs(spec.duration - 8.041667) < 1e-6
    silent = vc.parse_probe({"streams": [{"codec_type": "video", "width": 1280, "height": 720,
                                          "avg_frame_rate": "30000/1001"}], "format": {"duration": "5"}})
    assert silent.has_audio is False and silent.fps == 29.97 and silent.duration == 5.0
    assert vc.parse_probe("not json") == MediaSpec()


# ---------------------------------------------------------------- 缺段规划


def _seg(index: int, ready: bool, dur: float = 5.0) -> Segment:
    return Segment(index=index, paths=[Path(f"{index}.mp4")] if ready else [],
                   reason=None if ready else "未出片", duration=dur)


def test_plan_skips_missing_when_confirmed() -> None:
    plan = vc.plan_segments([_seg(3, True), _seg(1, True), _seg(2, False)], skip_missing=True)
    assert [s.index for s in plan.included] == [1, 3]
    assert [s.index for s in plan.missing] == [2]
    assert plan.total == 3


def test_plan_refuses_missing_without_confirmation() -> None:
    with pytest.raises(MissingSegmentsError) as err:
        vc.plan_segments([_seg(1, True), _seg(2, False), _seg(4, False)], skip_missing=False)
    assert str(err.value) == "有 2 段未出片（第 2、4 段），确认跳过后才能导出"
    assert [s.index for s in err.value.missing] == [2, 4]


def test_plan_without_any_ready_segment() -> None:
    with pytest.raises(VideoConcatError, match="还没有出片"):
        vc.plan_segments([_seg(1, False)], skip_missing=True)
    with pytest.raises(VideoConcatError):
        vc.plan_segments([], skip_missing=True)


def test_export_summary() -> None:
    out = vc.export_summary([_seg(1, True, 8), _seg(2, False, 6)], {"ok": False, "message": FFMPEG_MISSING_MESSAGE})
    assert out["total"] == 2 and out["ready"] == 1
    assert out["missing"] == [2] and out["missing_count"] == 1
    assert out["ready_seconds"] == 8 and out["total_seconds"] == 14
    assert out["ffmpeg_ok"] is False and out["ffmpeg_message"] == FFMPEG_MISSING_MESSAGE
    assert out["segments"][1]["reason"] == "未出片" and out["segments"][0]["ready"] is True


# ---------------------------------------------------------------- ffmpeg 缺失


def test_ffmpeg_status_missing() -> None:
    st = vc.ffmpeg_status("ffmpeg", "ffprobe", which=lambda _n: None, is_file=lambda _p: False)
    assert st == {"ok": False, "ffmpeg": None, "ffprobe": None, "message": FFMPEG_MISSING_MESSAGE}
    assert "没有可用的 ffmpeg" in FFMPEG_MISSING_MESSAGE and "安装" not in FFMPEG_MISSING_MESSAGE


def test_ffmpeg_status_found_by_path_or_configured_file() -> None:
    st = vc.ffmpeg_status("ffmpeg", "D:/ff/ffprobe.exe",
                          which=lambda n: f"/usr/bin/{n}", is_file=lambda p: p.endswith(".exe"))
    assert st["ok"] is True and st["ffmpeg"] == "/usr/bin/ffmpeg" and st["ffprobe"] == "D:/ff/ffprobe.exe"


def test_require_ffmpeg_raises_chinese_message() -> None:
    with pytest.raises(FfmpegMissingError) as err:
        vc.require_ffmpeg(ffmpeg_path="ffmpeg", ffprobe_path="ffprobe",
                          which=lambda _n: None, is_file=lambda _p: False)
    assert str(err.value) == FFMPEG_MISSING_MESSAGE


def test_run_ffmpeg_missing_binary_reports_install_hint(tmp_path: Path) -> None:
    with pytest.raises(FfmpegMissingError):
        vc.run_ffmpeg([str(tmp_path / "no-such-ffmpeg.exe"), "-version"], 5)


# ---------------------------------------------------------------- 执行流程（假执行器）


def _fake_env(tmp_path: Path, specs: dict[str, MediaSpec]):
    calls: list[list[str]] = []
    lists: list[str] = []

    def runner(cmd, _timeout, _cancel):
        calls.append(cmd)
        if "concat" in cmd:
            lists.append(Path(cmd[cmd.index("-i") + 1]).read_text(encoding="utf-8"))
        Path(cmd[-1]).write_bytes(b"fake-mp4")

    def prober(p: Path) -> MediaSpec:
        return specs[p.name]

    return calls, lists, runner, prober


def test_concat_uniform_end_to_end_with_fake_ffmpeg(tmp_path: Path) -> None:
    for name in ("a.mp4", "b1.mp4", "b2.mp4"):
        (tmp_path / name).write_bytes(b"x")
    specs = {
        "a.mp4": MediaSpec(736, 1312, 24.0, 8.0, True),
        "b1.mp4": MediaSpec(1280, 720, 30.0, 3.0, False),
        "b2.mp4": MediaSpec(736, 1312, 24.0, 2.5, True),
    }
    calls, lists, runner, prober = _fake_env(tmp_path, specs)
    progress: list[tuple[int, int]] = []
    dest = tmp_path / "out" / "episode.mp4"
    info = vc.concat_uniform(
        [tmp_path / "a.mp4", [tmp_path / "b1.mp4", tmp_path / "b2.mp4"]], dest,
        ratio="9:16", on_progress=lambda d, t: progress.append((d, t)),
        ffmpeg="ffmpeg", ffprobe="ffprobe", runner=runner, prober=prober,
    )
    assert dest.is_file() and dest.read_bytes() == b"fake-mp4"
    assert not dest.with_name("episode.part.mp4").exists()
    # 两段（第二段是两条成员分镜）→ 进度按段报
    assert progress == [(1, 2), (2, 2)]
    # 3 次归一 + 1 次拼接
    assert len(calls) == 4 and "concat" in calls[-1]
    # 统一到第一段规格：所有归一命令同一组滤镜
    assert all(c[c.index("-vf") + 1] == vc.video_filter(TargetSpec(736, 1312, 24.0)) for c in calls[:3])
    # 无声那段补静音
    assert "anullsrc=r=48000:cl=stereo" in calls[1]
    assert lists[0].startswith("ffconcat version 1.0\n") and lists[0].count("file '") == 3
    assert info == {"width": 736, "height": 1312, "fps": 24.0, "seconds": 13.5, "parts": 3, "segments": 2}
    # 临时目录清理干净
    assert [p.name for p in dest.parent.iterdir()] == ["episode.mp4"]


def test_concat_uniform_reports_failing_segment(tmp_path: Path) -> None:
    for name in ("a.mp4", "b.mp4"):
        (tmp_path / name).write_bytes(b"x")
    specs = {"a.mp4": MediaSpec(720, 1280, 24.0, 1.0, True), "b.mp4": MediaSpec(720, 1280, 24.0, 1.0, True)}
    _, _, ok_runner, prober = _fake_env(tmp_path, specs)

    def runner(cmd, timeout, cancel):
        if str(tmp_path / "b.mp4") in cmd:
            raise VideoConcatError("Invalid data found when processing input")
        ok_runner(cmd, timeout, cancel)

    with pytest.raises(VideoConcatError, match="第 2 段处理失败：Invalid data"):
        vc.concat_uniform([tmp_path / "a.mp4", tmp_path / "b.mp4"], tmp_path / "o.mp4",
                          ffmpeg="ffmpeg", ffprobe="ffprobe", runner=runner, prober=prober)
    assert not (tmp_path / "o.mp4").exists()


def test_concat_uniform_cancel_between_segments(tmp_path: Path) -> None:
    for name in ("a.mp4", "b.mp4"):
        (tmp_path / name).write_bytes(b"x")
    specs = {"a.mp4": MediaSpec(720, 1280, 24.0, 1.0, True), "b.mp4": MediaSpec(720, 1280, 24.0, 1.0, True)}
    calls, _, runner, prober = _fake_env(tmp_path, specs)
    cancel = threading.Event()
    with pytest.raises(ConcatCanceled):
        vc.concat_uniform([tmp_path / "a.mp4", tmp_path / "b.mp4"], tmp_path / "o.mp4",
                          on_progress=lambda _d, _t: cancel.set(), cancel=cancel,
                          ffmpeg="ffmpeg", ffprobe="ffprobe", runner=runner, prober=prober)
    assert len(calls) == 1


def test_concat_uniform_missing_file(tmp_path: Path) -> None:
    with pytest.raises(VideoConcatError, match="成片文件不存在"):
        vc.concat_uniform([tmp_path / "gone.mp4"], tmp_path / "o.mp4", ffmpeg="ffmpeg", ffprobe="ffprobe")
    with pytest.raises(VideoConcatError, match="没有可拼接"):
        vc.concat_uniform([], tmp_path / "o.mp4", ffmpeg="ffmpeg", ffprobe="ffprobe")


def test_concat_uniform_without_ffmpeg_fails_with_install_hint(tmp_path: Path, monkeypatch) -> None:
    (tmp_path / "a.mp4").write_bytes(b"x")
    monkeypatch.setattr(vc, "ffmpeg_status", lambda **_kw: {
        "ok": False, "ffmpeg": None, "ffprobe": None, "message": FFMPEG_MISSING_MESSAGE,
    })
    with pytest.raises(FfmpegMissingError, match="没有可用的 ffmpeg"):
        vc.concat_uniform([tmp_path / "a.mp4"], tmp_path / "o.mp4")
