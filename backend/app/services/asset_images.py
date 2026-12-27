"""按项目素材的当前形象定位画布生成所需的图片编号。"""

from sqlalchemy import or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import Asset


async def image_ids_by_url(session: AsyncSession, user_id: str, urls: set[str]) -> dict[str, str]:
    if not urls:
        return {}
    rows = await session.execute(
        select(Asset.id, Asset.url, Asset.cdn_url)
        .where(Asset.user_id == user_id, Asset.type == "image", Asset.deleted_at.is_(None),
               or_(Asset.url.in_(urls), Asset.cdn_url.in_(urls)))
        .order_by(Asset.created_at.desc(), Asset.id)
    )
    result = {}
    for asset_id, local, cdn in rows:
        for url in (local, cdn):
            if url in urls:
                result.setdefault(url, asset_id)
    return result
