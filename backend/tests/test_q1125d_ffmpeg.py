"""q1125d：ffmpeg 改走 imageio-ffmpeg + 没有 ffprobe 时用 `ffmpeg -i` 取媒体信息 + 部署配置（E3）。

全部离线：不起 ffmpeg 进程、不碰网络、不改数据库。
`ffmpeg -i` 的 stderr 样例是真实输出（11-25 用 ffmpeg 7.1 对本机素材库里的片段跑出来的，
文件名换成 X.xxx，去掉了版本 / 编译参数那几行），每段上面写了同一个文件 ffprobe 的结果做对照。
"""

from __future__ import annotations

import re
from pathlib import Path
from types import SimpleNamespace

import pytest

from app.services import media_tools as mt
from app.services import video_concat as vc

REPO = Path(__file__).resolve().parents[2]

# ---------------------------------------------------------------- 真实样例

# clip.mp4：ffprobe 对照 {"format_duration": "5.000000", "streams": [{"codec_type": "video", "codec_name": "h264", "width": 736, "height": 1312, "avg_frame_rate": "24/1", "r_frame_rate": "24/1", "duration": "5.000000"}, {"codec_type": "audio", "codec_name": "aac", "width": null, "height": null, "avg_frame_rate": "0/0", "r_frame_rate": "0/0", "duration": "4.955250"}]}
MP4_H264_AAC = r"""Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'X.mp4':
  Metadata:
    major_brand     : isom
    minor_version   : 512
    compatible_brands: isomiso2avc1mp41
    encoder         : Lavf63.1.102
  Duration: 00:00:05.00, start: 0.000000, bitrate: 2764 kb/s
  Stream #0:0[0x1](und): Video: h264 (High) (avc1 / 0x31637661), yuv420p(tv, bt709, progressive), 736x1312, 2627 kb/s, 24 fps, 24 tbr, 12288 tbn (default)
      Metadata:
        handler_name    : VideoHandler
        vendor_id       : [0][0][0][0]
        encoder         : Lavc63.1.102 libx264
  Stream #0:1[0x2](und): Audio: aac (LC) (mp4a / 0x6134706D), 32000 Hz, stereo, fltp, 128 kb/s (default)
      Metadata:
        handler_name    : SoundHandler
        vendor_id       : [0][0][0][0]
[vost#0:0 @ 0x35758560] Automatic encoder selection failed Default encoder for format null (codec wrapped_avframe) is probably disabled. Please choose an encoder manually.
[vost#0:0 @ 0x35758560] Error selecting an encoder
Error opening output file -.
Error opening output files: Encoder not found
"""

# up.webm：ffprobe 对照 {"format_duration": null, "streams": [{"codec_type": "video", "codec_name": "vp8", "width": 640, "height": 360, "avg_frame_rate": "0/0", "r_frame_rate": "143/6", "duration": null}]}
WEBM_VP8_CHROME = r"""Input #0, matroska,webm, from 'X.webm':
  Metadata:
    encoder         : Chrome
  Duration: N/A, start: 0.000000, bitrate: N/A
  Stream #0:0(eng): Video: vp8, yuv420p(pc, bt709/bt709/iec61966-2-1), 640x360, SAR 1:1 DAR 16:9, 23.83 tbr, 1k tbn (default)
      Metadata:
        alpha_mode      : 1
[vost#0:0 @ 0x204887d0] Automatic encoder selection failed Default encoder for format null (codec wrapped_avframe) is probably disabled. Please choose an encoder manually.
[vost#0:0 @ 0x204887d0] Error selecting an encoder
Error opening output file -.
Error opening output files: Encoder not found
"""

# up.png：ffprobe 对照 {"format_duration": "0.040000", "streams": [{"codec_type": "video", "codec_name": "png", "width": 501, "height": 301, "avg_frame_rate": "25/1", "r_frame_rate": "25/1", "duration": "0.040000"}]}
PNG_STILL = r"""Input #0, image2, from 'X.png':
  Duration: 00:00:00.04, start: 0.000000, bitrate: 1083 kb/s
  Stream #0:0: Video: png, rgba(pc, gbr/unknown/unknown), 501x301, 25 fps, 25 tbr, 25 tbn
[vost#0:0 @ 0x1ba4b720] Automatic encoder selection failed Default encoder for format null (codec wrapped_avframe) is probably disabled. Please choose an encoder manually.
[vost#0:0 @ 0x1ba4b720] Error selecting an encoder
Error opening output file -.
Error opening output files: Encoder not found
"""

# noaudio.mov：ffprobe 对照 {"format_duration": "5.000000", "streams": [{"codec_type": "video", "codec_name": "h264", "width": 736, "height": 1312, "avg_frame_rate": "24/1", "r_frame_rate": "24/1", "duration": "5.000000"}]}
MOV_NO_AUDIO = r"""Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'X.mov':
  Metadata:
    major_brand     : qt  
    minor_version   : 512
    compatible_brands: qt  
    encoder         : Lavf61.7.100
  Duration: 00:00:05.00, start: 0.000000, bitrate: 2630 kb/s
  Stream #0:0[0x1]: Video: h264 (High) (avc1 / 0x31637661), yuv420p(tv, bt709, progressive), 736x1312, 2627 kb/s, 24 fps, 24 tbr, 12288 tbn (default)
      Metadata:
        handler_name    : VideoHandler
        vendor_id       : FFMP
        encoder         : Lavc63.1.102 libx264
[vost#0:0 @ 0x6ff9170] Automatic encoder selection failed Default encoder for format null (codec wrapped_avframe) is probably disabled. Please choose an encoder manually.
[vost#0:0 @ 0x6ff9170] Error selecting an encoder
Error opening output file -.
Error opening output files: Encoder not found
"""

# voice.mp3：ffprobe 对照 {"format_duration": "5.004000", "streams": [{"codec_type": "audio", "codec_name": "mp3", "width": null, "height": null, "avg_frame_rate": "0/0", "r_frame_rate": "0/0", "duration": "5.004000"}]}
MP3_AUDIO = r"""Input #0, mp3, from 'X.mp3':
  Metadata:
    major_brand     : isom
    minor_version   : 512
    compatible_brands: isomiso2avc1mp41
    encoder         : Lavf61.7.100
  Duration: 00:00:05.00, start: 0.034531, bitrate: 96 kb/s
  Stream #0:0: Audio: mp3 (mp3float), 32000 Hz, stereo, fltp, 96 kb/s
      Metadata:
        encoder         : Lavc61.19
"""

# voice.wav：ffprobe 对照 {"format_duration": "4.960000", "streams": [{"codec_type": "audio", "codec_name": "pcm_s16le", "width": null, "height": null, "avg_frame_rate": "0/0", "r_frame_rate": "0/0", "duration": "4.960000"}]}
WAV_AUDIO = r"""[aist#0:0/pcm_s16le @ 0x35d17520] Guessed Channel Layout: stereo
Input #0, wav, from 'X.wav':
  Metadata:
    encoder         : Lavf61.7.100
  Duration: 00:00:04.96, bitrate: 1024 kb/s
  Stream #0:0: Audio: pcm_s16le ([1][0][0][0] / 0x0001), 32000 Hz, stereo, s16, 1024 kb/s
"""

# voice.m4a：ffprobe 对照 {"format_duration": "4.956000", "streams": [{"codec_type": "audio", "codec_name": "aac", "width": null, "height": null, "avg_frame_rate": "0/0", "r_frame_rate": "0/0", "duration": "4.956000"}]}
M4A_AUDIO = r"""Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'X.m4a':
  Metadata:
    major_brand     : isom
    minor_version   : 512
    compatible_brands: isomiso2mp41
    encoder         : Lavf61.7.100
  Duration: 00:00:04.96, start: 0.000000, bitrate: 132 kb/s
  Stream #0:0[0x1](und): Audio: aac (LC) (mp4a / 0x6134706D), 32000 Hz, stereo, fltp, 128 kb/s (default)
      Metadata:
        handler_name    : SoundHandler
        vendor_id       : [0][0][0][0]
"""

# 手写补充：HEVC 29.97（显示成 29.97 fps）+ SAR/DAR 方括号；mp3 带封面（attached pic 不算画面）
HEVC_NTSC = r"""Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'D:\素材\手机 拍摄.MOV':
  Duration: 01:02:03.45, start: 0.000000, bitrate: 18000 kb/s
  Stream #0:0[0x1](und): Video: hevc (Main) (hvc1 / 0x31637668), yuv420p(tv, bt709), 1920x1080 [SAR 1:1 DAR 16:9], 17800 kb/s, 29.97 fps, 29.97 tbr, 600 tbn (default)
  Stream #0:1[0x2](und): Audio: aac (LC) (mp4a / 0x6134706D), 44100 Hz, stereo, fltp, 192 kb/s (default)
"""
MP3_WITH_COVER = r"""Input #0, mp3, from 'song.mp3':
  Duration: 00:03:21.70, start: 0.025057, bitrate: 320 kb/s
  Stream #0:0: Audio: mp3 (mp3float), 44100 Hz, stereo, fltp, 320 kb/s
  Stream #0:1: Video: mjpeg (Baseline), yuvj420p(pc, bt470bg/unknown/unknown), 500x500 [SAR 1:1 DAR 1:1], 90k tbr, 90k tbn (attached pic)
"""
NTSC_23976 = r"""Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'film.mp4':
  Duration: 00:00:10.01, start: 0.000000, bitrate: 900 kb/s
  Stream #0:0[0x1](und): Video: h264 (High) (avc1 / 0x31637661), yuv420p(progressive), 1280x720, 800 kb/s, 23.98 fps, 23.98 tbr, 24k tbn (default)
"""
MISSING_FILE = "X.mp4: No such file or directory\n"
BROKEN_FILE = "[mov,mp4,m4a,3gp,3g2,mj2 @ 0000020] moov atom not found\nX.mp4: Invalid data found when processing input\n"


# ---------------------------------------------------------------- 1. parse_ffmpeg_info（纯函数）

@pytest.mark.parametrize("text, expect", [
    (MP4_H264_AAC, dict(duration=5.0, width=736, height=1312, fps=24.0, has_video=True, has_audio=True,
                        video_codec="h264", audio_codec="aac")),
    (MOV_NO_AUDIO, dict(duration=5.0, width=736, height=1312, fps=24.0, has_video=True, has_audio=False,
                        video_codec="h264", audio_codec=None)),
    # Chrome 录的 webm：容器时长 N/A（ffprobe 也是 null），帧率只有 tbr（= r_frame_rate 143/6）
    (WEBM_VP8_CHROME, dict(duration=None, width=640, height=360, fps=23.83, has_video=True, has_audio=False,
                           video_codec="vp8")),
    (PNG_STILL, dict(duration=0.04, width=501, height=301, fps=25.0, has_video=True, has_audio=False,
                     video_codec="png")),
    (MP3_AUDIO, dict(duration=5.0, width=0, height=0, has_video=False, has_audio=True, audio_codec="mp3")),
    (WAV_AUDIO, dict(duration=4.96, has_video=False, has_audio=True, audio_codec="pcm_s16le")),
    (M4A_AUDIO, dict(duration=4.96, has_video=False, has_audio=True, audio_codec="aac")),
    (HEVC_NTSC, dict(duration=3723.45, width=1920, height=1080, fps=29.97, has_video=True, has_audio=True,
                     video_codec="hevc")),
    (MP3_WITH_COVER, dict(duration=201.7, width=0, height=0, has_video=False, has_audio=True)),
    (NTSC_23976, dict(duration=10.01, width=1280, height=720, fps=23.976)),
])
def test_parse_ffmpeg_info_real_samples(text, expect):
    info = mt.parse_ffmpeg_info(text)
    assert info["ok"] is True and info["error"] is None
    for key, value in expect.items():
        if isinstance(value, float):
            assert info[key] == pytest.approx(value, abs=0.006), key
        else:
            assert info[key] == value, key


def test_parse_ignores_hex_codec_tags_as_size():
    """(avc1 / 0x31637661) 里的 0x... 不能被当成分辨率。"""
    info = mt.parse_ffmpeg_info(MP4_H264_AAC)
    assert (info["width"], info["height"]) == (736, 1312)


def test_parse_only_reads_input_part():
    text = MOV_NO_AUDIO + "Output #0, mp4, to 'out.mp4':\n  Stream #0:0: Audio: aac (LC), 48000 Hz, stereo\n"
    assert mt.parse_ffmpeg_info(text)["has_audio"] is False


@pytest.mark.parametrize("text, word", [
    (MISSING_FILE, "No such file"),
    (BROKEN_FILE, "Invalid data"),
    ("", "ffmpeg"),
])
def test_parse_errors_are_reported_not_raised(text, word):
    info = mt.parse_ffmpeg_info(text)
    assert info["ok"] is False and word in info["error"]
    assert info["has_video"] is False and info["duration"] is None


@pytest.mark.parametrize("raw", [None, b"\xff\xfe garbage", 12345, "Input #0 but nothing else"])
def test_parse_never_raises(raw):
    info = mt.parse_ffmpeg_info(raw)
    assert isinstance(info, dict) and "ok" in info


def test_parse_accepts_bytes_with_chinese_path():
    info = mt.parse_ffmpeg_info(HEVC_NTSC.encode("utf-8"))
    assert info["ok"] and info["width"] == 1920


# ---------------------------------------------------------------- 2. 换成 ffprobe json 形状，老解析代码照用

def test_probe_json_feeds_video_concat_parse_probe():
    spec = vc.parse_probe(mt.info_to_probe_json(mt.parse_ffmpeg_info(MP4_H264_AAC)))
    assert (spec.width, spec.height, spec.fps, spec.has_audio) == (736, 1312, 24.0, True)
    assert spec.duration == pytest.approx(5.0)
    spec = vc.parse_probe(mt.info_to_probe_json(mt.parse_ffmpeg_info(MOV_NO_AUDIO)))
    assert spec.has_audio is False


def test_probe_json_select_and_rate_fraction():
    data = mt.info_to_probe_json(mt.parse_ffmpeg_info(NTSC_23976), select="v")
    assert data["streams"][0]["avg_frame_rate"] == "24000/1001"  # storage.probe_media 只认带 / 的
    assert data["format"]["duration"].startswith("10.01")
    audio = mt.info_to_probe_json(mt.parse_ffmpeg_info(MP3_WITH_COVER), select="v")
    assert audio["streams"] == []  # 封面图不是画面流，和 ffprobe -select_streams v:0 的效果一致（封面除外）
    a = mt.info_to_probe_json(mt.parse_ffmpeg_info(MP3_AUDIO), select="a")
    assert a["streams"] == [{"codec_type": "audio", "codec_name": "mp3"}]


def test_ffmpeg_probe_uses_injected_runner_and_command():
    seen = {}

    def runner(cmd, timeout):
        seen["cmd"], seen["timeout"] = cmd, timeout
        return WAV_AUDIO.encode()

    info = mt.ffmpeg_probe("a b.wav", ffmpeg="C:/ff/ffmpeg.exe", runner=runner)
    assert seen["cmd"] == ["C:/ff/ffmpeg.exe", "-hide_banner", "-nostdin", "-i", "a b.wav"]
    assert info["has_audio"] and info["duration"] == pytest.approx(4.96)


def test_ffmpeg_probe_runner_error_is_not_raised():
    def boom(cmd, timeout):
        raise TimeoutError("卡住了")

    info = mt.ffmpeg_probe("x.mp4", ffmpeg="ffmpeg", runner=boom)
    assert info["ok"] is False and "卡住了" in info["error"]
    assert mt.ffprobe_like("x.mp4", ffmpeg="ffmpeg", runner=boom) is None


# ---------------------------------------------------------------- 3. 找 ffmpeg：.env → PATH → imageio

def _which(table):
    return lambda name: table.get(name)


def test_find_ffmpeg_env_file_wins():
    got = mt.find_ffmpeg("D:/tools/ffmpeg.exe", which=_which({"ffmpeg": "/usr/bin/ffmpeg"}),
                         is_file=lambda p: p == "D:/tools/ffmpeg.exe", imageio=lambda: "X")
    assert got == {"path": "D:/tools/ffmpeg.exe", "source": "env", "note": None}


def test_find_ffmpeg_bad_env_falls_back_with_note():
    got = mt.find_ffmpeg('"D:/gone/ffmpeg.exe"', which=_which({"ffmpeg": "/usr/bin/ffmpeg"}),
                         is_file=lambda _p: False, imageio=lambda: None)
    assert got["path"] == "/usr/bin/ffmpeg" and got["source"] == "path"
    assert "FFMPEG_PATH" in got["note"] and "D:/gone/ffmpeg.exe" in got["note"]


def test_find_ffmpeg_default_name_uses_path_then_imageio():
    assert mt.find_ffmpeg("ffmpeg", which=_which({"ffmpeg": "C:/bin/ffmpeg.exe"}), is_file=lambda _p: False,
                          imageio=lambda: "IMG")["source"] == "path"
    got = mt.find_ffmpeg("ffmpeg", which=_which({}), is_file=lambda _p: False,
                         imageio=lambda: "C:/venv/imageio_ffmpeg/binaries/ffmpeg-win-x86_64-v9.0.2.exe")
    assert got["source"] == "imageio" and got["path"].endswith(".exe")


def test_find_ffmpeg_nothing_and_errors_never_raise():
    def boom(*_a):
        raise OSError("坏了")

    assert mt.find_ffmpeg("", which=boom, is_file=boom, imageio=boom) == {"path": None, "source": None, "note": None}
    assert mt.find_ffmpeg(None, which=_which({}), is_file=lambda _p: False, imageio=lambda: None)["path"] is None


def test_find_ffprobe_env_path_sibling_none():
    assert mt.find_ffprobe("D:/ff/ffprobe.exe", None, which=_which({}), is_file=lambda p: p == "D:/ff/ffprobe.exe")["source"] == "env"
    assert mt.find_ffprobe("ffprobe", None, which=_which({"ffprobe": "/usr/bin/ffprobe"}), is_file=lambda _p: False)["source"] == "path"
    sib = mt.find_ffprobe("ffprobe", "D:/ff/bin/ffmpeg.exe", which=_which({}),
                          is_file=lambda p: p.replace("\\", "/") == "D:/ff/bin/ffprobe.exe")
    assert sib["source"] == "sibling"
    # imageio 那个 ffmpeg 旁边没有 ffprobe → None（调用方改用 ffmpeg -i）
    assert mt.find_ffprobe("ffprobe", "C:/x/ffmpeg-win-x86_64-v9.0.2.exe", which=_which({}), is_file=lambda _p: False)["path"] is None


def test_tools_cache_and_status(monkeypatch):
    calls = []

    def fake_find(cfg, **_k):
        calls.append(cfg)
        return {"path": "C:/x/ffmpeg-imageio.exe", "source": "imageio", "note": None}

    monkeypatch.setattr(mt, "find_ffmpeg", fake_find)
    monkeypatch.setattr(mt, "find_ffprobe", lambda *_a, **_k: {"path": None, "source": None, "note": None})
    monkeypatch.setattr(mt, "_cache", {})
    first = mt.tools("ffmpeg", "ffprobe")
    second = mt.tools("ffmpeg", "ffprobe")
    assert first == second and calls == ["ffmpeg"]  # 找到的结果缓存住，不重复找
    monkeypatch.setattr(mt, "_configured", lambda: ("ffmpeg", "ffprobe"))
    st = mt.status()
    assert st["ok"] is True and st["source"] == "imageio" and st["ffprobe"] is None and st["probe_via"] == "ffmpeg"
    assert mt.ffmpeg_bin() == "C:/x/ffmpeg-imageio.exe" and mt.ffprobe_bin() == "ffprobe"


def test_tools_never_raises(monkeypatch):
    def boom(*_a, **_k):
        raise RuntimeError("x")

    monkeypatch.setattr(mt, "find_ffmpeg", boom)
    monkeypatch.setattr(mt, "_cache", {})
    assert mt.tools("ffmpeg", "ffprobe")["ffmpeg"] is None
    assert mt.ffmpeg_bin("ffmpeg") == "ffmpeg"  # 找不到原样返回，老调用方照旧走「起进程失败 → 降级」


def test_imageio_exe_missing_package_returns_none(monkeypatch):
    import builtins

    real_import = builtins.__import__

    def fake_import(name, *a, **k):
        if name == "imageio_ffmpeg":
            raise ImportError("no")
        return real_import(name, *a, **k)

    monkeypatch.setattr(builtins, "__import__", fake_import)
    assert mt._imageio_exe() is None


# ---------------------------------------------------------------- 4. 调用方：没有 ffprobe 也能用

FAKE_TOOLS = {"ffmpeg": "C:/x/ffmpeg-win-x86_64-v9.0.2.exe", "source": "imageio",
              "ffprobe": None, "ffprobe_source": None, "note": None}


@pytest.fixture
def imageio_only(monkeypatch):
    """模拟「只有 imageio-ffmpeg」：有 ffmpeg、没有 ffprobe；ffmpeg -i 返回给定样例。"""
    monkeypatch.setattr(mt, "tools", lambda *_a, **_k: dict(FAKE_TOOLS))
    box = {"text": MP4_H264_AAC}
    real = mt.ffmpeg_probe

    def fake_probe(path, *, ffmpeg=None, timeout=30, runner=None):
        return real(path, ffmpeg=ffmpeg or FAKE_TOOLS["ffmpeg"], timeout=timeout,
                    runner=lambda _c, _t: box["text"])

    monkeypatch.setattr(mt, "ffmpeg_probe", fake_probe)
    return box


def test_video_concat_status_ok_without_ffprobe(imageio_only):
    st = vc.ffmpeg_status()
    assert st["ok"] is True and st["ffprobe"] is None and st["source"] == "imageio"
    assert vc.ffmpeg_missing_message("导出") is None
    ff, fp = vc.require_ffmpeg()
    assert ff.endswith(".exe") and fp is None


def test_video_concat_explicit_mode_keeps_old_shape():
    """传了路径 / 查找器（老测试）时只按传入的找，不碰 imageio，返回原来的 4 个字段。"""
    st = vc.ffmpeg_status("ffmpeg", "ffprobe", which=lambda _n: None, is_file=lambda _p: False)
    assert st == {"ok": False, "ffmpeg": None, "ffprobe": None, "message": vc.FFMPEG_MISSING_MESSAGE}
    st = vc.ffmpeg_status("ffmpeg", "ffprobe", which=lambda n: "/usr/bin/ffmpeg" if n == "ffmpeg" else None,
                          is_file=lambda _p: False)
    assert st["ok"] is True and st["ffprobe"] is None  # q1125d：ffprobe 不再是必需的


def test_video_concat_probe_falls_back_to_ffmpeg(imageio_only, tmp_path):
    spec = vc.probe(None, tmp_path / "a.mp4")
    assert (spec.width, spec.height, spec.has_audio) == (736, 1312, True)
    imageio_only["text"] = MOV_NO_AUDIO
    assert vc.probe(None, tmp_path / "a.mov").has_audio is False


def test_video_concat_probe_without_any_ffmpeg_raises_missing(monkeypatch, tmp_path):
    monkeypatch.setattr(mt, "tools", lambda *_a, **_k: {**FAKE_TOOLS, "ffmpeg": None})
    with pytest.raises(vc.FfmpegMissingError):
        vc.probe(None, tmp_path / "a.mp4")


def test_storage_probe_functions_without_ffprobe(imageio_only, tmp_path):
    from app.services import storage

    clip = tmp_path / "clip.mp4"
    clip.write_bytes(b"x" * 10)
    info = storage.probe_media(clip)
    assert info["width"] == 736 and info["height"] == 1312 and info["fps"] == 24.0
    assert info["duration_sec"] == pytest.approx(5.0) and info["file_size_bytes"] == 10
    assert storage.has_audio_stream(clip) is True
    imageio_only["text"] = MOV_NO_AUDIO
    assert storage.has_audio_stream(clip) is False
    imageio_only["text"] = MP3_AUDIO
    audio = storage.probe_audio(clip)
    assert audio["codec"] == "mp3" and audio["duration_sec"] == pytest.approx(5.0)
    assert "width" not in storage.probe_media(clip)  # 纯音频：没有画面流，只有时长
    imageio_only["text"] = MISSING_FILE
    assert storage.probe_media(clip) == {} and storage.probe_audio(clip) == {}


def test_video_preview_playable_without_ffprobe(imageio_only, tmp_path):
    from app.services import video_previews

    assert video_previews._probe_playable(tmp_path / "p.mp4") is True
    imageio_only["text"] = BROKEN_FILE
    assert video_previews._probe_playable(tmp_path / "p.mp4") is False


def test_canvas_ready_needs_only_ffmpeg(imageio_only, monkeypatch):
    from app.api import project_canvas as canvas_api

    assert canvas_api._ffmpeg_ready() is True and canvas_api._media_tools_missing("倒放") is None
    monkeypatch.setattr(mt, "tools", lambda *_a, **_k: {**FAKE_TOOLS, "ffmpeg": None})
    text = canvas_api._media_tools_missing("倒放")
    assert "倒放做不了" in text and "安装" not in text  # 没有就照旧说做不了，不提安装


def test_junction_frames_locate_uses_media_tools(imageio_only):
    from app.services import junction_frames as jf

    assert jf.locate_ffmpeg() == FAKE_TOOLS["ffmpeg"] and jf.ffmpeg_message() is None


def test_config_bins_go_through_media_tools(imageio_only):
    from app.config import get_settings

    s = get_settings()
    assert s.ffmpeg_bin == FAKE_TOOLS["ffmpeg"]
    assert s.ffprobe_bin == (s.ffprobe_path or "ffprobe")  # 没有 ffprobe：原样返回配置值


# ---------------------------------------------------------------- 5. /tasks/_/capabilities

@pytest.mark.asyncio
async def test_capabilities_reports_source_and_ffprobe(imageio_only):
    from app.api import tasks as tasks_api

    out = (await tasks_api.capabilities(SimpleNamespace(id="u")))["ffmpeg"]
    assert out["ok"] is True and out["ffmpeg"] is True and out["ffprobe"] is False
    assert out["source"] == "imageio" and "imageio-ffmpeg" in out["source_text"]
    assert out["probe_via"] == "ffmpeg" and out["message"] is None and out["affected"] == []


@pytest.mark.asyncio
async def test_capabilities_missing_keeps_old_message(monkeypatch):
    from app.api import tasks as tasks_api

    monkeypatch.setattr(mt, "tools", lambda *_a, **_k: {**FAKE_TOOLS, "ffmpeg": None, "source": None})
    out = (await tasks_api.capabilities(SimpleNamespace(id="u")))["ffmpeg"]
    assert out["ok"] is False and out["source"] is None and out["affected"]
    assert "安装" not in out["message"] and "做不了" in out["message"]


# ---------------------------------------------------------------- 6. 安装 / 部署配置

def test_requirements_has_imageio_ffmpeg_not_on_linux():
    text = (REPO / "backend" / "requirements.txt").read_text(encoding="utf-8")
    line = next(ln for ln in text.splitlines() if ln.startswith("imageio-ffmpeg"))
    assert "==" in line and 'sys_platform != "linux"' in line


def test_check_and_run_installs_imageio_without_blocking():
    text = (REPO / "_check_and_run.cmd").read_text(encoding="ascii")
    assert "import imageio_ffmpeg" in text and "pip install" in text
    assert text.index("[0/4]") < text.index("[2/4] backend pytest")
    block = text[text.index("[0/4]"):text.index("[1/4]")]
    assert "exit /b" not in block and "goto :fail" not in block  # 装失败也不挡启动


def test_deploy_compose_pins_runtime_name():
    text = (REPO / "deploy" / "docker-compose.yml").read_text(encoding="utf-8")
    app = text[text.index("\n  app:"):text.index("\nvolumes:")]
    assert re.search(r"^\s+TASK_RUNTIME_NAME:\s*shotfilm-app\s*$", app, re.M)
    assert 'TASK_RUNTIME_ENABLED: "true"' in app


def test_deploy_dockerfile_installs_ffmpeg_with_ffprobe():
    text = (REPO / "deploy" / "Dockerfile").read_text(encoding="utf-8")
    assert re.search(r"apt-get install[^\n]*\bffmpeg\b", text)  # Debian 的 ffmpeg 包自带 ffprobe


def test_fixed_runtime_name_lets_recovery_claim_old_tasks(monkeypatch):
    from app.config import get_settings
    from app.services import task_recovery

    monkeypatch.setenv("TASK_RUNTIME_NAME", "shotfilm-app")
    from app.config import Settings

    assert Settings().runtime_name == "shotfilm-app"
    now = task_recovery._now()
    task = SimpleNamespace(worker_name="shotfilm-app", status="running", lease_expires_at=now)
    from datetime import timedelta

    assert task_recovery._is_orphan(task, single_process=False, own_name="shotfilm-app",
                                    now=now, grace=timedelta(seconds=30)) is True
    other = SimpleNamespace(worker_name="abc123:7", status="running", lease_expires_at=now)
    assert task_recovery._is_orphan(other, single_process=False, own_name="shotfilm-app",
                                    now=now, grace=timedelta(seconds=30)) is False
    assert get_settings() is not None
