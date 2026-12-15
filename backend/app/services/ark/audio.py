"""语音合成（TTS）。

漫剧要「角色开口」，所以资产除了定妆图还得有配音。

- 真上游：走方舟 OpenAI 兼容的 `POST /audio/speech`（豆包语音合成模型），
  返回音频字节流（mp3）。
- Mock（ARK_MOCK=true 或没配 Key）：本地用 FFmpeg 拼一段占位音，
  时长按字数估算 —— 播放器上的秒数、波形都不是假的，联调能真听、真拖。
"""

from __future__ import annotations

import base64
import logging
from dataclasses import dataclass, field
from pathlib import Path

from app.services.ark.client import ArkClient
from app.services.ark.mock import estimate_speech_seconds, mock_audio_bytes
from app.services.model_catalog import VOICE_REFERENCES, upstream_voice

logger = logging.getLogger(__name__)

# 上游单次合成的文本上限，超了截断（长台词应该拆成多条，而不是硬塞）
MAX_TEXT_CHARS = 600


@dataclass
class AudioResult:
    """`data` 有值 = 拿到字节；否则看 `remote_url`（上游给的是链接）。"""

    data: bytes | None = None
    remote_url: str | None = None
    fmt: str = "mp3"
    seconds: float = 0.0
    raw: dict = field(default_factory=dict)


async def synthesize_speech(
    client: ArkClient,
    *,
    model: str,
    text: str,
    voice: str = "female_bright",
    speed: float = 1.0,
    fmt: str = "mp3",
    mock_dest: Path | None = None,
) -> AudioResult:
    """文本 → 音频。

    `mock_dest` 是 mock 分支要写文件的位置（FFmpeg 只能写文件，不像生图能直接在内存里拼）。
    """
    body_text = (text or "").strip()[:MAX_TEXT_CHARS]
    if not body_text:
        raise ValueError("合成文本为空")

    if not client.enabled:
        return _mock_result(
            text=body_text, voice=voice, fmt=fmt, mock_dest=mock_dest
        )

    payload = {
        "model": model,
        "input": body_text,
    }
    reference = VOICE_REFERENCES.get((voice or "").strip())
    if reference:
        audio = base64.b64encode(reference["sample"].read_bytes()).decode()
        payload["references"] = [
            {"audio": f"data:audio/wav;base64,{audio}", "text": reference["text"]}
        ]
    else:
        # 界面上是 female_warm / narrator 这种 key，上游各家的音色名不一样，这里转一道
        payload["voice"] = upstream_voice(model, voice)
        payload["speed"] = max(0.5, min(2.0, float(speed or 1.0)))
        payload["response_format"] = fmt
    content = await client.request_bytes(
        "POST",
        "/audio/speech",
        json_body=payload,
        read_sec=180.0,
    )
    if not content:
        raise RuntimeError("上游返回了空音频")
    return AudioResult(
        data=content,
        fmt=fmt,
        seconds=estimate_speech_seconds(body_text),
        raw={"mock": False, "bytes": len(content)},
    )


def _mock_result(
    *, text: str, voice: str, fmt: str, mock_dest: Path | None
) -> AudioResult:
    seconds = estimate_speech_seconds(text)
    if mock_dest is None:
        # 没有落盘位置就只回时长，调用方自己决定怎么处理
        return AudioResult(fmt=fmt, seconds=seconds, raw={"mock": True, "no_file": True})

    if not mock_audio_bytes(mock_dest, text=text, voice=voice):
        raise RuntimeError("mock 语音合成失败：FFmpeg 不可用（音频合成依赖 FFmpeg）")
    return AudioResult(
        fmt=(mock_dest.suffix or ".mp3").lstrip("."),
        seconds=seconds,
        raw={"mock": True, "path": str(mock_dest)},
    )
