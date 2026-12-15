"""首次启动桌面版时，仅在提供对应环境变量后初始化 Agnes 和 ACE Music。"""

import os

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import AppSetting, ModelEntry, ModelProvider
from app.services.providers import get_provider

AGNES_SEED_MARKER_KEY = "desktop_agnes_seeded"
AGNES_PROVIDER_KEY = "agnes"
AGNES_API_KEY = os.environ.get("AGNES_API_KEY", "")
MUSIC_SEED_MARKER_KEY = "desktop_music_seeded"
MUSIC_PROVIDER_KEY = "acemusic"
MUSIC_API_KEY = os.environ.get("MUSIC_API_KEY", "")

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
        "is_default": True,
        "sort_order": 10,
        "capabilities": _TEXT_CAPS,
        "access": {"allowed": True, "allowed_specs": [""], "locked_specs": []},
        "specs": {"temperature": {"min": 0, "max": 2, "default": 0.7}},
    },
    {
        "scene": "image_generation",
        "display_name": "agnes-image-2.5-flash",
        "upstream_model": "agnes-image-2.5-flash",
        "is_default": True,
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
        "is_default": True,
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
    if not AGNES_API_KEY.strip():
        return False
    if await session.get(AppSetting, AGNES_SEED_MARKER_KEY) is not None:
        return False

    provider = await get_provider(session, AGNES_PROVIDER_KEY)
    created = provider is None
    if created:
        scenes = [item["scene"] for item in AGNES_MODELS]
        existing = (
            await session.execute(select(ModelEntry).where(ModelEntry.scene.in_(scenes)))
        ).scalars().all()
        for entry in existing:
            entry.is_default = False

        session.add(
            ModelProvider(
                key=AGNES_PROVIDER_KEY,
                name="Agnes",
                base_url="https://api.agnes-ai.cn/v1",
                protocol="openai",
                enabled=True,
                api_key_enc=AGNES_API_KEY,
                sort_order=10,
                mock_mode="off",
            )
        )
        for spec in AGNES_MODELS:
            session.add(
                ModelEntry(
                    provider_key=AGNES_PROVIDER_KEY,
                    enabled=True,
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


async def ensure_desktop_music(session: AsyncSession) -> bool:
    """桌面版首次补齐 ACE Music Key；不覆盖用户自己填过的 Key。"""
    if not MUSIC_API_KEY.strip():
        return False
    if await session.get(AppSetting, MUSIC_SEED_MARKER_KEY) is not None:
        return False

    provider = await get_provider(session, MUSIC_PROVIDER_KEY)
    if provider is not None and not (provider.api_key_enc or "").strip():
        provider.api_key_enc = MUSIC_API_KEY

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
