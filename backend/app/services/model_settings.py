"""站点配置 overlay。

问题：`config.get_settings()` 是同步的、被到处调用；而配置存在数据库里。
解法：模块级缓存。启动时、后台保存后各刷新一次，`get_overlay_dict()` 只读缓存，
不做 IO —— 所以同步调用也安全。

overlay 的 key 是 **Settings 的字段名**（小写），value 是新值。
例：{"model_image": "doubao-seedream-3-0-t2i-250415", "ark_mock": false}
"""

import logging
from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import get_settings
from app.models import AppSetting

logger = logging.getLogger(__name__)

# 允许后台覆盖的配置项白名单 —— 避免把 secret_key / database_url 这类也暴露出去
OVERLAY_KEYS = {
    "brand_name",
    "brand_name_cn",
    "brand_slogan",
    "ark_mock",
    "model_text",
    "model_image",
    "model_video",
    "image_default_size",
    "image_default_ratio",
    "image_default_count",
    "video_default_resolution",
    "video_default_ratio",
    "video_default_duration",
    "credits_enabled",
    "credit_price_cny",
    "signup_grant_credits",
    "signup_grant_expire_days",
    "price_text_per_1k",
    "price_image_per_shot",
    "price_video_per_second",
    "public_base_url",
    "upload_max_mb",
}

# 前端「系统设置」页展示用的分组与中文名
OVERLAY_SCHEMA: list[dict[str, Any]] = [
    {
        "group": "品牌",
        "items": [
            {"key": "brand_name", "label": "英文名", "type": "text"},
            {"key": "brand_name_cn", "label": "中文名", "type": "text"},
            {"key": "brand_slogan", "label": "首页标语", "type": "text"},
        ],
    },
    {
        "group": "上游",
        "items": [
            {"key": "ark_mock", "label": "Mock 模式（无 Key 时开）", "type": "boolean"},
            {"key": "model_text", "label": "默认文本模型", "type": "text"},
            {"key": "model_image", "label": "默认图像模型", "type": "text"},
            {"key": "model_video", "label": "默认视频模型", "type": "text"},
        ],
    },
    {
        "group": "生成默认值",
        "items": [
            {"key": "image_default_size", "label": "图像尺寸", "type": "text"},
            {"key": "image_default_ratio", "label": "图像画幅", "type": "text"},
            {"key": "image_default_count", "label": "图像张数", "type": "number"},
            {"key": "video_default_resolution", "label": "视频分辨率", "type": "text"},
            {"key": "video_default_ratio", "label": "视频画幅", "type": "text"},
            {"key": "video_default_duration", "label": "视频时长(秒)", "type": "number"},
        ],
    },
    {
        "group": "积分",
        "items": [
            {"key": "credits_enabled", "label": "启用扣费", "type": "boolean"},
            {"key": "signup_grant_credits", "label": "注册赠送积分", "type": "number"},
            {"key": "signup_grant_expire_days", "label": "赠送有效期(天)", "type": "number"},
            {"key": "price_text_per_1k", "label": "文本 每千 token", "type": "number"},
            {"key": "price_image_per_shot", "label": "图像 每张", "type": "number"},
            {"key": "price_video_per_second", "label": "视频 每秒", "type": "number"},
        ],
    },
    {
        "group": "其他",
        "items": [
            {"key": "public_base_url", "label": "对外基础地址", "type": "text"},
            {"key": "upload_max_mb", "label": "上传上限(MB)", "type": "number"},
        ],
    },
]

_OVERLAY: dict[str, Any] = {}


def get_overlay_dict() -> dict[str, Any]:
    """同步读缓存。get_settings() 调它。"""
    return _OVERLAY


async def refresh_overlay(session: AsyncSession) -> dict[str, Any]:
    """从 DB 重新加载 overlay 并更新缓存。启动时 / 后台保存后调用。"""
    global _OVERLAY
    rows = (await session.execute(select(AppSetting))).scalars().all()
    overlay: dict[str, Any] = {}
    for row in rows:
        if row.key not in OVERLAY_KEYS:
            continue
        value = row.value
        # AppSetting.value 是 JSON 列，取 {"v": ...} 里的值
        if isinstance(value, dict) and "v" in value:
            overlay[row.key] = value["v"]
    _OVERLAY = overlay
    logger.info("配置 overlay 已加载 %d 项: %s", len(overlay), list(overlay))
    return overlay


async def save_overlay(session: AsyncSession, updates: dict[str, Any]) -> dict[str, Any]:
    """写入若干配置项，然后刷新缓存。

    改回**默认值**等于清除覆盖：直接把 overlay 行删掉，而不是写一条与默认值相同的记录。
    否则后台会永远显示「已覆盖」，用户没有任何办法退回「跟随 .env / 代码默认」的状态。
    """
    for key, value in updates.items():
        if key not in OVERLAY_KEYS:
            logger.warning("忽略不在白名单里的配置项: %s", key)
            continue
        row = await session.get(AppSetting, key)
        default = default_of(key)
        if default is not None and _same(value, default):
            if row is not None:
                await session.delete(row)
                logger.info("配置 %s 改回默认值，已清除覆盖", key)
            continue
        if row is None:
            session.add(AppSetting(key=key, value={"v": value}, description=key))
        else:
            row.value = {"v": value}
    await session.flush()
    await refresh_overlay(session)

    # 让 get_settings() 下次调用重新叠加
    from app.config import get_settings as _gs

    _gs.cache_clear()

    # 渠道配置可能变了，重建上游客户端
    from app.services.ark import reset_ark_client

    reset_ark_client()
    return get_overlay_dict()


def default_of(key: str) -> Any:
    """该配置项在 Settings 里的代码默认值（.env 未设置时的值）。"""
    from app.config import Settings

    field = Settings.model_fields.get(key)
    return None if field is None else field.default


def _same(a: Any, b: Any) -> bool:
    """宽松比较：JSON 回来的 3 和默认值 3.0 要算相等，'true' 与 True 不算。"""
    if isinstance(a, bool) or isinstance(b, bool):
        return a is b
    if isinstance(a, (int, float)) and isinstance(b, (int, float)):
        return float(a) == float(b)
    return a == b


def effective_settings() -> dict[str, Any]:
    """给后台展示：当前生效值 + 是否被 overlay 覆盖。"""
    s = get_settings()
    out = []
    for group in OVERLAY_SCHEMA:
        items = []
        for item in group["items"]:
            items.append(
                {
                    **item,
                    "value": getattr(s, item["key"], None),
                    "default": default_of(item["key"]),
                    "overridden": item["key"] in _OVERLAY,
                }
            )
        out.append({"group": group["group"], "items": items})
    return {"groups": out, "overlay_keys": sorted(_OVERLAY.keys())}
