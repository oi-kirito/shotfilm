"""FastAPI 依赖：当前用户、管理员校验。"""

from typing import Annotated

from fastapi import Depends, Header, HTTPException, status
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.config import get_settings
from app.db import get_session
from app.models import User, UserApiKey
from app.security import decode_access_token, hash_api_key, safe_equals
from app.services.linked_models import as_user

SessionDep = Annotated[AsyncSession, Depends(get_session)]


def _unauthorized(detail: str = "登录已失效，请重新登录") -> HTTPException:
    return HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail=detail)


async def _user_from_api_key(session: AsyncSession, raw_key: str) -> User | None:
    row = (
        await session.execute(
            select(UserApiKey).where(
                UserApiKey.key_hash == hash_api_key(raw_key),
                UserApiKey.revoked.is_(False),
            )
        )
    ).scalar_one_or_none()
    if row is None:
        return None
    return await session.get(User, row.user_id)


async def get_current_user(
    session: SessionDep,
    authorization: Annotated[str | None, Header()] = None,
    x_api_key: Annotated[str | None, Header()] = None,
) -> User:
    """网页用 JWT，桌面用本次启动的随机凭据，开放 API 用独立的 Key。"""
    # 开放 API 走 X-Api-Key
    if x_api_key:
        user = await _user_from_api_key(session, x_api_key)
        if user and user.is_active:
            return user
        raise _unauthorized("API Key 无效或已撤销")

    if not authorization or not authorization.lower().startswith("bearer "):
        raise _unauthorized("缺少登录凭证")

    token = authorization.split(" ", 1)[1].strip()
    settings = get_settings()
    if settings.desktop_mode:
        if not token or not token.isascii() or not safe_equals(token, settings.desktop_session_token):
            raise _unauthorized("本机会话已失效，请重新打开 ShotFilm")
        owner = await session.scalar(
            select(User).where(User.email == settings.desktop_admin_email.lower().strip())
        )
        if not owner or not owner.is_active or not owner.is_admin:
            raise _unauthorized("本机工作区不可用")
        return owner

    user_id = decode_access_token(token)
    if not user_id:
        raise _unauthorized()

    user = await session.get(User, user_id)
    if user is None or not user.is_active:
        raise _unauthorized("账号不存在或已停用")
    return user


async def _scoped_user(user: Annotated[User, Depends(get_current_user)]):
    with as_user(user.id):
        yield user


CurrentUser = Annotated[User, Depends(_scoped_user)]


async def get_current_admin(user: CurrentUser) -> User:
    if not user.is_admin:
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="需要管理员权限")
    return user


AdminUser = Annotated[User, Depends(get_current_admin)]
