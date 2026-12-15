"""去字幕纯函数：矩形 → mask、工作流填参、云机核对。不用 ffmpeg、不联网。"""

from __future__ import annotations

import io
import json
from pathlib import Path

import pytest
from PIL import Image

from app.services import subtitle_removal as sr

DOCS = Path(__file__).resolve().parents[2] / "docs" / "交接资料" / "去字幕"


def _load(name: str) -> dict:
    return json.loads((DOCS / name).read_text(encoding="utf-8"))


def test_default_rect_is_bottom_18_percent():
    r = sr.normalize_rect(None)
    assert r["h"] == pytest.approx(0.18)
    assert r["y"] + r["h"] == pytest.approx(0.98)


def test_normalize_rect_clamps_and_flips():
    r = sr.normalize_rect({"x": 0.9, "y": 1.1, "w": -0.5, "h": -0.3})
    assert r == {"x": 0.4, "y": 0.8, "w": 0.5, "h": 0.2}


@pytest.mark.parametrize("bad", [{"x": 0.1}, {"x": "a", "y": 0, "w": 1, "h": 1}, {"x": 0, "y": 0, "w": 0.001, "h": 0.5}])
def test_normalize_rect_rejects_bad_input(bad):
    with pytest.raises(sr.SubtitleRemovalError):
        sr.normalize_rect(bad)


def test_mask_png_matches_video_size_and_rect():
    data = sr.mask_png({"x": 0.0, "y": 0.82, "w": 1.0, "h": 0.18}, 736, 1312)
    image = Image.open(io.BytesIO(data))
    assert image.size == (736, 1312) and image.mode == "L"
    top = int(0.82 * 1312)
    assert image.getpixel((10, top - 2)) == 0
    assert image.getpixel((10, top + 2)) == 255
    assert image.getpixel((735, 1311)) == 255


def test_mask_png_multiple_rects_and_pad():
    data = sr.mask_png(
        [{"x": 0.1, "y": 0.1, "w": 0.1, "h": 0.1}, {"x": 0.5, "y": 0.8, "w": 0.4, "h": 0.1}], 100, 100, pad=2
    )
    image = Image.open(io.BytesIO(data))
    assert image.getpixel((8, 8)) == 255  # pad 外扩了 2 像素
    assert image.getpixel((60, 85)) == 255
    assert image.getpixel((40, 40)) == 0


def test_process_size_keeps_ratio_and_multiple_of_8():
    assert sr.process_size(736, 1312) == (368, 656)
    w, h = sr.process_size(320, 240)  # 小于目标不放大
    assert (w, h) == (320, 240)
    assert all(v % 8 == 0 for v in sr.process_size(1080, 1920))


@pytest.mark.parametrize("name", ["workflow_propainter.api.json", "workflow_fast_blur.api.json"])
def test_templates_fill(name):
    wf = _load(name)
    out = sr.fill_workflow(wf, video_name="sub/clip.mp4", mask_name="mask_1.png", width=736, height=1312)
    fields = sr.detect_fields(out)
    assert out["1"]["inputs"]["video"] == "sub/clip.mp4"
    assert out["3"]["inputs"]["image"] == "mask_1.png"
    assert out["1"]["inputs"]["force_rate"] == 0 and out["1"]["inputs"]["frame_load_cap"] == 0
    combine = out[fields.output_node]["inputs"]
    assert combine["audio"] == ["1", 2]          # 原音轨从 LoadVideo 接回
    assert combine["frame_rate"] == ["2", 5]     # 原帧率
    assert wf["1"]["inputs"]["video"] != "sub/clip.mp4"  # 不改入参


def test_propainter_process_size_written():
    out = sr.fill_workflow(_load("workflow_propainter.api.json"), video_name="v.mp4", mask_name="m.png",
                           width=1080, height=1920, mask_expand=10)
    pw, ph = sr.process_size(1080, 1920)
    assert (out["13"]["inputs"]["width"], out["13"]["inputs"]["height"]) == (pw, ph)
    assert (out["9"]["inputs"]["width"], out["11"]["inputs"]["height"]) == (pw, ph)
    assert out["14"]["inputs"]["width"] == ["2", 8]  # 放回原尺寸的节点不动
    assert out["8"]["inputs"]["expand"] == 10


def test_detect_fields_errors_in_chinese():
    with pytest.raises(sr.SubtitleRemovalError, match="读视频"):
        sr.detect_fields({"1": {"class_type": "LoadImage", "inputs": {"image": "a.png"}}})
    with pytest.raises(sr.SubtitleRemovalError, match="文件名"):
        sr.fill_workflow(_load("workflow_fast_blur.api.json"), video_name="", mask_name="m.png")


def _all_keys(*groups):
    return {n for g in groups for n in g}


def test_check_instance_verdicts():
    core = set(sr.CORE_MASK_NODES)
    vhs = set(sr.VIDEO_IO_GROUPS["vhs"])
    assert sr.check_instance(core | vhs | {"ProPainterInpaint"})["verdict"] == "ready"
    assert sr.check_instance(core | vhs)["verdict"] == "fast_only"
    r = sr.check_instance(core | {"ProPainterInpaint"})
    assert r["verdict"] == "install" and any("VideoHelperSuite" in h for h in r["hints"])
    assert sr.check_instance(vhs | {"ProPainterInpaint"})["verdict"] == "blocked"


def test_check_instance_kijai_needs_weights():
    keys = set(sr.CORE_MASK_NODES) | set(sr.VIDEO_IO_GROUPS["vhs"]) | set(sr.ERASER_GROUPS["minimax_kijai"])
    assert sr.check_instance(keys, {"diffusion_models": [], "vae": []})["verdict"] == "fast_only"
    ok = sr.check_instance(keys, {"diffusion_models": ["Wan2_1-MiniMaxRemover_1_3B_fp16.safetensors"],
                                  "vae": ["Wan2_1_VAE_bf16.safetensors"]})
    assert ok["verdict"] == "ready" and ok["erasers"] == ["minimax_kijai"]


def test_vhs_combine_ok():
    good = {"VHS_VideoCombine": {"input": {"required": {"format": [["image/gif", "video/h264-mp4"]]},
                                           "optional": {"audio": ["AUDIO"]}}}}
    assert sr.vhs_combine_ok(good)
    bad = {"VHS_VideoCombine": {"input": {"required": {"format": [["image/gif", "image/webp"]]}, "optional": {}}}}
    assert not sr.vhs_combine_ok(bad)


def test_module_has_no_ffmpeg_or_subprocess():
    src = Path(sr.__file__).read_text(encoding="utf-8")
    assert "import subprocess" not in src and "ffmpeg_bin" not in src
