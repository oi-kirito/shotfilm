"""11-28：按片段选角色形象（用户：李雪换了便装，出租屋那几段穿便装、医院那几段穿白大褂）。

素材的多套形象在 `ProjectAsset.looks`（见 asset_looks.py），`image_url` 是「当前形象」。
以前出片只认当前形象，一个角色整部戏只能穿一套。现在片段可以给某个角色单独指定一套：

    ProjectClip.asset_looks = {asset_id: {"look": look_id, "url": 选定那套的图}}

- 没指定的角色：素材有「形象规划」（look_plans，见下）就按片段所在的集自动选，否则用当前形象
  （老项目、别的项目行为不变）；手动选的永远优先；
- 按 look id 找，找不到按 url 找（旧数据回填的那套 id 是临时的「current」），都找不到就退回当前形象；
- 出片挑参考图（comic._h3_reference_assets）、人物一致性检查用 `apply_clip_looks` 换成选定的那套，
  只在内存里换，不改库里的素材；
- 衔接：同一个角色在相邻两段用的形象不一样，后一段不接上一段尾帧（comic._requires_previous_frame），
  免得上一段的衣服被首帧带进来。
"""

from __future__ import annotations

import re
from typing import Any

from app.services.asset_looks import normalize_looks


def look_map(clip) -> dict[str, dict]:
    raw = getattr(clip, "asset_looks", None)
    if not isinstance(raw, dict):
        return {}
    out: dict[str, dict] = {}
    for key, value in raw.items():
        if isinstance(value, dict) and (value.get("look") or value.get("url")):
            out[str(key)] = {"look": str(value.get("look") or ""), "url": str(value.get("url") or "")}
    return out


def resolve_look(asset, entry: dict | None) -> dict | None:
    """片段里存的那条 → 素材现有的那套形象（dict）；对不上返回 None。"""
    if not entry:
        return None
    items = normalize_looks(getattr(asset, "looks", None), getattr(asset, "image_url", None))
    look_id, url = entry.get("look") or "", entry.get("url") or ""
    for item in items:
        if look_id and item["id"] == look_id:
            return item
    for item in items:
        if url and item["url"] == url:
            return item
    return None


def effective_look(asset, clip, episode_index: int | None = None) -> tuple[dict | None, dict | None]:
    """(这一段用的那套形象, 来自哪条规划)；用当前形象时返回 (None, None)。手动选的优先，其次按集自动选。"""
    if clip is None or getattr(asset, "kind", "") != "character":
        return None, None
    look = resolve_look(asset, look_map(clip).get(str(getattr(asset, "id", ""))))
    if look:
        # 手选可以跨集。只取与所选图绑定的规划，不能把本集默认造型的衣服写回去。
        plans = normalize_plans(getattr(asset, "look_plans", None))
        return look, _bound_plan(plans, look["id"], episode_index)
    plan = plan_for_episode(asset, episode_index)
    if plan:
        return resolve_look(asset, {"look": plan.get("look_id") or ""}), plan
    return None, None


def effective_image_url(asset, clip, episode_index: int | None = None) -> str:
    """这个素材在这一段实际用的图：片段指定了形象就用那套，其次形象规划按集自动选，否则用当前形象。"""
    current = str(getattr(asset, "image_url", None) or "")
    look, _plan = effective_look(asset, clip, episode_index)
    return str(look["url"]) if look else current


class LookAsset:
    """素材的只读替身：image_url 换成本片段选的那套，其余属性照原素材（不改库里的行）。"""

    __slots__ = ("_asset", "image_url", "look_label", "look_desc")

    def __init__(self, asset, image_url: str, look_label: str = "", look_desc: str = ""):
        object.__setattr__(self, "_asset", asset)
        object.__setattr__(self, "image_url", image_url)
        object.__setattr__(self, "look_label", look_label)
        object.__setattr__(self, "look_desc", look_desc)

    def __getattr__(self, name: str) -> Any:
        return getattr(object.__getattribute__(self, "_asset"), name)

    def __setattr__(self, name: str, value: Any) -> None:  # 别写回假对象
        raise AttributeError("LookAsset is read-only")


def apply_clip_looks(assets, clip, episode_index: int | None = None) -> list:
    """把本片段要换形象的角色换成替身（手动选的 / 形象规划自动选的）；不用换的原样返回（同一个对象）。"""
    out = []
    for asset in assets or []:
        look, plan = effective_look(asset, clip, episode_index)
        if look and look["url"] != getattr(asset, "image_url", None):
            out.append(LookAsset(asset, look["url"], (plan or {}).get("label") or look.get("label") or "",
                                 (plan or {}).get("desc") or ""))
        elif look and plan:
            # 规划选中的恰好是当前形象：图不用换，但写稿要知道这一段是哪套（年龄、服装）
            out.append(LookAsset(asset, look["url"], plan.get("label") or "", plan.get("desc") or ""))
        else:
            out.append(asset)
    return out


def with_look(clip, asset_id: str, look: dict | None) -> dict | None:
    """返回改过的 asset_looks（新 dict，方便 JSON 列识别变更）；look 为 None = 恢复用当前形象。"""
    mapping = {k: dict(v) for k, v in look_map(clip).items()}
    if look:
        mapping[str(asset_id)] = {"look": str(look.get("id") or ""), "url": str(look.get("url") or "")}
    else:
        mapping.pop(str(asset_id), None)
    return mapping or None


async def pinned_character_clip_ids(session, asset, *, episode_id: str | None = None) -> set[str]:
    """分镜指定的角色独立于片段引用清单，换装时也要覆盖这些片段。"""
    from sqlalchemy import select
    from app.models import ProjectFragment

    stmt = select(ProjectFragment.clip_id, ProjectFragment.character_asset_ids).where(
        ProjectFragment.project_id == asset.project_id, ProjectFragment.clip_id.is_not(None),
    )
    if episode_id is not None:
        stmt = stmt.where(ProjectFragment.episode_id == episode_id)
    return {cid for cid, ids in await session.execute(stmt) if asset.id in (ids or [])}


def visual_reference_ids(clip, members=()) -> set[str]:
    refs = {str(x) for x in (getattr(clip, "referenced_asset_ids", None) or [])}
    for member in members:
        refs.update(getattr(member, "character_asset_ids", None) or ())
    return refs


def look_switched(cur_clip, prev_clip, assets, cur_episode: int | None = None,
                  prev_episode: int | None = None, *, shared: set[str] | None = None) -> list[str]:
    """两段都出场的角色里，用的形象不一样的那些（返回名字）。"""
    if shared is None:
        shared = visual_reference_ids(cur_clip) & visual_reference_ids(prev_clip)
    names = []
    for asset in assets or []:
        if str(getattr(asset, "id", "")) not in shared or getattr(asset, "kind", "") != "character":
            continue
        if effective_image_url(asset, cur_clip, cur_episode) != effective_image_url(asset, prev_clip, prev_episode):
            names.append(str(getattr(asset, "name", "") or ""))
    return names


# ---------------------------------------------------------------- 形象规划（look_plans）
PLANS_MAX = 6


async def lock_plan_asset(session, project_id: str, asset_id: str):
    from sqlalchemy import select, update
    from app.models import ProjectAsset

    scope = (ProjectAsset.project_id == project_id, ProjectAsset.id == asset_id)
    if session.get_bind().dialect.name == "sqlite":
        # SQLite 忽略 FOR UPDATE；先取得写锁，再读取最新规划。保留原修改时间。
        await session.execute(update(ProjectAsset).where(*scope).values(updated_at=ProjectAsset.updated_at)
                              .execution_options(synchronize_session=False))
    result = await session.execute(select(ProjectAsset).where(*scope).with_for_update()
                                   .execution_options(populate_existing=True))
    return result.scalar_one_or_none()


def normalize_plans(plans) -> list[dict]:
    out: list[dict] = []
    for i, item in enumerate(plans or []):
        if not isinstance(item, dict):
            continue
        label = str(item.get("label") or "").strip()[:24]
        desc = str(item.get("desc") or item.get("appearance") or "").strip()
        if not (label or desc):
            continue
        try:
            start = int(item.get("from_episode")) if item.get("from_episode") not in (None, "") else None
        except (TypeError, ValueError):
            start = None
        out.append({
            "id": str(item.get("id") or f"p{i + 1}"),
            "label": label or f"第 {len(out) + 1} 套",
            "desc": desc[:600],
            "from_episode": start if (start is None or start >= 1) else 1,
            "look_id": str(item.get("look_id") or "") or None,
            # 11-28：这一套用的音色（幼年童声 / 成年男声）；空 = 用角色本身的声音
            "voice_key": str(item.get("voice_key") or "").strip()[:32] or None,
        })
        if len(out) >= PLANS_MAX:
            break
    return out


def plan_for_episode(asset, episode_index: int | None) -> dict | None:
    """这一集该用哪条规划（已经出了图、图还在的）；没有规划 / 不知道第几集返回 None。"""
    plans = [p for p in normalize_plans(getattr(asset, "look_plans", None)) if p.get("look_id")]
    if not plans or episode_index is None:
        return None
    looks = {x["id"] for x in normalize_looks(getattr(asset, "looks", None), getattr(asset, "image_url", None))}
    plans = [p for p in plans if p["look_id"] in looks]
    return _stage_at(plans, episode_index)


def _stage_at(plans: list[dict], episode_index: int | None) -> dict | None:
    if not plans or episode_index is None:
        return None
    started = [p for p in plans if (p.get("from_episode") or 1) <= int(episode_index)]
    if started:
        return max(started, key=lambda p: (p.get("from_episode") or 1))
    return min(plans, key=lambda p: (p.get("from_episode") or 1))


def _bound_plan(plans: list[dict], look_id: str, episode_index: int | None) -> dict | None:
    matches = [p for p in plans if p.get("look_id") == look_id]
    return (_stage_at(matches, episode_index) or matches[0]) if matches else None


def merge_plans(old, new) -> list[dict] | None:
    """重新分析时：按名字（label）保留已经出过图的绑定，其余用新的。少于两套等于没有规划。"""
    fresh = normalize_plans(new)
    if len(fresh) < 2:
        kept = [p for p in normalize_plans(old) if p.get("look_id")]
        return kept or None
    olds = {p["label"]: p for p in normalize_plans(old)}
    for i, plan in enumerate(fresh, 1):
        plan["id"] = f"p{i}"
        prev = olds.get(plan["label"]) or {}
        plan["look_id"] = prev.get("look_id")
        plan["voice_key"] = prev.get("voice_key", plan.get("voice_key"))  # 用户选过的音色保留
    return fresh


def voice_plan(asset, clip, episode_index: int | None = None) -> dict | None:
    """这一段这个角色该用哪条规划的声音：手动选了形象就用那套形象对应的规划，否则按集。
    只看音色，不要求那一套已经出了图（声音和图各管各的）。"""
    plans = normalize_plans(getattr(asset, "look_plans", None))
    if not plans:
        return None
    entry = look_map(clip).get(str(getattr(asset, "id", ""))) if clip is not None else None
    if entry:
        look = resolve_look(asset, entry)
        if look:
            plan = _bound_plan(plans, look["id"], episode_index)
            if plan:
                return plan
    return _stage_at(plans, episode_index)


class VoiceAsset:
    """角色的声音替身：voice_key 换成这一套的音色、不带上传的声音（那是另一个年龄段的），其余照原素材。"""

    __slots__ = ("_asset", "voice_key", "audio_url", "voice_ref_url")

    def __init__(self, asset, voice_key: str):
        object.__setattr__(self, "_asset", asset)
        object.__setattr__(self, "voice_key", voice_key)
        object.__setattr__(self, "audio_url", None)
        object.__setattr__(self, "voice_ref_url", None)

    def __getattr__(self, name: str) -> Any:
        return getattr(object.__getattribute__(self, "_asset"), name)

    def __setattr__(self, name: str, value: Any) -> None:
        raise AttributeError("VoiceAsset is read-only")


def voice_asset(asset, clip, episode_index: int | None = None):
    """出片配声音用：指定音色时使用音色库样本；跟随角色时保留角色的上传参考音。"""
    plan = voice_plan(asset, clip, episode_index)
    key = (plan or {}).get("voice_key")
    if key:
        return VoiceAsset(asset, key)
    return asset


def clip_reference_sources(asset, clip, episode_index: int) -> tuple[str, str, str]:
    """分集和手动形象生效后的参考图、上传样音和音色，用于判断成片是否需要更新。"""
    from app.services.voice_ref import uploaded_voice_url

    voice = voice_asset(asset, clip, episode_index)
    upload = uploaded_voice_url(voice) or ""
    return effective_image_url(asset, clip, episode_index), upload, "" if upload else (voice.voice_key or "")


_AGE_WORDS = re.compile(r"[0-9一二三四五六七八九十两]+\s*岁|幼年|童年|孩童|儿时|少年时|老年|垂暮|中年|婴儿|襁褓")


def plan_changes_age(asset, plan: dict) -> bool:
    """这一套和角色主图是不是不同年龄段（幼年 / 少年 / 老年）。是的话补图时不能拿主图当参考 ——
    实测（陆云幼年）带上十八岁的主图当参考，出图模型连年龄也照抄，七八岁画成了少年。"""
    return bool(_AGE_WORDS.search(f"{plan.get('label') or ''} {plan.get('desc') or ''}"))


def plan_description(asset, plan: dict) -> str:
    """给这套形象出图用的描述：这一套的年龄、体型和服装放最前面（出图模板的【主体】按它定），
    后面接角色主描述里不变的脸型、五官和气质。"""
    base = str(getattr(asset, "description", "") or "").strip()
    cut = base.find("；性格")
    if cut >= 0:
        base = base[:cut]
    own = str(plan.get("desc") or "").strip().rstrip("。；; ")
    return (f"{own}（本套形象「{plan.get('label') or ''}」：年龄、身高体型、发型和服装以这一句为准）。"
            f"不变的特征：{base.rstrip('。；; ')}。")


def pending_plan(asset) -> dict | None:
    """还没出图（或绑的那套图被删了）的第一条规划。"""
    plans = normalize_plans(getattr(asset, "look_plans", None))
    if len(plans) < 2:
        return None
    looks = {x["id"] for x in normalize_looks(getattr(asset, "looks", None), getattr(asset, "image_url", None))}
    for plan in plans:
        if not plan.get("look_id") or plan["look_id"] not in looks:
            return plan
    return None
