"""桌面版 Gemini。所有网页操作由本次启动的 Electron 进程负责。"""

import asyncio
from contextlib import asynccontextmanager

import httpx
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import Settings, get_settings
from app.models import AppSetting, ModelEntry, ModelProvider
from app.services import providers

KEY = "gemini-desktop"
BASE = "shotfilm://gemini"
IMAGE = f"{KEY}:gemini-web-image"
TEXT = f"{KEY}:gemini-web"
LIMIT_KEY = "desktop_gemini_limit"


class GeminiSlots:
    """文本和图片共享名额。调低上限时允许运行中的请求完成。"""

    def __init__(self) -> None:
        self.limit = 5
        self.running = 0
        self.queued = 0
        self.changed = asyncio.Condition()

    async def resize(self, limit: int) -> None:
        if not 1 <= limit <= 10:
            raise ValueError("Gemini 并发数应在 1 到 10 之间")
        async with self.changed:
            self.limit = limit
            self.changed.notify_all()

    @asynccontextmanager
    async def acquire(self):
        async with self.changed:
            self.queued += 1
            try:
                await self.changed.wait_for(lambda: self.running < self.limit)
                self.running += 1
            finally:
                self.queued -= 1
        try:
            yield
        finally:
            async with self.changed:
                self.running -= 1
                self.changed.notify_all()


slots = GeminiSlots()


def installed(settings: Settings) -> bool:
    return bool(settings.desktop_mode and settings.gemini_desktop_port and settings.gemini_desktop_token)


async def ensure_provider(session: AsyncSession, settings: Settings, *, setup: bool = False) -> None:
    if not installed(settings):
        return
    saved = await session.get(AppSetting, LIMIT_KEY)
    await slots.resize(saved.value["limit"] if saved else 5)
    row = await providers.get_provider(session, KEY)
    if row and (not setup or row.base_url != BASE):
        return
    if not row:
        session.add(ModelProvider(
            key=KEY, name="Gemini 内置", base_url=BASE, protocol="openai", sort_order=110, mock_mode="off",
        ))
    existing = set(await session.scalars(select(ModelEntry.upstream_model).where(ModelEntry.provider_key == KEY)))
    for scene, model, name, kind in (
        ("text_generation", "gemini-web", "Gemini 内置文本", "text"),
        ("image_generation", "gemini-web-image", "Gemini 内置文生图", "image"),
    ):
        if model in existing:
            continue
        session.add(ModelEntry(
            provider_key=KEY, scene=scene, upstream_model=model, display_name=name, sort_order=110,
            capabilities={
                "model_alias": model, "display_name": name, "input_formats": ["text"],
                "output_formats": [kind], "input_protocols": ["chat_completions" if kind == "text" else "images_generations"],
            },
            specs={"count": [1, 2, 4, 5, 6, 8, 10], "ratio": ["1:1", "16:9", "9:16", "4:3", "3:4"]} if kind == "image" else {},
            access={"allowed": True, "allowed_specs": [""], "locked_specs": []},
        ))
    await session.flush()


async def call(path: str, body: dict | None = None, *, on_preview=None) -> dict:
    from app.services.ark.client import ArkError

    settings = get_settings()
    if not installed(settings) or path not in ("/status", "/login", "/check", "/setup", "/chat/completions", "/images/generations"):
        raise ArkError("请在 ShotFilm 桌面版中使用内置 Gemini")
    # 端口和一次性凭据只取自本次进程，绝不向可编辑的渠道地址发送。
    timeout = {"/status": 3, "/login": 15, "/check": 80, "/setup": 90}.get(path, 360)
    try:
        async with httpx.AsyncClient(timeout=timeout, trust_env=False) as client:
            url = f"http://127.0.0.1:{settings.gemini_desktop_port}{path}"
            headers = {"Authorization": f"Bearer {settings.gemini_desktop_token}"}
            if on_preview is not None:
                from app.services.generation_stream import desktop_completion

                return await desktop_completion(client, url, headers, body or {}, on_preview)
            res = await client.post(url, json=body or {}, headers=headers)
        data = res.json()
    except (httpx.HTTPError, ValueError) as exc:
        # 网络中断时网页可能已经收到提示词。409 让任务调度器停止自动重发。
        raise ArkError("Gemini 内置服务没有响应，请检查连接。未自动重发。", status_code=409) from exc
    if res.status_code != 200:
        raise ArkError(data.get("error") or "Gemini 请求失败", status_code=res.status_code)
    return data


async def generate(path: str, body: dict, *, on_preview=None) -> dict:
    # 在 HTTP 计时开始前排队，避免排队超时导致重复提交。
    async with slots.acquire():
        if KEY not in providers.usable_channel_keys():
            from app.services.ark.client import ArkError
            raise ArkError("请先在模型服务中登录 Gemini 内置", status_code=401)
        if on_preview is not None:
            return await call(path, body, on_preview=on_preview)
        return await call(path, body)


async def control(session: AsyncSession, row: ModelProvider, action: str, limit: int | None) -> dict:
    if limit is not None:
        await session.merge(AppSetting(key=LIMIT_KEY, value={"limit": limit}, description="内置 Gemini 并发数"))
        await session.commit()
        await slots.resize(limit)
    info = await call("/" + action)
    state = info["state"]
    if action == "setup" and state in ("connected", "login"):
        row.enabled = True
    if state in ("connected", "signed_out", "missing") and bool(row.api_key_enc) != (state == "connected"):
        # 只记录连接标记。Google 账号数据和本机服务令牌均不写入项目数据库。
        row.api_key_enc = "desktop-managed" if state == "connected" else None
    if session.is_modified(row):
        await session.commit()
        await providers.refresh_active_provider(session)
        from app.services.ark import reset_ark_client
        reset_ark_client()
    return {**info, "connected": state == "connected", "limit": slots.limit,
            "running": slots.running, "queued": slots.queued}
