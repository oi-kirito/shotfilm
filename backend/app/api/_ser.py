"""响应序列化。集中放一处，保证前端拿到的字段形态稳定。"""

from datetime import timezone
from typing import Any

from app.models import (
    Asset,
    CanvasDocument,
    Conversation,
    Message,
    ModelEntry,
    Project,
    ProjectAsset,
    ProjectClip,
    ProjectClipVersion,
    ProjectEpisode,
    ProjectFragment,
    ProjectFragmentVersion,
    TaskRun,
    User,
)
from app.models.user import PLAN_LABELS
from app.services.voice_ref import voice_ref_source  # p13


def _iso(dt) -> str | None:
    if not dt:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    else:
        dt = dt.astimezone(timezone.utc)
    return dt.isoformat().replace("+00:00", "Z")


def user_out(user: User) -> dict[str, Any]:
    return {
        "id": user.id,
        "email": user.email,
        "nickname": user.nickname,
        "avatar_url": user.avatar_url,
        "plan": user.plan,
        "plan_label": PLAN_LABELS.get(user.plan, user.plan),
        "plan_expires_at": user.plan_expires_at,
        "is_admin": user.is_admin,
        "is_active": user.is_active,
        "login_provider": user.login_provider,
        "created_at": _iso(user.created_at),
    }


def asset_out(a: Asset, *, absolute: bool = False) -> dict[str, Any]:
    url = a.cdn_url or a.url
    return {
        "id": a.id,
        "type": a.type,
        "url": url,
        "cdn_url": url,
        "thumbnail_url": a.thumbnail_url or (url if a.type == "image" else None),
        "width": a.width,
        "height": a.height,
        "duration_sec": a.duration_sec,
        "file_size_bytes": a.file_size_bytes,
        "mime_type": a.mime_type,
        "source_model": a.source_model,
        "source_model_label": a.source_model_label,
        "source_prompt": a.source_prompt,
        "source_params": a.source_params or {},
        "title": a.title,
        "is_favorited": a.is_favorited,
        "task_id": a.task_id,
        "conversation_id": a.conversation_id,
        "project_id": a.project_id,
        "library_visible": a.library_visible,
        "created_at": _iso(a.created_at),
    }


def conversation_out(c: Conversation, *, last_message: str | None = None) -> dict[str, Any]:
    return {
        "id": c.id,
        "scene": c.scene,
        "title": c.title,
        "model_str": c.model_str,
        "params": c.params or {},
        "message_count": c.message_count,
        "cover_url": c.cover_url,
        "last_message": last_message,
        "created_at": _iso(c.created_at),
        "updated_at": _iso(c.updated_at),
    }


def message_out(m: Message) -> dict[str, Any]:
    return {
        "id": m.id,
        "conversation_id": m.conversation_id,
        "role": m.role,
        "content": m.content,
        "content_json": m.content_json,
        "task_id": m.task_id,
        "ref_asset_ids": m.ref_asset_ids or [],
        "created_at": _iso(m.created_at),
    }


def task_out(t: TaskRun) -> dict[str, Any]:
    return {
        "id": t.id,
        "domain": t.domain,
        "task_type": t.task_type,
        "status": t.status,
        "progress": t.progress,
        "stage": t.stage,
        "error": t.error,
        "result": t.result,
        "asset_ids": t.asset_ids or [],
        "payload": t.payload,
        # 消费：quote 是生成前的报价，settled 是实际结算（没结算就是 None）
        "credits_quoted": t.credits_quoted,
        "credits_settled": t.credits_settled,
        "created_at": _iso(t.created_at),
        "started_at": _iso(t.started_at),
        "finished_at": _iso(t.finished_at),
    }


def canvas_out(c: CanvasDocument | None) -> dict[str, Any]:
    """未保存过画布时返回前端可直接渲染的空文档。"""
    if c is None:
        return {
            "id": None,
            "title": "未命名画布",
            "nodes": [],
            "edges": [],
            "viewport": {"x": 0, "y": 0, "zoom": 1},
            "created_at": None,
            "updated_at": None,
        }
    graph = c.graph_json or {}
    return {
        "id": c.id,
        "title": c.title,
        "nodes": graph.get("nodes") or [],
        "edges": graph.get("edges") or [],
        "viewport": c.viewport_json or {"x": 0, "y": 0, "zoom": 1},
        "created_at": _iso(c.created_at),
        "updated_at": _iso(c.updated_at),
    }


def model_entry_out(m: ModelEntry, *, allowed: bool = True) -> dict[str, Any]:
    access = dict(m.access or {})
    access["allowed"] = allowed
    return {
        "name": m.display_name,
        "provider": m.provider_key,
        "provider_key": m.provider_key,
        "model_name": m.upstream_model,
        "model_str": m.model_str,
        "is_default": m.is_default,
        "enabled": m.enabled,
        "capabilities": m.capabilities or {},
        "access": access,
        "specs": m.specs or {},
        "price_multiplier": float(m.price_multiplier or 1.0),
    }


def _style_effective(p: Project) -> dict | None:
    try:
        from app.services import style_presets

        return style_presets.style_effective_info(p.config_json or {}, p.prod_style)
    except Exception:  # noqa: BLE001 - 只是回显，算不出来前端自己算
        return None


def project_out(p: Project, card: dict | None = None) -> dict[str, Any]:
    return {
        "id": p.id,
        "type": p.type,
        "prod_style": p.prod_style,
        # p13（打磨12 定妆图风格的待办）：直接回「实际生效」的风格；前端没这个字段时自己算，口径一样
        "style_effective": _style_effective(p),
        "shot_tier": p.shot_tier,
        "title": p.title,
        "description": p.description,
        "status": p.status,
        "cover_url": p.cover_url,
        "config": p.config_json or {},
        "comic_card": card,
        "created_at": _iso(p.created_at),
        "updated_at": _iso(p.updated_at),
    }


def project_asset_out(a: ProjectAsset) -> dict[str, Any]:
    from app.services.asset_looks import normalize_looks

    return {
        "id": a.id,
        "project_id": a.project_id,
        "kind": a.kind,
        "name": a.name,
        "description": a.description,
        "status": a.status,
        "image_url": a.image_url,
        "ref_urls": a.ref_urls or [],
        "asset_id": a.asset_id,
        "episode_indexes": a.episode_indexes or [],
        "aliases": a.aliases or [],
        # 11-27：多套形象（旧数据没有 looks 时按 image_url 回填成一套）
        "looks": normalize_looks(getattr(a, "looks", None), a.image_url),
        # 11-28：形象规划（几套、各从第几集开始、出没出图）
        "look_plans": getattr(a, "look_plans", None) or [],
        "prompt": getattr(a, "image_prompt_override", None) or a.prompt,
        "prompt_customized": bool(getattr(a, "image_prompt_override", None)),
        "sort_order": a.sort_order,
        # 配音
        "audio_text": a.audio_text,
        "voice_key": a.voice_key,
        "voice_source": a.voice_source,
        "audio_status": a.audio_status,
        "audio_url": a.audio_url,
        "audio_seconds": a.audio_seconds,
        "audio_asset_id": a.audio_asset_id,
        # p13：出片时这个角色的声音参考用哪一个：upload=上传的声音（优先），voice=音色库，null=都没有。前端没用到也不影响
        "voice_ref_source": voice_ref_source(a),
        "created_at": _iso(a.created_at),
    }


def episode_out(e: ProjectEpisode) -> dict[str, Any]:
    return {
        "id": e.id,
        "project_id": e.project_id,
        "index": e.index,
        "title": e.title,
        "synopsis": e.synopsis,
        "script_text": e.script_text,
        "status": e.status,
        "created_at": _iso(e.created_at),
    }


def fragment_out(f: ProjectFragment) -> dict[str, Any]:
    # 台词念不念得完这一镜：拆镜模型经常不听话（实测 104 字硬塞进 10 秒），
    # 把估算时长一并下发，前端据此标红、出片前拦一道。口径与拆镜那边同源
    # （services/tasks/handlers/comic.speech_seconds），不要各写一套。
    from app.services.tasks.handlers.comic import speech_seconds
    from app.services.media_quality import media_review

    need = round(speech_seconds(f.body), 2)
    return {
        "id": f.id,
        "project_id": f.project_id,
        "episode_id": f.episode_id,
        "index": f.index,
        # 片段号：同集里 clip_index 相同的分镜属于同一个片段
        "clip_index": f.clip_index,
        "shot_no": f.shot_no,
        # 连续机位组号：只有同组才自动承接上一镜末帧
        "continuity_key": f.continuity_key,
        # prompt / video_prompt 是**同一个东西**：prompt 是历史字段名，video_prompt 是新名字。
        # 这里同时下发，前端与旧调用方都不会拿到空值（老行 video_prompt 已回填过）。
        "prompt": f.video_prompt or f.prompt,
        "video_prompt": f.video_prompt or f.prompt,
        # 首帧图提示词：为空时退回视频提示词，前端/生成逻辑都不用各自再写一次兜底
        "frame_prompt": f.frame_prompt or None,
        "duration_sec": f.duration_sec,
        # 这一镜台词按中文 TTS 语速大约要念多久；超过 duration_sec 就是装不下
        "speech_seconds": need,
        "speech_over": bool(need and need > float(f.duration_sec or 0)),
        "first_frame_url": f.first_frame_url,
        "first_frame_origin": getattr(f, "first_frame_origin", "auto") or "auto",
        "video_url": f.video_url,
        "quality_review": media_review(f),
        "last_frame_url": f.last_frame_url,
        "status": f.status,
        # 台本：一镜只留「类型 + 正文」（老 7 个字段不再下发，见 models/project.py）
        "kind": f.kind,
        "body": f.body,
        # 配音
        "voice_key": f.voice_key,
        "audio_status": f.audio_status,
        "audio_url": f.audio_url,
        "audio_seconds": f.audio_seconds,
        # 出片参考素材（全能参考）
        "ref_image_urls": f.ref_image_urls or [],
        "ref_video_urls": f.ref_video_urls or [],
        "ref_audio_urls": f.ref_audio_urls or [],
        # 12-24：本镜显式选定的角色资产 id（跨镜头角色参考持久化，人物一致性）；
        # 空 = 未设置，前端按旧逻辑展示自动匹配结果。
        "character_asset_ids": f.character_asset_ids or [],
        "created_at": _iso(f.created_at),
    }


def clip_out(c: ProjectClip, fragment_ids: list[str] | None = None) -> dict[str, Any]:
    """片段 = 视频提示词的载体（对齐参考站 aimetis 的 clip）。

    `source_segment_ids` 不落库 —— 它就是**成员分镜**，由 `fragment_ids` 现算，
    免得「分镜挪了片段、字段没跟着改」这种两处真相。
    """
    from app.services.media_quality import media_review

    return {
        "id": c.id,
        "project_id": c.project_id,
        "episode_id": c.episode_id,
        # 片段号，与成员分镜的 clip_index 同值
        "index": c.index,
        "title": c.title,
        "duration_sec": c.duration_sec,
        # 提示词文档（markdown）：【片段时间轴】+【执行约束】，喂视频模型
        "prompt": c.prompt,
        # 完整提示词被用户手改过：前端标「已手动修改」，提醒重新生成会覆盖
        "prompt_edited": bool(getattr(c, "prompt_edited", False)),
        # 提示词过期：成员分镜变了（合并 / 拆分 / 增删镜），提示词还是按旧成员写的，需要重新生成。
        # 前端按它标「提示词过期」，并计入「没写提示词」
        "prompt_stale": bool(getattr(c, "prompt_stale", False)),
        "shots": c.shots or [],
        "base_settings": c.base_settings or {},
        "atmosphere_and_image_quality": c.atmosphere_and_image_quality or {},
        "referenced_asset_ids": c.referenced_asset_ids or [],
        # 11-28：本片段给角色单独指定的形象 {asset_id: {look, url}}
        "asset_looks": getattr(c, "asset_looks", None) or {},
        # 片段级成片（一个片段一条视频）；未合成时前端退回逐镜连播
        "video_url": getattr(c, "video_url", None),
        "video_status": getattr(c, "video_status", None) or "pending",
        "quality_review": media_review(c),
        "render_failure": ((c.quality_review or {}).get('latest_attempt')
            if c.video_status in ('failed', 'failed_hard')
            and ((c.quality_review or {}).get('latest_attempt') or {}).get('prompt_version') == c.version else None),
        # 这一片段成片的末帧，给下一片段接戏用
        "last_frame_url": getattr(c, "last_frame_url", None),
        # 由哪几个分镜合成（分镜才是出片单位，见 models/project.py）
        "source_segment_ids": fragment_ids or [],
        "version": c.version,
        "is_current": c.is_current,
        "status": c.status,
        "created_at": _iso(c.created_at),
    }


def fragment_version_out(v: ProjectFragmentVersion) -> dict[str, Any]:
    return {
        "id": v.id,
        "is_current": False,
        "video_url": v.video_url,
        "first_frame_url": v.first_frame_url,
        "last_frame_url": v.last_frame_url,
        "created_at": _iso(v.created_at),
    }


def fragment_current_version_out(f: ProjectFragment) -> dict[str, Any]:
    """「当前版本」是片段自己那套渲染产物，不是历史表里的一行 —— 所以 id 为 None。

    放进同一个列表是为了让前端按一个序列渲染：第 1 条永远是当前版本。
    """
    return {
        "id": None,
        "is_current": True,
        "video_url": f.video_url,
        "first_frame_url": f.first_frame_url,
        "last_frame_url": f.last_frame_url,
        "created_at": _iso(f.updated_at),
    }


def clip_render_version_out(v: ProjectClipVersion) -> dict[str, Any]:
    return {
        "id": v.id,
        "is_current": False,
        "video_url": v.video_url,
        "last_frame_url": v.last_frame_url,
        # 这次成片当时的提示词：预览区切历史版本时可以一起看、一起恢复
        "prompt": v.prompt,
        # 老成片没有存引用（null），与当时明确没选图（[]）分开。
        "referenced_asset_ids": v.referenced_asset_ids,
        "created_at": _iso(v.created_at),
    }


def clip_current_render_version_out(c: ProjectClip) -> dict[str, Any]:
    """片段当前成片：与历史共用同一套列表结构，id 为 None。"""
    return {
        "id": None,
        "is_current": True,
        "video_url": getattr(c, "video_url", None),
        "last_frame_url": getattr(c, "last_frame_url", None),
        "prompt": getattr(c, "prompt", None),
        "referenced_asset_ids": c.referenced_asset_ids or [],
        "created_at": _iso(c.updated_at),
    }
