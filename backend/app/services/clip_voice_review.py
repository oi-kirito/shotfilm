"""工作台声画核对。只读分镜和声音配置，不生成样音，也不提交视频。"""

from collections import defaultdict

from sqlalchemy import select
from sqlalchemy.orm import load_only

from app.models import ComfyWorkflow, ProjectClip, ProjectFragment
from app.services import comfyui, model_catalog
from app.services.dialogue import rehearsal_seconds
from app.services.tasks.context import HandlerError
from app.services.tasks.handlers import comic
from app.services.video_prompt_profiles import H3, resolve_video_prompt_profile


async def _audio_support(session, user_id, model):
    if model and model.startswith("__comfy_workflow__:"):
        workflow = await session.get(ComfyWorkflow, model.split(":", 1)[1].strip())
        if not workflow or workflow.user_id != user_id or workflow.output_type != "video":
            return "", None, "所选视频工作流不可用，请重新选择。"
        data = workflow.workflow_json or {}
        if comfyui.is_h3_video_workflow(data) and comfyui.audio_reference_slot_capacity(data):
            return workflow.name, H3, ""
        return workflow.name, None, "所选工作流没有可用的参考音频输入。"
    entry = await model_catalog.resolve(session, model, scene="video_generation")
    if not entry:
        return "", None, "还没有可用的视频模型。"
    name = entry.display_name or entry.upstream_model
    protocol = getattr(comic.get_ark_client(entry.provider_key), "protocol", None)
    profile = resolve_video_prompt_profile(entry, protocol)
    if not profile.reference_audio:
        return name, None, "当前模型不接收参考音频，仍可核对台词和口型。"
    return name, profile, ""


def _shot_items(clip, members, characters=()):
    items = []
    for i, (fragment, shot, lines) in enumerate(comic._clip_script(clip, members, characters=characters)):
        if not lines:
            continue
        items.append({
            "index": i,
            "label": getattr(fragment, "shot_no", None) or f"镜头 {shot.get('shot_number') or i + 1}",
            "duration": getattr(fragment, "duration_sec", None) or shot.get("duration_sec") or shot.get("duration"),
            "speech_seconds": rehearsal_seconds(lines),
            "lines": [line._asdict() for line in lines],
        })
    return items


async def _clip_review(session, profile, clip, members, characters, episode_index=None):
    items = _shot_items(clip, members, characters)
    voices = []
    error = ""
    if profile:
        try:
            plan = await comic._clip_voice_plan(
                session, clip, members, include_narrator=profile is H3, characters=characters, episode_index=episode_index,
            )
        except HandlerError as exc:
            error = str(exc)
        else:
            for ref in plan:
                if ref.source != "upload" and not ref.sample:
                    error = f"角色「{ref.speaker}」缺少可用样音，请在素材设定里选择音色。"
                    continue
                voices.append({
                    "speaker": ref.speaker, "aliases": list(ref.aliases), "source": ref.source, "voice_key": ref.voice_key,
                    "asset_id": getattr(ref.asset, "id", None),
                })
    return {"error": error, "voices": voices, "items": items}


async def check_clip_voices(session, user_id, model, clip, members):
    name, profile, note = await _audio_support(session, user_id, model)
    characters = await comic._voice_characters(session, clip)
    detail = await _clip_review(session, profile, clip, members, characters)
    return {"model": name, "note": note, **detail}


async def check_episode_voices(session, user_id, model, episode):
    name, profile, note = await _audio_support(session, user_id, model)
    # 一次读取当前版本的分镜、音色与角色形象，不加载各版完整提示词。
    clips = (await session.execute(
        select(ProjectClip).where(
            ProjectClip.project_id == episode.project_id, ProjectClip.episode_id == episode.id,
            ProjectClip.is_current.is_(True),
        ).options(load_only(ProjectClip.id, ProjectClip.project_id, ProjectClip.index, ProjectClip.shots,
                            ProjectClip.asset_looks)).order_by(ProjectClip.index, ProjectClip.id)
    )).scalars().all()
    by_clip = defaultdict(list)
    fragments = (await session.execute(
        select(ProjectFragment).where(
            ProjectFragment.project_id == episode.project_id, ProjectFragment.episode_id == episode.id,
        ).options(load_only(ProjectFragment.clip_id, ProjectFragment.index, ProjectFragment.shot_no,
                            ProjectFragment.body, ProjectFragment.duration_sec, ProjectFragment.voice_key,
                            ProjectFragment.prompt_edited)).order_by(ProjectFragment.index)
    )).scalars()
    for fragment in fragments:
        by_clip[fragment.clip_id].append(fragment)
    characters = await comic._voice_characters(session, clips[0]) if clips else []
    rows = []
    for clip in clips:
        detail = await _clip_review(session, profile, clip, by_clip[clip.id], characters, episode.index)
        rows.append({"id": clip.id, "index": clip.index, **detail})
    return {"model": name, "note": note, "clips": rows}
