"""仅限本机工作区发起和确认配对。"""

import httpx
from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field, StrictBool, model_validator

from app.config import get_settings
from app.deps import AdminUser
from app.services.gemini_link_desktop import LinkError, device


async def _desktop(request: Request, admin: AdminUser):
    if not get_settings().desktop_mode:
        raise HTTPException(404, "仅桌面版可用")
    if "x-api-key" in request.headers:
        raise HTTPException(403, "只能在桌面版本机操作配对")


router = APIRouter(prefix="/models/gemini-link", tags=["个人设备"], dependencies=[Depends(_desktop)])


class PairCode(BaseModel):
    code: str = Field(pattern=r"^[A-Z0-9]{16}$")


class Account(BaseModel):
    account: str = Field(min_length=1, max_length=255)


class Permissions(BaseModel):
    gemini_enabled: StrictBool
    codex_enabled: StrictBool

    @property
    def enabled(self):
        return frozenset(key for key in ("gemini", "codex") if getattr(self, key + "_enabled"))

    @model_validator(mode="after")
    def require_service(self):
        if not self.enabled:
            raise ValueError("请至少授权一项服务")
        return self


class PairRequest(PairCode, Permissions):
    pass


class PermissionRequest(Account, Permissions):
    pass


async def _confirm(action: str, body: PairCode):
    try:
        return await device.confirm(action, body.code, body.enabled if isinstance(body, Permissions) else frozenset())
    except LinkError as exc:
        raise HTTPException(409, str(exc)) from exc
    except (httpx.HTTPError, ValueError) as exc:
        raise HTTPException(502, "连接网站失败，请检查网络后重试") from exc


@router.get("/status")
async def status():
    return await device.status()


@router.post("/inspect")
async def inspect(body: PairCode):
    return await _confirm("inspect", body)


@router.post("/pair")
async def pair(body: PairRequest):
    return await _confirm("pair", body)


@router.post("/permissions")
async def permissions(body: PermissionRequest):
    try:
        return await device.permissions(body.account, body.enabled)
    except LinkError as exc:
        raise HTTPException(409, str(exc)) from exc


@router.post("/disconnect")
async def disconnect(body: Account):
    return await device.disconnect(body.account)
