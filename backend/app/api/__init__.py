"""API 路由汇总。统一挂在 /api/v1 下。"""

from fastapi import APIRouter
from app.config import get_settings

from app.api import (
    admin,
    assets,
    auth,
    canvas,
    catalog,
    character_check,
    cms,
    codex_image,
    comfyui,
    conversations,
    episode_export,
    jianying_export,
    generations,
    junction_verify,
    projects,
    project_canvas,
    project_cases,
    project_package,
    sounds,
    tasks,
    users,
    workspace_assistant,
)

api_router = APIRouter(prefix="/api/v1")

if get_settings().desktop_mode:
    from app.api import gemini_link_desktop as personal_link
else:
    from app.api import personal_gemini as personal_link

api_router.include_router(personal_link.router)

api_router.include_router(auth.router)
api_router.include_router(canvas.router)
api_router.include_router(users.router)
api_router.include_router(catalog.router)
api_router.include_router(conversations.router)
api_router.include_router(generations.router)
api_router.include_router(codex_image.router)
api_router.include_router(tasks.router)
api_router.include_router(assets.router)
api_router.include_router(projects.router)
api_router.include_router(project_canvas.router)
api_router.include_router(episode_export.router)
api_router.include_router(jianying_export.router)
api_router.include_router(junction_verify.router)
api_router.include_router(character_check.router)
api_router.include_router(project_cases.router)
api_router.include_router(project_package.router)
api_router.include_router(workspace_assistant.router)
api_router.include_router(cms.router)
api_router.include_router(sounds.router)
api_router.include_router(comfyui.router)
api_router.include_router(admin.router)

__all__ = ["api_router"]
