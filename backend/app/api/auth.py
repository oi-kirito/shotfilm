"""鉴权：账号注册 / 登录。

> 扫码登录本轮不做（参考站点是微信扫码），保留 `login_provider` 字段，
> 后面接第三方登录时直接写这条记录即可。
"""

import logging

from fastapi import APIRouter, HTTPException, status
from sqlalchemy import select

from app.api._ser import user_out
from app.config import get_settings
from app.deps import CurrentUser, SessionDep
from app.models import User
from app.schemas import LoginIn, RegisterIn
from app.security import create_access_token, hash_password, verify_password

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/auth", tags=["鉴权"])


def _token_payload(user: User) -> dict:
    settings = get_settings()
    return {
        "access_token": create_access_token(user.id),
        "token_type": "bearer",
        "expires_in": settings.access_token_expire_minutes * 60,
        "user": user_out(user),
    }


@router.post("/register", summary="邮箱注册")
async def register(body: RegisterIn, session: SessionDep) -> dict:
    settings = get_settings()
    if settings.desktop_mode:
        raise HTTPException(status.HTTP_404_NOT_FOUND)
    email = body.email.lower().strip()
    exists = (
        await session.execute(select(User).where(User.email == email))
    ).scalar_one_or_none()
    if exists is not None:
        raise HTTPException(status.HTTP_409_CONFLICT, "该邮箱已注册")

    user = User(
        email=email,
        password_hash=hash_password(body.password),
        nickname=(body.nickname or email.split("@")[0])[:32],
        is_admin=email in settings.admin_email_list,
    )
    session.add(user)
    await session.flush()
    logger.info("新用户注册 %s", email)
    return _token_payload(user)


@router.post("/login", summary="账号登录")
async def login(body: LoginIn, session: SessionDep) -> dict:
    if get_settings().desktop_mode:
        raise HTTPException(status.HTTP_404_NOT_FOUND)
    email = body.email.lower().strip()
    user = (
        await session.execute(select(User).where(User.email == email))
    ).scalar_one_or_none()
    if user is None or not verify_password(body.password, user.password_hash):
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "账号或密码不正确")
    if not user.is_active:
        raise HTTPException(status.HTTP_403_FORBIDDEN, "账号已停用")
    return _token_payload(user)


@router.get("/me", summary="当前登录用户")
async def me(user: CurrentUser) -> dict:
    return {"user": user_out(user)}


@router.post("/logout", summary="登出（无状态，前端清 token 即可）")
async def logout(user: CurrentUser) -> dict:
    return {"ok": True}
