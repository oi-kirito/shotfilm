"""concat_videos 对「没有音频流的段」的容错。

实测背景：重编码路径的 filter_complex 硬引用 `[i:a]`，任何一段没有音频流
（上游视频无声 / 兜底产物）都会让整条 filter_complex 报错、导出 500。
修法：没声的段补 anullsrc 静音轨（按时长对齐）再 concat。
"""

from __future__ import annotations

import subprocess
from pathlib import Path

import pytest

from app.config import get_settings
from app.services.storage import concat_videos, has_audio_stream, probe_media


def _ffmpeg() -> str:
    try:
        return get_settings().ffmpeg_bin
    except Exception:  # noqa: BLE001
        pytest.skip("ffmpeg 不可用")


def _make_clip(path: Path, with_audio: bool) -> Path:
    ff = _ffmpeg()
    args = [
        ff, "-y", "-loglevel", "error",
        "-f", "lavfi", "-i", "testsrc=duration=1:size=320x240:rate=10",
    ]
    if with_audio:
        args += ["-f", "lavfi", "-i", "sine=frequency=440:duration=1"]
    args += ["-pix_fmt", "yuv420p", str(path)]
    if not with_audio:
        # 显式不给音轨：-an
        args[args.index(str(path))] = str(path)
        args.insert(-1, "-an")
    subprocess.run(args, check=True, capture_output=True)
    assert path.is_file()
    assert has_audio_stream(path) is with_audio, f"准备失败: {path.name}"
    return path


def test_concat_with_silent_segment(tmp_path: Path) -> None:
    """一段有声 + 一段完全无音轨：拼接必须成功，不许 500。

    静帧段刻意用**不同分辨率**，把路径压到重编分支 —— 无声段的 anullsrc 兜底
    就在那条链上；同尺寸会走流拷贝提前返回，兜底代码根本没被执行到（测试假绿）。
    """
    a = _make_clip(tmp_path / "a.mp4", with_audio=True)
    ff = _ffmpeg()
    b = tmp_path / "b.mp4"
    subprocess.run(
        [ff, "-y", "-loglevel", "error",
         "-f", "lavfi", "-i", "testsrc=duration=1:size=320x180:rate=10",
         "-an", "-pix_fmt", "yuv420p", str(b)],
        check=True, capture_output=True,
    )
    assert has_audio_stream(b) is False
    dest = tmp_path / "out.mp4"

    assert concat_videos([a, b], dest) is True
    assert dest.is_file() and dest.stat().st_size > 0

    # 两段都进来了：时长约等于两段之和（±0.5s 容差）
    total = float(probe_media(a).get("duration_sec") or 0) + float(
        probe_media(b).get("duration_sec") or 0
    )
    got = float(probe_media(dest).get("duration_sec") or 0)
    assert abs(got - total) <= max(0.5, total * 0.1)

    # 拼完必须有音轨（无声段被静音轨补上）
    assert has_audio_stream(dest)


def test_concat_same_shape_mixed_audio_reencodes_and_keeps_audio(tmp_path: Path) -> None:
    """Same-size clips still cannot use stream copy when one lacks audio."""
    a = _make_clip(tmp_path / "a.mp4", with_audio=True)
    b = _make_clip(tmp_path / "b.mp4", with_audio=False)
    assert probe_media(a)["width"] == probe_media(b)["width"]
    assert probe_media(a)["height"] == probe_media(b)["height"]
    dest = tmp_path / "out.mp4"

    assert concat_videos([a, b], dest) is True
    assert has_audio_stream(dest)


def test_concat_all_silent_segments(tmp_path: Path) -> None:
    """全部段都无音轨：同样要能拼（全静音轨）。"""
    a = _make_clip(tmp_path / "s1.mp4", with_audio=False)
    b = _make_clip(tmp_path / "s2.mp4", with_audio=False)
    dest = tmp_path / "out.mp4"
    assert concat_videos([a, b], dest) is True
    assert dest.is_file() and dest.stat().st_size > 0


def test_concat_mixed_resolution_reencodes(tmp_path: Path) -> None:
    """段间分辨率不同：必须走重编（流拷贝会切 SPS，播放器判损坏）。

    实测背景：视频模型产物 1280x704、静帧旁白产物 1280x720，同一集里必然混排。
    流拷贝只看总时长是查不出来的 —— 时长照样对，坏的是流参数。
    """
    a = _make_clip(tmp_path / "a.mp4", with_audio=True)  # 320x240
    ff = _ffmpeg()
    b = tmp_path / "b.mp4"
    subprocess.run(
        [ff, "-y", "-loglevel", "error",
         "-f", "lavfi", "-i", "testsrc=duration=1:size=320x180:rate=10",
         "-f", "lavfi", "-i", "sine=frequency=440:duration=1",
         "-pix_fmt", "yuv420p", str(b)],
        check=True, capture_output=True,
    )
    dest = tmp_path / "out.mp4"
    assert concat_videos([a, b], dest) is True

    ma, mb, mo = probe_media(a), probe_media(b), probe_media(dest)
    assert (ma["width"], ma["height"]) != (mb["width"], mb["height"])
    # 输出只有一种分辨率，且等于第一段的画布（其余段缩放补边进来）
    assert (mo["width"], mo["height"]) == (ma["width"], ma["height"])
    total = float(ma.get("duration_sec") or 0) + float(mb.get("duration_sec") or 0)
    got = float(mo.get("duration_sec") or 0)
    assert abs(got - total) <= max(0.5, total * 0.1)
    assert has_audio_stream(dest)


def test_probe_media_reports_fps(tmp_path: Path) -> None:
    """probe_media 要给出 fps —— 拼接能不能流拷贝靠它判断。"""
    a = _make_clip(tmp_path / "a.mp4", with_audio=True)  # rate=10
    info = probe_media(a)
    assert info.get("fps") and abs(float(info["fps"]) - 10.0) < 0.5


def test_audio_mean_volume_separates_speech_from_silence(tmp_path: Path) -> None:
    """audio_mean_volume：有声（正弦波）应明显高于静音片 —— 对白静音质检的口径。"""
    from app.services.storage import audio_mean_volume

    ff = _ffmpeg()
    loud = tmp_path / "loud.mp4"
    subprocess.run(
        [ff, "-y", "-loglevel", "error",
         "-f", "lavfi", "-i", "sine=frequency=440:duration=2",
         "-f", "lavfi", "-i", "testsrc=duration=2:size=320x240:rate=10",
         "-c:v", "libx264", "-pix_fmt", "yuv420p", "-shortest", str(loud)],
        check=True, capture_output=True,
    )
    quiet = tmp_path / "quiet.mp4"
    subprocess.run(
        [ff, "-y", "-loglevel", "error",
         "-f", "lavfi", "-i", "testsrc=duration=2:size=320x240:rate=10",
         "-an", str(quiet)],
        check=True, capture_output=True,
    )
    loud_mean = audio_mean_volume(loud)
    quiet_mean = audio_mean_volume(quiet)
    assert loud_mean is not None and loud_mean > -32.0
    # 无音轨 / 全静音：读不到或低于阈值，都不该被当成「开了口」
    assert quiet_mean is None or quiet_mean < -32.0


def test_finished_episode_keeps_duration_and_pads_a_missing_soundtrack(tmp_path: Path):
    a = _make_clip(tmp_path / "a.mp4", with_audio=True)
    b = _make_clip(tmp_path / "b.mp4", with_audio=False)
    dest = tmp_path / "finished.mp4"
    assert concat_videos([a, b], dest, finish_audio=True)
    assert has_audio_stream(dest)
    assert abs(float(probe_media(dest)["duration_sec"]) - 2.0) < 0.2
    assert probe_media(dest)["width"] == 320


def test_finished_single_clip_does_not_require_trim_durations(tmp_path: Path):
    a = _make_clip(tmp_path / "a.mp4", with_audio=True)
    dest = tmp_path / "finished.mp4"
    assert concat_videos([a], dest, finish_audio=True)
    assert has_audio_stream(dest)
    assert abs(float(probe_media(dest)["duration_sec"]) - 1.0) < 0.2
