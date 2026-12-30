"""桌面版只预置模型和渠道信息，服务密钥由用户在本机配置。"""

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import Settings, resolve_codex_binary
from app.models import AppSetting, ModelEntry, ModelProvider, User
from app.services import desktop_codex
from app.services.model_catalog import clear_default, entry_defaults
from app.services.providers import get_provider

AGNES_SEED_MARKER_KEY = "desktop_agnes_seeded"
AGNES_PROVIDER_KEY = "agnes"
MUSIC_SEED_MARKER_KEY = "desktop_music_seeded"
MUSIC_PROVIDER_KEY = "acemusic"
CODEX_SEED_MARKER_KEY = "desktop_codex_seeded"

_TEXT_CAPS = {
    "model_alias": "agnes-3.0-flash",
    "display_name": "agnes-3.0-flash",
    "input_formats": ["text", "image"],
    "output_formats": ["text"],
    "input_protocols": ["chat_completions"],
    "structured_output_methods": ["json_mode", "json_schema"],
}
_IMAGE_CAPS = {
    "model_alias": "agnes-image-2.5-flash",
    "display_name": "agnes-image-2.5-flash",
    "input_formats": ["text", "image"],
    "output_formats": ["image"],
    "input_protocols": ["chat_completions"],
    "structured_output_methods": ["json_mode", "json_schema"],
}
_VIDEO_CAPS = {
    "model_alias": "agnes-video-2.5-flash",
    "display_name": "agnes-video-2.5-flash",
    "input_formats": ["text", "image"],
    "output_formats": ["video"],
    "input_protocols": ["chat_completions"],
    "structured_output_methods": ["json_mode", "json_schema"],
    "prompt_profile": "agnes",
}

AGNES_MODELS = [
    {
        "scene": "text_generation",
        "display_name": "agnes-3.0-flash",
        "upstream_model": "agnes-3.0-flash",
        "sort_order": 10,
        "capabilities": _TEXT_CAPS,
        "access": {"allowed": True, "allowed_specs": [""], "locked_specs": []},
        "specs": {"temperature": {"min": 0, "max": 2, "default": 0.7}},
    },
    {
        "scene": "image_generation",
        "display_name": "agnes-image-2.5-flash",
        "upstream_model": "agnes-image-2.5-flash",
        "sort_order": 10,
        "capabilities": _IMAGE_CAPS,
        "access": {"allowed": True, "allowed_specs": [""], "locked_specs": []},
        "specs": {
            "size": ["1K", "2K", "4K"],
            "ratio": ["1:1", "4:3", "3:4", "16:9", "9:16"],
            "count": [1, 2, 4],
        },
    },
    {
        "scene": "video_generation",
        "display_name": "agnes-video-2.5-flash",
        "upstream_model": "agnes-video-2.5-flash",
        "sort_order": 10,
        "capabilities": _VIDEO_CAPS,
        "access": {"allowed": True, "allowed_specs": [""], "locked_specs": []},
        "specs": {
            "resolution": ["480p", "720p", "1080p"],
            "ratio": ["16:9", "9:16", "1:1"],
            "duration": [4, 5, 8, 10, 12],
            "ref_mode": ["first_frame", "reference_image"],
        },
    },
]


async def ensure_desktop_agnes(session: AsyncSession) -> bool:
    """仅首次桌面启动写入默认 Agnes，不覆盖用户已有配置。"""
    if await session.get(AppSetting, AGNES_SEED_MARKER_KEY) is not None:
        return False

    provider = await get_provider(session, AGNES_PROVIDER_KEY)
    created = provider is None
    if created:
        scenes = [item["scene"] for item in AGNES_MODELS]
        existing = (
            await session.execute(select(ModelEntry).where(ModelEntry.scene.in_(scenes)))
        ).scalars().all()
        defaults = {entry.scene for entry in existing if entry.is_default}

        session.add(
            ModelProvider(
                key=AGNES_PROVIDER_KEY,
                name="Agnes",
                base_url="https://api.agnes-ai.cn/v1",
                protocol="openai",
                enabled=True,
                sort_order=10,
                mock_mode="off",
            )
        )
        for spec in AGNES_MODELS:
            session.add(
                ModelEntry(
                    provider_key=AGNES_PROVIDER_KEY,
                    enabled=True,
                    is_default=spec["scene"] not in defaults,
                    **spec,
                )
            )

    session.add(
        AppSetting(
            key=AGNES_SEED_MARKER_KEY,
            value={"v": True},
            description="桌面版是否已初始化默认 Agnes 渠道",
        )
    )
    await session.flush()
    return created


async def ensure_desktop_codex(session: AsyncSession, settings: Settings, *, setup: bool = False) -> None:
    """只管理桌面版自动创建的桥接。重启后端口会变，用户的开关和已有默认选择不变。"""
    marker = await session.get(AppSetting, CODEX_SEED_MARKER_KEY)
    provider = await get_provider(session, "codex-local")
    if provider and (not marker or marker.value.get("provider_id") != provider.id):
        if setup:
            raise ValueError("同名 Codex 渠道由你手动配置，已保留。请在该渠道中检查连接")
        return
    binary = resolve_codex_binary(settings.codex_image_bin)
    if not binary or not settings.codex_image_token:
        if setup:
            raise ValueError("未找到本机或随软件提供的 Codex，请使用完整桌面版")
        if provider:
            provider.api_key_enc = None
        return
    if marker and not provider and not setup:
        return
    if setup:
        await session.commit()  # 授权期间不占用数据库连接。
    available = await desktop_codex.authorize(binary, interactive=setup)
    if setup and not available:
        raise ValueError("没有检测到 Codex 登录，请完成浏览器授权后重试")
    created = provider is None
    if created:
        provider = ModelProvider(
            key="codex-local", name="本机 Codex", protocol="openai", sort_order=50, mock_mode="off"
        )
        session.add(provider)
        await session.flush()
        await session.merge(AppSetting(
            key=CODEX_SEED_MARKER_KEY, value={"provider_id": provider.id}, description="桌面版 Codex 连接"
        ))
    if created or setup:
        fresh = created and available and await session.scalar(select(User.id).limit(1)) is None
        existing = set(await session.scalars(
            select(ModelEntry.upstream_model).where(ModelEntry.provider_key == provider.key)
        ))
        for scene, model, name in (
            ("text_generation", "codex-text", "Codex 文本"),
            ("image_generation", "codex-image", "Codex 文生图"),
        ):
            if model in existing:
                continue
            if fresh:
                await clear_default(session, scene, None)
            session.add(ModelEntry(
                provider_key=provider.key, scene=scene, upstream_model=model,
                display_name=name, is_default=fresh, **entry_defaults(scene, model, name),
            ))
    if setup:
        provider.enabled = True
    provider.base_url = f"http://127.0.0.1:{settings.port}/api/v1/codex-image"
    provider.api_key_enc = settings.codex_image_token if available else None
    await session.flush()


async def ensure_desktop_music(session: AsyncSession) -> bool:
    """首次启动补齐音频默认模型，保留本机已有密钥。"""
    if await session.get(AppSetting, MUSIC_SEED_MARKER_KEY) is not None:
        return False

    provider = await get_provider(session, MUSIC_PROVIDER_KEY)
    audio_entries = (
        await session.execute(
            select(ModelEntry).where(ModelEntry.scene == "audio_generation")
        )
    ).scalars().all()
    ace_entry = next(
        (
            row
            for row in audio_entries
            if row.provider_key == MUSIC_PROVIDER_KEY
            and row.upstream_model == "acemusic/acestep-v1.5-turbo"
        ),
        None,
    )
    if ace_entry is not None and not any(row.is_default for row in audio_entries):
        ace_entry.is_default = True

    session.add(
        AppSetting(
            key=MUSIC_SEED_MARKER_KEY,
            value={"v": True},
            description="桌面版是否已初始化默认 ACE Music 渠道",
        )
    )
    await session.flush()
    return provider is not None or ace_entry is not None
