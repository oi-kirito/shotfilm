from types import SimpleNamespace

import pytest

from app.services.tasks.context import HandlerError
from app.services.tasks.handlers.comic import (
    _collect_clip_asset_refs,
    _ensure_real_text_result,
)


def _asset(asset_id: str, name: str):
    return SimpleNamespace(id=asset_id, name=name)


def test_mock_text_result_is_rejected():
    result = SimpleNamespace(raw={"mock": True}, text="{}")

    with pytest.raises(HandlerError, match="演示素材"):
        _ensure_real_text_result(result, "片段提示词")


def test_clip_asset_refs_reads_member_frame_and_video_prompts():
    member = SimpleNamespace(
        body="Voice over only.",
        frame_prompt="Ronye stands in the Plaza.",
        video_prompt="Ronye watches the Dragon.",
    )

    refs = _collect_clip_asset_refs(
        [member],
        [],
        {},
        [
            _asset("ronye", "Ronye"),
            _asset("plaza", "Plaza"),
            _asset("dragon", "Dragon"),
        ],
        [],
    )

    assert refs == ["ronye", "plaza", "dragon"]


def test_clip_asset_refs_keep_previous_valid_ids_when_detection_is_empty():
    member = SimpleNamespace(body="Voice over only.", frame_prompt="", video_prompt="")

    refs = _collect_clip_asset_refs(
        [member],
        [],
        {},
        [_asset("ronye", "Ronye")],
        ["missing", "ronye"],
    )

    assert refs == ["ronye"]
