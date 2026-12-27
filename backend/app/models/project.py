"""短剧项目域。

对齐参考实现：项目带 type=comic_v3，核心参数全塞在 config_json 里
（style_id / resolution / asset_model / video_model / aspect_ratio / …），
列表接口额外聚合一个 comic_card（剧集数、已就绪资产、进度百分比）。

流程：剧本分析 → 资产提取 → 视频生成
"""

from datetime import datetime

from sqlalchemy import JSON, Boolean, DateTime, Float, Integer, String, Text
from sqlalchemy.orm import Mapped, mapped_column

from app.models.base import Base, Timestamped, UUIDPk

# 项目类型（题材）。来自「向导视界 AI 漫剧工具包」的六套模板，2026-10-08 用户拍板用方案 A：
# 直接扩本常量，不另起 config_json.genre。
PROJECT_TYPES = [
    "lishi_gudai",       # 历史古代剧
    "chuantong_xuanhuan",  # 传统玄幻剧
    "shenmo_xiuxian",    # 神魔修仙剧
    "dushi_yanqing",     # 都市言情剧
    "nongcun_xiangtu",   # 农村乡土剧
    "guzhuang_chuanyue",  # 古装穿越剧
    "kehuan_feitu",      # 科幻废土剧
]
PROJECT_TYPE_LABELS = {
    "lishi_gudai": "历史古代剧",
    "chuantong_xuanhuan": "传统玄幻剧",
    "shenmo_xiuxian": "神魔修仙剧",
    "dushi_yanqing": "都市言情剧",
    "nongcun_xiangtu": "农村乡土剧",
    "guzhuang_chuanyue": "古装穿越剧",
    "kehuan_feitu": "科幻废土剧",
}
# 历史值：老项目的 type 还是它。保留兼容，不做数据迁移，新建项目一律从 PROJECT_TYPES 选。
LEGACY_PROJECT_TYPES = ["comic_v3"]


class ProjectType(Base, Timestamped):
    """题材（项目类型）。内置六种启动时灌库，后台可继续新增，前端按库里的启用项出下拉。"""

    __tablename__ = "project_types"

    # 与 projects.type 同口径：小写字母开头，允许数字/下划线，最长 32。
    key: Mapped[str] = mapped_column(String(32), primary_key=True)
    label: Mapped[str] = mapped_column(String(64))
    sort_order: Mapped[int] = mapped_column(Integer, default=0)
    enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    builtin: Mapped[bool] = mapped_column(Boolean, default=False)


# 制作风格：元素提取阶段两套都要（用户 2026-10-08 明确）
PROJECT_STYLES = ["3d", "realistic"]
PROJECT_STYLE_LABELS = {"3d": "3D 动漫", "realistic": "仿真人"}

# 提示词模板覆盖的阶段（对齐工具包的三个模板类别）
PROMPT_STAGES = ["script", "assets", "storyboard"]
PROMPT_STAGE_LABELS = {
    "script": "小说改剧本",
    "assets": "元素提取",
    "storyboard": "剧本改分镜",
}
PROMPT_DURATIONS = [10, 15]
PROJECT_STATUS = ["active", "archived", "deleted"]

# 工作台三个阶段（前端顶部标签）
STEPS = ["script", "assets", "video"]

# 资产种类
ASSET_KINDS = ["character", "scene", "prop"]
ASSET_KIND_LABELS = {"character": "角色", "scene": "场景", "prop": "道具"}


class Project(Base, UUIDPk, Timestamped):
    __tablename__ = "projects"

    user_id: Mapped[str] = mapped_column(String(36), index=True)
    # 32：题材值最长的 chuantong_xuanhuan 有 18 字符，16 会直接报 value too long
    type: Mapped[str] = mapped_column(String(32), default="comic_v3")
    # 制作风格与分镜档位：提示词模板按 (type, prod_style, stage, shot_tier) 选。
    # prod_style 取值见 PROJECT_STYLES，shot_tier 取值见 PROMPT_DURATIONS。
    prod_style: Mapped[str] = mapped_column(String(16), default="3d")
    shot_tier: Mapped[int] = mapped_column(Integer, default=10)
    title: Mapped[str] = mapped_column(String(128), default="未命名项目")
    description: Mapped[str | None] = mapped_column(Text, default=None)
    status: Mapped[str] = mapped_column(String(16), default="active", index=True)
    # 见 README：风格/分辨率/模型/画幅/题材/资产质量/各阶段锁定状态
    config_json: Mapped[dict] = mapped_column(JSON, default=dict)
    cover_url: Mapped[str | None] = mapped_column(String(1024), default=None)


class ProjectScript(Base, UUIDPk, Timestamped):
    """剧本分析阶段的产物：摘要 + 人物小传 + 分集。"""

    __tablename__ = "project_scripts"

    project_id: Mapped[str] = mapped_column(String(36), index=True)
    # summary / episodes
    kind: Mapped[str] = mapped_column(String(16), default="summary")
    # 原文
    raw_text: Mapped[str | None] = mapped_column(Text, default=None)
    # 结构化结果：剧本摘要字段 / 人物小传列表
    content_json: Mapped[dict] = mapped_column(JSON, default=dict)
    # 生成它的任务
    run_id: Mapped[str | None] = mapped_column(String(36), default=None)
    locked: Mapped[bool] = mapped_column(Boolean, default=False)


class ProjectEpisode(Base, UUIDPk, Timestamped):
    __tablename__ = "project_episodes"

    project_id: Mapped[str] = mapped_column(String(36), index=True)
    index: Mapped[int] = mapped_column(Integer, default=1)
    title: Mapped[str] = mapped_column(String(128), default="")
    synopsis: Mapped[str | None] = mapped_column(Text, default=None)
    script_text: Mapped[str | None] = mapped_column(Text, default=None)
    # 生成状态
    status: Mapped[str] = mapped_column(String(16), default="pending", index=True)


class ProjectAsset(Base, UUIDPk, Timestamped):
    """资产提取阶段的产物：角色 / 场景 / 道具。"""

    __tablename__ = "project_assets"

    project_id: Mapped[str] = mapped_column(String(36), index=True)
    # character / scene / prop
    kind: Mapped[str] = mapped_column(String(16), default="character", index=True)
    name: Mapped[str] = mapped_column(String(64), default="")
    # 外观描述（喂给生图模型）
    description: Mapped[str | None] = mapped_column(Text, default=None)
    # pending / generating / ready / failed
    status: Mapped[str] = mapped_column(String(16), default="pending", index=True)
    image_url: Mapped[str | None] = mapped_column(String(1024), default=None)
    # 三视图等参考图
    ref_urls: Mapped[list | None] = mapped_column(JSON, default=None)
    # 关联到素材中心的 Asset
    asset_id: Mapped[str | None] = mapped_column(String(36), default=None)
    # 该资产出场的剧集
    episode_indexes: Mapped[list | None] = mapped_column(JSON, default=None)
    # 11-25 P7-A：剧本里对它的其他叫法（店主、周老板），写稿和绑参考图时一起认
    aliases: Mapped[list | None] = mapped_column(JSON, default=None)
    # 11-27：多套形象 [{id, url, label, source, at}]；image_url 永远是当前那套（见 services/asset_looks.py）
    looks: Mapped[list | None] = mapped_column(JSON, default=None)
    # 11-28：形象规划 [{id, label, desc, from_episode, look_id}]：剧情里年龄 / 长期换装的几套，各出一张图（look_id 绑到 looks 里那套），
    # 片段按所在集自动选（services/clip_looks.py）；desc 只写这一套和主描述不同的部分
    look_plans: Mapped[list | None] = mapped_column(JSON, default=None)
    prompt: Mapped[str | None] = mapped_column(Text, default=None)
    image_prompt_override: Mapped[str | None] = mapped_column(Text, default=None)
    sort_order: Mapped[int] = mapped_column(Integer, default=0)

    # --- 配音（角色/旁白才有；场景、道具一般用不上）---
    # 待合成的台词/音色说明
    audio_text: Mapped[str | None] = mapped_column(Text, default=None)
    # 音色 key，见 model_catalog 的 voice 列表
    voice_key: Mapped[str | None] = mapped_column(String(32), default=None)
    # 音色从哪来的：ai（AI 推荐）/ manual（自己挑的）。
    # 详情面板要拿它显示「AI推荐」小标，也让「清除」之后知道该不该留痕。
    voice_source: Mapped[str | None] = mapped_column(String(16), default=None)
    # pending / generating / ready / failed，与图片状态各管各的
    audio_status: Mapped[str] = mapped_column(String(16), default="pending")
    audio_url: Mapped[str | None] = mapped_column(String(1024), default=None)
    audio_seconds: Mapped[float | None] = mapped_column(Float, default=None)
    audio_asset_id: Mapped[str | None] = mapped_column(String(36), default=None)


class ProjectFragment(Base, UUIDPk, Timestamped):
    """视频生成阶段：一集切成若干**分镜**（一镜一任务）。

    一个分镜 = 一条可独立重出的视频，也承载这一镜的「台本」：
    类型 + 正文（剧本原文）+ 两条提示词（首帧图 / 视频）。
    若干分镜按 `clip_index` 合成一个**片段**（见 ProjectClip）——
    分镜是出片单位，片段是编排 / 播放 / 提示词单位。
    """

    __tablename__ = "project_fragments"

    project_id: Mapped[str] = mapped_column(String(36), index=True)
    episode_id: Mapped[str] = mapped_column(String(36), index=True)
    index: Mapped[int] = mapped_column(Integer, default=1)
    # 所属「片段」号：同一个 episode 里 clip_index 相同的几个分镜，合成一个片段。
    # 默认一镜一片段（clip_index == index）；用户勾选多个分镜合并后，它们共用一个号。
    # 出片逻辑不受影响（仍逐镜出片），片段只是编排单位 + 播放单位。
    clip_index: Mapped[int] = mapped_column(Integer, default=1, index=True)
    # 所属片段行的 id（见 ProjectClip）。clip_index 是编排用的**号**，这里是**真外键**；
    # 每次增删分镜 / 合并 / 拆分后由 _sync_episode_clips 对账，两者始终指向同一个片段。
    clip_id: Mapped[str | None] = mapped_column(String(36), default=None, index=True)
    # 镜号（"镜头1"），与 index 不一定一致 —— 分镜脚本里可能跳号
    shot_no: Mapped[str | None] = mapped_column(String(32), default=None)
    # 「连续机位组号」：同场景、同机位、能无缝接着演的相邻分镜共用同一个值。
    # 一键生成按它装箱（同组 + 累计 ≤12s 合成一段，见 comic.auto_group_episode_clips）；
    # 空 / None = 模型没给分组，退回「一镜一段」，不影响老行。
    continuity_key: Mapped[str | None] = mapped_column(String(32), default=None)
    # 画面描述（clips 脚本）—— 老字段，语义上是「视频提示词」，新代码请用 video_prompt
    prompt: Mapped[str | None] = mapped_column(Text, default=None)
    # 每镜**两条**提示词（对齐源项目 E:\manju\漫剧演示_雨夜镇魂 的口径）：
    # frame_prompt 喂图模型出首帧，video_prompt 喂视频模型出片。
    # 以前只有一条 prompt 同时喂两边 —— 图模型要的是「静态画面」，视频模型要的是
    # 「动作 + 运镜」，两者混在一起必然有一边吃亏。
    frame_prompt: Mapped[str | None] = mapped_column(Text, default=None)
    video_prompt: Mapped[str | None] = mapped_column(Text, default=None)
    prompt_edited: Mapped[bool] = mapped_column(Boolean, default=False, server_default="0")
    duration_sec: Mapped[float] = mapped_column(Float, default=4.0)
    # 首帧图
    first_frame_url: Mapped[str | None] = mapped_column(String(1024), default=None)
    # manual = 用户主动生成的新构图；auto = 出片时自动接上一段尾帧；
    # none = 用户明确不继承上一段，让模型按本段重新起画面。
    first_frame_origin: Mapped[str] = mapped_column(
        String(16), default="auto", nullable=False
    )
    video_url: Mapped[str | None] = mapped_column(String(1024), default=None)
    quality_review: Mapped[dict | None] = mapped_column(JSON, default=None)
    # 出片时上游回传的最后一帧，给下一镜当参考图（末帧接力）
    last_frame_url: Mapped[str | None] = mapped_column(String(1024), default=None)
    status: Mapped[str] = mapped_column(String(16), default="pending", index=True)
    task_id: Mapped[str | None] = mapped_column(String(36), default=None, index=True)
    attempts: Mapped[int] = mapped_column(Integer, default=0)

    # --- 台本：一镜只留「类型 + 正文 + 时长」---
    # 对齐 aimetis /manual 的口径（见 HANDOFF 本批 24）：正文是**可以整段粘贴/复制的
    # 剧本原文**，说话人写在正文里（`林一（推眼镜）：…` / `旁白（VO）：…`）；
    # 两条提示词由它派生，配音也由它抽台词（services/dialogue.py）。
    kind: Mapped[str | None] = mapped_column(String(16), default=None)
    body: Mapped[str | None] = mapped_column(Text, default=None)

    # --- 老台本字段：一镜 9 个分开填的那套，已不再读写 ---
    # 留着只为不丢老数据（启动时由 main.py 的 SCHEMA_PATCHES 合并进 body）。
    # 新代码一律别碰它们，判定资产 / 抽台词 / 优化提示词都只看 kind + body + 两条提示词。
    dialogue: Mapped[str | None] = mapped_column(Text, default=None)
    # 运镜手法
    camera: Mapped[str | None] = mapped_column(String(128), default=None)
    # 空间站位
    blocking: Mapped[str | None] = mapped_column(Text, default=None)
    # 角色状态
    character_state: Mapped[str | None] = mapped_column(Text, default=None)
    # 画面内容
    screen_content: Mapped[str | None] = mapped_column(Text, default=None)
    # 表演流程
    performance: Mapped[str | None] = mapped_column(Text, default=None)
    # 声音设计
    sound: Mapped[str | None] = mapped_column(Text, default=None)

    # --- 本片段的配音 ---
    voice_key: Mapped[str | None] = mapped_column(String(32), default=None)
    audio_status: Mapped[str] = mapped_column(String(16), default="pending")
    audio_url: Mapped[str | None] = mapped_column(String(1024), default=None)
    audio_seconds: Mapped[float | None] = mapped_column(Float, default=None)

    # --- 出片参考素材（上游 Seedance 2.x 的「全能参考」）---
    # 图片参考以前只能靠画面描述里的 @资产名 隐式带出（见 comic.py 的 _expand_asset_refs），
    # 这里让用户能对单独一镜再显式挂几张图 / 一段运镜参考视频 / 一段参考音频。
    # 存的是项目内相对路径（与 first_frame_url 同一套），出片时再转绝对 URL。
    ref_image_urls: Mapped[list | None] = mapped_column(JSON, default=None)
    ref_video_urls: Mapped[list | None] = mapped_column(JSON, default=None)
    ref_audio_urls: Mapped[list | None] = mapped_column(JSON, default=None)
    # 12-24：跨镜头角色参考的显式选择（人物一致性）——用户为这一镜明确指定要用哪些角色资产的定妆图，
    # 持久化后不随重新生成丢失，覆盖本镜的自动文字匹配（_clip_asset_images_named / _h3_reference_assets
    # 里按本镜文字猜哪个角色该出现的那一套）；只管「人物」，场景/道具仍按旧逻辑自动判定。
    # None=未设置，完全按旧逻辑走（向下兼容，老项目/老分镜不受影响）；[] 会被存储层规整为 None（同
    # ref_image_urls 的惯例，见 api/projects.py 的 _apply_fragment_fields）。
    character_asset_ids: Mapped[list | None] = mapped_column(JSON, default=None)


class ProjectClipVersion(Base, UUIDPk, Timestamped):
    """片段提示词或片段成片的历史版本。

    片段描述（`clip.prompt`）重新生成或手改时是**就地覆盖**；覆盖前把旧稿存进本表，
    于是「重新生成提示词」不再等于「上一版没了」。

    多镜片段的成片也挂在 `ProjectClip` 上，重出时同样就地覆盖。成片快照也存本表，
    用 `video_url` 是否为空区分：空 = 提示词文档，非空 = 片段成片。

    和 `ProjectFragmentVersion` 的分工：那张存**单镜**成片，这张存片段文稿或
    **片段级**成片。照本文件既有范式：只用字符串外键列，不建 relationship。
    """

    __tablename__ = "project_clip_versions"

    clip_id: Mapped[str] = mapped_column(String(36), index=True)
    project_id: Mapped[str] = mapped_column(String(36), index=True)
    title: Mapped[str | None] = mapped_column(String(128), default=None)
    prompt: Mapped[str | None] = mapped_column(Text, default=None)
    referenced_asset_ids: Mapped[list | None] = mapped_column(JSON, default=None)
    # 片段级成片快照；提示词历史行保持 NULL
    video_url: Mapped[str | None] = mapped_column(Text, default=None)
    last_frame_url: Mapped[str | None] = mapped_column(String(1024), default=None)


class ProjectClip(Base, UUIDPk, Timestamped):
    """片段：视频提示词的载体（对齐参考站 aimetis 的 clip）。

    参考站是**两级**：分镜（segment，只有类型 + 正文 + 时长）→ 片段（clip，N 个镜头）。
    提示词下沉到**片段级**：一个片段一份文档 = markdown + shots[] + base_settings，
    喂给视频模型的就是这份文档（【基础设定】+【片段时间轴】+【执行约束】三段）。

    我们原来只有分镜一层（靠 clip_index 分组当片段），提示词还留在**单镜**上。
    本表把缺的那一层补上。分工：

    | 表 | 角色 |
    | --- | --- |
    | `project_fragments` | 分镜 = **出片单位**（每镜各自生成、各自有成片 / 配音） |
    | `project_clips` | 片段 = **编排 + 提示词单位**（播放单位、导出单位） |

    两个 id 都由 `_sync_episode_clips` 对账：分镜的 `clip_index` 是分组号，
    `clip_id` 指向本表真行；合并 / 拆分 / 增删分镜之后跑一遍就一致了。

    照本文件既有范式：只用字符串外键列，不建 relationship、不配 cascade。
    """

    __tablename__ = "project_clips"

    project_id: Mapped[str] = mapped_column(String(36), index=True)
    episode_id: Mapped[str] = mapped_column(String(36), index=True)
    # 片段号（同集内从 1 开始），与成员分镜的 clip_index 同值
    index: Mapped[int] = mapped_column(Integer, default=1, index=True)
    title: Mapped[str] = mapped_column(String(128), default="")
    # 总时长 = 成员分镜时长之和（对账时重算，不手填）
    duration_sec: Mapped[float] = mapped_column(Float, default=0.0)
    # 渲染好的提示词文档（markdown）：【基础设定】+【片段时间轴】+【执行约束】
    prompt: Mapped[str | None] = mapped_column(Text, default=None)
    prompt_edited: Mapped[bool] = mapped_column(Boolean, default=False, server_default="0")
    # 提示词过期：合并 / 拆分 / 增删分镜后成员变了，旧提示词还按旧成员写（实测合并后片段 01
    # 是 7 秒两镜，提示词却只写了 1 镜、5 秒）。由 _sync_episode_clips 置位，重新生成或手改提示词时清掉。
    prompt_stale: Mapped[bool] = mapped_column(Boolean, default=False, server_default="0")
    # 结构化镜头数组（shot_number/start_sec/…/speech/sound），前端拿它渲染时间轴
    shots: Mapped[list | None] = mapped_column(JSON, default=None)
    # 【基础设定】：props / scenes / characters / visual_focus / audio_overview / visual_style_and_genre
    base_settings: Mapped[dict | None] = mapped_column(JSON, default=None)
    # 氛围与画质：style_core / visual_tone / image_texture
    atmosphere_and_image_quality: Mapped[dict | None] = mapped_column(JSON, default=None)
    # 本片段引用到的资产 id（分镜正文里的 @资产 / 资产名比对结果）
    referenced_asset_ids: Mapped[list | None] = mapped_column(JSON, default=None)
    # 11-28：本片段给角色单独指定的形象 {asset_id: {"look": look_id, "url": 图}}；没指定的用当前形象（services/clip_looks.py）
    asset_looks: Mapped[dict | None] = mapped_column(JSON, default=None)
    # 重出提示词时 +1；老版本目前不留档（历史版本表只存渲染产物，见 ProjectFragmentVersion）
    version: Mapped[int] = mapped_column(Integer, default=1)
    is_current: Mapped[bool] = mapped_column(Boolean, default=True)
    status: Mapped[str] = mapped_column(String(16), default="pending", index=True)

    # ---- 片段级成片（2026-10-10 用户拍板：一个片段 = 一次生成 = 一条视频）----
    # 出片单元从「镜」上收到「片段」：整个片段提交一次视频任务，合成结果落在这里。
    # 上游单次上限 12 秒，所以合并时就会拦住超过 12s 的片段（见 api/projects.merge_clips）。
    video_url: Mapped[str | None] = mapped_column(Text, default=None)
    quality_review: Mapped[dict | None] = mapped_column(JSON, default=None)
    # pending / rendering / ready / failed
    video_status: Mapped[str] = mapped_column(
        String(16), default="pending", index=True
    )
    # 这一片段成片的最后一帧（本地 /static 路径），给下一片段接戏当参考图。
    # 上游不一定回末帧（Agnes 只回 video_url），所以统一从落地成片里抽。
    last_frame_url: Mapped[str | None] = mapped_column(String(1024), default=None)


class ProjectFragmentVersion(Base, UUIDPk, Timestamped):
    """片段的历史成片快照（版本历史）。

    片段本身只有单个 video_url / first_frame_url，重出是**就地覆盖**；
    覆盖之前先把旧的存进本表，于是「重新出片」不再等于「上一版没了」。
    只存渲染产物，不存台本 —— 台本改了必然要重出，版本只回答「当时出的是什么片」。

    照本文件既有范式：只用字符串外键列，不建 relationship、不配 cascade，
    查询和清理都在应用层手写。
    """

    __tablename__ = "project_fragment_versions"

    fragment_id: Mapped[str] = mapped_column(String(36), index=True)
    video_url: Mapped[str | None] = mapped_column(String(1024), default=None)
    first_frame_url: Mapped[str | None] = mapped_column(String(1024), default=None)
    last_frame_url: Mapped[str | None] = mapped_column(String(1024), default=None)


class PromptTemplate(Base, UUIDPk, Timestamped):
    """提示词模板（admin 可配）。

    索引键是「题材 + 风格 + 阶段 [+ 时长] [+ 资产种类]」的多维组合，
    因为参考材料（向导视界 AI 漫剧工具包）就是按这个矩阵组织的：
    六个题材各一套；元素提取阶段分 3D 动漫 / 仿真人 两套；
    剧本改分镜阶段分 10 秒 / 15 秒 两套。

    **全局配置**，不带 user_id —— 所有用户共用同一批模板。
    `scope` 只在 stage="assets" 时有值（character / scene / prop）；
    `duration` 只在 stage="storyboard" 时有值（10 / 15）。
    正文存 markdown，管理员直接编辑；生成时按项目 type + 风格取模板。
    """

    __tablename__ = "prompt_templates"

    project_type: Mapped[str] = mapped_column(String(32), index=True)
    style: Mapped[str] = mapped_column(String(16), default="3d", index=True)
    stage: Mapped[str] = mapped_column(String(16), index=True)
    duration: Mapped[int | None] = mapped_column(Integer, default=None)
    scope: Mapped[str | None] = mapped_column(String(16), default=None)
    title: Mapped[str] = mapped_column(String(128), default="")
    body: Mapped[str] = mapped_column(Text, default="")
    enabled: Mapped[bool] = mapped_column(Boolean, default=True, index=True)
    note: Mapped[str | None] = mapped_column(Text, default=None)

    # 内置提示词的代码版本与基线哈希。用于启动时安全同步官方正文，
    # customized=True 的行表示后台手工改过，代码更新不覆盖。
    builtin_revision: Mapped[str | None] = mapped_column(String(32), default=None)
    builtin_hash: Mapped[str | None] = mapped_column(String(32), default=None)
    builtin_customized: Mapped[bool] = mapped_column(Boolean, default=False)


class QaRuleCandidate(Base, UUIDPk, Timestamped):
    """质检高频问题的候选规则池（跨项目聚合，人工采纳后才进系统提示词）。

    出片质检不过时，问题文本会按「题材 + 阶段」聚合到这里并累计命中次数。
    管理员在后台确认后才写进对应题材的内置提示词 —— 不让一次模型抽风直接污染全局。
    """

    __tablename__ = "qa_rule_candidates"

    project_type: Mapped[str] = mapped_column(String(32), index=True)
    stage: Mapped[str] = mapped_column(String(16), default="clip", index=True)
    # 规则原文（归一化后去重，展示与采纳都用这一份）
    rule_text: Mapped[str] = mapped_column(Text, default="")
    # 归一化文本，用来判「同一条问题又出现了」
    norm_key: Mapped[str] = mapped_column(String(200), index=True)
    # issue = 质检打回的问题（规避）；good = 用户标记满意的有效做法（沿用）
    kind: Mapped[str] = mapped_column(String(16), default="issue", index=True)
    hits: Mapped[int] = mapped_column(Integer, default=1)
    # 来源项目 id（最多留 20 个，够看清影响面就行）
    project_ids: Mapped[list] = mapped_column(JSON, default=list)
    # pending / adopted / dismissed
    status: Mapped[str] = mapped_column(String(16), default="pending", index=True)
    # 采纳时追加进模板的那段原文，撤销时按它精确回退
    adopted_text: Mapped[str | None] = mapped_column(Text, default=None)
    adopted_at: Mapped[datetime | None] = mapped_column(
        DateTime(timezone=True), default=None
    )
