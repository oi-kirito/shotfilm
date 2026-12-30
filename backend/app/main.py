"""FastAPI 入口。

启动顺序（有依赖关系，不能换）：
    1. init_db()            建表
    2. _apply_schema_patches()  补列（没有 Alembic，新列只能这样加）
    3. refresh_overlay()    把后台配置读进内存缓存
    4. 种子数据             渠道 / 模型 / CMS 内容位
    5. bootstrap_admin()    提权管理员（只提权已存在的账号，不造号）
    6. recover_interrupted_tasks()  上次进程中断的任务：判失败可重试 / 云机出片继续轮询
    7. start_runtime()      拉起调度 / 执行 / 轮询三件套

生产部署见 deploy/README.md：
    单机        → uvicorn app.main:app --host 0.0.0.0 --port 8000
    多副本      → web 进程 TASK_RUNTIME_ENABLED=false + 单独跑 python -m app.worker
"""

import logging
import mimetypes
from contextlib import asynccontextmanager
from pathlib import Path

from fastapi import FastAPI, Request
from fastapi.encoders import jsonable_encoder
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import FileResponse, JSONResponse
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse
from fastapi.staticfiles import StaticFiles
from sqlalchemy import select, text
from starlette.exceptions import HTTPException as StarletteHTTPException

from app.api import api_router
from app.config import get_settings
from app.db import engine, init_db, session_scope
from app.models import User, UserApiKey
from app.security import hash_api_key
from app.services import cms_seed, model_settings, prompt_templates, providers
from app.services import cms_seed, model_settings, prompt_templates, providers, thumbs, video_previews
from app.services.canvas_runtime import start_canvas_runtime, stop_canvas_runtime
from app.services.desktop_defaults import ensure_desktop_agnes, ensure_desktop_codex, ensure_desktop_music
from app.services.desktop_gemini import ensure_provider as ensure_desktop_gemini
from app.services.model_catalog import ensure_ace_music, seed_defaults
from app.services.schema_health import apply_postgres_patches, check_schema_columns
from app.services.task_recovery import recover_interrupted_tasks
from app.services.validation_cn import chinese_validation_detail, legacy_detail
from app.services.tasks.runtime import runtime, start_runtime, stop_runtime

logger = logging.getLogger(__name__)

# Python 的部分 mimetypes 库仍不认识 WebP，SPA 兜底会把它当 text/plain 发。
mimetypes.add_type("image/webp", ".webp")
mimetypes.add_type("image/avif", ".avif")

# 建表之后新增的列，只允许 additive DDL（幂等，可反复执行）
SCHEMA_PATCHES: list[str] = [
    "ALTER TABLE task_runs ADD COLUMN IF NOT EXISTS worker_name VARCHAR(128)",
    "CREATE INDEX IF NOT EXISTS ix_task_runs_worker_name ON task_runs (worker_name)",
    # --- 漫剧工坊：项目级「制作风格」与「分镜档位」→ 提示词模板按这两维选（2026-10-08）---
    # prod_style: '3d' | 'realistic'；shot_tier: 10 | 15
    "ALTER TABLE projects ADD COLUMN IF NOT EXISTS prod_style VARCHAR(16) DEFAULT '3d'",
    "ALTER TABLE projects ADD COLUMN IF NOT EXISTS shot_tier INTEGER DEFAULT 10",
    # --- 漫剧工作台：资产配音 ---
    "ALTER TABLE project_assets ADD COLUMN IF NOT EXISTS audio_text TEXT",
    "ALTER TABLE project_assets ADD COLUMN IF NOT EXISTS image_prompt_override TEXT",
    "ALTER TABLE project_assets ADD COLUMN IF NOT EXISTS voice_key VARCHAR(32)",
    "ALTER TABLE project_assets ADD COLUMN IF NOT EXISTS voice_source VARCHAR(16)",
    # 11-25 P7-A：素材别名
    "ALTER TABLE project_assets ADD COLUMN IF NOT EXISTS aliases JSON",
    # 11-27：素材多套形象
    "ALTER TABLE project_assets ADD COLUMN IF NOT EXISTS looks JSON",
    # 11-28：按片段选角色形象
    "ALTER TABLE project_clips ADD COLUMN IF NOT EXISTS asset_looks JSON",
    "ALTER TABLE project_assets ADD COLUMN IF NOT EXISTS look_plans JSON",
    "ALTER TABLE project_assets ADD COLUMN IF NOT EXISTS audio_status VARCHAR(16) DEFAULT 'pending'",
    "ALTER TABLE project_assets ADD COLUMN IF NOT EXISTS audio_url VARCHAR(1024)",
    "ALTER TABLE project_assets ADD COLUMN IF NOT EXISTS audio_seconds DOUBLE PRECISION",
    "ALTER TABLE project_assets ADD COLUMN IF NOT EXISTS audio_asset_id VARCHAR(36)",
    # --- 渠道级演示开关（auto / on / off；界面已不暴露，新渠道默认 off）---
    "ALTER TABLE model_providers ADD COLUMN IF NOT EXISTS mock_mode VARCHAR(16) DEFAULT 'off'",
    # --- 题材值加长后 projects.type 放不下（chuantong_xuanhuan = 18 字符）---
    # 原来建表时是 VARCHAR(16)，选「传统玄幻剧 / 古装穿越剧」会 500（value too long）
"ALTER TABLE projects ALTER COLUMN type TYPE VARCHAR(32)",
    # --- 漫剧工作台：片段台本 + 配音 ---
    "ALTER TABLE project_fragments ADD COLUMN IF NOT EXISTS shot_no VARCHAR(32)",
    # --- 连续机位组号：一键生成把「同场同机位、能无缝接着演」的相邻分镜并成一段（≤12s）---
    "ALTER TABLE project_fragments ADD COLUMN IF NOT EXISTS continuity_key VARCHAR(32)",
    "ALTER TABLE project_fragments ADD COLUMN IF NOT EXISTS dialogue TEXT",
    # --- 片段级成片：一个片段 = 一次生成 = 一条视频（2026-10-10）---
    "ALTER TABLE project_clips ADD COLUMN IF NOT EXISTS video_url TEXT",
    "ALTER TABLE project_clips ADD COLUMN IF NOT EXISTS video_status VARCHAR(16) DEFAULT 'pending'",
    "CREATE INDEX IF NOT EXISTS ix_project_clips_video_status ON project_clips (video_status)",
    # --- 片段衔接：存下这一片段成片的末帧，下一片段出片时排在参考图第一位 ---
    "ALTER TABLE project_clips ADD COLUMN IF NOT EXISTS last_frame_url VARCHAR(1024)",
    "ALTER TABLE project_clips ADD COLUMN IF NOT EXISTS quality_review JSONB",
    "ALTER TABLE project_clips ADD COLUMN IF NOT EXISTS prompt_edited BOOLEAN DEFAULT FALSE NOT NULL",
    # 成员变了、旧提示词过期（_sync_episode_clips 置位）
    "ALTER TABLE project_clips ADD COLUMN IF NOT EXISTS prompt_stale BOOLEAN DEFAULT FALSE NOT NULL",
    "ALTER TABLE project_fragments ADD COLUMN IF NOT EXISTS prompt_edited BOOLEAN DEFAULT FALSE NOT NULL",
    "ALTER TABLE project_fragments ADD COLUMN IF NOT EXISTS quality_review JSONB",
    "ALTER TABLE project_clip_versions ADD COLUMN IF NOT EXISTS referenced_asset_ids JSONB",
    # 片段级成片也会覆盖，历史与提示词版本共用一张表，用 video_url 是否为空区分。
    "ALTER TABLE project_clip_versions ADD COLUMN IF NOT EXISTS video_url TEXT",
    "ALTER TABLE project_clip_versions ADD COLUMN IF NOT EXISTS last_frame_url VARCHAR(1024)",
    "ALTER TABLE project_fragments ADD COLUMN IF NOT EXISTS camera VARCHAR(128)",
    "ALTER TABLE project_fragments ADD COLUMN IF NOT EXISTS blocking TEXT",
    "ALTER TABLE project_fragments ADD COLUMN IF NOT EXISTS character_state TEXT",
    "ALTER TABLE project_fragments ADD COLUMN IF NOT EXISTS screen_content TEXT",
    "ALTER TABLE project_fragments ADD COLUMN IF NOT EXISTS performance TEXT",
    "ALTER TABLE project_fragments ADD COLUMN IF NOT EXISTS sound TEXT",
    "ALTER TABLE project_fragments ADD COLUMN IF NOT EXISTS voice_key VARCHAR(32)",
    "ALTER TABLE project_fragments ADD COLUMN IF NOT EXISTS audio_status VARCHAR(16) DEFAULT 'pending'",
    "ALTER TABLE project_fragments ADD COLUMN IF NOT EXISTS audio_url VARCHAR(1024)",
    "ALTER TABLE project_fragments ADD COLUMN IF NOT EXISTS audio_seconds DOUBLE PRECISION",
    # --- 分镜合并成片段 ---
    # 故意不给 DEFAULT：老行会落成 NULL，下面才能把它们回填成「一镜一片段」。
    # 给了 DEFAULT 1 的话老行全变 1，整集就糊成一个片段了。
    "ALTER TABLE project_fragments ADD COLUMN IF NOT EXISTS clip_index INTEGER",
    "UPDATE project_fragments SET clip_index = \"index\" WHERE clip_index IS NULL",
    "ALTER TABLE project_fragments ALTER COLUMN clip_index SET DEFAULT 1",
    "CREATE INDEX IF NOT EXISTS ix_project_fragments_clip_index ON project_fragments (clip_index)",
    # --- 末帧接力：出片成功后存下上游回的最后一帧，供下一镜当参考图 ---
    "ALTER TABLE project_fragments ADD COLUMN IF NOT EXISTS last_frame_url VARCHAR(1024)",
    # 首帧来源：只有用户主动生成的新构图才盖过上一段末帧；旧行与自动接戏都算 auto。
    "ALTER TABLE project_fragments ADD COLUMN IF NOT EXISTS first_frame_origin VARCHAR(16) DEFAULT 'auto'",
    "UPDATE project_fragments SET first_frame_origin = 'auto' WHERE first_frame_origin IS NULL",
    # --- 源项目口径：每镜两条提示词 ---
    # 源项目（E:\manju\漫剧演示_雨夜镇魂\03_逐镜制作包.md）每镜给的是**两条**：
    # 首帧图提示词喂图模型、视频提示词喂视频模型。以前只有一条 prompt 同时喂两边。
    # 回填 video_prompt = prompt：老行（含 printfilm 导入的复合文本）在迁移脚本处理前
    # 也仍然有视频提示词可用，不会因为新列空着而生成出空 prompt。
    "ALTER TABLE project_fragments ADD COLUMN IF NOT EXISTS frame_prompt TEXT",
    "ALTER TABLE project_fragments ADD COLUMN IF NOT EXISTS video_prompt TEXT",
    "UPDATE project_fragments SET video_prompt = prompt WHERE video_prompt IS NULL",
    # --- 出片参考素材：多图参考 / 参考视频 / 参考音频 ---
    # 列建成 JSONB（模型侧 JSON 会映射成 JSONB）。默认 NULL = 没挂任何额外参考，
    # 出片行为与改动前完全一致（老行不受影响）。
    "ALTER TABLE project_fragments ADD COLUMN IF NOT EXISTS ref_image_urls JSONB",
    "ALTER TABLE project_fragments ADD COLUMN IF NOT EXISTS ref_video_urls JSONB",
    "ALTER TABLE project_fragments ADD COLUMN IF NOT EXISTS ref_audio_urls JSONB",
    # --- 12-24：跨镜头角色参考显式选择（人物一致性），本镜明确指定要用的角色资产 id，覆盖自动匹配 ---
    # None=未设置，按旧逻辑走；additive-only，不影响老行（见 models/project.py 的字段注释）。
    "ALTER TABLE project_fragments ADD COLUMN IF NOT EXISTS character_asset_ids JSONB",
    # --- 分镜正文：一镜只留「类型 + 正文 + 时长」（对齐 aimetis /manual 的口径）---
    # 老的 7 个台本列（dialogue/camera/…/sound）**不删**，改成只读历史。
    #
    # 回填**只取 dialogue**，不合并其余 6 个描述字段 —— 试过合并，结果很糟：
    #   `character_state` 老数据是 `林一：头发粘着门板碎屑…`、`blocking` 是
    #   `教室门框位置：赵大勇双手抓着门板…`，跟台词的 `名字：台词` 长得一模一样，
    #   抽台词（services/dialogue.py）分不出来，配音会把「角色状态」整段念出来。
    # 描述字段的内容本来就还在 video_prompt 里（导入的复合文本），不会丢。
    # **只回填 body 还空着的行** —— 用户改过的正文不会被覆盖。
    "ALTER TABLE project_fragments ADD COLUMN IF NOT EXISTS kind VARCHAR(16)",
    "ALTER TABLE project_fragments ADD COLUMN IF NOT EXISTS body TEXT",
    # 修一版历史：早期回填把 6 个描述字段也并进了 body（见上），这里把那种「机器拼出来的」
    # body 清掉，让下面那条按 dialogue 重新回填。判据是「body 恰好等于那份拼接结果」——
    # 用户自己敲的正文不会正好等于它。已经按新规则回填过的行不匹配，所以是幂等的。
    """UPDATE project_fragments SET body = NULL
      WHERE body = concat_ws(E'\\n',
          CASE WHEN coalesce(dialogue, '') <> '' THEN dialogue END,
          CASE WHEN coalesce(screen_content, '') <> '' THEN screen_content END,
          CASE WHEN coalesce(performance, '') <> '' THEN performance END,
          CASE WHEN coalesce(camera, '') <> '' THEN camera END,
          CASE WHEN coalesce(blocking, '') <> '' THEN blocking END,
          CASE WHEN coalesce(character_state, '') <> '' THEN character_state END,
          CASE WHEN coalesce(sound, '') <> '' THEN sound END)
        AND (coalesce(screen_content, '') || coalesce(performance, '') || coalesce(camera, '')
          || coalesce(blocking, '') || coalesce(character_state, '') || coalesce(sound, '')) <> ''""",
    """UPDATE project_fragments SET body = nullif(btrim(dialogue), '')
      WHERE coalesce(body, '') = '' AND coalesce(dialogue, '') <> ''""",
    # --- 片段（clip）层：分镜 → 片段两级（对齐参考站 aimetis）---
    # 表本身由 init_db() 的 create_all 建（project_clips 是新表），这里只补分镜上的外键列
    # 与索引，再把存量数据回填成「一个 clip_index 分组 = 一行片段」。
    "ALTER TABLE project_fragments ADD COLUMN IF NOT EXISTS clip_id VARCHAR(36)",
    "CREATE INDEX IF NOT EXISTS ix_project_fragments_clip_id ON project_fragments (clip_id)",
    # 回填①：每个 (episode_id, clip_index) 分组建一行片段。时长取成员之和。
    # WHERE NOT EXISTS 让整组在「片段已存在」时被过滤掉 —— 所以这条是幂等的，可反复跑。
    """INSERT INTO project_clips
         (id, project_id, episode_id, "index", title, duration_sec, status, version, is_current)
       SELECT gen_random_uuid()::text, f.project_id, f.episode_id, f.clip_index, '',
              COALESCE(SUM(f.duration_sec), 0), 'pending', 1, true
         FROM project_fragments f
        WHERE NOT EXISTS (
                SELECT 1 FROM project_clips c
                 WHERE c.episode_id = f.episode_id AND c."index" = f.clip_index)
          AND f.clip_index <> 0
        GROUP BY f.project_id, f.episode_id, f.clip_index""",
    # 回填②：把分镜的外键接上。只补空的，已对过账的不动。
    """UPDATE project_fragments f SET clip_id = c.id
         FROM project_clips c
        WHERE f.clip_id IS NULL
          AND c.episode_id = f.episode_id
          AND c."index" = f.clip_index
          AND f.clip_index <> 0""",
    # --- 内置提示词版本同步：只刷新未改造的官方稿，后台改过的保留 ---
    "ALTER TABLE prompt_templates ADD COLUMN IF NOT EXISTS builtin_revision VARCHAR(32)",
    "ALTER TABLE prompt_templates ADD COLUMN IF NOT EXISTS builtin_hash VARCHAR(32)",
    "ALTER TABLE prompt_templates ADD COLUMN IF NOT EXISTS builtin_customized BOOLEAN DEFAULT FALSE",
    "UPDATE prompt_templates SET builtin_customized = FALSE WHERE builtin_customized IS NULL",
    # --- 质检候选规则：区分「打回的问题」与「用户标记满意的正例」-----
    # 老行没有 kind，一律当问题（issue）；正例由用户在工作台点「沉淀到题材」写入。
    "ALTER TABLE qa_rule_candidates ADD COLUMN IF NOT EXISTS kind VARCHAR(16) DEFAULT 'issue'",
    "UPDATE qa_rule_candidates SET kind = 'issue' WHERE kind IS NULL",
    "CREATE INDEX IF NOT EXISTS ix_qa_rule_candidates_kind ON qa_rule_candidates (kind)",
    # --- 可编辑项目画布：保留旧 layout_json，只新增完整图与乐观锁版本 ---
    "ALTER TABLE project_canvases ADD COLUMN IF NOT EXISTS graph_json JSONB DEFAULT '{}'::jsonb",
    "ALTER TABLE project_canvases ADD COLUMN IF NOT EXISTS revision INTEGER DEFAULT 0",
    "UPDATE project_canvases SET graph_json = '{}'::jsonb WHERE graph_json IS NULL",
    "UPDATE project_canvases SET revision = 0 WHERE revision IS NULL",
    # --- 项目生成结果默认不进入全局素材库；老素材维持可见 ---
    "ALTER TABLE assets ADD COLUMN IF NOT EXISTS library_visible BOOLEAN DEFAULT TRUE",
    "UPDATE assets SET library_visible = TRUE WHERE library_visible IS NULL",
    "CREATE INDEX IF NOT EXISTS ix_assets_library_visible ON assets (library_visible)",
    # --- 11-25 打磨 7：ComfyUI 实例上的晨羽智云 API Key（加密存）---
    "ALTER TABLE comfy_instances ADD COLUMN IF NOT EXISTS chenyu_api_key_enc TEXT",
    # --- 11-25 打磨 8：云平台托管云机（通用字段）；账号级 Key 表 cloud_account_keys 由 create_all 新建 ---
    "ALTER TABLE comfy_instances ADD COLUMN IF NOT EXISTS cloud_provider VARCHAR(32)",
    "ALTER TABLE comfy_instances ADD COLUMN IF NOT EXISTS cloud_instance_id VARCHAR(128)",
]


def _sqlite_literal(value: object) -> str:
    if value is None:
        return "NULL"
    if isinstance(value, bool):
        return "1" if value else "0"
    if isinstance(value, (int, float)):
        return str(value)
    return "'" + str(value).replace("'", "''") + "'"


def _sqlite_column_default(column) -> str:
    """SQLite 加列时要给的 DEFAULT：老行靠它拿到合理初值。

    SQLite 不允许给 NOT NULL 列加空默认值，所以非空列必须兜一个零值，
    否则补列会直接失败、整张表一直缺列。
    """

    value = None
    server = column.server_default
    if server is not None:
        arg = getattr(server, "arg", server)
        value = getattr(arg, "text", arg)
    if value is None and column.default is not None:
        arg = getattr(column.default, "arg", None)
        if not callable(arg) and isinstance(arg, (str, int, float, bool)):
            value = arg
    if value is None:
        if column.nullable:
            return ""
        python_type = None
        try:
            python_type = column.type.python_type
        except NotImplementedError:
            python_type = None
        if python_type is bool:
            value = False
        elif python_type in (int, float):
            value = 0
        else:
            value = ""
    return " DEFAULT " + _sqlite_literal(value)


def _sqlite_missing_columns(sync_conn) -> list[tuple[str, str, str]]:
    """按模型元数据找出 SQLite 老库缺的列（Postgres 的 DDL 在 SQLite 跑不了）。"""

    from sqlalchemy.dialects.sqlite import dialect as sqlite_dialect

    from app import models  # noqa: F401  —— 保证所有模型都注册进 metadata
    from app.models.base import Base

    dialect = sqlite_dialect()
    existing_tables = {
        row[0]
        for row in sync_conn.execute(
            text("SELECT name FROM sqlite_master WHERE type='table'")
        )
    }
    patches: list[tuple[str, str, str]] = []
    for table in Base.metadata.sorted_tables:
        if table.name not in existing_tables:
            continue
        actual = {
            row[1]
            for row in sync_conn.execute(
                text(f'PRAGMA table_info("{table.name}")')
            )
        }
        for column in table.columns:
            if column.name in actual:
                continue
            type_sql = column.type.compile(dialect)
            patches.append(
                (table.name, column.name, f"{type_sql}{_sqlite_column_default(column)}")
            )
    return patches


async def _apply_schema_patches() -> None:
    if engine.dialect.name == "postgresql":
        # 每条语句单独一个事务（11-25）：以前同一个事务里一条失败，后面全报 “current transaction is
        # aborted”，新列一列都补不上。见 services/schema_health.py。
        await apply_postgres_patches(engine, SCHEMA_PATCHES)
        return
    if engine.dialect.name != "sqlite":
        return
    async with engine.begin() as conn:
        # SQLite 老库不会自己长出新列：create_all 对已存在的表不动，
        # 少了任何一列都会让查询直接炸（no such column）。
        patches = await conn.run_sync(_sqlite_missing_columns)
        for table, column, ddl in patches:
            statement = f'ALTER TABLE "{table}" ADD COLUMN "{column}" {ddl}'
            try:
                await conn.execute(text(statement))
                logger.warning("sqlite 补列：%s.%s", table, column)
            except Exception as exc:  # noqa: BLE001 —— 补列失败不该挡住启动
                logger.warning("sqlite 补列失败：%s（%s）", statement, exc)


async def _bootstrap_admin() -> None:
    """准备管理员账号。

    桌面模式首次启动创建本地管理员；网页部署仍只提权配置里已注册的邮箱。
    """
    settings = get_settings()
    async with session_scope() as session:
        if settings.desktop_mode:
            email = settings.desktop_admin_email.lower().strip()
            admin = (
                await session.execute(select(User).where(User.email == email))
            ).scalar_one_or_none()
            if admin is None:
                # 兼容旧桌面版：就地迁移演示账号，保留其项目、素材与配置。
                legacy = (
                    await session.execute(
                        select(User).where(User.email == "demo@shotfilm.local")
                    )
                ).scalar_one_or_none()
                if legacy is not None:
                    legacy.email = email
                    legacy.password_hash = None
                    legacy.nickname = "管理员"
                    legacy.login_provider = "email"
                    legacy.is_active = True
                    legacy.is_admin = True
                    admin = legacy
                    logger.info("迁移桌面演示账号为管理员：%s", email)
            if admin is None:
                session.add(
                    User(
                        email=email,
                        nickname="管理员",
                        is_admin=True,
                    )
                )
                logger.info("创建桌面管理员：%s", email)
            elif not admin.is_admin:
                admin.is_admin = True

        emails = settings.admin_email_list
        if not emails:
            return
        rows = (
            await session.execute(select(User).where(User.email.in_(emails)))
        ).scalars().all()
        for u in rows:
            if not u.is_admin:
                u.is_admin = True
                logger.info("提权管理员：%s", u.email)


async def _bootstrap_mcp_key() -> None:
    """让桌面端生成的 MCP Key 绑定到本地管理员。"""
    settings = get_settings()
    raw = settings.mcp_api_key.strip()
    if not raw:
        return
    email = (settings.mcp_user_email or settings.desktop_admin_email).lower().strip()
    async with session_scope() as session:
        user = (
            await session.execute(select(User).where(User.email == email))
        ).scalar_one_or_none()
        if user is None or not user.is_admin:
            logger.warning("MCP Key 未绑定：管理员账号不存在 %s", email)
            return
        key_hash = hash_api_key(raw)
        row = (
            await session.execute(
                select(UserApiKey).where(UserApiKey.key_hash == key_hash)
            )
        ).scalar_one_or_none()
        if row is None:
            session.add(
                UserApiKey(
                    user_id=user.id,
                    name="本机 MCP",
                    key_hash=key_hash,
                    key_prefix=raw[:10],
                    revoked=False,
                )
            )
        elif row.user_id == user.id:
            row.revoked = False


@asynccontextmanager
async def lifespan(app: FastAPI):
    settings = get_settings()
    logging.basicConfig(
        level=getattr(logging, settings.log_level.upper(), logging.INFO),
        format="%(asctime)s %(levelname)s [%(name)s] %(message)s",
    )
    logger.info("启动 %s v%s（debug=%s）", settings.app_name, settings.app_version, settings.debug)
    # p12：成功的重复轮询 GET（前端 /tasks/active、云机 /history /queue /object_info）60 秒内只记一次。
    # 设 LOG_QUIET=0 关掉。见 services/log_quiet.py
    try:
        from app.services import log_quiet

        if log_quiet.install():
            logger.info("日志降噪已开启：重复的成功轮询请求 60 秒内只记一次（LOG_QUIET=0 可关闭）")
    except Exception:  # noqa: BLE001 - 降噪挂不上不影响启动
        logger.warning("日志降噪没挂上", exc_info=True)

    await init_db()
    await _apply_schema_patches()
    # 只读自检：启动日志里打出关键列（例如 project_assets.aliases）在不在
    try:
        await check_schema_columns(engine, SCHEMA_PATCHES)
    except Exception:  # noqa: BLE001 - 自检只是看一眼，查不了不影响启动
        logger.warning("表结构自检没跑成", exc_info=True)

    async with session_scope() as session:
        await model_settings.refresh_overlay(session)
        await seed_defaults(session, include_ark=not settings.desktop_mode)
        if settings.desktop_mode:
            await ensure_desktop_agnes(session)
            await ensure_desktop_codex(session, settings)
            await ensure_desktop_gemini(session, settings)
        await ensure_ace_music(session)
        if settings.desktop_mode:
            await ensure_desktop_music(session)
        # 渠道要在种子之后刷：首次启动那条默认渠道就是 seed 出来的
        await providers.refresh_active_provider(session)
        # 桌面端没有网站发现页，首次打开无需在启动线程生成整套示例封面。
        if not settings.desktop_mode:
            from app.services import personal_gemini

            await personal_gemini.restore(session)
            await cms_seed.seed(session)
        # 内置提示词落库：只补缺行，不动管理人改过的
        created = await prompt_templates.ensure_builtin_rows(session)
        if created:
            logger.info("内置提示词种子：新增 %s 条", created)
        updated = await prompt_templates.sync_builtin_rows(session)
        if updated:
            logger.info("内置提示词同步：更新 %s 条", updated)

    await _bootstrap_admin()
    await _bootstrap_mcp_key()
    # 上次进程留下、已没有执行者的任务：必须在 start_runtime() 领取任务之前处理（见 services/task_recovery.py）
    try:
        await recover_interrupted_tasks()
    except Exception:  # noqa: BLE001 - 回收失败不能拦住启动，租约到期后看门狗仍会接手
        logger.exception("启动时回收中断任务失败")
    await start_runtime()
    await start_canvas_runtime()

    try:
        if settings.desktop_mode:
            from app.services import gemini_link_desktop

            await gemini_link_desktop.start()
        yield
    finally:
        if settings.desktop_mode:
            await gemini_link_desktop.stop()
        await stop_canvas_runtime()
        await stop_runtime()
        await engine.dispose()
        logger.info("已停止")


app = FastAPI(
    title="ShotFilm API",
    version=get_settings().app_version,
    description="AI 短剧 / 漫剧创作平台后端",
    lifespan=lifespan,
    docs_url="/docs",
    redoc_url="/redoc",
    openapi_url="/openapi.json",
)

_settings = get_settings()

# Electron 自定义协议页面发起的请求不属于普通网页域名，必须单独放行。
_DESKTOP_CORS_ORIGINS = ("shotfilm://app", "app://shotfilm")

app.add_middleware(
    CORSMiddleware,
    allow_origins=[*_settings.cors_origin_list, *_DESKTOP_CORS_ORIGINS],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["*"],
)

# 前端产物（JS 480KB+ / CSS 70KB）不压缩直发，弱网下首屏要等好几秒。
# gzip 之后 JS 只剩约 1/3，是这里性价比最高的一条。
app.add_middleware(GZipMiddleware, minimum_size=1024)


@app.middleware("http")
async def _cache_headers(request: Request, call_next):
    """给前端产物与静态媒体加缓存头 —— 不加的话每次访问都重新下一遍。

    - `/assets/*`（vite 带内容 hash）：长久缓存，发版后文件名会变
    - `/static/*`（生成的图与视频，文件名唯一）：缓存一周
    - HTML：no-cache，否则发版后用户还在跑旧前端
    """
    resp = await call_next(request)
    path = request.url.path
    if resp.status_code >= 400:
        return resp      # 失败/找不到的响应绝不加缓存头（否则 404 会被浏览器记一周）
    # SPA 兜底会把找不到的路径吐成 index.html（200 + text/html），那种不能当成
    # 静态资源去缓存 —— 否则「一个不存在的 /assets/x.js」会被浏览器当 JS 存一年。
    if path.startswith("/api/"):
        resp.headers["Cache-Control"] = "no-store"
    elif path.startswith("/assets/"):
        if "text/html" in (resp.headers.get("content-type") or ""):
            resp.headers["Cache-Control"] = "no-cache"
        else:
            resp.headers["Cache-Control"] = "public, max-age=31536000, immutable"
    elif path.startswith(("/static/", "/thumb/")):
        resp.headers["Cache-Control"] = "public, max-age=31536000, immutable"
    elif path.startswith("/comic-styles/"):
        if "text/html" in (resp.headers.get("content-type") or ""):
            resp.headers["Cache-Control"] = "no-cache"
        else:
            resp.headers["Cache-Control"] = "public, max-age=31536000, immutable"
    elif "text/html" in (resp.headers.get("content-type") or ""):
        resp.headers["Cache-Control"] = "no-cache"
    return resp

app.include_router(api_router)


@app.get("/api/v1/health", tags=["系统"], summary="健康检查")
async def health() -> dict:
    s = get_settings()
    return {
        "ok": True,
        "app": s.app_name,
        "version": s.app_version,
        "brand": {"name": s.brand_name, "name_cn": s.brand_name_cn, "slogan": s.brand_slogan},
        "runtime": runtime.describe(),
        "mock": s.ark_mock,
        "has_ark_key": bool(s.ark_api_key),
    }


# ------------------------------------------------------------------ 静态资源
_static_dir = Path(_settings.static_dir)
_static_dir.mkdir(parents=True, exist_ok=True)
# Desktop AppData writes may be redirected to LocalCache by Windows.
app.mount(
    "/static",
    StaticFiles(
        directory=str(_static_dir),
        follow_symlink=_settings.desktop_mode,
    ),
    name="static",
)


@app.get("/thumb/{width}/{path:path}", include_in_schema=False)
async def thumb(width: int, path: str):
    """按需缩略图（见 app/services/thumbs.py）：小位置不必要下 800KB 的原图。

    非图片或转不出来就 302 回原图，页面拿到的永远是能显示的东西。
    """
    src = thumbs.source(path)
    if src is None:
        return JSONResponse({"detail": "缩略图的原文件不存在（可能已被删除）"}, status_code=404)
    dest = thumbs.thumb_for(path, width)
    if dest is None:
        return RedirectResponse(f"/static/{path.lstrip('/')}", status_code=302)
    return FileResponse(dest, media_type=thumbs.media_type(dest))


@app.get("/preview/video/{path:path}", include_in_schema=False)
def preview_video(path: str):
    """播放走低码率预览；转码失败就回退原片，绝不让页面播不出来。"""
    if video_previews.source(path) is None:
        return JSONResponse({"detail": "视频文件不存在（可能已被删除）"}, status_code=404)
    dest = video_previews.preview_for(path)
    if dest is None:
        return RedirectResponse(f"/static/{path.lstrip('/')}", status_code=302)
    return RedirectResponse(video_previews.preview_url(dest), status_code=307)


# ------------------------------------------------------------------ 前端托管
def _mount_spa() -> None:
    """生产/单容器：后端直接托管前端构建产物，省掉一层 nginx。

    不用 `app.mount(StaticFiles(html=True))`，因为它只对**目录**回落到 index.html：
      - `/admin`（无尾斜杠）会 404
      - `/admin/settings` 这类前端路由刷新也会 404
    这里改用一条兜底路由，先找真实文件，找不到再吐该 SPA 的 index.html。
    路径以 /admin 开头走后台产物，其余走用户端产物。
    """
    s = get_settings()
    spa_dirs: list[tuple[str, Path]] = []
    if s.serve_admin:
        adist = Path(s.admin_dist)
        if (adist / "index.html").is_file():
            spa_dirs.append(("admin", adist))
            logger.info("已挂载后台产物：%s", adist)
        else:
            logger.info("未找到后台产物（%s），跳过（开发时用 vite dev server :5174）", adist)
    if s.serve_frontend:
        dist = Path(s.frontend_dist)
        if (dist / "index.html").is_file():
            spa_dirs.append(("web", dist))
            logger.info("已挂载前端产物：%s", dist)
        else:
            logger.info("未找到前端产物（%s），跳过（开发时用 vite dev server :5173）", dist)
    return spa_dirs


SPA_DIRS = _mount_spa()

# 这些前缀永远不该被 SPA 兜底吃掉
_RESERVED_PREFIXES = ("api", "static", "preview", "docs", "redoc", "openapi.json", "favicon.ico")


@app.get("/favicon.ico", include_in_schema=False)
async def favicon_ico():
    """浏览器在页面没声明 icon 时会自动抓根目录的 /favicon.ico。

    两个前端都只出了 favicon.svg，这里直接顶上，省掉一条无意义的 404。
    （必须注册在下面的 catch-all 之前，否则会被 SPA 兜底吃掉。）
    """
    for kind in ("web", "admin"):
        root = next((d for k, d in SPA_DIRS if k == kind), None)
        if root is None:
            continue
        svg = root / "favicon.svg"
        if svg.is_file():
            return FileResponse(svg, media_type="image/svg+xml")
    return JSONResponse({"detail": "没有网站图标文件"}, status_code=404)


@app.get("/{full_path:path}", include_in_schema=False)
async def spa_fallback(full_path: str):
    """兜底：静态文件优先，其次该 SPA 的 index.html；都没有就 404。"""
    if not SPA_DIRS:
        return _not_found(full_path)

    clean = full_path.strip("/")
    if clean.startswith(_RESERVED_PREFIXES):
        return _not_found(clean)

    root = None
    rel = clean
    if clean == "admin" or clean.startswith("admin/"):
        root = next((d for k, d in SPA_DIRS if k == "admin"), None)
        rel = clean[len("admin") :].strip("/")
    if root is None:
        root = next((d for k, d in SPA_DIRS if k == "web"), None)
        rel = clean
    if root is None:
        # 只挂了后台，且访问的不是 /admin → 引导过去
        admin_root = next((d for k, d in SPA_DIRS if k == "admin"), None)
        if admin_root is not None:
            return FileResponse(admin_root / "index.html")
        return _not_found(clean)

    if rel:
        candidate = (root / rel).resolve()
        try:
            candidate.relative_to(root.resolve())
        except ValueError:  # 目录穿越
            return _not_found(clean)
        if candidate.is_file():
            return FileResponse(candidate)

    return FileResponse(root / "index.html")


# ------------------------------------------------------------------ 异常处理
# 框架自己给的英文短语 → 中文。404 / 405 例外（见 http_exc_handler）
_HTTP_TEXT_CN: dict[str, str] = {
    "Not authenticated": "还没登录或登录已失效，请重新登录",
    "Unauthorized": "还没登录或登录已失效，请重新登录",
    "Forbidden": "没有权限做这个操作，请确认登录的账号",
    "Bad Request": "请求内容有误，请检查后重试",
    "Request Entity Too Large": "文件或内容太大，服务器拒收，请换小一点的再试",
    "Payload Too Large": "文件或内容太大，服务器拒收，请换小一点的再试",
    "Too Many Requests": "请求太频繁，请稍等几秒再试",
    "Internal Server Error": "后端出错了，请稍后重试；反复出现请把这条信息发给开发者",
    "Service Unavailable": "后端暂时不可用（可能正在重启），请稍等几秒再试",
}
# 前端 ComicList / WorkspaceAssistant / api.ts 按「Not Found」「405」判断「后端还没加载这个接口（没重启）」，
# 所以 /api 下这两个原文不能改；中文说明放在 message 里
_MISSING_ROUTE_CN = "后端没有这个接口：多半是后端还没重启到新版本，重启后端后再试"
_NOT_FOUND_CN = "要找的页面或文件不存在（可能已被删除）"


def _not_found(path: str = "") -> JSONResponse:
    """404：/api 下保留原文「Not Found」（前端靠它判断），其他路径直接给中文。"""
    clean = "/" + str(path or "").lstrip("/")
    if clean == "/api" or clean.startswith("/api/"):
        return JSONResponse({"detail": "Not Found", "message": _MISSING_ROUTE_CN}, status_code=404)
    return JSONResponse({"detail": _NOT_FOUND_CN}, status_code=404)


@app.exception_handler(StarletteHTTPException)
async def http_exc_handler(request, exc: StarletteHTTPException):
    """404 时如果是前端路由（/chat、/comic/xxx），交给 SPA 处理。"""
    path = request.url.path
    if exc.status_code == 404 and not path.startswith(
        ("/api", "/static", "/docs", "/redoc", "/openapi", "/admin")
    ):
        index = Path(get_settings().frontend_dist) / "index.html"
        if index.is_file():
            return FileResponse(index)
    detail = exc.detail
    if detail in ("Not Found", "Method Not Allowed") and exc.status_code in (404, 405):
        if path == "/api" or path.startswith("/api/"):
            return JSONResponse(
                {"detail": detail, "message": _MISSING_ROUTE_CN},
                status_code=exc.status_code,
                headers=getattr(exc, "headers", None),
            )
        detail = _NOT_FOUND_CN if exc.status_code == 404 else "不支持这种请求方式"
    elif isinstance(detail, str) and detail in _HTTP_TEXT_CN:
        detail = _HTTP_TEXT_CN[detail]
    return JSONResponse(
        {"detail": detail}, status_code=exc.status_code, headers=getattr(exc, "headers", None)
    )


UNHANDLED_ERROR_CN = (
    "后端处理这一步时出了意外（程序内部错误），刚才的操作没有完成。"
    "刷新页面后再试一次；一直这样，请把出错的时间告诉开发者（后端日志里有详细原因）"
)


@app.exception_handler(Exception)
async def unhandled_exc_handler(request, exc: Exception):
    """p13：没被接住的异常以前回一行英文「Internal Server Error」（纯文本），前端只能显示「请求失败」。
    现在回 JSON 中文 + 怎么办；原因照旧完整进日志（Starlette 之后还会再抛一次给 uvicorn 记堆栈）。"""
    logger.error("接口出错 %s %s：%s: %s", request.method, request.url.path, type(exc).__name__, exc)
    return JSONResponse({"detail": UNHANDLED_ERROR_CN, "kind": "internal"}, status_code=500)


@app.exception_handler(RequestValidationError)
async def validation_exc_handler(request, exc: RequestValidationError):
    """把 pydantic 的校验错误翻成中文：哪个字段、为什么不行、下一步怎么做（11-25）。

    兼容：`detail` 仍是一个字符串（前端都按字符串读），里面带着原始字段路径，
    Login.tsx 按 /email/、/password/ 区分原因照样能命中；原始的 pydantic 错误列表原样放在
    `errors`，以前的英文说法放在 `raw_detail`，每条的中文拆解放在 `errors_cn`。

    errors() 里 ctx 会塞着原始的异常对象（model_validator 抛的 ValueError），
    直接丢给 JSONResponse 会 json.dumps 失败，校验错误就变成 500 了 ——
    所以先过一遍 jsonable_encoder。
    """
    errs = jsonable_encoder(exc.errors(), custom_encoder={Exception: str, ValueError: str})
    try:
        detail, items = chinese_validation_detail(errs)
    except Exception:  # noqa: BLE001 - 翻译出错也不能把 422 变成 500
        logger.warning("422 报错翻译失败", exc_info=True)
        detail, items = "提交的内容没通过检查。请刷新页面后重试；还不行请把这条提示截图发给开发者", []
    return JSONResponse(
        {"detail": detail, "errors": errs, "errors_cn": items, "raw_detail": legacy_detail(errs)},
        status_code=422,
    )
