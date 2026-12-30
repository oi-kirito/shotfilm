"""网站任务只可调用本机的受限 Codex 接口，不采用用户自定义的上游地址。"""
import httpx

from app.config import get_settings, resolve_codex_binary
from app.services import providers
from app.services.ark.client import ArkError
from app.services.generation_stream import desktop_completion


def connected() -> bool:
    settings = get_settings()
    return bool(
        settings.desktop_mode and settings.codex_image_token
        and "codex-local" in providers.usable_channel_keys()
        and resolve_codex_binary(settings.codex_image_bin)
    )


async def generate(path: str, body: dict, *, on_preview=None) -> dict:
    if not connected():
        raise ArkError("请在桌面版启用并登录本机 Codex", status_code=409)
    if path == "/chat/completions" and body.get("model") == "codex-text":
        messages = body.get("messages")
        if not isinstance(messages, list) or not messages or any(
            not isinstance(m, dict) or m.get("role") not in ("user", "assistant", "system", "developer")
            or not isinstance(m.get("content"), str) or not m["content"].strip() for m in messages
        ):
            raise ArkError("个人 Codex 仅接受文本消息", status_code=422)
        payload = {"model": "codex-text", "messages": messages}
        if isinstance(body.get("max_tokens"), int) and body["max_tokens"] > 0:
            payload["max_tokens"] = body["max_tokens"]
        if body.get("response_format") == {"type": "json_object"}:
            payload["response_format"] = {"type": "json_object"}
    elif path == "/images/generations" and body.get("model") == "codex-image":
        if set(body) - {"model", "prompt", "ratio"} or not isinstance(body.get("prompt"), str):
            raise ArkError("个人 Codex 仅支持文生图", status_code=422)
        payload = body
    else:
        raise ArkError("个人 Codex 不支持此请求", status_code=422)

    settings = get_settings()
    url = f"http://127.0.0.1:{settings.port}/api/v1/codex-image{path}"
    headers = {"Authorization": f"Bearer {settings.codex_image_token}"}
    try:
        async with httpx.AsyncClient(timeout=660, trust_env=False) as client:
            if on_preview and path == "/chat/completions":
                return await desktop_completion(client, url, headers, payload, on_preview)
            response = await client.post(url, headers=headers, json=payload)
            response.raise_for_status()
            return response.json()
    except (httpx.HTTPError, ValueError, ArkError) as exc:
        raise ArkError("本机 Codex 生成未完成，请检查登录和额度", status_code=409) from exc
