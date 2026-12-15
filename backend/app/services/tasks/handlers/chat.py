"""文本对话任务。

前端提交后立刻能看到自己的那条消息；这里只负责补上助手回复。
"""

import logging

from sqlalchemy import select

from app.models import Conversation, Message
from app.services.ark import chat as ark_chat
from app.services.ark import get_ark_client
from app.services.tasks.context import HandlerError, TaskContext, TaskOutcome
from app.services.tasks.handlers._shared import fail_outcome, friendly_error, model_label, pick_model
from app.services.tasks.progress import TextProgress, text_wait
from app.services.tasks.registry import register

logger = logging.getLogger(__name__)

# 送给上游的历史轮数上限（防止超长上下文）
HISTORY_LIMIT = 40


def _with_attachments(m: Message) -> str:
    """把附件写进送给上游的文本里。

    上游走的是纯文本接口，图片/视频本身发不过去，但至少要让模型知道
    「这条消息带了 1 张图」，否则它会对着一段空正文瞎答。
    """
    text = m.content or ""
    parts = m.content_json if isinstance(m.content_json, list) else []
    names = [
        str(p.get("title") or p.get("type") or "附件")
        for p in parts
        if isinstance(p, dict) and p.get("type") in ("image", "video")
    ]
    if not names:
        return text
    tag = "、".join(names[:4])
    return f"{text}\n[本条消息附带：{tag}]" if text else f"[本条消息附带：{tag}]"


@register
class ChatGenerate:
    domain = "chat"
    task_type = "generate"
    async_capable = False

    async def run(self, ctx: TaskContext) -> TaskOutcome:
        try:
            return await self._run(ctx)
        except Exception as exc:  # noqa: BLE001
            return fail_outcome(ctx, exc)

    async def _run(self, ctx: TaskContext) -> TaskOutcome:
        session = ctx.session
        conversation_id = ctx.param("conversation_id")
        conversation = await session.get(Conversation, conversation_id)
        if conversation is None or conversation.user_id != ctx.task.user_id:
            raise HandlerError("会话不存在或无权访问")

        entry = await pick_model(ctx, "text_generation")

        history = (
            await session.execute(
                select(Message)
                .where(Message.conversation_id == conversation.id)
                .order_by(Message.created_at.asc())
                .limit(HISTORY_LIMIT)
            )
        ).scalars().all()

        messages: list[dict] = []
        system = ctx.param("system")
        if system:
            messages.append({"role": "system", "content": system})
        for m in history:
            if m.role not in ("user", "assistant", "system"):
                continue
            messages.append({"role": m.role, "content": _with_attachments(m)})
        if not messages:
            raise HandlerError("会话里没有可发送的内容")

        client = get_ark_client(entry.provider_key)
        # 等模型整段回复期间平滑显示进度（估算值，按上下文字数折算预计耗时）
        tracker = TextProgress(
            label="正在等待模型回复", kind="chat", model=entry.upstream_model,
            chars=sum(len(str(m.get("content") or "")) for m in messages),
            mock=not bool(getattr(client, "enabled", False)), floor=int(ctx.task.progress or 0),
        )
        async with text_wait(ctx.task.id, tracker):
            outcome = await ark_chat(
                client,
                model=entry.upstream_model,
                messages=messages,
                temperature=float(ctx.param("temperature", 0.7)),
                max_tokens=ctx.param("max_tokens"),
                json_mode=bool(ctx.param("json_mode", False)),
            )

        reply = Message(
            conversation_id=conversation.id,
            user_id=ctx.task.user_id,
            role="assistant",
            content=outcome.text,
            content_json=[{"type": "text", "text": outcome.text}],
            task_id=ctx.task.id,
        )
        session.add(reply)

        conversation.message_count = len(history) + 1
        if not conversation.model_str:
            conversation.model_str = entry.model_str
        if conversation.title in ("", "新对话"):
            conversation.title = (history[0].content or "新对话")[:24] if history else "新对话"
        await session.flush()

        return TaskOutcome.done(
            result={
                "conversation_id": conversation.id,
                "message_id": reply.id,
                "content": outcome.text,
                "model": entry.upstream_model,
                "model_label": model_label(entry),
                "usage": outcome.usage,
            }
        )

    async def poll(self, ctx: TaskContext) -> TaskOutcome:
        return TaskOutcome.fail("文本任务不支持异步轮询")
