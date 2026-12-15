import json
import subprocess
from types import SimpleNamespace

import pytest

from app.config import get_settings
from app.services import media_tools, storage
from app.services.media_quality import save_media_review


def test_h3_grid_overhang_is_aligned_with_audio_and_original_preserved(tmp_path):
    cfg = get_settings()
    # q1125d：只有 imageio-ffmpeg 时没有 ffprobe，而这里要靠 ffprobe 数 nb_frames
    if not media_tools.ffmpeg_exe():
        pytest.skip("本机没有 ffmpeg")
    if not media_tools.ffprobe_exe():
        pytest.skip("没有 ffprobe（imageio-ffmpeg 不带），数帧数这一步只能用 ffprobe")
    src, dest = tmp_path / '124-frames.mp4', tmp_path / '120-frames.mp4'
    subprocess.run([cfg.ffmpeg_bin, '-y', '-v', 'error',
        '-f', 'lavfi', '-i', 'testsrc2=size=64x32:rate=24:duration=5.166667',
        '-f', 'lavfi', '-i', 'sine=frequency=500:duration=5.166667',
        '-frames:v', '124', '-c:v', 'libx264', '-c:a', 'aac', str(src)], check=True)
    original = src.read_bytes()
    assert storage.align_h3_duration(src, dest, 5)
    data = json.loads(subprocess.check_output([media_tools.ffprobe_exe(), '-v', 'error',
        '-show_entries', 'format=duration:stream=codec_type,nb_frames', '-of', 'json', str(dest)]))
    assert abs(float(data['format']['duration']) - 5) < 0.04
    assert next(s for s in data['streams'] if s['codec_type'] == 'video')['nb_frames'] == '120'
    assert any(s['codec_type'] == 'audio' for s in data['streams'])
    assert src.read_bytes() == original
    assert not storage.align_h3_duration(dest, tmp_path / 'unchanged.mp4', 5)


def test_completed_output_does_not_create_a_content_review_state():
    ctx = SimpleNamespace(task=SimpleNamespace(result={'quality_reviews': {'c': {'status': 'passed'}}}))
    clip = SimpleNamespace(version=2)
    save_media_review(ctx, clip, 'c', '/video.mp4', dialogue=True)
    assert clip.quality_review is None


def test_blurred_or_unseen_hand_contact_stays_unverified():
    from app.services.clip_qa import _review_content

    shots = [{'visual': '女子用左手格挡，右手握住录音机。'}]
    verdict = {'hand_object_contact_ok': None}
    assert _review_content(verdict, shots) == []
    assert verdict['content_review'] == 'unverified'
    verdict['hand_object_contact_ok'] = False
    assert _review_content(verdict, shots)
    assert verdict['content_review'] == 'failed'
