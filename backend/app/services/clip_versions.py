"""片段提示词与片段级成片的历史版本：覆盖前先存一版。"""

import logging
import re
from collections import defaultdict
from types import SimpleNamespace

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import load_only

from app.models.asset import Asset
from app.models.project import (
    ProjectAsset,
    ProjectClip,
    ProjectClipVersion,
    ProjectEpisode,
    ProjectFragment,
)
from app.services.asset_aliases import official_mention_ids
from app.services.clip_looks import effective_image_url, visual_reference_ids


_ASSET_MARK_RE = re.compile(r"\[creative-asset:([^\]]+)\]")
logger = logging.getLogger(__name__)


def discard_auto_first_frame(fragment: ProjectFragment) -> None:
    """视觉参考变动时只清派生的首帧，保留手选构图、首尾帧策略和旧成片。"""
    if not fragment.first_frame_url or getattr(fragment, "first_frame_origin", "auto") == "manual":
        return
    fragment.first_frame_url = None
    if fragment.status == "framed":
        fragment.status = "pending"


def asset_image_state(asset: ProjectAsset) -> SimpleNamespace:
    """换图前保留选图需要的字段。形象与规划写入时都用新列表替换。"""
    return SimpleNamespace(
        id=asset.id, kind=getattr(asset, "kind", ""), image_url=asset.image_url,
        looks=getattr(asset, "looks", None), look_plans=getattr(asset, "look_plans", None),
    )


async def invalidate_asset_visuals(
    session: AsyncSession, asset: ProjectAsset, *, previous: SimpleNamespace | None = None,
) -> None:
    """只清除实发图片发生变化的自动首帧。整项资产删除时不传 previous。"""
    clips = (
        await session.execute(
            select(ProjectClip).where(
                ProjectClip.project_id == asset.project_id,
                ProjectClip.is_current.is_(True),
            ).options(load_only(
                ProjectClip.id, ProjectClip.episode_id, ProjectClip.referenced_asset_ids,
                ProjectClip.asset_looks, ProjectClip.prompt, ProjectClip.version,
                ProjectClip.video_url, ProjectClip.video_status,
            ))
        )
    ).scalars().all()
    if not clips:
        return
    # 手选角色不一定在提示词的引用清单中。一次加载当前片段的成员，避免逐片段查询。
    by_clip = defaultdict(list)
    fragments = await session.execute(
        select(ProjectFragment).join(ProjectClip, ProjectClip.id == ProjectFragment.clip_id).where(
            ProjectClip.project_id == asset.project_id, ProjectClip.is_current.is_(True),
            ProjectFragment.project_id == asset.project_id,
        ).options(load_only(
            ProjectFragment.clip_id, ProjectFragment.character_asset_ids, ProjectFragment.status,
            ProjectFragment.video_url, ProjectFragment.first_frame_url, ProjectFragment.first_frame_origin,
        ))
    )
    for member in fragments.scalars().all():
        by_clip[member.clip_id].append(member)
    indices = {}
    if previous and (previous.look_plans or asset.look_plans):
        indices = dict((await session.execute(
            select(ProjectEpisode.id, ProjectEpisode.index).where(ProjectEpisode.project_id == asset.project_id)
        )).all())
    for clip in clips:
        members = by_clip[clip.id]
        refs = visual_reference_ids(clip, members)
        if asset.id not in refs and asset.id not in _ASSET_MARK_RE.findall(clip.prompt or ""):
            continue
        if previous:
            index = indices.get(clip.episode_id)
            if effective_image_url(previous, clip, index) == effective_image_url(asset, clip, index):
                continue
        # 在途视频完成时也要通过版本比对识别旧资产，不能标成当前稿。
        clip.version = int(clip.version or 1) + 1
        clip.last_frame_url = None
        has_video = bool(clip.video_url or any(f.video_url for f in members))
        if has_video and clip.video_status != "rendering":
            clip.video_status = "stale"
        for fragment in members:
            discard_auto_first_frame(fragment)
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


def adjustment_conflict(clip: ProjectClip, version: int, use_current: bool) -> str:
    if not clip.is_current or clip.version != version:
        return "片段或提示词已更新，请核对最新稿后再调整"
    if use_current and (clip.prompt_stale or not (clip.prompt or "").strip()):
        return "现稿已过期或为空，请按分镜重写"
    return ""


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


async def mark_video_stale(
    session: AsyncSession, clip: ProjectClip, *, clear_auto_frames: bool = False,
) -> bool:
    """提示词改了：已有成片不再是这一稿，标成 stale（旧片保留、仍可播）。

    片段级成片挂在 clip.video_url；单镜片段的成片挂在成员镜上，两处都算。
    正在渲染的任务不在这里动 —— 提交时记了提示词版本，完成后由轮询比对，
    免得把在途结果误标成过期。
    """
    # p12：提示词改了但成片（尾帧）还没变 → 只按老的镜头级同场景口径往后标（和以前一样）；
    # 官方模式 / 手动「同机位连续」的长链等这一段真的重出完再标，免得改一个字后面 20 段全变过期
    await invalidate_following_clips(session, clip, tail_changed=False)
    if clip.video_status == "rendering" and not clear_auto_frames:
        return False
    members = (
        await session.execute(
            select(ProjectFragment).where(ProjectFragment.clip_id == clip.id)
        )
    ).scalars().all()
    # 换装时，即使还没有成片（或正出片），重试也不能再拿上一套衣服的自动首帧。
    if clear_auto_frames:
        for member in members:
            discard_auto_first_frame(member)
    if clip.video_status == "rendering" or not (clip.video_url or any(f.video_url for f in members)):
        return False
    clip.video_status = "stale"
    # 单镜片段的成片落在镜上：把镜打回可重出（旧 video_url 留着）。
    if len(members) == 1 and members[0].video_url:
        members[0].status = "stale"
    return True


def same_scene_for_invalidation(clip: ProjectClip, previous: ProjectClip) -> bool:
    """同场镜头仍共享连戏状态，分镜开头明确标记 cut 时才断开这条依赖。"""
    from app.services.tasks.handlers.comic import _same_scene_boundary

    shots = clip.shots or []
    return _same_scene_boundary(clip, previous) and not (
        shots and isinstance(shots[0], dict) and shots[0].get("transition_type") == "cut"
    )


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
    from app.services.tasks.handlers.comic import _follows_previous_tail, _junction_break_ids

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
        same_scene = same_scene_for_invalidation(clip, previous)
        has_output = bool(clip.video_url or any(member.video_url for member in members) or clip.video_status == 'rendering')
        cached_opening = not has_output and bool(members and members[0].first_frame_url)
        follows = False
        if tail_changed and (not same_scene or cached_opening):
            try:
                follows = await _follows_previous_tail(session, clip, previous, members)
            except Exception:  # noqa: BLE001 —— 判断失败按「不接」处理：少标不会让出片报错
                logger.warning("连续段过期判断失败 clip=%s", getattr(clip, "id", None), exc_info=True)
        if not (same_scene or follows):
            break
        previous = clip
        if not has_output:
            # 首次出片失败时可能已经缓存了旧尾帧。只有首镜接上一段，后续镜的独立构图不受影响。
            if cached_opening and follows:
                discard_auto_first_frame(members[0])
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
