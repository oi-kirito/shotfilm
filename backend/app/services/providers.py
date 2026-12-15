"""上游渠道：生效缓存 + 增删改。

为什么要有缓存：`get_ark_client()` 是同步的、被任务处理器到处调用，而渠道配置
存在数据库里。沿用 `model_settings` 的做法 —— 启动时、每次渠道变更后各刷新一次，
读的时候只读内存，不做 IO。

为什么要有这个模块：以前 `ArkClient()` 只读 .env，`model_providers` 表里配的
base_url / api_key 从来没被用过 —— 界面上「渠道配置」形同虚设。这里把
「启用 + 已配 Key」的那条渠道推给客户端，没有就回落到 .env（保持旧行为）。
"""

import logging
from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import ModelProvider

logger = logging.getLogger(__name__)

# 当前生效的渠道；None = 没有可用渠道，上游完全走 .env
_ACTIVE: dict[str, Any] | None = None

# 所有「启用且已配 Key」的渠道，按 key 索引。
# 模型行上的 provider_key 指向哪条，调用就走哪条 —— 只看 _ACTIVE 的话，
# 第二条渠道永远轮不到（那条 provider_key 只在 resolve 查行时用了一下就丢了）。
_CHANNELS: dict[str, dict[str, Any]] = {}

# 渠道标识允许的字符（它会出现在 model_str 的 `provider:model` 前缀里）
KEY_OK = set("abcdefghijklmnopqrstuvwxyz0123456789_-")

# 渠道自己怎么决定「演示还是真打上游」
#   auto = 跟随 .env 的 ARK_MOCK（默认，行为与加这一列之前一致）
#   on   = 这条渠道强制返回演示素材
#   off  = 这条渠道走真实上游，哪怕全局 ARK_MOCK=true
MOCK_MODES = ("auto", "on", "off")
MOCK_MODE_LABELS = {"auto": "跟随全局", "on": "演示素材", "off": "真实上游"}


def normalize_mock_mode(raw: str | None) -> str:
    mode = (raw or "").strip().lower()
    return mode if mode in MOCK_MODES else "auto"


def get_active_provider() -> dict[str, Any] | None:
    """同步读缓存。ArkClient 构造时调它。"""
    return _ACTIVE


def usable_channel_keys() -> set[str]:
    """当前「启用 + 已配 Key」的渠道 key 集合。

    模型列表按它过滤：数据库里可能留着指向已删渠道的模型行（实测 ark 渠道被删后
    那三条还在，选中就回落到别的渠道再报 503，用户完全看不懂）。
    """
    return set(_CHANNELS)


def get_provider_conf(key: str | None = None) -> dict[str, Any] | None:
    """按渠道 key 取配置（同步读缓存，不做 IO）。

    不传 key = 当前生效渠道（老行为）。传了 key 但那条不可用（停用 / 没配 Key），
    回落到生效渠道并记一条日志 —— 总比整次调用失败强，界面上也能看到警告。
    """
    if not key:
        return _ACTIVE
    conf = _CHANNELS.get(key)
    if conf is None:
        if _ACTIVE is not None:
            logger.warning(
                "模型行指向的渠道「%s」不可用（停用或没配 Key），回落到「%s」",
                key,
                _ACTIVE["key"],
            )
        return _ACTIVE
    return conf


async def refresh_active_provider(session: AsyncSession) -> dict[str, Any] | None:
    """挑一条真正能用的渠道：**启用** 且 **配了 Key**，按 sort_order 取第一条。

    只启用没配 Key 的渠道不算数 —— 否则用户新建一条空渠道就会把线上调用打断。
    没有可用渠道时返回 None，ArkClient 回落到 .env。

    同时把所有可用渠道整表缓存下来：模型行可以指名走哪条（`get_provider_conf`），
    只有一条「生效渠道」的话第二条永远用不上。
    """
    global _ACTIVE, _CHANNELS
    rows = (
        await session.execute(
            select(ModelProvider)
            .where(ModelProvider.enabled.is_(True))
            .order_by(ModelProvider.sort_order.asc(), ModelProvider.created_at.asc())
        )
    ).scalars().all()

    confs = []
    for p in rows:
        mock_mode = normalize_mock_mode(p.mock_mode)
        api_key = (p.api_key_enc or "").strip()
        # 演示渠道不访问上游，因此不需要 Key；测试和离线演示都依赖这一点。
        if not api_key and mock_mode != "on":
            continue
        confs.append(
            {
                "key": p.key,
                "name": p.name,
                "base_url": (p.base_url or "").strip(),
                "api_key": api_key,
                "protocol": p.protocol,
                "mock_mode": mock_mode,
            }
        )
    _CHANNELS = {c["key"]: c for c in confs}
    _ACTIVE = confs[0] if confs else None
    if _ACTIVE is None:
        logger.info("没有「启用且已配 Key」的渠道，上游回落到 .env")
        return None

    logger.info(
        "生效渠道：%s（%s）mock_mode=%s；可用渠道 %d 条",
        _ACTIVE["name"],
        _ACTIVE["key"],
        _ACTIVE["mock_mode"],
        len(confs),
    )
    return _ACTIVE


def _touch() -> None:
    """渠道变了 → 重建 ArkClient，下次调用就用新配置。"""
    from app.services.ark import reset_ark_client

    reset_ark_client()


def normalize_key(raw: str) -> str:
    return (raw or "").strip().lower()


def key_is_valid(key: str) -> bool:
    return bool(key) and len(key) <= 32 and all(c in KEY_OK for c in key)


async def get_provider(session: AsyncSession, key: str) -> ModelProvider | None:
    return (
        await session.execute(select(ModelProvider).where(ModelProvider.key == normalize_key(key)))
    ).scalar_one_or_none()


async def upsert(
    session: AsyncSession,
    *,
    key: str,
    name: str,
    base_url: str = "",
    protocol: str = "ark",
    enabled: bool = True,
    api_key: str | None = None,
    sort_order: int | None = None,
    mock_mode: str | None = None,
) -> ModelProvider:
    """新建或更新一条渠道。

    `api_key=None`（前端留空）= **不动已有的 Key**。想清空要显式传空串。
    `mock_mode=None` 同理：不动已有的取值。
    """
    key = normalize_key(key)
    row = await get_provider(session, key)
    if row is None:
        row = ModelProvider(key=key, name=name)
        session.add(row)
        # 新建的渠道默认就真打上游：界面已经不再暴露「演示 / 真实」开关，
        # 再跟着全局 ARK_MOCK 走只会又变成「配好了却在放演示素材」。
        if mock_mode is None:
            mock_mode = "off"
    row.name = name
    row.base_url = (base_url or "").strip()
    row.protocol = (protocol or "ark").strip() or "ark"
    row.enabled = bool(enabled)
    if sort_order is not None:
        row.sort_order = sort_order
    if api_key is not None:
        row.api_key_enc = api_key.strip()
    if mock_mode is not None:
        row.mock_mode = normalize_mock_mode(mock_mode)
    await session.flush()
    await refresh_active_provider(session)
    _touch()
    return row


async def remove(session: AsyncSession, key: str) -> bool:
    row = await get_provider(session, key)
    if row is None:
        return False
    await session.delete(row)
    await session.flush()
    await refresh_active_provider(session)
    _touch()
    return True
