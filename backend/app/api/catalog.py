"""模型目录：按场景下发可用模型（前端模型选择器用）。"""

import logging
from typing import Literal

from fastapi import APIRouter, HTTPException, status
from pydantic import BaseModel, Field
from sqlalchemy import select

from app.config import get_settings
from app.deps import AdminUser, CurrentUser, SessionDep
from app.models import ModelEntry, ModelProvider
from app.models.model_route import SCENES
from app.schemas import ModelEntryPatch, ModelEntryQuickIn, ProviderIn
from app.services.ark_image_size import GENERATION_FIELD, SEEDREAM_GENERATIONS, normalize_generation
from app.services import providers
from app.services import model_cleanup
from app.services.ark import ArkError, get_ark_client
from app.services import desktop_gemini
from app.services.desktop_defaults import ensure_desktop_codex
from app.services.model_catalog import (
    TIER_NAMES,
    create_entry,
    delete_entries_for_provider,
    discover_upstream_models,
    entry_defaults,
    guess_scene,
    list_available,
    test_provider_connection,
)
from app.services.model_catalog import delete_entry as catalog_delete_entry
from app.services.model_catalog import list_entries as catalog_list_entries
from app.services.model_catalog import patch_entry as catalog_patch_entry

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/models", tags=["模型"])

SCENE_LABELS = {
    "text_generation": "文本生成",
    "image_generation": "图像生成",
    "video_generation": "视频生成",
    "audio_generation": "音频生成",
}


def _scene_items() -> list[dict]:
    return [{"key": s, "label": SCENE_LABELS.get(s, s)} for s in SCENES]


def entry_row(m: ModelEntry) -> dict:
    """管理用的行：比用户端多 id / scene / 上游模型名 / 排序，前端要回填。"""
    return {
        "id": m.id,
        "scene": m.scene,
        "scene_label": SCENE_LABELS.get(m.scene, m.scene),
        "name": m.display_name,
        "display_name": m.display_name,
        "upstream_model": m.upstream_model,
        "provider_key": m.provider_key,
        "model_str": m.model_str,
        "enabled": m.enabled,
        "is_default": m.is_default,
        "sort_order": m.sort_order,
        "capabilities": m.capabilities or {},
        "specs": m.specs or {},
        "price_multiplier": float(m.price_multiplier or 1.0),
    }


@router.get("/scenes", summary="场景列表")
async def scenes() -> dict:
    return {"items": _scene_items(), "tier_names": TIER_NAMES}


@router.get("/available", summary="按场景取可用模型")
async def available(scene: str, user: CurrentUser, session: SessionDep) -> dict:
    if scene not in SCENES:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, f"未知场景：{scene}")
    data = await list_available(session, user, scene)
    data["scene"] = scene
    data["scene_label"] = SCENE_LABELS.get(scene, scene)
    return data


@router.post("/desktop-codex", summary="检查本机 Codex 并在需要时打开浏览器登录")
async def setup_desktop_codex(admin: AdminUser, session: SessionDep) -> dict:
    settings = get_settings()
    if not settings.desktop_mode:
        raise HTTPException(404, "仅桌面版可用")
    try:
        await ensure_desktop_codex(session, settings, setup=True)
    except ValueError as exc:
        raise HTTPException(409, str(exc)) from exc
    await session.commit()
    await providers.refresh_active_provider(session)
    from app.services.ark import reset_ark_client
    reset_ark_client()
    return {"connected": True}


class GeminiDesktopAction(BaseModel):
    action: Literal["status", "login", "check", "setup"] = "status"
    limit: int | None = Field(default=None, ge=1, le=10, strict=True)


@router.post("/desktop-gemini", summary="管理本机 Gemini 登录和并发")
async def desktop_gemini_settings(body: GeminiDesktopAction, admin: AdminUser, session: SessionDep) -> dict:
    if not desktop_gemini.installed(get_settings()):
        raise HTTPException(404, "仅桌面版可用")
    if body.action == "setup":
        await desktop_gemini.ensure_provider(session, get_settings(), setup=True)
        await session.commit()
    row = await providers.get_provider(session, desktop_gemini.KEY)
    if not row or row.base_url != desktop_gemini.BASE:
        raise HTTPException(404, "未启用内置 Gemini")
    try:
        return await desktop_gemini.control(session, row, body.action, body.limit)
    except ArkError as exc:
        raise HTTPException(400, str(exc)) from exc


@router.get("/providers", summary="渠道列表（不含密钥）")
async def list_providers(user: CurrentUser, session: SessionDep) -> dict:
    # 注意别把这个函数命名成 `providers` —— 会盖住上面 import 的 services.providers 模块
    rows = (
        await session.execute(
            select(ModelProvider).order_by(ModelProvider.sort_order.asc(), ModelProvider.created_at.asc())
        )
    ).scalars().all()
    active = providers.get_active_provider()
    active_key = (active or {}).get("key")
    return {
        "items": [
            {
                "key": p.key,
                "name": p.name,
                "base_url": p.base_url,
                "protocol": p.protocol,
                "enabled": p.enabled,
                "has_key": bool(p.api_key_enc),
                "sort_order": p.sort_order,
                "mock_mode": providers.normalize_mock_mode(p.mock_mode),
                # 默认渠道（启用 + 已配 Key + 排最前）。不是「唯一在用的」——
                # 模型行可以指名走别的渠道，多条渠道各走各的。
                "active": p.key == active_key,
            }
            for p in rows
        ],
        "active_key": active_key,
        "mock_modes": [
            {"key": m, "label": providers.MOCK_MODE_LABELS[m]} for m in providers.MOCK_MODES
        ],
        # 全局 ARK_MOCK：渠道选「跟随全局」时以它为准，界面上要能看见
        "global_mock": get_settings().ark_mock,
    }


@router.get("/upstream", summary="上游连通性自检")
async def upstream(user: CurrentUser) -> dict:
    """不打真实请求，只看配置是否具备调用条件 —— 供前端提示用。"""
    return {"ark": get_ark_client().describe()}


@router.post("/providers/{key}/discover", summary="拉取该渠道上游的模型清单（管理员）")
async def discover_provider_models(key: str, admin: AdminUser, session: SessionDep) -> dict:
    """只读：去上游列一遍模型 id，**不写库**。

    拉不到也返回 200，把原因放在 `error` 里 —— 前端要在弹窗里原地显示原因，
    走 HTTP 错误的话就只剩一个 toast 了。
    """
    row = await providers.get_provider(session, key)
    if row is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "渠道不存在")
    data = await discover_upstream_models(row)
    data["provider_key"] = row.key
    return data


@router.post("/providers/{key}/test", summary="真连一次上游，看这条渠道通不通（管理员）")
async def test_provider(key: str, admin: AdminUser, session: SessionDep) -> dict:
    """**会真的发一次网络请求**，并且强制不走 mock。

    和 `/discover` 的区别：discover 在全局 Mock 模式下只回演示清单，
    回答不了「我配的这条渠道到底通不通」。这里必须真连 —— 404 是地址写错，
    401 是 Key 不对，界面上要能一句话说清断在哪一层。
    同样返回 200，把结论放在 `ok` / `error` / `hint` 里。
    """
    row = await providers.get_provider(session, key)
    if row is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "渠道不存在")
    return await test_provider_connection(row)


@router.get("/entries", summary="模型清单（按渠道，管理员）")
async def list_entries(admin: AdminUser, session: SessionDep, provider_key: str | None = None) -> dict:
    rows = await catalog_list_entries(session, provider_key)
    if not provider_key:
        # 渠道已删除的模型行：库里保留（不动用户数据），列表里不显示
        known = set(
            (await session.execute(select(ModelProvider.key))).scalars().all()
        )
        rows = [e for e in rows if not e.provider_key or e.provider_key in known]
    return {"items": [entry_row(e) for e in rows], "scenes": _scene_items()}


@router.post("/entries", summary="把上游模型加入目录（管理员）")
async def add_entry(body: ModelEntryQuickIn, admin: AdminUser, session: SessionDep) -> dict:
    """上游只给 id，剩下的结构字段在这里补齐 —— 前端不用知道 capabilities/specs 长什么样。"""
    if body.scene and body.scene not in SCENES:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, f"未知场景：{body.scene}")
    if await providers.get_provider(session, body.provider_key) is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "渠道不存在")

    upstream = body.upstream_model.strip()
    dup = (
        await session.execute(
            select(ModelEntry).where(
                ModelEntry.provider_key == body.provider_key,
                ModelEntry.upstream_model == upstream,
            )
        )
    ).scalar_one_or_none()
    if dup is not None:
        raise HTTPException(status.HTTP_409_CONFLICT, "这个模型已经加过了")

    scene = body.scene or guess_scene(upstream)
    display = (body.display_name or upstream).strip()
    # 新加进来的排在种子模型后面，不至于把默认选择器顶掉
    count = len(await catalog_list_entries(session, body.provider_key))
    row = await create_entry(
        session,
        scene=scene,
        display_name=display,
        upstream_model=upstream,
        provider_key=body.provider_key,
        enabled=True,
        is_default=False,
        sort_order=100 + count * 10,
        access={"allowed": True, "allowed_specs": [""], "locked_specs": [], "required_tier": None},
        **entry_defaults(scene, upstream, display),
    )
    return {"ok": True, "entry": entry_row(row)}


@router.patch("/entries/{entry_id}", summary="改模型（展示名 / 场景 / 启用 / 默认）")
async def patch_entry(entry_id: str, body: ModelEntryPatch, admin: AdminUser, session: SessionDep) -> dict:
    data = body.model_dump(exclude_none=True)
    if data.get("scene") and data["scene"] not in SCENES:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, f"未知场景：{data['scene']}")
    # 展示名就是 `name`：两个字段都指同一个东西，前端用哪个都行
    if "name" in data:
        data["display_name"] = data.pop("name")
    caps = data.get("capabilities")
    if isinstance(caps, dict) and GENERATION_FIELD in caps:
        # 打磨 6：设置里选的「Seedream 版本」。"auto" / 空 = 自动识别（不存这个键），其余只收已知代际
        raw = caps.get(GENERATION_FIELD)
        generation = normalize_generation(raw)
        caps = dict(caps)
        if generation:
            caps[GENERATION_FIELD] = generation
        elif str(raw or "").strip().lower() in ("", "auto"):
            caps.pop(GENERATION_FIELD, None)
        else:
            known = " / ".join(SEEDREAM_GENERATIONS)
            raise HTTPException(status.HTTP_400_BAD_REQUEST, f"不认识的 Seedream 版本：{raw}（可选：自动识别 / {known}）")
        data["capabilities"] = caps
    row = await catalog_patch_entry(session, entry_id, data)
    if row is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "模型不存在")
    return {"ok": True, "entry": entry_row(row)}


@router.delete("/entries", summary="清空该渠道的模型清单（管理员）")
async def clear_entries(provider_key: str, admin: AdminUser, session: SessionDep) -> dict:
    if await providers.get_provider(session, provider_key) is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "渠道不存在")
    deleted = await delete_entries_for_provider(session, provider_key)
    return {"ok": True, "deleted": deleted}


@router.delete("/entries/{entry_id}", summary="从目录里移除模型")
async def remove_entry(entry_id: str, admin: AdminUser, session: SessionDep) -> dict:
    if not await catalog_delete_entry(session, entry_id):
        raise HTTPException(status.HTTP_404_NOT_FOUND, "模型不存在")
    return {"ok": True}


@router.post("/providers", summary="新增/更新渠道（管理员）")
async def upsert_provider(body: ProviderIn, admin: AdminUser, session: SessionDep) -> dict:
    """用户端「账号设置 → 上游通道」用这个，省得前端去够 /admin 命名空间。

    渠道是站点级配置，不是每个用户一份 —— 所以只允许管理员改。
    """
    key = providers.normalize_key(body.key)
    if not providers.key_is_valid(key):
        raise HTTPException(
            status.HTTP_400_BAD_REQUEST,
            "渠道标识只能用小写字母、数字、下划线和短横线（≤32 位）",
        )
    if not (body.base_url or "").strip().startswith(("http://", "https://")):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "地址要以 http:// 或 https:// 开头")
    is_new = await providers.get_provider(session, key) is None
    row = await providers.upsert(
        session,
        key=key,
        name=body.name.strip(),
        base_url=body.base_url,
        protocol=body.protocol,
        enabled=body.enabled,
        api_key=body.api_key,
        sort_order=body.sort_order,
        mock_mode=body.mock_mode,
    )
    if is_new and body.protocol == "muse2api":
        for kind, upstream, display in (
            ("text", "muse-spark", "Muse Spark"),
            ("image", "muse-image", "Muse Image"),
            ("video", "muse-video", "Muse Video"),
        ):
            await create_entry(
                session, provider_key=row.key, scene=f"{kind}_generation",
                upstream_model=upstream, display_name=display,
                enabled=True, is_default=False, sort_order=100,
                access={"allowed": True},
                **entry_defaults(f"{kind}_generation", upstream, display),
            )
    return {
        "ok": True,
        "key": row.key,
        "has_key": bool(row.api_key_enc),
        "mock_mode": providers.normalize_mock_mode(row.mock_mode),
    }


def _env_fallback() -> bool:
    """没有任何可用渠道、但 .env 配了 ARK_API_KEY：指向已删渠道的模型还在靠 .env 跑（同 model_availability）。"""
    return not providers.usable_channel_keys() and bool((get_settings().ark_api_key or "").strip())


BACKUP_FAILED = (
    "没能先把要删的模型备份成文件，为了安全这次一条都没删：{err}。"
    "请确认 backend\\data\\backups 目录可以写入（磁盘没满、没被杀毒软件拦），然后再试一次。"
)


@router.get("/providers/{key}/delete-preview", summary="删渠道前预览会一起删掉哪些模型（只读，管理员）")
async def provider_delete_preview(key: str, admin: AdminUser, session: SessionDep) -> dict:
    row = await providers.get_provider(session, key)
    if row is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "渠道不存在")
    plan = await model_cleanup.provider_delete_plan(session, row.key)
    out = model_cleanup.public_plan(plan)
    out["provider_name"] = row.name or row.key
    return out


@router.delete("/providers/{key}", summary="删除渠道（管理员）")
async def delete_provider(key: str, admin: AdminUser, session: SessionDep) -> dict:
    """B3：连同这条渠道的模型一起删（先整行备份成 JSON）。

    正被项目设置 / 画布 / 进行中任务引用的模型先留着（重新添加同名渠道后会自动回来），
    在返回值 `kept_models` 里列出来，之后可以在「清理孤儿模型」里再处理。
    """
    row = await providers.get_provider(session, key)
    if row is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "渠道不存在")
    plan = await model_cleanup.provider_delete_plan(session, row.key)
    doomed = [r for r in plan["_rows"] if r.id in set(plan["delete_ids"])]
    try:
        done = await model_cleanup.delete_with_backup(
            session,
            doomed,
            reason=f"delete_provider_{row.key}",
            extra={"provider": {"key": row.key, "name": row.name, "base_url": row.base_url, "protocol": row.protocol}},
        )
    except OSError as exc:
        logger.warning("删渠道前备份模型失败：%s", exc)
        raise HTTPException(status.HTTP_500_INTERNAL_SERVER_ERROR, BACKUP_FAILED.format(err=exc)) from exc
    if not await providers.remove(session, row.key):
        raise HTTPException(status.HTTP_404_NOT_FOUND, "渠道不存在")
    kept = [i for i in plan["items"] if not i["deletable"]]
    return {
        "ok": True,
        "key": providers.normalize_key(key),
        "deleted_models": done["deleted"],
        "kept_models": [{"name": i["name"], "keep_reason": i["keep_reason"]} for i in kept],
        "backup_file": done["backup_file"],
    }


@router.get("/orphans", summary="孤儿模型预览：渠道已删除的模型（只读，管理员）")
async def orphan_preview(admin: AdminUser, session: SessionDep) -> dict:
    plan = await model_cleanup.orphan_plan(session, env_fallback=_env_fallback())
    return model_cleanup.public_plan(plan)


class OrphanCleanupIn(BaseModel):
    """不传 ids = 删掉预览里所有能删的；传了就只删这几条（仍会重新核对，被引用的照样不删）。"""

    ids: list[str] | None = None


@router.post("/orphans/cleanup", summary="清理孤儿模型（先备份再删，管理员）")
async def orphan_cleanup(admin: AdminUser, session: SessionDep, body: OrphanCleanupIn | None = None) -> dict:
    # 执行前在服务端重新算一遍：预览之后可能有人刚把模型选进了项目
    plan = await model_cleanup.orphan_plan(session, env_fallback=_env_fallback())
    allowed = set(plan["delete_ids"])
    if body is not None and body.ids is not None:
        allowed &= set(body.ids)
    doomed = [r for r in plan["_rows"] if r.id in allowed]
    try:
        done = await model_cleanup.delete_with_backup(
            session, doomed, reason="orphan_cleanup",
            extra={"missing_providers": plan["missing_providers"]},
        )
    except OSError as exc:
        logger.warning("清理孤儿模型前备份失败：%s", exc)
        raise HTTPException(status.HTTP_500_INTERNAL_SERVER_ERROR, BACKUP_FAILED.format(err=exc)) from exc
    kept = [i for i in plan["items"] if i["id"] not in allowed]
    return {
        "ok": True,
        "deleted": done["deleted"],
        "backup_file": done["backup_file"],
        "kept": [{"id": i["id"], "name": i["name"], "keep_reason": i["keep_reason"] or "这次没选"} for i in kept],
    }
