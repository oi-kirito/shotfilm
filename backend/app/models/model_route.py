"""模型路由域 + 站点配置 overlay。

参考实现把模型按「场景」下发（scene=text_generation / image_generation /
video_generation），每个模型带 capabilities（能力描述）与 access（等级门控）。
前端只认场景，不认具体厂商 —— 换模型不用改前端。这里照抄。
漫剧要配音，所以多一个 audio_generation（语音合成）。
"""

from sqlalchemy import JSON, Boolean, Integer, String, Text
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base, Timestamped, UUIDPk

# 场景枚举：前端用 scene 取模型列表
SCENES = ["text_generation", "image_generation", "video_generation", "audio_generation"]
SCENE_LABELS = {
    "text_generation": "文本生成",
    "image_generation": "图像生成",
    "video_generation": "视频生成",
    "audio_generation": "音频生成",
}


class ModelProvider(Base, UUIDPk, Timestamped):
    """上游渠道。开源版默认只有火山方舟一个。"""

    __tablename__ = "model_providers"

    key: Mapped[str] = mapped_column(String(32), unique=True, index=True)  # ark
    name: Mapped[str] = mapped_column(String(64), default="火山方舟")
    base_url: Mapped[str] = mapped_column(String(255), default="")
    # 加密存储；空则回落到 .env 的 ARK_API_KEY
    api_key_enc: Mapped[str | None] = mapped_column(Text, default=None)
    # openai_compatible / ark
    protocol: Mapped[str] = mapped_column(String(32), default="ark")
    enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    sort_order: Mapped[int] = mapped_column(Integer, default=0)
    # 演示还是真打上游：auto = 跟随 .env 的 ARK_MOCK，on = 强制演示素材，off = 走真实上游。
    # 列还在（历史数据与后台接口用得着），但界面上不再暴露这个开关。
    # 新建渠道一律 off；auto 只留给升级上来的老行。
    mock_mode: Mapped[str] = mapped_column(String(16), default="off")


class ModelEntry(Base, UUIDPk, Timestamped):
    """一个可下发的模型。

    model_str 是前端回传的标识，形如 `ark:doubao-seedream-3-0-t2i-250415`，
    由 provider_key + ':' + upstream_model 组成。
    """

    __tablename__ = "model_entries"

    provider_key: Mapped[str] = mapped_column(String(32), index=True)
    scene: Mapped[str] = mapped_column(String(32), index=True)
    # 前端展示名，如「元生 Image 2」
    display_name: Mapped[str] = mapped_column(String(64))
    # 上游真实模型 id / 接入点
    upstream_model: Mapped[str] = mapped_column(String(128))
    is_default: Mapped[bool] = mapped_column(Boolean, default=False)
    enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    sort_order: Mapped[int] = mapped_column(Integer, default=0)
    # capabilities: {model_alias, display_name, input_formats[], output_formats[], ...}
    capabilities: Mapped[dict] = mapped_column(JSON, default=dict)
    # access: {allowed, allowed_specs[], locked_specs[], required_tier, required_tier_by_spec{}}
    access: Mapped[dict] = mapped_column(JSON, default=dict)
    # 该模型可选的档位/参数（质量、分辨率、时长等），前端据此渲染下拉
    specs: Mapped[dict] = mapped_column(JSON, default=dict)
    # 计费系数：相对站点基准价的倍率
    price_multiplier: Mapped[float] = mapped_column(default=1.0)

    @property
    def model_str(self) -> str:
        return f"{self.provider_key}:{self.upstream_model}"


class AppSetting(Base, Timestamped):
    """站点配置 overlay。key 唯一，value 是 JSON。

    get_settings() 会把这里的 value 覆盖到 env 配置之上 —— 后台改配置即时生效。
    """

    __tablename__ = "app_settings"

    key: Mapped[str] = mapped_column(String(64), primary_key=True)
    value: Mapped[dict] = mapped_column(JSON, default=dict)
    description: Mapped[str | None] = mapped_column(String(255), default=None)
