"""个人资料与开放 API Key。"""

from fastapi import APIRouter, HTTPException, status
from sqlalchemy import select

from app.api._ser import user_out
from app.deps import CurrentUser, SessionDep
from app.models import UserApiKey
from app.schemas import ApiKeyIn, PasswordIn, ProfileIn
from app.security import generate_api_key, hash_password, verify_password

router = APIRouter(prefix="/users", tags=["用户"])


@router.get("/me", summary="我的资料")
async def get_me(user: CurrentUser) -> dict:
    return {"user": user_out(user)}


@router.patch("/me", summary="修改资料")
async def patch_me(body: ProfileIn, user: CurrentUser, session: SessionDep) -> dict:
    if body.nickname is not None:
        user.nickname = body.nickname.strip()[:32] or user.nickname
    if body.avatar_url is not None:
        user.avatar_url = body.avatar_url
    await session.flush()
    return {"user": user_out(user)}


@router.post("/me/password", summary="修改密码")
async def change_password(body: PasswordIn, user: CurrentUser, session: SessionDep) -> dict:
    if not verify_password(body.old_password, user.password_hash):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "原密码不正确")
    user.password_hash = hash_password(body.new_password)
    await session.flush()
    return {"ok": True}


# ------------------------------------------------------------------ API Key
@router.get("/me/api-keys", summary="API Key 列表")
async def list_keys(user: CurrentUser, session: SessionDep) -> dict:
    rows = (
        await session.execute(
            select(UserApiKey)
            .where(UserApiKey.user_id == user.id, UserApiKey.revoked.is_(False))
            .order_by(UserApiKey.created_at.desc())
        )
    ).scalars().all()
    return {
        "items": [
            {
                "id": k.id,
                "name": k.name,
                "key_prefix": k.key_prefix,
                "last_used_at": k.last_used_at,
                "created_at": k.created_at.isoformat() if k.created_at else None,
            }
            for k in rows
        ]
    }


@router.post("/me/api-keys", summary="创建 API Key（明文只返回一次）")
async def create_key(body: ApiKeyIn, user: CurrentUser, session: SessionDep) -> dict:
    raw, key_hash, prefix = generate_api_key()
    row = UserApiKey(user_id=user.id, name=body.name[:64], key_hash=key_hash, key_prefix=prefix)
    session.add(row)
    await session.flush()
    return {"id": row.id, "name": row.name, "key_prefix": prefix, "api_key": raw}


@router.delete("/me/api-keys/{key_id}", summary="撤销 API Key")
async def revoke_key(key_id: str, user: CurrentUser, session: SessionDep) -> dict:
    row = await session.get(UserApiKey, key_id)
    if row is None or row.user_id != user.id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "密钥不存在")
    row.revoked = True
    await session.flush()
    return {"ok": True}
