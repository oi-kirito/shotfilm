from pathlib import Path

from PIL import Image, ImageDraw

from app.services import storage


def test_character_bust_crop_stops_before_the_next_view(tmp_path: Path) -> None:
    source = tmp_path / "character_board.png"
    image = Image.new("RGB", (1000, 400), "white")
    draw = ImageDraw.Draw(image)
    draw.rectangle((0, 14, 190, 294), fill="black")
    draw.rectangle((300, 14, 490, 294), fill="black")
    image.save(source)

    left, width, _top, _height = storage._character_bust_crop_box(source)

    assert left == 0.0
    assert 0.18 <= width < 0.22


def test_character_bust_crop_supports_wider_than_requested_portrait(tmp_path: Path) -> None:
    source = tmp_path / "wide_character_board.png"
    image = Image.new("RGB", (1000, 400), "white")
    draw = ImageDraw.Draw(image)
    draw.rectangle((0, 14, 480, 294), fill="black")
    draw.rectangle((560, 14, 640, 294), fill="black")
    image.save(source)

    _left, width, _top, _height = storage._character_bust_crop_box(source)

    assert 0.48 <= width < 0.53


def test_character_bust_crop_requires_a_separator(tmp_path: Path) -> None:
    source = tmp_path / "no_separator.png"
    Image.new("RGB", (1000, 400), "black").save(source)

    assert storage._character_bust_crop_box(source) is None


def test_video_quality_rejects_flat_frames(tmp_path: Path, monkeypatch) -> None:
    video = tmp_path / "flat.mp4"
    video.write_bytes(b"x" * 1024)
    monkeypatch.setattr(
        storage,
        "probe_media",
        lambda _path: {"duration_sec": 5},
    )
    monkeypatch.setattr(storage, "_frame_has_detail", lambda _path, _at: False)

    issue = storage.video_quality_issue(video)

    assert issue is not None
    assert "纯色" in issue


def test_video_quality_requires_signal_for_singing(
    tmp_path: Path, monkeypatch
) -> None:
    video = tmp_path / "silent.mp4"
    video.write_bytes(b"x" * 1024)
    monkeypatch.setattr(
        storage,
        "probe_media",
        lambda _path: {"duration_sec": 5},
    )
    monkeypatch.setattr(storage, "has_audio_stream", lambda _path: True)
    monkeypatch.setattr(storage, "audio_mean_volume", lambda _path: -60.0)
    monkeypatch.setattr(storage, "_frame_has_detail", lambda _path, _at: True)

    issue = storage.video_quality_issue(
        video,
        require_audio=True,
        require_audio_signal=True,
    )

    assert issue is not None
    assert "静音" in issue


def test_video_quality_rejects_suspicious_bitrate(
    tmp_path: Path, monkeypatch
) -> None:
    video = tmp_path / "placeholder.mp4"
    video.write_bytes(b"x" * 1024)
    monkeypatch.setattr(
        storage,
        "probe_media",
        lambda _path: {"duration_sec": 10},
    )

    issue = storage.video_quality_issue(
        video,
        min_bytes_per_second=1024,
    )

    assert issue is not None
    assert "码率" in issue


def test_video_quality_rejects_wrong_duration(
    tmp_path: Path, monkeypatch
) -> None:
    video = tmp_path / "short.mp4"
    video.write_bytes(b"x" * 1024)
    monkeypatch.setattr(
        storage,
        "probe_media",
        lambda _path: {"duration_sec": 3.0},
    )
    monkeypatch.setattr(storage, "_frame_has_detail", lambda _path, _at: True)

    issue = storage.video_quality_issue(
        video,
        expected_duration_sec=10.0,
    )

    assert issue is not None
    assert "时长异常" in issue


def test_video_quality_rejects_static_motion(
    tmp_path: Path, monkeypatch
) -> None:
    video = tmp_path / "static.mp4"
    video.write_bytes(b"x" * 1024)
    monkeypatch.setattr(
        storage,
        "probe_media",
        lambda _path: {"duration_sec": 5},
    )
    monkeypatch.setattr(storage, "_frame_has_detail", lambda _path, _at: True)
    monkeypatch.setattr(storage, "_motion_score", lambda _path: 0.01)

    issue = storage.video_quality_issue(video, require_motion=True)

    assert issue is not None
    assert "几乎没有运动" in issue
