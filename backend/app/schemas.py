"""请求 / 响应模型。

约定：请求体用严格模型（早失败），响应体大量用 dict 组装 ——
因为响应形态要对齐参考实现，字段多且带聚合，用模型反而难维护。
"""

import math
from typing import Annotated, Any, Literal

from pydantic import BaseModel, EmailStr, Field, field_validator, model_validator

# ====================================================================== 鉴权
class RegisterIn(BaseModel):
    email: EmailStr
    password: str = Field(min_length=6, max_length=64)
    nickname: str | None = Field(default=None, max_length=32)


class LoginIn(BaseModel):
    # 登录不做邮箱格式校验：本地管理员 / 历史导入账号可能不是标准邮箱。
    email: str = Field(min_length=3, max_length=255)
    password: str


class TokenOut(BaseModel):
    access_token: str
    token_type: str = "bearer"
    expires_in: int
    user: dict[str, Any]


class ProfileIn(BaseModel):
    nickname: str | None = Field(default=None, max_length=32)
    avatar_url: str | None = Field(default=None, max_length=512)


class PasswordIn(BaseModel):
    old_password: str
    new_password: str = Field(min_length=6, max_length=64)


class ApiKeyIn(BaseModel):
    name: str = Field(default="默认密钥", max_length=64)


# ====================================================================== 会话
class ConversationIn(BaseModel):
    scene: Literal["chat", "image", "video"] = "chat"
    title: str | None = Field(default=None, max_length=128)
    model_str: str | None = None
    params: dict[str, Any] = Field(default_factory=dict)


class ConversationPatch(BaseModel):
    title: str | None = Field(default=None, max_length=128)
    model_str: str | None = None
    params: dict[str, Any] | None = None


class MessageAttachment(BaseModel):
    """消息里的图片 / 视频。

    文件先走 `/assets/upload` 落成素材拿到地址，再随消息带上 ——
    消息表不存二进制，只存引用，跟素材中心共用一份文件。
    """

    type: Literal["image", "video"] = "image"
    url: str = Field(min_length=1, max_length=1024)
    asset_id: str | None = Field(default=None, max_length=36)
    title: str | None = Field(default=None, max_length=255)
    width: int | None = None
    height: int | None = None
    duration_sec: float | None = None


class MessageIn(BaseModel):
    """发一条消息 → 触发一次 chat.generate 任务。

    纯附件（只发图不发字）是允许的，所以 content 可以为空，
    但不能文字和附件都空。
    """

    content: str = Field(default="", max_length=20000)
    attachments: list[MessageAttachment] = Field(default_factory=list)
    model_str: str | None = None
    system: str | None = Field(default=None, max_length=4000)
    temperature: float = Field(default=0.7, ge=0, le=2)
    max_tokens: int | None = Field(default=None, ge=1, le=32000)
    json_mode: bool = False

    @model_validator(mode="after")
    def _need_something(self) -> "MessageIn":
        if not self.content.strip() and not self.attachments:
            raise ValueError("消息不能既没有文字也没有附件")
        return self


# ====================================================================== 生成
class ImageGenIn(BaseModel):
    prompt: str = Field(min_length=1, max_length=4000)
    model_str: str | None = None
    size: str = "2K"
    ratio: str = "1:1"
    count: int = Field(default=1, ge=1, le=10)
    ref_asset_ids: list[str] = Field(default_factory=list)
    conversation_id: str | None = None
    project_id: str | None = None

    @model_validator(mode="after")
    def _check_image_count(self) -> "ImageGenIn":
        if self.count > 8 and self.model_str != "gemini-desktop:gemini-web-image":
            raise ValueError("当前模型一次最多生成 8 张图片")
        return self


class VideoGenIn(BaseModel):
    prompt: str = Field(min_length=1, max_length=4000)
    model_str: str | None = None
    duration: int = Field(default=4, ge=2, le=30)
    resolution: str = "720p"
    ratio: str = "16:9"
    image_role: Literal["first_frame", "last_frame", "reference_image"] = "first_frame"
    generate_audio: bool = False
    ref_asset_ids: list[str] = Field(default_factory=list)
    conversation_id: str | None = None
    project_id: str | None = None


class TaskOut(BaseModel):
    id: str
    domain: str
    task_type: str
    status: str
    progress: int
    stage: str | None = None
    error: str | None = None
    result: dict[str, Any] | None = None
    asset_ids: list[str] = Field(default_factory=list)
    created_at: str | None = None
    finished_at: str | None = None


# ====================================================================== 画布
def _finite_clamped(value: Any, default: float, low: float, high: float) -> float:
    """画布坐标 / 缩放：缺值、不是数字、NaN 时用默认值，超范围的压回范围内。
    11-25：前端小屏 fitView 会给出 0.2 的缩放、旧数据里坐标可能是 null —— 以前整张画布 422 存不上。"""
    try:
        number = float(value)
    except (TypeError, ValueError):
        return default
    if not math.isfinite(number):
        return default
    return min(high, max(low, number))


class CanvasViewportIn(BaseModel):
    x: float = 0
    y: float = 0
    zoom: float = Field(default=1, ge=0.1, le=2.5)

    @field_validator("x", "y", mode="before")
    @classmethod
    def _tolerant_offset(cls, value: Any) -> float:
        return _finite_clamped(value, 0.0, -1e9, 1e9)

    @field_validator("zoom", mode="before")
    @classmethod
    def _tolerant_zoom(cls, value: Any) -> float:
        return _finite_clamped(value, 1.0, 0.1, 2.5)


class CanvasNodeIn(BaseModel):
    id: str = Field(min_length=1, max_length=64)
    type: Literal[
        "text",
        "asset",
        "image_generation",
        "video_generation",
    ]
    x: float = Field(ge=-1_000_000, le=1_000_000)
    y: float = Field(ge=-1_000_000, le=1_000_000)
    data: dict[str, Any] = Field(default_factory=dict)


class CanvasEdgeIn(BaseModel):
    id: str = Field(min_length=1, max_length=64)
    source: str = Field(min_length=1, max_length=64)
    target: str = Field(min_length=1, max_length=64)


class CanvasDocumentIn(BaseModel):
    title: str = Field(default="未命名画布", max_length=128)
    nodes: list[CanvasNodeIn] = Field(default_factory=list, max_length=300)
    edges: list[CanvasEdgeIn] = Field(default_factory=list, max_length=600)
    viewport: CanvasViewportIn = Field(default_factory=CanvasViewportIn)

    @model_validator(mode="after")
    def _check_graph(self) -> "CanvasDocumentIn":
        node_ids = [n.id for n in self.nodes]
        if len(node_ids) != len(set(node_ids)):
            raise ValueError("节点 id 不能重复")
        edge_ids = [e.id for e in self.edges]
        if len(edge_ids) != len(set(edge_ids)):
            raise ValueError("连线 id 不能重复")
        known = set(node_ids)
        for edge in self.edges:
            if edge.source not in known or edge.target not in known:
                raise ValueError("连线必须指向画布里的节点")
            if edge.source == edge.target:
                raise ValueError("节点不能连接自己")
        return self


# ====================================================================== 画布
class ProjectCanvasPositionIn(BaseModel):
    x: float = Field(default=0, ge=-1_000_000, le=1_000_000)
    y: float = Field(default=0, ge=-1_000_000, le=1_000_000)

    @field_validator("x", "y", mode="before")
    @classmethod
    def _tolerant_position(cls, value: Any) -> float:
        return _finite_clamped(value, 0.0, -1_000_000, 1_000_000)


class ProjectGraphNodeIn(BaseModel):
    # 11-25：64 → 128。工作台同步来的成片分组是「workspace-video:group:episode:<36 位集 id>」共 66 字，
    # 超 64 时整张画布 PUT 422，画布上的改动一直存不上（graph_json 是 JSON 列，没有长度限制）
    id: str = Field(min_length=1, max_length=128)
    type: str = Field(min_length=1, max_length=32)
    position: ProjectCanvasPositionIn = Field(default_factory=ProjectCanvasPositionIn)
    data: dict[str, Any] = Field(default_factory=dict)

    @field_validator("position", "data", mode="before")
    @classmethod
    def _tolerant_none(cls, value: Any) -> Any:
        # 旧数据里 position / data 可能是 null：当成空的，不让一个节点拖住整张画布
        return {} if value is None else value


class ProjectGraphEdgeIn(BaseModel):
    id: str = Field(min_length=1, max_length=128)
    source: str = Field(min_length=1, max_length=128)
    target: str = Field(min_length=1, max_length=128)
    source_handle: str | None = Field(default=None, max_length=32)
    target_handle: str | None = Field(default=None, max_length=32)
    role: Literal[
        "reference", "first_frame", "tail_frame", "singing", "source_video", "voice_reference"
    ] | None = None
    voice_actor: str | None = Field(default=None, max_length=64)


class ProjectCanvasIn(BaseModel):
    """保存完整可编辑画布；revision 用于乐观锁。"""

    # 11-25：300 / 600 → 1000 / 2000。工作台同步来的片段、素材、分组都算节点，大项目会超 300，
    # 超了整张画布 422 存不上（graph_json 是 JSON 列，没有长度限制）
    nodes: list[ProjectGraphNodeIn] = Field(default_factory=list, max_length=1000)
    edges: list[ProjectGraphEdgeIn] = Field(default_factory=list, max_length=2000)
    viewport: CanvasViewportIn = Field(default_factory=CanvasViewportIn)
    revision: int = Field(default=0, ge=0)

    @field_validator("viewport", mode="before")
    @classmethod
    def _tolerant_viewport(cls, value: Any) -> Any:
        return {} if value is None else value

    @model_validator(mode="after")
    def _check_graph(self) -> "ProjectCanvasIn":
        node_ids = [node.id for node in self.nodes]
        if len(node_ids) != len(set(node_ids)):
            raise ValueError("节点 id 不能重复")
        edge_ids = [edge.id for edge in self.edges]
        if len(edge_ids) != len(set(edge_ids)):
            raise ValueError("连线 id 不能重复")
        known = set(node_ids)
        for edge in self.edges:
            if edge.source not in known or edge.target not in known:
                raise ValueError("连线必须指向画布里的节点")
            if edge.source == edge.target:
                raise ValueError("节点不能连接自己")
        return self


class CanvasPreviewIn(BaseModel):
    target_node_id: str | None = Field(default=None, max_length=128)  # p13：和节点 id 上限（128）对齐
    # 批量生成：多个目标节点一次跑完（给了它就忽略 target_node_id）
    target_node_ids: list[str] | None = Field(default=None, max_length=20)
    all: bool = False
    force_target: bool = False

    @model_validator(mode="after")
    def _check_targets(self) -> "CanvasPreviewIn":
        for node_id in self.target_node_ids or []:
            if not node_id or len(node_id) > 128:
                raise ValueError("要生成的节点认不出来，请刷新画布后重新选中节点再点生成")
        return self


class CanvasRunIn(CanvasPreviewIn):
    revision: int = Field(ge=0)
    confirmed: bool = False
    sequential: bool = False


class CanvasFrameIn(BaseModel):
    url: str = Field(min_length=1, max_length=4096)
    time_sec: float = Field(default=0, ge=0, le=86_400)
    asset_title: str | None = Field(default=None, max_length=160)


class CanvasMediaOpIn(BaseModel):
    """画布节点工具条的视频处理：倒放 / 提取音频 / 去除声音 / 剪辑。"""

    url: str = Field(min_length=1, max_length=4096)
    op: Literal["reverse", "extract_audio", "mute", "trim"]
    asset_title: str | None = Field(default=None, max_length=160)
    start_sec: float = Field(default=0, ge=0, le=86_400)
    end_sec: float | None = Field(default=None, ge=0, le=86_400)


class CanvasAgentMessageIn(BaseModel):
    role: Literal["user", "assistant"]
    content: str = Field(max_length=2000)


class CanvasAgentIn(BaseModel):
    message: str = Field(min_length=1, max_length=4000)
    selected_node_ids: list[str] = Field(default_factory=list, max_length=20)
    history: list[CanvasAgentMessageIn] = Field(default_factory=list, max_length=12)
    graph: dict[str, Any] | None = None
    model_str: str | None = Field(default=None, max_length=128)

# ====================================================================== 素材
class AssetPatch(BaseModel):
    title: str | None = Field(default=None, max_length=255)
    is_favorited: bool | None = None
    library_visible: bool | None = None


class AssetBatchIds(BaseModel):
    """批量操作的素材 id 集合（去重后最多 200 个）。"""

    ids: list[str] = Field(default_factory=list, max_length=200)


# ====================================================================== 项目
class ProjectIn(BaseModel):
    title: str = Field(default="未命名项目", max_length=128)
    canvas_asset_ids: list[str] = Field(default_factory=list, max_length=30)
    description: str | None = Field(default=None, max_length=2000)
    # 项目类型 = 题材（六选一，取值见 models/project.py 的 PROJECT_TYPES）。
    # 这里不在 schema 层用 Literal 卡死：未知值在接口层回退到首项，
    # 免得以后加题材还要改 schema。
    type: str = Field(default="lishi_gudai", max_length=32)
    prod_style: str = Field(default="3d", max_length=16)
    shot_tier: int = Field(default=10, ge=1, le=60)
    config: dict[str, Any] = Field(default_factory=dict)


class ProjectPatch(BaseModel):
    # 题材（六选一，取值见 PROJECT_TYPES）。未知值在接口层静默忽略，与新建项目同一口径。
    type: str | None = Field(default=None, max_length=32)
    title: str | None = Field(default=None, max_length=128)
    description: str | None = Field(default=None, max_length=2000)
    config: dict[str, Any] | None = None
    status: Literal["active", "archived", "deleted"] | None = None
    # 制作风格 / 分镜档位：决定提示词模板命中哪一套（见 models/project.py）。
    # 未知风格在接口层回退为原值，不报错 —— 与新建项目同一口径。
    prod_style: str | None = Field(default=None, max_length=16)
    shot_tier: int | None = Field(default=None, ge=1, le=60)
    # 封面图。字段本来就有（Project.cover_url），以前只能等第一张资产图自动落库，
    # 现在允许手动指定 —— 传空串表示清掉，回到自动封面。
    cover_url: str | None = Field(default=None, max_length=1024)


class ProjectBatchIds(BaseModel):
    """批量操作的项目 id 集合（去重后最多 200 个）。"""

    ids: list[str] = Field(default_factory=list, max_length=200)


class CharacterPatchIn(BaseModel):
    """改人物小传的一条：姓名 / 定位 / 外貌描述（都不传就是没改）。"""

    name: str | None = Field(default=None, max_length=64)
    role: str | None = Field(default=None, max_length=32)
    appearance: str | None = Field(default=None, max_length=2000)


class EpisodePatchIn(BaseModel):
    """改单集：标题 / 梗概 / 该集正文（都不传就是没改）。"""

    title: str | None = Field(default=None, max_length=128)
    synopsis: str | None = Field(default=None, max_length=4000)
    script_text: str | None = Field(default=None, max_length=100000)


class EpisodeDraftIn(BaseModel):
    direction: str = Field(min_length=1, max_length=4000)


class EpisodeCreateIn(BaseModel):
    last_episode_id: str | None = Field(max_length=36)
    title: str = Field(min_length=1, max_length=128)
    synopsis: str | None = Field(default=None, max_length=4000)
    script_text: str = Field(min_length=1, max_length=100000)


class EpisodeParseIn(BaseModel):
    text: str = Field(min_length=1, max_length=100000)


class EpisodeParsedIn(BaseModel):
    title: str = Field(min_length=1, max_length=128)
    script_text: str = Field(min_length=1, max_length=100000)


class EpisodeImportPartIn(BaseModel):
    chars: int = Field(ge=0)
    head: str = Field(max_length=40)
    label: str = Field(max_length=128)
    chapters: list[Annotated[str, Field(max_length=24)]] = Field(max_length=200)


class EpisodeBatchCreateIn(BaseModel):
    last_episode_id: str | None = Field(max_length=36)
    episodes: list[EpisodeParsedIn] = Field(min_length=1)
    import_part: EpisodeImportPartIn | None = None


class ScriptFileIn(BaseModel):
    """上传的剧本文件（前端 base64 传过来）。"""

    filename: str = Field(max_length=200)
    data_base64: str


class StoryIdeaIn(BaseModel):
    """一句话想法 → 自动写故事（同步接口，只返回文本，不落库）。"""

    idea: str = Field(min_length=2, max_length=5000)
    model_str: str | None = None


class AnalyzeIn(BaseModel):
    # 长篇小说常见 30–50 万字；10 万会在入口就把后文截掉（用户报「太长截断」）。
    # 超长文由 comic.condense_long_text 分块通读，不接受的上限设大一点当保险丝。
    raw_text: str | None = Field(default=None, max_length=1_000_000)
    # 不传 = 交给模型按剧情量判断集数。以前默认 3，长篇小说每次都被硬压成 3 集。
    episode_count: int | None = Field(default=None, ge=1, le=200)
    model_str: str | None = None
    # True = 只按剧本重取「资产列表」，不重建分集 / 摘要（资产页的「重新提取」）
    assets_only: bool = False


class ExtractAssetsIn(BaseModel):
    asset_ids: list[str] | None = None
    model_str: str | None = None
    size: str = "2K"
    ratio: str = "1:1"


class RegenAssetsIn(BaseModel):
    """批量重出选中的资产图。比 ExtractAssetsIn 少一个 ratio：画幅交给 handler
    按 kind 定（角色三视图横屏、其余 1:1），调用方不再硬编码。"""

    asset_ids: list[str]
    model_str: str | None = None
    size: str = "2K"


class QaCandidateIn(BaseModel):
    """用户把「这次满意的做法」沉淀成题材候选规则（等后台采纳才进内置提示词）。"""

    note: str
    stage: str = "clip"
    # good=满意的做法（沿用）；issue=手动记录的问题（之前只有自动质检打回才会写，现在用户也能主动记）
    kind: str = "good"


class RenderEpisodeIn(BaseModel):
    required_tags: list[str] = Field(default_factory=list, max_length=16)
    quality_check: bool | None = None
    mode: Literal["video", "image"] = "video"
    # 首帧来源：auto=同场景同人物时自动接上一段末帧；new=忽略上一段末帧重新构图。
    first_frame_source: Literal["auto", "new"] = "auto"
    model_str: str | None = None
    resolution: str = "720p"
    size: str = "2K"
    # 不传 = 跟随项目设置（config.aspect_ratio）。以前默认写死 16:9，
    # 前端不出片时带这个字段，竖屏项目就一律出成横屏。
    ratio: str | None = None
    # 只重出这几镜（空 = 整集）
    fragment_ids: list[str] | None = None
    # 失败清单的单次重试按确认时的片段和稿件版本校验，普通生成不传。
    failed_clip_versions: dict[str, int] | None = None
    allow_independent_start: bool = False
    # 11-25 晚：出完是否自动接着出后面「有提示词 + 接尾帧」的片段（工作台「连续生成」开关）；关掉只出所选
    follow_chain: bool = True
    # 重出前是否把这些片段打回待生成
    reset: bool = True
    # 整集重跑：先丢掉这一集已有的成片（片段级 + 逐镜的 video_url）再按顺序重出。
    # 跟 reset 的区别：reset 只把状态打回 pending、旧片留着当预览；fresh 是「我不
    # 要这一集现在的片子」，重出之后不会再被「已出片的不重跑」跳过。一键生成整集用。
    fresh: bool = False
    # 一键生成默认复用所有已有提示词，只补缺失项；显式关掉才整集重写。
    reuse_prompts: bool = True
    # 从指定片段号开始生成，之前的片段不重写提示词、不重出成片。
    start_clip_index: int | None = Field(default=None, ge=1)


class StoryboardIn(BaseModel):
    """生成分镜：把一集剧本拆成镜头列表（只拆镜，不出片）。"""

    # true = 已有分镜时覆盖重拆（前端会先弹确认）；false = 有分镜就报错，不默默删
    force: bool = False
    model_str: str | None = None


class RenderFragmentIn(BaseModel):
    """单镜重出：不传就跟随项目设置里的分辨率 / 视频模型。"""

    model_str: str | None = None
    resolution: str | None = None
    # 强制把上一段末帧原样当作本镜首帧，不再经过图模型合成 / 重新取景。
    hold_previous_frame: bool = False
    # p11：工作台「连续生成」开关（单分镜片段走这个接口）。None = 不往后带（和以前一样）
    follow_chain: bool | None = None
    # p11：上一段没出好（过期 / 失败）时这一段不等它、单独起步（和多分镜走整集接口时一致）
    allow_independent_start: bool = False


class VoiceSynthIn(BaseModel):
    """配音合成。target=asset 给资产配音，target=fragment 给片段台词配音。"""

    target: Literal["asset", "fragment"] = "asset"
    ids: list[str] | None = None
    id: str | None = None
    voice_key: str | None = Field(default=None, max_length=32)
    # 覆盖文案（用户改了资产文案 / 台词后直接重生成）
    text: str | None = Field(default=None, max_length=600)
    # 全部重生成（含已就绪的）
    overwrite: bool = False
    speed: float = Field(default=1.0, ge=0.5, le=2.0)
    format: Literal["mp3", "wav"] = "mp3"
    model_str: str | None = None


class VoiceRecommendIn(BaseModel):
    """按配音文案推荐音色（详情面板的「AI 推荐」）。"""

    stage_description: str = Field(default="", max_length=700)

    text: str = Field(default="", max_length=4000)
    name: str = Field(default="", max_length=120)
    description: str = Field(default="", max_length=2000)


class FragmentCreate(BaseModel):
    after_fragment_id: str | None = None


class FragmentPatch(BaseModel):
    """片段台本编辑（视频生成页右侧详情面板）。"""

    # 台本：一镜只留「类型 + 正文」（老的 9 字段那套已废弃，见 models/project.py）。
    # 正文是可以整段粘贴的**剧本原文**，说话人写在里面，提示词与配音都从它派生。
    kind: str | None = Field(default=None, max_length=16)
    body: str | None = Field(default=None, max_length=4000)
    # 单镜时长（秒）。源项目口径是 3/4/5，但这个字段不硬卡 —— 导入数据里有 12/15 秒的复合镜，
    # 收紧到 3-15 只挡明显写错的值（视频模型单次上限 15 秒，见合并弹窗的提示）。
    duration_sec: float | None = Field(default=None, ge=1, le=15)
    # `prompt` 是「视频提示词」的历史字段名，保留给老前端；两个字段都写时以 video_prompt 为准
    prompt: str | None = Field(default=None, max_length=2000)
    # 每镜两条提示词（源项目口径）：首帧图喂图模型、视频提示词喂视频模型
    frame_prompt: str | None = Field(default=None, max_length=2000)
    video_prompt: str | None = Field(default=None, max_length=2000)
    expected_prompt: str | None = None
    voice_key: str | None = Field(default=None, max_length=32)
    # 出片参考素材（上游「全能参考」）：多图参考 / 参考视频 / 参考音频。
    # 空列表 = 清空该路参考；不传 = 保持原样。
    ref_image_urls: list[str] | None = None
    ref_video_urls: list[str] | None = None
    ref_audio_urls: list[str] | None = None
    # 12-24：本镜显式选定的角色资产 id（跨镜头角色参考持久化，人物一致性）。
    # None=不改动当前值；[] 会清空显式选择、退回自动匹配（与 ref_image_urls 等字段同一惯例，
    # 见 api/projects.py 的 _apply_fragment_fields / _FRAGMENT_REF_FIELDS）。
    character_asset_ids: list[str] | None = None


class FragmentOptimizeIn(BaseModel):
    """单镜台本自动优化：不传模型就跟随项目设置里的文本模型。"""

    model_str: str | None = None


class FragmentsOptimizeIn(BaseModel):
    """批量台本自动优化：一次 AI 请求改写多镜。

    镜数上限在后端接口里卡（要报中文提示），这里只挡明显离谱的请求体。
    """

    fragment_ids: list[str] = Field(default_factory=list, max_length=200)
    model_str: str | None = None


class ClipGroupIn(BaseModel):
    """片段编排：把这几个分镜合并成一个片段 / 从片段里拆出来。"""

    fragment_ids: list[str] = Field(default_factory=list)


class ClipPromptIn(BaseModel):
    """生成片段提示词（对齐参考站的「生成提示词」按钮）。"""

    # 要生成哪几个片段；空 = 整集所有片段
    clip_ids: list[str] = Field(default_factory=list)
    model_str: str | None = None
    ratio: str | None = None
    h3_preview_workflow: str | None = None
    # 「AI 调整」浮层里用户补充的调整要求（可选），会优先写进给文本模型的要求里
    instruction: str | None = Field(default=None, max_length=1000)
    # AI 调整只提交已核对的单段版本。现稿由工作进程从数据库读取。
    expected_version: int | None = Field(default=None, ge=1, strict=True)
    use_current_prompt: bool = Field(default=False, strict=True)


class ClipVersionRestore(BaseModel):
    expected_version: int | None = Field(default=None, ge=1, strict=True)


class ClipPatch(BaseModel):
    """片段编辑：标题 + 提示词文档（对齐参考站 aimetis 的 clip）。

    成员分镜（`source_segment_ids`）与总时长都不在这里改 —— 前者由合并 / 拆分决定，
    后者由对账时按成员重算（见 api/projects.py 的 `_sync_episode_clips`）。
    """

    title: str | None = Field(default=None, max_length=128)
    # 渲染好的提示词文档（markdown）。片段提示词是一整篇，比单镜的 2000 字长得多。
    prompt: str | None = Field(default=None, max_length=20000)
    expected_version: int | None = Field(default=None, ge=1)
    shots: list[dict] | None = None
    base_settings: dict | None = None
    atmosphere_and_image_quality: dict | None = None
    referenced_asset_ids: list[str] | None = None
    # 首帧策略：auto=自动继承上一段尾帧；none=不继承；first_last=首帧同 auto，另把下一段
    # 开场画面当尾帧（仅 H3 T8 这类能按需接首尾帧的工作流生效）。手动首帧由生成任务写入，
    # 不走这里，避免只改标记却没有真正生成画面。
    first_frame_mode: Literal["auto", "none", "first_last"] | None = None
    # 用本项目已有素材做首帧，地址只用于确认仍是用户刚选中的那张图。
    first_frame_asset_id: str | None = Field(default=None, min_length=1, max_length=36)
    first_frame_asset_url: str | None = Field(default=None, min_length=1, max_length=1024)

    @model_validator(mode="after")
    def check_first_frame_selection(self):
        if self.first_frame_asset_id is not None or self.first_frame_asset_url is not None:
            if not self.first_frame_asset_id or not self.first_frame_asset_url or self.expected_version is None:
                raise ValueError("指定首帧时请同时提供素材、当前图片和片段版本")
            if self.first_frame_mode is not None:
                raise ValueError("不能同时指定手动首帧和其他参考方式")
        return self


class ProjectStageIn(BaseModel):
    """上一步 / 下一步：切工作台阶段。"""

    stage: Literal["script", "assets", "video"]


class ProjectAssetIn(BaseModel):
    kind: Literal["character", "scene", "prop"] = "character"
    name: str = Field(min_length=1, max_length=60)
    description: str | None = Field(default=None, max_length=2000)
    prompt: str | None = Field(default=None, max_length=16000)
    audio_text: str | None = Field(default=None, max_length=600)
    voice_key: str | None = Field(default=None, max_length=32)
    # 11-24：属于哪几集（继续导入新建素材时带上新集号；不传 = 不限，每一集都算）
    episode_indexes: list[int] | None = Field(default=None, max_length=200)
    # 11-25 P7-A：别名（剧本里的其他叫法）
    aliases: list[str] | None = Field(default=None, max_length=20)


class EpisodeExportIn(BaseModel):
    """整集导出。clip_ids 非空 = 只拼这几段（片段多选合并下载），按片段号排序。"""

    clip_ids: list[str] = Field(default_factory=list)
    preflight: bool = False
    allow_preview: bool = False
    plan_version: str | None = None


class ClipReviewIn(BaseModel):
    version: int = Field(ge=1)
    video_urls: list[str] = Field(min_length=1, max_length=100)
    accept_existing: bool = False


class ClipBridgeIn(BaseModel):
    version: int = Field(ge=1)
    previous_video_urls: list[str] = Field(min_length=1, max_length=100)
    next_video_urls: list[str] = Field(min_length=1, max_length=100)
    resolution: Literal['480p', '720p', '1080p'] = '480p'


class ProjectAssetPatch(BaseModel):
    name: str | None = Field(default=None, max_length=60)
    description: str | None = Field(default=None, max_length=2000)
    prompt: str | None = Field(default=None, max_length=16000)
    image_prompt_override: str | None = Field(default=None, max_length=16000)
    # 配音文案 + 音色（voice_key 传空串 = 清除绑定）
    audio_text: str | None = Field(default=None, max_length=600)
    voice_key: str | None = Field(default=None, max_length=32)
    # ai / manual：换音色时一起报上来源，前端据此显示「AI推荐」小标
    voice_source: str | None = Field(default=None, max_length=16)
    # 11-25 P7-A：别名整组替换（传空列表 = 清空）
    aliases: list[str] | None = Field(default=None, max_length=20)
    # 直接换图 / 换音频（本地上传、素材中心选片走这条）
    image_url: str | None = Field(default=None, max_length=1024)
    audio_url: str | None = Field(default=None, max_length=1024)
    audio_seconds: float | None = None
    # 参考图（上传的三视图等）。传了就整套覆盖，空数组 = 清掉。
    # 以前这字段只能读不能写，上传的三视图落进 image_url 后被生成结果盖掉就没了。
    ref_urls: list[str] | None = None
    # 显式要求重出图（改提示词时自动置 pending，这里给「只改描述不重出」留个口子）
    regenerate: bool | None = None
    # 11-27：换图时这套形象的来源（upload / library），不传按 upload
    look_source: Literal["upload", "library", "generate"] | None = None


class AudioLibraryIn(BaseModel):
    """11-27：往项目音频库加一条（先走 /assets/upload 上传拿到 url）。"""

    url: str = Field(min_length=1, max_length=1024)
    name: str = Field(default="", max_length=40)
    seconds: float | None = None


class AssetLookPatch(BaseModel):
    """11-27：改一套形象的名字。"""

    label: str = Field(default="", max_length=24)


# ====================================================================== 后台
class AdminUserPatch(BaseModel):
    plan: Literal["free", "vip", "svip", "ssvip"] | None = None
    is_admin: bool | None = None
    is_active: bool | None = None
    nickname: str | None = Field(default=None, max_length=32)


class PromptTemplatePatch(BaseModel):
    """改提示词模板。只传要改的字段（exclude_unset）。"""

    title: str | None = Field(default=None, max_length=128)
    body: str | None = None
    enabled: bool | None = None
    note: str | None = None


class BuiltinPromptIn(BaseModel):
    """改内置提示词正文（整段覆盖）。"""

    body: str = Field(min_length=1)


class ProjectTypeIn(BaseModel):
    """后台新增题材。key 留空时自动生成。"""

    key: str = Field(default="", max_length=32)
    label: str = Field(min_length=1, max_length=64)


class ProjectTypePatch(BaseModel):
    label: str | None = Field(default=None, min_length=1, max_length=64)
    enabled: bool | None = None


class ModelEntryIn(BaseModel):
    scene: Literal[
        "text_generation", "image_generation", "video_generation", "audio_generation"
    ]
    display_name: str = Field(min_length=1, max_length=64)
    upstream_model: str = Field(min_length=1, max_length=128)
    provider_key: str = "ark"
    is_default: bool = False
    enabled: bool = True
    sort_order: int = 100
    capabilities: dict[str, Any] = Field(default_factory=dict)
    access: dict[str, Any] = Field(default_factory=dict)
    specs: dict[str, Any] = Field(default_factory=dict)
    price_multiplier: float = 1.0


class ModelEntryQuickIn(BaseModel):
    """把上游拉回来的一个模型 id 加进目录。

    上游只给 id，capabilities / specs 这些结构字段由后端按场景补，
    所以前端不用（也不该）知道它们长什么样。
    """

    provider_key: str = Field(min_length=1, max_length=32)
    upstream_model: str = Field(min_length=1, max_length=128)
    display_name: str | None = Field(default=None, max_length=64)
    # 不传就按模型 id 猜
    scene: str | None = None


class ModelEntryPatch(BaseModel):
    display_name: str | None = None
    name: str | None = None
    scene: str | None = None
    upstream_model: str | None = None
    is_default: bool | None = None
    enabled: bool | None = None
    sort_order: int | None = None
    capabilities: dict[str, Any] | None = None
    access: dict[str, Any] | None = None
    specs: dict[str, Any] | None = None
    price_multiplier: float | None = None


class ProviderIn(BaseModel):
    key: str = Field(min_length=1, max_length=32)
    name: str = Field(min_length=1, max_length=64)
    base_url: str = ""
    # None = 不改动已有的 Key（前端编辑时留空就是「不修改」）
    api_key: str | None = None
    protocol: str = "ark"
    enabled: bool = True
    sort_order: int | None = None
    # auto / on / off；None = 不改动已有取值
    mock_mode: str | None = None


class TextDraftIn(BaseModel):
    mode: Literal["write", "translate"] = "write"
    instruction: str = Field(default="", max_length=4000)
    source: str = Field(default="", max_length=20000)
    model_str: str | None = Field(default=None, max_length=256)


class PromptPolishIn(BaseModel):
    """把大白话描述解析成专业提示词。"""

    text: str = Field(min_length=1, max_length=4000)
    # 可选：已有优化结果再次精修时，用原始版本作为输入，避免修饰词反复叠加。
    source_prompt: str | None = Field(default=None, max_length=4000)
    scene: str = "image"  # image | video | music
    model_str: str | None = None
    target_model: str | None = Field(default=None, max_length=256)
    workflow_id: str | None = Field(default=None, max_length=36)
    duration: float | None = Field(default=None, gt=0, le=120)
    input_mode: Literal["t2va", "i2va", "fl2va", "l2va", "ref2va"] | None = None


class SettingsIn(BaseModel):
    updates: dict[str, Any] = Field(default_factory=dict)


class ComfyInstanceIn(BaseModel):
    name: str = Field(min_length=1, max_length=128)
    scope: Literal["local", "lan", "remote"] = "local"
    base_url: str = Field(default="", max_length=1024)
    enabled: bool = True
    tags: list[str] = Field(default_factory=list, max_length=32)


class ComfyWorkflowIn(BaseModel):
    name: str = Field(min_length=1, max_length=128)
    project_id: str | None = None
    workflow_json: dict[str, Any]
    field_map: dict[str, Any] = Field(default_factory=dict)
    output_node_id: str | None = Field(default=None, max_length=64)
    output_type: Literal["image", "video"] | None = None


class ComfyWorkflowImportIn(BaseModel):
    instance_id: str = Field(min_length=1, max_length=36)
    path: str = Field(min_length=1, max_length=2048)


class ComfyWorkflowPatch(BaseModel):
    character_reference_mode: Literal["bust", "sheet"] | None = None
    prompt_optimizer: Literal["text_api", "local_vision", "workbench"] | None = None
    # 11-24：映射字段的固定值（设置页「采样步数」）。值为 null = 清掉固定值、回到工作流自带的默认。
    # 目前只开放 steps；写进 field_map[key]["value"]，出片时 _field_values 会用它覆盖工作流默认。
    fixed_values: dict[str, int | None] | None = None


class ComfyAgentHeartbeatIn(BaseModel):
    agent_id: str = Field(min_length=1, max_length=128)
    instances: list[dict[str, Any]] = Field(default_factory=list, max_length=64)


class ComfyAgentClaimIn(BaseModel):
    agent_id: str = Field(min_length=1, max_length=128)
    instance_ids: list[str] = Field(default_factory=list, max_length=64)


class ComfyAgentFailIn(BaseModel):
    error: str = Field(min_length=1, max_length=4000)


class CmsContentIn(BaseModel):
    outlet_key: str
    title: str = Field(min_length=1, max_length=128)
    subtitle: str | None = None
    image_url: str | None = None
    prompt: str | None = None
    style_key: str | None = None
    icon: str | None = None
    tags: list[str] = Field(default_factory=list)
    payload: dict[str, Any] = Field(default_factory=dict)
    sort_order: int = 100
    enabled: bool = True
    is_recommended: bool = False
