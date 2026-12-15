"""CMS 内容位。

参考实现最值得抄的一处设计：发现页瀑布流、风格库、推荐提示词，
全部由 `GET /api/v1/cms/outlets/{outlet}/contents` 下发，前端不写死。

已知 outlet：
    recommend_prompts  —— 对话页 15 个提示词胶囊
    image_discover     —— 图片创作「发现」瀑布流
    image_style        —— 图片创作「风格库」
    video_discover     —— 视频创作「发现」瀑布流
"""

from sqlalchemy import JSON, Boolean, Integer, String, Text
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base, Timestamped, UUIDPk

KNOWN_OUTLETS = [
    "recommend_prompts",
    "image_discover",
    "image_style",
    "video_discover",
]
OUTLET_LABELS = {
    "recommend_prompts": "对话推荐提示词",
    "image_discover": "图片发现页",
    "image_style": "图片风格库",
    "video_discover": "视频发现页",
}


class CmsOutlet(Base, UUIDPk, Timestamped):
    """一个内容位（内容槽）。"""

    __tablename__ = "cms_outlets"

    key: Mapped[str] = mapped_column(String(64), unique=True, index=True)
    name: Mapped[str] = mapped_column(String(64), default="")
    description: Mapped[str | None] = mapped_column(String(255), default=None)
    enabled: Mapped[bool] = mapped_column(Boolean, default=True)


class CmsContent(Base, UUIDPk, Timestamped):
    """内容位里的一条内容。"""

    __tablename__ = "cms_contents"

    outlet_key: Mapped[str] = mapped_column(String(64), index=True)
    title: Mapped[str] = mapped_column(String(255), default="")
    subtitle: Mapped[str | None] = mapped_column(String(255), default=None)
    # 卡片封面 / 示例图
    image_url: Mapped[str | None] = mapped_column(String(1024), default=None)
    # 提示词类内容的正文（点击后填进输入框）
    prompt: Mapped[str | None] = mapped_column(Text, default=None)
    # 风格库用：风格标识，生成时回传
    style_key: Mapped[str | None] = mapped_column(String(64), default=None, index=True)
    # 图标/emoji，提示词胶囊用
    icon: Mapped[str | None] = mapped_column(String(16), default=None)
    tags: Mapped[list | None] = mapped_column(JSON, default=None)
    # 附加参数：风格可带 model_str / 后缀提示词 / 参考图等
    payload: Mapped[dict] = mapped_column(JSON, default=dict)
    sort_order: Mapped[int] = mapped_column(Integer, default=0, index=True)
    enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    # 是否「平台推荐」（卡片角标）
    is_recommended: Mapped[bool] = mapped_column(Boolean, default=True)
