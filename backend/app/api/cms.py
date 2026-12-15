"""CMS 内容位下发。

前端不写死任何发现页 / 风格库 / 推荐提示词 —— 全部从后端拉。
运营在后台改内容，前端刷新即生效。
"""

from fastapi import APIRouter, HTTPException, Query, status
from sqlalchemy import select

from app.deps import CurrentUser, SessionDep
from app.models import CmsContent, CmsOutlet
from app.models.cms import KNOWN_OUTLETS, OUTLET_LABELS

router = APIRouter(prefix="/cms", tags=["内容位"])


def _content_out(c: CmsContent) -> dict:
    return {
        "id": c.id,
        "outlet_key": c.outlet_key,
        "title": c.title,
        "subtitle": c.subtitle,
        "image_url": c.image_url,
        "prompt": c.prompt,
        "style_key": c.style_key,
        "icon": c.icon,
        "tags": c.tags or [],
        "payload": c.payload or {},
        "sort_order": c.sort_order,
        "is_recommended": c.is_recommended,
    }


@router.get("/outlets", summary="内容位列表")
async def list_outlets(user: CurrentUser, session: SessionDep) -> dict:
    rows = (await session.execute(select(CmsOutlet).order_by(CmsOutlet.key))).scalars().all()
    seen = {r.key for r in rows}
    items = [
        {
            "key": o.key,
            "name": o.name or OUTLET_LABELS.get(o.key, o.key),
            "description": o.description,
            "enabled": o.enabled,
        }
        for o in rows
    ]
    # 库里没有但代码里已知的，也报出来（后台可一键补齐）
    for key in KNOWN_OUTLETS:
        if key not in seen:
            items.append(
                {"key": key, "name": OUTLET_LABELS.get(key, key), "description": None, "enabled": False}
            )
    return {"items": items}


@router.get("/outlets/{outlet}/contents", summary="取内容位下的内容")
async def outlet_contents(
    outlet: str,
    user: CurrentUser,
    session: SessionDep,
    limit: int = Query(60, ge=1, le=200),
    offset: int = Query(0, ge=0),
) -> dict:
    rows = (
        await session.execute(
            select(CmsContent)
            .where(CmsContent.outlet_key == outlet, CmsContent.enabled.is_(True))
            .order_by(CmsContent.sort_order.asc(), CmsContent.created_at.asc())
            .limit(limit)
            .offset(offset)
        )
    ).scalars().all()
    return {"outlet": outlet, "items": [_content_out(c) for c in rows]}


@router.get("/bootstrap", summary="前端启动一次性拉取（内容位 + 站点信息）")
async def bootstrap(
    user: CurrentUser,
    session: SessionDep,
    outlets: str = "recommend_prompts,image_style",
) -> dict:
    """首屏只需要两三个内容位，一次请求拿全，少两次往返。"""
    from app.config import get_settings

    settings = get_settings()
    wanted = [o.strip() for o in outlets.split(",") if o.strip()]
    data: dict[str, list] = {}
    for key in wanted:
        rows = (
            await session.execute(
                select(CmsContent)
                .where(CmsContent.outlet_key == key, CmsContent.enabled.is_(True))
                .order_by(CmsContent.sort_order.asc())
                .limit(60)
            )
        ).scalars().all()
        data[key] = [_content_out(c) for c in rows]
    return {
        "brand": {
            "name": settings.brand_name,
            "name_cn": settings.brand_name_cn,
            "slogan": settings.brand_slogan,
        },
        "outlets": data,
    }
