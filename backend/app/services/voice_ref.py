"""角色上传的声音 → 出片时的声音参考（打磨 13，用户 11-25 23:15 选「补上」）。

以前出片时角色的声音参考只认 voice_key（音色库试听样本），素材侧栏「⋯ → 上传音频」存下的 audio_url
出片时根本不用。现在：
- 上传过声音的角色优先用上传的那段（和音色一样只截 2 秒，只取音色）；没上传的照旧用选的音色；
- 内联（data URL）和公网 URL 两条路都支持；
- 上传的文件找不到 / 截不出来 → 报人话错误，绝不悄悄换成别的声音。

怎么认「上传的」：同一个 audio_url 字段也存 TTS 配音结果（花钱的那条，这次不碰）。配音会同时写 audio_asset_id，
文件名是 generated/…/voice_xxx；上传接口（PATCH 资产 audio_url）从这次起会清掉 audio_asset_id，文件在 uploads/ 下。
"""

from __future__ import annotations

import base64
import hashlib
import logging
from pathlib import Path
from urllib.parse import urlsplit

from app.config import get_settings
from app.services import storage

logger = logging.getLogger(__name__)

UPLOADED_VOICE_MISSING = "这个角色上传的声音文件找不到了，请重新上传或改选音色"
UPLOADED_VOICE_BROKEN = "这个角色上传的声音文件读不出声音（可能已损坏，或者不是音频），请重新上传或改选音色"
UPLOADED_VOICE_NO_PUBLIC = (
    "这个角色用的是你上传的声音，当前视频模型要从公网下载它，但后端还没配公网地址（PUBLIC_BASE_URL）。"
    "请给这个角色改选音色库里的音色，或者请管理员配好公网地址再出片"
)
_MAX_DOWNLOAD = 40 * 1024 * 1024
_CACHE_DIR = "_voice_ref_cache"


class UploadedVoiceError(Exception):
    """上传的声音用不了；str(exc) 是给用户看的话。"""


def _looks_like_tts(url: str) -> bool:
    path = urlsplit(url).path if "://" in url else url.split("?", 1)[0]
    name = Path(path).name
    return "/generated/" in path and name.startswith("voice_")


def uploaded_voice_url(asset) -> str | None:
    """角色「⋯ → 上传音频」存的声音地址；没上传 / 存的是 TTS 配音结果 → None。纯函数（测试直接调）。"""
    if asset is None:
        return None
    url = str(getattr(asset, "audio_url", "") or "").strip()
    if not url or getattr(asset, "audio_asset_id", None):
        return None
    if _looks_like_tts(url):
        return None
    return url


def voice_ref_source(asset) -> str | None:
    """素材接口里给前端看：出片时这个角色的声音参考用哪一个。upload=上传的声音，voice=音色库，None=都没有。"""
    if uploaded_voice_url(asset):
        return "upload"
    if str(getattr(asset, "voice_key", "") or "").strip():
        return "voice"
    return None


def _cache_dir() -> Path:
    d = storage.generated_root() / _CACHE_DIR
    d.mkdir(parents=True, exist_ok=True)
    return d


async def _download(url: str) -> Path | None:
    ext = Path(urlsplit(url).path).suffix.lower()
    ext = ext if ext in storage.AUDIO_EXT else ".mp3"
    dest = _cache_dir() / f"dl_{hashlib.sha1(url.encode('utf-8')).hexdigest()[:20]}{ext}"
    if dest.is_file() and dest.stat().st_size > 0:
        return dest
    try:
        import httpx

        async with httpx.AsyncClient(timeout=30, follow_redirects=True) as client:
            resp = await client.get(url)
        if resp.status_code != 200 or not resp.content or len(resp.content) > _MAX_DOWNLOAD:
            logger.warning("下载角色上传的声音失败 %s：HTTP %s，%s 字节", url, resp.status_code, len(resp.content or b""))
            return None
        tmp = dest.with_suffix(dest.suffix + ".part")
        tmp.write_bytes(resp.content)
        tmp.replace(dest)
        return dest
    except Exception:  # noqa: BLE001 - 下不下来就当找不到，由调用方报人话
        logger.warning("下载角色上传的声音失败 %s", url, exc_info=True)
        return None


async def _local_file(session, url: str) -> Path | None:
    if url.startswith("data:"):
        return None
    path = storage.local_path(url)
    if path is not None:
        return path if path.is_file() else None
    if not url.startswith(("http://", "https://")):
        return None
    # 开了 OSS 时存的是 cdn 地址：先找素材库里同一条记录的本地文件，找不到再下载
    if session is not None and getattr(session, "execute", None) is not None:
        try:
            from sqlalchemy import or_, select

            from app.models import Asset

            row = (await session.execute(
                select(Asset).where(or_(Asset.cdn_url == url, Asset.url == url)).limit(1)
            )).scalars().first()
            local = storage.local_path(row.url) if row is not None and row.url else None
            if local is not None and local.is_file():
                return local
        except Exception:  # noqa: BLE001
            logger.debug("按 cdn 地址找本地文件失败", exc_info=True)
    return await _download(url)


def _public_base() -> str | None:
    base = str(get_settings().public_base_url or "").strip()
    host = urlsplit(base).hostname
    if urlsplit(base).scheme not in ("http", "https") or host in (None, "localhost", "127.0.0.1", "::1"):
        return None
    return base


async def uploaded_voice_ref(session, asset, *, public: bool, run_in_thread) -> str:
    """上传的声音 → 2 秒参考：public=False 返回 data URL；public=True 存成文件返回公网地址。用不了抛 UploadedVoiceError。"""
    url = uploaded_voice_url(asset)
    if not url:
        raise UploadedVoiceError(UPLOADED_VOICE_MISSING)
    if public and _public_base() is None:
        raise UploadedVoiceError(UPLOADED_VOICE_NO_PUBLIC)
    path = await _local_file(session, url)
    if path is None:
        logger.warning("角色「%s」上传的声音找不到：%s", getattr(asset, "name", ""), url)
        raise UploadedVoiceError(UPLOADED_VOICE_MISSING)
    data_url = await run_in_thread(storage.voice_sample_data_url, path)
    if not data_url:
        from app.services.video_concat import ffmpeg_missing_message

        why = ffmpeg_missing_message("截取角色上传的声音（2 秒片段）")
        logger.warning("角色「%s」上传的声音截取失败：%s（%s）", getattr(asset, "name", ""), path, why or "ffmpeg 正常")
        raise UploadedVoiceError(why or UPLOADED_VOICE_BROKEN)
    if not public:
        return data_url
    try:
        raw = base64.b64decode(data_url.split(",", 1)[1])
        stamp = f"{url}|{path.stat().st_mtime}"
        dest = _cache_dir() / f"clip_{hashlib.sha1(stamp.encode('utf-8')).hexdigest()[:20]}.mp3"
        if not dest.is_file():
            dest.write_bytes(raw)
        return storage.absolute_url(storage.public_url(dest))
    except Exception as exc:  # noqa: BLE001
        logger.warning("保存角色声音 2 秒片段失败", exc_info=True)
        raise UploadedVoiceError(UPLOADED_VOICE_BROKEN) from exc
