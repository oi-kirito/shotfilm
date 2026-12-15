"""ACE Music 音乐生成。

ACE Music 提供 OpenAI Chat Completions 兼容接口，音频以 Data URL 返回。
这条链路只负责音乐，不复用方舟的语音合成接口。
"""

from __future__ import annotations

import base64
import binascii
import re
from dataclasses import dataclass, field

from app.services.ark.client import ArkClient

DATA_AUDIO_RE = re.compile(r"^data:audio/[^;,]+;base64,(.+)$", re.S)
MUSIC_DURATION_TOLERANCE_SECONDS = 0.5


@dataclass
class MusicResult:
    data: bytes
    fmt: str = "mp3"
    seconds: float = 0.0
    raw: dict = field(default_factory=dict)


def music_duration_is_sufficient(
    actual_seconds: float | None,
    requested_seconds: float,
) -> bool:
    if actual_seconds is None:
        return False
    try:
        actual = float(actual_seconds)
        requested = float(requested_seconds)
    except (TypeError, ValueError):
        return False
    return actual > 0 and (
        actual + MUSIC_DURATION_TOLERANCE_SECONDS >= requested
    )


def _audio_url(payload: dict) -> str:
    choices = payload.get("choices")
    if not isinstance(choices, list) or not choices:
        raise ValueError("ACE Music 没有返回生成结果")
    message = choices[0].get("message") if isinstance(choices[0], dict) else None
    audios = message.get("audio") if isinstance(message, dict) else None
    if not isinstance(audios, list) or not audios:
        raise ValueError("ACE Music 返回成功，但没有音频文件")
    first = audios[0] if isinstance(audios[0], dict) else {}
    audio_url = first.get("audio_url")
    url = audio_url.get("url") if isinstance(audio_url, dict) else audio_url
    if not isinstance(url, str) or not url.strip():
        raise ValueError("ACE Music 返回的音频地址为空")
    return url.strip()


async def generate_music(
    client: ArkClient,
    *,
    model: str,
    prompt: str,
    lyrics: str = "",
    duration: int = 30,
    instrumental: bool = False,
    language: str = "zh",
    fmt: str = "mp3",
    bpm: int | None = None,
) -> MusicResult:
    body_prompt = (prompt or "").strip()
    if not body_prompt:
        raise ValueError("音乐提示词不能为空")
    body_lyrics = (lyrics or "").strip()
    seconds = max(5, min(240, int(duration or 30)))
    audio_format = (fmt or "mp3").strip().lower()
    if audio_format not in {"mp3", "wav", "flac"}:
        audio_format = "mp3"

    audio_config: dict = {
        "duration": seconds,
        "vocal_language": (language or "zh").strip() or "zh",
        "instrumental": bool(instrumental),
        "format": audio_format,
    }
    if bpm:
        audio_config["bpm"] = max(30, min(300, int(bpm)))

    request = {
        "model": model,
        "messages": [{"role": "user", "content": body_prompt}],
        "audio_config": audio_config,
        "stream": False,
    }
    if body_lyrics:
        request["lyrics"] = body_lyrics
    if not client.enabled:
        raise RuntimeError(client.offline_reason() or "ACE Music 渠道未配置")

    payload = await client.request(
        "POST",
        "/v1/chat/completions",
        json_body=request,
        read_sec=900.0,
        retries=1,
    )
    url = _audio_url(payload)
    match = DATA_AUDIO_RE.match(url)
    if not match:
        raise ValueError("ACE Music 返回了不支持的音频格式")
    try:
        audio = base64.b64decode(match.group(1), validate=True)
    except (ValueError, binascii.Error) as exc:
        raise ValueError("ACE Music 返回的音频数据损坏") from exc
    if not audio:
        raise ValueError("ACE Music 返回了空音频")
    return MusicResult(
        data=audio,
        fmt=audio_format,
        seconds=float(seconds),
        raw={
            "model": payload.get("model") or model,
            "usage": payload.get("usage") or {},
            "bytes": len(audio),
        },
    )
