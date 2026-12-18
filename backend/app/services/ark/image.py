"""图像生成：POST /images/generations。

请求体（对齐方舟实测）：
    {
      "model": "doubao-seedream-3-0-t2i-250415",
      "prompt": "...",
      "size": "2K" | "1024x1024",
      "response_format": "url",
      "watermark": false,
      "image": "<参考图 url 或 url 数组>"     # 可选，图生图
    }
响应：data[0].url
"""

from __future__ import annotations

import asyncio
import logging
import re
from collections.abc import Callable
from typing import Any

from app.services.ark.client import ArkClient, ArkError
from app.services.ark_image_size import ark_size_plan
from app.services.ark.mock import mock_image_bytes

logger = logging.getLogger(__name__)

_OPENAI_IMAGE_TIERS = {"1K", "2K", "3K", "4K"}
_PIXEL_SIZE_RE = re.compile(r"^\d+x\d+$", re.IGNORECASE)


def _is_aggregator(protocol: str | None) -> bool:
    """聚合站（lk888 / 1k888 这类）的 OpenAI 兼容出图接口。

    端点和 Agnes 一样是 `/images/generations`，但参数名不同：档位要传 `resolution`、
    比例要传 `aspect_ratio`，照 Agnes 的 `size` / `ratio` 传会被 400 拒掉
    （实测 2026-10-16）。由模型条目上的 capabilities.image_protocol == "aggregator" 选中。
    """
    return (protocol or "").strip().lower() == "aggregator"


def _is_media(protocol: str | None) -> bool:
    return (protocol or "").strip().lower() == "media"


def _is_grsai(protocol: str | None) -> bool:
    return (protocol or "").strip().lower() == "grsai"


def _grsai_size(size: str | None, ratio: str | None) -> str:
    """grsai's gpt-image endpoint takes pixel dimensions, not 1K/2K/4K tiers."""
    if _PIXEL_SIZE_RE.fullmatch((size or "").strip()):
        return size.strip()
    return {
        "9:16": "1024x1536",
        "16:9": "1536x1024",
        "3:4": "1024x1408",
        "4:3": "1408x1024",
    }.get((ratio or "").strip(), "1024x1024")


def _media_resolution(tier: str | None, size: str | None) -> str:
    value = (tier or size or "").strip().upper()
    return value if value in _OPENAI_IMAGE_TIERS else "1K"


def report_upstream_progress(on_progress: Callable[[Any], None] | None, payload: Any) -> None:
    """轮询类出图接口若在状态里带了 progress（0-100 或 0-1），转给任务进度。

    只是锦上添花：字段缺失 / 格式不对就忽略，绝不影响出图本身。
    """
    if on_progress is None or not isinstance(payload, dict):
        return
    raw = payload.get("progress")
    if raw is None and isinstance(payload.get("data"), dict):
        raw = payload["data"].get("progress")
    try:
        value = float(str(raw).strip().rstrip("%"))
    except (TypeError, ValueError):
        return
    if 0 < value <= 1 and "." in str(raw):
        value *= 100
    try:
        on_progress(max(0, min(100, int(value))))
    except Exception:  # noqa: BLE001
        logger.debug("上报出图进度失败", exc_info=True)


async def _generate_media_image(
    client: ArkClient,
    *,
    model: str,
    prompt: str,
    tier: str | None,
    size: str | None,
    ratio: str | None,
    ref_images: list[str] | None,
    version: str | None,
    timeout_sec: float | None,
    request_retries: int,
    on_progress: Callable[[Any], None] | None = None,
) -> ImageResult:
    params: dict[str, Any] = {
        "version": version or "flare",
        "resolution": _media_resolution(tier, size),
        "quality": "auto",
    }
    if ratio:
        params["aspect_ratio"] = ratio
    if ref_images:
        params["images"] = ref_images[:16]
    body = {"model": model, "prompt": prompt, "params": params}
    data = await client.request(
        "POST",
        "/media/generate",
        json_body=body,
        read_sec=timeout_sec,
        retries=request_retries,
    )
    if str(data.get("code") or "") not in ("200", "0"):
        raise ArkError(f"图片媒体协议建任务失败：{data.get('msg') or str(data)[:200]}")
    payload = data.get("data")
    task_id = payload.get("task_id") if isinstance(payload, dict) else None
    if not task_id:
        raise ArkError(f"图片媒体协议没返回 task_id：{str(data)[:200]}")

    deadline = asyncio.get_running_loop().time() + min(timeout_sec or 300.0, 300.0)
    while asyncio.get_running_loop().time() < deadline:
        status = await client.request(
            "GET",
            f"/media/status?task_id={task_id}",
            read_sec=timeout_sec,
            retries=request_retries,
        )
        state = str(status.get("state") or status.get("status") or "").lower()
        if state in ("success", "succeeded", "completed", "complete"):
            url = status.get("result_url") or status.get("image_url")
            payload = status.get("data")
            if not url and isinstance(payload, dict):
                url = payload.get("result_url") or payload.get("image_url")
            if not url:
                raise ArkError("图片任务成功但没有返回图片地址")
            return ImageResult(str(url), raw=status)
        if state in ("failed", "error", "canceled"):
            raise ArkError(
                str(status.get("error") or status.get("msg") or "图片生成失败")
            )
        report_upstream_progress(on_progress, status)
        await asyncio.sleep(2)
    raise ArkError("图片生成超时，请稍后重试")


# 上游对 prompt 有硬上限：Agnes 这类 OpenAI 兼容图像接口是 10000 字符，超了直接
# 400 `prompt 超过 10000 个字符`（实测：1.3 万字的元素提取指导模板把资产出图整条打挂）。
# 方舟那条路宽松得多，所以只在这类渠道裁剪，不误伤方舟。
OPENAI_PROMPT_LIMIT = 10000


def _fit_prompt(prompt: str, limit: int) -> str:
    """超限时保留正文（尾部）、裁掉前部的指导层。

    资产出图的提示词是「admin 指导模板 + `---` + 内置正文」，真正要画的东西在正文里，
    所以宁可丢掉指导层的前半段，也不能把正文截掉。
    """
    if len(prompt) <= limit:
        return prompt
    logger.warning(
        "出图提示词 %d 字超过上游上限 %d 字，已裁掉前部 %d 字",
        len(prompt),
        limit,
        len(prompt) - limit,
    )
    return prompt[-limit:]


class ImageResult:
    def __init__(
        self,
        remote_url: str,
        *,
        data: bytes | None = None,
        usage: dict | None = None,
        raw: dict | None = None,
    ) -> None:
        self.remote_url = remote_url
        # 已下载的字节；None 表示需要调用方自行下载
        self.data = data
        self.usage = usage or {}
        self.raw = raw or {}
        # 真正发给上游的 size（方舟按长边换算后可能和调用方传的 size 不同；其它渠道为 None）
        self.requested_size: str | None = None
        # 档位被调整时的一句说明（打磨 6：Seedream 5.x 收到 4K → 按 2K 出图）；没调整为 None
        self.size_note: str | None = None


async def generate_image(
    client: ArkClient,
    *,
    model: str,
    prompt: str,
    size: str = "2K",
    ratio: str | None = None,
    tier: str | None = None,
    ref_images: list[str] | None = None,
    watermark: bool = False,
    timeout_sec: float | None = 90.0,
    request_retries: int = 2,
    image_protocol: str | None = None,
    image_version: str | None = None,
    on_progress: Callable[[Any], None] | None = None,
    capabilities: dict | None = None,
) -> ImageResult:
    """文生图 / 图生图。

    capabilities：模型条目的 capabilities（可选）。方舟换算的范围优先看里面的 seedream_generation
    （设置里选的 Seedream 版本），其次 min/max_image_pixels，再其次按模型 id 认代际（见 services/ark_image_size.py）。

    ref_images 非空即走图生图：单张传字符串，多张传数组（方舟两种都收）。
    on_progress：轮询类通道（media / muse2api）上游报了进度时回调 0-100；
    同步通道（一次请求等结果）不会回调，由调用方按耗时估算。
    """
    if not client.enabled:
        return ImageResult(
            "mock://image",
            data=mock_image_bytes(prompt, size),
            raw={"mock": True},
        )

    if image_protocol == "muse2api" or getattr(client, "protocol", "") == "muse2api":
        from app.services.ark import muse

        url, payload = await muse.generate_image(
            client, model=model, prompt=prompt, ratio=ratio,
            refs=ref_images, timeout_sec=timeout_sec, on_progress=on_progress,
        )
        return ImageResult(url, raw=payload)

    # 非方舟渠道（Agnes 这类）有 10000 字的硬上限，超限请求会被 400 直接拒掉。
    if getattr(client, "protocol", "ark") != "ark":
        prompt = _fit_prompt(prompt, OPENAI_PROMPT_LIMIT)

    if _is_media(image_protocol):
        return await _generate_media_image(
            client,
            model=model,
            prompt=prompt,
            tier=tier,
            size=size,
            ratio=ratio,
            ref_images=ref_images,
            version=image_version,
            timeout_sec=timeout_sec,
            request_retries=request_retries,
            on_progress=on_progress,
        )

    tier_note: str | None = None
    body: dict[str, Any] = {
        "model": model,
        "prompt": prompt,
        "size": size,
        "response_format": "url",
    }
    if _is_grsai(image_protocol):
        body = {
            "model": model,
            "prompt": prompt,
            "n": 1,
            "size": _grsai_size(size, ratio),
        }
    # watermark 是方舟字段，Agnes 这类 OpenAI 兼容文生图接口会直接 400。
    elif getattr(client, "protocol", "ark") == "ark":
        body["watermark"] = watermark
        if not _is_aggregator(image_protocol):
            # B1-B：1K/2K/4K 按长边 1024/2048/4096 换算，再夹到模型的总像素范围（官方文档口径）
            # 打磨 6：这一代装不下的档位（Seedream 5.x 的 4K）先退到 2K，tier_note 记一句说明
            body["size"], tier_note = ark_size_plan(size, tier, ratio, model=model, capabilities=capabilities)
    else:
        # Agnes 图像接口靠“档位 + ratio”定画幅：只发 `1280x720` 这种
        # 具体像素会被标准化成 1:1，必须把档位和比例分开传。
        resolved_tier = (tier or "").strip().upper()
        raw_size = (size or "").strip().upper()
        if resolved_tier not in _OPENAI_IMAGE_TIERS:
            resolved_tier = raw_size if raw_size in _OPENAI_IMAGE_TIERS else "2K"
        if _is_aggregator(image_protocol):
            # 聚合站把档位和比例叫 resolution / aspect_ratio，`size` 会被直接拒
            body.pop("size", None)
            body["resolution"] = resolved_tier
            if ratio:
                body["aspect_ratio"] = ratio
        else:
            body["size"] = resolved_tier
            if ratio:
                body["ratio"] = ratio
    if ref_images:
        body["image"] = ref_images[0] if len(ref_images) == 1 else ref_images
    sent_size = (
        str(body.get("size") or "") or None
        if getattr(client, "protocol", "ark") == "ark"
        and not _is_grsai(image_protocol)
        and not _is_aggregator(image_protocol)
        else None
    )

    if model == "gemini-web-image":
        # 一次网页生成可能超过 90 秒，失败后自动重发会多开对话。
        timeout_sec = 300.0
        request_retries = 1
    try:
        data = await client.request(
            "POST",
            "/images/generations",
            json_body=body,
            read_sec=600 if image_protocol == "codex_local" else timeout_sec,
            retries=request_retries,
            # 同步出图：读超时后上游通常仍在出图并计费，不自动重发，避免一次点击扣两次
            retry_on_timeout=False,
        )
    except ArkError as exc:
        if getattr(exc, "status_code", 0) == 400:
            logger.warning(
                "出图 400 字段：%s",
                {
                    key: (
                        value
                        if key in {"model", "size", "n", "response_format", "image"}
                        else f"<{type(value).__name__}:{len(str(value))}>"
                    )
                    for key, value in body.items()
                },
            )
        raise

    items = data.get("data") or []
    if not items:
        raise ArkError("出图未返回图片地址，请稍后重试")
    url = items[0].get("url")
    usage = data.get("usage") or items[0].get("usage") or {}
    b64 = items[0].get("b64_json")
    if not url and b64:
        # 部分 OpenAI 兼容站只回 b64_json：直接解码成字节，别把整段 base64 当下载地址
        import base64 as _b64

        raw_b64 = str(b64)
        if raw_b64.startswith("data:") and "," in raw_b64:
            raw_b64 = raw_b64.split(",", 1)[1]
        try:
            img = _b64.b64decode(raw_b64)
        except Exception as exc:  # noqa: BLE001
            raise ArkError("出图返回的图片数据无法解析，请稍后重试") from exc
        result = ImageResult("inline://b64", data=img, usage=usage, raw={"inline": True})
        result.requested_size = sent_size
        result.size_note = tier_note
        return result
    if not url:
        raise ArkError("出图响应缺少 url 字段")

    result = ImageResult(url, usage=usage, raw=data)
    result.requested_size = sent_size
    result.size_note = tier_note
    return result
