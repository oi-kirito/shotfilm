"""全局配置。

设计要点（对齐参考实现）：
1. `.env` 只做首次导入；运行时真正生效的是「数据库 overlay」——管理后台改的
   模型 / 渠道 / 站点参数存 DB，`get_settings()` 用 model_copy 叠加到 env 之上。
   所以改配置不必重启、不必改文件。
2. 全部走 pydantic-settings，字段名大写即环境变量名。
3. **面向 Linux 部署**：所有路径用 pathlib / posix 语义，不出现反斜杠；
   外部二进制（ffmpeg）走 PATH 查找；多进程部署靠 DB 原子领取保证任务不重复执行。
"""

import os
import re
import shutil
import secrets
from functools import lru_cache
from pathlib import Path

from pydantic_settings import BaseSettings, SettingsConfigDict

BACKEND_DIR = Path(__file__).resolve().parent.parent
_PROJECT_DIR = BACKEND_DIR.parent
_ENV_FILE = BACKEND_DIR / ".env"


@lru_cache(maxsize=8)
def resolve_binary(configured: str) -> str:
    """解析外部可执行文件。

    顺序：配置值是存在的绝对/相对路径 → PATH 里查找 → 原样返回（调用方自行降级）。
    这样同一份代码在 Windows 开发机（.env 里写 ffmpeg.exe 全路径）和
    Linux 容器（apt 装的 /usr/bin/ffmpeg）上都能跑。
    """
    if not configured:
        return configured
    p = Path(configured)
    if p.is_file():
        return str(p)
    return shutil.which(configured) or configured


def resolve_codex_binary(configured: str) -> Path | None:
    """桌面版更新会移除旧版目录。只在原安装目录内查找替代版本，不从 PATH 启动程序。"""
    binary = Path(configured)
    if not binary.is_absolute():
        return None
    if binary.is_file():
        return binary
    local = os.environ.get("LOCALAPPDATA")
    if not local or binary.name.lower() != "codex.exe":
        return None
    root = Path(local) / "OpenAI" / "Codex" / "bin"
    if binary.parent.parent != root or not re.fullmatch(r"[0-9a-f]{16}", binary.parent.name):
        return None
    return installed_codex_binary(root)


def installed_codex_binary(root: Path) -> Path | None:
    versions = (
        path for path in root.glob("*/codex.exe")
        if re.fullmatch(r"[0-9a-f]{16}", path.parent.name) and path.is_file()
        and path.resolve().parent.parent == root.resolve()
    )
    return max(versions, key=lambda path: path.stat().st_mtime_ns, default=None)


class Settings(BaseSettings):
    model_config = SettingsConfigDict(
        env_file=str(_ENV_FILE) if _ENV_FILE.is_file() else ".env",
        env_file_encoding="utf-8",
        extra="ignore",
    )

    # ---------------------------------------------------------------- 基础
    app_name: str = "ShotFilm"
    app_version: str = "0.1.0"
    debug: bool = True
    sql_echo: bool = False
    # 前端展示用；改品牌只改这一处
    brand_name: str = "ShotFilm"
    brand_name_cn: str = "镜造"
    brand_slogan: str = "让灵感，自然发生"
    # 桌面安装包使用内置服务与 SQLite；网页/容器部署保持 PostgreSQL。
    desktop_mode: bool = False

    secret_key: str = secrets.token_hex(32)
    access_token_expire_minutes: int = 60 * 24 * 7   # 7 天

    # ---------------------------------------------------------------- 数据层
    database_url: str = "sqlite+aiosqlite:///./shotfilm.db"
    db_pool_size: int = 5
    db_max_overflow: int = 5
    db_pool_recycle_sec: int = 1800
    # Redis 只用于缓存与限流；**连不上必须能降级**，不能因为没装 Redis 就起不来
    redis_url: str = "redis://127.0.0.1:16379/0"
    redis_required: bool = False

    # ---------------------------------------------------------------- 上游：火山方舟
    ark_api_key: str = ""
    ark_base_url: str = "https://ark.cn-beijing.volces.com/api/v3"
    # 演示模式（本地 mock 占位素材）。默认关：没配 Key 时直接报「没有可用的模型」，
    # 不再悄悄出带斜条纹的占位图 / 占位配音还显示成功。要演示时在 .env 写 ARK_MOCK=true
    ark_mock: bool = False
    ark_timeout_connect: float = 30.0
    ark_timeout_read: float = 300.0

    codex_image_bin: str = ""
    codex_image_token: str = ""
    codex_text_model: str = ""
    codex_text_reasoning_effort: str = ""
    codex_text_service_tier: str = ""

    # 各场景默认模型（可被后台 overlay 覆盖）
    model_text: str = "doubao-seed-1-6-250615"
    model_image: str = "doubao-seedream-3-0-t2i-250415"
    model_video: str = "doubao-seedance-1-0-pro-250528"

    # 生成默认参数
    image_default_size: str = "2K"
    image_default_ratio: str = "1:1"
    image_default_count: int = 1
    video_default_resolution: str = "720p"
    video_default_ratio: str = "16:9"
    video_default_duration: int = 4
    video_duration_min: int = 4
    video_duration_max: int = 30
    video_poll_interval: float = 8.0
    video_poll_timeout: float = 1800.0

    # ---------------------------------------------------------------- 积分
    # 1 积分 ≈ 多少钱（仅用于后台成本核算展示）
    credit_price_cny: float = 1.0
    # 新用户注册赠送
    signup_grant_credits: float = 100.0
    # 赠送积分有效期（天）
    signup_grant_expire_days: int = 7
    # 各能力单价（积分）：text 按 1k token，image 按张，video 按秒
    price_text_per_1k: float = 0.01
    price_image_per_shot: float = 1.0
    price_video_per_second: float = 11.5
    # 预估时乘的缓冲系数
    quote_buffer: float = 1.0
    # 开启后才会真正扣费；关闭时全部生成免费（便于开发）
    credits_enabled: bool = True

    # ---------------------------------------------------------------- 任务平台
    gemini_web_concurrency: int = 2
    gemini_desktop_port: int = 0
    gemini_desktop_token: str = ""
    task_runtime_max_concurrency: int = 4        # 全站槽位
    task_user_max_concurrency: int = 4           # 单用户槽位
    task_poll_max_concurrency: int = 20          # Selector 每轮并发
    task_recover_grace_sec: int = 30             # 孤儿回收宽限
    task_orphan_check_sec: int = 30
    task_tick_stale_sec: int = 60                # 看门狗
    task_watchdog_interval_sec: float = 5.0
    # 任务租约时长（超过这个时间没心跳就判为孤儿，回收重排）
    # handler.run() 期间会每 lease/3 秒续一次租（见 runtime._renew_lease），所以
    # 它不再需要「大于最长单次执行」—— 只决定进程真挂了多久才被回收。
    # 15 分钟太长了：重启/挂掉后那条任务要干等整段租约才重排，用户看到的就是卡死。
    task_lease_sec: int = 180

    # ---- 部署相关（多进程安全）----
    # 本进程是否运行「调度 / 执行 / 轮询」三件套。
    #   单机单进程：true（默认，开箱即用）
    #   多副本：web 进程设 false，另起一个 `python -m app.worker` 设 true
    # 即使误开多个，DB 层的 FOR UPDATE SKIP LOCKED 也保证同一任务只被领取一次。
    task_runtime_enabled: bool = True
    # 运行实例名，空则自动用 hostname:pid，便于后台看「任务被哪个进程领取」
    task_runtime_name: str = ""
    # 看门狗 / 孤儿回收 / 过期租约清理 —— 全站唯一的活，靠 advisory lock 选举
    task_maintenance_enabled: bool = True

    # ---------------------------------------------------------------- 存储
    # 生成物先落本地，FFmpeg 只读本地；开启 OSS 后异步上传回填公网 URL
    # 相对路径以 backend/ 为基准，容器里挂卷即可（/app/static）
    static_dir: str = str(BACKEND_DIR / "static")
    public_base_url: str = "http://127.0.0.1:8000"
    voice_sample_public_base_url: str = ""
    # 留空走 PATH 查找（Linux 装好 ffmpeg 即用）；Windows 开发机在 .env 里覆盖成全路径
    ffmpeg_path: str = "ffmpeg"
    ffprobe_path: str = "ffprobe"
    # 上传体积上限（MB）
    upload_max_mb: int = 50
    # 在线案例：索引和媒体可放 R2；未上传时回退到本机案例包目录。
    project_case_catalog_url: str = ""
    project_case_dir: str = str(_PROJECT_DIR / "output" / "cases")

    # ---------------------------------------------------------------- 前端托管
    # 生产/单容器：由后端直接托管前端构建产物，省掉一个 nginx
    serve_frontend: bool = True
    frontend_dist: str = str(_PROJECT_DIR / "frontend" / "dist")
    # 后台管理端产物（独立 SPA，挂在 /admin）
    serve_admin: bool = True
    admin_dist: str = str(_PROJECT_DIR / "admin" / "dist")

    # ---------------------------------------------------------------- 运行
    host: str = "0.0.0.0"
    port: int = 8000
    log_level: str = "INFO"

    # ---------------------------------------------------------------- 后台
    cors_origins: str = (
        "http://localhost:5173,http://127.0.0.1:5173,"
        "http://localhost:5174,http://127.0.0.1:5174,"
        "http://localhost:8100,http://127.0.0.1:8100"
        ",app://shotfilm,null"
    )
    # 逗号分隔；启动时把**已注册**的这些邮箱提权为 admin（不造号）
    admin_bootstrap_emails: str = ""
    # 桌面安装包首次启动创建的本地管理员。账号可以不使用邮箱格式。
    desktop_admin_email: str = "admin"
    # Electron 每次启动临时生成，仅随本机进程传递。
    desktop_session_token: str = ""
    # 本机 MCP 使用独立 API Key；桌面端首次启动自动生成并写入 mcp.json。
    mcp_api_key: str = ""
    mcp_user_email: str = ""

    @property
    def cors_origin_list(self) -> list[str]:
        return [o.strip() for o in self.cors_origins.split(",") if o.strip()]

    @property
    def admin_email_list(self) -> list[str]:
        return [e.strip().lower() for e in self.admin_bootstrap_emails.split(",") if e.strip()]

    @property
    def ffmpeg_bin(self) -> str:
        """已解析的 ffmpeg 路径：.env FFMPEG_PATH → PATH → imageio-ffmpeg 自带（见 services/media_tools.py）。"""
        try:
            from app.services import media_tools

            return media_tools.ffmpeg_bin(self.ffmpeg_path)
        except Exception:  # noqa: BLE001 —— 查找器出错时退回老办法
            return resolve_binary(self.ffmpeg_path)

    @property
    def ffprobe_bin(self) -> str:
        """ffprobe 路径；找不到时原样返回配置值。imageio-ffmpeg 不带 ffprobe，
        取时长 / 分辨率的地方先看 media_tools.ffprobe_exe()，没有就用 ffmpeg -i。"""
        try:
            from app.services import media_tools

            return media_tools.ffprobe_bin(self.ffprobe_path)
        except Exception:  # noqa: BLE001
            return resolve_binary(self.ffprobe_path)

    @property
    def runtime_name(self) -> str:
        """任务执行者标识，写进 TaskRun.worker_name 便于排查。"""
        if self.task_runtime_name:
            return self.task_runtime_name
        import os
        import socket

        return f"{socket.gethostname()}:{os.getpid()}"

    @property
    def is_production(self) -> bool:
        return not self.debug

    @property
    def is_sqlite(self) -> bool:
        return self.database_url.startswith("sqlite")


@lru_cache
def get_settings() -> Settings:
    """进程内单例。DB overlay 优先于 .env（后台改配置即时生效）。"""
    base = Settings()
    try:
        from app.services.model_settings import get_overlay_dict

        overlay = get_overlay_dict()
        if overlay:
            return base.model_copy(update=overlay)
    except Exception:  # noqa: BLE001 —— overlay 未就绪时静默回退到 env
        pass
    return base


def reload_settings() -> Settings:
    """后台保存配置后调用，清缓存让下次 get_settings() 重新叠加 overlay。"""
    get_settings.cache_clear()
    return get_settings()
