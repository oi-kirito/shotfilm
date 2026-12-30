"""个人模型不落入共享渠道。账号取自当前 HTTP 请求或后台任务，不能从模型名指定。"""
from contextlib import contextmanager
from contextvars import ContextVar

PROVIDERS = {
    "gemini-personal": ("我的 Gemini", "gemini-web", "gemini-web-image"),
    "codex-personal": ("我的 Codex", "codex-text", "codex-image"),
}
SCENES = ("text_generation", "image_generation")
_owner = ContextVar("personal_model_owner", default=None)


@contextmanager
def as_user(user_id: str):
    token = _owner.set(user_id)
    try:
        yield
    finally:
        _owner.reset(token)


async def request(provider: str, method: str, path: str, body: dict, on_preview=None) -> dict:
    from app.services import personal_gemini
    from app.services.ark.client import ArkError

    owner = _owner.get()
    tool = personal_gemini.MODELS.get((path, body.get("model")))
    if not owner or method != "POST" or provider != f"{tool}-personal":
        raise ArkError("请使用当前账号已授权的桌面模型", status_code=409)
    return await personal_gemini.generate(owner, path, body, on_preview=on_preview)
