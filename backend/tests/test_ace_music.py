import base64

import pytest

from app.services.ark.music import generate_music


class _Client:
    enabled = True

    def __init__(self, payload: dict) -> None:
        self.payload = payload
        self.request_body: dict | None = None

    async def request(self, _method: str, _path: str, **kwargs):
        self.request_body = kwargs["json_body"]
        return self.payload


@pytest.mark.asyncio
async def test_ace_music_decodes_data_url_and_keeps_lyrics() -> None:
    audio = b"ID3-test-music"
    encoded = base64.b64encode(audio).decode()
    client = _Client(
        {
            "model": "acemusic/acestep-v1.5-turbo",
            "choices": [
                {
                    "message": {
                        "audio": [
                            {
                                "audio_url": {
                                    "url": f"data:audio/mpeg;base64,{encoded}",
                                }
                            }
                        ]
                    }
                }
            ],
        }
    )

    result = await generate_music(
        client,  # type: ignore[arg-type]
        model="acemusic/acestep-v1.5-turbo",
        prompt="中国风电影主题曲，弦乐与笛声",
        lyrics="[Verse 1]\n山风吹过长夜",
        duration=30,
        instrumental=False,
    )

    assert result.data == audio
    assert result.fmt == "mp3"
    assert result.seconds == 30
    assert client.request_body is not None
    assert client.request_body["lyrics"] == "[Verse 1]\n山风吹过长夜"
    assert client.request_body["audio_config"] == {
        "duration": 30,
        "vocal_language": "zh",
        "instrumental": False,
        "format": "mp3",
    }


@pytest.mark.asyncio
async def test_ace_music_rejects_response_without_audio() -> None:
    client = _Client(
        {
            "choices": [{"message": {"content": "Music generated successfully."}}],
        }
    )

    with pytest.raises(ValueError, match="没有音频文件"):
        await generate_music(
            client,  # type: ignore[arg-type]
            model="acemusic/acestep-v1.5-turbo",
            prompt="轻快的片头曲",
            instrumental=True,
        )
