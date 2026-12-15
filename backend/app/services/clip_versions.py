"""片段提示词与片段级成片的历史版本：覆盖前先存一版。"""

import logging
import re

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models.asset import Asset
from app.models.project import (
    ProjectAsset,
    ProjectClip,
    ProjectClipVersion,
    ProjectFragment,
)
from app.services.asset_aliases import official_mention_ids


_ASSET_MARK_RE = re.compile(r"\[creative-asset:([^\]]+)\]")
logger = logging.getLogger(__name__)


async def invalidate_asset_visuals(session: AsyncSession, asset: ProjectAsset) -> None:
    """资产换图后只废弃相关自动首帧，旧成片保留为过期版本。"""
    clips = (
        await session.execute(
            select(ProjectClip).where(
                ProjectClip.project_id == asset.project_id,
                ProjectClip.is_current.is_(True),
            )
        )
    ).scalars().all()
    for clip in clips:
        refs = set(clip.referenced_asset_ids or []) | set(
            _ASSET_MARK_RE.findall(clip.prompt or "")
        )
        if asset.id not in refs:
            continue
        # 在途视频完成时也要通过版本比对识别旧资产，不能标成当前稿。
        clip.version = int(clip.version or 1) + 1
        clip.last_frame_url = None
        members = (
            await session.execute(
                select(ProjectFragment).where(ProjectFragment.clip_id == clip.id)
            )
        ).scalars().all()
        has_video = bool(clip.video_url or any(f.video_url for f in members))
        if has_video and clip.video_status != "rendering":
            clip.video_status = "stale"
        for fragment in members:
            if fragment.first_frame_origin != "manual":
                fragment.first_frame_url = None
            if fragment.status != "rendering":
                fragment.status = (
                    "stale" if has_video else
                    "framed" if fragment.first_frame_url else "pending"
                )


async def sync_clip_refs_from_prompt(
    session: AsyncSession, clip: ProjectClip, *, previous_prompt: str | None = None,
) -> None:
    """按内联标记和官方稿的 @名称 重建引用，只接受本项目真实存在的素材。"""
    prompt = clip.prompt or ""
    ref_ids = list(dict.fromkeys(_ASSET_MARK_RE.findall(prompt)))
    has_bindings = previous_prompt is not None and clip.referenced_asset_ids
    if prompt.strip() and ("@" in prompt or "@" in (previous_prompt or "") or has_bindings):
        assets = (await session.execute(
            select(ProjectAsset.id, ProjectAsset.name, ProjectAsset.aliases)
            .where(ProjectAsset.project_id == clip.project_id)
        )).all()
        valid = {asset.id for asset in assets}
        ref_ids.extend(official_mention_ids(prompt, assets))
        if previous_prompt is not None:
            # 改稿时保留分镜另外绑定的素材及顺序，仅移除被删掉的正文引用。恢复历史稿时不继承。
            old = set(_ASSET_MARK_RE.findall(previous_prompt))
            old.update(official_mention_ids(previous_prompt, assets))
            removed = old.difference(ref_ids)
            ref_ids = [aid for aid in clip.referenced_asset_ids or [] if aid not in removed] + ref_ids
        clip.referenced_asset_ids = [aid for aid in dict.fromkeys(ref_ids) if aid in valid]
        return
    if not ref_ids:
        clip.referenced_asset_ids = []
        return
    valid = set(
        (
            await session.execute(
                select(ProjectAsset.id).where(
                    ProjectAsset.project_id == clip.project_id,
                    ProjectAsset.id.in_(ref_ids),
                )
            )
        ).scalars().all()
    )
    clip.referenced_asset_ids = [x for x in ref_ids if x in valid]


def snapshot_clip(session: AsyncSession, clip: ProjectClip) -> None:
    """把 clip 当前的提示词文档存成一个历史版本。

    空的（还没生成过）不存；本函数不 flush —— 交给调用方原来的事务边界。
    """
    text = (clip.prompt or "").strip()
    if not text:
        return
    session.add(
        ProjectClipVersion(
            clip_id=clip.id,
            project_id=clip.project_id,
            title=clip.title,
            prompt=clip.prompt,
            referenced_asset_ids=list(clip.referenced_asset_ids or []),
        )
    )


def snapshot_clip_video(session: AsyncSession, clip: ProjectClip) -> ProjectClipVersion | None:
    """把片段当前成片存成历史；没有成片或 URL 没变化时不造重复记录。"""
    if not clip.video_url:
        return None
    row = ProjectClipVersion(
        clip_id=clip.id,
        project_id=clip.project_id,
        title=clip.title,
        # 同时留一份当时的文稿，恢复旧片时才能判断它是否仍对应当前提示词。
        prompt=clip.prompt,
        referenced_asset_ids=list(clip.referenced_asset_ids or []),
        video_url=clip.video_url,
        last_frame_url=clip.last_frame_url,
    )
    session.add(row)
    return row


async def backfill_clip_video_versions(
    session: AsyncSession, clip: ProjectClip
) -> list[ProjectClipVersion]:
    """从旧素材明确记录的项目/片段归属回填历史，不按文件名猜。

    2026-10 之前的片段重出没有写 `project_clip_versions`，但每次 ComfyUI 结果都
    会留下 `Asset.source_params.clip_id`。这里只接收这个显式归属，当前成片由接口
    单独放在第一条，不重复入库。
    """
    if not clip.video_url:
        return []
    existing = set(
        (
            await session.execute(
                select(ProjectClipVersion.video_url).where(
                    ProjectClipVersion.clip_id == clip.id,
                    ProjectClipVersion.video_url.is_not(None),
                )
            )
        ).scalars().all()
    )
    assets = (
        (
            await session.execute(
                select(Asset)
                .where(
                    Asset.project_id == clip.project_id,
                    Asset.type == "video",
                    Asset.deleted_at.is_(None),
                )
                .order_by(Asset.created_at.asc(), Asset.id.asc())
            )
        )
        .scalars()
        .all()
    )
    created: list[ProjectClipVersion] = []
    for asset in assets:
        params = asset.source_params or {}
        url = asset.cdn_url or asset.url
        if params.get("clip_id") != clip.id or not url:
            continue
        if url == clip.video_url or url in existing:
            continue
        row = ProjectClipVersion(
            clip_id=clip.id,
            project_id=clip.project_id,
            title=clip.title,
            prompt=asset.source_prompt,
            video_url=url,
        )
        # 让历史顺序与素材实际生成时间一致，而不是全部记成首次打开页面的时间。
        row.created_at = asset.created_at
        row.updated_at = asset.updated_at
        session.add(row)
        existing.add(url)
        created.append(row)
    if created:
        await session.flush()
    return created


async def mark_video_stale(session: AsyncSession, clip: ProjectClip) -> bool:
    """提示词改了：已有成片不再是这一稿，标成 stale（旧片保留、仍可播）。

    片段级成片挂在 clip.video_url；单镜片段的成片挂在成员镜上，两处都算。
    正在渲染的任务不在这里动 —— 提交时记了提示词版本，完成后由轮询比对，
    免得把在途结果误标成过期。
    """
    # p12：提示词改了但成片（尾帧）还没变 → 只按老的镜头级同场景口径往后标（和以前一样）；
    # 官方模式 / 手动「同机位连续」的长链等这一段真的重出完再标，免得改一个字后面 20 段全变过期
    await invalidate_following_clips(session, clip, tail_changed=False)
    if clip.video_status == "rendering":
        return False
    members = (
        await session.execute(
            select(ProjectFragment).where(ProjectFragment.clip_id == clip.id)
        )
    ).scalars().all()
    if not clip.video_url and not any(f.video_url for f in members):
        return False
    clip.video_status = "stale"
    # 单镜片段的成片落在镜上：把镜打回可重出（旧 video_url 留着）。
    if len(members) == 1 and members[0].video_url:
        members[0].status = "stale"
    return True


async def invalidate_following_clips(
    session: AsyncSession, source: ProjectClip, *, tail_changed: bool = True,
) -> int:
    """上一段成片（尾帧）变了：后面接它的段标过期，旧片和手动首帧保留。一条链走到底，两种口径取并集：

    ① 镜头级同场景（comic._same_scene_boundary，且开头不是 cut）——老规则，提示词改了（tail_changed=False）也走；
    ② 出片口径（comic._follows_previous_tail：出片时真会拿上一段尾帧当首帧——官方 H3 模式的片段边界判断、
       手动「同机位连续」、首帧设置是「接上一段」且没手动首帧）——只在尾帧真的变了（出片完成 / 重出提交）时走。

    p12：以前 ② 在 comic._invalidate_chain_followers 里另走一遍，两套口径各管一半；现在合成这一个函数，
    出片完成、重出提交、改提示词都调它。正在出的段加版本号（在途结果按旧尾帧出的，回来时按版本判过期），
    状态不动；只因 ② 连上的段已经过期时不再重复加版本号。

    p12 长链拆分 C：用户在时间轴上设了断点的那一段（它和上一段之间断开）不接上一段尾帧，链到它为止，
    两种口径都停（老的镜头级同场景口径也不越过断点）。
    """
    from app.services.tasks.handlers.comic import _follows_previous_tail, _junction_break_ids, _same_scene_boundary

    if not getattr(source, 'episode_id', None) or getattr(source, 'index', None) is None:
        return 0
    following = (await session.execute(select(ProjectClip).where(
        ProjectClip.episode_id == source.episode_id,
        ProjectClip.index > source.index,
        ProjectClip.is_current.is_(True),
    ).order_by(ProjectClip.index))).scalars().all()
    previous = source
    changed = 0
    breaks = await _junction_break_ids(session, source) if following else set()
    for clip in following:
        if clip.id in breaks:
            break
        members = (await session.execute(select(ProjectFragment).where(
            ProjectFragment.clip_id == clip.id,
        ).order_by(ProjectFragment.index))).scalars().all()
        shots = clip.shots or []
        same_scene = _same_scene_boundary(clip, previous) and not (
            shots and isinstance(shots[0], dict) and shots[0].get("transition_type") == "cut"
        )
        follows = False
        if tail_changed and not same_scene:
            try:
                follows = await _follows_previous_tail(session, clip, previous, members)
            except Exception:  # noqa: BLE001 —— 判断失败按「不接」处理：少标不会让出片报错
                logger.warning("连续段过期判断失败 clip=%s", getattr(clip, "id", None), exc_info=True)
        if not (same_scene or follows):
            break
        previous = clip
        if not clip.video_url and not any(member.video_url for member in members) and clip.video_status != 'rendering':
            continue
        if not same_scene and clip.video_status == 'stale':
            continue
        clip.version = int(clip.version or 1) + 1
        clip.last_frame_url = None
        if clip.video_status != 'rendering':
            clip.video_status = 'stale'
        for member in members:
            if member.first_frame_origin != 'manual':
                member.first_frame_url = None
            if member.status != 'rendering':
                member.status = 'stale' if member.video_url else 'pending'
        changed += 1
    return changed
