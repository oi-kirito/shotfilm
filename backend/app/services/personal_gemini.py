"""网页版个人 Gemini / Codex。Web 和任务运行时同进程，数据库只存设备凭据摘要。"""

import asyncio
import base64
from dataclasses import dataclass, field
from io import BytesIO
import re
from secrets import token_bytes, token_urlsafe
from time import monotonic

from PIL import Image
from sqlalchemy import select

from app.models import AppSetting, User
from app.security import hash_api_key
from app.services.generation_stream import _call

_PREFIX = "gemini-link:"
CODE_SECONDS = 180
POLL_SECONDS = 15
ONLINE_FOR = 40
_TEXT = "/chat/completions"
_IMAGE = "/images/generations"
MODELS = {
    (_TEXT, "gemini-web"): "gemini", (_IMAGE, "gemini-web-image"): "gemini",
    (_TEXT, "codex-text"): "codex", (_IMAGE, "codex-image"): "codex",
}


@dataclass
class Job:
    tool: str
    path: str
    body: dict
    preview: object
    done: asyncio.Future
    claimed: bool = False


@dataclass
class Device:
    user_id: str
    digest: str
    deadline: float = 0
    tools: set[str] = field(default_factory=set)
    jobs: dict[str, Job] = field(default_factory=dict)
    wake: asyncio.Event = field(default_factory=asyncio.Event)


_devices: dict[str, Device] = {}
_tokens: dict[str, Device] = {}
_codes: dict[str, tuple[str, str, float]] = {}
_binding_lock = asyncio.Lock()


def _failure(message: str):
    from app.services.ark.client import ArkError

    return ArkError(message, status_code=409)


def _replace(user_id: str, digest: str = "") -> None:
    old = _devices.pop(user_id, None)
    if old:
        _tokens.pop(old.digest, None)
        old.wake.set()
        for job in old.jobs.values():
            if not job.done.done():
                job.done.set_exception(_failure("个人桌面已解绑或更换设备，未自动重发。"))
    if digest:
        _devices[user_id] = _tokens[digest] = Device(user_id, digest)


async def restore(session) -> None:
    _codes.clear()
    for user_id in list(_devices):
        _replace(user_id)
    rows = await session.scalars(select(AppSetting).where(AppSetting.key.startswith(_PREFIX)))
    for row in rows:
        digest = row.value.get("digest") if isinstance(row.value, dict) else None
        if isinstance(digest, str) and re.fullmatch(r"[a-f0-9]{64}", digest):
            _replace(row.key[len(_PREFIX):], digest)


def paired(user_id: str) -> bool:
    return user_id in _devices


def online(user_id: str) -> bool:
    device = _devices.get(user_id)
    return bool(device and device.deadline > monotonic())


def connected(user_id: str, provider: str = "gemini") -> bool:
    return online(user_id) and provider in _devices[user_id].tools


def device_for(token: str) -> Device | None:
    return _tokens.get(hash_api_key(token))


def _expire_codes(user_id: str) -> None:
    for code, (owner, _, expiry) in list(_codes.items()):
        if owner == user_id or expiry <= monotonic():
            _codes.pop(code)


def issue(user: User) -> str:
    _expire_codes(user.id)
    code = base64.b32encode(token_bytes(10)).decode("ascii")
    _codes[code] = (user.id, user.email, monotonic() + CODE_SECONDS)
    return code


def inspect(code: str) -> str | None:
    entry = _codes.get(code)
    if entry and entry[2] > monotonic():
        return entry[1]
    return None


async def pair(session, code: str) -> dict | None:
    async with _binding_lock:
        entry = _codes.pop(code, None)
        if not entry or entry[2] <= monotonic():
            return None
        user_id, account, _ = entry
        user = await session.get(User, user_id)
        if not user or not user.is_active or user.email != account:
            return None
        token = token_urlsafe(32)
        digest = hash_api_key(token)
        await session.merge(AppSetting(key=_PREFIX + user_id, value={"digest": digest}))
        await session.commit()
        _replace(user_id, digest)
        return {"token": token, "account": account}


async def disconnect(session, user_id: str, device: Device | None = None) -> None:
    async with _binding_lock:
        if device and _devices.get(user_id) is not device:
            return
        row = await session.get(AppSetting, _PREFIX + user_id)
        if row:
            await session.delete(row)
            await session.commit()
        if device is None:
            _expire_codes(user_id)
        _replace(user_id)


async def poll(device: Device, ready: bool, capacity: int, codex_ready: bool = False) -> dict:
    """领取后不再分派，即使回传超时也不能让浏览器发起第二次扣费。"""
    device.deadline = monotonic() + ONLINE_FOR
    allowed = {name for name, enabled in (("gemini", ready), ("codex", codex_ready)) if enabled}
    device.tools = allowed
    for job in device.jobs.values():
        if job.tool not in allowed and not job.claimed and not job.done.done():
            job.done.set_exception(_failure("对应的桌面模型已断开，请在桌面版检查授权和登录。"))
    end = monotonic() + (POLL_SECONDS if allowed and capacity else min(POLL_SECONDS, 2))
    while _devices.get(device.user_id) is device:
        if capacity:
            for key, job in device.jobs.items():
                if job.tool in allowed and job.tool in device.tools and not job.claimed and not job.done.done():
                    job.claimed = True
                    return {"id": key, "path": job.path, "body": job.body, "preview": job.preview is not None}
        device.wake.clear()
        try:
            await asyncio.wait_for(device.wake.wait(), end - monotonic())
        except TimeoutError:
            break
    return {}


def request_body(path: str, body: dict) -> dict:
    # 只转发允许的内容字段。桌面端绝不能收到请求头、外部地址、文件路径或工具参数。
    if path == _IMAGE:
        if body.get("image") or body.get("ref_images") or body.get("n", 1) != 1:
            raise _failure("个人桌面只支持文生图，每次一张，请移除参考图。")
        if not isinstance(body.get("prompt"), str) or not body["prompt"].strip():
            raise _failure("请填写生图提示词。")
        if body.get("ratio") and not re.fullmatch(r"[1-9]\d?:[1-9]\d?", str(body["ratio"])):
            raise _failure("图片比例无效。")
        return {k: body[k] for k in ("model", "prompt", "ratio") if k in body}
    messages = []
    for msg in body.get("messages") or []:
        role = msg.get("role") if isinstance(msg, dict) else None
        if role not in ("system", "developer", "assistant", "user"):
            raise _failure("对话角色无效。")
        content = msg.get("content")
        if isinstance(content, list) and all(isinstance(p, dict) and p.get("type") == "text"
                                             and isinstance(p.get("text"), str) for p in content):
            content = "\n".join(p["text"] for p in content)
        if not isinstance(content, str) or not content.strip():
            raise _failure("个人桌面只接受文本对话。")
        messages.append({"role": role, "content": content})
    if not messages or messages[-1]["role"] != "user":
        raise _failure("对话必须以用户消息结尾。")
    request = {"model": body["model"], "messages": messages}
    if body["model"] == "codex-text":
        if body.get("response_format") == {"type": "json_object"}:
            request["response_format"] = {"type": "json_object"}
        limit = body.get("max_tokens")
        if type(limit) is int and limit > 0:
            request["max_tokens"] = limit
    return request


async def generate(user_id: str, path: str, body: dict, *, on_preview=None) -> dict:
    tool = MODELS.get((path, body.get("model")))
    if not tool or body.get("tools"):
        raise _failure("个人桌面只支持文本对话和文生图。")
    if not connected(user_id, tool):
        raise _failure("个人桌面未连接，请打开已配对的桌面版，检查模型授权和登录。")
    request = request_body(path, body)
    device = _devices[user_id]
    if len(device.jobs) >= 32:
        raise _failure("个人桌面排队任务较多，请稍后再试。")
    key = token_urlsafe(18)
    done = asyncio.get_running_loop().create_future()
    device.jobs[key] = Job(tool, path, request, on_preview, done)
    device.wake.set()
    end = monotonic() + (670 if tool == "codex" else 400)
    try:
        while not done.done():
            wait = min(end, device.deadline) - monotonic()
            if wait <= 0:
                raise _failure("个人桌面离线或生成超时，请检查桌面任务，未自动重发。")
            await asyncio.wait((done,), timeout=wait)
        return done.result()
    finally:
        device.jobs.pop(key, None)
        done.cancel()


def _checked_result(path: str, data: dict) -> dict:
    # 仅接收网页生成的正文或图片字节，设备不能让服务器去下载任意地址。
    if path == _TEXT:
        text = data["choices"][0]["message"]["content"]
        if not isinstance(text, str) or not text.strip() or len(text) > 1024 * 1024:
            raise ValueError
        return {"choices": [{"message": {"role": "assistant", "content": text}}]}
    value = data["data"][0]["b64_json"]
    if not isinstance(value, str) or not 0 < len(value) <= 24 * 1024 * 1024:
        raise ValueError
    with Image.open(BytesIO(base64.b64decode(value, validate=True)), formats=("PNG", "JPEG", "WEBP")) as image:
        image.verify()
    return {"data": [{"b64_json": value}]}


def result(device: Device, key: str, data: dict | None, error: str | None, preview: str | None) -> bool:
    job = device.jobs.get(key)
    if not job or not job.claimed or job.done.done() or device.deadline <= monotonic():
        return False
    if sum(value is not None for value in (data, error, preview)) != 1:
        raise ValueError
    if preview is not None:
        if job.path != _TEXT or job.preview is None:
            raise ValueError
        _call(job.preview, preview)
    elif error is not None:
        job.done.set_exception(_failure(error))
    else:
        try:
            job.done.set_result(_checked_result(job.path, data))
        except (ValueError, TypeError, KeyError, IndexError, OSError, SyntaxError, Image.DecompressionBombError) as exc:
            job.done.set_exception(_failure("桌面模型返回的内容无效，未自动重发。"))
            raise ValueError from exc
    return True
