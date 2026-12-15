"""ComfyUI 实例、工作流和桌面代理接口。"""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
import logging
import os
import time
from pathlib import Path

from fastapi import APIRouter, File, Form, HTTPException, UploadFile, status
from pydantic import BaseModel, Field
from sqlalchemy import and_, func, or_, select
from sqlalchemy.exc import IntegrityError

from app.deps import CurrentUser, SessionDep
from app.models import (
    Asset,
    CloudAccountKey,
    ComfyInstance,
    ComfyJob,
    ComfyWorkflow,
    ProjectClip,
    TaskRun,
)
from app.models.task import ACTIVE_STATUSES
from app.schemas import (
    ComfyAgentClaimIn,
    ComfyAgentFailIn,
    ComfyAgentHeartbeatIn,
    ComfyInstanceIn,
    ComfyWorkflowImportIn,
    ComfyWorkflowIn,
    ComfyWorkflowPatch,
)
from app.services import chenyu_cloud, cloud_providers, storage
from app.services.cloud_providers import CloudError, CloudProvider
from app.services.comfyui import (
    detect_fields,
    detect_output_type,
    discover_saved_workflows,
    fetch_saved_workflow,
    instance_is_stale,
    normalize_workflow,
    is_openjutsu_workflow,
    is_h3_video_workflow,
    probe_instance,
)

router = APIRouter(prefix="/comfy", tags=["ComfyUI"])
logger = logging.getLogger(__name__)

# 设置页可以固定的工作流参数及取值范围（11-24：U24 采样步数改成可配，8 → 6）
FIXED_VALUE_LIMITS: dict[str, tuple[int, int]] = {"steps": (1, 50)}


def _instance_out(row: ComfyInstance) -> dict:
    status = "offline" if instance_is_stale(row) else row.status
    return {
        "id": row.id,
        "name": row.name,
        "scope": row.scope,
        "base_url": row.base_url,
        "enabled": row.enabled,
        "status": status,
        "queue_length": row.queue_length,
        "tags": row.tags or [],
        "agent_id": row.agent_id,
        "last_seen_at": row.last_seen_at.isoformat() if row.last_seen_at else None,
        # 晨羽智云：只告诉前端「是不是晨羽智云云机」「Key 填没填」，Key 本身永远不回
        "chenyu": row.scope == "remote" and chenyu_cloud.is_chenyu_url(row.base_url),
        "chenyu_key_set": bool(getattr(row, "chenyu_api_key_enc", None)),
        # 打磨 8：通用的云平台字段（手填地址、没开放接口的平台都是 None）
        "cloud_provider": (_row_provider(row).key if _row_provider(row) else None),
        "cloud_instance_id": getattr(row, "cloud_instance_id", None),
    }


def _workflow_out(row: ComfyWorkflow) -> dict:
    return {
        "id": row.id,
        "project_id": row.project_id,
        "name": row.name,
        "workflow_json": row.workflow_json or {},
        "field_map": row.field_map or {},
        "detected_fields": detect_fields(row.workflow_json or {}),
        "output_node_id": row.output_node_id,
        "output_type": row.output_type,
        "prompt_profile": "h3" if is_h3_video_workflow(row.workflow_json or {}) else None,
        "operation": "character_swap" if is_openjutsu_workflow(row.workflow_json or {}) else None,
        "enabled": row.enabled,
    }


async def _own_instance(session, user, instance_id: str) -> ComfyInstance:
    row = await session.get(ComfyInstance, instance_id)
    if row is None or row.user_id != user.id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "ComfyUI 实例不存在")
    return row


@router.get("/instances", summary="ComfyUI 实例列表")
async def list_instances(user: CurrentUser, session: SessionDep) -> dict:
    rows = (
        await session.execute(
            select(ComfyInstance)
            .where(ComfyInstance.user_id == user.id)
            .order_by(ComfyInstance.created_at.asc())
        )
    ).scalars().all()
    for row in rows:  # 打磨 8：老数据补上云平台 / 实例 id（只看地址，不连平台）
        _backfill_cloud(row)
    return {"items": [_instance_out(row) for row in rows]}


@router.post("/instances", summary="添加 ComfyUI 实例")
async def create_instance(
    body: ComfyInstanceIn, user: CurrentUser, session: SessionDep
) -> dict:
    row = ComfyInstance(user_id=user.id, **body.model_dump())
    _backfill_cloud(row)
    if row.scope == "remote":
        online, queue_length, _detail = await probe_instance(row.base_url)
        row.status = "online" if online else "offline"
        row.queue_length = queue_length
        if online:
            row.last_seen_at = datetime.now(timezone.utc)
    session.add(row)
    await session.flush()
    return {"instance": _instance_out(row)}


@router.patch("/instances/{instance_id}", summary="修改 ComfyUI 实例")
async def patch_instance(
    instance_id: str,
    body: ComfyInstanceIn,
    user: CurrentUser,
    session: SessionDep,
) -> dict:
    row = await _own_instance(session, user, instance_id)
    for key, value in body.model_dump().items():
        setattr(row, key, value)
    _sync_cloud_on_address(row)
    if row.scope == "remote":
        online, queue_length, _detail = await probe_instance(row.base_url)
        row.status = "online" if online else "offline"
        row.queue_length = queue_length
        row.last_seen_at = datetime.now(timezone.utc) if online else None
    await session.flush()
    return {"instance": _instance_out(row)}


@router.delete("/instances/{instance_id}", summary="删除 ComfyUI 实例")
async def delete_instance(
    instance_id: str, user: CurrentUser, session: SessionDep
) -> dict:
    row = await _own_instance(session, user, instance_id)
    await session.delete(row)
    return {"ok": True}


@router.post("/instances/{instance_id}/test", summary="测试 ComfyUI 实例")
async def test_instance(
    instance_id: str,
    user: CurrentUser,
    session: SessionDep,
) -> dict:
    row = await _own_instance(session, user, instance_id)
    if row.scope == "remote":
        online, queue_length, detail = await probe_instance(row.base_url)
        row.status = "online" if online else "offline"
        row.queue_length = queue_length
        row.last_seen_at = datetime.now(timezone.utc) if online else None
    else:
        online = row.status == "online" and not instance_is_stale(row)
        if not online:
            row.status = "offline"
        detail = {
            "error": ""
            if online
            else "桌面端会在登录后自动检测本机或局域网 ComfyUI"
        }
        queue_length = row.queue_length
    await session.flush()
    return {
        "ok": online,
        "instance": _instance_out(row),
        "queue_length": queue_length,
        **detail,
    }


# ------------------------------------------------------------ 云平台云机
# 打磨 7：晨羽智云开关机；打磨 8：账号级 Key、从平台添加、地址自动更新、通用的云平台适配（services/cloud_providers.py）。
# 手填地址的机器照常可用：没有 cloud_provider 的机器只是不能在这里开关机，去平台控制台手动开关即可。


class ChenyuKeyIn(BaseModel):
    api_key: str = Field(default="", max_length=512)


CloudKeyIn = ChenyuKeyIn


class CloudAddIn(BaseModel):
    base_url: str = Field(default="", max_length=1024)
    name: str = Field(default="", max_length=128)


def _cloud_http(exc) -> HTTPException:
    # 用 400 而不是 502：前端会把 502 当「后端挂了」自动重试并换掉文案
    return HTTPException(status.HTTP_400_BAD_REQUEST, exc.message)


_chenyu_http = _cloud_http


def _provider_or_404(name: str) -> CloudProvider:
    provider = cloud_providers.get_provider(name)
    if provider is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "不支持这个云平台")
    return provider


def _row_provider(row: ComfyInstance) -> CloudProvider | None:
    if row.scope != "remote":
        return None
    provider = cloud_providers.get_provider(getattr(row, "cloud_provider", None))
    if provider is not None:
        return provider
    return cloud_providers.provider_for_url(row.base_url)


def _backfill_cloud(row: ComfyInstance) -> bool:
    """老数据：地址是某家云平台的，补上 cloud_provider / cloud_instance_id（按地址推，推不出就先空着）。"""
    provider = _row_provider(row)
    if provider is None:
        return False
    changed = False
    if not row.cloud_provider:
        row.cloud_provider = provider.key
        changed = True
    if not row.cloud_instance_id:
        derived = provider.derive_instance_id(row.base_url)
        if derived:
            row.cloud_instance_id = derived
            changed = True
    return changed


def _sync_cloud_on_address(row: ComfyInstance) -> None:
    """手动改地址后：换到别家 / 普通地址就清掉云平台信息；同一家换了实例就换 id。"""
    provider = cloud_providers.get_provider(row.cloud_provider)
    if provider is not None and (row.scope != "remote" or not provider.matches_url(row.base_url)):
        row.cloud_provider = None
        row.cloud_instance_id = None
    elif provider is not None:
        derived = provider.derive_instance_id(row.base_url)
        if derived and derived != row.cloud_instance_id:
            row.cloud_instance_id = derived
    _backfill_cloud(row)


async def _account_key_row(session, user_id: str, provider: str, *, migrate: bool = True) -> CloudAccountKey | None:
    """账号级 Key。还没有、且是晨羽智云时，把这个用户第一份实例级 Key 迁移过来（实例上的列保留不删）。

    api_key_enc 为空串 = 用户主动清除过，不再迁移，也不再用实例级 Key 兜底。
    """
    row = (
        await session.execute(
            select(CloudAccountKey).where(
                CloudAccountKey.user_id == user_id, CloudAccountKey.provider == provider
            )
        )
    ).scalars().first()
    if row is not None or not migrate or provider != "chenyu":
        return row
    legacy = (
        await session.execute(
            select(ComfyInstance)
            .where(ComfyInstance.user_id == user_id, ComfyInstance.chenyu_api_key_enc.is_not(None))
            .order_by(ComfyInstance.created_at.asc())
        )
    ).scalars().first()
    if legacy is None or not legacy.chenyu_api_key_enc:
        return None
    row = CloudAccountKey(user_id=user_id, provider=provider, api_key_enc=legacy.chenyu_api_key_enc)
    try:
        # 打开设置时几个请求同时来，都会走到这里迁移：放进保存点，撞了唯一约束就用别人刚建好的那份
        async with session.begin_nested():
            session.add(row)
            await session.flush()
    except IntegrityError:
        return await _account_key_row(session, user_id, provider, migrate=False)
    logger.info("晨羽智云 Key：实例 %s 上的 Key 已迁移成账号 Key（用户 %s）", legacy.id, user_id)
    return row


async def _api_key(session, user, provider: CloudProvider, row: ComfyInstance | None = None) -> str:
    """解密后的 Key（只在内存里用）：优先账号 Key；账号从没填过时用这台机器上的老 Key 兜底。"""
    acct = await _account_key_row(session, user.id, provider.key)
    enc = acct.api_key_enc if acct is not None else None
    if acct is None and row is not None and provider.key == "chenyu":
        enc = row.chenyu_api_key_enc
    if not enc:
        raise HTTPException(
            status.HTTP_400_BAD_REQUEST,
            f"还没填{provider.label} API Key（在 ComfyUI 设置顶部「{provider.label}账号」里填）",
        )
    try:
        return provider.decrypt_key(enc)
    except CloudError as exc:
        raise _cloud_http(exc) from exc


async def _cloud_ctx(session, user, instance_id: str) -> tuple[ComfyInstance, CloudProvider, str]:
    row = await _own_instance(session, user, instance_id)
    provider = _row_provider(row)
    if provider is None:
        raise HTTPException(
            status.HTTP_400_BAD_REQUEST,
            "这台机器不是晨羽智云等云平台托管的云机，不能在这里开关机；需要的话去云平台控制台手动开关机",
        )
    _backfill_cloud(row)
    return row, provider, await _api_key(session, user, provider, row)


async def _find_cloud_item(provider: CloudProvider, api_key: str, row: ComfyInstance) -> dict:
    item = provider.match(await provider.list_instances(api_key), row.cloud_instance_id, row.base_url)
    if item is None:
        raise CloudError(
            f"在这个 {provider.label} API Key 名下没找到这台云机：确认 Key 是同一个账号的，或者云机地址填对了",
            kind="not_found",
        )
    return item


def _sync_address(provider: CloudProvider, row: ComfyInstance, item: dict) -> dict | None:
    """平台给的 ComfyUI 地址和库里不一样就自动换上，返回 {old, new}；没变返回 None。"""
    instance_uuid = provider.instance_id(item)
    if instance_uuid and row.cloud_instance_id != instance_uuid:
        row.cloud_instance_id = instance_uuid
    if not row.cloud_provider:
        row.cloud_provider = provider.key
    new = provider.comfy_url(item)
    old = (row.base_url or "").rstrip("/")
    if not new or new == old:
        return None
    row.base_url = new
    row.status = "offline"
    logger.warning("云机地址变了，已自动更新：实例 %s（%s）%s → %s", row.id, provider.label, old, new)
    return {"old": old, "new": new}


async def _running_comfy_tasks(session, user_id: str, instance_id: str) -> int:
    """当前账号还在排队 / 在跑的 ComfyUI 任务数（关机前提醒会中断）。查不到按 0。"""
    try:
        tasks = (
            await session.execute(
                select(func.count()).select_from(TaskRun).where(
                    TaskRun.user_id == user_id,
                    TaskRun.domain == "comfyui",
                    TaskRun.status.in_(("queued", "pending", "running")),
                )
            )
        ).scalar_one()
        jobs = (
            await session.execute(
                select(func.count()).select_from(ComfyJob).where(
                    ComfyJob.user_id == user_id,
                    ComfyJob.instance_id == instance_id,
                    ComfyJob.status.in_(("queued", "running")),
                )
            )
        ).scalar_one()
        return max(int(tasks or 0), int(jobs or 0))
    except Exception:  # noqa: BLE001 - 只是提醒用，查不到不影响开关机
        return 0


# ---- 打磨 12：状态查询降级 + 空闲自动关机记录 + 最近出片时间（都只在本进程内存里，后端重启就清空）
# 单台状态接口偶发「晨羽智云接口超时」：查询本身已自动重试一次；还是不行时，15 分钟内查到过就先回上次的状态
# （stale=true + 一句人话），不让界面报红。开关机这类操作不走降级。
STALE_VIEW_SECONDS = 15 * 60
_LAST_VIEW: dict[str, tuple[float, dict]] = {}  # ShotFilm 机器 id → (查到的时间, safe_view)
# 空闲自动关机：平台列表不回这一项，只能记「ShotFilm 自己设成功过」。key = (user_id, 云平台实例 id)
_IDLE_SET: dict[tuple[str, str], tuple[int, float]] = {}


def _remember_idle(user_id: str, cloud_id: str | None, minutes: int) -> None:
    if cloud_id:
        _IDLE_SET[(user_id, cloud_id.lower())] = (int(minutes), time.time())


def _idle_info(user_id: str, cloud_id: str | None) -> dict | None:
    hit = _IDLE_SET.get((user_id, (cloud_id or "").lower())) if cloud_id else None
    if hit is None:
        return None
    minutes, at = hit
    return {"minutes": minutes, "set_at": datetime.fromtimestamp(at, timezone.utc).isoformat(), "by": "shotfilm"}


def _iso(value) -> str | None:
    if not isinstance(value, datetime):
        return None
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.isoformat()


async def _comfy_activity(session, user_id: str, instance_id: str) -> dict:
    """这台机器最近的出片情况：busy = 有交到这台上、还没结束的；last_active_at = 最近一次在这台上结束的时间。
    界面据此估「空闲多久后自动关机」（平台按显卡空闲计时，这里只是估算）。查不到就都给空，不影响别的。"""
    out: dict = {"busy": 0, "last_active_at": None}
    try:
        rows = (
            await session.execute(
                select(TaskRun.status, TaskRun.result, TaskRun.finished_at, TaskRun.updated_at)
                .where(TaskRun.user_id == user_id, TaskRun.domain == "comfyui")
                .order_by(TaskRun.created_at.desc())
                .limit(80)
            )
        ).all()
    except Exception:  # noqa: BLE001 - 只是显示用
        return out
    latest: datetime | None = None
    for status_value, result, finished_at, updated_at in rows:
        rid = (result or {}).get("instance_id") if isinstance(result, dict) else None
        if rid != instance_id:
            continue
        if status_value in ("queued", "pending", "running"):
            out["busy"] += 1
            continue
        when = finished_at or updated_at
        if isinstance(when, datetime):
            if when.tzinfo is None:
                when = when.replace(tzinfo=timezone.utc)
            if latest is None or when > latest:
                latest = when
    out["last_active_at"] = _iso(latest)
    return out


async def _cloud_out(
    session, user, row: ComfyInstance, item: dict | None, provider: CloudProvider | None = None,
    changed: dict | None = None, *, view: dict | None = None,
) -> dict:
    provider = provider or _row_provider(row) or cloud_providers.get_provider("chenyu")
    await session.flush()
    cloud = view if view is not None else provider.safe_view(item or {})
    if view is None and item is not None:
        _LAST_VIEW[row.id] = (time.time(), cloud)
    out = {
        "ok": True,
        "provider": provider.key,
        "cloud": cloud,
        "running_tasks": await _running_comfy_tasks(session, user.id, row.id),
        "instance": _instance_out(row),
        # 打磨 12：空闲自动关机（只知道 ShotFilm 自己设过的；None = 不确定）和这台最近的出片时间
        "idle_close": _idle_info(user.id, row.cloud_instance_id or cloud.get("instance_uuid")),
        "activity": await _comfy_activity(session, user.id, row.id),
        "checked_at": datetime.now(timezone.utc).isoformat(),
    }
    if changed:
        out["address_changed"] = changed
    return out


# ---- 打磨 13：开机 / 关机 / 新建防连点（都只在本进程内存里）
# 开机按钮手快点两下、或两个标签页同时点：以前两次请求都看到「已关机」，各发一次开机指令，平台第二次常回
# 「状态不对」，界面就报「开机没成功」，用户以为没开再点……。现在同一台机器的开机 / 关机请求排队，
# 开机指令发出后 STARTUP_DEDUP_SECONDS 秒内再点：平台还没显示「已关机」（开机中）、或者刚发出不到
# STARTUP_SURE_SECONDS 秒（平台状态可能还没变）→ 不再发，回「开机指令刚发过，正在开机」。
STARTUP_DEDUP_SECONDS = 180
STARTUP_SURE_SECONDS = 20
_STARTUP_SENT: dict[str, float] = {}  # ShotFilm 机器 id → 开机指令发出的时间
_OP_LOCKS: dict[str, tuple[object, asyncio.Lock]] = {}


def _op_lock(key: str) -> asyncio.Lock:
    """同一台机器 / 同一个账号的云平台操作用同一把锁（按事件循环区分，测试里每个用例一个新循环）。"""
    loop = asyncio.get_running_loop()
    hit = _OP_LOCKS.get(key)
    if hit is None or hit[0] is not loop:
        if len(_OP_LOCKS) > 500:
            _OP_LOCKS.clear()
        hit = (loop, asyncio.Lock())
        _OP_LOCKS[key] = hit
    return hit[1]


def startup_recently_sent(sent_at: float | None, view: dict, now: float | None = None) -> float | None:
    """开机指令是不是刚发过、这次不该再发：返回距上次发出的秒数，不用拦就返回 None。纯函数（测试直接调）。"""
    if not sent_at:
        return None
    ago = (time.time() if now is None else now) - sent_at
    if ago < 0 or ago > STARTUP_DEDUP_SECONDS:
        return None
    if ago < STARTUP_SURE_SECONDS or not view.get("stopped"):
        return ago
    return None  # 发出去一会儿了、平台却还显示「已关机」：多半是没开成，让用户再开一次


async def _try_idle_close(user, provider: CloudProvider, api_key: str, item: dict) -> dict:
    """开机后顺手设「空闲 30 分钟自动关机、不销毁」（不花钱）。设不上不影响开机，只把原因带回去。"""
    cid = provider.instance_id(item)
    try:
        await provider.set_idle_close(api_key, cid, IDLE_CLOSE_MINUTES)
    except CloudError as exc:
        logger.warning("云机 %s 开机后设空闲关机没成功：%s", cid, exc.message)
        return {"ok": False, "minutes": IDLE_CLOSE_MINUTES, "error": exc.message}
    _remember_idle(user.id, cid, IDLE_CLOSE_MINUTES)
    return {"ok": True, "minutes": IDLE_CLOSE_MINUTES, "error": ""}


@router.post("/instances/{instance_id}/chenyu-key", summary="（旧）给单台云机存晨羽智云 API Key")
async def set_chenyu_key(
    instance_id: str, body: ChenyuKeyIn, user: CurrentUser, session: SessionDep
) -> dict:
    """打磨 7 的老接口，保留兼容；新前端改用账号级 PUT /comfy/cloud/{provider}/key。"""
    row = await _own_instance(session, user, instance_id)
    if row.scope != "remote" or not chenyu_cloud.is_chenyu_url(row.base_url):
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "只有晨羽智云云机（地址是 *.chenyu.cn）才需要填这个 Key")
    raw = (body.api_key or "").strip()
    row.chenyu_api_key_enc = chenyu_cloud.encrypt_key(raw) if raw else None
    await session.flush()
    return {"instance": _instance_out(row)}


@router.get("/instances/{instance_id}/chenyu", summary="云机真实状态（晨羽智云等）")
async def chenyu_status(instance_id: str, user: CurrentUser, session: SessionDep) -> dict:
    row, provider, api_key = await _cloud_ctx(session, user, instance_id)
    try:
        item = await _find_cloud_item(provider, api_key, row)
    except CloudError as exc:
        cached = _LAST_VIEW.get(row.id)
        age = time.time() - cached[0] if cached else None
        if exc.kind == "network" and cached is not None and age is not None and age <= STALE_VIEW_SECONDS:
            # 打磨 12：平台这会儿慢，先给上次查到的状态，不让界面报错
            logger.info("云机状态查询失败（%s），先回 %.0f 秒前的状态：机器 %s", exc.message, age, row.id)
            out = await _cloud_out(session, user, row, None, provider, view=cached[1])
            minutes = max(1, round(age / 60))
            out.update(stale=True, stale_seconds=round(age), notice=f"{provider.label}这会儿响应慢，下面是约 {minutes} 分钟前查到的状态，过一会儿点「刷新」再看")
            return out
        raise _cloud_http(exc) from exc
    changed = _sync_address(provider, row, item)
    return await _cloud_out(session, user, row, item, provider, changed)


@router.post("/instances/{instance_id}/chenyu/startup", summary="云机开机（会计费）")
async def chenyu_startup(instance_id: str, user: CurrentUser, session: SessionDep) -> dict:
    row, provider, api_key = await _cloud_ctx(session, user, instance_id)
    async with _op_lock(f"power:{row.id}"):  # p13：同一台机器的开 / 关机请求排队，连点两下只发一次
        return await _chenyu_startup_locked(row, provider, api_key, user, session)


async def _chenyu_startup_locked(row, provider: CloudProvider, api_key: str, user, session) -> dict:
    try:
        item = await _find_cloud_item(provider, api_key, row)
        view = provider.safe_view(item)
        if view.get("running"):
            changed = _sync_address(provider, row, item)
            out = {**(await _cloud_out(session, user, row, item, provider, changed)), "noop": True}
            if out.get("idle_close") is None:
                # p13：已经在运行、但 ShotFilm 没确认设过「空闲 30 分钟自动关机」（比如后端重启过、或是在平台上开的机）：
                # 点「开机」时顺手补设一次（不花钱，设不上不影响）
                out["idle_close_result"] = await _try_idle_close(user, provider, api_key, item)
                out["idle_close"] = _idle_info(user.id, row.cloud_instance_id or provider.instance_id(item))
            return out
        if provider.is_stopping(view):
            raise CloudError("云机正在关机，等它关完（状态变成「已关机」）再开机")
        ago = startup_recently_sent(_STARTUP_SENT.get(row.id), view)
        if ago is not None:
            logger.info("开机指令 %.0f 秒前刚发过，这次不再发：机器 %s（平台状态 %s）", ago, row.id, view.get("status_text"))
            out = {**(await _cloud_out(session, user, row, item, provider)), "noop": True}
            out["notice"] = (f"开机指令 {max(1, round(ago))} 秒前已经发过了，平台正在开机（一般 1–3 分钟），"
                             "不用再点；状态会自动刷新")
            return out
        await provider.startup(api_key, item)
    except CloudError as exc:
        raise _cloud_http(exc) from exc
    _STARTUP_SENT[row.id] = time.time()
    logger.info("云机开机指令已发：机器 %s（%s）", row.id, provider.label)
    # 打磨 12：开机指令已经发出去了，后面两步失败都不能报「开机失败」（用户会再点一次）
    idle = await _try_idle_close(user, provider, api_key, item)
    notice = ""
    try:
        item = await _find_cloud_item(provider, api_key, row)
    except CloudError as exc:
        logger.info("开机指令已发，但马上查状态没成功（%s）：机器 %s", exc.message, row.id)
        notice = "开机指令已发出，正在等平台开机（刚才查状态没成功，稍后会自动再查）"
    changed = _sync_address(provider, row, item)
    # 查状态失败时 item 还是开机前的旧数据：照样回给前端，但不记成「最近一次查到的状态」
    out = await _cloud_out(session, user, row, item, provider, changed, view=provider.safe_view(item) if notice else None)
    out["idle_close_result"] = idle
    if notice:
        out["notice"] = notice
    return out


@router.post("/instances/{instance_id}/chenyu/shutdown", summary="云机关机")
async def chenyu_shutdown(instance_id: str, user: CurrentUser, session: SessionDep) -> dict:
    row, provider, api_key = await _cloud_ctx(session, user, instance_id)
    async with _op_lock(f"power:{row.id}"):  # p13：和开机同一把锁，连点 / 开着开着点关机都排队
        return await _chenyu_shutdown_locked(row, provider, api_key, user, session)


async def _chenyu_shutdown_locked(row, provider: CloudProvider, api_key: str, user, session) -> dict:
    try:
        item = await _find_cloud_item(provider, api_key, row)
        view = provider.safe_view(item)
        if view.get("stopped") or provider.is_stopping(view):
            return {**(await _cloud_out(session, user, row, item, provider)), "noop": True}
        await provider.shutdown(api_key, item)
    except CloudError as exc:
        raise _cloud_http(exc) from exc
    _STARTUP_SENT.pop(row.id, None)  # 关过机了，下次开机不算「刚发过」
    logger.info("云机关机指令已发：机器 %s（%s）", row.id, provider.label)
    # 打磨 12：关机指令已发，马上查状态失败也不报「关机失败」
    try:
        item = await _find_cloud_item(provider, api_key, row)
    except CloudError as exc:
        logger.info("关机指令已发，但马上查状态没成功（%s）：机器 %s", exc.message, row.id)
        out = await _cloud_out(session, user, row, item, provider, view=provider.safe_view(item))
        out["notice"] = "关机指令已发出，正在等平台关机（刚才查状态没成功，稍后会自动再查）"
        return out
    return await _cloud_out(session, user, row, item, provider)


# ---- 账号级 Key 与「从云平台添加」（打磨 8，按 provider 走）


@router.get("/cloud/providers", summary="支持的云平台和账号 Key 填没填")
async def cloud_provider_list(user: CurrentUser, session: SessionDep) -> dict:
    items = []
    for provider in cloud_providers.PROVIDERS.values():
        acct = await _account_key_row(session, user.id, provider.key)
        items.append({
            "provider": provider.key,
            "label": provider.label,
            "key_hint": provider.key_hint,
            "key_set": bool(acct is not None and acct.api_key_enc),
        })
    return {"items": items}


@router.put("/cloud/{provider}/key", summary="保存账号级云平台 API Key（空 = 清除）")
async def set_cloud_key(provider: str, body: CloudKeyIn, user: CurrentUser, session: SessionDep) -> dict:
    plat = _provider_or_404(provider)
    raw = (body.api_key or "").strip()
    acct = await _account_key_row(session, user.id, plat.key, migrate=False)
    enc = plat.encrypt_key(raw) if raw else ""
    if acct is None:
        try:
            async with session.begin_nested():
                session.add(CloudAccountKey(user_id=user.id, provider=plat.key, api_key_enc=enc))
                await session.flush()
        except IntegrityError:
            # 同时有别的请求刚迁移 / 建好了这一份：改它
            acct = await _account_key_row(session, user.id, plat.key, migrate=False)
            if acct is not None:
                acct.api_key_enc = enc
    else:
        acct.api_key_enc = enc
    await session.flush()
    return {"provider": plat.key, "key_set": bool(raw)}


@router.delete("/cloud/{provider}/key", summary="清除账号级云平台 API Key")
async def clear_cloud_key(provider: str, user: CurrentUser, session: SessionDep) -> dict:
    return await set_cloud_key(provider, CloudKeyIn(api_key=""), user, session)


async def _user_cloud_rows(session, user_id: str, provider: CloudProvider) -> dict[str, ComfyInstance]:
    rows = (
        await session.execute(
            select(ComfyInstance).where(ComfyInstance.user_id == user_id).order_by(ComfyInstance.created_at.asc())
        )
    ).scalars().all()
    out: dict[str, ComfyInstance] = {}
    for row in rows:
        _backfill_cloud(row)
        if row.cloud_provider == provider.key and row.cloud_instance_id:
            out.setdefault(row.cloud_instance_id.lower(), row)
    return out


@router.get("/cloud/{provider}/instances", summary="列出云平台账号下的云机（只有安全字段）")
async def cloud_instance_list(provider: str, user: CurrentUser, session: SessionDep) -> dict:
    plat = _provider_or_404(provider)
    api_key = await _api_key(session, user, plat)
    try:
        items = await plat.list_instances(api_key)
    except CloudError as exc:
        raise _cloud_http(exc) from exc
    added = await _user_cloud_rows(session, user.id, plat)
    out = []
    for item in items:
        view = plat.list_view(item)
        row = added.get(view["instance_id"])
        view["added_instance_id"] = row.id if row else None
        out.append(view)
    return {"provider": plat.key, "label": plat.label, "items": out}


async def _upsert_cloud_row(
    session, user, plat: CloudProvider, item: dict, cid: str, url: str, name: str = ""
) -> tuple[ComfyInstance, bool, bool]:
    """把平台上的一台加进 ShotFilm：同一个云平台实例 id 只加一次（再加就是更新地址）。运行中顺手测一下 ComfyUI。

    返回 (row, created, address_changed)。打磨 9 从 cloud_instance_add 里抽出来，多开云机也用它。
    """
    view = plat.safe_view(item)
    existing = (await _user_cloud_rows(session, user.id, plat)).get(cid)
    changed = False
    if existing is not None:
        row = existing
        changed = (row.base_url or "").rstrip("/") != url
        if changed:
            logger.warning("从%s重新添加：实例 %s 地址 %s → %s", plat.label, row.id, row.base_url, url)
        row.base_url = url
        row.scope = "remote"
        row.cloud_instance_id = cid
    else:
        name = (name or "").strip() or view.get("title") or f"{plat.label}云机"
        row = ComfyInstance(
            user_id=user.id, name=name[:128], scope="remote", base_url=url, enabled=True, tags=[],
            status="offline", cloud_provider=plat.key, cloud_instance_id=cid,
        )
        session.add(row)
    if view.get("running"):
        online, queue_length, _detail = await probe_instance(row.base_url)
        row.status = "online" if online else "offline"
        row.queue_length = queue_length
        if online:
            row.last_seen_at = datetime.now(timezone.utc)
    await session.flush()
    return row, existing is None, changed


@router.post("/cloud/{provider}/instances/{cloud_id}/add", summary="把云平台上的一台云机加进 ShotFilm")
async def cloud_instance_add(
    provider: str, cloud_id: str, body: CloudAddIn, user: CurrentUser, session: SessionDep
) -> dict:
    plat = _provider_or_404(provider)
    api_key = await _api_key(session, user, plat)
    try:
        items = await plat.list_instances(api_key)
    except CloudError as exc:
        raise _cloud_http(exc) from exc
    cid = (cloud_id or "").strip().lower()
    item = next((i for i in items if plat.instance_id(i) == cid), None)
    if item is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, f"在这个 {plat.label} 账号下没找到这台云机")
    picked = plat.comfy_url(item)
    entries = plat.http_entries(item)
    want = (body.base_url or "").strip().rstrip("/")
    if want:
        allowed = {e["url"] for e in entries} | ({picked} if picked else set())
        if want not in allowed:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, "只能选这台云机自己的网页地址")
        url = want
    elif picked:
        url = picked
    elif entries:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "这台云机没有标成 WebUI / ComfyUI 的地址，请从列表里选一个 ComfyUI 的网页地址")
    else:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "这台云机没有网页服务，不能当 ComfyUI 用（创建云机时要选带 ComfyUI 的镜像）")
    row, created, changed = await _upsert_cloud_row(session, user, plat, item, cid, url, body.name)
    return {"instance": _instance_out(row), "created": created, "address_changed": changed}


# ---- 打磨 14：一键关机（q1126k）：一次关掉账号下所有开着的云机
# 只关前端确认框里列出来的那几台（body.instance_ids），确认之后账号下又多出来的不碰。
# 逐台关、每台单独 try：一台失败不影响别的。已加进 ShotFilm 的机器和单台关机用同一把锁 power:{row.id}。

SHUTDOWN_ALL_MAX = 50


class CloudShutdownAllIn(BaseModel):
    instance_ids: list[str] = Field(default_factory=list)


def _is_open(plat: CloudProvider, view: dict) -> bool:
    """「开着的」= 运行中或正在开机：不是已关机、也不是正在关机。"""
    return not view.get("stopped") and not plat.is_stopping(view)


async def _rendering_by_machine(session, user_id: str) -> tuple[dict[str, list[dict]], int]:
    """进行中的 ComfyUI 出片任务，按 ShotFilm 机器 id 分组：{机器 id: [{task_id, clip_id, clip_label}]}。

    任务交给哪台机器，记在 TaskRun.result["instance_id"]（handlers/comfyui.py 提交时写的）。
    第二个返回值 = 还在排队、还没分到机器的任务数。查不到就当没在出（只是提醒用，不拦关机）。
    """
    by_machine: dict[str, list[dict]] = {}
    unassigned = 0
    try:
        rows = (
            await session.execute(
                select(TaskRun.id, TaskRun.payload, TaskRun.result)
                .where(
                    TaskRun.user_id == user_id,
                    TaskRun.domain == "comfyui",
                    TaskRun.status.in_(ACTIVE_STATUSES),
                )
                .order_by(TaskRun.created_at.asc())
                .limit(300)
            )
        ).all()
    except Exception:  # noqa: BLE001 - 只是提醒用
        logger.warning("一键关机：查进行中的出片任务失败，按「没在出片」处理", exc_info=True)
        return {}, 0
    clip_ids: set[str] = set()
    picked: list[tuple[str, str, str | None]] = []
    for task_id, payload, result in rows:
        result = result if isinstance(result, dict) else {}
        payload = payload if isinstance(payload, dict) else {}
        machine = result.get("instance_id")
        if not machine:
            unassigned += 1
            continue
        clip_id = payload.get("clip_id") if isinstance(payload.get("clip_id"), str) else None
        if clip_id:
            clip_ids.add(clip_id)
        picked.append((str(machine), str(task_id), clip_id))
    labels: dict[str, str] = {}
    if clip_ids:
        try:
            clip_rows = (
                await session.execute(
                    select(ProjectClip.id, ProjectClip.index, ProjectClip.title).where(ProjectClip.id.in_(clip_ids))
                )
            ).all()
            for cid, index, title in clip_rows:
                title = (title or "").strip()
                labels[cid] = f"{index}「{title}」" if title else f"{index}"
        except Exception:  # noqa: BLE001 - 拿不到片段名就只给任务 id
            logger.info("一键关机：查片段名失败，只显示任务 id", exc_info=True)
    for machine, task_id, clip_id in picked:
        by_machine.setdefault(machine, []).append(
            {"task_id": task_id, "clip_id": clip_id, "clip_label": labels.get(clip_id) if clip_id else None}
        )
    return by_machine, unassigned


@router.get("/cloud/{provider}/running", summary="一键关机前：账号下所有开着的云机（只查，不花钱）")
async def cloud_running_list(provider: str, user: CurrentUser, session: SessionDep) -> dict:
    plat = _provider_or_404(provider)
    api_key = await _api_key(session, user, plat)
    try:
        items = await plat.list_instances(api_key)
    except CloudError as exc:
        raise _cloud_http(exc) from exc
    added = await _user_cloud_rows(session, user.id, plat)
    busy, unassigned = await _rendering_by_machine(session, user.id)
    out = []
    for item in items:
        view = plat.list_view(item)
        if not _is_open(plat, plat.safe_view(item)):
            continue
        row = added.get(view["instance_id"])
        tasks = busy.get(row.id, []) if row is not None else []
        out.append({
            "instance_id": view["instance_id"],
            "title": view.get("title") or "",
            "gpu": view.get("gpu") or "",
            "status_code": view.get("status_code"),
            "status_text": view.get("status_text") or "",
            "running": bool(view.get("running")),
            "added_instance_id": row.id if row is not None else None,
            "added_name": row.name if row is not None else None,
            # yes = 正在出片；no = 没在出片；unknown = 没加进 ShotFilm，看不到它在做什么
            "rendering": ("yes" if tasks else "no") if row is not None else "unknown",
            "rendering_tasks": tasks,
        })
    return {
        "provider": plat.key,
        "label": plat.label,
        "items": out,
        "unassigned_tasks": unassigned,
        "checked_at": datetime.now(timezone.utc).isoformat(),
    }


async def _shutdown_one(plat: CloudProvider, api_key: str, cid: str, row: ComfyInstance | None) -> dict:
    """关一台：先重新查一次状态，已关 / 正在关算跳过。CloudError 原样抛给调用方记成失败。"""
    items = await plat.list_instances(api_key)
    item = next((i for i in items if plat.instance_id(i) == cid), None)
    if item is None:
        return {"result": "skipped", "reason": "账号下已经没有这台了（可能已在控制台删掉）", "title": ""}
    view = plat.safe_view(item)
    title = view.get("title") or ""
    if view.get("stopped"):
        return {"result": "skipped", "reason": "已经是关机状态", "title": title}
    if plat.is_stopping(view):
        return {"result": "skipped", "reason": "正在关机中，不用再关", "title": title}
    await plat.shutdown(api_key, item)
    if row is not None:
        _STARTUP_SENT.pop(row.id, None)  # 和单台关机一样：关过机了，下次开机不算「刚发过」
    return {"result": "ok", "reason": "", "title": title}


@router.post("/cloud/{provider}/shutdown-all", summary="一键关机：关掉确认框里列出的那几台云机（关机不花钱）")
async def cloud_shutdown_all(
    provider: str, body: CloudShutdownAllIn, user: CurrentUser, session: SessionDep
) -> dict:
    plat = _provider_or_404(provider)
    wanted = list(dict.fromkeys((i or "").strip().lower() for i in body.instance_ids if (i or "").strip()))
    if not wanted:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "没有要关的云机")
    if len(wanted) > SHUTDOWN_ALL_MAX:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, f"一次最多关 {SHUTDOWN_ALL_MAX} 台")
    api_key = await _api_key(session, user, plat)
    async with _op_lock(f"shutdown-all:{user.id}:{plat.key}"):  # 连点两下「全部关机」只跑一遍
        added = await _user_cloud_rows(session, user.id, plat)
        results: list[dict] = []
        for cid in wanted:
            row = added.get(cid)
            entry = {
                "instance_id": cid,
                "added_instance_id": row.id if row is not None else None,
                "name": (row.name if row is not None else "") or "",
            }
            try:
                if row is not None:
                    async with _op_lock(f"power:{row.id}"):  # 和单台开 / 关机同一把锁
                        one = await _shutdown_one(plat, api_key, cid, row)
                else:
                    one = await _shutdown_one(plat, api_key, cid, None)
            except CloudError as exc:
                one = {"result": "failed", "reason": exc.message, "title": ""}
            except Exception:  # noqa: BLE001 - 一台出意外不影响别的
                logger.exception("一键关机：云机 %s 关机时出了意外错误", cid)
                one = {"result": "failed", "reason": "关机没成功：出了意外错误（详见后端日志）", "title": ""}
            entry.update(one)
            if not entry["name"]:
                entry["name"] = one.get("title") or cid[:8]
            results.append(entry)
    ok = [r for r in results if r["result"] == "ok"]
    skipped = [r for r in results if r["result"] == "skipped"]
    failed = [r for r in results if r["result"] == "failed"]
    logger.info(
        "一键关机（%s）：用户 %s 发了关机指令 %d 台 %s；跳过 %d 台 %s；失败 %d 台 %s",
        plat.label, user.id,
        len(ok), [f"{r['name']}({r['instance_id']})" for r in ok],
        len(skipped), [f"{r['name']}({r['instance_id']}):{r['reason']}" for r in skipped],
        len(failed), [f"{r['name']}({r['instance_id']}):{r['reason']}" for r in failed],
    )
    return {
        "provider": plat.key,
        "results": results,
        "summary": {"ok": len(ok), "skipped": len(skipped), "failed": len(failed), "total": len(results)},
    }


# ---- 一键多开云机（打磨 9）：个人镜像、显卡单价、按镜像新建 N 台（1–3）、自动设空闲关机、跟踪到能出片
# 新建会计费：只在用户点了确认框后调用。每台建好立刻设「空闲 30 分钟关机、不销毁」，设不上要报告，不静默。

IDLE_CLOSE_MINUTES = 30
NO_IMAGE_NOTE = (
    "还没有可用的个人镜像：先在晨羽智云控制台把现在这台「存储为镜像」（可能另收存储费），"
    "不然新机器是空环境，没有你的模型和工作流"
)


class CloudCreateIn(BaseModel):
    image_id: str = Field(min_length=1, max_length=128)
    gpu_id: str = Field(min_length=1, max_length=128)
    count: int = Field(default=1, ge=1, le=chenyu_cloud.MAX_CREATE)


def _check_count(count: int) -> int:
    try:
        num = int(count)
    except (TypeError, ValueError):
        num = 0
    if not 1 <= num <= chenyu_cloud.MAX_CREATE:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, f"一次只能新建 1–{chenyu_cloud.MAX_CREATE} 台")
    return num


async def _images(plat: CloudProvider, api_key: str) -> list[dict]:
    return [v for v in (plat.image_view(i) for i in await plat.list_images(api_key)) if v.get("image_id")]


async def _gpus(plat: CloudProvider, api_key: str) -> list[dict]:
    return [v for v in (plat.gpu_view(i) for i in await plat.list_gpus(api_key)) if v.get("gpu_id")]


@router.get("/cloud/{provider}/images", summary="云平台账号下的个人镜像（只有安全字段）")
async def cloud_image_list(provider: str, user: CurrentUser, session: SessionDep) -> dict:
    plat = _provider_or_404(provider)
    api_key = await _api_key(session, user, plat)
    try:
        items = await _images(plat, api_key)
    except CloudError as exc:
        raise _cloud_http(exc) from exc
    can_create = any(i["ready"] for i in items)
    return {"provider": plat.key, "items": items, "can_create": can_create, "note": "" if can_create else NO_IMAGE_NOTE}


@router.get("/cloud/{provider}/gpus", summary="云平台的显卡型号和每小时单价")
async def cloud_gpu_list(provider: str, user: CurrentUser, session: SessionDep) -> dict:
    plat = _provider_or_404(provider)
    api_key = await _api_key(session, user, plat)
    try:
        items = await _gpus(plat, api_key)
    except CloudError as exc:
        raise _cloud_http(exc) from exc
    return {"provider": plat.key, "items": items}


async def _pick(plat: CloudProvider, api_key: str, image_id: str, gpu_id: str | None = None) -> tuple[dict | None, dict | None]:
    image = None
    if image_id is not None:
        images = await _images(plat, api_key)
        if not any(i["ready"] for i in images):
            raise HTTPException(status.HTTP_400_BAD_REQUEST, NO_IMAGE_NOTE)
        image = next((i for i in images if i["image_id"] == image_id), None)
        if image is None:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, "在这个账号下没找到这个镜像，刷新一下再选")
        if not image["ready"]:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, f"这个镜像{image['status_text']}，不能用来新建")
    gpu = None
    if gpu_id is not None:
        gpu = next((g for g in await _gpus(plat, api_key) if g["gpu_id"] == gpu_id), None)
        if gpu is None:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, "平台上没有这个显卡型号了，刷新一下再选")
    return image, gpu


@router.get("/cloud/{provider}/quote", summary="多开报价：每台每小时、N 台合计每小时（不花钱）")
async def cloud_quote(provider: str, user: CurrentUser, session: SessionDep, gpu_id: str = "", count: int = 1) -> dict:
    plat = _provider_or_404(provider)
    num = _check_count(count)
    api_key = await _api_key(session, user, plat)
    try:
        _image, gpu = await _pick(plat, api_key, None, gpu_id)
    except CloudError as exc:
        raise _cloud_http(exc) from exc
    return {"provider": plat.key, "gpu": gpu, **chenyu_cloud.quote(gpu["price_hour"], num)}


_STOP_KINDS = ("key", "balance", "no_stock", "config")


@router.post("/cloud/{provider}/create", summary="按个人镜像新建 1–3 台云机（会计费）")
async def cloud_create(provider: str, body: CloudCreateIn, user: CurrentUser, session: SessionDep) -> dict:
    plat = _provider_or_404(provider)
    count = _check_count(body.count)
    api_key = await _api_key(session, user, plat)
    # p13：新建要逐台调平台（几秒到十几秒），这期间又点了一次「新建」→ 直接拦下，免得多建（多计费）一倍
    lock = _op_lock(f"create:{user.id}:{plat.key}")
    if lock.locked():
        raise HTTPException(
            status.HTTP_409_CONFLICT,
            "上一次「新建云机」还在进行中，不用再点（再点会多建、多计费）。等它返回结果后，看看还缺几台再决定",
        )
    async with lock:
        return await _cloud_create_locked(plat, body, count, api_key, user)


async def _cloud_create_locked(plat: CloudProvider, body: CloudCreateIn, count: int, api_key: str, user) -> dict:
    try:
        image, gpu = await _pick(plat, api_key, body.image_id.strip(), body.gpu_id.strip())
    except CloudError as exc:
        raise _cloud_http(exc) from exc
    results: list[dict] = []
    stop_reason = ""
    for n in range(1, count + 1):
        entry = {
            "index": n, "ok": False, "instance_id": "", "title": "", "status_code": None, "status_text": "",
            "idle_close": False, "idle_close_minutes": IDLE_CLOSE_MINUTES, "idle_close_error": "", "error": "",
        }
        if stop_reason:
            entry["error"] = stop_reason
            results.append(entry)
            continue
        try:
            view = await plat.create_instance(api_key, image["image_id"], gpu["gpu_id"])
        except CloudError as exc:
            entry["error"] = exc.message
            logger.warning("多开云机：第 %s/%s 台没建成（%s，用户 %s）：%s", n, count, plat.label, user.id, exc.message)
            if exc.kind in _STOP_KINDS:
                stop_reason = f"第 {n} 台没建成，后面的就先不建了"
            results.append(entry)
            continue
        cid = view["instance_uuid"]
        entry.update(
            ok=True, instance_id=cid, title=view.get("title") or "",
            status_code=view.get("status_code"), status_text=view.get("status_text") or "",
        )
        logger.info("多开云机：第 %s/%s 台已提交（%s，实例 %s，用户 %s）", n, count, plat.label, cid, user.id)
        try:
            await plat.set_idle_close(api_key, cid, IDLE_CLOSE_MINUTES)
            entry["idle_close"] = True
            _remember_idle(user.id, cid, IDLE_CLOSE_MINUTES)
        except CloudError as exc:
            entry["idle_close_error"] = exc.message
            logger.warning("多开云机：实例 %s 空闲关机没设上：%s", cid, exc.message)
        results.append(entry)
    created = sum(1 for r in results if r["ok"])
    return {
        "provider": plat.key,
        "requested": count,
        "created": created,
        "failed": count - created,
        "idle_close_failed": sum(1 for r in results if r["ok"] and not r["idle_close"]),
        "image": {"image_id": image["image_id"], "title": image["title"]},
        "gpu": gpu,
        "quote": chenyu_cloud.quote(gpu["price_hour"], created),
        "items": results,
    }


async def _own_cloud_item(plat: CloudProvider, api_key: str, cloud_id: str) -> tuple[str, dict | None]:
    cid = (cloud_id or "").strip().lower()
    items = await plat.list_instances(api_key)
    return cid, next((i for i in items if plat.instance_id(i) == cid), None)


@router.post("/cloud/{provider}/instances/{cloud_id}/idle-close", summary="（重试）给云机设空闲 30 分钟关机、不销毁")
async def cloud_idle_close(provider: str, cloud_id: str, user: CurrentUser, session: SessionDep) -> dict:
    plat = _provider_or_404(provider)
    api_key = await _api_key(session, user, plat)
    try:
        cid, item = await _own_cloud_item(plat, api_key, cloud_id)
        if item is None:
            raise HTTPException(status.HTTP_404_NOT_FOUND, f"在这个 {plat.label} 账号下没找到这台云机")
        await plat.set_idle_close(api_key, cid, IDLE_CLOSE_MINUTES)
    except CloudError as exc:
        raise _cloud_http(exc) from exc
    _remember_idle(user.id, cid, IDLE_CLOSE_MINUTES)
    return {"ok": True, "instance_id": cid, "idle_close_minutes": IDLE_CLOSE_MINUTES}


@router.post("/cloud/{provider}/instances/{cloud_id}/track", summary="新建后跟踪：运行了就自动加进 ShotFilm 并测 ComfyUI")
async def cloud_instance_track(provider: str, cloud_id: str, user: CurrentUser, session: SessionDep) -> dict:
    plat = _provider_or_404(provider)
    api_key = await _api_key(session, user, plat)
    try:
        cid, item = await _own_cloud_item(plat, api_key, cloud_id)
    except CloudError as exc:
        raise _cloud_http(exc) from exc
    if item is None:  # 刚建好，平台列表可能还没刷出来
        return {"found": False, "instance_id": cid, "cloud": None, "instance": None, "comfy_ok": False, "note": "平台列表里还没看到这台，稍等"}
    view = plat.safe_view(item)
    out = {"found": True, "instance_id": cid, "cloud": view, "instance": None, "created": False, "comfy_ok": False, "note": ""}
    if not view.get("running"):
        return out
    url = plat.comfy_url(item)
    if not url:
        out["note"] = (
            "云机已运行，但平台没给标成 WebUI / ComfyUI 的地址（镜像里可能没开 ComfyUI 服务）；"
            "可以用「从晨羽智云添加」手动选地址"
        )
        return out
    name = f"{view.get('title') or plat.label + '云机'} · {cid[:6]}"
    row, created, _changed = await _upsert_cloud_row(session, user, plat, item, cid, url, name)
    out.update(instance=_instance_out(row), created=created, comfy_ok=row.status == "online")
    return out


@router.get("/workflows", summary="ComfyUI 工作流列表")
async def list_workflows(
    user: CurrentUser, session: SessionDep, project_id: str | None = None
) -> dict:
    stmt = select(ComfyWorkflow).where(ComfyWorkflow.user_id == user.id)
    if project_id:
        stmt = stmt.where(ComfyWorkflow.project_id == project_id)
    rows = (
        await session.execute(stmt.order_by(ComfyWorkflow.created_at.desc()))
    ).scalars().all()
    return {"items": [_workflow_out(row) for row in rows]}


@router.post("/workflows", summary="导入 ComfyUI API 工作流")
async def create_workflow(
    body: ComfyWorkflowIn, user: CurrentUser, session: SessionDep
) -> dict:
    try:
        workflow_json = normalize_workflow(body.workflow_json)
    except ValueError as exc:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, str(exc)) from exc
    detected = detect_fields(workflow_json)
    field_map = body.field_map or detected
    output_type = body.output_type or detect_output_type(workflow_json)
    row = ComfyWorkflow(
        user_id=user.id,
        project_id=body.project_id,
        name=body.name,
        workflow_json=workflow_json,
        field_map=field_map,
        output_node_id=body.output_node_id,
        output_type=output_type,
    )
    session.add(row)
    await session.flush()
    return {"workflow": _workflow_out(row), "auto_detected": not bool(body.field_map)}


@router.get("/workflows/discover", summary="扫描 ComfyUI 已保存工作流")
async def discover_workflows(
    instance_id: str,
    user: CurrentUser,
    session: SessionDep,
) -> dict:
    instance = await _own_instance(session, user, instance_id)
    try:
        items = await discover_saved_workflows(instance.base_url)
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(
            status.HTTP_502_BAD_GATEWAY,
            f"无法读取 ComfyUI 工作流目录：{str(exc)[:240]}",
        ) from exc
    return {"instance": _instance_out(instance), "items": items}


@router.post("/workflows/discover/import", summary="导入 ComfyUI 已保存工作流")
async def import_saved_workflow(
    body: ComfyWorkflowImportIn,
    user: CurrentUser,
    session: SessionDep,
) -> dict:
    instance = await _own_instance(session, user, body.instance_id)
    try:
        workflow_json, output_type = await fetch_saved_workflow(
            instance.base_url, body.path
        )
    except ValueError as exc:
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, str(exc)) from exc
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(
            status.HTTP_502_BAD_GATEWAY,
            f"无法读取 ComfyUI 工作流：{str(exc)[:240]}",
        ) from exc
    name = Path(body.path).stem[:128] or "ComfyUI 工作流"
    row = ComfyWorkflow(
        user_id=user.id,
        name=name,
        workflow_json=workflow_json,
        field_map=detect_fields(workflow_json),
        output_type=output_type,
    )
    session.add(row)
    await session.flush()
    return {"workflow": _workflow_out(row), "auto_detected": True}


@router.patch("/workflows/{workflow_id}", summary="修改 ComfyUI 工作流设置")
async def patch_workflow(
    workflow_id: str,
    body: ComfyWorkflowPatch,
    user: CurrentUser,
    session: SessionDep,
) -> dict:
    row = await session.get(ComfyWorkflow, workflow_id)
    if row is None or row.user_id != user.id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "ComfyUI 工作流不存在")
    field_map = dict(row.field_map or {})
    updates = body.model_dump(exclude_unset=True, exclude_none=True, exclude={"fixed_values"})
    if 'prompt_optimizer' in updates and not is_h3_video_workflow(row.workflow_json or {}):
        raise HTTPException(400, "提示词优化模式仅适用于 H3 视频工作流")
    field_map.update(updates)
    for key, value in (body.fixed_values or {}).items():
        if key not in FIXED_VALUE_LIMITS:
            raise HTTPException(400, f"不支持在这里固定参数「{key}」")
        spec = field_map.get(key)
        if not isinstance(spec, dict) or not spec.get("path"):
            raise HTTPException(400, "这个工作流没有映射采样步数，不能在这里改")
        spec = dict(spec)
        if value is None:
            spec.pop("value", None)
        else:
            low, high = FIXED_VALUE_LIMITS[key]
            if not low <= int(value) <= high:
                raise HTTPException(400, f"采样步数要在 {low}–{high} 之间")
            spec["value"] = int(value)
        field_map[key] = spec
    row.field_map = field_map
    await session.flush()
    return {"workflow": _workflow_out(row)}


@router.delete("/workflows/{workflow_id}", summary="删除 ComfyUI 工作流")
async def delete_workflow(
    workflow_id: str,
    user: CurrentUser,
    session: SessionDep,
) -> dict:
    row = await session.get(ComfyWorkflow, workflow_id)
    if row is None or row.user_id != user.id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "ComfyUI 工作流不存在")
    await session.delete(row)
    return {"ok": True}


@router.post("/agent/heartbeat", summary="桌面代理心跳")
async def agent_heartbeat(
    body: ComfyAgentHeartbeatIn, user: CurrentUser, session: SessionDep
) -> dict:
    now = datetime.now(timezone.utc)
    for item in body.instances:
        instance_id = str(item.get("id") or "")
        if not instance_id:
            continue
        row = await session.get(ComfyInstance, instance_id)
        if row is None or row.user_id != user.id:
            continue
        row.status = "online" if item.get("online", True) else "offline"
        row.queue_length = max(0, int(item.get("queue_length") or 0))
        row.agent_id = body.agent_id
        row.last_seen_at = now
    return {"ok": True, "server_time": now.isoformat()}


@router.post("/agent/claim", summary="桌面代理领取 ComfyUI 任务")
async def claim_job(
    body: ComfyAgentClaimIn, user: CurrentUser, session: SessionDep
) -> dict:
    now = datetime.now(timezone.utc)
    stmt = (
        select(ComfyJob)
        .where(
            ComfyJob.user_id == user.id,
            or_(
                ComfyJob.status == "queued",
                and_(
                    ComfyJob.status == "running",
                    ComfyJob.lease_expires_at.is_not(None),
                    ComfyJob.lease_expires_at < now,
                ),
            ),
        )
        .order_by(ComfyJob.created_at.asc())
        .limit(1)
        .with_for_update(skip_locked=True)
    )
    if body.instance_ids:
        stmt = stmt.where(ComfyJob.instance_id.in_(body.instance_ids))
    job = (await session.execute(stmt)).scalar_one_or_none()
    if job is None:
        return {"job": None}
    instance = await session.get(ComfyInstance, job.instance_id)
    if instance is None or instance.user_id != user.id:
        job.status = "failed"
        job.error = "ComfyUI 实例已删除"
        return {"job": None}
    job.status = "running"
    job.claimed_by = body.agent_id
    job.lease_expires_at = now + timedelta(seconds=60)
    await session.flush()
    return {
        "job": {
            "id": job.id,
            "instance": _instance_out(instance),
            "prompt_json": job.prompt_json,
            "reference_uploads": (job.field_values or {}).get(
                "reference_uploads", []
            ),
            "output_type": job.output_type,
            "lease_seconds": 60,
        }
    }


@router.post("/agent/jobs/{job_id}/heartbeat", summary="桌面代理任务心跳")
async def job_heartbeat(
    job_id: str,
    body: ComfyAgentClaimIn,
    user: CurrentUser,
    session: SessionDep,
) -> dict:
    job = await session.get(ComfyJob, job_id)
    if job is None or job.user_id != user.id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "ComfyUI 任务不存在")
    if job.claimed_by and job.claimed_by != body.agent_id:
        raise HTTPException(status.HTTP_409_CONFLICT, "任务已被其他代理领取")
    job.lease_expires_at = datetime.now(timezone.utc) + timedelta(seconds=60)
    return {"ok": True}


@router.post("/agent/jobs/{job_id}/fail", summary="桌面代理回报失败")
async def fail_job(
    job_id: str,
    body: ComfyAgentFailIn,
    user: CurrentUser,
    session: SessionDep,
) -> dict:
    job = await session.get(ComfyJob, job_id)
    if job is None or job.user_id != user.id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "ComfyUI 任务不存在")
    job.status = "failed"
    job.error = body.error
    return {"ok": True}


@router.post("/agent/jobs/{job_id}/result", summary="桌面代理上传结果")
async def upload_job_result(
    job_id: str,
    user: CurrentUser,
    session: SessionDep,
    file: UploadFile = File(...),
    output_type: str = Form("image"),
) -> dict:
    job = await session.get(ComfyJob, job_id)
    if job is None or job.user_id != user.id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "ComfyUI 任务不存在")
    data = await file.read()
    ext = os.path.splitext(file.filename or "")[1] or ".png"
    path, url = storage.save_bytes(user.id, data, ext=ext, prefix="comfy")
    task = await session.get(TaskRun, job.task_id)
    project_id = (task.payload or {}).get("project_id") if task else None
    kind = output_type if output_type in ("image", "video", "audio") else "image"
    info = storage.probe_audio(path) if kind == "audio" else storage.probe_media(path)
    asset = Asset(
        user_id=user.id,
        type=kind,
        url=url,
        cdn_url=url,
        width=info.get("width"),
        height=info.get("height"),
        duration_sec=info.get("duration_sec"),
        file_size_bytes=info.get("file_size_bytes") or len(data),
        mime_type=storage.mime_of(path),
        source_model="comfyui",
        source_model_label="ComfyUI",
        task_id=job.task_id,
        project_id=project_id,
        library_visible=not bool(project_id),
        title=storage.human_title(file.filename, "ComfyUI 结果"),
    )
    session.add(asset)
    await session.flush()
    job.status = "succeeded"
    job.asset_id = asset.id
    job.result_json = {"asset_id": asset.id, "url": url}
    job.error = None
    return {"ok": True, "asset_id": asset.id}
