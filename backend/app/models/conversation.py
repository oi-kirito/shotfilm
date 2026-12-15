"""对话域。

参考实现里「对话」是一等公民：图片创作、视频创作页也各自带「+ 新建对话」，
说明生成动作挂在会话下，产物可回溯到某轮对话。这里保留这个结构。
"""

from sqlalchemy import JSON, Integer, String, Text
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base, Timestamped, UUIDPk

# 会话归属的场景，与 model_route.SCENES 对齐
CONVERSATION_SCENES = ["chat", "image", "video"]


class Conversation(Base, UUIDPk, Timestamped):
    __tablename__ = "conversations"

    user_id: Mapped[str] = mapped_column(String(36), index=True)
    # chat / image / video
    scene: Mapped[str] = mapped_column(String(16), default="chat", index=True)
    title: Mapped[str] = mapped_column(String(128), default="新对话")
    # 该会话当前选中的模型，形如 ark:doubao-seed-1-6-250615
    model_str: Mapped[str | None] = mapped_column(String(128), default=None)
    # 生成参数快照（比例/质量/时长等），新建对话时继承
    params: Mapped[dict] = mapped_column(JSON, default=dict)
    message_count: Mapped[int] = mapped_column(Integer, default=0)
    # 会话内最后一次生成的产物，用于列表缩略图
    cover_url: Mapped[str | None] = mapped_column(String(512), default=None)


class Message(Base, UUIDPk, Timestamped):
    __tablename__ = "messages"

    conversation_id: Mapped[str] = mapped_column(String(36), index=True)
    user_id: Mapped[str] = mapped_column(String(36), index=True)
    # user / assistant / system
    role: Mapped[str] = mapped_column(String(16))
    # 纯文本正文；多模态内容放 content_json
    content: Mapped[str] = mapped_column(Text, default="")
    # [{type: text|image|video, text?, url?, asset_id?}]
    content_json: Mapped[list | None] = mapped_column(JSON, default=None)
    # 该条消息关联的生成任务（assistant 消息才有）
    task_id: Mapped[str | None] = mapped_column(String(36), default=None, index=True)
    # 引用到的素材 id 列表（@ 引用）
    ref_asset_ids: Mapped[list | None] = mapped_column(JSON, default=None)
