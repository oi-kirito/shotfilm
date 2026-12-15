"""管理后台接口。全部要求 is_admin。"""

import logging
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, HTTPException, Query, status
from sqlalchemy import func, or_, select

from app.api._ser import asset_out, model_entry_out, project_out, task_out, user_out
from app.deps import AdminUser, SessionDep
from app.models import (
    Asset,
    CmsContent,
    CmsOutlet,
    Conversation,
    Message,
    ModelEntry,
    ModelProvider,
    Project,
    PromptTemplate,
    TaskRun,
    User,
)
from app.models.cms import KNOWN_OUTLETS, OUTLET_LABELS
from app.models.project import (
    PROJECT_STYLE_LABELS,
    PROJECT_STYLES,
    PROJECT_TYPE_LABELS,
    PROJECT_TYPES,
    PROMPT_STAGE_LABELS,
    PROMPT_STAGES,
)
from app.models.model_route import SCENES
from app.schemas import (
    AdminUserPatch,
    BuiltinPromptIn,
    CmsContentIn,
    ModelEntryIn,
    PromptTemplatePatch,
    ModelEntryPatch,
    ProviderIn,
    SettingsIn,
    ProjectTypeIn,
    ProjectTypePatch,
)
from app.services import model_settings, providers
from app.services import qa_candidates as qa_pool
from app.services.prompt_templates import (
    BUILTIN_SCOPE,
    ensure_builtin_rows_for_type,
    reset_builtin_body,
    save_builtin_body,
)
from app.services.project_types import (
    create_project_type,
    list_project_types,
    patch_project_type,
    type_out,
)
from app.services.model_catalog import (
    create_entry as catalog_create_entry,
    delete_entry as catalog_delete_entry,
    patch_entry as catalog_patch_entry,
)
from app.services.tasks.runtime import runtime

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/admin", tags=["后台"])


# ------------------------------------------------------------------ 总览
@router.get("/stats", summary="站点总览")
async def stats(admin: AdminUser, session: SessionDep) -> dict:
    now = datetime.now(timezone.utc)
    day_ago = now - timedelta(hours=24)

    async def count(model, *where) -> int:
        stmt = select(func.count()).select_from(model)
        if where:
            stmt = stmt.where(*where)
        return int((await session.execute(stmt)).scalar() or 0)

    by_status = (
        await session.execute(select(TaskRun.status, func.count(TaskRun.id)).group_by(TaskRun.status))
    ).all()
    by_domain = (
        await session.execute(select(TaskRun.domain, func.count(TaskRun.id)).group_by(TaskRun.domain))
    ).all()

    return {
        "users": {
            "total": await count(User),
            "active": await count(User, User.is_active.is_(True)),
            "new_24h": await count(User, User.created_at >= day_ago),
        },
        "content": {
            "assets": await count(Asset, Asset.deleted_at.is_(None)),
            "images": await count(Asset, Asset.type == "image", Asset.deleted_at.is_(None)),
            "videos": await count(Asset, Asset.type == "video", Asset.deleted_at.is_(None)),
            "projects": await count(Project, Project.status != "deleted"),
            "conversations": await count(Conversation),
            "messages": await count(Message),
        },
        "tasks": {
            "total": await count(TaskRun),
            "last_24h": await count(TaskRun, TaskRun.created_at >= day_ago),
            "by_status": {s: c for s, c in by_status},
            "by_domain": {d: c for d, c in by_domain},
        },
        "runtime": runtime.describe(),
    }


# ------------------------------------------------------------------ 用户
@router.get("/users", summary="用户列表")
async def list_users(
    admin: AdminUser,
    session: SessionDep,
    q: str | None = None,
    plan: str | None = None,
    limit: int = Query(30, ge=1, le=100),
    offset: int = Query(0, ge=0),
) -> dict:
    stmt = select(User)
    if q:
        stmt = stmt.where(User.email.ilike(f"%{q}%") | User.nickname.ilike(f"%{q}%"))
    if plan:
        stmt = stmt.where(User.plan == plan)
    total = (await session.execute(select(func.count()).select_from(stmt.subquery()))).scalar() or 0
    rows = (
        await session.execute(stmt.order_by(User.created_at.desc()).limit(limit).offset(offset))
    ).scalars().all()
    return {"total": total, "items": [user_out(u) for u in rows]}


@router.patch("/users/{user_id}", summary="改用户（等级/管理员/启停）")
async def patch_user(
    user_id: str, body: AdminUserPatch, admin: AdminUser, session: SessionDep
) -> dict:
    user = await session.get(User, user_id)
    if user is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "用户不存在")
    if body.plan is not None:
        user.plan = body.plan
    if body.is_admin is not None:
        user.is_admin = body.is_admin
    if body.is_active is not None:
        user.is_active = body.is_active
    if body.nickname is not None:
        user.nickname = body.nickname[:32]
    await session.flush()
    return {"user": user_out(user)}


@router.get("/users/{user_id}/overview", summary="单用户概览")
async def user_overview(user_id: str, admin: AdminUser, session: SessionDep) -> dict:
    user = await session.get(User, user_id)
    if user is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "用户不存在")
    assets = (
        await session.execute(
            select(Asset)
            .where(Asset.user_id == user.id, Asset.deleted_at.is_(None))
            .order_by(Asset.created_at.desc())
            .limit(12)
        )
    ).scalars().all()
    tasks = (
        await session.execute(
            select(TaskRun)
            .where(TaskRun.user_id == user.id)
            .order_by(TaskRun.created_at.desc())
            .limit(12)
        )
    ).scalars().all()
    projects = (
        await session.execute(
            select(Project)
            .where(Project.user_id == user.id, Project.status != "deleted")
            .order_by(Project.updated_at.desc())
            .limit(12)
        )
    ).scalars().all()
    return {
        "user": user_out(user),
        "assets": [asset_out(a) for a in assets],
        "tasks": [task_out(t) for t in tasks],
        "projects": [project_out(p) for p in projects],
    }


# ------------------------------------------------------------------ 模型路由
# ---------------------------------------------------------------- 提示词模板
# 模板按「题材 × 风格 × 阶段[× 时长]」组织，见 models/project.py 的 PromptTemplate。
# 种子数据由 scripts/import_prompt_templates.py 从向导视界工具包导入。


async def project_type_options(
    session, *, extra: set[str] | None = None
) -> list[dict]:
    """题材选项：库里的全量（含停用），代码常量兜底，外加请求里点名的孤儿值。"""
    rows = await list_project_types(session, include_disabled=True)
    out = [type_out(r) for r in rows]
    seen = {r.key for r in rows}
    for index, key in enumerate(PROJECT_TYPES):
        if key in seen:
            continue
        out.append(
            {
                "key": key,
                "label": PROJECT_TYPE_LABELS.get(key, key),
                "sort_order": index,
                "enabled": True,
                "builtin": True,
                "updated_at": None,
            }
        )
        seen.add(key)
    for key in sorted(extra or set()):
        if key in seen:
            continue
        out.append(
            {
                "key": key,
                "label": PROJECT_TYPE_LABELS.get(key, key),
                "sort_order": 999,
                "enabled": True,
                "builtin": False,
                "updated_at": None,
            }
        )
        seen.add(key)
    return out


@router.get("/prompt-templates", summary="提示词模板列表")
async def list_prompt_templates(
    admin: AdminUser,
    session: SessionDep,
    project_type: str | None = None,
) -> dict:
    stmt = select(PromptTemplate).order_by(
        PromptTemplate.project_type,
        PromptTemplate.stage,
        PromptTemplate.style,
        PromptTemplate.duration,
    )
    # 内置行在上面的「内置提示词」里单独展示，这里只列覆盖模板
    stmt = stmt.where(
        or_(
            PromptTemplate.scope.is_(None),
            PromptTemplate.scope != BUILTIN_SCOPE,
        )
    )
    if project_type:
        stmt = stmt.where(PromptTemplate.project_type == project_type)
    rows = (await session.execute(stmt)).scalars().all()
    options = await project_type_options(
        session, extra={r.project_type for r in rows}
    )
    labels = {o["key"]: o["label"] for o in options}
    return {
        "items": [
            {
                "id": r.id,
                "project_type": r.project_type,
                "project_type_label": labels.get(r.project_type, r.project_type),
                "style": r.style,
                "style_label": PROJECT_STYLE_LABELS.get(r.style, r.style),
                "stage": r.stage,
                "stage_label": PROMPT_STAGE_LABELS.get(r.stage, r.stage),
                "duration": r.duration,
                "scope": r.scope,
                "title": r.title,
                "body": r.body,
                "enabled": r.enabled,
                "note": r.note,
                "updated_at": r.updated_at,
            }
            for r in rows
        ],
        "project_types": options,
        "styles": [{"key": k, "label": PROJECT_STYLE_LABELS[k]} for k in PROJECT_STYLES],
        "stages": [{"key": k, "label": PROMPT_STAGE_LABELS[k]} for k in PROMPT_STAGES],
    }


# 内置提示词：通用底稿 + 题材专属块，启动时落库；管理端改完立即生效。
BUILTIN_STAGES = (
    ("script", "小说转剧本"),
    ("assets", "素材提取"),
    ("shots", "拆镜"),
    ("clip", "片段提示词"),
    ("h3", "H3对白与无字幕"),
)
BUILTIN_STAGE_KEYS = tuple(k for k, _label in BUILTIN_STAGES)




async def builtin_prompt_items(session) -> list[dict]:
    """内置提示词行（存库）；缺行时回退代码默认，页面不至于空白。"""
    from app.services.prompt_packs import default_system_prompt

    rows = (
        await session.execute(
            select(PromptTemplate).where(PromptTemplate.scope == BUILTIN_SCOPE)
        )
    ).scalars().all()
    by_key = {(r.project_type, r.stage): r for r in rows}
    # 已建行的题材也算数，方便先加提示词、后上题材
    options = await project_type_options(
        session, extra={t for (t, _s) in by_key}
    )
    types = [o["key"] for o in options]
    labels = {o["key"]: o["label"] for o in options}

    items = []
    for project_type in types:
        for stage, label in BUILTIN_STAGES:
            row = by_key.get((project_type, stage))
            default_body = default_system_prompt(project_type, stage)
            saved = bool(row is not None and (row.body or "").strip())
            body = row.body if saved else default_body
            customized = bool(saved and body.strip() != default_body.strip())
            items.append(
                {
                    "project_type": project_type,
                    "project_type_label": labels.get(project_type, project_type),
                    "stage": stage,
                    "stage_label": label,
                    "body": body,
                    "saved": saved,
                    "customized": customized,
                    "enabled": bool(row.enabled) if row is not None else True,
                    "updated_at": row.updated_at if row is not None else None,
                }
            )
    return items


@router.get("/prompt-templates/builtin", summary="内置提示词")
async def list_builtin_prompts(admin: AdminUser, session: SessionDep) -> dict:
    return {
        "items": await builtin_prompt_items(session),
        "stages": [{"key": k, "label": v} for k, v in BUILTIN_STAGES],
        "project_types": await project_type_options(session),
    }


@router.get("/project-types", summary="题材列表")
async def admin_project_types(admin: AdminUser, session: SessionDep) -> dict:
    return {
        "items": [
            type_out(r)
            for r in await list_project_types(session, include_disabled=True)
        ]
    }


@router.post("/project-types", summary="新增题材")
async def admin_create_project_type(
    body: ProjectTypeIn, admin: AdminUser, session: SessionDep
) -> dict:
    try:
        row = await create_project_type(
            session, key=body.key, label=body.label
        )
    except ValueError as exc:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, str(exc)) from exc
    # 新题材先把三套默认提示词落库，管理端可以接着改。
    await ensure_builtin_rows_for_type(session, row.key)
    return {"item": type_out(row)}


@router.patch("/project-types/{key}", summary="改题材")
async def admin_patch_project_type(
    key: str, body: ProjectTypePatch, admin: AdminUser, session: SessionDep
) -> dict:
    try:
        row = await patch_project_type(
            session, key, label=body.label, enabled=body.enabled
        )
    except ValueError as exc:
        raise HTTPException(status.HTTP_404_NOT_FOUND, str(exc)) from exc
    return {"item": type_out(row)}


@router.put("/prompt-templates/builtin/{project_type}/{stage}", summary="改内置提示词")
async def put_builtin_prompt(
    project_type: str,
    stage: str,
    body: BuiltinPromptIn,
    admin: AdminUser,
    session: SessionDep,
) -> dict:
    if stage not in BUILTIN_STAGE_KEYS:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "未知阶段")
    row = await save_builtin_body(
        session,
        project_type=project_type,
        stage=stage,
        body=body.body,
        customized=True,
    )
    return {"ok": True, "id": row.id, "updated_at": row.updated_at}


@router.post(
    "/prompt-templates/builtin/{project_type}/{stage}/reset",
    summary="恢复内置默认",
)
async def reset_builtin_prompt(
    project_type: str, stage: str, admin: AdminUser, session: SessionDep
) -> dict:
    if stage not in BUILTIN_STAGE_KEYS:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "未知阶段")
    row = await reset_builtin_body(
        session, project_type=project_type, stage=stage
    )
    return {"ok": True, "id": row.id, "body": row.body}


@router.patch("/prompt-templates/{template_id}", summary="改提示词模板")
async def patch_prompt_template(
    template_id: str,
    body: PromptTemplatePatch,
    admin: AdminUser,
    session: SessionDep,
) -> dict:
    row = await session.get(PromptTemplate, template_id)
    if row is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "模板不存在")
    data = body.model_dump(exclude_unset=True)
    for key in ("title", "body", "enabled", "note"):
        if key in data:
            setattr(row, key, data[key])
    await session.flush()
    return {"ok": True, "id": row.id, "updated_at": row.updated_at}
# ------------------------------------------------------------ 质检候选规则
# 出片质检反复命中的问题沉淀在这里，管理员采纳后才写进该题材的 clip 提示词。


@router.get("/qa-candidates", summary="质检候选规则池")
async def list_qa_candidates(
    admin: AdminUser,
    session: SessionDep,
    status_: str = Query(default="pending", alias="status"),
    project_type: str = Query(default=""),
) -> dict:
    items = await qa_pool.list_candidates(
        session, status=status_ or None, project_type=project_type or None
    )
    return {"items": items, "counts": await qa_pool.status_counts(session)}


@router.post("/qa-candidates/{candidate_id}/adopt", summary="采纳候选规则")
async def adopt_qa_candidate(
    candidate_id: str, admin: AdminUser, session: SessionDep
) -> dict:
    try:
        item = await qa_pool.adopt_candidate(session, candidate_id)
    except qa_pool.QaCandidateError as exc:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, str(exc)) from exc
    return {"ok": True, "item": item}


@router.post("/qa-candidates/{candidate_id}/dismiss", summary="丢弃候选规则")
async def dismiss_qa_candidate(
    candidate_id: str, admin: AdminUser, session: SessionDep
) -> dict:
    try:
        item = await qa_pool.dismiss_candidate(session, candidate_id)
    except qa_pool.QaCandidateError as exc:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, str(exc)) from exc
    return {"ok": True, "item": item}


@router.post("/qa-candidates/{candidate_id}/undo", summary="撤销采纳")
async def undo_qa_candidate(
    candidate_id: str, admin: AdminUser, session: SessionDep
) -> dict:
    try:
        item = await qa_pool.undo_candidate(session, candidate_id)
    except qa_pool.QaCandidateError as exc:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, str(exc)) from exc
    return {"ok": True, "item": item}


@router.get("/models", summary="模型路由总览")
async def list_models(admin: AdminUser, session: SessionDep) -> dict:
    # 别叫 providers —— 会盖住上面 import 的 services.providers 模块
    provider_rows = (
        await session.execute(select(ModelProvider).order_by(ModelProvider.key))
    ).scalars().all()
    entries = (
        await session.execute(
            select(ModelEntry).order_by(ModelEntry.scene, ModelEntry.sort_order)
        )
    ).scalars().all()
    grouped: dict[str, list] = {s: [] for s in SCENES}
    for e in entries:
        item = model_entry_out(e)
        item["id"] = e.id
        item["scene"] = e.scene
        item["provider_key"] = e.provider_key
        item["upstream_model"] = e.upstream_model
        # 后台编辑要回填排序值；用户端目录不下发这个字段，所以只在这里补
        item["sort_order"] = e.sort_order
        grouped.setdefault(e.scene, []).append(item)
    return {
        "providers": [
            {
                "key": p.key,
                "name": p.name,
                "base_url": p.base_url,
                "protocol": p.protocol,
                "enabled": p.enabled,
                "has_key": bool(p.api_key_enc),
                "mock_mode": providers.normalize_mock_mode(p.mock_mode),
            }
            for p in provider_rows
        ],
        "scenes": [{"key": s, "models": grouped.get(s, [])} for s in SCENES],
    }


@router.post("/models/entries", summary="新增模型")
async def create_entry(body: ModelEntryIn, admin: AdminUser, session: SessionDep) -> dict:
    # 走服务层，跟用户端「账号设置 → 渠道 → 模型清单」是同一条实现，免得两边行为漂移
    row = await catalog_create_entry(session, **body.model_dump())
    return {"entry": model_entry_out(row), "id": row.id}


@router.patch("/models/entries/{entry_id}", summary="改模型")
async def patch_entry(
    entry_id: str, body: ModelEntryPatch, admin: AdminUser, session: SessionDep
) -> dict:
    row = await catalog_patch_entry(session, entry_id, body.model_dump(exclude_none=True))
    if row is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "模型不存在")
    return {"entry": model_entry_out(row)}


@router.delete("/models/entries/{entry_id}", summary="删模型")
async def delete_entry(entry_id: str, admin: AdminUser, session: SessionDep) -> dict:
    if not await catalog_delete_entry(session, entry_id):
        raise HTTPException(status.HTTP_404_NOT_FOUND, "模型不存在")
    return {"ok": True}


@router.post("/models/providers", summary="新增/更新渠道")
async def upsert_provider(body: ProviderIn, admin: AdminUser, session: SessionDep) -> dict:
    row = await providers.upsert(
        session,
        key=body.key,
        name=body.name,
        base_url=body.base_url,
        protocol=body.protocol,
        enabled=body.enabled,
        api_key=body.api_key,
        sort_order=body.sort_order,
        mock_mode=body.mock_mode,
    )
    return {
        "ok": True,
        "key": row.key,
        "has_key": bool(row.api_key_enc),
        "mock_mode": providers.normalize_mock_mode(row.mock_mode),
    }


@router.get("/models/providers/{key}/delete-preview", summary="删渠道前预览会一起删掉哪些模型（只读）")
async def provider_delete_preview(key: str, admin: AdminUser, session: SessionDep) -> dict:
    """和用户端「设置 → 模型服务」的预览是同一个函数（api/catalog.py），结果完全一样。"""
    from app.api import catalog as catalog_api

    return await catalog_api.provider_delete_preview(key, admin, session)


@router.delete("/models/providers/{key}", summary="删除渠道（连同它的模型，先备份）")
async def delete_provider(key: str, admin: AdminUser, session: SessionDep) -> dict:
    """打磨 5（11-25）：以前这里只删渠道行，模型行留成孤儿。现在直接复用用户端的级联删除
    （api/catalog.py 的 delete_provider → services/model_cleanup.py），两边行为一致：

    - 这条渠道下的模型一起删；正被项目设置 / 画布 / 进行中任务引用的先留着（返回 kept_models）；
    - 删之前把要删的模型整行备份成 JSON（backend/data/backups/），写不出备份就一条都不删（500 + 中文原因）；
    - 返回值多了 deleted_models / kept_models / backup_file，原来的 ok / key 照旧有。
    """
    from app.api import catalog as catalog_api

    return await catalog_api.delete_provider(key, admin, session)


# ------------------------------------------------------------------ 站点配置
@router.get("/settings", summary="站点配置（含分组表单定义）")
async def get_settings_admin(admin: AdminUser) -> dict:
    return model_settings.effective_settings()


@router.post("/settings", summary="保存站点配置")
async def save_settings(body: SettingsIn, admin: AdminUser, session: SessionDep) -> dict:
    overlay = await model_settings.save_overlay(session, body.updates)
    return {"ok": True, "overlay": overlay, "settings": model_settings.effective_settings()}


# ------------------------------------------------------------------ 任务中心
@router.get("/tasks", summary="任务列表")
async def list_tasks(
    admin: AdminUser,
    session: SessionDep,
    status_filter: str | None = Query(None, alias="status"),
    domain: str | None = None,
    q: str | None = None,
    limit: int = Query(40, ge=1, le=200),
    offset: int = Query(0, ge=0),
) -> dict:
    stmt = select(TaskRun)
    if status_filter:
        stmt = stmt.where(TaskRun.status == status_filter)
    if domain:
        stmt = stmt.where(TaskRun.domain == domain)
    if q:
        stmt = stmt.where(TaskRun.task_type.ilike(f"%{q}%"))
    total = (await session.execute(select(func.count()).select_from(stmt.subquery()))).scalar() or 0
    rows = (
        await session.execute(stmt.order_by(TaskRun.created_at.desc()).limit(limit).offset(offset))
    ).scalars().all()
    items = []
    for t in rows:
        item = task_out(t)
        item["worker_name"] = t.worker_name
        item["attempts"] = t.attempts
        item["poll_count"] = t.poll_count
        items.append(item)
    return {"total": total, "items": items}


@router.post("/tasks/{task_id}/retry", summary="重跑任务")
async def retry_task(task_id: str, admin: AdminUser, session: SessionDep) -> dict:
    task = await session.get(TaskRun, task_id)
    if task is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "任务不存在")
    if task.status in ("pending", "leased", "running", "awaiting_poll"):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "任务还在进行中")
    if (task.result or {}).get("video_submission_pending"):
        raise HTTPException(status.HTTP_409_CONFLICT, "视频提交结果尚未确认，请先到模型渠道核对任务记录，确认未创建后再重试")
    if task.domain == "comic" and task.task_type == "export_episode":
        from app.api.episode_export import _active_export, check_export_reuse
        from app.api.projects import _lock_episode_render_submission

        episode_id = task.payload["episode_id"]
        await _lock_episode_render_submission(session, episode_id)
        running = await _active_export(session, task.user_id, episode_id)
        if running is not None:
            check_export_reuse(running, task.payload.get("segments"), task.payload.get("ratio"))
            return {"task": task_out(running)}
    from datetime import datetime, timezone

    task.status = "pending"
    task.error = None
    task.progress = 0
    task.attempts = 0
    task.upstream_task_id = None
    task.lease_expires_at = None
    task.next_poll_at = datetime.now(timezone.utc)
    # 11-25（B10）：以前不清 result，素材出图会带着旧的 child_task_id / project_asset_id、
    # 一键成片带着旧的 phase / done_ids 接着跑，看起来像「重试了但什么都没做」。只留项目归属。
    task.result = {key: value for key, value in (task.result or {}).items() if key in _ADMIN_RETRY_KEEP}
    task.stage = "管理员已重置，等待重新执行"
    task.finished_at = None
    await session.flush()
    return {"task": task_out(task)}


# 管理端重置任务时 result 里保留的键（任务归属；其余运行状态一律清掉，从头跑）
_ADMIN_RETRY_KEEP = ("project_id",)


@router.get("/runtime", summary="运行时状态")
async def runtime_status(admin: AdminUser) -> dict:
    from app.config import get_settings

    s = get_settings()
    return {
        "runtime": runtime.describe(),
        "config": {
            "task_runtime_enabled": s.task_runtime_enabled,
            "task_runtime_name": s.runtime_name,
            "max_concurrency": s.task_runtime_max_concurrency,
            "poll_concurrency": s.task_poll_max_concurrency,
            "lease_sec": s.task_lease_sec,
            "maintenance_enabled": s.task_maintenance_enabled,
        },
    }


# ------------------------------------------------------------------ 内容位
@router.get("/cms/contents", summary="内容位内容列表")
async def list_cms(
    admin: AdminUser,
    session: SessionDep,
    outlet_key: str | None = None,
    limit: int = Query(60, ge=1, le=200),
    offset: int = Query(0, ge=0),
) -> dict:
    stmt = select(CmsContent)
    if outlet_key:
        stmt = stmt.where(CmsContent.outlet_key == outlet_key)
    total = (await session.execute(select(func.count()).select_from(stmt.subquery()))).scalar() or 0
    rows = (
        await session.execute(
            stmt.order_by(CmsContent.outlet_key, CmsContent.sort_order).limit(limit).offset(offset)
        )
    ).scalars().all()
    return {
        "total": total,
        "known_outlets": [{"key": k, "label": OUTLET_LABELS.get(k, k)} for k in KNOWN_OUTLETS],
        "items": [
            {
                "id": c.id,
                "outlet_key": c.outlet_key,
                "title": c.title,
                "subtitle": c.subtitle,
                "image_url": c.image_url,
                "prompt": c.prompt,
                "style_key": c.style_key,
                "icon": c.icon,
                "tags": c.tags or [],
                "payload": c.payload or {},
                "sort_order": c.sort_order,
                "enabled": c.enabled,
                "is_recommended": c.is_recommended,
            }
            for c in rows
        ],
    }


@router.post("/cms/contents", summary="新增内容")
async def create_cms(body: CmsContentIn, admin: AdminUser, session: SessionDep) -> dict:
    row = CmsContent(**body.model_dump())
    session.add(row)
    # 内容位不存在就顺手补一个
    outlet = (
        await session.execute(select(CmsOutlet).where(CmsOutlet.key == body.outlet_key))
    ).scalar_one_or_none()
    if outlet is None:
        session.add(
            CmsOutlet(key=body.outlet_key, name=OUTLET_LABELS.get(body.outlet_key, body.outlet_key))
        )
    await session.flush()
    return {"id": row.id}


@router.patch("/cms/contents/{content_id}", summary="改内容")
async def patch_cms(
    content_id: str, body: dict, admin: AdminUser, session: SessionDep
) -> dict:
    row = await session.get(CmsContent, content_id)
    if row is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "内容不存在")
    allowed = {
        "title", "subtitle", "image_url", "prompt", "style_key",
        "icon", "tags", "payload", "sort_order", "enabled", "is_recommended",
    }
    for k, v in (body or {}).items():
        if k in allowed:
            setattr(row, k, v)
    await session.flush()
    return {"ok": True}


@router.delete("/cms/contents/{content_id}", summary="删内容")
async def delete_cms(content_id: str, admin: AdminUser, session: SessionDep) -> dict:
    row = await session.get(CmsContent, content_id)
    if row is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "内容不存在")
    await session.delete(row)
    return {"ok": True}
