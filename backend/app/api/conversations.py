"""会话与消息。

参考实现里图片/视频创作页也各自带「+ 新建对话」，生成动作挂在会话下，
产物可回溯到某轮对话 —— 这里保留这个结构。
"""

from fastapi import APIRouter, HTTPException, Query, status
from sqlalchemy import func, select

from app.api._ser import conversation_out, message_out, task_out
from app.deps import CurrentUser, SessionDep
from app.models import Conversation, Message
from app.models.conversation import CONVERSATION_SCENES
from app.schemas import ConversationIn, ConversationPatch, MessageIn
from app.services import tasks as task_svc

router = APIRouter(prefix="/conversations", tags=["会话"])


async def _own(session, user, conversation_id: str) -> Conversation:
    conv = await session.get(Conversation, conversation_id)
    if conv is None or conv.user_id != user.id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "会话不存在")
    return conv


@router.get("", summary="会话列表")
async def list_conversations(
    user: CurrentUser,
    session: SessionDep,
    scene: str | None = None,
    q: str | None = None,
    limit: int = Query(30, ge=1, le=100),
    offset: int = Query(0, ge=0),
) -> dict:
    stmt = select(Conversation).where(Conversation.user_id == user.id)
    if scene:
        stmt = stmt.where(Conversation.scene == scene)
    if q:
        stmt = stmt.where(Conversation.title.ilike(f"%{q}%"))
    total = (await session.execute(select(func.count()).select_from(stmt.subquery()))).scalar() or 0
    rows = (
        await session.execute(
            stmt.order_by(Conversation.updated_at.desc()).limit(limit).offset(offset)
        )
    ).scalars().all()
    return {"total": total, "items": [conversation_out(c) for c in rows]}


@router.post("", summary="新建会话")
async def create_conversation(body: ConversationIn, user: CurrentUser, session: SessionDep) -> dict:
    if body.scene not in CONVERSATION_SCENES:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, f"未知场景：{body.scene}")
    conv = Conversation(
        user_id=user.id,
        scene=body.scene,
        title=body.title or "新对话",
        model_str=body.model_str,
        params=body.params or {},
    )
    session.add(conv)
    await session.flush()
    return {"conversation": conversation_out(conv)}


@router.get("/{conversation_id}", summary="会话详情")
async def get_conversation(conversation_id: str, user: CurrentUser, session: SessionDep) -> dict:
    conv = await _own(session, user, conversation_id)
    return {"conversation": conversation_out(conv)}


@router.patch("/{conversation_id}", summary="改标题 / 换模型")
async def patch_conversation(
    conversation_id: str, body: ConversationPatch, user: CurrentUser, session: SessionDep
) -> dict:
    conv = await _own(session, user, conversation_id)
    if body.title is not None:
        conv.title = body.title[:128] or conv.title
    if body.model_str is not None:
        conv.model_str = body.model_str
    if body.params is not None:
        conv.params = body.params
    await session.flush()
    return {"conversation": conversation_out(conv)}


@router.delete("/{conversation_id}", summary="删除会话")
async def delete_conversation(conversation_id: str, user: CurrentUser, session: SessionDep) -> dict:
    conv = await _own(session, user, conversation_id)
    await session.delete(conv)
    # 消息随之清掉（无外键约束，手动删）
    for m in (
        await session.execute(select(Message).where(Message.conversation_id == conv.id))
    ).scalars().all():
        await session.delete(m)
    return {"ok": True}


# ------------------------------------------------------------------ 消息
@router.get("/{conversation_id}/messages", summary="消息列表")
async def list_messages(
    conversation_id: str,
    user: CurrentUser,
    session: SessionDep,
    limit: int = Query(200, ge=1, le=500),
) -> dict:
    await _own(session, user, conversation_id)
    rows = (
        await session.execute(
            select(Message)
            .where(Message.conversation_id == conversation_id)
            .order_by(Message.created_at.asc())
            .limit(limit)
        )
    ).scalars().all()
    return {"items": [message_out(m) for m in rows]}


@router.post("/{conversation_id}/messages", summary="发消息（触发文本生成任务）")
async def send_message(
    conversation_id: str, body: MessageIn, user: CurrentUser, session: SessionDep
) -> dict:
    conv = await _own(session, user, conversation_id)

    text = body.content.strip()
    # 多模态内容落 content_json：文字一段，附件各一段。
    # 纯附件消息也要留一条空文字段，否则前端渲染时拿不到正文节点。
    parts: list[dict] = [{"type": "text", "text": text}]
    for a in body.attachments:
        parts.append(
            {
                "type": a.type,
                "url": a.url,
                "asset_id": a.asset_id,
                "title": a.title,
                "width": a.width,
                "height": a.height,
                "duration_sec": a.duration_sec,
            }
        )

    # 用户消息先落库 —— 前端立刻就能看到自己那条
    msg = Message(
        conversation_id=conv.id,
        user_id=user.id,
        role="user",
        content=text,
        content_json=parts,
        ref_asset_ids=[a.asset_id for a in body.attachments if a.asset_id] or None,
    )
    session.add(msg)
    if conv.title in ("", "新对话"):
        # 只发图没发字的话，用附件名当标题，别让会话列表空着
        head = text or (body.attachments[0].title if body.attachments else "") or "附件"
        conv.title = head[:24]
    if body.model_str:
        conv.model_str = body.model_str
    await session.flush()

    task = await task_svc.create_task(
        session,
        user,
        domain="chat",
        task_type="generate",
        payload={
            "conversation_id": conv.id,
            "message_id": msg.id,
            "model_str": body.model_str or conv.model_str,
            "system": body.system,
            "temperature": body.temperature,
            "max_tokens": body.max_tokens,
            "json_mode": body.json_mode,
        },
        max_attempts=2,
    )
    msg.task_id = task.id
    await session.flush()
    return {"message": message_out(msg), "task": task_out(task)}
