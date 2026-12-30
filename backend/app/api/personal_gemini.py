"""个人桌面配对。设备只能领取和回传配对账号的 Gemini / Codex 任务。"""

from typing import Annotated

from fastapi import APIRouter, Depends, Header, HTTPException, Response
from pydantic import BaseModel, Field

from app.config import get_settings
from app.deps import CurrentUser, SessionDep
from app.services import personal_gemini as link


async def _web_only(response: Response, x_api_key: Annotated[str | None, Header()] = None):
    if get_settings().desktop_mode:
        raise HTTPException(404, "仅网页版可用")
    if x_api_key:
        raise HTTPException(403, "请在网页登录后配对")
    response.headers["Cache-Control"] = "no-store"


router = APIRouter(prefix="/models/gemini-link", tags=["个人桌面"], dependencies=[Depends(_web_only)])


async def _device(authorization: Annotated[str | None, Header()] = None) -> link.Device:
    scheme, _, token = (authorization or "").partition(" ")
    device = link.device_for(token) if scheme.lower() == "bearer" else None
    if not device:
        raise HTTPException(401, "设备配对已失效，请重新配对")
    return device


PairedDevice = Annotated[link.Device, Depends(_device)]


class Code(BaseModel):
    code: str = Field(pattern=r"^[A-Z0-9]{16}$")


class Poll(BaseModel):
    connected: bool = Field(strict=True)
    codex_connected: bool = Field(default=False, strict=True)
    capacity: int = Field(ge=0, le=10, strict=True)


class Result(BaseModel):
    id: str = Field(min_length=1, max_length=64)
    data: dict | None = None
    error: str | None = Field(default=None, min_length=1, max_length=1000)
    preview: str | None = Field(default=None, max_length=1024 * 1024)


@router.get("/status")
async def status(user: CurrentUser):
    return {"paired": link.paired(user.id), "online": link.online(user.id), "connected": link.connected(user.id),
            "codex_connected": link.connected(user.id, "codex")}


@router.post("/code")
async def code(user: CurrentUser):
    return {"code": link.issue(user), "expires_in": link.CODE_SECONDS}


@router.post("/disconnect")
async def disconnect(user: CurrentUser, session: SessionDep):
    await link.disconnect(session, user.id)
    return {"ok": True}


@router.post("/inspect")
async def inspect(body: Code):
    account = link.inspect(body.code)
    if not account:
        raise HTTPException(400, "配对码无效或已过期，请在网页重新获取")
    return {"account": account}


@router.post("/pair")
async def pair(body: Code, session: SessionDep):
    binding = await link.pair(session, body.code)
    if not binding:
        raise HTTPException(400, "配对码无效或已过期，请在网页重新获取")
    return binding


@router.post("/unlink")
async def unlink(device: PairedDevice, session: SessionDep):
    await link.disconnect(session, device.user_id, device)
    return {"ok": True}


@router.post("/poll")
async def poll(device: PairedDevice, body: Poll):
    return await link.poll(device, body.connected, body.capacity, body.codex_connected)


@router.post("/result")
async def result(device: PairedDevice, body: Result):
    try:
        if not link.result(device, body.id, body.data, body.error, body.preview):
            raise HTTPException(409, "任务已结束或未由此设备领取")
    except ValueError as exc:
        raise HTTPException(400, "桌面模型返回内容无效") from exc
    return {"ok": True}
