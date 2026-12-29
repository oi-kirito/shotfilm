from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app import deps
from app.api import auth
from app.models import User
from app.security import create_access_token


@pytest.mark.asyncio
async def test_local_session_is_bound_to_this_launch_and_an_active_owner(monkeypatch):
    settings = SimpleNamespace(
        desktop_mode=True, desktop_session_token="launch-one", desktop_admin_email="admin"
    )
    monkeypatch.setattr(deps, "get_settings", lambda: settings)
    engine = create_async_engine("sqlite+aiosqlite://")
    async with engine.begin() as conn:
        await conn.run_sync(User.__table__.create)
    try:
        async with async_sessionmaker(engine, expire_on_commit=False)() as db:
            owner = User(email="admin", is_admin=True)
            db.add(owner)
            await db.commit()
            assert await deps.get_current_user(db, "Bearer launch-one") is owner
            web_token = create_access_token(owner.id)
            for token in (None, "Bearer wrong", f"Bearer {web_token}"):
                with pytest.raises(HTTPException) as denied:
                    await deps.get_current_user(db, token)
                assert denied.value.status_code == 401
            settings.desktop_session_token = "launch-two"
            with pytest.raises(HTTPException):
                await deps.get_current_user(db, "Bearer launch-one")
            owner.is_active = False
            await db.commit()
            with pytest.raises(HTTPException):
                await deps.get_current_user(db, "Bearer launch-two")
            owner.is_active = True
            await db.commit()
            settings.desktop_mode = False
            with pytest.raises(HTTPException):
                await deps.get_current_user(db, "Bearer launch-two")
            assert await deps.get_current_user(db, f"Bearer {web_token}") is owner
    finally:
        await engine.dispose()


@pytest.mark.asyncio
@pytest.mark.parametrize("handler", [auth.register, auth.login])
async def test_local_app_does_not_expose_password_login_or_registration(monkeypatch, handler):
    monkeypatch.setattr(auth, "get_settings", lambda: SimpleNamespace(desktop_mode=True))
    with pytest.raises(HTTPException) as denied:
        await handler(None, None)
    assert denied.value.status_code == 404
