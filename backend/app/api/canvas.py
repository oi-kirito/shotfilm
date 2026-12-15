"""账号级画布文档。"""

from fastapi import APIRouter
from sqlalchemy import select

from app.api._ser import canvas_out
from app.deps import CurrentUser, SessionDep
from app.models import CanvasDocument
from app.schemas import CanvasDocumentIn

router = APIRouter(prefix="/canvas", tags=["画布"])


@router.get("", summary="读取画布")
async def read_canvas(user: CurrentUser, session: SessionDep) -> dict:
    row = (
        await session.execute(
            select(CanvasDocument).where(CanvasDocument.user_id == user.id)
        )
    ).scalar_one_or_none()
    return {"canvas": canvas_out(row)}


@router.put("", summary="保存画布")
async def save_canvas(
    body: CanvasDocumentIn, user: CurrentUser, session: SessionDep
) -> dict:
    row = (
        await session.execute(
            select(CanvasDocument)
            .where(CanvasDocument.user_id == user.id)
            .with_for_update()
        )
    ).scalar_one_or_none()
    graph = {
        "nodes": [n.model_dump() for n in body.nodes],
        "edges": [e.model_dump() for e in body.edges],
    }
    viewport = body.viewport.model_dump()
    if row is None:
        row = CanvasDocument(
            user_id=user.id,
            title=body.title.strip() or "未命名画布",
            graph_json=graph,
            viewport_json=viewport,
        )
        session.add(row)
    else:
        row.title = body.title.strip() or "未命名画布"
        row.graph_json = graph
        row.viewport_json = viewport
    await session.flush()
    return {"canvas": canvas_out(row)}
