"""漫剧工作台：项目 / 剧本 / 资产 / 分集 / 镜头 / 配音。

三段式：剧本分析 → 资产提取 → 视频生成。
每个动作都只创建一个任务，前端靠任务进度驱动 UI。
"""

import json
import logging
import re
import uuid
from datetime import datetime

from fastapi import APIRouter, HTTPException, Query, status
from fastapi.responses import StreamingResponse
from sqlalchemy import and_, case, delete, func, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import defer
from sqlalchemy.orm.attributes import set_committed_value

from app.models.project import PROJECT_STYLES, PROJECT_TYPES

from app.services.clip_versions import (
    adjustment_conflict,
    asset_image_state,
    backfill_clip_video_versions,
    discard_auto_first_frame,
    invalidate_asset_visuals,
    mark_video_stale,
    same_scene_for_invalidation,
    snapshot_clip,
    snapshot_clip_video,
    sync_clip_refs_from_prompt,
)

from app.services.project_types import (
    first_enabled_key,
    is_enabled_type,
    list_project_types,
)

from app.api._ser import (
    clip_current_render_version_out,
    clip_out,
    clip_render_version_out,
    episode_out,
    fragment_current_version_out,
    fragment_out,
    fragment_version_out,
    project_asset_out,
    project_out,
    task_out,
)
from app.deps import CurrentUser, SessionDep
from app.models import (
    Asset,
    TaskRun,
    Project,
    ProjectAsset,
    ProjectCanvas,
    ProjectClip,
    ProjectClipVersion,
    ProjectEpisode,
    ProjectFragment,
    ProjectFragmentVersion,
    ProjectScript,
    utcnow,
)
from app.models.task import ACTIVE_STATUSES
from app.schemas import (
    AnalyzeIn,
    ClipGroupIn,
    ClipPatch,
    ClipVersionRestore,
    CharacterPatchIn,
    ClipPromptIn,
    ClipReviewIn,
    ClipBridgeIn,
    ExtractAssetsIn,
    EpisodeBatchCreateIn,
    EpisodeCreateIn,
    EpisodeDraftIn,
    EpisodeExportIn,
    EpisodeParseIn,
    EpisodePatchIn,
    FragmentCreate,
    FragmentOptimizeIn,
    FragmentPatch,
    FragmentsOptimizeIn,
    ProjectAssetIn,
    ProjectAssetPatch,
    AssetLookPatch,
    AudioLibraryIn,
    ProjectBatchIds,
    ProjectIn,
    ProjectPatch,
    ProjectStageIn,
    QaCandidateIn,
    RegenAssetsIn,
    RenderEpisodeIn,
    RenderFragmentIn,
    StoryIdeaIn,
    StoryboardIn,
    ScriptFileIn,
    VoiceRecommendIn,
    VoiceSynthIn,
)
from app.services import desktop_gemini, model_catalog, providers, tasks as task_svc
from app.services import qa_candidates as qa_pool
from app.services import storage
from app.services.ark import ArkError, get_ark_client
from app.services.ark.text import chat as ark_chat
from app.services.canvas_graph import blank_graph
from app.services.dialogue import fragment_speech_lines
from app.services.fragment_versions import snapshot_fragment
from app.services.project_config import reload_config
from app.services.clip_prompt import strip_asset_refs
from app.services.image_prompt import build_asset_image_prompt
from app.services.model_catalog import (
    DEFAULT_VOICE_KEY,
    VOICE_GROUPS,
    VOICE_LIBRARY,
    recommend_voice,
)
from app.services.tasks.handlers.comic import DEFAULT_STYLE, asset_image_params  # noqa: F401
from app.services.tasks.handlers.comic import _invalidate_chain_followers, storyboard_ckpt_summary
from app.services import style_presets
from app.services import audio_library as audio_lib  # 11-27：项目音频库
from app.services.asset_images import image_ids_by_url
from app.services.asset_looks import (  # 11-27：素材多套形象
    find_look, normalize_looks, record_new_look, remove_look, rename_look, storable,
)

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/projects", tags=["漫剧"])


async def _own(session, user, project_id: str, *, lock: bool = False) -> Project:
    """取自己的项目。

    `lock=True` 时加行锁（SELECT ... FOR UPDATE）：config_json 是「读-改-写」，
    两个并发 PATCH（比如用户连着改了分辨率和风格）会各自基于同一份旧快照回写，
    后提交的那个把先提交的键**悄悄吃掉**。锁住这一行就串行化了。
    """
    p = await session.get(Project, project_id, with_for_update=lock)
    if p is None or p.user_id != user.id or p.status == "deleted":
        raise HTTPException(status.HTTP_404_NOT_FOUND, "项目不存在")
    return p


def _merge_project_config(current: dict | None, update: dict) -> dict:
    """合并项目设置；切项目级视频模型时清掉旧的分集覆盖。"""
    merged = {**(current or {}), **update}
    if (
        "video_model" in update
        and update.get("video_model") != (current or {}).get("video_model")
        and "episode_video_models" not in update
    ):
        merged["episode_video_models"] = {}
    return merged


# W2（11-25 打磨 4）：只记界面停在哪一步 / 哪个标签页的字段。只改这些时不刷新项目的「更新时间」，
# 否则首页「x 分钟前更新」和「最近更新」排序会被只看不改的操作打乱。
# 以后新增纯界面状态的键，加在这里，或用 ui_ 前缀命名。
# story_draft_partial（打磨 5）：「帮我写故事」停止 / 中断时后端自动存的半截稿，不是用户的内容改动，也不刷新。
UI_STATE_CONFIG_KEYS = frozenset({"stage", "story_draft_partial"})

# 打磨 5（11-25）：「帮我写故事」写了一半的稿。停止 / 中断 / 出错时存，完整写完时清掉。
# 值：{"text", "status": "stopped" | "error", "chars", "idea", "saved_at"}
STORY_PARTIAL_KEY = "story_draft_partial"
STORY_PARTIAL_MAX_CHARS = 30000


def is_ui_state_only_config(update: dict | None) -> bool:
    """这次的 config 改动是不是只动了界面状态（空改动不算）。"""
    if not update:
        return False
    return all(
        isinstance(key, str) and (key in UI_STATE_CONFIG_KEYS or key.startswith("ui_"))
        for key in update
    )


async def _save_config_keep_updated_at(session: AsyncSession, p: Project, new_config: dict) -> None:
    """写 config_json，但**不刷新** updated_at。

    updated_at 是 `onupdate=func.now()`：ORM 只要发 UPDATE 就会顺手刷新。这里改用一条 UPDATE 语句、
    把 updated_at 显式写成它自己（`updated_at = projects.updated_at`），onupdate 就不会生效 ——
    SQLite 和 PostgreSQL 都是标准 SQL，行为一样。写完用 set_committed_value 把内存里的对象同步成
    新 config，并且不标脏，避免之后的 flush 再发一条带 onupdate 的 UPDATE。
    """
    await session.execute(
        update(Project)
        .where(Project.id == p.id)
        .values(config_json=new_config, updated_at=Project.updated_at)
        .execution_options(synchronize_session=False)
    )
    set_committed_value(p, "config_json", new_config)


def progress_stage(*, analyzed: bool, episode_count: int, asset_total: int, asset_ready: int,
                   fragment_total: int, prompt_clips: int, clip_total: int, fragment_ready: int) -> dict:
    """项目卡片的阶段：按实际进度算（有剧本 → 素材图齐 → 有分镜 → 有提示词 → 有成片），不看上次停在哪一步。

    stage 仍是工作台的三步（script / assets / video），step 是更细的一步，label 是卡片上的中文。
    """
    if not analyzed and episode_count == 0:
        return {"stage": "script", "step": "script", "label": "待分析剧本"}
    if asset_total == 0 or asset_ready < asset_total:
        return {"stage": "assets", "step": "assets", "label": "素材设定中"}
    if fragment_total == 0:
        return {"stage": "video", "step": "storyboard", "label": "待拆分镜"}
    if clip_total == 0 or prompt_clips < clip_total:
        return {"stage": "video", "step": "prompts", "label": "分镜制作中"}
    if fragment_ready < fragment_total:
        return {"stage": "video", "step": "videos", "label": "出片中" if fragment_ready else "待出片"}
    return {"stage": "video", "step": "done", "label": "已成片"}


async def _comic_cards(session, projects: list[Project]) -> dict[str, dict]:
    """批量汇总项目卡片：列表页从 7N 次查询降为固定 4 次。"""
    ids = [p.id for p in projects]
    if not ids:
        return {}

    # 旧图可以在重出期间继续使用。图是否存在与 ready 状态分别统计。
    whitespace = " \t\r\n\u3000"
    missing_image = func.trim(func.coalesce(ProjectAsset.image_url, ""), whitespace) == ""
    has_prompt = func.trim(func.coalesce(ProjectClip.prompt, ""), whitespace) != ""
    asset_rows = (
        await session.execute(
            select(
                ProjectAsset.project_id,
                func.count(ProjectAsset.id),
                func.sum(case((ProjectAsset.status == "ready", 1), else_=0)),
                func.sum(case((ProjectAsset.kind == "character", 1), else_=0)),
                func.sum(
                    case(
                        (
                            and_(
                                ProjectAsset.kind == "character",
                                # 和素材卡、出片参考音频同一口径：生成了样音 / 上传了音频 /
                                # 绑了音色，三者满足其一就算已配音（11-23 全流程实测反馈）
                                or_(
                                    ProjectAsset.audio_status == "ready",
                                    func.length(func.coalesce(ProjectAsset.audio_url, "")) > 0,
                                    func.length(func.coalesce(ProjectAsset.voice_key, "")) > 0,
                                ),
                            ),
                            1,
                        ),
                        else_=0,
                    )
                ),
                func.sum(case((missing_image, 1), else_=0)),
            )
            .where(ProjectAsset.project_id.in_(ids))
            .group_by(ProjectAsset.project_id)
        )
    ).all()
    assets = {row[0]: tuple(int(v or 0) for v in row[1:]) for row in asset_rows}

    episode_rows = (
        await session.execute(
            select(ProjectEpisode.project_id, func.count(ProjectEpisode.id))
            .where(ProjectEpisode.project_id.in_(ids))
            .group_by(ProjectEpisode.project_id)
        )
    ).all()
    episodes = {row[0]: int(row[1] or 0) for row in episode_rows}

    fragment_rows = (
        await session.execute(
            select(
                ProjectFragment.project_id,
                func.count(ProjectFragment.id),
                func.sum(
                    case(
                        (
                            # 只认「出了片」：ProjectFragment.status == "ready" 只是分镜文字
                            # 就绪，以前也被算成已出片，「下一步」少报未出片数。口径和
                            # _episode_stats 一致：有片段按片段成片；没挂片段的旧分镜看自身成片。
                            or_(
                                ProjectClip.video_status == "ready",
                                and_(
                                    ProjectClip.id.is_(None),
                                    func.length(func.coalesce(ProjectFragment.video_url, "")) > 0,
                                    ProjectFragment.status != "stale",
                                ),
                            ),
                            1,
                        ),
                        else_=0,
                    )
                ),
            )
            .where(ProjectFragment.project_id.in_(ids))
            .outerjoin(ProjectClip, ProjectClip.id == ProjectFragment.clip_id)
            .group_by(ProjectFragment.project_id)
        )
    ).all()
    fragments = {
        row[0]: (int(row[1] or 0), int(row[2] or 0)) for row in fragment_rows
    }
    clip_rows = (
        await session.execute(
            select(
                ProjectClip.project_id,
                func.count(ProjectClip.id),
                # 过期稿仍然需要更新，但与从未写过的片段分开计数。
                func.sum(case((and_(
                    has_prompt,
                    func.coalesce(ProjectClip.prompt_stale, False).is_(False),
                ), 1), else_=0)),
                func.sum(case((and_(has_prompt, ProjectClip.prompt_stale.is_(True)), 1), else_=0)),
            )
            .where(ProjectClip.project_id.in_(ids))
            .group_by(ProjectClip.project_id)
        )
    ).all()
    clip_counts = {row[0]: tuple(int(v or 0) for v in row[1:]) for row in clip_rows}

    out: dict[str, dict] = {}
    for project in projects:
        total_assets, ready_assets, voice_total, voice_ready, missing_images = assets.get(
            project.id, (0, 0, 0, 0, 0)
        )
        episode_count = episodes.get(project.id, 0)
        fragment_total, fragment_ready = fragments.get(project.id, (0, 0))

        if total_assets == 0:
            progress = 5 if episode_count else 0
        elif ready_assets < total_assets:
            progress = 10 + int(ready_assets / total_assets * 40)
        elif fragment_total == 0:
            progress = 55
        else:
            progress = 60 + int(fragment_ready / fragment_total * 40)

        clip_total, prompt_clips, stale_prompts = clip_counts.get(project.id, (0, 0, 0))
        step = progress_stage(
            analyzed=bool((project.config_json or {}).get("analyzed")),
            episode_count=episode_count, asset_total=total_assets, asset_ready=ready_assets,
            fragment_total=fragment_total, prompt_clips=prompt_clips, clip_total=clip_total,
            fragment_ready=fragment_ready,
        )
        out[project.id] = {
            "episode_count": episode_count,
            "asset_total": total_assets,
            "asset_ready": ready_assets,
            "asset_image_missing": missing_images,
            "voice_total": voice_total,
            "voice_ready": voice_ready,
            "fragment_total": fragment_total,
            "fragment_ready": fragment_ready,
            # 兼容旧客户端，missing 仍包含过期稿。新客户端相减即得真正空白的片段数。
            "clip_prompt_missing": max(0, clip_total - prompt_clips),
            "clip_prompt_stale": stale_prompts,
            "progress": min(progress, 100),
            "stage": step["stage"],
            "progress_step": step,
            # 上次停在哪一步（进工作台时恢复用），和卡片阶段分开
            "last_stage": (project.config_json or {}).get("stage", "script"),
        }
    return out


async def _comic_card(session, project: Project) -> dict:
    return (await _comic_cards(session, [project]))[project.id]


# ------------------------------------------------------------------ 项目
@router.get("", summary="项目列表")
async def list_projects(
    user: CurrentUser,
    session: SessionDep,
    q: str | None = None,
    limit: int = Query(30, ge=1, le=100),
    offset: int = Query(0, ge=0),
) -> dict:
    stmt = select(Project).where(Project.user_id == user.id, Project.status != "deleted")
    if q:
        stmt = stmt.where(Project.title.ilike(f"%{q}%"))
    total = (await session.execute(select(func.count()).select_from(stmt.subquery()))).scalar() or 0
    rows = (
        await session.execute(
            stmt.order_by(Project.updated_at.desc(), Project.id.desc()).limit(limit).offset(offset)
        )
    ).scalars().all()
    cards = await _comic_cards(session, list(rows))
    items = [project_out(p, cards[p.id]) for p in rows]
    # p12：列表只给首页卡片 / 任务铃 / 画布选项目用，不带整份剧本原文和草稿（上传剧本建的项目
    # seed_text 能有 10 万字，首页有任务时每 2.5 秒拉一次列表）。详情接口 /projects/{id} 照旧给全。
    for item in items:
        item["config"] = slim_list_config(item.get("config"))
    return {"total": total, "items": items}


# 项目列表里不带的大字段（只有工作台用，工作台走详情接口）。PATCH 是合并写，列表少了这些键也不会把它们清掉。
LIST_HEAVY_CONFIG_KEYS = ("seed_text", "story_draft", "story_draft_partial", "storyboard_checkpoints")


def slim_list_config(cfg) -> dict:
    """项目列表用的 config：去掉 LIST_HEAVY_CONFIG_KEYS（纯函数，不改原对象）。"""
    if not isinstance(cfg, dict):
        return {}
    return {k: v for k, v in cfg.items() if k not in LIST_HEAVY_CONFIG_KEYS}


_COMFY_VIDEO_PREFIX = "__comfy_workflow__:"


async def _default_comfy_video_model(session: AsyncSession, user_id: str) -> str | None:
    """11-27：新建项目默认用账号里的 ComfyUI H3 视频工作流（U24）。

    拆分镜按项目视频模型决定拆法（H3 官方 15 秒一组、每组 4–5 镜 / 普通分镜 5–12 秒一镜），
    新建时 config 里没有 video_model，拆分镜就按普通分镜拆，出片再换 U24 就对不上，只能重拆。
    只挑账号级（project_id 为空，排除接戏修复等自动建的工作流）、启用、带 MiniMax H3 节点的视频工作流，
    最近更新的优先；一个都没有就不填，照旧走系统默认视频模型。
    """
    from app.models import ComfyWorkflow
    from app.services import comfyui as comfy_service

    rows = (
        await session.execute(
            select(ComfyWorkflow)
            .where(
                ComfyWorkflow.user_id == user_id,
                ComfyWorkflow.output_type == "video",
                ComfyWorkflow.project_id.is_(None),
            )
            .order_by(ComfyWorkflow.updated_at.desc())
        )
    ).scalars().all()
    for row in rows:
        if row.enabled is False:
            continue
        if comfy_service.is_h3_video_workflow(row.workflow_json or {}):
            return _COMFY_VIDEO_PREFIX + row.id
    return None


async def _library_canvas(session: AsyncSession, user_id: str, asset_ids: list[str]) -> dict:
    graph = blank_graph()
    if not asset_ids:
        return graph
    ids = list(dict.fromkeys(asset_ids))
    media = {"image": ("asset_url", "图片"), "video": ("video_url", "视频"), "audio": ("audio_url", "音频")}
    assets = await session.scalars(select(Asset).where(
        Asset.id.in_(ids), Asset.user_id == user_id, Asset.deleted_at.is_(None), Asset.type.in_(list(media)),
    ))
    owned = {a.id: a for a in assets if a.cdn_url or a.url}
    if len(owned) != len(ids):
        raise HTTPException(422, "部分素材已不可用，请刷新素材库后重新选择。")
    columns = 2 if len(ids) == 4 else min(len(ids), 3 if len(ids) <= 9 else 4)
    for i, asset_id in enumerate(ids):
        a = owned[asset_id]
        key, kind = media[a.type]
        graph["nodes"].append({
            "id": f"asset-{a.id}", "type": "project_asset",
            "position": {"x": i % columns * 540 + 24, "y": i // columns * 660 + 48},
            "data": {
                "asset_kind": a.type, "asset_id": a.id, key: a.cdn_url or a.url,
                "label": a.title or f"{kind} {i + 1}", "status": "succeeded",
                "params": {"ratio": f"{a.width}:{a.height}" if a.width and a.height else "16:9"},
                "library_source": {"label": "素材库", "asset_id": a.id, "project_id": a.project_id},
            },
        })
    return graph


@router.post("", summary="新建项目")
async def create_project(body: ProjectIn, user: CurrentUser, session: SessionDep) -> dict:
    graph = await _library_canvas(session, user.id, body.canvas_asset_ids)
    # 项目类型 = 题材。未知值回退到首项，不报错——前端还没跟上时也能创建。
    if await is_enabled_type(session, body.type):
        ptype = body.type
    else:
        ptype = await first_enabled_key(session) or PROJECT_TYPES[0]
    # 制作风格同理：未知值回退到首项（'3d'）
    pstyle = body.prod_style if body.prod_style in PROJECT_STYLES else PROJECT_STYLES[0]
    # 新项目默认不做额外画面质检，避免一创建就产生质检模型调用和耗时。
    config = {"stage": "script", "clip_qa": False, **(body.config or {})}
    # 11-27：没指定视频模型时默认用账号里的 ComfyUI H3 工作流（U24），拆分镜一开始就按 15 秒组拆。
    if not config.get("video_model"):
        try:
            default_video = await _default_comfy_video_model(session, user.id)
        except Exception:  # noqa: BLE001 - 只是挑默认值，挑不出来不能挡住新建项目
            logger.warning("挑默认 ComfyUI 视频工作流失败，新项目不填视频模型", exc_info=True)
            default_video = None
        if default_video:
            config["video_model"] = default_video
    project = Project(
        user_id=user.id,
        type=ptype,
        prod_style=pstyle,
        shot_tier=body.shot_tier,
        title=body.title[:128] or "未命名项目",
        description=body.description,
        config_json=config,
    )
    session.add(project)
    await session.flush()
    session.add(
        ProjectCanvas(
            project_id=project.id,
            layout_json={},
            viewport_json=graph["viewport"],
            graph_json=graph,
            revision=0,
        )
    )
    return {"project": project_out(project, await _comic_card(session, project))}


@router.get("/types", summary="可用题材")
async def list_project_type_options(user: CurrentUser, session: SessionDep) -> dict:
    # 只出启用项；停用的题材仍能打开老项目，但不能新建。
    rows = await list_project_types(session)
    return {"items": [{"key": r.key, "label": r.label} for r in rows]}


@router.get("/{project_id}/tasks", summary="本项目的历史任务与消费")
async def list_project_tasks(
    project_id: str, user: CurrentUser, session: SessionDep, limit: int = 100
) -> dict:
    """这个项目跑过的任务：类型 / 状态 / 时间 / 报价 / 实际结算。

    `task_runs.payload` 是 JSON 快照，任务都带 `project_id` —— 直接按它筛，
    不另建关联表（记录本来就是给复现用的，别为了查询再抄一份）。
    """
    p = await _own(session, user, project_id)
    rows = (
        (
            await session.execute(
                select(TaskRun)
                .where(TaskRun.payload["project_id"].as_string() == p.id)
                .order_by(TaskRun.created_at.desc())
                .limit(max(1, min(500, limit)))
            )
        )
        .scalars()
        .all()
    )
    items = [task_out(t) for t in rows]
    settled = [t.credits_settled for t in rows if t.credits_settled is not None]
    by_type: dict[str, float] = {}
    for t in rows:
        if t.credits_settled is None:
            continue
        by_type[t.task_type] = round(by_type.get(t.task_type, 0.0) + float(t.credits_settled), 2)
    return {
        "items": items,
        "summary": {
            "count": len(items),
            # 报价合计：只算没结算的也照报（用户问「大概花了多少」时口径要一致）
            "quoted": round(sum(float(t.credits_quoted or 0) for t in rows), 2),
            "settled": round(sum(float(x) for x in settled), 2),
            "pending": len([t for t in rows if t.credits_settled is None]),
            "by_type": by_type,
        },
    }


@router.get("/{project_id}", summary="项目详情")
async def get_project(
    project_id: str,
    user: CurrentUser,
    session: SessionDep,
    include_card: bool = Query(True),
) -> dict:
    p = await _own(session, user, project_id)
    card = await _comic_card(session, p) if include_card else None
    return {"project": project_out(p, card)}


@router.patch("/{project_id}", summary="改项目")
async def patch_project(
    project_id: str, body: ProjectPatch, user: CurrentUser, session: SessionDep
) -> dict:
    p = await _own(session, user, project_id, lock=True)
    other_fields = [
        name for name in body.model_fields_set if name != "config" and getattr(body, name) is not None
    ]
    if not other_fields and is_ui_state_only_config(body.config):
        # 只改了界面状态（停在哪一步）：照存，但不刷新「更新时间」（W2）
        new_config = _merge_project_config(p.config_json, body.config or {})
        if new_config != (p.config_json or {}):
            await _save_config_keep_updated_at(session, p, new_config)
        return {"project": project_out(p, await _comic_card(session, p))}
    if body.title is not None:
        p.title = body.title[:128] or p.title
    if body.description is not None:
        p.description = body.description
    if body.status is not None:
        p.status = body.status
    if body.cover_url is not None:
        # 空串 = 恢复「自动取第一张资产图」，不是把封面设成空图
        p.cover_url = body.cover_url.strip() or None
    if body.type is not None and await is_enabled_type(session, body.type):
        p.type = body.type
    if body.prod_style is not None and body.prod_style in PROJECT_STYLES:
        p.prod_style = body.prod_style
    if body.shot_tier is not None:
        p.shot_tier = body.shot_tier
    if body.config is not None:
        old_style = _effective_style(p.config_json, getattr(p, "prod_style", None))
        old_neg = _effective_style_negative(p.config_json, getattr(p, "prod_style", None))
        p.config_json = _merge_project_config(p.config_json, body.config)
        # 风格是在剧本分析时**烘进**资产 prompt 的（见 handlers/comic.py），
        # 光改 config 不会影响已烘入的旧 prompt，这里把待生成资产的风格就地重拼。
        if "style_prompt" in body.config or "style_negative" in body.config:
            new_style = _effective_style(p.config_json, getattr(p, "prod_style", None))
            new_neg = _effective_style_negative(p.config_json, getattr(p, "prod_style", None))
            if new_style != old_style or new_neg != old_neg:
                await _restyle_assets(session, p, old_style, new_style, new_neg)
    await session.flush()
    return {"project": project_out(p, await _comic_card(session, p))}


@router.post("/{project_id}/qa-lessons/clear", summary="清空本项目的历史质检教训")
async def clear_qa_lessons(
    project_id: str, user: CurrentUser, session: SessionDep
) -> dict:
    """把 config_json.qa_lessons 清空，让这个项目回到干净提示词。

    历史教训是只增不删的（满 10 条挤掉最旧的）；问题已经修好后想从零开始就调这里。
    """
    p = await _own(session, user, project_id, lock=True)
    cfg = dict(p.config_json or {})
    cleared = len(cfg.get("qa_lessons") or [])
    cfg["qa_lessons"] = []
    p.config_json = cfg
    await session.flush()
    return {"ok": True, "cleared": cleared}


@router.post("/{project_id}/qa-candidates", summary="把这次满意的做法/发现的问题沉淀成题材候选规则")
async def submit_qa_candidate(
    project_id: str, body: QaCandidateIn, user: CurrentUser, session: SessionDep
) -> dict:
    """工作台片段上点「沉淀到题材」走这里。

    和质检打回共用同一个候选池、同一套采纳/撤销；kind=good（满意的做法）或 issue（手动记的问题）。
    进池只是「待采纳」，要管理员在后台确认才写进该题材对应阶段的提示词。
    """
    p = await _own(session, user, project_id)
    note = (body.note or "").strip()
    if not note:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "请先填写反馈内容")
    if len(note) > qa_pool.RULE_MAX:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, f"反馈内容请控制在 {qa_pool.RULE_MAX} 字以内")
    kind = body.kind if body.kind in qa_pool.KINDS else qa_pool.KIND_GOOD
    row = await qa_pool.record_candidate(
        session,
        project_type=p.type,
        stage=body.stage,
        note=note,
        project_id=p.id,
        kind=kind,
    )
    if row is None:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "这句话没法记下来，换一句试试")
    return {"candidate": qa_pool.candidate_out(row)}


def _effective_style(config: dict | None, prod_style: str | None = None) -> str:
    """项目当前生效的画面风格（与 handlers/comic.py 的 _style_of 同一口径，见 services/style_presets.py）。"""
    return style_presets.effective_style(config, prod_style)


def _effective_style_negative(config: dict | None, prod_style: str | None = None) -> str:
    """项目当前生效的画面风格负向词（与 handlers/comic.py 的 _style_negative_of 同一口径）。"""
    return style_presets.effective_style_negative(config, prod_style)


def _project_ratio(config: dict | None) -> str:
    """项目画幅；与全局视频默认值保持一致。"""
    cfg = config or {}
    return str(cfg.get("aspect_ratio") or cfg.get("ratio") or "16:9").strip()


def _text_only_models(cfg: dict, model_str: str | None = None) -> dict[str, str]:
    """只调文本模型的任务（拆镜 / 生成片段提示词）用的 `models`。

    任务卡会把 `models` 里每个场景都列出来，所以这里绝不能把项目里配的图像 / 视频模型
    也塞进去 —— 不然看着像「生成分镜也调了图像和视频」（用户当成 bug 提过两次）。
    """
    text_model = model_str or cfg.get("text_model")
    return {"text_generation": text_model} if text_model else {}


def _video_only_models(cfg: dict, model_str: str | None = None, *, episode_id: str | None = None) -> dict[str, str]:
    """视频场景的模型映射；需要合成首帧的入口还要合入图片模型。"""
    episode_models = cfg.get('episode_video_models') or {}
    video_model = model_str or (episode_models.get(episode_id) if episode_id else None) or cfg.get("video_model")
    return {"video_generation": video_model} if video_model else {}


def _image_only_models(cfg: dict, model_str: str | None = None) -> dict[str, str]:
    image_model = model_str or cfg.get("image_model")
    return {"image_generation": image_model} if image_model else {}


async def _people_names(session, project_id: str) -> list[str]:
    """项目里的角色名 —— 场景出图要把提到这些名字的从句删掉（场景必须是空镜）。"""
    rows = (
        await session.execute(
            select(ProjectAsset.name).where(
                ProjectAsset.project_id == project_id,
                ProjectAsset.kind == "character",
            )
        )
    ).scalars().all()
    return [name for name in rows if name]


async def _restyle_assets(
    session, project: Project, old_style: str, new_style: str, negative: str = ""
) -> None:
    """把资产的旧画风换成新画风，并让已出图资产进入待重出。

    正在生成的资产跳过，避免生成完成后又把新图标回待重出。

    出图提示词现在是**服务端按模板拼装**的（见 services/image_prompt.py），风格写在
    拼装结果里 —— 所以有描述的行直接按新风格重拼一遍；没有描述的老行退回「换前缀」，
    且只换**仍以旧风格开头**的（用户在资产详情里手改过的原样保留）。
    """
    rows = (
        await session.execute(
            select(ProjectAsset).where(
                ProjectAsset.project_id == project.id,
                ProjectAsset.status != "generating",
            )
        )
    ).scalars().all()
    names = await _people_names(session, project.id)
    for a in rows:
        before = a.prompt or ""
        if (a.description or "").strip():
            # 与出图 handler 同一份拼装；不再拼「元素提取模板」
            a.prompt = build_asset_image_prompt(
                a.kind,
                a.description,
                name=a.name,
                style=new_style,
                negative=negative,
                people_names=names,
                style_reference=bool(
                    storage.style_reference_url(
                        str((project.config_json or {}).get("style_key") or "")
                    )
                ),
            )
        elif a.prompt and a.prompt.startswith(old_style):
            a.prompt = new_style + a.prompt[len(old_style):]
        if a.status == "ready" and (a.prompt or "") != before:
            a.status = "pending"


@router.post("/batch-delete", summary="批量删除项目")
async def batch_delete_projects(
    body: ProjectBatchIds, user: CurrentUser, session: SessionDep
) -> dict:
    ids = [i for i in dict.fromkeys(body.ids) if i]
    if not ids:
        return {"ok": True, "deleted": 0}
    rows = (
        await session.execute(
            select(Project).where(
                Project.user_id == user.id,
                Project.id.in_(ids),
                Project.status != "deleted",
            )
        )
    ).scalars().all()
    for p in rows:
        p.status = "deleted"
    await session.flush()
    return {"ok": True, "deleted": len(rows)}


@router.delete("/{project_id}", summary="删除项目")
async def delete_project(project_id: str, user: CurrentUser, session: SessionDep) -> dict:
    p = await _own(session, user, project_id)
    p.status = "deleted"
    await session.flush()
    return {"ok": True}


# ------------------------------------------------------------------ 剧本
@router.get("/{project_id}/script", summary="剧本分析结果")
async def get_script(
    project_id: str,
    user: CurrentUser,
    session: SessionDep,
    include_raw: bool = Query(True),
) -> dict:
    p = await _own(session, user, project_id)
    script_stmt = select(ProjectScript)
    if not include_raw:
        script_stmt = script_stmt.options(defer(ProjectScript.raw_text))
    rows = (
        await session.execute(
            script_stmt
            .where(ProjectScript.project_id == p.id)
            .order_by(ProjectScript.created_at.desc())
        )
    ).scalars().all()
    summary = next((r for r in rows if r.kind == "summary"), None)
    characters = next((r for r in rows if r.kind == "characters"), None)
    episodes = (
        await session.execute(
            select(ProjectEpisode)
            .where(ProjectEpisode.project_id == p.id)
            .order_by(ProjectEpisode.index.asc())
        )
    ).scalars().all()
    return {
        "raw_text": summary.raw_text if summary and include_raw else None,
        "summary": summary.content_json if summary else None,
        "characters": (characters.content_json or {}).get("characters", []) if characters else [],
        "episodes": [episode_out(e) for e in episodes],
    }


_STORY_SYSTEM = """你是短剧编剧。用户给你一个想法，你把它写成符合项目制作形态、能直接开拍、也能继续拆成分镜的短剧故事稿。

要求：
- 只输出故事稿正文（纯文本），不要 JSON、不要 markdown 标题、不要任何解释
- 用「第N集 小标题」分集；用户指定时长、集数和结尾形式时严格服从，未指定时才按每集45–70秒构思。
- 用户要求逐段时长时，每个动作段前明确标注起止时间，连续不重叠，总和等于目标时长；不能只列一个时长数组而正文不分段。
- 开头用可见异常或具体目标建立关注，动作改变处境，反转由前面出现过的事实支持；结尾兑现本集主要冲突，不强制悬念。
- 每集先写一行场景信息：`【场景：地点 / 时间 / 氛围】`
- 每集必须有可见行动，台词仅在剧情需要或用户要求时出现，允许无对白：
  - 动作画面行写成 `△ 角色做了什么、表情和画面里看得见的变化`
  - 台词写成 `角色名：台词`，有情绪时可以写 `角色名（情绪）：台词`
  - 每个场景至少写清 1 个关键动作画面；对话前后要有必要的动作、表情或环境变化，
    不要只靠台词推进，动作要具体、可见、可画，不要只写心理活动
- 每集要交代清楚：谁、在哪、发生了什么、结果是什么
- 同一车辆、房间、道具的类型、结构、颜色与功能保持一致，不能为反转临时改变物件。
- 持物、格挡、接触与移动必须可执行：交代物件在哪只手、何时松开或换手；一只手不能同时完成互斥动作。
- 文戏用观察、停顿、视线和选择呈现情绪变化；武戏写清发起、应对、接触、受力和落点，每段只保留时长能承载的动作。
- 关键道具只使用一份固定外观，场景描述只交代摆放和空间关系，不另造一套外观。不能依靠生成纸面或屏幕上的复杂文字完成剧情解释。
- 完稿前自行核对动作时长、持物交接、人物知识变化与伏笔回收，修正矛盾后只输出最终正文。
- 不要写旁白解说、不要写「镜头 1」这类分镜术语和运镜，也不要直接写「首帧提示词 / 视频提示词」
- 不要编造用户想法里没有的品牌、IP、真人姓名
"""

_STORY_NARRATION_ADDENDUM = """
## 剧本形式：旁白剧本（覆盖上面「不要写旁白解说」一条）
- 以第三人称旁白为主线讲故事，旁白写成 `旁白（VO）：…`，每条一到两句、约 15–30 字，一个镜头内能念完。
- 每条旁白前后配一行 `△` 可见动作画面；不许连续三条以上旁白没有动作行。
- 角色台词只保留推动剧情的关键几句，写成 `角色名（情绪）：台词`。
"""


def _story_system(cfg: dict) -> str:
    """首页选「旁白剧本」时追加旁白规则；默认（对白剧本）保持原提示词不变。"""
    return _STORY_SYSTEM + (_STORY_NARRATION_ADDENDUM if cfg.get("script_mode") == "narration" else "")


@router.post("/{project_id}/ideate", summary="按一句话想法写故事")
async def ideate_story(
    project_id: str, body: StoryIdeaIn, user: CurrentUser, session: SessionDep
) -> dict:
    """一句话想法 → 一份可开拍的短剧故事稿。

    同步返回、**不落库**：结果只是填进原文框让用户改，改完再点「开始分析」。
    这是写文案不是生成动作，所以不走任务队列（同 optimize_fragment）。
    工作台现在优先用下面的 /ideate/stream（边写边显示、停止即中断）；这条留给画布导演和
    后端没重启时的兜底，行为不变。
    """
    p = await _own(session, user, project_id)
    client, entry, messages = await _ideate_prepare(session, p, body)
    result = await ark_chat(
        client,
        model=entry.upstream_model,
        messages=messages,
        temperature=0.85,
    )
    story = (result.text or "").strip()
    if not story:
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, "模型没写出内容，稍后再试一次")
    # 完整写完了：上次留下的半截稿没用了（不刷新更新时间）
    # p13：写故事要等一两分钟，这期间用户可能改过设置：从库里拿最新的（加行锁）再删这一个键，别整块盖回旧快照
    cfg = await reload_config(session, p)
    if STORY_PARTIAL_KEY in cfg:
        cfg.pop(STORY_PARTIAL_KEY, None)
        await _save_config_keep_updated_at(session, p, cfg)
    return {"text": story}


async def _ideate_prepare(session, p: Project, body: StoryIdeaIn):
    """「帮我写故事」两条接口共用：选文本模型 + 拼提示词。没有可用模型时直接 400（中文原因）。"""
    cfg = p.config_json or {}
    entry = await model_catalog.resolve(
        session,
        body.model_str or cfg.get("text_model"),
        scene="text_generation",
    )
    client = get_ark_client(entry.provider_key if entry else None)
    if entry is None or not client.enabled:
        raise HTTPException(
            status.HTTP_400_BAD_REQUEST, "还没有可用的文本模型：请在顶栏「模型服务」里填好文本模型的 API Key；backend\\.env 里 ARK_MOCK=true（演示模式）时要改成 false 并重启后端"
        )
    count = cfg.get("episode_count")
    target = ""
    if type(count) is int and 1 <= count <= 200:
        target = f"目标集数：{count} 集。若想法中明确指定了集数，以想法为准。\n"
    messages = [
        {"role": "system", "content": _story_system(cfg)},
        {
            "role": "user",
            "content": (
                f"画幅：{_project_ratio(cfg)}。所有画面描写按这个画幅构思。\n"
                f"制作形态：{p.prod_style}。视觉方向：{cfg.get('style_prompt') or '服从制作形态'}。\n"
                f"{target}我的想法：{body.idea.strip()}"
            ),
        },
    ]
    return client, entry, messages


@router.post("/{project_id}/ideate/stream", summary="按一句话想法写故事（流式，停止即中断）")
async def ideate_story_stream(
    project_id: str, body: StoryIdeaIn, user: CurrentUser, session: SessionDep
) -> StreamingResponse:
    """W3 / B6（11-25 打磨 4）：「帮我写故事」边写边显示，点停止真的停。

    - SSE 事件：meta / delta / thinking / attempt / done / error（见 services/ideate_stream.py），
      和前端 lib/generationStream.ts 的 streamPost 对得上；思考内容不发给前端；
    - 停止 = 前端断开连接：生成器被取消时连带取消上游请求，模型不再继续写；
    - 同一个项目只保留最新的一次：再点一次会先取消还没写完的上一次；
    - 完整稿不落库：写好的稿由前端填进原文框、存 config.story_draft；
    - 打磨 5：**停止 / 中断 / 出错时把已写出的部分存进 config.story_draft_partial**（带写入时间），
      完整写完时清掉；这一笔不刷新项目的「更新时间」（W2）。下次打开项目，前端在进度框位置显示
      「上次没写完的故事稿」。存稿在推流结束后用独立会话写（请求自己的会话这时已经结束）。
    选模型、拼提示词在开始推流之前做完，没有可用模型时照样是 400 + 中文原因（不会推一半才报错）。
    """
    from app.services import ideate_stream

    p = await _own(session, user, project_id)
    client, entry, messages = await _ideate_prepare(session, p, body)
    model = entry.upstream_model
    project_key = f"ideate:{p.id}"

    async def run(on_delta, on_thinking, on_retry) -> str:
        result = await ark_chat(
            client,
            model=model,
            messages=messages,
            temperature=0.85,
            stream=True,
            on_delta=on_delta,
            on_thinking=on_thinking,
            on_retry=on_retry,
        )
        return result.text or ""

    meta = {"project_id": p.id, "model": getattr(entry, "label", None) or model}
    project_id_for_save = p.id
    idea_for_save = (body.idea or "").strip()

    async def on_finish(status_: str, text: str) -> None:
        await _save_story_partial(project_id_for_save, status_, text, idea=idea_for_save)

    # 推流可能要几十秒：先把这次请求的读事务结束掉，别让数据库连接一直挂着（这里没有写入）
    # 注意：commit 之后不要再读 p / entry 的属性（可能已过期，async 下懒加载会报错），要用的上面都取好了
    await session.commit()

    return StreamingResponse(
        ideate_stream.ideate_events(run, key=project_key, meta=meta, on_finish=on_finish),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


def _story_partial_sessions():
    """存「没写完的故事稿」用的会话工厂。推流结束时请求自己的会话已经关了，要单独开一个。

    测试里换成临时库（tests/conftest.py 默认换成 None = 不存，不碰真实库）。
    """
    from app.db import AsyncSessionLocal

    return AsyncSessionLocal


async def _save_story_partial(project_id: str, status_: str, text: str, *, idea: str = "") -> bool:
    """写 / 清 config.story_draft_partial，不刷新 updated_at。返回这次有没有写库。

    - done：清掉（没有就什么都不做）；
    - stopped / error：有已写出的正文就存（最多 STORY_PARTIAL_MAX_CHARS 字）；一个字都没写出来就不动，
      上次留下的半截稿照旧保留。
    只动这一个键：先在同一个会话里重新读最新的 config 再合并，不会把这期间别的改动盖掉。
    """
    factory = _story_partial_sessions()
    if factory is None:
        return False
    body = (text or "").strip()
    if status_ != "done" and not body:
        return False
    from datetime import timezone as _tz

    async with factory() as s:
        # p13：加行锁读，和用户改设置的 PATCH 排队（SQLite 会忽略，写入本来就是串行的）
        p = await s.get(Project, project_id, with_for_update=True)
        if p is None:
            return False
        cfg = dict(p.config_json or {})
        if status_ == "done":
            if STORY_PARTIAL_KEY not in cfg:
                return False
            cfg.pop(STORY_PARTIAL_KEY, None)
        else:
            cfg[STORY_PARTIAL_KEY] = {
                "text": body[:STORY_PARTIAL_MAX_CHARS],
                "status": "error" if status_ == "error" else "stopped",
                "chars": len(body),
                "idea": idea,
                "saved_at": datetime.now(_tz.utc).isoformat(),
            }
        await _save_config_keep_updated_at(s, p, cfg)
        await s.commit()
    logger.info("帮我写故事：%s 项目 %s 的半截稿（%s 字）", "清掉" if status_ == "done" else "存下", project_id, len(body))
    return True


@router.delete("/{project_id}/ideate/partial", summary="丢弃上次没写完的故事稿")
async def discard_story_partial(project_id: str, user: CurrentUser, session: SessionDep) -> dict:
    """丢弃残稿并结束首页的自动扩写，不刷新更新时间。"""
    p = await _own(session, user, project_id, lock=True)
    cfg = dict(p.config_json or {})
    removed = STORY_PARTIAL_KEY in cfg
    if removed:
        cfg.pop(STORY_PARTIAL_KEY, None)
        if cfg.get("seed_kind") == "ai":
            cfg["seed_ideated"] = True
        await _save_config_keep_updated_at(session, p, cfg)
    return {"ok": True, "removed": removed}


def _docx_text(raw: bytes) -> str:
    """docx → 纯文本：它就是个 zip，取 word/document.xml，按段落拼 <w:t>。

    不引 python-docx —— 我们只要正文文字，拆 XML 足够，也少一个依赖。
    """
    import io
    import re
    import zipfile
    from html import unescape

    with zipfile.ZipFile(io.BytesIO(raw)) as z:
        xml = z.read("word/document.xml").decode("utf-8", errors="ignore")
    lines: list[str] = []
    for para in xml.split("</w:p>"):
        runs = re.findall(r"<w:t[^>]*>(.*?)</w:t>", para, flags=re.S)
        line = unescape("".join(runs)).strip()
        if line:
            lines.append(line)
    return "\n".join(lines)


@router.post("/{project_id}/script-file", summary="读剧本文件（txt / docx）")
async def read_script_file(
    project_id: str, body: ScriptFileIn, user: CurrentUser, session: SessionDep
) -> dict:
    """把上传的剧本读成纯文本，填进原文框。

    只读文本、**不落库**：用户确认无误后再点「开始分析」（那条才写数据）。
    txt/md 前端自己就读了，这里主要兜 docx。
    """
    import base64

    await _own(session, user, project_id)
    try:
        raw = base64.b64decode(body.data_base64, validate=False)
    except Exception:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "文件内容读不出来")
    if len(raw) > 8 * 1024 * 1024:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "文件太大了（超过 8MB）")
    name = (body.filename or "").lower()
    try:
        text = _docx_text(raw) if name.endswith(".docx") else raw.decode("utf-8", errors="ignore")
    except Exception as exc:  # noqa: BLE001 —— 解析失败要让用户看到原因
        # p13：原来把 Python 的英文报错（File is not a zip file / KeyError…）直接给用户看。原文进日志，给用户一句人话
        logger.info("读剧本文件失败 %s：%s: %s", body.filename, type(exc).__name__, exc)
        raise HTTPException(
            status.HTTP_400_BAD_REQUEST,
            "这个文件读不出来：可能已经损坏，或者其实是老的 .doc / .wps 格式。"
            "请用 Word 打开后「另存为」.docx 或 .txt 再上传，或者直接把文字复制粘贴进来",
        ) from exc
    text = text.strip()
    if not text:
        raise HTTPException(
            status.HTTP_400_BAD_REQUEST, "没读出文字（如果是扫描件 / 图片版，请先转成文本）"
        )
    # 与 AnalyzeIn.raw_text 的上限一致：长篇小说的后文不能在读取这一步就被截掉
    return {"text": text[:1_000_000]}


# ---------------------------------------------------------------- p13：同一个操作连点两次不建两条任务
# 剧本分析、拆分镜、单张出图、写片段提示词都是「点一下建一条任务、任务里调模型（花钱）」。前端按钮会变灰，
# 但手快连点、两个标签页同时点、网络慢时再点一次，后端以前照单全收：两条任务各花一次钱，
# 拆分镜两条同时跑还会往同一集里插两份分镜。这里在建任务前看一眼「同一个东西是不是已经有一条在排队 / 在跑」，
# 有就回 409 + 一句人话，不建第二条。先把项目这一行锁住（PostgreSQL 行锁 / SQLite 写锁），两个并发请求也会排队。
DUPLICATE_HINT = "想换设置重来：先到右上角任务中心把正在跑的那条取消，再点一次"


async def _active_project_tasks(session, user, project_id: str, task_types: tuple[str, ...],
                                episode_id: str | None = None) -> list:
    """这个项目里还没结束的这几类任务。测试替身 / 查不了时返回 []（照常建任务，和以前一样）。"""
    uid = getattr(user, "id", None)
    if not uid or getattr(session, "execute", None) is None:
        return []
    try:
        await session.execute(
            update(Project).where(Project.id == project_id)
            .values(updated_at=Project.updated_at)
            .execution_options(synchronize_session=False)
        )
        stmt = select(TaskRun).where(
            TaskRun.user_id == uid,
            TaskRun.domain == "comic",
            TaskRun.task_type.in_(task_types),
            TaskRun.status.in_(ACTIVE_STATUSES),
            TaskRun.payload["project_id"].as_string() == project_id,
        )
        if episode_id:
            stmt = stmt.where(TaskRun.payload["episode_id"].as_string() == episode_id)
        return list((await session.execute(stmt)).scalars().all())
    except Exception:  # noqa: BLE001 - 查重只是防连点，查不了不拦用户
        logger.warning("查重复任务失败，照常建任务 project=%s types=%s", project_id, task_types, exc_info=True)
        return []


def duplicate_task_reason(kind: str, active: list, *, asset_id: str | None = None, asset_ready: bool = False,
                          clip_ids: list[str] | None = None, force: bool = False) -> str | None:
    """已经有一条在跑的同类任务 → 返回给用户看的 409 文案；没有 → None。纯函数（测试直接调）。"""
    rows = [t for t in (active or []) if t is not None]
    if not rows:
        return None
    types = {getattr(t, "task_type", "") for t in rows}
    if kind == "analyze":
        if "analyze_script" in types:
            return "这个项目的剧本分析（或重新提取素材）还在进行中，已经在用文本模型了，不用再点。" + DUPLICATE_HINT
        return None
    if kind == "storyboard":
        if "generate_storyboard" in types:
            return "这一集已经在拆分镜了，不用再点（再建一条会多花一次文本额度，还会拆出两份分镜）。" + DUPLICATE_HINT
        if "auto_episode" in types:
            return "这一集正在「一键成片」（拆分镜 → 写提示词 → 出片），这时不能再单独拆分镜。要重拆，先到右上角任务中心把一键成片取消"
        if force and types & {"render_episode", "render_fragment"}:
            return ("这一集还有出片任务在跑，现在重新拆分镜会把正在出片的分镜删掉。"
                    "等出片结束，或者先在时间轴上点「停止出片」，再重新拆")
        return None
    if kind == "asset":
        for task in rows:
            if getattr(task, "task_type", "") != "extract_assets":
                continue
            ids = (getattr(task, "payload", None) or {}).get("asset_ids") or []
            if (asset_id and asset_id in ids) or (not ids and not asset_ready):
                return "这张图正在生成，等它出来就行，不用再点（再点会多花一次出图额度）。" + DUPLICATE_HINT
        return None
    if kind == "clip_prompt":
        wanted = set(clip_ids or [])
        for task in rows:
            if getattr(task, "task_type", "") != "generate_clip_prompt":
                continue
            theirs = set((getattr(task, "payload", None) or {}).get("clip_ids") or [])
            if not wanted or not theirs or wanted & theirs:
                return ("所选片段的提示词正在写（文本模型在跑），等它写完再改，不用再点。"
                        "再建一条会多花一次文本额度，两条还会互相覆盖。" + DUPLICATE_HINT)
        return None
    return None


@router.post("/{project_id}/analyze", summary="开始剧本分析（建任务）")
async def analyze(project_id: str, body: AnalyzeIn, user: CurrentUser, session: SessionDep) -> dict:
    p = await _own(session, user, project_id)
    reason = duplicate_task_reason("analyze", await _active_project_tasks(session, user, p.id, ("analyze_script",)))
    if reason:
        raise HTTPException(status.HTTP_409_CONFLICT, reason)
    task = await task_svc.create_task(
        session,
        user,
        domain="comic",
        task_type="analyze_script",
        payload={
            "project_id": p.id,
            "raw_text": body.raw_text,
            "episode_count": body.episode_count,
            "model_str": body.model_str,
            "assets_only": body.assets_only,
        },
        max_attempts=2,
    )
    return {"task": task_out(task)}


async def _lock_episode_render_submission(session: AsyncSession, episode_id: str) -> None:
    if session.get_bind().dialect.name == "sqlite":
        await session.execute(
            update(ProjectEpisode).where(ProjectEpisode.id == episode_id)
            .values(updated_at=ProjectEpisode.updated_at)
        )
    else:
        await session.execute(
            select(ProjectEpisode.id).where(ProjectEpisode.id == episode_id).with_for_update()
        )


async def _ensure_episode_render_idle(
    session: AsyncSession, user_id: str, episode_id: str, fragment_ids: list[str] | None = None,
    *, follow_chain: bool = False,
) -> None:
    await _lock_episode_render_submission(session, episode_id)
    active = (
        await session.execute(
            select(TaskRun).where(
                TaskRun.user_id == user_id,
                TaskRun.domain == "comic",
                TaskRun.task_type.in_(("auto_episode", "render_episode", "render_fragment")),
                TaskRun.status.in_(ACTIVE_STATUSES),
                TaskRun.payload["episode_id"].as_string() == episode_id,
                or_(
                    TaskRun.payload["mode"].as_string().is_(None),
                    TaskRun.payload["mode"].as_string() == "video",
                ),
            )
        )
    ).scalars().all()
    if not active and not fragment_ids:
        return
    requested = set(fragment_ids or [])
    if requested:
        current_clips = select(ProjectClip.id).where(
            ProjectClip.episode_id == episode_id, ProjectClip.is_current.is_(True),
        )
        stmt = select(
            ProjectFragment.id, ProjectFragment.clip_id, ProjectFragment.clip_index,
        ).where(
            ProjectFragment.episode_id == episode_id,
            or_(ProjectFragment.clip_id.is_(None), ProjectFragment.clip_id.in_(current_clips)),
        )
        if not active:
            stmt = stmt.where(ProjectFragment.id.in_(requested))
        members = (await session.execute(stmt)).all()
        if not requested.issubset(fid for fid, _, _ in members):
            raise HTTPException(status.HTTP_409_CONFLICT, "所选分镜已变化，请刷新后重新选择。")
        if not active:
            return
        by_id = {fid: (cid, index) for fid, cid, index in members if cid}

        def include_gaps(ids):
            # 在首轮调度写入 render_scope_ids 前，连续多选也已占用中间的片段。
            indexes = {by_id[fid][1] for fid in ids if fid in by_id}
            if len(indexes) > 1:
                start, end = min(indexes), max(indexes)
                ids.update(fid for fid, (_, i) in by_id.items() if start < i < end)

        if requested.issubset(by_id):
            if follow_chain:
                include_gaps(requested)
            clip_ids = {by_id[fid][0] for fid in requested}
            # A render can cover the full clip, even when submitted with one member.
            requested = {fid for fid, (cid, _) in by_id.items() if cid in clip_ids}
            active_ids = {task.id for task in active}
            for task in active:
                payload = task.payload or {}
                result = task.result or {}
                if task.task_type == "auto_episode" and result.get("phase") in ("prompts", "render"):
                    children = result.get("render_children") or {}
                    if result.get("prompt_active_id") in clip_ids:
                        break
                    target_ids = result.get("prompt_target_ids")
                    pending = set(target_ids or []) - set(result.get("prompt_done_ids") or [])
                    if result.get("phase") == "prompts" and (
                        target_ids is None or not pending.isdisjoint(clip_ids)
                    ):
                        break
                    # Active child tasks are checked separately by their actual scope.
                    if all(clip_id not in children or children[clip_id] not in active_ids for clip_id in clip_ids):
                        continue
                scope = set(payload.get("fragment_ids") or [])
                if payload.get("fragment_id"):
                    scope.add(payload["fragment_id"])
                if payload.get("follow_chain") and not payload.get("render_parent_id") and not result.get("render_scope_ids"):
                    include_gaps(scope)
                # p11：连续生成扩进来的段（只记在 result.render_scope_ids）也算这条任务的范围，防止同一段被提交两次
                scope.update(str(x) for x in (result.get("render_scope_ids") or []) if x)
                if task.task_type == "render_fragment" or payload.get("render_parent_id"):
                    if scope and scope.isdisjoint(requested):
                        continue
                break
            else:
                return
    raise HTTPException(status.HTTP_409_CONFLICT, "所选分镜已有生成任务，请等待该分镜完成")


@router.post(
    "/{project_id}/episodes/{episode_id}/auto",
    summary="一键生成整集（自动编片段 + 写提示词 + 出片）",
)
async def auto_episode(
    project_id: str,
    episode_id: str,
    body: RenderEpisodeIn,
    user: CurrentUser,
    session: SessionDep,
) -> dict:
    """一键生成整集：拆镜 → 自动编片段 → 逐片段写提示词 → 逐片段出片。

    与「生成本集」（render_episode）的区别：那条只拆镜 + 出片，**片段编排要用户自己点**；
    这条会把还没编片段的分镜按「相邻镜头时长不超一次生成上限」自动编好，再走同一套
    逐片段写提示词 + 出片。已经手动编过的片段不动。
    """
    p = await _own(session, user, project_id)
    ep = await session.get(ProjectEpisode, episode_id)
    if ep is None or ep.project_id != p.id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "分集不存在")
    if body.mode == "video":
        await _ensure_episode_render_idle(session, user.id, ep.id)
        await resync_ai_character_voices(session, p.id)
    target_fragment_ids: list[str] | None = None
    if body.start_clip_index is not None:
        target_fragment_ids = list(
            (
                await session.execute(
                    select(ProjectFragment.id).where(
                        ProjectFragment.episode_id == ep.id,
                        ProjectFragment.clip_index >= body.start_clip_index,
                    )
                )
            ).scalars().all()
        )
        if not target_fragment_ids:
            raise HTTPException(
                status.HTTP_400_BAD_REQUEST,
                f"分镜 {body.start_clip_index} 及之后没有可生成的内容",
            )
    # 一键生成是用户对整集的明确重试授权。之前因为切模型前留下的 failed_hard
    # 不会进入候选，任务会一秒“成功”成 0/N；这里先把旧硬失败恢复成 pending。
    await _revive_failed_renders(
        session,
        p.id,
        ep.id,
        fragment_ids=target_fragment_ids,
        all_in_episode=target_fragment_ids is None,
    )
    models = dict(_text_only_models(p.config_json or {}))
    models.update(_image_only_models(p.config_json or {}))
    models.update(_video_only_models(p.config_json or {}, body.model_str, episode_id=ep.id))
    task = await task_svc.create_task(
        session,
        user,
        domain="comic",
        task_type="auto_episode",
        payload={
            "project_id": p.id,
            "episode_id": ep.id,
            "quality_check": body.quality_check,
            "mode": body.mode,
            "first_frame_source": body.first_frame_source,
            "models": models,
            "model_str": body.model_str,
            # 从中间片段往后生成时，绝不清空前面的成片。
            "fresh": body.fresh and body.start_clip_index is None,
            "reuse_prompts": body.reuse_prompts,
            "resolution": body.resolution,
            "size": body.size,
            "ratio": body.ratio or _project_ratio(p.config_json),
            "fragment_ids": target_fragment_ids,
            "start_clip_index": body.start_clip_index,
        },
        max_attempts=1,
    )
    return {"task": task_out(task)}


# ------------------------------------------------------------------ 资产
@router.get("/{project_id}/assets", summary="资产列表")
async def list_project_assets(
    project_id: str,
    user: CurrentUser,
    session: SessionDep,
    kind: str | None = None,
) -> dict:
    p = await _own(session, user, project_id)
    stmt = select(ProjectAsset).where(ProjectAsset.project_id == p.id)
    if kind:
        stmt = stmt.where(ProjectAsset.kind == kind)
    rows = (
        await session.execute(stmt.order_by(ProjectAsset.sort_order.asc()))
    ).scalars().all()
    profiles = await _character_profiles(session, p.id)
    character_order = {
        name: index for index, name in enumerate(sorted(
            profiles, key=lambda name: not bool(re.match(
                r"^(?:男|女)?主角(?:[，,、；;\s]|$)|^主人公(?:[，,、；;\s]|$)",
                profiles[name].get("role", ""),
            )),
        ))
    }
    rows.sort(key=lambda asset: character_order.get(
        asset.name if asset.kind == "character" else "", len(character_order),
    ))
    # 素材图提示词里的风格段 ≠ 项目当前生效风格：卡片上提示「风格与项目不一致，建议重新生成」。
    # 只做标记，不自动重出图（会花钱）；重新生成时 handler 会按当前风格重拼提示词。
    style = _effective_style(p.config_json, getattr(p, "prod_style", None))
    images = await image_ids_by_url(session, user.id, {a.image_url for a in rows if a.image_url})
    items = []
    for a in rows:
        item = project_asset_out(a)
        item["asset_id"] = images.get(a.image_url)
        # 只比「出图时记下的风格 hash」和当前风格 hash（见 style_presets.record_asset_style）
        item["style_stale"] = bool(a.image_url) and style_presets.asset_style_stale_by_hash(
            p.config_json, a.id, style,
        )
        items.append(item)
    return {"items": items}


async def _character_profiles(
    session: AsyncSession, project_id: str
) -> dict[str, dict[str, str]]:
    """最近一次剧本分析里「角色名 -> 人物小传 / 角色定位」。

    资产表不存小传，判配音性别却最需要它（「养父」「亲生母亲」「之妻」），
    所以回查 project_scripts。查不到的就不带小传，不影响推荐。
    """
    row = (
        await session.execute(
            select(ProjectScript)
            .where(
                ProjectScript.project_id == project_id,
                ProjectScript.kind == "characters",
            )
            .order_by(ProjectScript.created_at.desc())
            .limit(1)
        )
    ).scalar_one_or_none()
    out: dict[str, dict[str, str]] = {}
    for c in ((row.content_json or {}).get("characters") if row else None) or []:
        if isinstance(c, dict):
            nm = str(c.get("name") or "").strip()
            if nm:
                out[nm] = {
                    "bio": str(c.get("bio") or ""),
                    "role": str(c.get("role") or ""),
                }
    return out


async def resync_ai_character_voices(session: AsyncSession, project_id: str) -> int:
    """把项目里「AI 推荐」的角色音色按当前规则重算一遍（手动挑的绝不动）。

    音色是分析剧本时按人物小传配好的，存在资产行上。推荐规则改进之后老项目
    还留着旧结果，一键生成资源时顺带刷一遍，省得逐个点「AI 推荐」。
    返回改动的条数。
    """
    profiles = await _character_profiles(session, project_id)
    rows = (
        await session.execute(
            select(ProjectAsset).where(
                ProjectAsset.project_id == project_id,
                ProjectAsset.kind == "character",
                ProjectAsset.voice_source != "manual",
            )
        )
    ).scalars().all()
    changed = 0
    for a in rows:
        # 双保险：查询已经排掉手动挑的，这里再挡一次
        if a.voice_source == "manual":
            continue
        profile = profiles.get((a.name or "").strip(), {})
        want = recommend_voice(
            text=a.audio_text or "",
            name=a.name,
            description=a.description or "",
            bio=profile.get("bio", ""),
            role=profile.get("role", ""),
        )["voice_key"]
        if a.voice_key == want:
            continue
        a.voice_key = want
        a.voice_source = "ai"
        # 已经合成过音频的，音色换了就得重配
        if a.audio_url:
            _invalidate_asset_audio(a)
        changed += 1
    if changed:
        await session.flush()
    return changed


def _invalidate_asset_audio(asset: ProjectAsset) -> None:
    """换音色只清掉旧配音，上传的参考音继续生效。"""
    from app.services.voice_ref import uploaded_voice_url

    if uploaded_voice_url(asset):
        return
    asset.audio_status = "pending"
    asset.audio_url = None
    asset.audio_seconds = None
    asset.audio_asset_id = None


@router.post("/{project_id}/assets", summary="手工新增资产")
async def add_project_asset(
    project_id: str, body: ProjectAssetIn, user: CurrentUser, session: SessionDep
) -> dict:
    p = await _own(session, user, project_id)
    nxt = (
        await session.execute(
            select(func.coalesce(func.max(ProjectAsset.sort_order), 0)).where(
                ProjectAsset.project_id == p.id
            )
        )
    ).scalar() or 0
    style = _effective_style(p.config_json, getattr(p, "prod_style", None))
    style_neg = _effective_style_negative(p.config_json, getattr(p, "prod_style", None))
    style_line = style + (f"；避免：{style_neg}" if style_neg else "")
    is_character = body.kind == "character"
    audio_text = body.audio_text or (f"我是{body.name}。" if is_character else None)
    profiles = await _character_profiles(session, p.id) if is_character else {}
    # 角色默认音色走同一套「AI 推荐」规则：以前硬编成 female_warm，
    # 男角色会被配成女声，详情面板还标着「AI推荐」。
    auto_voice = (
        recommend_voice(
            text=audio_text or "",
            name=body.name,
            description=body.description or "",
            bio=profiles.get(body.name.strip(), {}).get("bio", ""),
            role=profiles.get(body.name.strip(), {}).get("role", ""),
        )["voice_key"]
        if is_character
        else None
    )
    asset = ProjectAsset(
        project_id=p.id,
        kind=body.kind,
        name=body.name[:60],
        description=body.description,
        prompt=body.prompt or f"{style_line}。{body.name}：{body.description or ''}",
        image_prompt_override=(body.prompt or "").strip() or None,
        sort_order=int(nxt) + 1,
        status="pending",
        episode_indexes=sorted({int(n) for n in (body.episode_indexes or []) if int(n) > 0}) or None,
        aliases=_normalize_aliases(body.aliases, name=body.name) or None,
        audio_text=audio_text,
        voice_key=body.voice_key or auto_voice,
        # 没指定就是系统给配的，标成 ai 推荐；指定了才算自己挑的
        voice_source=("manual" if body.voice_key else ("ai" if is_character else None)),
        audio_status="pending" if is_character else "skipped",
    )
    session.add(asset)
    await session.flush()
    return {"asset": project_asset_out(asset)}


@router.get("/{project_id}/assets/{asset_id}/image-prompt", summary="读取完整生图提示词")
async def get_project_asset_image_prompt(
    project_id: str, asset_id: str, user: CurrentUser, session: SessionDep
) -> dict:
    project = await _own(session, user, project_id)
    asset = await session.get(ProjectAsset, asset_id)
    if asset is None or asset.project_id != project.id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "资产不存在")
    prompt, _ = asset_image_params(
        asset, _effective_style(project.config_json, getattr(project, "prod_style", None)),
        _effective_style_negative(project.config_json, getattr(project, "prod_style", None)),
        tuple(await _people_names(session, project.id)),
    )
    return {"prompt": prompt}


def _normalize_aliases(values, *, name: str) -> list[str]:
    from app.services.asset_aliases import normalize_aliases

    return normalize_aliases(values, name=name)


@router.get("/{project_id}/assets/{asset_id}/alias-suggestions", summary="从人物小传找别名（零调用）")
async def suggest_project_asset_aliases(
    project_id: str, asset_id: str, user: CurrentUser, session: SessionDep
) -> dict:
    """11-25 P7-A：老项目没有别名字段，按最近一次剧本分析的人物小传找「又称 / 人称 / 外号 / 叫他『…』」。
    只返回建议，不写库；已经登记的、和别的素材同名的不返回。"""
    from app.services.asset_aliases import aliases_from_bio

    p = await _own(session, user, project_id)
    asset = await session.get(ProjectAsset, asset_id)
    if asset is None or asset.project_id != p.id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "资产不存在")
    if asset.kind != "character":
        return {"aliases": [], "has_bio": False}
    profiles = await _character_profiles(session, p.id)
    bio = str((profiles.get(str(asset.name or "").strip()) or {}).get("bio") or "")
    others = {
        str(n or "").strip()
        for n in (await session.execute(
            select(ProjectAsset.name).where(ProjectAsset.project_id == p.id, ProjectAsset.id != asset.id)
        )).scalars().all()
    }
    current = set(_normalize_aliases(asset.aliases, name=asset.name or ""))
    found = [a for a in aliases_from_bio(bio, asset.name or "") if a not in others and a not in current]
    return {"aliases": found, "has_bio": bool(bio.strip())}


@router.patch("/{project_id}/assets/{asset_id}", summary="改资产")
async def patch_project_asset(
    project_id: str,
    asset_id: str,
    body: ProjectAssetPatch,
    user: CurrentUser,
    session: SessionDep,
) -> dict:
    p = await _own(session, user, project_id)
    asset = await session.get(ProjectAsset, asset_id)
    if asset is None or asset.project_id != p.id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "资产不存在")
    old_name = asset.name
    if body.name is not None:
        asset.name = body.name[:60]
    if body.aliases is not None:
        asset.aliases = _normalize_aliases(body.aliases, name=asset.name or "") or None
    # 画布提交 prompt，工作台提交 image_prompt_override，出图只读取同一份手改稿。
    # 只改名时旧客户端会回传原文，不把未修改的自动稿固化成自定义提示词。
    previous = asset.image_prompt_override
    manual = body.image_prompt_override
    if manual is None and body.prompt is not None and body.prompt.strip() != (previous or asset.prompt or "").strip():
        manual = body.prompt
    if manual is not None:
        asset.image_prompt_override = manual.strip() or None
        if previous != asset.image_prompt_override:
            asset.status = "pending"
        if body.prompt is not None and asset.image_prompt_override:
            asset.prompt = asset.image_prompt_override
    description_changed = (
        body.description is not None
        and body.description != (asset.description or "")
    )
    if body.description is not None:
        asset.description = body.description
    if not asset.image_prompt_override:
        if description_changed or (manual is not None and (previous or body.prompt is not None)):
            style = _effective_style(p.config_json, getattr(p, "prod_style", None))
            negative = _effective_style_negative(p.config_json, getattr(p, "prod_style", None))
            asset.prompt = build_asset_image_prompt(
                asset.kind, asset.description or "", name=asset.name, style=style, negative=negative,
                people_names=await _people_names(session, p.id),
            ) or f"{style}。{asset.name}："
            asset.status = "pending"
        elif old_name != asset.name and (asset.prompt or "").endswith(f"。{old_name}："):
            asset.prompt = asset.prompt.removesuffix(f"{old_name}：") + f"{asset.name}："
    if body.audio_text is not None:
        asset.audio_text = body.audio_text
        # 文案变了，旧配音就对不上了
        asset.audio_status = "pending" if body.audio_text.strip() else "skipped"
    if body.voice_key is not None:
        # 空串 = 「清除」：只解绑，不动已经生成好的配音（那条音频还能播）
        want = body.voice_key or None
        changed = want != asset.voice_key
        asset.voice_key = want
        if changed and want:
            # 换了嗓子，旧配音就不是这个人说的了
            _invalidate_asset_audio(asset)
        if body.voice_source is not None:
            asset.voice_source = body.voice_source if want else None
        elif not want:
            asset.voice_source = None
        elif changed:
            asset.voice_source = "manual"
    if body.ref_urls is not None:
        # 参考图（上传的三视图等）：空数组 = 清掉。生成时会带上它们。
        asset.ref_urls = [u for u in body.ref_urls if u][:6] or None
    if body.image_url is not None:
        # 本地上传 / 素材中心选图：直接落成已就绪，不再走生图；新图记成一套形象（11-27）
        before = asset_image_state(asset)
        if body.image_url and asset.image_url != body.image_url:
            record_new_look(asset, body.image_url, body.look_source or "upload")
        await _use_asset_image(session, p, asset, body.image_url, previous=before)
    if body.audio_url is not None:
        asset.audio_url = body.audio_url or None
        asset.audio_seconds = body.audio_seconds if asset.audio_url else None
        asset.audio_status = "ready" if asset.audio_url else "pending"
        # p13：「⋯ → 上传音频」存的是用户自己的声音，不再是 TTS 配音结果；清掉配音记录，
        # 出片时才认得出这是「上传的声音」并优先拿它做声音参考（见 services/voice_ref.py）
        asset.audio_asset_id = None
    if body.regenerate is True:
        asset.status = "pending"
    await session.flush()
    return {"asset": project_asset_out(asset)}


async def _use_asset_image(session: AsyncSession, p, asset: ProjectAsset, url: str, *, previous=None) -> None:
    """把 url 设成这个素材的当前图（PATCH 换图和「设为当前形象」共用同一套副作用）。"""
    if asset.image_url != url:
        previous = previous or asset_image_state(asset)
        asset.image_url = url
        await invalidate_asset_visuals(session, asset, previous=previous)
    asset.asset_id = (await image_ids_by_url(session, p.user_id, {url})).get(url) if url else None
    asset.status = "ready"
    # 用户 11-24 决定：上传 / 换图也记下当时的生效风格 hash，之后改了项目风格同样提示「需重新生成」
    try:
        style_presets.record_asset_style(
            p, asset.id, _effective_style(p.config_json, getattr(p, "prod_style", None)),
        )
    except Exception:  # noqa: BLE001 - 记 hash 失败不影响换图
        pass
    if not p.cover_url:
        p.cover_url = url


async def _own_asset(session: AsyncSession, user, project_id: str, asset_id: str):
    p = await _own(session, user, project_id)
    asset = await session.get(ProjectAsset, asset_id)
    if asset is None or asset.project_id != p.id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "资产不存在")
    return p, asset


@router.post("/{project_id}/assets/{asset_id}/looks/{look_id}/use", summary="设为当前形象")
async def use_project_asset_look(
    project_id: str, asset_id: str, look_id: str, user: CurrentUser, session: SessionDep
) -> dict:
    p, asset = await _own_asset(session, user, project_id, asset_id)
    look = find_look(getattr(asset, "looks", None), look_id, asset.image_url)
    if look is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "这套形象不存在，请刷新页面")
    # 旧数据只有回填出来的那套时顺手落库，id 以后就稳定了
    asset.looks = storable(normalize_looks(getattr(asset, "looks", None), asset.image_url))
    await _use_asset_image(session, p, asset, look["url"])
    await session.flush()
    return {"asset": project_asset_out(asset)}


@router.post("/{project_id}/assets/{asset_id}/split-looks", summary="按描述拆形象（建任务）")
async def split_asset_looks(project_id: str, asset_id: str, user: CurrentUser, session: SessionDep) -> dict:
    """11-28：角色描述里混写了几套形象（幼年 / 成年）时，用文本模型拆成形象规划。只花一次文本调用，不出图。"""
    p, asset = await _own_asset(session, user, project_id, asset_id)
    if asset.kind != "character":
        raise HTTPException(422, "只有角色可以拆形象")
    task = await task_svc.create_task(
        session, user, domain="comic", task_type="split_looks",
        payload={"project_id": p.id, "asset_id": asset.id, "asset_name": asset.name,
                 "models": _text_only_models(p.config_json or {}, None)},
        max_attempts=1,
    )
    return {"task": task_out(task)}


from pydantic import BaseModel as _LookPlanBase, Field as _LookPlanField  # noqa: E402 —— 11-28


class LookPlansIn(_LookPlanBase):
    plans: list[dict] = _LookPlanField(default_factory=list)
    base_plans: list[dict] | None = None


def _merge_plan_edits(base: list[dict], wanted: list[dict], current: list[dict]) -> list[dict]:
    if base == current or wanted == current:
        return wanted
    conflict = HTTPException(409, "形象规划已变动，请核对最新设置后重试")
    # 改动数量、顺序或名称时，不能再靠原来的阶段 id 对应。
    shape = [(p["id"], p["label"]) for p in base]
    if any([(p["id"], p["label"]) for p in rows] != shape for rows in (wanted, current)):
        raise conflict
    merged = []
    for old, edit, latest in zip(base, wanted, current):
        row = latest.copy()
        for field, value in edit.items():
            if value == old[field]:
                continue
            if latest[field] != old[field] and latest[field] != value:
                raise conflict
            row[field] = value
        merged.append(row)
    return merged


@router.put("/{project_id}/assets/{asset_id}/look-plans", summary="改形象规划")
async def put_asset_look_plans(
    project_id: str, asset_id: str, body: LookPlansIn, user: CurrentUser, session: SessionDep,
) -> dict:
    """11-28：改各套形象的名字 / 从第几集开始 / 绑哪张已有的图；plans 为空 = 不要形象规划。"""
    from app.services.clip_looks import clip_reference_sources, lock_plan_asset, normalize_plans, pinned_character_clip_ids

    p = await _own(session, user, project_id)
    asset = await lock_plan_asset(session, p.id, asset_id)
    if asset is None:
        raise HTTPException(404, "资产不存在")
    if asset.kind != "character":
        raise HTTPException(422, "只有角色有形象规划")
    items = normalize_looks(getattr(asset, "looks", None), asset.image_url)
    legacy_id = None
    if any(x["id"] == "current" for x in items):
        items = storable(items)
        legacy_id = next(x["id"] for x in items if x["url"] == asset.image_url)
    ids = {x["id"] for x in items}
    previous = normalize_plans(asset.look_plans)
    old_bindings = {p["id"]: p["look_id"] for p in previous}
    plans = normalize_plans(body.plans)
    if body.base_plans is not None:
        plans = _merge_plan_edits(normalize_plans(body.base_plans), plans, previous)
    for plan in plans:
        binding = plan["look_id"]
        if binding == "current" and legacy_id:
            plan["look_id"] = legacy_id
        elif binding and binding not in ids:
            if binding != old_bindings.get(plan["id"]):
                raise HTTPException(404, f"「{plan['label']}」绑的那张图不存在，请刷新页面")
            plan["look_id"] = None
    before = []
    if previous != plans:
        pinned = await pinned_character_clip_ids(session, asset)
        rows = await session.execute(
            select(ProjectClip, ProjectEpisode.index).join(ProjectEpisode, ProjectEpisode.id == ProjectClip.episode_id)
            .where(ProjectClip.project_id == p.id, ProjectClip.is_current.is_(True))
        )
        before = [(clip, index, clip_reference_sources(asset, clip, index)) for clip, index in rows
                  if clip.id in pinned or asset.id in (clip.referenced_asset_ids or [])
                  or f"[creative-asset:{asset.id}]" in (clip.prompt or "")]
    # 11-28：绑上的那套图还没起名字时，用规划的名字（素材卡上就不是「第 1 套」了）
    renamed = False
    for plan in plans:
        for item in items:
            if plan.get("look_id") == item["id"] and not str(item.get("label") or "").strip():
                item["label"] = plan["label"][:24]
                renamed = True
    if renamed or legacy_id:
        asset.looks = storable(items)
    asset.look_plans = plans or None
    for clip, index, refs in before:
        current = clip_reference_sources(asset, clip, index)
        if current != refs:
            clip.version = int(clip.version or 1) + 1
            await mark_video_stale(session, clip, clear_auto_frames=current[0] != refs[0])
    await session.flush()
    return {"asset": project_asset_out(asset)}


@router.patch("/{project_id}/assets/{asset_id}/looks/{look_id}", summary="改形象名")
async def rename_project_asset_look(
    project_id: str, asset_id: str, look_id: str, body: AssetLookPatch, user: CurrentUser, session: SessionDep
) -> dict:
    _p, asset = await _own_asset(session, user, project_id, asset_id)
    looks, hit = rename_look(getattr(asset, "looks", None), look_id, body.label, asset.image_url)
    if not hit:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "这套形象不存在，请刷新页面")
    asset.looks = storable(looks)
    await session.flush()
    return {"asset": project_asset_out(asset)}


@router.delete("/{project_id}/assets/{asset_id}/looks/{look_id}", summary="删一套形象")
async def delete_project_asset_look(
    project_id: str, asset_id: str, look_id: str, user: CurrentUser, session: SessionDep
) -> dict:
    """删的是当前那套：切到剩下最新的一套；一套不剩就等同「只删这张资产图」。"""
    p, asset = await _own_asset(session, user, project_id, asset_id)
    if find_look(getattr(asset, "looks", None), look_id, asset.image_url) is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "这套形象不存在，请刷新页面")
    before = asset_image_state(asset)
    looks, next_url, was_current = remove_look(getattr(asset, "looks", None), look_id, asset.image_url)
    asset.looks = storable(looks)
    if was_current:
        removed = asset.image_url
        if next_url:
            await _use_asset_image(session, p, asset, next_url, previous=before)
        else:
            asset.image_url = None
            asset.asset_id = None
            asset.status = "pending"
            await invalidate_asset_visuals(session, asset, previous=before)
        if removed and p.cover_url == removed:
            p.cover_url = next_url
    elif asset.kind == "character":
        await invalidate_asset_visuals(session, asset, previous=before)
    await session.flush()
    return {"asset": project_asset_out(asset)}


async def _audio_library_out(session: AsyncSession, p) -> dict:
    rows = (
        await session.execute(select(ProjectAsset).where(ProjectAsset.project_id == p.id))
    ).scalars().all()
    raw = (p.config_json or {}).get(audio_lib.LIBRARY_KEY)
    return {"items": audio_lib.library_view(raw, rows)}


@router.get("/{project_id}/audio-library", summary="项目音频库")
async def list_audio_library(project_id: str, user: CurrentUser, session: SessionDep) -> dict:
    p = await _own(session, user, project_id)
    return await _audio_library_out(session, p)


@router.post("/{project_id}/audio-library", summary="往音频库加一条")
async def add_audio_library(project_id: str, body: AudioLibraryIn, user: CurrentUser, session: SessionDep) -> dict:
    p = await _own(session, user, project_id)
    cfg = await reload_config(session, p)  # 防覆盖：从库里拿最新的再改这一个键
    items, item = audio_lib.add_audio(cfg.get(audio_lib.LIBRARY_KEY), body.url, body.name, body.seconds)
    cfg[audio_lib.LIBRARY_KEY] = items
    p.config_json = cfg
    await session.flush()
    out = await _audio_library_out(session, p)
    out["item"] = item
    return out


@router.delete("/{project_id}/audio-library/{item_id}", summary="从音频库移除一条")
async def delete_audio_library(project_id: str, item_id: str, user: CurrentUser, session: SessionDep) -> dict:
    """只从音频库移除；已经绑定了这条声音的角色不动（角色的声音参考照旧）。"""
    p = await _own(session, user, project_id)
    if item_id.startswith("asset:"):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "这是角色自己上传的声音，请在角色详情的「⋯」里替换")
    cfg = await reload_config(session, p)
    items, hit = audio_lib.remove_audio(cfg.get(audio_lib.LIBRARY_KEY), item_id)
    if not hit:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "这条音频不在音频库里，请刷新页面")
    cfg[audio_lib.LIBRARY_KEY] = items
    p.config_json = cfg
    await session.flush()
    return await _audio_library_out(session, p)


@router.delete("/{project_id}/assets/{asset_id}", summary="删资产")
async def delete_project_asset(
    project_id: str, asset_id: str, user: CurrentUser, session: SessionDep
) -> dict:
    p = await _own(session, user, project_id)
    asset = await session.get(ProjectAsset, asset_id)
    if asset is None or asset.project_id != p.id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "资产不存在")
    if asset.image_url or asset.looks:
        await invalidate_asset_visuals(session, asset)
    await session.delete(asset)
    return {"ok": True}


@router.delete("/{project_id}/assets/{asset_id}/image", summary="只删这张资产图")
async def clear_project_asset_image(
    project_id: str, asset_id: str, user: CurrentUser, session: SessionDep
) -> dict:
    """只清图，不动资产本身（名称 / 描述 / 参考图 / 配音都留着）。

    删了图就等于没生成过：打回 pending，卡片回到「待生成」，可以再点生成。
    """
    p = await _own(session, user, project_id)
    asset = await session.get(ProjectAsset, asset_id)
    if asset is None or asset.project_id != p.id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "资产不存在")
    removed = asset.image_url
    if removed:
        before = asset_image_state(asset)
        # 11-27：删掉的这张也从形象里去掉，其余几套留着（卡片显示 0/N，可以再「设为当前」）
        asset.looks = storable([
            look for look in normalize_looks(getattr(asset, "looks", None), removed) if look["url"] != removed
        ])
    asset.image_url = None
    asset.asset_id = None
    asset.status = "pending"
    if removed:
        await invalidate_asset_visuals(session, asset, previous=before)
    # 项目封面可能正是这张图，不跟着清掉的话项目列表中会挂一张死图
    if removed and p.cover_url == removed:
        p.cover_url = None
    await session.flush()
    return {"asset": project_asset_out(asset)}


@router.post("/{project_id}/assets/extract", summary="开始素材提取（建任务）")
async def extract_assets(
    project_id: str, body: ExtractAssetsIn, user: CurrentUser, session: SessionDep
) -> dict:
    p = await _own(session, user, project_id)
    task = await task_svc.create_task(
        session,
        user,
        domain="comic",
        task_type="extract_assets",
        payload={
            "project_id": p.id,
            "asset_ids": body.asset_ids,
            "model_str": body.model_str or (p.config_json or {}).get("image_model"),
            "size": body.size,
            "ratio": body.ratio,
        },
        max_attempts=2,
    )
    return {"task": task_out(task)}


# ------------------------------------------------------------------ 分集 / 镜头
@router.get("/{project_id}/episodes", summary="分集列表")
async def list_episodes(project_id: str, user: CurrentUser, session: SessionDep) -> dict:
    p = await _own(session, user, project_id)
    rows = (
        await session.execute(
            select(ProjectEpisode)
            .where(ProjectEpisode.project_id == p.id)
            .order_by(ProjectEpisode.index.asc())
        )
    ).scalars().all()
    return {"items": [episode_out(e) for e in rows]}


@router.post("/{project_id}/episodes/draft", summary="起草下一集")
async def draft_episode(
    project_id: str, body: EpisodeDraftIn, user: CurrentUser, session: SessionDep
) -> dict:
    p = await _own(session, user, project_id)
    direction = body.direction.strip()
    if not direction:
        raise HTTPException(422, "请填写剧情方向")
    script = await get_script(project_id, user, session, include_raw=False)
    episodes = script["episodes"]
    if not episodes:
        raise HTTPException(409, "请先完成第一集")
    last = episodes[-1]
    context = {
        "全剧摘要": script["summary"],
        "人物小传": script["characters"],
        "分集梗概": [
            {"集号": e["index"], "标题": e["title"], "梗概": e["synopsis"] or ""}
            for e in episodes
        ],
        "末集正文结尾": (last["script_text"] or "")[-6000:],
        "下一集集号": last["index"] + 1,
        "续写方向": direction,
    }
    entry = await model_catalog.resolve(
        session, (p.config_json or {}).get("text_model"), scene="text_generation"
    )
    client = get_ark_client(entry.provider_key if entry else None)
    if entry is None or not client.enabled:
        raise HTTPException(400, "还没有可用的文本模型：请在顶栏「模型服务」里填好文本模型的 API Key；backend\\.env 里 ARK_MOCK=true（演示模式）时要改成 false 并重启后端")
    try:
        result = await ark_chat(
            client,
            model=entry.upstream_model,
            messages=[
                {"role": "system", "content": (
                    "你是短剧编剧。按续写方向接着末集写一集完整中文剧本，延续人物、已发生事件和未解决线索。"
                    "正文用场景标题、可拍摄的动作和明确归属的对白。只返回 JSON 对象，"
                    "title 为标题，synopsis 为梗概，script_text 为本集剧本正文，三个字段均为字符串。"
                )},
                {"role": "user", "content": json.dumps(context, ensure_ascii=False)},
            ],
            temperature=0.7,
            max_tokens=5000,
            json_mode=True,
            disable_thinking=True,
        )
        data = {} if (result.raw or {}).get("mock") else json.loads(result.text or "{}")
    except (ArkError, ValueError):
        data = {}
    fields = ("title", "synopsis", "script_text")
    if not isinstance(data, dict) or not all(isinstance(data.get(key), str) for key in fields):
        raise HTTPException(502, "AI 起草失败，请重试或继续手动编辑")
    title, synopsis, script_text = (data[key].strip() for key in fields)
    if not title or not script_text:
        raise HTTPException(502, "AI 未返回完整草稿，请重试或继续手动编辑")
    return {"draft": {"title": title[:128], "synopsis": synopsis[:4000], "script_text": script_text}}


@router.post("/{project_id}/episodes/parse", summary="把续集内容解析为分集剧本")
async def parse_episode_continuation(
    project_id: str, body: EpisodeParseIn, user: CurrentUser, session: SessionDep
) -> dict:
    project = await _own(session, user, project_id)
    source = body.text.strip()
    if not source:
        raise HTTPException(422, "请粘贴续集内容")
    entry = await model_catalog.resolve(
        session, (project.config_json or {}).get("text_model"), scene="text_generation"
    )
    client = get_ark_client(entry.provider_key if entry else None)
    if entry is None or not client.enabled:
        raise HTTPException(400, "还没有可用的文本模型：请在顶栏「模型服务」里填好文本模型的 API Key；backend\\.env 里 ARK_MOCK=true（演示模式）时要改成 false 并重启后端")
    # 分批导入长篇：带上前文的故事设定、人物、已有素材和上一集结尾，
    # 让模型沿用同一套人名 / 称呼，并只报「这一段新出现」的人物和场景。
    script = await get_script(project_id, user, session, include_raw=False)
    asset_rows = (
        await session.execute(
            select(ProjectAsset.kind, ProjectAsset.name).where(ProjectAsset.project_id == project.id)
        )
    ).all()
    context = _continuation_context(script, [(kind, name) for kind, name in asset_rows])
    try:
        result = await ark_chat(
            client, model=entry.upstream_model,
            messages=[
                {"role": "system", "content": (
                    "把用户粘贴的续集内容整理成可拆镜的分集剧本。"
                    "原文已有「第N集」这类分集标题时，严格按原文分集，不合并、不拆开。"
                    "没有分集标题时（比如小说章节），按剧情量如实拆集：一集是 45–70 秒的漫剧，"
                    "取材约 1500–3000 字原文，单集不超过 3000 字；一章超过 3000 字就拆成几集，"
                    "在剧情自然停顿处（场景转换、时间跳跃、一段冲突结束）切开，不许把一段戏硬拆开，"
                    "也不许让某一集只有一两个镜头的量。保留顺序和全部内容，不丢后面的剧情。保留原剧情、人物和对白原文，"
                    "已有剧本只整理格式，散文内容整理为场景、可见动作和对白。"
                    "保留原有集标题，缺标题时给一个简短标题。"
                    "「前文设定」是这部剧已经导入的内容：人物名字、称呼和设定要与它保持一致，"
                    "不要重写前文已有的剧情，从本次内容接着整理。"
                    "只返回 JSON 对象：episodes 数组中的每项包含 title 和 script_text 两个字符串；"
                    "new_assets 数组列出本次内容里新出现、且不在「已有素材」里的角色、场景和道具，"
                    "每项包含 kind（character / scene / prop）、name、description（一句话外观或特征）。"
                    "已有素材里的人物换了称呼也算已有，不要重复列出。"
                )},
                {"role": "user", "content": (
                    ("前文设定：\n" + json.dumps(context, ensure_ascii=False) + "\n\n" if context else "")
                    + "本次导入的内容：\n" + source
                )},
            ],
            # p12：一段上限 12000 字，整理后的分集剧本和原文差不多长，16000 会在半截断掉（报「没有解析出完整剧本」）；
            # 和剧本分析同一个上限
            temperature=0.2, max_tokens=32768, json_mode=True, disable_thinking=True,
        )
    except ArkError as exc:
        # p12：上游报错（Key 不对、余额不足、超时…）照原因说，别统一说成「没有解析出完整剧本」让人白白重试
        raise HTTPException(502, continuation_upstream_error(str(exc))) from exc
    mock = bool((result.raw or {}).get("mock"))
    data = {} if mock else (_parse_json_obj(result.text) or {})
    rows = continuation_rows(data)
    if rows is None:
        finish = ""
        try:
            finish = str(((result.raw or {}).get("choices") or [{}])[0].get("finish_reason") or "")
        except (AttributeError, IndexError, TypeError):
            finish = ""
        raise HTTPException(502, continuation_failure_text(mock=mock, finish=finish, chars=len(source)))
    headings = re.findall(
        r"(?m)^[ \t]*(?:#{1,6}[ \t]*)?第[ \t]*([0-9０-９零〇一二两三四五六七八九十百千]+)[ \t]*集"
        r"(?=[ \t：:、.．·《（(—–\-]|\r?$)",
        source,
    )
    if len(set(headings)) > 1 and len(rows) != len(set(headings)):
        raise HTTPException(502, "解析出的集数与原文标题不一致，请重试或分批粘贴")
    return {
        "episodes": [
            {"title": _strip_episode_title_prefix(row["title"])[:128], "script_text": row["script_text"].strip()}
            for row in rows
        ],
        "new_assets": _clean_new_assets(
            data.get("new_assets") if isinstance(data, dict) else None,
            [(kind, name) for kind, name in asset_rows],
        ),
    }


def continuation_upstream_error(message: str) -> str:
    """续导入解析时上游模型报错 → 给用户的话（纯函数，测试用）。内容还在输入框里，不会丢。"""
    text = (message or "").strip() or "模型服务请求失败"
    return f"文本模型没有返回结果：{text[:200]}。粘贴的内容还在输入框里，处理好后再点「解析成分集」"


def continuation_failure_text(*, mock: bool, finish: str, chars: int) -> str:
    """模型回了内容但拆不出分集时的说法（纯函数）：演示模式 / 写到一半被截断 / 格式不对，分开说。"""
    if mock:
        return "现在是演示模式，没有真的调用文本模型：请在顶栏「模型服务」里配好文本模型；backend\\.env 里 ARK_MOCK=true 要改成 false 并重启后端"
    if finish == "length":
        return (
            f"这段有 {chars} 字，模型没写完就到了长度上限。请把这段切短一些"
            "（建议 6000 字以内，或用「按章节自动切分」）再解析"
        )
    return "模型返回的内容拆不出完整的分集，请再点一次「解析成分集」；一直这样可以把内容切短一些，或在项目设置里换个文本模型"


def continuation_rows(data) -> list[dict] | None:
    """模型结果里的分集：每项都要有非空 title 和 script_text；title 缺了但正文在的，按「续集」补上。
    整体不合格返回 None（纯函数）。"""
    rows = data.get("episodes") if isinstance(data, dict) else None
    if not isinstance(rows, list) or not rows:
        return None
    out: list[dict] = []
    for row in rows:
        if not isinstance(row, dict):
            return None
        body = row.get("script_text")
        if not isinstance(body, str) or not body.strip():
            return None
        title = row.get("title")
        title = title.strip() if isinstance(title, str) else ""
        out.append({"title": title or "续集", "script_text": body})
    return out


_ASSET_KINDS = ("character", "scene", "prop")


def _norm_asset_name(name: str) -> str:
    return re.sub(r"[\s·・\-—_（）()【】\[\]「」\"'“”]", "", str(name or "")).lower()


def _continuation_context(script: dict, assets: list[tuple[str, str]]) -> dict:
    """分批导入时给模型的前文：故事设定、人物、已有素材、上一集结尾。纯函数，便于离线测。"""
    summary = script.get("summary") or {}
    episodes = script.get("episodes") or []
    characters = script.get("characters") or []
    context: dict = {}
    logline = summary.get("one_sentence_story") or summary.get("logline")
    if logline:
        context["一句话故事"] = str(logline)[:400]
    if characters:
        context["人物小传"] = [
            {
                "姓名": str(c.get("name") or ""),
                "定位": str(c.get("role") or ""),
                "设定": str(c.get("bio") or c.get("appearance") or c.get("description") or "")[:160],
            }
            for c in characters[:30]
            if isinstance(c, dict) and c.get("name")
        ]
    grouped = {kind: [name for k, name in assets if k == kind and name] for kind in _ASSET_KINDS}
    if any(grouped.values()):
        context["已有素材"] = {
            "角色": grouped["character"][:80],
            "场景": grouped["scene"][:80],
            "道具": grouped["prop"][:80],
        }
    if episodes:
        last = episodes[-1]
        context["已导入集数"] = len(episodes)
        context["上一集"] = {
            "集号": last.get("index"),
            "标题": last.get("title") or "",
            "结尾": (last.get("script_text") or "")[-1200:],
        }
    return context


def _clean_new_assets(rows, existing: list[tuple[str, str]]) -> list[dict]:
    """模型报的新素材：去掉类型不对、没名字、和已有素材重名（忽略空格和标点）以及自身重复的。"""
    if not isinstance(rows, list):
        return []
    seen = {(kind, _norm_asset_name(name)) for kind, name in existing}
    out: list[dict] = []
    for row in rows:
        if not isinstance(row, dict):
            continue
        kind = str(row.get("kind") or "").strip().lower()
        name = str(row.get("name") or "").strip()[:64]
        if kind not in _ASSET_KINDS or not name:
            continue
        key = (kind, _norm_asset_name(name))
        if not key[1] or key in seen:
            continue
        seen.add(key)
        out.append({
            "kind": kind,
            "name": name,
            "description": str(row.get("description") or "").strip()[:500],
        })
    return out[:40]


async def _append_episodes(
    project_id: str, last_episode_id: str | None, user, session: AsyncSession,
    drafts: list[tuple[str, str | None, str]],
) -> tuple[Project, list[ProjectEpisode]]:
    if session.get_bind().dialect.name == "sqlite":
        # SQLite 不支持 FOR UPDATE，先取得写锁再读取末集。
        await session.execute(
            update(Project)
            .where(Project.id == project_id, Project.user_id == user.id, Project.status != "deleted")
            .values(updated_at=Project.updated_at)
        )
    p = await _own(session, user, project_id, lock=True)
    last = await session.scalar(
        select(ProjectEpisode)
        .where(ProjectEpisode.project_id == p.id)
        .order_by(ProjectEpisode.index.desc(), ProjectEpisode.id.desc())
        .limit(1)
    )
    if last_episode_id != (last.id if last else None):
        raise HTTPException(409, "分集列表已变化，请刷新后再追加")
    first_index = last.index + 1 if last else 1
    episodes = [
        ProjectEpisode(
            project_id=p.id, index=index, title=title, synopsis=synopsis,
            script_text=script_text, status="pending",
        )
        for index, (title, synopsis, script_text) in enumerate(drafts, first_index)
    ]
    session.add_all(episodes)
    await session.flush()
    return p, episodes


@router.post("/{project_id}/episodes", summary="追加下一集", status_code=201)
async def append_episode(
    project_id: str, body: EpisodeCreateIn, user: CurrentUser, session: SessionDep
) -> dict:
    title, script_text = body.title.strip(), body.script_text.strip()
    if not title or not script_text:
        raise HTTPException(422, "请填写标题和剧本正文")
    _, episodes = await _append_episodes(project_id, body.last_episode_id, user, session, [
        (title, (body.synopsis or "").strip() or None, script_text),
    ])
    return {"episode": episode_out(episodes[0])}


_EP_TITLE_PREFIX = re.compile(
    r"^\s*(?:#{1,6}\s*)?(?:第\s*[0-9０-９零〇一二两三四五六七八九十百千]+\s*[集话話]|EP\s*\d+)[\s：:、.．·\-—–]*",
    re.IGNORECASE,
)


def _strip_episode_title_prefix(title: str) -> str:
    """11-25：集号界面上单独显示，标题里的「第4集」前缀去掉（只去「集 / 话 / EP」，「第二章」保留）；去完为空就保留原样。"""
    value = (title or "").strip()
    stripped = _EP_TITLE_PREFIX.sub("", value).strip()
    return stripped or value


@router.post("/{project_id}/episodes/append", summary="批量追加已确认的分集", status_code=201)
async def append_episode_batch(
    project_id: str, body: EpisodeBatchCreateIn, user: CurrentUser, session: SessionDep
) -> dict:
    drafts = [(_strip_episode_title_prefix(row.title), None, row.script_text.strip()) for row in body.episodes]
    if any(not title or not script_text for title, _, script_text in drafts):
        raise HTTPException(422, "每集都需要标题和剧本正文")
    project, episodes = await _append_episodes(project_id, body.last_episode_id, user, session, drafts)
    result = {"episodes": [episode_out(episode) for episode in episodes]}
    if body.import_part is not None:
        config = project.config_json or {}
        previous = config.get("import_parts")
        record = {
            **body.import_part.model_dump(),
            "at": utcnow().isoformat(),
            "from": episodes[0].index,
            "to": episodes[-1].index,
        }
        parts = [*previous, record] if isinstance(previous, list) else [record]
        project.config_json = {**config, "import_parts": parts}
        await session.flush()
        result["import_parts"] = parts
    return result


def _clip_groups(frags) -> dict[int, list[ProjectFragment]]:
    """按片段号给分镜分组。

    `clip_index == 0` = **还没编进任何片段**（拆完镜就是这样，等用户「选择分镜」去编），
    不进分组、也不会成片段；`clip_index` 为空的老行退回镜号（历史行为，别把老数据糊成一片）。
    """
    groups: dict[int, list[ProjectFragment]] = {}
    for f in frags:
        if f.clip_index == 0:
            continue
        groups.setdefault(int(f.clip_index or f.index), []).append(f)
    return groups


def _fragment_is_rendered(fragment, clip) -> bool:
    """这一镜「已出片」还成不成立。

    只看两处真凭据：分镜自己的 `video_url`（逐镜成片），或它所属片段的 `video_url`
    （片段级成片）。分镜的 `status == "ready"` **不能**当凭据 —— 片段级成片挂在片段行
    上，片段一解散 / 拆开，片段行就被清掉了，分镜那条 ready 却留下来：实测底部片段条
    会一直装成「已出片」，连「开始创作」都不给，用户只能看着一堆假成片。
    """
    return bool(fragment.video_url or (clip is not None and clip.video_url))


def clip_prompt_outdated(clip, members_before: set[str], members_after: list) -> bool:
    """片段的提示词是不是跟不上现在的成员了（纯函数，_sync_episode_clips 用）。

    没提示词不算；成员集合变了（合并 / 拆分 / 换组）算；旧提示词的结构化镜头数和现有成员数
    对不上也算 —— 删镜时被删的分镜已经不在表里，只比成员集合发现不了。
    """
    if not str(getattr(clip, "prompt", None) or "").strip():
        return False
    after_ids = {str(getattr(f, "id", "")) for f in members_after}
    if members_before and after_ids != {str(x) for x in members_before}:
        return True
    shots = getattr(clip, "shots", None)
    return isinstance(shots, list) and bool(shots) and len(shots) != len(members_after)


async def _sync_episode_clips(session: AsyncSession, ep: ProjectEpisode) -> None:
    """把「分镜的 clip_index 分组」对账成真实的片段行（见 models.ProjectClip）。

    分组键仍然是 `clip_index`（前端底部片段条用的就是它），本函数只负责让
    `project_clips` 与 `project_fragments.clip_id` 跟上：

    - 某个分组还没有片段行 → 建一行；
    - 分组号变了（合并把号让给了靠前那个）→ 片段跟着改号；
    - 总时长按成员重算（不手填，避免和成员对不上）；
    - 没有任何成员的片段行 = 孤儿（拆分 / 删镜留下的）→ 清掉。
    - 片段级成片随片段行一起没了的成员 → 分镜状态退回 pending（见 _fragment_is_rendered）。

    幂等：随便跑几次结果一样。增删分镜 / 合并 / 拆分之后调一次即可。
    """
    frags = (
        await session.execute(
            select(ProjectFragment)
            .where(ProjectFragment.episode_id == ep.id)
            .order_by(ProjectFragment.index.asc())
        )
    ).scalars().all()
    clips = (
        await session.execute(select(ProjectClip).where(ProjectClip.episode_id == ep.id))
    ).scalars().all()
    by_index = {c.index: c for c in clips}
    groups = _clip_groups(frags)
    # 对账前每个片段的成员：对完账比一比，成员变了的片段提示词就过期了
    members_before: dict[str, set[str]] = {}
    for f in frags:
        if f.clip_id:
            members_before.setdefault(f.clip_id, set()).add(f.id)
    members_after: dict[str, list] = {}

    kept: set[str] = set()
    # 没编进片段的分镜不能留着旧片段 id（拆完之后它们就悬空了）
    for f in frags:
        if f.clip_index == 0:
            f.clip_id = None
            # 片段没了 / 拆开了，成员分镜的 ready 就作废（见 _fragment_is_rendered）
            if f.status == "ready" and not _fragment_is_rendered(f, None):
                f.status = "pending"
    # 成员变过的片段：它的成片已经不匹配这一段内容了。不然解散 / 删镜之后再
    # 一键生成，旧成片会被「已出片的不重跑」原样带回界面（实测）。
    moved: set[str] = set()
    for idx in sorted(groups):
        members = groups[idx]
        clip = by_index.get(idx)
        if clip is None:
            clip = ProjectClip(
                project_id=ep.project_id, episode_id=ep.id, index=idx, status="pending"
            )
            session.add(clip)
            await session.flush()
        kept.add(clip.id)
        members_after[clip.id] = list(members)
        clip.index = idx
        clip.duration_sec = round(sum(float(f.duration_sec or 0) for f in members), 2)
        for f in members:
            # 刚换过来的成员（原来在别的片段 / 没编片段）：这一段的组成变了
            if f.clip_id != clip.id:
                moved.add(clip.id)
            f.clip_id = clip.id
            if f.status == "ready" and not _fragment_is_rendered(f, clip):
                f.status = "pending"
    for idx in sorted(groups):
        clip = by_index.get(idx)
        if clip is not None and clip.id in moved and clip.video_url:
            clip.video_status = "stale"
    for clip in clips:
        if clip.id in kept and clip_prompt_outdated(
            clip, members_before.get(clip.id, set()), members_after.get(clip.id, []),
        ):
            clip.prompt_stale = True

    for c in clips:
        if c.id not in kept:
            await session.delete(c)
    await session.flush()


async def _episode_clips(session: AsyncSession, ep: ProjectEpisode) -> list[dict]:
    """整集片段（按片段号排）。顺带把成员分镜 id 挂上，供序列化用。"""
    from app.services.episode_export import episode_clips_with_members

    rows, members = await episode_clips_with_members(session, ep)
    return [clip_out(c, [f.id for f in members[c.id]]) for c in rows]


async def _episode_fragments(session, ep: ProjectEpisode) -> dict:
    """整集分镜（按镜号排）。合并 / 拆分之后回吐同一形态，前端直接覆盖。

    顺带带上 `clips`（片段层，见 models.ProjectClip）—— 前端一次请求拿齐两级。
    """
    rows = (
        await session.execute(
            select(ProjectFragment)
            .where(ProjectFragment.episode_id == ep.id)
            .order_by(ProjectFragment.index.asc())
        )
    ).scalars().all()
    clips = await _episode_clips(session, ep)
    await _attach_render_version_counts(session, ep.project_id, clips)
    return {
        "episode": episode_out(ep),
        "items": [fragment_out(f) for f in rows],
        "clips": clips,
    }


def render_version_count(history_count: int, item: dict) -> int:
    """片段卡上的「几个版本」：历史成片条数 + 当前成片（有 video_url 才算）。"""
    return int(history_count or 0) + (1 if item.get("video_url") else 0)


async def _attach_render_version_counts(session, project_id: str, items: list) -> None:
    """给片段列表补 render_version_count（list_clips 和 /fragments 共用，口径一致）。"""
    if not items:
        return
    counts = dict(
        (
            await session.execute(
                select(ProjectClipVersion.clip_id, func.count(ProjectClipVersion.id))
                .where(
                    ProjectClipVersion.project_id == project_id,
                    ProjectClipVersion.video_url.is_not(None),
                )
                .group_by(ProjectClipVersion.clip_id)
            )
        ).all()
    )
    for item in items:
        if isinstance(item, dict):
            item["render_version_count"] = render_version_count(counts.get(item.get("id"), 0), item)


_EPISODE_OPT_SYSTEM = """你是漫剧（短剧动画）的编剧。用户给你一份分集大纲，并指定其中一集要重写。

要求：
- 只重写被指定的那一集，别的集一个字都不要改
- 和前后集保持一致：人物、因果、留下的钩子都要接得上，不引入新人物
- 只输出一个 JSON 对象：{"title": "标题", "synopsis": "梗概"}
- 标题 4–12 个字；梗概 80–180 字，写清「谁 / 在哪 / 发生了什么 / 结果如何」
- 不要写分镜术语、不要写运镜、不要解释
"""


@router.patch("/{project_id}/script/characters/{index}", summary="改人物小传的一条")
async def patch_character(
    project_id: str, index: int, body: CharacterPatchIn, user: CurrentUser, session: SessionDep
) -> dict:
    """改剧本分析出来的某个人物（姓名 / 定位 / 外貌描述）。

    顺手同步同名资产的姓名与描述 —— 否则「小传改了、资产里还是旧的」，
    后面出图用的还是旧描述。已生成的图不会自动重做。
    """
    p = await _own(session, user, project_id)
    row = (
        await session.execute(
            select(ProjectScript)
            .where(ProjectScript.project_id == p.id, ProjectScript.kind == "characters")
            .order_by(ProjectScript.created_at.desc())
            .limit(1)
        )
    ).scalar_one_or_none()
    if row is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "还没有人物小传，先做一次剧本分析")
    chars = list((row.content_json or {}).get("characters") or [])
    if index < 0 or index >= len(chars):
        raise HTTPException(status.HTTP_404_NOT_FOUND, "这一条不存在")
    cur = dict(chars[index] or {})
    old_name = str(cur.get("name") or "").strip()
    if body.name is not None and body.name.strip():
        cur["name"] = body.name.strip()
    if body.role is not None:
        cur["role"] = body.role.strip()
    if body.appearance is not None:
        cur["appearance"] = body.appearance.strip()
    chars[index] = cur
    row.content_json = {**(row.content_json or {}), "characters": chars}

    if old_name:
        asset = (
            await session.execute(
                select(ProjectAsset)
                .where(ProjectAsset.project_id == p.id, ProjectAsset.name == old_name)
                .limit(1)
            )
        ).scalars().first()
        if asset is not None:
            if body.name is not None and body.name.strip():
                asset.name = str(cur["name"])[:64]
            if body.appearance is not None:
                asset.description = body.appearance.strip() or None
    await session.flush()
    return {"index": index, "character": cur}


@router.patch("/{project_id}/episodes/{episode_id}", summary="改单集（标题 / 梗概 / 正文）")
async def patch_episode(
    project_id: str, episode_id: str, body: EpisodePatchIn, user: CurrentUser, session: SessionDep
) -> dict:
    """改某一集。只动传进来的字段，别的集不受影响。"""
    p = await _own(session, user, project_id)
    ep = await session.get(ProjectEpisode, episode_id)
    if ep is None or ep.project_id != p.id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "分集不存在")
    if body.title is not None:
        ep.title = body.title.strip()[:128]
    if body.synopsis is not None:
        ep.synopsis = body.synopsis.strip() or None
    if body.script_text is not None:
        ep.script_text = body.script_text.strip() or None
    await session.flush()
    return {"episode": episode_out(ep)}


@router.post("/{project_id}/episodes/{episode_id}/optimize", summary="AI 优化单集（只改这一集）")
async def optimize_episode(
    project_id: str, episode_id: str, user: CurrentUser, session: SessionDep
) -> dict:
    """让文本模型只重写这一集的标题 + 梗概，其余集原样不动。

    同步返回（同 optimize_fragment）：这是改文案，不是生成动作。
    """
    p = await _own(session, user, project_id)
    ep = await session.get(ProjectEpisode, episode_id)
    if ep is None or ep.project_id != p.id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "分集不存在")

    rows = (
        (
            await session.execute(
                select(ProjectEpisode)
                .where(ProjectEpisode.project_id == p.id)
                .order_by(ProjectEpisode.index.asc())
            )
        )
        .scalars()
        .all()
    )
    outline = "\n".join(f"第{e.index}集 {e.title}：{(e.synopsis or '').strip()}" for e in rows)

    cfg = p.config_json or {}
    entry = await model_catalog.resolve(session, cfg.get("text_model"), scene="text_generation")
    client = get_ark_client(entry.provider_key if entry else None)
    if entry is None or not client.enabled:
        raise HTTPException(
            status.HTTP_400_BAD_REQUEST, "还没有可用的文本模型：请在顶栏「模型服务」里填好文本模型的 API Key；backend\\.env 里 ARK_MOCK=true（演示模式）时要改成 false 并重启后端"
        )

    result = await ark_chat(
        client,
        model=entry.upstream_model,
        messages=[
            {"role": "system", "content": _EPISODE_OPT_SYSTEM},
            {
                "role": "user",
                "content": (
                    f"全剧大纲：\n{outline}\n\n"
                    f"画幅：{_project_ratio(cfg)}。\n"
                    f"要重写的是：第{ep.index}集（当前标题「{ep.title}」）"
                    + (f"，当前梗概：{(ep.synopsis or '').strip()}" if ep.synopsis else "")
                ),
            },
        ],
        temperature=0.7,
        json_mode=True,
        # 严格 JSON 输出，关掉思考省得 reasoning 把预算吃光、JSON 被截断
        disable_thinking=True,
    )
    try:
        data = json.loads(result.text or "{}")
    except Exception:
        data = {}
    title = str(data.get("title") or "").strip()
    synopsis = str(data.get("synopsis") or "").strip()
    if not title and not synopsis:
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, "模型没给出可用的内容，稍后再试")
    if title:
        ep.title = title[:128]
    if synopsis:
        ep.synopsis = synopsis
    await session.flush()
    return {"episode": episode_out(ep)}


def _episode_stats(episode_ids, fragment_rows, clip_rows) -> list[dict]:
    """把整部剧的分镜和片段按集汇总，避免前端一集发一个请求。"""
    # fragment: (episode_id, clip_id, clip_index, index, video_url, status, last_frame, first_frame)
    # clip:     (episode_id, id, index, video_status, last_frame)
    frags_by_ep: dict[str, list] = {}
    for row in fragment_rows:
        frags_by_ep.setdefault(row[0], []).append(row)

    clips_by_ep: dict[str, list] = {}
    for row in clip_rows:
        clips_by_ep.setdefault(row[0], []).append(row)

    def is_ready(clip, members) -> bool:
        if clip is not None:
            if clip[3] == "stale":
                return False
            if clip[3] == "ready":
                return True
        return bool(members) and all(
            f[5] != "stale" and bool(f[4]) for f in members
        )

    items = []
    for episode_id in episode_ids:
        frags = frags_by_ep.get(episode_id, [])
        clips = clips_by_ep.get(episode_id, [])
        clips_by_id = {clip[1]: clip for clip in clips}
        clips_by_index: dict[int, tuple] = {}
        for clip in clips:
            clips_by_index.setdefault(clip[2], clip)
        members_by_clip = {clip[1]: [] for clip in clips}
        fallback_groups: dict[int, list] = {}
        unassigned: list[list] = []

        for frag in frags:
            clip = clips_by_id.get(frag[1])
            if clip is None and frag[2] != 0:
                fallback_index = frag[2] if frag[2] is not None else frag[3]
                clip = clips_by_index.get(fallback_index)
            if clip is not None:
                members_by_clip[clip[1]].append(frag)
            elif frag[2] == 0:
                unassigned.append([frag])
            else:
                fallback_index = int(frag[2] if frag[2] is not None else frag[3])
                fallback_groups.setdefault(fallback_index, []).append(frag)

        units = [(clip, members_by_clip[clip[1]]) for clip in clips]
        units.extend((None, members) for members in fallback_groups.values())
        units.extend((None, members) for members in unassigned)
        total = len(units)
        ready = sum(1 for clip, members in units if is_ready(clip, members))

        thumb = next(
            (
                clip[4]
                for clip, _members in units
                if clip is not None and clip[3] in ("ready", "stale") and clip[4]
            ),
            None,
        )
        if not thumb:
            thumb = next((f[6] for f in frags if f[6]), None)
        if not thumb:
            thumb = next((f[7] for f in frags if f[7]), None)

        items.append(
            {
                "episode_id": episode_id,
                "total": total,
                "ready": ready,
                "ok": total > 0 and ready >= total,
                "pct": round(ready / total * 100) if total else 0,
                "thumb": thumb,
            }
        )
    return items


# H3 拆法（U24 等 MiniMax H3 工作流）每镜 1–5 秒（_h3 分组校验）；有镜头超过这个数 = 这一集是按普通分镜拆的
H3_SHOT_MAX_SEC = 5.0


async def _split_mismatch_episode_ids(
    session: AsyncSession, project: Project, user_id: str, max_shot_sec: dict[str, float],
) -> set[str]:
    """11-27：哪几集「视频模型是 H3 工作流（U24），分镜却是按普通分镜拆的」。

    拆分镜按视频模型决定拆法；先拆后换 U24 时镜头时长 / 分组对不上，出片前要重拆。
    只看「有分镜、而且有镜头 > 5 秒」的集；视频模型取「这一集单独选的 → 项目的」，和拆镜同一口径。
    判断失败一律当没问题（只是提示，不能挡住分集统计）。
    """
    from app.models import ComfyWorkflow
    from app.services import comfyui as comfy_service

    suspects = [eid for eid, sec in max_shot_sec.items() if (sec or 0) > H3_SHOT_MAX_SEC]
    if not suspects:
        return set()
    cfg = project.config_json if isinstance(project.config_json, dict) else {}
    per_episode = cfg.get("episode_video_models") if isinstance(cfg.get("episode_video_models"), dict) else {}
    targets = {eid: str(per_episode.get(eid) or cfg.get("video_model") or "") for eid in suspects}
    from app.services.tasks.handlers.h3_precompile import api_h3_entry

    api_models = {v for v in set(targets.values()) if not v.startswith(_COMFY_VIDEO_PREFIX)
                  and await api_h3_entry(session, v) is not None}
    mismatches = {eid for eid, v in targets.items() if v in api_models}
    wf_ids = {v[len(_COMFY_VIDEO_PREFIX):] for v in targets.values() if v.startswith(_COMFY_VIDEO_PREFIX)}
    if not wf_ids:
        return mismatches
    rows = (
        await session.execute(
            select(ComfyWorkflow).where(ComfyWorkflow.id.in_(wf_ids), ComfyWorkflow.user_id == user_id)
        )
    ).scalars().all()
    h3_ids = {
        row.id for row in rows
        if row.output_type == "video" and comfy_service.is_h3_video_workflow(row.workflow_json or {})
    }
    return mismatches | {
        eid for eid, v in targets.items()
        if v.startswith(_COMFY_VIDEO_PREFIX) and v[len(_COMFY_VIDEO_PREFIX):] in h3_ids
    }


@router.get("/{project_id}/episode-stats", summary="整部剧的分集完成度")
async def list_episode_stats(
    project_id: str, user: CurrentUser, session: SessionDep
) -> dict:
    p = await _own(session, user, project_id)
    episode_ids = (
        await session.execute(
            select(ProjectEpisode.id)
            .where(ProjectEpisode.project_id == p.id)
            .order_by(ProjectEpisode.index.asc())
        )
    ).scalars().all()
    fragment_rows = (
        await session.execute(
            select(
                ProjectFragment.episode_id,
                ProjectFragment.clip_id,
                ProjectFragment.clip_index,
                ProjectFragment.index,
                ProjectFragment.video_url,
                ProjectFragment.status,
                ProjectFragment.last_frame_url,
                ProjectFragment.first_frame_url,
            )
            .where(ProjectFragment.project_id == p.id)
            .order_by(ProjectFragment.index.asc())
        )
    ).all()
    clip_rows = (
        await session.execute(
            select(
                ProjectClip.episode_id,
                ProjectClip.id,
                ProjectClip.index,
                ProjectClip.video_status,
                ProjectClip.last_frame_url,
            )
            .where(ProjectClip.project_id == p.id)
            .order_by(ProjectClip.index.asc())
        )
    ).all()
    items = _episode_stats(episode_ids, fragment_rows, clip_rows)
    # 11-27：分镜拆法和视频模型对不上的集（U24 却按普通分镜拆的），前端标「要重拆」
    try:
        max_rows = (
            await session.execute(
                select(ProjectFragment.episode_id, func.max(ProjectFragment.duration_sec))
                .where(ProjectFragment.project_id == p.id)
                .group_by(ProjectFragment.episode_id)
            )
        ).all()
        mismatch = await _split_mismatch_episode_ids(
            session, p, user.id, {str(eid): float(sec or 0) for eid, sec in max_rows},
        )
    except Exception:  # noqa: BLE001 - 只是提示，算不出来就不标
        logger.warning("判断分镜拆法和视频模型是否对得上失败", exc_info=True)
        mismatch = set()
    for item in items:
        item["split_mismatch"] = item.get("episode_id") in mismatch
    return {"items": items}


@router.get("/{project_id}/episodes/{episode_id}/fragments", summary="镜头列表")
async def list_fragments(
    project_id: str, episode_id: str, user: CurrentUser, session: SessionDep
) -> dict:
    p = await _own(session, user, project_id)
    ep = await session.get(ProjectEpisode, episode_id)
    if ep is None or ep.project_id != p.id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "分集不存在")
    return await _episode_fragments(session, ep)


async def _revive_failed_renders(
    session: AsyncSession,
    project_id: str,
    episode_id: str,
    fragment_ids: list[str] | None,
    *,
    all_in_episode: bool = False,
) -> int:
    """用户明确发起生成后，让失败镜头重新拿到出片预算。

    `failed_hard` 是自动流程的停止标记：整集补片不能把它悄悄重新拾起，否则会反复
    消耗出片额度。但用户点「生成本集 / 一键生成」时，就是明确授权重新尝试；只恢复
    请求发起前已有的失败，不改变任务运行中被判死的镜头。
    """
    if not fragment_ids and not all_in_episode:
        return 0
    conditions = [
        ProjectFragment.project_id == project_id,
        ProjectFragment.episode_id == episode_id,
        ProjectFragment.status.in_(("failed", "failed_hard")),
    ]
    if fragment_ids:
        conditions.append(ProjectFragment.id.in_(fragment_ids))
    rows = (
        await session.execute(
            select(ProjectFragment).where(*conditions)
        )
    ).scalars().all()
    for f in rows:
        f.status = "pending"
        f.task_id = None
        f.attempts = 0
    clip_ids = {f.clip_id for f in rows if f.clip_id}
    clip_conditions = [
        ProjectClip.project_id == project_id,
        ProjectClip.episode_id == episode_id,
        ProjectClip.is_current.is_(True),
        ProjectClip.video_status.in_(("failed", "failed_hard")),
    ]
    if fragment_ids:
        if not clip_ids:
            await session.flush()
            return len(rows)
        clip_conditions.append(ProjectClip.id.in_(clip_ids))
    clips = (
        await session.execute(select(ProjectClip).where(*clip_conditions))
    ).scalars().all()
    if not rows and not clips:
        return 0
    for c in clips:
        # 旧片继续可播，但必须是本轮要重做的稿。
        c.video_status = "stale" if c.video_url else "pending"
    await session.flush()
    return len(rows) + len(clips)


async def _check_failed_selection(session, project_id: str, episode_id: str, user_id: str, body: RenderEpisodeIn):
    """持有本集提交锁时核对失败范围。全部通过后才恢复失败预算，避免把空选择当成整集。"""
    expected, ids = body.failed_clip_versions, body.fragment_ids
    if (not expected or not ids or len(ids) != len(set(ids)) or body.follow_chain
            or not body.reset or "reset" not in body.model_fields_set or body.fresh or body.mode != "video"):
        raise HTTPException(422, "仅重试明确选中的失败片段，请重新选择")
    clips = (await session.scalars(select(ProjectClip).where(
        ProjectClip.project_id == project_id, ProjectClip.episode_id == episode_id,
        ProjectClip.is_current.is_(True), ProjectClip.id.in_(expected),
    ).order_by(ProjectClip.index).with_for_update())).all()
    if {c.id: c.version for c in clips} != expected:
        raise HTTPException(409, "片段或提示词已更新，请重新核对失败清单")
    members = (await session.scalars(select(ProjectFragment).where(
        ProjectFragment.project_id == project_id, ProjectFragment.episode_id == episode_id,
        ProjectFragment.clip_id.in_(expected),
    ).order_by(ProjectFragment.index).with_for_update())).all()
    if {f.id for f in members} != set(ids) or {f.clip_id for f in members} != set(expected):
        raise HTTPException(409, "分镜已变化，请重新核对失败清单")
    failed = {"failed", "failed_hard"}
    failed_ids = {f.clip_id for f in members if f.status in failed}
    if any(f.status == "rendering" for f in members) or any(
        c.video_status in ("ready", "rendering") or c.prompt_stale or not (c.prompt or "").strip()
        or (c.video_status not in failed and c.id not in failed_ids) for c in clips
    ):
        raise HTTPException(409, "所选片段的出片状态或提示词已变化，请重新核对失败清单")
    tasks = {f.task_id for f in members if f.task_id}
    if tasks and await session.scalar(select(TaskRun.id).where(
        TaskRun.user_id == user_id, TaskRun.id.in_(tasks),
        TaskRun.result["video_submission_pending"].as_string().is_not(None),
    ).limit(1)):
        raise HTTPException(409, "视频提交结果尚未确认，请先到模型渠道核对任务记录，避免重复提交")


@router.post("/{project_id}/episodes/{episode_id}/render", summary="生成本集（建任务）")
async def render_episode(
    project_id: str,
    episode_id: str,
    body: RenderEpisodeIn,
    user: CurrentUser,
    session: SessionDep,
) -> dict:
    p = await _own(session, user, project_id)
    ep = await session.get(ProjectEpisode, episode_id)
    if ep is None or ep.project_id != p.id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "分集不存在")
    if body.mode == "video":
        await _ensure_episode_render_idle(session, user.id, ep.id, body.fragment_ids, follow_chain=body.follow_chain is True)
    if body.failed_clip_versions is not None:
        await _check_failed_selection(session, p.id, ep.id, user.id, body)
    # 明确点选或整集生成时，先恢复请求发起前已有的硬失败。
    await _revive_failed_renders(
        session,
        p.id,
        ep.id,
        body.fragment_ids,
        all_in_episode=not body.fragment_ids,
    )
    # 会调哪些模型：这一集还没有分镜才需要拆镜（文本），出片永远是视频；
    # 只重出某几个片段 / 已经有分镜 → 只有视频（用户：不调用就不要显示）。
    models: dict[str, str] = {}
    if not body.fragment_ids:
        has_frags = (
            await session.execute(
                select(func.count())
                .select_from(ProjectFragment)
                .where(ProjectFragment.episode_id == ep.id)
            )
        ).scalar() or 0
        if not has_frags:
            models.update(_text_only_models(p.config_json or {}))
    # Source contracts and basic structure are checked even when optional detail QA is off.
    models.update(_text_only_models(p.config_json or {}))
    models.update(_image_only_models(p.config_json or {}))
    if body.mode != "image":
        models.update(_video_only_models(p.config_json or {}, body.model_str, episode_id=ep.id))
    # 只有明确指定 reset 的局部重出才清理旧产物；省略时保持原来的补缺行为。
    task = await task_svc.create_task(
        session,
        user,
        domain="comic",
        task_type=(
            "render_fragment"
            if body.mode == "video" and body.fragment_ids
            and body.reset and "reset" in body.model_fields_set
            else "render_episode"
        ),
        payload={
            "project_id": p.id,
            "episode_id": ep.id,
            "quality_check": body.quality_check,
            "mode": body.mode,
            "required_tags": body.required_tags,
            "models": models,
            "model_str": body.model_str,
            "resolution": body.resolution,
            "size": body.size,
            "first_frame_source": body.first_frame_source,
            # 画幅跟随项目设置：调用方不一定每次都带（出片是从顶栏的画幅胶囊改的，
            # 只写进了 config）。不传就由上游自己定 —— 竖屏项目会拿到横屏片。
            # 口径与单镜重出（render_fragment）一致。
            "ratio": body.ratio or _project_ratio(p.config_json),
            "fragment_ids": body.fragment_ids,
            "allow_independent_start": body.allow_independent_start,
            # p11：只有前端明确传了才写 true / false；没传写 None，后端按老规矩（>1 个分镜才往后带）
            "follow_chain": body.follow_chain if "follow_chain" in body.model_fields_set else None,
            "reset": body.reset,
        },
        max_attempts=1,
    )
    return {"task": task_out(task)}


class StoryboardRestartIn(StoryboardIn):
    """q1125j：from_scratch=true 先丢掉这一集上次拆到一半留下的断点（config.storyboard_checkpoints[集id]），
    整集从头拆；默认 false = 有断点就接着拆。旧前端不传，行为不变。"""

    from_scratch: bool = False


@router.get(
    "/{project_id}/episodes/{episode_id}/storyboard-checkpoint",
    summary="这一集有没有拆到一半的分镜断点（只读）",
)
async def storyboard_checkpoint(
    project_id: str,
    episode_id: str,
    user: CurrentUser,
    session: SessionDep,
) -> dict:
    """q1125j：前端据此决定显示不显示「从头拆」，以及「已保留 N 段」。只读，不改任何东西。"""
    p = await _own(session, user, project_id)
    ep = await session.get(ProjectEpisode, episode_id)
    if ep is None or ep.project_id != p.id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "分集不存在")
    return storyboard_ckpt_summary(p.config_json or {}, ep.id)


@router.post(
    "/{project_id}/episodes/{episode_id}/storyboard", summary="生成分镜（建任务）"
)
async def generate_storyboard(
    project_id: str,
    episode_id: str,
    body: StoryboardRestartIn,
    user: CurrentUser,
    session: SessionDep,
) -> dict:
    """按这一集的剧本正文拆出分镜列表（只拆镜，不出片）。

    「生成本集」是一口气拆镜 + 出片；这里只拆，让用户先看分镜再决定出不出片。
    """
    p = await _own(session, user, project_id)
    ep = await session.get(ProjectEpisode, episode_id)
    if ep is None or ep.project_id != p.id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "分集不存在")
    if not (ep.script_text or "").strip():
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "这一集还没有剧本正文，请先补上剧本")
    reason = duplicate_task_reason("storyboard", await _active_project_tasks(
        session, user, p.id, ("generate_storyboard", "auto_episode", "render_episode", "render_fragment"), ep.id,
    ), force=bool(body.force))
    if reason:
        raise HTTPException(status.HTTP_409_CONFLICT, reason)
    # 只拆镜：这个任务从头到尾只调文本模型（见 _text_only_models）
    models = _text_only_models(p.config_json or {}, body.model_str)
    task = await task_svc.create_task(
        session,
        user,
        domain="comic",
        task_type="generate_storyboard",
        payload={
            "project_id": p.id,
            "episode_id": ep.id,
            "models": models,
            "model_str": body.model_str,
            "force": body.force,
            "from_scratch": body.from_scratch,
        },
        max_attempts=1,
    )
    return {"task": task_out(task)}


# ------------------------------------------------------------------ 阶段流转
@router.post("/{project_id}/stage", summary="切工作台阶段（上一步 / 下一步）")
async def set_stage(
    project_id: str, body: ProjectStageIn, user: CurrentUser, session: SessionDep
) -> dict:
    p = await _own(session, user, project_id, lock=True)
    # W2（11-25 打磨 4）：切换步骤只是界面停在哪一步，不刷新项目的「更新时间」。
    # 以前这里 `p.config_json = …` 会让 ORM 发 UPDATE，onupdate 顺手把 updated_at 改成现在，
    # 首页卡片就显示「刚刚更新」、「最近更新」排序也跟着乱。
    if (p.config_json or {}).get("stage") != body.stage:
        await _save_config_keep_updated_at(
            session, p, {**(p.config_json or {}), "stage": body.stage}
        )
    return {"project": project_out(p, await _comic_card(session, p))}


# ------------------------------------------------------------------ 资产：单张 / 全部
_ASSET_TASK_PARALLELISM = 4


def _asset_parallelism(model_str: str | None) -> int:
    """11-28：本机 Codex 出图一次只能出一张（codex_image 的锁，等 45 秒就报「正忙」/ 超时），
    4 路并行时 4 个素材全失败（「第一章 宿命相逢」实测）。这类渠道只开一路，其余照旧 4 路。"""
    if model_str == desktop_gemini.IMAGE:
        return desktop_gemini.slots.limit
    return 1 if str(model_str or "").strip().lower().startswith("codex-local") else _ASSET_TASK_PARALLELISM


def _split_asset_rows(rows: list[ProjectAsset], parallelism: int = _ASSET_TASK_PARALLELISM) -> list[list[ProjectAsset]]:
    """把一批资产拆成互不重叠的任务组，避免各任务抢到同一张。"""
    if not rows:
        return []
    batch_count = max(1, min(parallelism, len(rows)))
    # 按 batch_count 尽量均分成相邻的连续组（前面的组多分 1 个），
    # 不能先定一个固定 batch_size 再切——那样整除时会比 batch_count 少分出几组。
    base, extra = divmod(len(rows), batch_count)
    groups: list[list[ProjectAsset]] = []
    i = 0
    for g in range(batch_count):
        size = base + (1 if g < extra else 0)
        groups.append(rows[i : i + size])
        i += size
    return groups


async def _create_asset_tasks(
    session,
    user,
    *,
    project_id: str,
    rows: list[ProjectAsset],
    size: str,
    model_str: str | None,
) -> list:
    tasks = []
    effective_model = model_str
    if not effective_model:
        project = await session.get(Project, project_id)
        effective_model = ((getattr(project, "config_json", None) or {}).get("image_model")) if project else None
    if not effective_model and desktop_gemini.KEY in providers.usable_channel_keys():
        default = await model_catalog.resolve(session, None, scene="image_generation")
        if default and default.provider_key == desktop_gemini.KEY:
            effective_model = default.model_str
    for batch in _split_asset_rows(rows, _asset_parallelism(effective_model)):
        task = await task_svc.create_task(
            session,
            user,
            domain="comic",
            task_type="extract_assets",
            payload={
                "project_id": project_id,
                "asset_ids": [a.id for a in batch],
                "size": size,
                # ratio 交给 handler 按 kind 定：角色三视图横屏，其余 1:1
                "model_str": effective_model,
            },
            max_attempts=2,
        )
        tasks.append(task)
    return tasks


@router.post("/{project_id}/assets/{asset_id}/generate", summary="重出这一张资产图")
async def generate_one_asset(
    project_id: str,
    asset_id: str,
    user: CurrentUser,
    session: SessionDep,
    model_str: str | None = None,
    size: str | None = None,
    ratio: str | None = None,
) -> dict:
    """重出这一张。size / ratio 由调用方给（弹窗里那两颗选择器），不给就按原样。"""
    p = await _own(session, user, project_id)
    asset = await session.get(ProjectAsset, asset_id)
    if asset is None or asset.project_id != p.id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "资产不存在")
    reason = duplicate_task_reason(
        "asset", await _active_project_tasks(session, user, p.id, ("extract_assets",)),
        asset_id=asset.id, asset_ready=getattr(asset, "status", "") == "ready",
    )
    if reason:
        raise HTTPException(status.HTTP_409_CONFLICT, reason)
    # 重出必须先打回待生成 —— 提取任务只挑 pending/failed
    asset.status = "pending"
    await session.flush()
    task = await task_svc.create_task(
        session,
        user,
        domain="comic",
        task_type="extract_assets",
        payload={
            "project_id": p.id,
            "asset_ids": [asset.id],
            "size": size or "2K",
            # ratio 没给就交给 handler 按 kind 定：角色三视图横屏，其余 1:1
            "ratio": ratio,
            "model_str": model_str or (p.config_json or {}).get("image_model"),
        },
        max_attempts=2,
    )
    return {"task": task_out(task)}


@router.post("/{project_id}/assets/generate-all", summary="一键生成全部资源")
async def generate_all_assets(
    project_id: str,
    user: CurrentUser,
    session: SessionDep,
    kind: str | None = None,
    model_str: str | None = None,
    size: str = "2K",
) -> dict:
    p = await _own(session, user, project_id)
    stmt = select(ProjectAsset).where(ProjectAsset.project_id == p.id)
    if kind:
        stmt = stmt.where(ProjectAsset.kind == kind)
    rows = (await session.execute(stmt)).scalars().all()
    if not rows:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "还没有资产，请先做剧本分析")
    for a in rows:
        if a.status != "ready":
            a.status = "pending"
    await session.flush()
    # 音色跟图一起刷新：老项目里 AI 推荐的角色音色可能还是按旧规则配的。
    # 手动挑的不会被覆盖（见 resync_ai_character_voices）。
    if kind in (None, "character"):
        await resync_ai_character_voices(session, p.id)
    pending_rows = [a for a in rows if a.status != "ready"]
    tasks = await _create_asset_tasks(
        session,
        user,
        project_id=p.id,
        rows=pending_rows or rows[:1],
        size=size,
        model_str=model_str,
    )
    return {"task": task_out(tasks[0]), "tasks": [task_out(t) for t in tasks]}


@router.post("/{project_id}/assets/regenerate", summary="批量重出选中的资产图")
async def regenerate_assets(
    project_id: str, body: RegenAssetsIn, user: CurrentUser, session: SessionDep
) -> dict:
    """重出选中的这几张。

    和「一键生成」不同：这里**不看 status** —— 选中的一律打回待生成再出，
    所以已经出好的也能重出。最多拆成 4 个互不重叠的任务并行出图，每个任务
    内部仍按 sort_order 逐张处理。
    """
    p = await _own(session, user, project_id)
    ids = list(dict.fromkeys(body.asset_ids or []))
    if not ids:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "没有选中任何资产")
    rows = (
        await session.execute(
            select(ProjectAsset).where(
                ProjectAsset.project_id == p.id, ProjectAsset.id.in_(ids)
            )
        )
    ).scalars().all()
    if not rows:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "资产不存在")
    # 不看 status：选中的（含已 ready 的）都打回待生成
    for a in rows:
        a.status = "pending"
    await session.flush()
    # 音色跟图一起刷新：老项目里 AI 推荐的角色音色可能还是按旧规则配的。
    # 手动挑的不会被覆盖（见 resync_ai_character_voices）。
    if any(a.kind == "character" for a in rows):
        await resync_ai_character_voices(session, p.id)
    tasks = await _create_asset_tasks(
        session,
        user,
        project_id=p.id,
        rows=rows,
        size=body.size or "2K",
        model_str=body.model_str,
    )
    return {"task": task_out(tasks[0]), "tasks": [task_out(t) for t in tasks]}


# ------------------------------------------------------------------ 配音
@router.get("/{project_id}/voices", summary="音色库")
async def list_voices(project_id: str, user: CurrentUser, session: SessionDep) -> dict:
    await _own(session, user, project_id)
    return {"items": VOICE_LIBRARY, "default": DEFAULT_VOICE_KEY, "groups": VOICE_GROUPS}


@router.post("/{project_id}/voice/recommend", summary="按文案推荐音色（AI 推荐）")
async def recommend_voice_for_asset(
    project_id: str, body: VoiceRecommendIn, user: CurrentUser, session: SessionDep
) -> dict:
    await _own(session, user, project_id)
    profile = (await _character_profiles(session, project_id)).get(
        body.name.strip(), {}
    )
    return recommend_voice(
        text=body.text,
        name=body.name,
        description=body.description,
        stage_description=body.stage_description,
        bio=profile.get("bio", ""),
        role=profile.get("role", ""),
    )


@router.post("/{project_id}/voice", summary="合成配音（建任务）")
async def synthesize_voice(
    project_id: str, body: VoiceSynthIn, user: CurrentUser, session: SessionDep
) -> dict:
    p = await _own(session, user, project_id)
    ids = list(body.ids or [])
    if body.id and body.id not in ids:
        ids.append(body.id)
    if not ids and not body.overwrite:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "请指定要配音的资产，或选择全部重新生成")
    task = await task_svc.create_task(
        session,
        user,
        domain="comic",
        task_type="synthesize_voice",
        payload={
            "project_id": p.id,
            "target": body.target,
            "ids": ids or None,
            "voice_key": body.voice_key,
            "text": body.text,
            "overwrite": body.overwrite,
            "speed": body.speed,
            "format": body.format,
            "model_str": body.model_str,
        },
        max_attempts=2,
    )
    return {"task": task_out(task)}


# ------------------------------------------------------------------ 片段（单镜）
@router.post("/{project_id}/episodes/{episode_id}/fragments", summary="新增片段")
async def create_fragment(
    project_id: str, episode_id: str, user: CurrentUser, session: SessionDep,
    body: FragmentCreate | None = None,
) -> dict:
    p = await _own(session, user, project_id)
    ep = await session.get(ProjectEpisode, episode_id)
    if ep is None or ep.project_id != p.id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "分集不存在")
    anchor = None
    if body and body.after_fragment_id:
        anchor = await session.get(ProjectFragment, body.after_fragment_id)
        if anchor is None or anchor.episode_id != ep.id or anchor.project_id != p.id:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "插入位置不存在")
        busy = (await session.execute(select(TaskRun.id).where(
            TaskRun.user_id == user.id, TaskRun.status.in_(ACTIVE_STATUSES),
            TaskRun.domain == "comic",
        ))).scalars().all()
        for task_id in busy:
            task = await session.get(TaskRun, task_id)
            if (task.payload or {}).get("episode_id") == ep.id:
                raise HTTPException(status.HTTP_409_CONFLICT, "请先停止本集任务再插入分镜")
    nxt = (
        await session.execute(
            select(func.coalesce(func.max(ProjectFragment.index), 0)).where(
                ProjectFragment.episode_id == ep.id
            )
        )
    ).scalar() or 0
    idx = int(nxt) + 1
    clip_index = idx
    if anchor:
        frags = list((await session.execute(
            select(ProjectFragment).where(ProjectFragment.episode_id == ep.id)
        )).scalars().all())
        if not anchor.clip_index or any(
            f.clip_index == anchor.clip_index and f.index > anchor.index for f in frags
        ):
            raise HTTPException(status.HTTP_400_BAD_REQUEST, "请在片段最后一镜之后插入")
        idx = anchor.index + 1
        clip_index = anchor.clip_index + 1
        clips = list((await session.execute(
            select(ProjectClip).where(ProjectClip.episode_id == ep.id)
        )).scalars().all())
        for clip in clips:
            if clip.index >= clip_index:
                clip.index += 1
        for existing in frags:
            if existing.index >= idx:
                if existing.shot_no == f"镜头{existing.index}":
                    existing.shot_no = f"镜头{existing.index + 1}"
                existing.index += 1
            if existing.clip_index >= clip_index:
                existing.clip_index += 1
    frag = ProjectFragment(
        project_id=p.id,
        episode_id=ep.id,
        index=idx,
        # 手动新建的分镜自己就是一个片段，不并进上一段
        clip_index=clip_index,
        shot_no=f"镜头{idx}",
        prompt="",
        duration_sec=4.0,
        status="pending",
        audio_status="skipped",
    )
    session.add(frag)
    await session.flush()
    # 新分镜自己就是一个片段 —— 让片段层跟上（见 _sync_episode_clips）
    await _sync_episode_clips(session, ep)
    return {"fragment": fragment_out(frag)}


# 合并不设时长门槛：片段只是编排 / 连播单位，用户勾几镜就合几镜。
# 超过上游单次上限（12 秒）只在前端提醒；出片仍整段提交一次（不逐镜），
# 时长由 _video_duration 夹到当前模型允许的最大档位。


@router.post(
    "/{project_id}/episodes/{episode_id}/clips/merge", summary="合并分镜成一个片段"
)
async def merge_clips(
    project_id: str,
    episode_id: str,
    body: ClipGroupIn,
    user: CurrentUser,
    session: SessionDep,
) -> dict:
    """把选中的几个分镜合成一个片段。

    只动编排（clip_index），不碰出片 —— 每镜照旧各自生成，
    播放这个片段时按 index 顺序连播，看起来就是一条完整的。
    只选 1 个 = 把它独立成一个片段（从原片段里摘出来）。
    """
    p = await _own(session, user, project_id)
    ep = await session.get(ProjectEpisode, episode_id)
    if ep is None or ep.project_id != p.id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "分集不存在")

    ids = list(dict.fromkeys(body.fragment_ids or []))
    # 选 1 个也允许：那等于把它从原片段里摘出来、自己成一个片段。
    if not ids:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "没有选中分镜")

    rows = (
        await session.execute(
            select(ProjectFragment).where(
                ProjectFragment.episode_id == ep.id, ProjectFragment.id.in_(ids)
            )
        )
    ).scalars().all()
    if len(rows) != len(ids):
        raise HTTPException(status.HTTP_404_NOT_FOUND, "有分镜不存在于本集")

    # 超时长不拦：合并只改编排；出片仍整段提交一次（不逐镜），前端只提醒

    async def _next_clip_index() -> int:
        """给一个没人用过的新片段号（别拿镜号顶，会跟已有片段撞号）。"""
        used = (
            await session.execute(
                select(ProjectFragment.clip_index).where(ProjectFragment.episode_id == ep.id)
            )
        ).scalars().all()
        return max({int(x) for x in used if x} | {0}) + 1

    # 目标片段号分四种情况：
    #   · 分散在多个片段 → 并进「最靠前」的那个（这才是真的合并）
    #   · 全都只在一个片段里，而且正好是它的全部成员 → 本来就是这个片段，幂等返回
    #   · 只在一个片段里、但只是它的一部分 → 摘出来，自己成一个新片段
    #   · 都没编过（刚拆完镜）→ 新号
    # 以前一律取 min：第二 / 第三种都变成原号，点「生成片段」等于什么都没干
    # （用户报「生成片段没成功」）。
    assigned = sorted({int(f.clip_index) for f in rows if f.clip_index})
    if len(assigned) > 1:
        target = assigned[0]
    elif len(assigned) == 1:
        members = set(
            (
                await session.execute(
                    select(ProjectFragment.id).where(
                        ProjectFragment.episode_id == ep.id,
                        ProjectFragment.clip_index == assigned[0],
                    )
                )
            )
            .scalars()
            .all()
        )
        if members == set(ids):
            # 这几镜本来就是这一个片段，不必改也不用报错
            return await _episode_fragments(session, ep)
        target = await _next_clip_index()
    else:
        target = await _next_clip_index()
    for f in rows:
        f.clip_index = target
    await session.flush()
    # 合并后片段号会留空洞（11-23 实测合并后从 2 开始，界面叫「片段01」、整集预览和
    # 任务中心叫「第 2 段 / 第 2 镜」）；按剧情顺序重排成 1..N，片段行跟着改号
    await _renumber_clip_indexes_by_story(session, ep)
    await _sync_episode_clips(session, ep)
    return await _episode_fragments(session, ep)


@router.post(
    "/{project_id}/episodes/{episode_id}/clips/dissolve", summary="解散片段（分镜保留）"
)
async def dissolve_clips(
    project_id: str,
    episode_id: str,
    body: ClipGroupIn,
    user: CurrentUser,
    session: SessionDep,
) -> dict:
    """把这个片段解散：成员分镜回到「未编入片段」，**分镜本身一个都不删**。

    片段是编排单位，解散只改编排；要删镜头请直接删分镜（别让删片段顺手把镜头也带走）。
    """
    p = await _own(session, user, project_id)
    ep = await session.get(ProjectEpisode, episode_id)
    if ep is None or ep.project_id != p.id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "分集不存在")

    ids = list(dict.fromkeys(body.fragment_ids or []))
    if not ids:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "没有选中分镜")
    rows = (
        await session.execute(
            select(ProjectFragment).where(
                ProjectFragment.episode_id == ep.id, ProjectFragment.id.in_(ids)
            )
        )
    ).scalars().all()
    if len(rows) != len(ids):
        raise HTTPException(status.HTTP_404_NOT_FOUND, "有分镜不存在于本集")

    for f in rows:
        f.clip_index = 0  # 0 = 还没编进任何片段（见 _clip_groups）
        f.clip_id = None
    await session.flush()
    await _sync_episode_clips(session, ep)
    return await _episode_fragments(session, ep)


@router.post(
    "/{project_id}/episodes/{episode_id}/clips/split", summary="拆开片段（每个分镜独立）"
)
async def split_clips(
    project_id: str,
    episode_id: str,
    body: ClipGroupIn,
    user: CurrentUser,
    session: SessionDep,
) -> dict:
    """把选中的分镜从各自片段里摘出来，一个分镜一个片段。"""
    p = await _own(session, user, project_id)
    ep = await session.get(ProjectEpisode, episode_id)
    if ep is None or ep.project_id != p.id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "分集不存在")

    ids = list(dict.fromkeys(body.fragment_ids or []))
    if not ids:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "没有选中分镜")

    # 必须按镜号排：不排序时 PostgreSQL 的返回顺序不定，拆出来的片段号会乱
    # （11-23 全流程实测：镜 1/2/3/4 被编成片段 4/2/5/3，衔接和首尾帧串联全按错的顺序走）
    rows = (
        await session.execute(
            select(ProjectFragment)
            .where(ProjectFragment.episode_id == ep.id, ProjectFragment.id.in_(ids))
            .order_by(ProjectFragment.index.asc())
        )
    ).scalars().all()
    if len(rows) != len(ids):
        raise HTTPException(status.HTTP_404_NOT_FOUND, "有分镜不存在于本集")

    used = {
        int(x)
        for x in (
            await session.execute(
                select(ProjectFragment.clip_index).where(ProjectFragment.episode_id == ep.id)
            )
        ).scalars().all()
        if x is not None
    }
    nxt = max(used | {0})
    for f in rows:
        nxt += 1
        f.clip_index = nxt
    await session.flush()
    # 新号是追加在最后的；按剧情顺序把整集片段号重排成 1..N（片段行跟着改号，成片不丢）
    await _renumber_clip_indexes_by_story(session, ep)
    await _sync_episode_clips(session, ep)
    return await _episode_fragments(session, ep)


def story_order_clip_mapping(fragment_clip_indexes: list[int]) -> dict[int, int]:
    """按镜号顺序（传入的列表已按分镜 index 排好）给片段号重新编成 1..N。

    返回 {旧片段号: 新片段号}；0 / 空 = 没编进片段，不参与。
    """
    order: list[int] = []
    for value in fragment_clip_indexes:
        ci = int(value or 0)
        if ci and ci not in order:
            order.append(ci)
    return {old: new for new, old in enumerate(order, start=1)}


async def _renumber_clip_indexes_by_story(session: AsyncSession, ep: ProjectEpisode) -> None:
    """让片段号跟剧情顺序一致：分镜的 clip_index 和片段行的 index 一起改。

    片段行按旧号对应新号改，成片 / 提示词跟着它原来那组分镜走；已经没有成员的旧片段行
    改成负号，交给 _sync_episode_clips 当孤儿清掉，避免和新号撞上被误复用。
    """
    frags = (
        await session.execute(
            select(ProjectFragment)
            .where(ProjectFragment.episode_id == ep.id)
            .order_by(ProjectFragment.index.asc())
        )
    ).scalars().all()
    mapping = story_order_clip_mapping([f.clip_index for f in frags])
    if all(old == new for old, new in mapping.items()):
        return
    clips = (
        await session.execute(select(ProjectClip).where(ProjectClip.episode_id == ep.id))
    ).scalars().all()
    for c in clips:
        if c.index in mapping:
            c.index = mapping[c.index]
        else:
            c.index = -abs(int(c.index or 0)) - 100000
    for f in frags:
        if f.clip_index:
            f.clip_index = mapping[int(f.clip_index)]
    await session.flush()


# ------------------------------------------------------------------ 片段（clip）层
# 分镜 → 片段两级（对齐参考站 aimetis）：分镜是出片单位，片段是编排 + 提示词单位。
# 分组键仍是分镜的 clip_index，`_sync_episode_clips` 负责让片段行跟它一致。
@router.get("/{project_id}/episodes/{episode_id}/review-versions", summary="本集可审片的成片版本")
async def episode_review_versions(
    project_id: str, episode_id: str, user: CurrentUser, session: SessionDep
) -> dict[str, list[str]]:
    p = await _own(session, user, project_id)
    ep = await session.get(ProjectEpisode, episode_id)
    if ep is None or ep.project_id != p.id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "分集不存在")
    # 与播放器一致，当前成片在前，历史从新到旧。整集一次查完，不回填历史或加载提示词。
    rows = await session.execute(
        select(ProjectClip.id, ProjectClip.video_url, ProjectClipVersion.video_url)
        .outerjoin(ProjectClipVersion, and_(
            ProjectClipVersion.clip_id == ProjectClip.id,
            ProjectClipVersion.project_id == p.id,
            ProjectClipVersion.video_url.is_not(None),
        ))
        .where(ProjectClip.project_id == p.id, ProjectClip.episode_id == ep.id, ProjectClip.is_current.is_(True))
        .order_by(ProjectClip.index, ProjectClipVersion.created_at.desc(), ProjectClipVersion.id.desc())
    )
    versions: dict[str, list[str]] = {}
    for clip_id, current, previous in rows:
        if clip_id not in versions:
            versions[clip_id] = [current] if current else []
        if previous:
            versions[clip_id].append(previous)
    return versions


@router.get("/{project_id}/episodes/{episode_id}/clips", summary="片段列表")
async def list_clips(
    project_id: str, episode_id: str, user: CurrentUser, session: SessionDep
) -> dict:
    p = await _own(session, user, project_id)
    ep = await session.get(ProjectEpisode, episode_id)
    if ep is None or ep.project_id != p.id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "分集不存在")
    items = await _episode_clips(session, ep)
    await _attach_render_version_counts(session, p.id, items)
    return {"episode": episode_out(ep), "items": items}


@router.post(
    "/{project_id}/episodes/{episode_id}/clips/prompts", summary="生成片段提示词（建任务）"
)
async def generate_clip_prompts(
    project_id: str,
    episode_id: str,
    body: ClipPromptIn,
    user: CurrentUser,
    session: SessionDep,
) -> dict:
    """把一个片段（或整集所有片段）写成提示词文档。

    一次请求一条任务，任务内部按片段**逐个**推进（requeue），前端进度条是真的。
    """
    p = await _own(session, user, project_id)
    ep = await session.get(ProjectEpisode, episode_id)
    if ep is None or ep.project_id != p.id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "分集不存在")
    ids = [i for i in dict.fromkeys(body.clip_ids or []) if i]
    if body.h3_preview_workflow and len(ids) != 1:
        raise HTTPException(422, "请选择一个分镜预览英文提示词")
    adjustment = {}
    if body.expected_version is not None or body.use_current_prompt:
        if len(ids) != 1 or body.h3_preview_workflow or body.expected_version is None:
            raise HTTPException(422, "AI 调整需要指定一个片段和已核对的提示词版本")
        clip = await session.get(ProjectClip, ids[0])
        if clip is None or clip.project_id != p.id or clip.episode_id != ep.id:
            raise HTTPException(404, "片段不存在于本集")
        conflict = adjustment_conflict(clip, body.expected_version, body.use_current_prompt)
        if conflict:
            raise HTTPException(409, conflict)
        adjustment = {"expected_version": body.expected_version, "use_current_prompt": body.use_current_prompt}
    elif ids:
        found = (
            await session.execute(
                select(ProjectClip.id).where(
                    ProjectClip.episode_id == ep.id, ProjectClip.id.in_(ids)
                )
            )
        ).scalars().all()
        if len(found) != len(ids):
            raise HTTPException(status.HTTP_404_NOT_FOUND, "有片段不存在于本集")
    reason = duplicate_task_reason(
        "clip_prompt", await _active_project_tasks(session, user, p.id, ("generate_clip_prompt",), ep.id),
        clip_ids=ids,
    )
    if reason:
        raise HTTPException(status.HTTP_409_CONFLICT, reason)
    task = await task_svc.create_task(
        session,
        user,
        domain="comic",
        task_type="generate_clip_prompt",
        payload={
            "project_id": p.id,
            "episode_id": ep.id,
            "clip_ids": ids,
            "h3_preview_workflow": body.h3_preview_workflow,
            # 写提示词也只调文本模型，别把图像 / 视频模型列到任务卡上
            "models": _text_only_models(p.config_json or {}, body.model_str),
            "model_str": body.model_str,
            "ratio": body.ratio or (p.config_json or {}).get("ratio"),
            # 「AI 调整」里用户补充的调整要求；没填就是 None，任务行为与以前一致
            "instruction": (body.instruction or "").strip() or None,
            **adjustment,
        },
        max_attempts=1,
    )
    return {"task": task_out(task)}


from pydantic import BaseModel as _LookBase, Field as _LookField  # noqa: E402 —— 11-28（本文件的 _BaseModel 别名在后面才导入）


class ClipLookIn(_LookBase):
    """11-28：按片段选角色形象。look_id 为空 = 这些片段恢复用素材的当前形象。"""

    asset_id: str
    look_id: str | None = None
    clip_ids: list[str] = _LookField(default_factory=list)


@router.put("/{project_id}/episodes/{episode_id}/clip-looks", summary="按片段选角色形象")
async def set_clip_looks(
    project_id: str, episode_id: str, body: ClipLookIn, user: CurrentUser, session: SessionDep,
) -> dict:
    """给本集的若干片段指定某个角色用哪套形象（出片参考图换成那套、衔接按换装处理）。

    只改片段上的选择，不改素材本身；选择变了的片段：版本号 +1，已有成片标过期（旧片保留）。
    片段里没出场这个角色的跳过。
    """
    from app.services.clip_looks import clip_reference_sources, pinned_character_clip_ids, with_look

    p = await _own(session, user, project_id)
    ep = await session.get(ProjectEpisode, episode_id)
    if ep is None or ep.project_id != p.id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "分集不存在")
    asset = await session.get(ProjectAsset, body.asset_id)
    if asset is None or asset.project_id != p.id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "素材不存在")
    if asset.kind != "character":
        raise HTTPException(422, "只有角色可以按片段选形象")
    look = None
    if body.look_id:
        items = normalize_looks(getattr(asset, "looks", None), asset.image_url)
        look = next((x for x in items if x["id"] == body.look_id), None)
        if look is None:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "这套形象不存在，请刷新页面")
        if any(x["id"] == "current" for x in items):
            # 旧数据回填出来的那套 id 是临时的：落库换成真 id，片段里存的 id 以后才稳定
            asset.looks = storable(items)
            url = look["url"]
            look = next(x for x in normalize_looks(asset.looks, asset.image_url) if x["url"] == url)
    ids = [i for i in dict.fromkeys(body.clip_ids or []) if i]
    if not ids:
        raise HTTPException(422, "请选择片段")
    clips = (await session.execute(
        select(ProjectClip).where(ProjectClip.episode_id == ep.id, ProjectClip.id.in_(ids))
    )).scalars().all()
    updated, skipped, changed = [], [], []
    pinned = await pinned_character_clip_ids(session, asset, episode_id=ep.id)
    for clip in sorted(clips, key=lambda c: c.index or 0):
        if clip.id not in pinned and str(asset.id) not in {str(x) for x in (clip.referenced_asset_ids or [])}:
            skipped.append(clip.index)
            continue
        before = clip_reference_sources(asset, clip, ep.index)
        clip.asset_looks = with_look(clip, asset.id, look)
        updated.append(clip.index)
        current = clip_reference_sources(asset, clip, ep.index)
        if current != before:
            changed.append(clip.index)
            clip.version = int(clip.version or 1) + 1
            await mark_video_stale(session, clip, clear_auto_frames=current[0] != before[0])
    await session.flush()
    return {"updated": updated, "changed": changed, "skipped": skipped,
            "look": look, "asset_id": asset.id}


async def _own_clip(session, p: Project, clip_id: str) -> ProjectClip:
    clip = await session.get(ProjectClip, clip_id)
    if clip is None or clip.project_id != p.id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "片段不存在")
    return clip


async def _advance_clip_version(session: AsyncSession, clip: ProjectClip) -> None:
    # 两个窗口可以同时读到相同版本。先在事务里按旧版本抢占这次写入，再存历史和改正文。
    version = int(clip.version or 1)
    updated = await session.execute(
        update(ProjectClip)
        .where(ProjectClip.id == clip.id, ProjectClip.version == version)
        .values(version=version + 1)
        .execution_options(synchronize_session=False)
    )
    if updated.rowcount != 1:
        raise HTTPException(409, "提示词已更新，请重新载入最新稿后再保存。当前草稿尚未覆盖。")
    clip.version = version + 1


async def _clip_members(session, clip: ProjectClip):
    return (
        await session.execute(
            select(ProjectFragment)
            .where(ProjectFragment.project_id == clip.project_id, ProjectFragment.clip_id == clip.id)
            .order_by(ProjectFragment.index.asc())
        )
    ).scalars().all()


@router.get("/{project_id}/episodes/{episode_id}/voice-check", summary="核对本集各片段的台词、口型和音色")
async def episode_voice_check(
    project_id: str, episode_id: str, user: CurrentUser, session: SessionDep, model_str: str | None = None,
) -> dict:
    from app.services.clip_voice_review import check_episode_voices

    p = await _own(session, user, project_id)
    ep = await session.get(ProjectEpisode, episode_id)
    if ep is None or ep.project_id != p.id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "分集不存在")
    model = _video_only_models(p.config_json or {}, model_str, episode_id=ep.id)
    return await check_episode_voices(session, user.id, model.get("video_generation"), ep)


@router.get("/{project_id}/clips/{clip_id}/voice-check", summary="核对片段的台词、口型和音色")
async def clip_voice_check(
    project_id: str, clip_id: str, user: CurrentUser, session: SessionDep, model_str: str | None = None,
) -> dict:
    from app.services.clip_voice_review import check_clip_voices

    p = await _own(session, user, project_id)
    clip = await _own_clip(session, p, clip_id)
    model = _video_only_models(p.config_json or {}, model_str, episode_id=clip.episode_id)
    return await check_clip_voices(session, user.id, model.get("video_generation"), clip, await _clip_members(session, clip))


@router.get("/{project_id}/clips/{clip_id}/picture-check", summary="核对本段的画面素材、角色造型和可用图位")
async def clip_picture_check(
    project_id: str, clip_id: str, user: CurrentUser, session: SessionDep, model_str: str | None = None,
) -> dict:
    from app.services.clip_picture_review import check_clip_pictures

    p = await _own(session, user, project_id)
    clip = await _own_clip(session, p, clip_id)
    model = _video_only_models(p.config_json or {}, model_str, episode_id=clip.episode_id)
    return await check_clip_pictures(session, user.id, p, model.get("video_generation"), clip,
                                     await _clip_members(session, clip))


@router.get("/{project_id}/clips/{clip_id}", summary="片段详情")
async def get_clip(project_id: str, clip_id: str, user: CurrentUser, session: SessionDep) -> dict:
    p = await _own(session, user, project_id)
    clip = await _own_clip(session, p, clip_id)
    members = await _clip_members(session, clip)
    return {
        "clip": clip_out(clip, [f.id for f in members]),
        "items": [fragment_out(f) for f in members],
    }


@router.get("/{project_id}/clips/{clip_id}/versions", summary="片段描述的历史版本")
async def list_clip_versions(
    project_id: str, clip_id: str, user: CurrentUser, session: SessionDep
) -> dict:
    """第 1 条永远是「当前」，后面按新→旧跟历史。"""
    p = await _own(session, user, project_id)
    clip = await _own_clip(session, p, clip_id)
    rows = (
        (
            await session.execute(
                select(ProjectClipVersion)
                .where(
                    ProjectClipVersion.clip_id == clip.id,
                    ProjectClipVersion.video_url.is_(None),
                )
                .order_by(
                    ProjectClipVersion.created_at.desc(),
                    ProjectClipVersion.id.desc(),
                )
            )
        )
        .scalars()
        .all()
    )
    return {
        "version": int(clip.version or 1),
        "items": [
            {
                "id": None,
                "title": clip.title,
                "prompt": clip.prompt,
                "referenced_asset_ids": clip.referenced_asset_ids or [],
                "is_current": True,
                "created_at": clip.updated_at.isoformat() if clip.updated_at else None,
            }
        ]
        + [
            {
                "id": v.id,
                "title": v.title,
                "prompt": v.prompt,
                "referenced_asset_ids": v.referenced_asset_ids or [],
                "refs_from_prompt": v.referenced_asset_ids is None,
                "is_current": False,
                "created_at": v.created_at.isoformat() if v.created_at else None,
            }
            for v in rows
        ]
    }


async def _restore_clip_prompt(
    session: AsyncSession, clip: ProjectClip, ver: ProjectClipVersion,
) -> None:
    """提示词历史和成片历史共用一次受版本保护的换稿，素材顺序跟着原稿走。"""
    await _advance_clip_version(session, clip)
    snapshot_clip(session, clip)
    clip.prompt = ver.prompt
    clip.prompt_edited = bool(ver.prompt)
    if ver.referenced_asset_ids is None:
        # 没存过素材列表的老稿只按自身内联标记和 @名称 重建，不继承换稿前的引用。
        await sync_clip_refs_from_prompt(session, clip)
        return
    ids = list(ver.referenced_asset_ids)
    if ids:
        valid = set((await session.scalars(select(ProjectAsset.id).where(
            ProjectAsset.project_id == clip.project_id, ProjectAsset.id.in_(ids),
        ))).all())
        ids = [aid for aid in ids if aid in valid]
    clip.referenced_asset_ids = ids


@router.post(
    "/{project_id}/clips/{clip_id}/versions/{version_id}/restore",
    summary="把历史版本换回当前",
)
async def restore_clip_version(
    project_id: str, clip_id: str, version_id: str, user: CurrentUser, session: SessionDep,
    body: ClipVersionRestore | None = None,
) -> dict:
    p = await _own(session, user, project_id)
    clip = await _own_clip(session, p, clip_id)
    if body and body.expected_version is not None and body.expected_version != int(clip.version or 1):
        raise HTTPException(409, "当前稿已更新，请重新核对后再换回。")
    ver = await session.get(ProjectClipVersion, version_id)
    if ver is None or ver.clip_id != clip.id or ver.video_url is not None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "版本不存在")
    previous_refs = list(clip.referenced_asset_ids or [])
    await _restore_clip_prompt(session, clip, ver)
    if ver.title is not None:
        clip.title = ver.title
    # 换稿就是换一版提示词；已有成片不再对得上当前稿
    await mark_video_stale(session, clip, clear_auto_frames=previous_refs != (clip.referenced_asset_ids or []))
    await session.delete(ver)
    await session.flush()
    members = (
        await session.execute(
            select(ProjectFragment.id)
            .where(ProjectFragment.clip_id == clip.id)
            .order_by(ProjectFragment.index.asc())
        )
    ).scalars().all()
    return {"clip": clip_out(clip, list(members))}


@router.get(
    "/{project_id}/clips/{clip_id}/render-versions",
    summary="片段成片的历史版本",
)
async def list_clip_render_versions(
    project_id: str, clip_id: str, user: CurrentUser, session: SessionDep
) -> dict:
    """第 1 条是当前成片，后面按新→旧排列。旧素材按明确 clip_id 归属懒回填。"""
    p = await _own(session, user, project_id)
    clip = await _own_clip(session, p, clip_id)
    await backfill_clip_video_versions(session, clip)
    rows = (
        (
            await session.execute(
                select(ProjectClipVersion)
                .where(
                    ProjectClipVersion.clip_id == clip.id,
                    ProjectClipVersion.video_url.is_not(None),
                )
                .order_by(
                    ProjectClipVersion.created_at.desc(),
                    ProjectClipVersion.id.desc(),
                )
            )
        )
        .scalars()
        .all()
    )
    submissions = (await session.execute(
        select(TaskRun.id, TaskRun.created_at, TaskRun.payload['prompt'].as_string())
        .where(TaskRun.user_id == user.id, TaskRun.domain == 'comfyui',
               TaskRun.payload['project_id'].as_string() == p.id,
               TaskRun.payload['clip_id'].as_string() == clip.id,
               TaskRun.upstream_task_id.is_not(None))
        .order_by(TaskRun.created_at.desc(), TaskRun.id.desc()).limit(3)
    )).all()
    if not submissions:
        submissions = (await session.execute(
            select(TaskRun.id, TaskRun.created_at, TaskRun.result['video_prompt'].as_string())
            .where(TaskRun.user_id == user.id, TaskRun.domain == 'comic',
                   TaskRun.payload['project_id'].as_string() == p.id,
                   TaskRun.result['clip_id'].as_string() == clip.id,
                   TaskRun.result['video_prompt'].as_string().is_not(None))
            .order_by(TaskRun.created_at.desc(), TaskRun.id.desc()).limit(3)
        )).all()
    items = [clip_current_render_version_out(clip)] + [clip_render_version_out(v) for v in rows]
    # 每一版成片是哪个模型 / 工作流出的：从成片素材的 source_model_label 读（不改表结构）
    urls = [str(item.get("video_url") or "") for item in items if isinstance(item, dict) and item.get("video_url")]
    labels: dict[str, str] = {}
    if urls:
        from app.models import Asset

        assets = (await session.execute(select(Asset).where(
            Asset.user_id == user.id, Asset.type == "video",
            or_(Asset.url.in_(urls), Asset.cdn_url.in_(urls)),
        ))).scalars().all()
        for asset in assets:
            params = asset.source_params if isinstance(asset.source_params, dict) else {}
            label = (asset.source_model_label or params.get("workflow_name") or params.get("model_label")
                     or asset.source_model or "")
            for url in (asset.url, asset.cdn_url):
                if url and label:
                    labels.setdefault(url, str(label)[:80])
    for item in items:
        if isinstance(item, dict):
            item["model_label"] = labels.get(str(item.get("video_url") or ""), "")
    return {
        "items": items,
        "submitted_prompts": [{"id": task_id, "created_at": created_at, "prompt": prompt}
                              for task_id, created_at, prompt in submissions],
    }


@router.post(
    "/{project_id}/clips/{clip_id}/render-versions/{version_id}/restore",
    summary="把历史成片换回当前",
)
async def restore_clip_render_version(
    project_id: str,
    clip_id: str,
    version_id: str,
    user: CurrentUser,
    session: SessionDep,
    with_prompt: bool = Query(False, description="同时把提示词换回这次成片当时的版本"),
) -> dict:
    p = await _own(session, user, project_id)
    clip = await _own_clip(session, p, clip_id)
    if clip.video_status == "rendering":
        raise HTTPException(status.HTTP_409_CONFLICT, "当前分镜正在生成，请先取消或等待完成后再切换版本")
    ver = await session.get(ProjectClipVersion, version_id)
    if ver is None or ver.clip_id != clip.id or not ver.video_url:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "版本不存在")

    # 交换而不是复制：当前成片先存历史，选中的这条回到片段上。
    snapshot_clip_video(session, clip)
    tail_changed = (clip.video_url, clip.last_frame_url) != (ver.video_url, ver.last_frame_url)
    previous_refs = list(clip.referenced_asset_ids or [])
    saved_prompt = (ver.prompt or "").strip()
    # 只认真正的 True：直接调用函数时 with_prompt 可能是 Query(False) 默认对象，它是真值
    if with_prompt is True and saved_prompt and (
        saved_prompt != (clip.prompt or "").strip()
        or (ver.referenced_asset_ids is not None and ver.referenced_asset_ids != previous_refs)
    ):
        await _restore_clip_prompt(session, clip, ver)
    same_prompt = saved_prompt == (clip.prompt or "").strip()
    same_refs = list(ver.referenced_asset_ids or []) == list(clip.referenced_asset_ids or [])
    clip.video_url = ver.video_url
    clip.last_frame_url = ver.last_frame_url
    clip.video_status = "ready" if same_prompt and same_refs else "stale"
    clip.quality_review = None
    members = (
        await session.execute(
            select(ProjectFragment)
            .where(ProjectFragment.clip_id == clip.id)
            .order_by(ProjectFragment.index.asc())
        )
    ).scalars().all()
    for member in members:
        if previous_refs != (clip.referenced_asset_ids or []):
            discard_auto_first_frame(member)
        member.status = "ready"
    if tail_changed:
        await _invalidate_chain_followers(session, clip)
    await session.delete(ver)
    await session.flush()
    return {"clip": clip_out(clip, [f.id for f in members])}


@router.delete(
    "/{project_id}/clips/{clip_id}/render-versions/{version_id}",
    summary="删除一条历史成片",
)
async def delete_clip_render_version(
    project_id: str, clip_id: str, version_id: str, user: CurrentUser, session: SessionDep,
) -> dict:
    """只删历史记录，不删当前成片；视频文件仍在素材库里，可以从那里找回。"""
    p = await _own(session, user, project_id)
    clip = await _own_clip(session, p, clip_id)
    ver = await session.get(ProjectClipVersion, version_id)
    if ver is None or ver.clip_id != clip.id or not ver.video_url:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "版本不存在")
    await session.delete(ver)
    await session.flush()
    return {"ok": True}


@router.post("/{project_id}/clips/{clip_id}/review", summary="人工确认当前分镜验收通过")
async def review_clip(
    project_id: str, clip_id: str, body: ClipReviewIn, user: CurrentUser, session: SessionDep,
) -> dict:
    p = await _own(session, user, project_id)
    clip = await _own_clip(session, p, clip_id)
    members = (
        await session.execute(
            select(ProjectFragment).where(ProjectFragment.clip_id == clip.id)
            .order_by(ProjectFragment.index.asc())
        )
    ).scalars().all()
    items = [clip] if clip.video_url else members
    urls = [item.video_url for item in items]
    if (
        clip.version != body.version
        or clip.video_status not in (("ready", "stale") if body.accept_existing else ("ready",))
        or not items
        or any(member.status == 'rendering' for member in members)
        or not all(urls)
        or urls != body.video_urls
        or (not clip.video_url and any(member.status not in (
            ("ready", "stale") if body.accept_existing else ("ready",)
        ) for member in members))
    ):
        raise HTTPException(status.HTTP_409_CONFLICT, "成片或稿件状态已变化，请刷新并重新看片确认")
    for url in urls:
        path = storage.local_path(url)
        if path is None or not path.is_file():
            raise HTTPException(status.HTTP_409_CONFLICT, "成片文件缺失，无法确认验收")
    if body.accept_existing:
        from app.services.clip_repair import extract_boundary

        try:
            tail = await extract_boundary(user.id, urls[-1], last=True)
        except ValueError as exc:
            raise HTTPException(409, str(exc)) from exc
        updated = await session.execute(update(ProjectClip).where(
            ProjectClip.id == clip.id, ProjectClip.version == body.version,
            ProjectClip.video_url == clip.video_url,
            ProjectClip.video_status.in_(['ready', 'stale']),
        ).values(last_frame_url=tail, video_status='ready'))
        if updated.rowcount != 1:
            raise HTTPException(409, '抽帧期间稿件或成片已变化，请刷新后重新确认')
        clip.last_frame_url = tail
        clip.video_status = "ready"
        for member in members:
            member.status = "ready"
        if not clip.video_url:
            members[-1].last_frame_url = tail
    for item in items:
        item.quality_review = {
            "status": "passed", "source": "manual", "reason": "用户看片后人工确认",
            "video_url": item.video_url,
            "reviewed_at": datetime.now().isoformat(),
            **({"prompt_version": item.version} if item is clip else {}),
        }
    await session.flush()
    return {
        "clip": clip_out(clip, [member.id for member in members]),
        "fragments": [fragment_out(member) for member in members],
    }


@router.post('/{project_id}/clips/{clip_id}/bridge', summary='用前后镜首尾帧补拍当前镜')
async def bridge_clip(
    project_id: str, clip_id: str, body: ClipBridgeIn, user: CurrentUser, session: SessionDep,
) -> dict:
    from app.services.clip_repair import bridge_boundaries, clip_members, repair_workflow

    project = await _own(session, user, project_id)
    clip = await _own_clip(session, project, clip_id)
    await _ensure_episode_render_idle(session, user.id, clip.episode_id)
    if clip.version != body.version or not (clip.prompt or '').strip():
        raise HTTPException(409, '当前稿件已变化或缺少提示词，请刷新后再补拍')
    try:
        previous, following = await bridge_boundaries(session, clip)
        if previous != body.previous_video_urls or following != body.next_video_urls:
            raise HTTPException(409, '相邻成片已变化，请刷新并重新确认补拍边界')
        workflow = await repair_workflow(session, user.id)
    except ValueError as exc:
        raise HTTPException(409, str(exc)) from exc
    members = await clip_members(session, clip)
    if not members:
        raise HTTPException(409, '当前分镜没有可补拍的镜头')
    task = await task_svc.create_task(session, user, domain='comic', task_type='render_fragment', payload={
        'project_id': project.id, 'episode_id': clip.episode_id,
        'fragment_ids': [m.id for m in members], 'bridge_clip_id': clip.id,
        'bridge_version': clip.version, 'bridge_previous_urls': previous, 'bridge_next_urls': following,
        'bridge_workflow_id': workflow.id, 'resolution': body.resolution,
        'ratio': _project_ratio(project.config_json or {}), 'mode': 'video',
        'models': {'text_generation': (project.config_json or {}).get('text_model')},
    }, max_attempts=1)
    return {'task': task_out(task)}


async def _checked_opening_asset(session: AsyncSession, project: Project, body: ClipPatch) -> str:
    """请求中的地址只参与比对。限定本项目素材的当前本地图片，不接收任意文件路径。"""
    from starlette.concurrency import run_in_threadpool

    url = await session.scalar(select(ProjectAsset.image_url).where(
        ProjectAsset.id == body.first_frame_asset_id, ProjectAsset.project_id == project.id,
    ).with_for_update())
    if not url or url != body.first_frame_asset_url:
        raise HTTPException(409, "首帧素材已更换或删除，请刷新后重新选择")
    parts = url.removeprefix("/static/").split("/")
    if (not url.startswith("/static/") or any(part in ("", ".", "..") for part in parts)
            or any(char in url for char in "\\:%?#\0")
            or (len(parts) >= 3 and parts[0] in ("uploads", "generated") and parts[1] != project.user_id)):
        raise HTTPException(409, "请从当前项目选择可用的本地图片作为首帧")
    try:
        path = storage.local_path(url)
        if (path and storage.guess_kind(path) == "image"
                and path.resolve().is_relative_to(storage.static_root().resolve())
                and path.is_file() and path.stat().st_size):
            issue = await run_in_threadpool(storage.media_aspect_issue, path, _project_ratio(project.config_json or {}))
            if issue:
                raise HTTPException(409, f"首帧{issue}。请选择与项目画幅匹配的图片。")
            return url
    except (OSError, ValueError, RuntimeError):
        pass
    raise HTTPException(409, "首帧素材文件不可用，请重新选择图片")


@router.patch("/{project_id}/clips/{clip_id}", summary="改片段（标题 / 提示词文档）")
async def patch_clip(
    project_id: str, clip_id: str, body: ClipPatch, user: CurrentUser, session: SessionDep
) -> dict:
    p = await _own(session, user, project_id)
    clip = await _own_clip(session, p, clip_id)
    data = body.model_dump(exclude_unset=True)
    expected_version = data.pop("expected_version", None)
    if expected_version is not None and expected_version != int(clip.version or 1):
        if body.first_frame_asset_id or body.first_frame_mode:
            raise HTTPException(409, "片段或首帧已更新，请刷新后重新选择")
        raise HTTPException(409, "提示词已更新，请重新载入最新稿后再保存。当前草稿尚未覆盖。")
    first_frame_mode = data.pop("first_frame_mode", None)
    frame_updates = []
    if first_frame_mode or body.first_frame_asset_id:
        if not clip.is_current:
            raise HTTPException(409, "片段已变化，请刷新后重新选择首帧")
        selected = await _checked_opening_asset(session, p, body) if body.first_frame_asset_id else None
        members = await _clip_members(session, clip)
        if not members or any(m.episode_id != clip.episode_id for m in members):
            raise HTTPException(409, "片段分镜已变化，请刷新后重新选择首帧")
        for i, member in enumerate(members):
            origin = member.first_frame_origin or "auto"
            if selected and i == 0:
                if origin != "manual" or member.first_frame_url != selected:
                    frame_updates.append((member, "manual", selected))
            elif selected and origin != "auto":
                # 合并片段可能带入多张手动图或旧首尾帧策略，指定新开场时只保留首镜的选择。
                frame_updates.append((member, "auto", None))
            elif first_frame_mode and origin != first_frame_mode:
                frame_updates.append((member, first_frame_mode, None))
    previous_prompt = clip.prompt or ""
    previous_refs = list(clip.referenced_asset_ids or [])
    prompt_changed = "prompt" in data and (data.get("prompt") or "") != previous_prompt
    refs_changed = (
        "referenced_asset_ids" in data
        and (data["referenced_asset_ids"] or []) != previous_refs
    )
    if prompt_changed or refs_changed or frame_updates:
        await _advance_clip_version(session, clip)
    # 参考图可以只绑定在片段上。即使正文未变，也要能恢复移除前的版本。
    if refs_changed or (prompt_changed and (data["prompt"] or "").strip()):
        snapshot_clip(session, clip)
    for field in (
        "title",
        "prompt",
        "shots",
        "base_settings",
        "atmosphere_and_image_quality",
        "referenced_asset_ids",
    ):
        if field in data:
            setattr(clip, field, data[field])
    if prompt_changed:
        # 用户自己改过稿，就以这份为准，不再标「提示词过期」
        clip.prompt_stale = False
        # 手动改稿新增 / 删除 @资产 时，API 只拿到 prompt；从文档内联标记重建
        # 引用列表，否则出片仍只带旧角色图，画面和当前稿对不上。
        if "referenced_asset_ids" not in data:
            await sync_clip_refs_from_prompt(session, clip, previous_prompt=previous_prompt)
    if prompt_changed or refs_changed:
        clip.prompt_edited = refs_changed or bool((clip.prompt or "").strip())
    for member, origin, url in frame_updates:
        member.first_frame_url = url
        member.first_frame_origin = origin
        if member.status in ("pending", "framed"):
            member.status = "framed" if url else "pending"
    if prompt_changed or refs_changed or frame_updates:
        await mark_video_stale(session, clip, clear_auto_frames=previous_refs != (clip.referenced_asset_ids or []))
    await session.flush()
    if prompt_changed or refs_changed or "shots" in data:
        # 停止编辑 6 秒后在后台编译英文稿（防抖：连续保存只合并成一次）
        # 预编译只是提速，排队失败不能影响保存本身
        episode_id = getattr(clip, "episode_id", None)
        if episode_id:
            try:
                await _queue_h3_precompile(session, user, p, episode_id, [clip.id], delay_sec=6)
            except Exception:  # noqa: BLE001
                logging.getLogger(__name__).warning(
                    "排队预编译英文稿失败 clip=%s", getattr(clip, "id", ""), exc_info=True
                )
    members = (
        await session.execute(
            select(ProjectFragment.id)
            .where(ProjectFragment.clip_id == clip.id)
            .order_by(ProjectFragment.index.asc())
        )
    ).scalars().all()
    return {"clip": clip_out(clip, list(members))}


async def _queue_h3_precompile(session, user, p: Project, episode_id, clip_ids: list[str], *,
                               delay_sec: float = 6, models: dict | None = None):
    """目标视频是 U24 文本编译工作流时，把片段排进后台英文稿预编译；否则什么都不做。"""
    try:
        from app.services.h3_compile_cache import schedule_precompile
        from app.services.tasks.handlers.h3_precompile import h3_text_workflow

        if await h3_text_workflow(session, user.id, p, episode_id, models) is None:
            return None
        return await schedule_precompile(
            session, user, project_id=p.id, episode_id=episode_id, clip_ids=clip_ids,
            delay_sec=delay_sec, models=models,
        )
    except Exception:  # noqa: BLE001 —— 预编译只是提速，排不上不影响保存
        logger.warning("英文稿预编译排队失败 project=%s", p.id, exc_info=True)
        return None


from pydantic import BaseModel as _BaseModel, Field as _Field  # noqa: E402


class H3PrecompileIn(_BaseModel):
    clip_ids: list[str] = _Field(default_factory=list, max_length=200)
    delay_sec: float = _Field(default=6, ge=0, le=60)


@router.post(
    "/{project_id}/episodes/{episode_id}/clips/h3-precompile",
    summary="后台预编译 U24 英文稿（防抖排队）",
)
async def precompile_h3_clips(
    project_id: str, episode_id: str, body: H3PrecompileIn, user: CurrentUser, session: SessionDep,
) -> dict:
    p = await _own(session, user, project_id)
    ep = await session.get(ProjectEpisode, episode_id)
    if ep is None or ep.project_id != p.id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "分集不存在")
    ids = [i for i in dict.fromkeys(body.clip_ids or []) if i]
    stmt = select(ProjectClip.id).where(ProjectClip.episode_id == ep.id)
    if ids:
        stmt = stmt.where(ProjectClip.id.in_(ids))
    found = list((await session.execute(stmt.order_by(ProjectClip.index.asc()))).scalars().all())
    if ids and len(found) != len(ids):
        raise HTTPException(status.HTTP_404_NOT_FOUND, "有片段不存在于本集")
    from app.services.h3_compile_cache import schedule_precompile
    from app.services.tasks.handlers.h3_precompile import h3_text_workflow

    if await h3_text_workflow(session, user.id, p, ep.id) is None:
        return {"task": None, "needed": False, "message": "当前视频模型不需要预编译英文稿"}
    task = await schedule_precompile(
        session, user, project_id=p.id, episode_id=ep.id, clip_ids=found, delay_sec=body.delay_sec,
    )
    return {"task": task_out(task) if task is not None else None, "needed": True}


@router.get(
    "/{project_id}/episodes/{episode_id}/clips/h3-status",
    summary="U24 英文稿状态（已就绪 / 准备中 / 未就绪）",
)
async def h3_clip_status(
    project_id: str, episode_id: str, user: CurrentUser, session: SessionDep,
    clip_ids: str = Query("", description="逗号分隔的片段 id；留空 = 本集全部"),
) -> dict:
    p = await _own(session, user, project_id)
    ep = await session.get(ProjectEpisode, episode_id)
    if ep is None or ep.project_id != p.id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "分集不存在")
    from app.services.h3_compile_cache import compile_state
    from app.services.tasks.handlers.h3_precompile import h3_compile_inputs, h3_text_workflow

    ids = [i for i in dict.fromkeys(x.strip() for x in clip_ids.split(",")) if i]
    stmt = select(ProjectClip).where(ProjectClip.episode_id == ep.id)
    if ids:
        stmt = stmt.where(ProjectClip.id.in_(ids[:50]))
    clips = (await session.execute(stmt.order_by(ProjectClip.index.asc()))).scalars().all()
    workflow = await h3_text_workflow(session, user.id, p, ep.id)
    items: dict[str, dict] = {}
    for clip in clips:
        if workflow is None:
            items[clip.id] = {"state": "n/a"}
            continue
        try:
            inputs = await h3_compile_inputs(session, p, clip, workflow)
        except ValueError as exc:
            items[clip.id] = {"state": "failed", "error": str(exc)[:300]}
            continue
        if inputs is None:
            items[clip.id] = {"state": "n/a", "reason": "还没有可编译的片段提示词"}
            continue
        items[clip.id] = compile_state(inputs.key(), clip.id)
    return {"needed": workflow is not None, "items": items}


# ---------------------------------------------------------------- 上下镜衔接标记
def _abs_url(url) -> str:
    text = str(url or "").strip()
    return storage.absolute_url(text) if text else ""


async def _clip_submissions(session, project: Project, videos: dict[str, str]) -> dict[str, dict]:
    """先找当前选中视频自己的首帧，再兼容没有来源记录的老片段。"""
    if not videos:
        return {}
    records: dict[str, dict] = {}
    urls = set(videos.values())
    args = Asset.source_params
    cid = args["clip_id"].as_string()
    sources = select(
        cid.label("clip_id"), Asset.url, Asset.cdn_url,
        func.coalesce(args["submitted_first_frame"].as_string(), TaskRun.payload["first_frame_url"].as_string()).label("frame"),
        func.coalesce(args["submitted_scene_state_reference"].as_string(), TaskRun.payload["scene_state_reference"].as_string()).label("reference"),
    ).select_from(Asset).outerjoin(TaskRun, and_(
        TaskRun.id == Asset.task_id, TaskRun.user_id == project.user_id, TaskRun.status == "succeeded",
        TaskRun.domain == "comfyui", TaskRun.payload["clip_id"].as_string() == cid,
    )).where(
        Asset.user_id == project.user_id, Asset.project_id == project.id, Asset.type == "video",
        Asset.deleted_at.is_(None), or_(Asset.url.in_(urls), Asset.cdn_url.in_(urls)),
    )
    for row in (await session.execute(sources)).all():
        if row.clip_id in videos and videos[row.clip_id] in (row.url, row.cdn_url) and row.frame is not None:
            records[row.clip_id] = {"first_frame": row.frame, "state_reference": row.reference or ""}
    # 旧片段没有文件级记录时，优先取成功的 ComfyUI 子任务，再查漫剧任务。
    for domain, data, first, state in (
        ("comfyui", TaskRun.payload, "first_frame_url", "scene_state_reference"),
        ("comic", TaskRun.result, "submitted_first_frame", "submitted_scene_state_reference"),
    ):
        missing = videos.keys() - records.keys()
        if not missing:
            break
        clip_id = data["clip_id"].as_string()
        ranked = select(
            clip_id.label("clip_id"), data[first].as_string().label("frame"),
            data[state].as_string().label("reference"),
            func.row_number().over(
                partition_by=clip_id, order_by=(TaskRun.created_at.desc(), TaskRun.id.desc()),
            ).label("seq"),
        ).where(
            TaskRun.user_id == project.user_id, TaskRun.domain == domain, TaskRun.status == "succeeded",
            clip_id.in_(missing),
        )
        if domain == "comic":
            ranked = ranked.where(data[first].as_string().is_not(None))
        ranked = ranked.subquery()
        for row in (await session.execute(select(ranked).where(ranked.c.seq == 1))).all():
            records[row.clip_id] = {"first_frame": row.frame or "", "state_reference": row.reference or ""}
    return records


@router.get("/{project_id}/episodes/{episode_id}/junctions", summary="上下镜衔接标记（台账比对）")
async def list_clip_junctions(project_id: str, episode_id: str, user: CurrentUser, session: SessionDep) -> dict:
    """逐个片段边界给出：衔接类型、冲突清单、生成策略、是否失效、颜色（绿 / 黄 / 红 / 灰）。

    纯代码比对（services/continuity.py），不调模型。items 以「本片段 id」为键，描述它和上一片段的衔接。
    """
    from app.services import continuity
    from app.services.tasks.handlers import comic as comic_handlers

    p = await _own(session, user, project_id)
    ep = await session.get(ProjectEpisode, episode_id)
    if ep is None or ep.project_id != p.id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "分集不存在")
    clips = list((await session.execute(select(ProjectClip).where(
        ProjectClip.episode_id == ep.id, ProjectClip.is_current.is_(True),
    ).order_by(ProjectClip.index.asc()))).scalars().all())
    if len(clips) < 2:
        return {"items": {}}
    members = (await session.execute(select(ProjectFragment).where(
        ProjectFragment.clip_id.in_([clip.id for clip in clips]),
    ).order_by(ProjectFragment.clip_index.asc(), ProjectFragment.index.asc()))).scalars().all()
    by_clip: dict[str, list] = {}
    for member in members:
        by_clip.setdefault(member.clip_id, []).append(member)
    config = (p.config_json or {}).get("clip_junctions") or {}
    history = [shot for shot in await comic_handlers._previous_clip_shots(session, ep.id, int(clips[0].index))
               if isinstance(shot, dict)]
    items: dict[str, dict] = {}
    # 官方 H3 模式早先写稿时清空过 clip.shots：现算一份轻量镜头（不落库），衔接圆点不再一直灰
    from app.services.h3_official import is_official_prompt
    loaded = await comic_handlers.load_junction_episode(session, p, ep.index, clips, by_clip)
    assets = loaded.assets
    scene_assets = [a for a in assets if a.kind == "scene"]
    submissions = await _clip_submissions(session, p, {c.id: c.video_url for c in clips[1:] if c.video_url})
    shots_of: dict[str, list[dict]] = {}
    for clip in clips:
        own = [shot for shot in (clip.shots or []) if isinstance(shot, dict)]
        if not own and is_official_prompt(p, clip.prompt):
            own = comic_handlers._official_member_shots(by_clip.get(clip.id) or [], scene_assets)
        shots_of[clip.id] = own
    for position, clip in enumerate(clips):
        shots = shots_of.get(clip.id) or []
        if position == 0:
            history.extend(shots)
            continue
        prev = clips[position - 1]
        prev_members, cur_members = by_clip.get(prev.id) or [], by_clip.get(clip.id) or []
        entry = config.get(clip.id) if isinstance(config.get(clip.id), dict) else {}
        prev_tail = prev.last_frame_url or (prev_members[-1].last_frame_url if prev_members and not prev.video_url else "")
        submission = submissions.get(clip.id)
        try:
            auto_verdict = await comic_handlers.official_auto_verdict(session, clip, prev, loaded=loaded)
        except Exception:  # noqa: BLE001
            auto_verdict = None
        try:
            will_use_tail = await comic_handlers._requires_previous_frame(session, clip, prev, loaded=loaded, auto=auto_verdict)
        except Exception:  # noqa: BLE001
            will_use_tail = None
        # p11：出片时真会拿上一段尾帧当首帧（will_use_tail 再看首帧设置，和 comic._follows_previous_tail 同口径，
        # 不重复查库）；前端「连续生成」确认框按它算会连带几段
        follows_previous = None if will_use_tail is None else bool(
            will_use_tail and comic_handlers._clip_first_frame_mode(cur_members) == "auto"
            and not any(comic_handlers._has_manual_first_frame(f) for f in cur_members)
        )
        report = continuity.boundary_report(
            auto=auto_verdict,
            prev_shots=shots_of.get(prev.id) or [],
            cur_shots=shots,
            prior_shots=list(history),
            override=str(entry.get("override") or ""),
            prev_key=str(getattr(prev_members[-1], "continuity_key", "") or "") if prev_members else "",
            cur_key=str(getattr(cur_members[0], "continuity_key", "") or "") if cur_members else "",
            previous_media={"tail": _abs_url(prev_tail), "video": prev.video_url or "",
                            "status": prev.video_status or ""},
            current_media={
                "video": clip.video_url or "", "status": clip.video_status or "",
                "submitted": submission is not None,
                "submitted_first_frame": _abs_url((submission or {}).get("first_frame")),
                "submitted_state_reference": _abs_url((submission or {}).get("state_reference")),
            },
            verify=entry.get("verify") if isinstance(entry.get("verify"), dict) else None,
            ack=str(entry.get("ack") or ""),
            will_use_tail=will_use_tail,
            breakpoint=bool(entry.get("break")),
        )
        report["clip_id"] = clip.id
        report["previous_clip_id"] = prev.id
        report["follows_previous"] = follows_previous
        # 同场切换机位可能不接尾帧，上一段变化仍会使本段旧片过期。断点截断两类依赖。
        report["invalidated_by_previous"] = bool(
            not entry.get("break") and (same_scene_for_invalidation(clip, prev) or follows_previous)
        )
        # p11：衔接判成「同机位连续」，但这一段首帧设置不吃尾帧 → 写清楚，免得以为会接上
        if will_use_tail and follows_previous is False and report.get("kind") == "continuous":
            mode = comic_handlers._clip_first_frame_mode(cur_members)
            report["notes"] = [*report.get("notes", []), (
                "这一段用了手动首帧，出片不会接上一段尾帧" if mode == "manual"
                or any(comic_handlers._has_manual_first_frame(f) for f in cur_members)
                else "这一段首帧设成了「只用参考图」，出片不会接上一段尾帧"
            ) + "；要接请把首帧改回「接上一段」"]
        report["override"] = continuity.normalize_kind(entry.get("override"))
        report["previous_tail"] = prev_tail or ""
        items[clip.id] = report
        history.extend(shots)
    return {"items": items}


class ClipJunctionIn(_BaseModel):
    # p12：set_break / clear_break = 在这一段和上一段之间设 / 取消断点（长链拆分 C）
    action: str = _Field(pattern="^(set_kind|ignore|clear|set_break|clear_break)$")
    kind: str | None = None
    signature: str | None = _Field(default=None, max_length=64)


def apply_junction_action(entry: dict | None, action: str, *, kind: str | None = None,
                          signature: str | None = None) -> dict:
    """改一处衔接标记的存档（project.config_json.clip_junctions[clip_id]），返回新的 entry（纯函数）。参数不对抛 ValueError。

    p12 断点和手动衔接类型怎么共存：
    - 断点存成 entry["break"] = True，和 override 分开存；有断点时出片按「不接上一段尾帧」（comic._effective_override）。
    - 设断点时如果原来手动指定的是「同机位连续」（和断点矛盾），先挪到 override_before_break 收着；取消断点时还回去。
      其余手动类型（切镜 / 换场 / 时间跳跃）本来就不接，原样保留。
    - 手动改成「同机位连续」= 明确要接上一段尾帧，顺带取消断点。
    - 「恢复自动判断」（clear）只清衔接类型、忽略和核验结果，断点是单独的开关，保留。
    """
    from app.services import continuity

    entry = dict(entry or {})
    if action == "set_kind":
        value = continuity.normalize_kind(kind)
        if not value:
            raise ValueError("衔接类型只能是：同机位连续、同场切镜、换场、时间跳跃")
        entry["override"] = value
        entry.pop("ack", None)
        if value == "continuous":
            entry.pop("break", None)
            entry.pop("override_before_break", None)
    elif action == "ignore":
        if not signature:
            raise ValueError("缺少提醒签名，请刷新后重试")
        entry["ack"] = signature
    elif action == "set_break":
        entry["break"] = True
        entry.pop("ack", None)
        if continuity.normalize_kind(entry.get("override")) == "continuous":
            entry["override_before_break"] = "continuous"
            entry.pop("override", None)
    elif action == "clear_break":
        entry.pop("break", None)
        entry.pop("ack", None)
        before = continuity.normalize_kind(entry.pop("override_before_break", None))
        if before and not continuity.normalize_kind(entry.get("override")):
            entry["override"] = before
    else:
        entry = {"break": True} if entry.get("break") else {}
    return entry


@router.post("/{project_id}/clips/{clip_id}/junction", summary="改衔接类型 / 忽略本处提醒 / 恢复自动判断 / 设或取消断点")
async def set_clip_junction(
    project_id: str, clip_id: str, body: ClipJunctionIn, user: CurrentUser, session: SessionDep,
) -> dict:
    p = await _own(session, user, project_id, lock=True)
    clip = await _own_clip(session, p, clip_id)
    config = dict(p.config_json or {})
    junctions = dict(config.get("clip_junctions") or {})
    try:
        entry = apply_junction_action(junctions.get(clip.id) if isinstance(junctions.get(clip.id), dict) else {},
                                      body.action, kind=body.kind, signature=body.signature)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    if entry:
        junctions[clip.id] = entry
    else:
        junctions.pop(clip.id, None)
    config["clip_junctions"] = junctions
    p.config_json = config
    await session.flush()
    return {"clip_id": clip.id, "junction": entry}


# ---------------------------------------------------------------- 分镜描述逐项编辑
SHOT_EDITABLE_FIELDS = {"visual_content": "画面", "performance_flow": "动作", "sound_environment": "声音"}


class ClipShotEditIn(_BaseModel):
    shot_index: int = _Field(ge=0, le=200)
    field: str = _Field(pattern="^(visual_content|performance_flow|sound_environment)$")
    value: str = _Field(max_length=4000)
    expected_version: int | None = None
    # 完整提示词被手动改过时，确认后才允许按分镜重新渲染（会覆盖手改内容）
    force: bool = False


def _split_items(value: str, separators: str) -> list[str]:
    return [item.strip() for item in re.split(separators, value or "") if item.strip()]


@router.post("/{project_id}/clips/{clip_id}/shots/edit", summary="改分镜描述的一项，并按分镜重新渲染完整提示词")
async def edit_clip_shot(
    project_id: str, clip_id: str, body: ClipShotEditIn, user: CurrentUser, session: SessionDep,
) -> dict:
    """「分镜描述」里改画面 / 动作 / 声音：写回 clip.shots，并用同一套渲染重写 clip.prompt（出片用的是它）。

    台词不在这里改：台词必须与剧本原文逐字一致（配音和口型都按它走），要改请改分镜原文后重新生成提示词。
    """
    from app.services import continuity
    from app.services.clip_prompt import ensure_asset_references, first_scene_label, render_clip_markdown
    from app.services.tasks.handlers import comic as comic_handlers

    p = await _own(session, user, project_id)
    clip = await _own_clip(session, p, clip_id)
    if body.expected_version is not None and body.expected_version != int(clip.version or 1):
        raise HTTPException(409, "提示词已更新，请重新载入最新稿后再改。当前修改尚未保存。")
    shots = [dict(shot) if isinstance(shot, dict) else shot for shot in (clip.shots or [])]
    if body.shot_index >= len(shots) or not isinstance(shots[body.shot_index], dict):
        raise HTTPException(status.HTTP_404_NOT_FOUND, "这个镜头不存在，请刷新后重试")
    if clip.prompt_edited and not body.force:
        raise HTTPException(409, "完整提示词手动改过，按分镜重新生成会覆盖这些改动。确认后再保存。")
    value = body.value.strip()
    if body.field == "visual_content" and not value:
        raise HTTPException(422, "画面描述不能为空")
    shot = shots[body.shot_index]
    if body.field == "performance_flow":
        shot["performance_flow"] = _split_items(value, r"\s*(?:→|->|\n)\s*")
    elif body.field == "sound_environment":
        shot["sound_environment"] = _split_items(value, r"[、，,；;\n]")
    else:
        shot["visual_content"] = value
    members = list((await session.execute(
        select(ProjectFragment).where(ProjectFragment.clip_id == clip.id).order_by(ProjectFragment.index.asc())
    )).scalars().all())
    assets = list((await session.execute(
        select(ProjectAsset).where(ProjectAsset.project_id == p.id).order_by(ProjectAsset.sort_order.asc())
    )).scalars().all())
    episode = await session.get(ProjectEpisode, clip.episode_id)
    base_settings = clip.base_settings if isinstance(clip.base_settings, dict) else {}
    total = round(sum(float(member.duration_sec or 0) for member in members), 2) or float(clip.duration_sec or 0)
    new_prompt = render_clip_markdown(
        index=clip.index,
        shots=shots,
        episode_index=int(getattr(episode, "index", 1) or 1),
        episode_title=str(getattr(episode, "title", "") or ""),
        scene_label=first_scene_label(base_settings, shots),
        asset_refs={asset.name: asset.id for asset in assets if asset.name},
        base_settings=base_settings,
        total_duration=total,
    )
    new_prompt = ensure_asset_references(
        new_prompt,
        [(asset.id, asset.name or "", asset.kind or "") for asset in assets],
        list(clip.referenced_asset_ids or []),
    )
    if new_prompt != (clip.prompt or ""):
        await _advance_clip_version(session, clip)
        snapshot_clip(session, clip)
    clip.shots = shots
    if new_prompt != (clip.prompt or ""):
        clip.prompt = new_prompt
        await mark_video_stale(session, clip)
        comic_handlers._sync_member_prompts(members, shots)
    clip.prompt_edited = False
    # 手动保存的镜头和现有成员一一对应，就不再算过期
    if len(shots or []) == len(members):
        clip.prompt_stale = False
    await session.flush()
    await _queue_h3_precompile(session, user, p, clip.episode_id, [clip.id], delay_sec=6)
    # 改完和上一片段比一次台账：只提醒，不拦（用户手改是最终决定）
    warnings: list[str] = []
    try:
        prev_shots = await comic_handlers._previous_clip_shots(session, clip.episode_id, int(clip.index))
        warnings = [continuity.conflict_text(c) for c in continuity.check_shots(
            [s for s in shots if isinstance(s, dict)], prev_shots) if c["severity"] == "error"][:5]
    except Exception:  # noqa: BLE001
        logger.warning("分镜编辑后的台账比对失败 clip=%s", clip.id, exc_info=True)
    return {"clip": clip_out(clip, [member.id for member in members]), "warnings": warnings,
            "field_label": SHOT_EDITABLE_FIELDS[body.field]}


@router.post(
    "/{project_id}/clips/{clip_id}/cancel",
    summary="清理片段残留的渲染状态",
)
async def cancel_clip_render(
    project_id: str,
    clip_id: str,
    user: CurrentUser,
    session: SessionDep,
) -> dict:
    """取消当前分镜相关的在途任务，并清理残留的渲染状态。"""
    p = await _own(session, user, project_id)
    clip = await _own_clip(session, p, clip_id)
    members = (
        await session.execute(
            select(ProjectFragment)
            .where(ProjectFragment.clip_id == clip.id)
            .order_by(ProjectFragment.index.asc())
        )
    ).scalars().all()
    member_ids = {member.id for member in members}
    tasks = (
        await session.execute(
            select(TaskRun).where(
                TaskRun.user_id == user.id,
                TaskRun.domain == "comic",
                TaskRun.status.in_(ACTIVE_STATUSES),
                TaskRun.task_type.in_(
                    ("auto_episode", "render_episode", "render_fragment")
                ),
            )
        )
    ).scalars().all()
    selected_tasks: list[TaskRun] = []
    for task in tasks:
        payload = task.payload or {}
        result = task.result or {}
        if payload.get("project_id") != p.id:
            continue
        if payload.get("episode_id") not in (None, clip.episode_id):
            continue
        if task.task_type == "auto_episode" or result.get("render_children"):
            continue
        if (
            payload.get("fragment_id") not in member_ids
            and not member_ids.intersection(payload.get("fragment_ids") or [])
            and result.get("clip_id") != clip.id
        ):
            continue
        selected_tasks.append(task)

    canceled_task_ids: list[str] = []
    for task in selected_tasks:
        try:
            canceled = await task_svc.cancel_task(session, user, task.id)
        except ValueError:
            continue
        if canceled is not None:
            canceled_task_ids.append(canceled.id)

    released = 0
    for member in members:
        if member.status == "rendering":
            member.status = "pending"
            member.task_id = None
            released += 1
    if clip.video_status == "rendering":
        clip.video_status = "stale" if clip.video_url else "pending"
        clip.status = "stale" if clip.video_url else "pending"
    await session.flush()
    return {
        "clip": clip_out(clip, [member.id for member in members]),
        "released": released,
        "canceled_task_ids": canceled_task_ids,
    }


# 台本里能写回的文本字段（两条提示词也在这里，它们同样要触发「重出」规则）。
# 一镜只留「类型 + 正文」（对齐 aimetis /manual）；老那 7 个字段不再收，见 models/project.py。
_FRAGMENT_TEXT_FIELDS = (
    "kind",
    "body",
    "prompt",
    "frame_prompt",
    "video_prompt",
)

# 出片参考素材（上游「全能参考」）。都是 URL 列表，空列表 = 清空该路参考。
# 不放进 _FRAGMENT_TEXT_FIELDS：改参考不该把已出的成片打回待生成，它只影响下一次出片。
# 12-24：character_asset_ids（跨镜头角色参考显式选择）同理只影响下一次出片，归进这一组，
# 复用同一套“只在内容真的变了才处理”的写入逻辑（见 _apply_fragment_fields）。
_FRAGMENT_REF_FIELDS = ("ref_image_urls", "ref_video_urls", "ref_audio_urls", "character_asset_ids")


def _apply_fragment_fields(session: AsyncSession, frag: ProjectFragment, data: dict) -> None:
    """把台本字段写进片段，并带上该有的副作用。

    「提示词变了就得重出」「正文里的台词变了配音要重来」这两条规则，手动保存和
    自动优化必须完全一致 —— 所以抽出来共用，别各写一份。

    每镜有**两条**提示词（源项目口径）：
    - `frame_prompt` 喂图模型出首帧 → 变了要重出首帧图；
    - `video_prompt` 喂视频模型出片 → 变了要重出成片。
    老字段 `prompt` 是「视频提示词」的历史名字，收到它就两边同写，老前端不会拿到空值。

    `body`（正文）不喂任何模型 —— 它是**源头**，两条提示词由它派生、配音由它抽台词。
    所以改正文本身不打回成片（跟 aimetis 一样：改完正文再点「生成提示词」）；
    但抽出来的台词真变了，配音得重来。
    """
    # prompt 是 video_prompt 的别名：谁来了都写进 video_prompt，并让 prompt 跟着同步
    if data.get("video_prompt") is None and data.get("prompt") is not None:
        data = {**data, "video_prompt": data["prompt"]}
    # 记下改之前的两条提示词 / 正文：只有**内容真的变了**才把产物打回待生成。
    # 以前不比较 —— 自动优化时模型把提示词原样吐回来（这一镜其实没改）也会把成片清掉。
    old_video_prompt = frag.video_prompt or frag.prompt
    old_frame_prompt = frag.frame_prompt
    old_lines = fragment_speech_lines(frag.body) if "body" in data else []
    # 时长不在 _FRAGMENT_TEXT_FIELDS 里（改它不需要把成片打回待生成），单独写
    if data.get("duration_sec") is not None:
        frag.duration_sec = float(data["duration_sec"])
    # 参考素材同理：只影响下一次出片，不动已有成片
    for field in _FRAGMENT_REF_FIELDS:
        if field in data:
            refs = [u for u in (data[field] or []) if u] or None
            if field in ("character_asset_ids", "ref_image_urls") and refs != (getattr(frag, field, None) or None):
                discard_auto_first_frame(frag)
            setattr(frag, field, refs)
    for field in _FRAGMENT_TEXT_FIELDS:
        # 其余字段允许显式 null 清空；两条提示词不给 null —— 它们一变要连带把产物打回待生成
        if field in data and (field not in ("prompt", "video_prompt", "frame_prompt") or data[field] is not None):
            setattr(frag, field, data[field])
    # 让 prompt（历史字段）与 video_prompt 始终一致，序列化与老代码都不用再各自兜底
    frag.prompt = frag.video_prompt
    if data.get("video_prompt") is not None and data["video_prompt"] != old_video_prompt:
        frag.prompt_edited = bool(data["video_prompt"].strip())

    if (
        data.get("video_prompt") is not None
        and frag.video_url
        and data["video_prompt"] != old_video_prompt
    ):
        # 视频提示词变了就得重出，否则视频还是旧画面。
        # 清空之前先存档，否则这一版成片就再也找不回来了。
        snapshot_fragment(session, frag)
        frag.video_url = None
        frag.status = "pending"
    if (
        data.get("frame_prompt") is not None
        and frag.first_frame_url
        and data["frame_prompt"] != old_frame_prompt
    ):
        # 改构图文字只让自动派生图失效，不能撤销用户手选图或改掉首尾帧策略。
        discard_auto_first_frame(frag)
    voice_changed = "voice_key" in data and data["voice_key"] != frag.voice_key
    if voice_changed:
        frag.voice_key = data["voice_key"]
    if "body" in data or voice_changed:
        # 同一句话换人、音色或改为心声时需要重新配音，只改动作不影响配音。
        new_lines = fragment_speech_lines(frag.body)
        if voice_changed or new_lines != old_lines:
            frag.audio_status = "pending" if new_lines else "skipped"


@router.patch(
    "/{project_id}/episodes/{episode_id}/fragments/{fragment_id}", summary="改片段台本"
)
async def patch_fragment(
    project_id: str,
    episode_id: str,
    fragment_id: str,
    body: FragmentPatch,
    user: CurrentUser,
    session: SessionDep,
) -> dict:
    p = await _own(session, user, project_id)
    frag = await session.get(ProjectFragment, fragment_id)
    if frag is None or frag.project_id != p.id or frag.episode_id != episode_id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "片段不存在")
    data = body.model_dump(exclude_unset=True)
    expected_prompt = data.pop("expected_prompt", None)
    if expected_prompt is not None and expected_prompt != (frag.video_prompt or frag.prompt or ""):
        raise HTTPException(409, "提示词已更新，请保留画布草稿并刷新核对后再保存。")
    previous_prompt = frag.video_prompt or frag.prompt
    previous_refs = {key: getattr(frag, key) or [] for key in _FRAGMENT_REF_FIELDS if key in data}
    _apply_fragment_fields(session, frag, data)
    prompt_changed = (frag.video_prompt or frag.prompt) != previous_prompt
    refs_changed = any((getattr(frag, key) or []) != refs for key, refs in previous_refs.items())
    if frag.clip_id and (prompt_changed or refs_changed):
        clip = await session.get(ProjectClip, frag.clip_id)
        # 改选参考仍不打回已完成的片子。在途任务带着旧图，返回时须按提交版本识别旧片。
        if clip is not None and (prompt_changed or clip.video_status == "rendering" or frag.status == "rendering"):
            await _advance_clip_version(session, clip)
            if prompt_changed:
                await mark_video_stale(session, clip)
    if data.get("duration_sec") is not None:
        ep = await session.get(ProjectEpisode, episode_id)
        await _sync_episode_clips(session, ep)
    await session.flush()
    return {"fragment": fragment_out(frag)}


@router.delete(
    "/{project_id}/episodes/{episode_id}/fragments/{fragment_id}", summary="删片段"
)
async def delete_fragment(
    project_id: str, episode_id: str, fragment_id: str, user: CurrentUser, session: SessionDep
) -> dict:
    return await _delete_episode_fragments(project_id, episode_id, {fragment_id}, user, session)


@router.post("/{project_id}/episodes/{episode_id}/fragments/delete", summary="批量删除分镜")
async def delete_fragments(
    project_id: str, episode_id: str, body: ClipGroupIn, user: CurrentUser, session: SessionDep
) -> dict:
    if not body.fragment_ids:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "没有选中分镜")
    return await _delete_episode_fragments(project_id, episode_id, set(body.fragment_ids), user, session)


async def _delete_episode_fragments(
    project_id: str, episode_id: str, fragment_ids: set[str], user: CurrentUser, session: AsyncSession
) -> dict:
    p = await _own(session, user, project_id)
    ep = await session.get(ProjectEpisode, episode_id)
    if ep is None or ep.project_id != p.id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "分集不存在")
    await _ensure_episode_render_idle(session, user.id, episode_id)
    fragments = (await session.execute(
        select(ProjectFragment).where(
            ProjectFragment.project_id == p.id,
            ProjectFragment.episode_id == episode_id,
        ).order_by(ProjectFragment.index)
    )).scalars().all()
    if not fragment_ids.issubset(fragment.id for fragment in fragments):
        raise HTTPException(status.HTTP_404_NOT_FOUND, "有分镜不存在于本集")
    await session.execute(
        delete(ProjectFragmentVersion).where(ProjectFragmentVersion.fragment_id.in_(fragment_ids))
    )
    affected_clip_ids = set()
    removed = 0
    for fragment in fragments:
        if fragment.id in fragment_ids:
            removed += 1
            if fragment.clip_id:
                affected_clip_ids.add(fragment.clip_id)
            await session.delete(fragment)
        elif removed:
            if fragment.shot_no == f"镜头{fragment.index}":
                fragment.shot_no = f"镜头{fragment.index - removed}"
            fragment.index -= removed
    await session.flush()
    for clip_id in affected_clip_ids:
        clip = await session.get(ProjectClip, clip_id)
        if clip is not None:
            await mark_video_stale(session, clip)
    # 删掉的如果是某片段的最后一镜，那个片段行要跟着走（见 _sync_episode_clips）
    await _sync_episode_clips(session, ep)
    return {"ok": True}


@router.get(
    "/{project_id}/episodes/{episode_id}/fragments/{fragment_id}/versions",
    summary="片段历史版本",
)
async def list_fragment_versions(
    project_id: str,
    episode_id: str,
    fragment_id: str,
    user: CurrentUser,
    session: SessionDep,
) -> dict:
    p = await _own(session, user, project_id)
    frag = await session.get(ProjectFragment, fragment_id)
    if frag is None or frag.project_id != p.id or frag.episode_id != episode_id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "片段不存在")
    rows = (
        (
            await session.execute(
                select(ProjectFragmentVersion)
                .where(ProjectFragmentVersion.fragment_id == frag.id)
                .order_by(
                    ProjectFragmentVersion.created_at.desc(),
                    ProjectFragmentVersion.id.desc(),
                )
            )
        )
        .scalars()
        .all()
    )
    # 第 1 条永远是「当前」，后面按新→旧跟历史
    return {
        "items": [fragment_current_version_out(frag)]
        + [fragment_version_out(v) for v in rows]
    }


@router.post(
    "/{project_id}/episodes/{episode_id}/fragments/{fragment_id}/versions/{version_id}/restore",
    summary="把历史版本设为当前",
)
async def restore_fragment_version(
    project_id: str,
    episode_id: str,
    fragment_id: str,
    version_id: str,
    user: CurrentUser,
    session: SessionDep,
) -> dict:
    p = await _own(session, user, project_id)
    frag = await session.get(ProjectFragment, fragment_id)
    if frag is None or frag.project_id != p.id or frag.episode_id != episode_id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "片段不存在")
    ver = await session.get(ProjectFragmentVersion, version_id)
    if ver is None or ver.fragment_id != frag.id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "版本不存在")
    clip = await session.get(ProjectClip, frag.clip_id) if frag.clip_id else None
    if frag.status == "rendering" or (clip is not None and clip.video_status == "rendering"):
        raise HTTPException(status.HTTP_409_CONFLICT, "当前分镜正在生成，请先取消或等待完成后再切换版本")
    if clip is not None and clip.video_url:
        members = (
            await session.execute(
                select(ProjectFragment).where(ProjectFragment.clip_id == clip.id)
            )
        ).scalars().all()
        if len(members) != 1:
            raise HTTPException(status.HTTP_409_CONFLICT, "多镜片段请从片段历史版本切换，不能只替换其中一镜")
        snapshot_clip_video(session, clip)
        clip.video_url = None
        clip.last_frame_url = None
        clip.quality_review = None
    # 交换而不是复制：当前那份存成历史，选中的那份回到片段上，选中行删掉。
    # 这样版本总数不变，也不会出现「同一条内容既在当前又在历史」。
    snapshot_fragment(session, frag)
    frag.video_url = ver.video_url
    frag.first_frame_url = ver.first_frame_url
    frag.last_frame_url = ver.last_frame_url
    # 老的单镜快照未绑定原始稿件，不能证明它仍对应当前提示词。
    frag.status = "stale" if ver.video_url else ("framed" if ver.first_frame_url else "pending")
    frag.quality_review = None
    if clip is not None:
        clip.video_status = "stale" if ver.video_url else "pending"
    await session.delete(ver)
    await session.flush()
    return {"fragment": fragment_out(frag)}


@router.post(
    "/{project_id}/episodes/{episode_id}/fragments/{fragment_id}/render",
    summary="重新出片（单镜）",
)
async def render_fragment(
    project_id: str,
    episode_id: str,
    fragment_id: str,
    user: CurrentUser,
    session: SessionDep,
    body: RenderFragmentIn | None = None,
) -> dict:
    p = await _own(session, user, project_id)
    frag = await session.get(ProjectFragment, fragment_id)
    if frag is None or frag.project_id != p.id or frag.episode_id != episode_id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "片段不存在")
    await _ensure_episode_render_idle(session, user.id, episode_id, [frag.id])
    cfg = p.config_json or {}
    models = _image_only_models(cfg)
    models.update(_video_only_models(cfg, body.model_str if body else None, episode_id=episode_id))
    if models.get("video_generation", "").startswith("__comfy_workflow__:"):
        models.update(_text_only_models(cfg))
    task = await task_svc.create_task(
        session,
        user,
        domain="comic",
        task_type="render_fragment",
        payload={
            "project_id": p.id,
            "episode_id": episode_id,
            "fragment_ids": [frag.id],
            "mode": "video",
            # 单镜重出跟随项目设置，别再写死 720p
            "resolution": (body.resolution if body else None) or cfg.get("resolution") or "720p",
            "ratio": _project_ratio(cfg),
            "hold_previous_frame": bool(body and body.hold_previous_frame),
            # p11：单分镜片段走这个接口，「连续生成」开关也要带上（不传 = 不往后带，和以前一样）
            **({"follow_chain": body.follow_chain} if body is not None and body.follow_chain is not None else {}),
            **({"allow_independent_start": True} if body is not None and body.allow_independent_start else {}),
            # 单镜重出仍需合成首帧，不能漏掉项目图片模型而回退全局默认。
            "models": models,
            "model_str": (body.model_str if body else None) or cfg.get("video_model"),
        },
        max_attempts=1,
    )
    return {"task": task_out(task)}


# ---------------------------------------------------------------- 台本自动优化
# 字段级规则：单镜 / 批量两套提示词共用，改这里两边同时生效。
_OPTIMIZE_FIELD_RULES = """- 台本对象的键固定为：kind, frame_prompt, video_prompt
  **不要**返回 body —— 正文是用户粘贴的剧本原文，一个字都不许改，优化只由它派生提示词
- 每个值都是中文字符串
- kind（类型）从这几个里挑一个：场景 / 对白 / 动作 / 镜头 / 旁白 / 其他
- 保留原有剧情与人物设定，只做专业化改写：补足镜头语言、动作细节、光线与氛围
- 正文里的台词（`名字：台词` / `名字（情绪）：台词` / `旁白：…` 那些行）原意不许改，
  两条提示词要跟它对得上：台词写了什么动作，画面就演什么
- frame_prompt（首帧图提示词，喂图片模型）写这一镜**开场那一帧的静态画面**：
  主体、景别、构图、光线、氛围、场景细节，60–160 字；不要写动作过程与运镜
- 两条提示词都必须按用户给出的项目画幅写构图；用户写 16:9 时就是横屏宽幅，不能再按竖屏手机画幅构思
- video_prompt（视频提示词，喂视频模型）写这一镜**怎么动**：
  主体动作与顺序、运镜手法、光线变化，可以用「结束态：…」交代最后一帧停在哪，60–160 字
- 若用户给了「本镜已出现的资产」清单：两条提示词里写到清单中的角色 / 场景 / 道具时，
  **必须**写成 @名字（照抄清单里的名字，一个字都不要改），生成时会自动展开设定并带上定妆图；
  清单里没有的名字不要编 @ 引用
- 不要在提示词里写 `【画面】`、`【BGM】`、`@duration:3`、`@asset:11` 这类编排标记
- 不要凭空添加具体人名、品牌、IP"""

# 自动优化只许写回这几个键：**正文（body）不在其中**。
# 正文是用户粘贴的源头（也是配音抽台词的依据），模型一旦顺手改写就等于把原文丢了。
_OPTIMIZE_KEYS = ("kind", "frame_prompt", "video_prompt")

_OPTIMIZE_SYSTEM = f"""你是漫剧（短剧动画）的分镜台本编辑。
用户给你某一镜现有的台本字段和上下文，你要把它改写成更专业、更可执行的台本。

要求：
- 只输出一个 JSON 对象，不要解释、不要 markdown 代码块、不要任何多余文字
{_OPTIMIZE_FIELD_RULES}"""

_OPTIMIZE_BATCH_SYSTEM = f"""你是漫剧（短剧动画）的分镜台本编辑。
用户一次给你同一集的**多镜**现有台本和上下文，你要把每一镜都改写成更专业、更可执行的台本。

要求：
- 只输出一个 JSON 对象，不要解释、不要 markdown 代码块、不要任何多余文字
- 对象的键是**镜的序号**：就是用户消息里「镜 1」「镜 2」… 的那个数字，写成字符串 "1"、"2"…
  给了几镜就返回几个键，不要多也不要少
- 各镜之间要连贯：同一场戏里的运镜、光线、角色状态不要自相矛盾，也别几镜都写成同一个运镜
- 每一镜内部再按下面的字段规则写：
{_OPTIMIZE_FIELD_RULES}"""


def _frag_script_pairs(frag: ProjectFragment) -> list[tuple[str, str | None]]:
    """一镜的台本（标签, 值）。单镜 / 批量两套提示词共用同一份清单。

    只列「类型 + 正文 + 两条提示词」—— 对齐 aimetis /manual 的一镜三段式。
    """
    return [
        ("类型", frag.kind),
        ("正文", frag.body),
        ("首帧图提示词", frag.frame_prompt),
        ("视频提示词", frag.video_prompt or frag.prompt),
    ]


def _assets_in_frag(ready: list[ProjectAsset], frag: ProjectFragment) -> list[ProjectAsset]:
    """本镜文本里已经出现的资产（与前端「关联资产（本镜）」同一套判定）。

    正文是整段剧本原文，角色 / 场景 / 道具基本都在里面点名 —— 所以它必须进 hay，
    否则「关联资产（本镜）」会少列一大半。
    """
    hay = "\n".join(
        (v or "")
        for v in (
            frag.video_prompt or frag.prompt,
            frag.frame_prompt,
            frag.body,
        )
    )
    from app.services.asset_aliases import mentioned_names

    hits = mentioned_names(hay, (a.name for a in ready))
    return [a for a in ready if a.name in hits]


def _asset_hint_lines(assets: list[ProjectAsset]) -> list[str]:
    """提示词里能用的 @ 资产引用清单；清单为空就什么都不加。"""
    if not assets:
        return []
    out = ["\n本镜已出现的资产（提示词写到它们时必须写成 @名字，照抄不要改字）："]
    for a in assets:
        kind = {"character": "角色", "scene": "场景", "prop": "道具"}.get(a.kind, a.kind or "")
        out.append(f"- @{a.name}（{kind}）")
    return out


def _parse_json_obj(text: str | None) -> dict | None:
    """从模型输出里抠出 JSON 对象 —— 它常常裹着 ```json 围栏或前后废话。"""
    s = (text or "").strip()
    i, j = s.find("{"), s.rfind("}")
    if i < 0 or j <= i:
        return None
    try:
        obj = json.loads(s[i : j + 1])
    except ValueError:
        return None
    return obj if isinstance(obj, dict) else None


@router.post(
    "/{project_id}/episodes/{episode_id}/fragments/{fragment_id}/optimize",
    summary="自动优化台本（单镜）",
)
async def optimize_fragment(
    project_id: str,
    episode_id: str,
    fragment_id: str,
    user: CurrentUser,
    session: SessionDep,
    body: FragmentOptimizeIn | None = None,
) -> dict:
    """同步返回，不走任务队列 —— 这是改写文案，不是生成动作。

    用项目设置的文本模型，读这一镜的**类型 + 正文**，派生出两条提示词后**直接写回**，
    前端拿到的就是写好的片段。正文本身不动（它是用户粘贴的原文，见 _OPTIMIZE_KEYS）。
    """
    p = await _own(session, user, project_id)
    frag = await session.get(ProjectFragment, fragment_id)
    if frag is None or frag.project_id != p.id or frag.episode_id != episode_id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "片段不存在")

    cfg = p.config_json or {}
    ep = await session.get(ProjectEpisode, episode_id)
    entry = await model_catalog.resolve(
        session,
        (body.model_str if body else None) or cfg.get("text_model"),
        scene="text_generation",
    )
    client = get_ark_client(entry.provider_key if entry else None)
    if entry is None or not client.enabled:
        # 没接上游就不假装改过 —— 原样返回，前端提示「未接真上游」
        return {"fragment": fragment_out(frag), "mock": True, "model_str": None}

    style = (cfg.get("style_prompt") or "").strip()
    script = strip_asset_refs(ep.script_text if ep else "").strip()[:1200]
    lines = [
        f"项目风格：{style or '（未设置）'}",
        f"画幅：{_project_ratio(cfg)}（frame_prompt / video_prompt 必须按这个画幅构图）",
    ]
    if script:
        lines.append(f"本集剧情：\n{script}")

    # 把本镜已经出现的资产名列给模型，让它写画面描述时用 `@名字` 引用。
    # 以前不给清单 → 优化回来的描述一个 @ 都没有，图31 那套「@资产名 → 展开设定 + 带定妆图」
    # 就白做了（用户截图 47「优化后描述中没有插入资产」）。
    # 只列**本镜文本里已经出现**的那些（与前端「关联资产（本镜）」同一套判定），
    # 不给全量清单 —— 免得模型把不相干的角色硬塞进这一镜。
    ready = (
        await session.execute(
            select(ProjectAsset).where(
                ProjectAsset.project_id == p.id, ProjectAsset.status == "ready"
            )
        )
    ).scalars().all()
    lines += _asset_hint_lines(_assets_in_frag(ready, frag))

    lines.append(f"\n第 {frag.shot_no or frag.index} 镜 现有台本：")
    for label, val in _frag_script_pairs(frag):
        lines.append(f"{label}：{(val or '').strip() or '（空）'}")

    user_msg = "\n".join(lines)
    # 输出上限以前是 1600。但 doubao-seed-2-1-pro 是**带思维链**的模型 ——
    # 实测 completion_tokens 里 reasoning 就占 500~935，撞上限时 JSON 被截在半截，
    # 于是报「模型返回的不是合法 JSON」（用户截图 46）。放到 4096 留够余量。
    obj = None
    finish = ""
    for attempt in (1, 2):
        try:
            result = await ark_chat(
                client,
                model=entry.upstream_model,
                messages=[
                    {"role": "system", "content": _OPTIMIZE_SYSTEM},
                    {"role": "user", "content": user_msg},
                ],
                temperature=0.7,
                max_tokens=4096,
                json_mode=True,
                # 同上：关掉思考，别让 reasoning 把 4096 预算吃光后 JSON 被截断
                disable_thinking=True,
                timeout_sec=90,
            )
        except Exception as exc:  # noqa: BLE001 —— 上游挂了要明确报错，不能假装改好了
            raise HTTPException(
                status.HTTP_502_BAD_GATEWAY, f"自动优化失败：{str(exc)[:200]}"
            ) from exc

        obj = _parse_json_obj(result.text)
        if obj is not None:
            break
        finish = ((result.raw.get("choices") or [{}])[0]).get("finish_reason") or ""
        # 留证据：下次再报这个错，日志里能看到上游到底回了什么
        logger.warning(
            "自动优化第 %s 次没解析出 JSON（finish=%s，长度 %s）：%s",
            attempt,
            finish,
            len(result.text or ""),
            (result.text or "")[:200],
        )

    if obj is None:
        # 截断和「模型胡写」是两回事，分开报 —— 用户才知道该重试还是该换模型
        if finish == "length":
            raise HTTPException(
                status.HTTP_502_BAD_GATEWAY,
                "模型输出被长度上限截断（这一镜台本偏长），请重试或换个模型",
            )
        raise HTTPException(
            status.HTTP_502_BAD_GATEWAY, "模型返回的不是合法 JSON，请重试或换个模型"
        )

    # 只写模型真给了内容的字段，避免把没返回的字段清空。
    # 键只认 _OPTIMIZE_KEYS（不含 body）—— 正文是用户粘贴的原文，不许被模型改写。
    data = {
        k: obj[k].strip()
        for k in _OPTIMIZE_KEYS
        if isinstance(obj.get(k), str) and obj[k].strip()
    }
    if not data:
        raise HTTPException(status.HTTP_502_BAD_GATEWAY, "模型没有返回可用的台本内容，请重试")

    _apply_fragment_fields(session, frag, data)
    await session.flush()
    return {"fragment": fragment_out(frag), "mock": False, "model_str": entry.model_str}


# 一次批量优化最多几镜。这不是上游的硬限制，是「塞太多镜 → 输出被截断、后几镜开始糊弄」
# 的经验值：每镜约 1400 token 输出余量（含思维链）。
BATCH_OPTIMIZE_MAX = 12


def _batch_shot_data(obj: dict, n: int, frag: ProjectFragment) -> dict:
    """从批量结果里取第 n 镜的台本字段。

    正常键是 "1".."N"；模型偶尔拿镜号当键，也认一下。取不到就返回空 dict，
    调用方跳过这一镜（不清空它已有的台本）。
    """
    shot = obj.get(str(n))
    if not isinstance(shot, dict) and frag.shot_no:
        shot = obj.get(str(frag.shot_no))
    if not isinstance(shot, dict):
        return {}
    return {
        k: shot[k].strip()
        for k in _OPTIMIZE_KEYS
        if isinstance(shot.get(k), str) and shot[k].strip()
    }


@router.post(
    "/{project_id}/episodes/{episode_id}/fragments/optimize",
    summary="自动优化台本（批量，一次请求）",
)
async def optimize_fragments(
    project_id: str,
    episode_id: str,
    user: CurrentUser,
    session: SessionDep,
    body: FragmentsOptimizeIn,
) -> dict:
    """一次 AI 请求改写多镜台本 —— 不是把单镜接口循环调 N 次。

    循环调 N 次 = 付 N 份 system prompt + N 份项目上下文，而且 N 个请求排队很慢；
    批量只付一份。代价是输出上限要按镜数放大（见 BATCH_OPTIMIZE_MAX）。
    """
    p = await _own(session, user, project_id)

    ids = list(dict.fromkeys(body.fragment_ids))  # 去重，保持用户勾选顺序
    if not ids:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "没有选中任何镜头")
    if len(ids) > BATCH_OPTIMIZE_MAX:
        raise HTTPException(
            status.HTTP_400_BAD_REQUEST,
            f"一次最多优化 {BATCH_OPTIMIZE_MAX} 镜，选少一点分两批",
        )

    rows = (
        await session.execute(
            select(ProjectFragment).where(
                ProjectFragment.project_id == p.id,
                ProjectFragment.episode_id == episode_id,
                ProjectFragment.id.in_(ids),
            )
        )
    ).scalars().all()
    by_id = {f.id: f for f in rows}
    frags = [by_id[i] for i in ids if i in by_id]  # 按用户勾选顺序
    if not frags:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "片段不存在")

    cfg = p.config_json or {}
    ep = await session.get(ProjectEpisode, episode_id)
    entry = await model_catalog.resolve(
        session, body.model_str or cfg.get("text_model"), scene="text_generation"
    )
    client = get_ark_client(entry.provider_key if entry else None)
    if entry is None or not client.enabled:
        # 没接上游就不假装改过 —— 原样返回，前端提示「未接真上游」
        return {
            "fragments": [fragment_out(f) for f in frags],
            "mock": True,
            "model_str": None,
        }

    style = (cfg.get("style_prompt") or "").strip()
    script = strip_asset_refs(ep.script_text if ep else "").strip()[:1200]
    lines = [
        f"项目风格：{style or '（未设置）'}",
        f"画幅：{_project_ratio(cfg)}（每一镜都按这个画幅构图）",
    ]
    if script:
        lines.append(f"本集剧情：\n{script}")
    lines.append(f"\n这一集一共 {len(frags)} 镜，请逐镜改写，键用 1 到 {len(frags)}：")

    ready = (
        await session.execute(
            select(ProjectAsset).where(
                ProjectAsset.project_id == p.id, ProjectAsset.status == "ready"
            )
        )
    ).scalars().all()

    for n, frag in enumerate(frags, 1):
        lines.append(f"\n镜 {n}（镜号 {frag.shot_no or frag.index}）")
        lines += _asset_hint_lines(_assets_in_frag(ready, frag))
        for label, val in _frag_script_pairs(frag):
            lines.append(f"{label}：{(val or '').strip() or '（空）'}")

    user_msg = "\n".join(lines)
    # 输出上限随镜数放大（每镜约 1400 token，含思维链），封顶 16384 ——
    # 单镜那套放 4096 是因为带思维链的模型实测 reasoning 就吃掉 500~935，
    # 批量必须留够，否则后几镜被截断。
    max_tokens = min(16384, 2048 + 1400 * len(frags))

    obj = None
    finish = ""
    for attempt in (1, 2):
        try:
            result = await ark_chat(
                client,
                model=entry.upstream_model,
                messages=[
                    {"role": "system", "content": _OPTIMIZE_BATCH_SYSTEM},
                    {"role": "user", "content": user_msg},
                ],
                temperature=0.7,
                max_tokens=max_tokens,
                json_mode=True,
                # 同上：关掉思考，别让 reasoning 把预算吃光后 JSON 被截断
                disable_thinking=True,
                timeout_sec=90,
            )
        except Exception as exc:  # noqa: BLE001 —— 上游挂了要明确报错，不能假装改好了
            raise HTTPException(
                status.HTTP_502_BAD_GATEWAY, f"批量优化失败：{str(exc)[:200]}"
            ) from exc

        obj = _parse_json_obj(result.text)
        if obj is not None:
            break
        finish = ((result.raw.get("choices") or [{}])[0]).get("finish_reason") or ""
        logger.warning(
            "批量优化第 %s 次没解析出 JSON（finish=%s，长度 %s）：%s",
            attempt,
            finish,
            len(result.text or ""),
            (result.text or "")[:200],
        )

    if obj is None:
        if finish == "length":
            raise HTTPException(
                status.HTTP_502_BAD_GATEWAY,
                "模型输出被长度上限截断（选中的镜太多），请分两批或换个模型",
            )
        raise HTTPException(
            status.HTTP_502_BAD_GATEWAY, "模型返回的不是合法 JSON，请重试或换个模型"
        )

    # 逐镜写回。模型漏了某几镜就跳过那几镜（不清空），一镜都没改才报错。
    # 记一下它到底用了什么键 —— 提示词要的是 "1".."N"，它偶尔会拿镜号当键。
    logger.info("批量优化返回的键：%s（请求 %s 镜）", list(obj.keys())[:20], len(frags))
    changed: list[ProjectFragment] = []
    for n, frag in enumerate(frags, 1):
        data = _batch_shot_data(obj, n, frag)
        if data:
            _apply_fragment_fields(session, frag, data)
            changed.append(frag)

    if not changed:
        raise HTTPException(
            status.HTTP_502_BAD_GATEWAY, "模型没有返回可用的台本内容，请重试"
        )

    await session.flush()
    return {
        "fragments": [fragment_out(f) for f in changed],
        "mock": False,
        "model_str": entry.model_str,
    }


@router.post(
    "/{project_id}/episodes/{episode_id}/export",
    summary="整集导出：各片段按顺序拼成一条 mp4",
)
async def export_episode(
    project_id: str,
    episode_id: str,
    user: CurrentUser,
    session: SessionDep,
    body: EpisodeExportIn | None = None,
) -> dict:
    """整集下载：按片段顺序把成片拼成一条。片段级成片优先，回退到成员分镜的成片。

    一段都没出片时 400，不给空文件。拼接时统一整集响度并处理切点杂音，
    不重叠对白或缩短画面，跟逐段预览看到的是同一批文件。
    """
    p = await _own(session, user, project_id)
    ep = await session.get(ProjectEpisode, episode_id)
    if ep is None or ep.project_id != p.id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "分集不存在")

    from app.services.episode_assembly import assemble_episode

    return await assemble_episode(session, p, ep, body)
