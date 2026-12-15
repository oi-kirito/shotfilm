"""衔接抽帧核验：比对阈值（合成图片）、ffmpeg 命令、缓存键、抽帧缓存（假执行器，不需要真的装 ffmpeg）。"""

from pathlib import Path

import pytest
from PIL import Image, ImageDraw

from app.services import junction_frames as jf


def _gradient(c1=(200, 120, 60), c2=(30, 40, 90), rect=None, size=(480, 270)) -> Image.Image:
    w, h = size
    im = Image.new("RGB", size)
    draw = ImageDraw.Draw(im)
    for x in range(w):
        t = x / w
        draw.line([(x, 0), (x, h)], fill=tuple(int(a * (1 - t) + b * t) for a, b in zip(c1, c2)))
    if rect:
        draw.rectangle(rect, fill=(240, 240, 240))
    return im


BASE = dict(rect=(100, 60, 180, 220))


# ---------------------------------------------------------------- 同机位连续
def test_continuous_same_frame_passes():
    a = _gradient(**BASE)
    out = jf.compare_frames(a, a.copy(), "continuous")
    assert out["status"] == "passed" and out["metrics"]["hash"] == 0


def test_continuous_small_motion_passes():
    a = _gradient(**BASE)
    moved = _gradient(rect=(106, 60, 186, 220))  # 人物挪了 6 像素
    assert jf.compare_frames(a, moved, "continuous")["status"] == "passed"


def test_continuous_different_picture_is_red():
    a = _gradient(**BASE)
    other = _gradient(c1=(30, 40, 90), c2=(200, 120, 60), rect=(300, 20, 420, 120))
    out = jf.compare_frames(a, other, "continuous")
    assert out["status"] == "failed"
    assert out["message"].startswith("首帧没接上上一镜")
    assert out["metrics"]["hash"] > jf.CONT_HASH_FAIL


def test_continuous_color_jump_is_red_even_if_structure_same():
    # 纯色图 dHash 都是 0，但颜色完全不同 → 直方图兜住
    red = Image.new("RGB", (320, 180), (200, 40, 40))
    blue = Image.new("RGB", (320, 180), (40, 40, 200))
    out = jf.compare_frames(red, blue, "continuous")
    assert out["metrics"]["hash"] == 0 and out["status"] == "failed"


def test_continuous_resolution_does_not_matter():
    a = _gradient(**BASE)
    assert jf.compare_frames(a, a.resize((960, 540)), "continuous")["status"] == "passed"


def test_black_frame_cannot_be_compared():
    a = _gradient(**BASE)
    black = Image.new("RGB", (480, 270), (3, 3, 3))
    out = jf.compare_frames(a, black, "continuous")
    assert out["status"] == "warn" and "全黑" in out["message"]


# ---------------------------------------------------------------- 同场切镜：只比光线
def test_cut_new_composition_same_light_passes():
    a = _gradient(**BASE)
    reframed = _gradient(rect=(300, 20, 420, 120))
    out = jf.compare_frames(a, reframed, "cut")
    assert out["status"] == "passed"


def test_cut_brightness_jump_is_yellow():
    a = _gradient(**BASE)
    night = _gradient(c1=(40, 30, 20), c2=(10, 10, 30), **BASE)
    out = jf.compare_frames(a, night, "cut")
    assert out["status"] == "warn" and out["message"].startswith("光线或色调跳变")
    assert out["metrics"]["luma"] > jf.CUT_LUMA_WARN


def test_cut_warm_to_cool_is_yellow():
    warm = _gradient(**BASE)
    cool = _gradient(c1=(60, 120, 200), c2=(90, 40, 30), rect=(300, 60, 380, 220))
    out = jf.compare_frames(warm, cool, "cut")
    assert out["status"] == "warn" and out["metrics"]["cast"] > jf.CUT_CAST_WARN


# ---------------------------------------------------------------- 换场 / 跳时：不比画面
@pytest.mark.parametrize("kind", ["scene_change", "time_jump"])
def test_scene_change_and_time_jump_skip(kind):
    a = _gradient(**BASE)
    black = Image.new("RGB", (480, 270), (0, 0, 0))
    out = jf.compare_frames(a, black, kind)
    assert out["status"] == "passed" and out["metrics"] == {}


def test_thresholds_are_ordered():
    assert jf.CONT_HASH_WARN < jf.CONT_HASH_FAIL
    assert jf.CONT_HIST_WARN < jf.CONT_HIST_FAIL
    assert set(jf.thresholds()) == {"continuous", "cut", "dark_luma"}


# ---------------------------------------------------------------- 命令 / 缓存键
def test_grab_commands():
    head = jf.build_grab_cmd("ffmpeg", "in.mp4", "out.jpg", at="head")
    assert head[:4] == ["ffmpeg", "-y", "-loglevel", "error"]
    assert "-ss" not in head and "-sseof" not in head and head[-1] == "out.jpg"
    assert head[head.index("-frames:v") + 1] == "1"
    tail = jf.build_grab_cmd("ffmpeg", "in.mp4", "out.jpg", at="tail")
    assert tail[tail.index("-sseof") + 1] == f"-{jf.TAIL_SEEK_SEC}"
    assert tail[tail.index("-update") + 1] == "1"
    assert tail.index("-sseof") < tail.index("-i")
    with pytest.raises(ValueError):
        jf.build_grab_cmd("ffmpeg", "in.mp4", "out.jpg", at="middle")


def test_cache_key_changes_with_video_position_and_file():
    k = jf.cache_key("/static/a.mp4", "head", "10-1")
    assert k == jf.cache_key("/static/a.mp4", "head", "10-1")
    assert k != jf.cache_key("/static/b.mp4", "head", "10-1")
    assert k != jf.cache_key("/static/a.mp4", "tail", "10-1")
    assert k != jf.cache_key("/static/a.mp4", "head", "11-2")


# ---------------------------------------------------------------- 抽帧缓存（假 ffmpeg）
@pytest.fixture()
def static_dir(tmp_path, monkeypatch):
    from app.services import storage

    monkeypatch.setattr(storage, "static_root", lambda: tmp_path)
    (tmp_path / "generated").mkdir()
    video = tmp_path / "generated" / "clip.mp4"
    video.write_bytes(b"fake video")
    return tmp_path


def _fake_runner(calls):
    def run(cmd):
        calls.append(cmd)
        _gradient(**BASE).save(cmd[-1], "JPEG")
    return run


def test_grab_uses_cache_until_video_changes(static_dir):
    calls: list = []
    first = jf.grab("/static/generated/clip.mp4", "head", runner=_fake_runner(calls), ffmpeg="ffmpeg")
    assert first.url.startswith("/static/junction_frames/") and first.path.is_file() and not first.cached
    again = jf.grab("/static/generated/clip.mp4", "head", runner=_fake_runner(calls), ffmpeg="ffmpeg")
    assert again.cached and again.path == first.path and len(calls) == 1
    # 同名覆盖重出：文件大小变了 → 重新抽
    (static_dir / "generated" / "clip.mp4").write_bytes(b"another fake video, longer")
    third = jf.grab("/static/generated/clip.mp4", "head", runner=_fake_runner(calls), ffmpeg="ffmpeg")
    assert not third.cached and len(calls) == 2
    assert not list(static_dir.rglob("*.tmp.jpg"))


def test_tail_reuses_existing_last_frame(static_dir):
    tail = static_dir / "generated" / "tail.jpg"
    _gradient(**BASE).save(tail, "JPEG")
    calls: list = []
    frame = jf.tail_frame("/static/generated/clip.mp4", "/static/generated/tail.jpg",
                          runner=_fake_runner(calls), ffmpeg="ffmpeg")
    assert frame.reused and frame.path == tail and calls == []
    # 尾帧文件不在了 → 自己抽
    frame = jf.tail_frame("/static/generated/clip.mp4", "/static/generated/gone.jpg",
                          runner=_fake_runner(calls), ffmpeg="ffmpeg")
    assert not frame.reused and len(calls) == 1 and "-sseof" in calls[0]


def test_missing_ffmpeg_and_missing_video_give_chinese_errors(static_dir, monkeypatch):
    monkeypatch.setattr(jf, "locate_ffmpeg", lambda configured=None: None)
    with pytest.raises(jf.FfmpegMissing) as exc:
        jf.grab("/static/generated/clip.mp4", "head")
    assert "没有可用的 ffmpeg" in str(exc.value)
    assert jf.ffmpeg_message() == jf.FFMPEG_MISSING_MESSAGE
    with pytest.raises(jf.FrameError) as exc:
        jf.grab("/static/generated/nope.mp4", "head", ffmpeg="ffmpeg")
    assert "不存在" in str(exc.value)
    with pytest.raises(jf.FrameError):
        jf.grab("", "head", ffmpeg="ffmpeg")


def test_compare_files_reads_jpegs(tmp_path: Path):
    a, b = tmp_path / "a.jpg", tmp_path / "b.jpg"
    _gradient(**BASE).save(a, "JPEG")
    _gradient(c1=(30, 40, 90), c2=(200, 120, 60), rect=(300, 20, 420, 120)).save(b, "JPEG")
    assert jf.compare_files(a, a, "continuous")["status"] == "passed"
    assert jf.compare_files(a, b, "continuous")["status"] == "failed"
