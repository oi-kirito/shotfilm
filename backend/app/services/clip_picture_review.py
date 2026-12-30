"""只读核对本片段的参考素材。复用出片选择，不裁图、不合成首帧、不调用模型。"""

from types import SimpleNamespace

from fastapi import HTTPException
from sqlalchemy import select

from app.models import ComfyWorkflow, ProjectAsset
from app.services import comfyui, h3_official, model_catalog, storage
from app.services.ark import chenyu
from app.services.clip_looks import apply_clip_looks
from app.services.tasks.handlers import comic
from app.services.video_prompt_profiles import AGNES, GENERIC, H3, MUSE, resolve_video_prompt_profile


async def _target(session, user_id, model):
    if model and model.startswith(comic._COMFY_VIDEO_PREFIX):
        workflow = await session.get(ComfyWorkflow, model.split(":", 1)[1].strip())
        if not workflow or workflow.user_id != user_id or workflow.output_type != "video":
            raise HTTPException(404, "所选视频工作流不可用，请重新选择。")
        graph = workflow.workflow_json or {}
        fields = {**comfyui.detect_fields(graph), **(workflow.field_map or {})}
        profile = H3 if comfyui.is_h3_video_workflow(graph) else GENERIC
        return workflow.name, profile, comic.ComicRenderEpisode._comfy_reference_limit(workflow), fields
    entry = await model_catalog.resolve(session, model, scene="video_generation")
    if not entry:
        return "", GENERIC, None, None
    if chenyu.is_entry(entry):
        return entry.display_name or entry.upstream_model, H3, chenyu.MAX_IMAGES, {}
    protocol = getattr(comic.get_ark_client(entry.provider_key), "protocol", None)
    profile = resolve_video_prompt_profile(entry, protocol)
    limit = comic._openai_ref_limit(entry.upstream_model) if profile is AGNES else None
    return entry.display_name or entry.upstream_model, profile, limit, None


async def check_clip_pictures(session, user_id, project, model, clip, members):
    if issue := comic._manual_opening_issue(members):
        raise HTTPException(409, issue)
    name, profile, capacity, fields = await _target(session, user_id, model)
    numbered = profile is H3 and fields is not None and not fields.get("first_frame")
    frame = ""
    if comic._manual_opening(members):
        frame = "manual"
    elif comic._clip_first_frame_mode(members) == "auto":
        previous = await comic._prev_clip_row(session, clip)
        if await comic._follows_previous_tail(session, clip, previous, members):
            previous_members = [] if previous.video_url else await comic._clip_members(session, previous.id)
            frame = "previous" if comic._clip_output_ready(previous, previous_members) else "waiting"
    frame_slot = bool(numbered and frame in ("manual", "previous") and not fields.get("frame_slots"))
    limit = max(0, capacity - int(frame_slot)) if capacity is not None else None
    override = await comic._clip_character_override(session, clip, members)
    pinned = {aid for member in members for aid in (member.character_asset_ids or [])}
    overflow = []
    if profile is H3:
        # 旧项目可能只在英文稿中写了 @别名。按提交时的规则补齐引用，核对时不回写。
        if ("@" in (clip.prompt or "") and h3_official.is_header_format(clip.prompt)
                and h3_official.is_official_prompt(project, clip.prompt)):
            assets = (await session.scalars(select(ProjectAsset).where(ProjectAsset.project_id == project.id))).all()
            clip = SimpleNamespace(**vars(clip))
            text = comic._official_reference_mentions(clip, clip.prompt, assets)
            comic._merge_official_mentions(clip, text, assets)
        selected = await comic._h3_reference_assets(
            session, clip, limit=limit, members=members,
            override_character_ids=override, overflow=overflow,
        )
    else:
        candidates = await comic._visual_reference_assets(session, clip, "", None, override)
        if profile not in (MUSE, AGNES):
            limit = min(comic.MAX_ASSET_REFS, limit) if limit is not None else comic.MAX_ASSET_REFS
        selected = candidates[:limit]
        if limit is not None:
            overflow = candidates[limit:]

    def item(asset):
        return {"id": asset.id, "name": asset.name, "kind": asset.kind, "url": asset.image_url or "",
                "look": getattr(asset, "look_label", ""), "pinned": asset.id in pinned}

    used = {a.id for a in selected}
    full = {a.id for a in overflow}
    urls = {storage.absolute_url(a.image_url): a.name for a in selected + overflow}
    skipped = []
    remaining = list(dict.fromkeys([*(clip.referenced_asset_ids or []), *sorted(pinned)]))
    remaining = [aid for aid in remaining if aid not in used]
    if remaining:
        rows = (await session.scalars(select(ProjectAsset).where(
            ProjectAsset.project_id == clip.project_id, ProjectAsset.id.in_(remaining),
        ))).all()
        episode = await comic._clip_episode_index(session, clip) if any(a.look_plans for a in rows) else None
        by_id = {a.id: a for a in apply_clip_looks(rows, clip, episode)}
        for aid in remaining:
            asset = by_id.get(aid)
            if not asset:
                skipped.append({"id": aid, "name": "素材已失效", "kind": "", "url": "", "look": "",
                                "pinned": aid in pinned, "reason": "请在片段里重新选择素材"})
                continue
            if not (asset.image_url or "").strip():
                reason = "缺图，请先补充素材"
            elif aid in full:
                reason = "可用图位已满"
            elif duplicate := urls.get(storage.absolute_url(asset.image_url)):
                reason = f"与「{duplicate}」共用同一张图"
            elif asset.kind == "character":
                reason = "未在本段出镜名单中"
            elif asset.kind == "scene":
                reason = "与本段分镜场景不符"
            else:
                reason = "分镜画面未使用"
            skipped.append({**item(asset), "reason": reason})

    return {
        "model": name, "numbered": numbered, "capacity": capacity, "frame": frame, "frame_slot": frame_slot,
        "extras": len(comic._h3_extra_images(members, selected)),
        "selected": [item(a) for a in selected], "skipped": skipped,
    }
