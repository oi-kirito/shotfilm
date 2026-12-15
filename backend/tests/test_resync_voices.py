"""批量刷「AI 推荐」的角色音色（`resync_ai_character_voices`）。

一键生成资源时会顺带跑它：老项目里按旧规则配的音色，点一次就能对齐新规则。
手动挑过的（voice_source == "manual"）绝不能被覆盖。
"""

from types import SimpleNamespace

import pytest

from app.api import projects


class FakeResult:
    def __init__(self, rows):
        self._rows = rows

    def scalar_one_or_none(self):
        return self._rows[0] if self._rows else None

    def scalars(self):
        return self

    def all(self):
        return self._rows


class FakeSession:
    """按调用顺序发结果：先人物小传那条 select，再资产列表那条。"""

    def __init__(self, script_row, assets):
        self._results = [FakeResult([script_row]), FakeResult(assets)]
        self.flushes = 0

    async def execute(self, stmt):
        return self._results.pop(0)

    async def flush(self):
        self.flushes += 1


def _asset(**over):
    base = dict(
        id="a1",
        name="苏建军",
        description="五十岁左右，身形瘦削，背微驼。面容沧桑。",
        audio_text="我是苏建军。五十岁左右，身形瘦削，背微驼。面容沧桑。",
        voice_key="narrator",
        voice_source="ai",
        audio_url=None,
        audio_status="pending",
        audio_seconds=None,
        audio_asset_id=None,
    )
    base.update(over)
    return SimpleNamespace(**base)


def _script():
    return SimpleNamespace(
        content_json={
            "characters": [
                {"name": "苏建军", "bio": "苏念养父，性格懦弱沉默。"},
            ]
        }
    )


@pytest.mark.asyncio
async def test_stale_ai_voice_is_refreshed():
    asset = _asset()
    session = FakeSession(_script(), [asset])
    changed = await projects.resync_ai_character_voices(session, "p1")

    assert changed == 1
    assert asset.voice_key == "male_steady"
    assert asset.voice_source == "ai"


@pytest.mark.asyncio
async def test_manual_pick_is_never_overwritten():
    asset = _asset(voice_source="manual", voice_key="female_warm")
    session = FakeSession(_script(), [asset])
    changed = await projects.resync_ai_character_voices(session, "p1")

    assert changed == 0
    assert asset.voice_key == "female_warm"


@pytest.mark.asyncio
async def test_already_correct_voice_is_left_alone():
    asset = _asset(voice_key="male_steady")
    session = FakeSession(_script(), [asset])
    changed = await projects.resync_ai_character_voices(session, "p1")

    assert changed == 0


@pytest.mark.asyncio
async def test_voice_change_invalidates_synthesized_audio():
    asset = _asset(audio_url="/static/audio/a.mp3", audio_asset_id="tts", audio_status="ready")
    session = FakeSession(_script(), [asset])
    await projects.resync_ai_character_voices(session, "p1")

    assert asset.voice_key == "male_steady"
    assert asset.audio_status == "pending"
    assert asset.audio_url is None
