"""11-25 P7-A：素材别名 —— 剧本里对同一个角色 / 场景 / 道具的其他叫法（店主、周老板、后间）。

全部零调用：别名来自剧本分析时模型填的 aliases、素材详情里手填，或「从小传找」的正则。
写稿（官方英文稿【角色信息】）、补引用（_official_alias_refs / _collect_clip_asset_refs）、
剧本内联胶囊（inline_asset_refs）、提交前 @别名 → @正式名 都用这里。
"""
from __future__ import annotations

import re

# 泛称：多个人都能这么叫，登记成别名只会认错人
GENERIC_ALIASES = frozenset({
    "男人", "女人", "老人", "少年", "少女", "孩子", "姑娘", "公子", "大人", "先生", "夫人", "小姐",
    "他", "她", "它", "我", "你", "我们", "他们", "她们", "众人", "路人", "主角", "对方", "那人", "此人",
    "男子", "女子", "老者", "青年", "妇人", "老头", "老太", "小孩", "客人", "掌柜的",
})
MAX_ALIASES = 8
MAX_ALIAS_LEN = 16
_SPLIT = re.compile(r"[、,，;；/\n|｜]+")
_TRIM = "「」『』“”\"'‘’（）()[]【】《》 \t"


def scene_light(period: str) -> str:
    period = str(period or "").strip().lower()
    if period in {"日", "日景", "日间", "白天", "白昼", "白日", "day"}:
        return "日"
    if period in {"夜", "夜景", "夜间", "夜晚", "深夜", "晚上", "夜里", "night"}:
        return "夜"
    return ""


def scene_period(period: str | None) -> str:
    """接戏只合并同义时段。深夜可以用夜景图，但不能把夜晚到深夜当成连续动作。"""
    value = str(period or "").strip()
    return value if value == "深夜" else scene_light(value) or value


def scene_variant(name: str) -> tuple[str, str]:
    """只认名称末尾独立的日夜标签，夜市、长安夜等地名保留原样。"""
    name = name.strip()
    match = re.fullmatch(r"(.+?)[·・•|｜/／—–_\s(（-]+([^\s（）()·・•|｜/／—–_-]+)[）)]?", name)
    if match and (light := scene_light(match[2])):
        return match[1].strip(), light
    return name, ""


def opposite_scene_light(previous: dict, current: dict) -> bool:
    """旧分镜可能只在场景名里标了日夜，明确写出的时段优先。"""
    def light(shot):
        period = str(shot.get("scene_time") or "").strip()
        if period:
            return scene_light(period)
        return scene_variant(str(shot.get("scene_name") or shot.get("scene") or ""))[1]

    return {light(previous), light(current)} == {"日", "夜"}


def normalize_aliases(values, *, name: str = "") -> list[str]:
    """字符串（顿号 / 逗号分隔）或列表 → 去重、去泛称、去掉和正式名相同的，最多 8 个。"""
    if values is None:
        return []
    if isinstance(values, str):
        items = _SPLIT.split(values)
    elif isinstance(values, (list, tuple, set)):
        items = [piece for value in values for piece in _SPLIT.split(str(value or ""))]
    else:
        return []
    base = str(name or "").strip()
    out: list[str] = []
    for raw in items:
        alias = raw.strip().strip(_TRIM)
        if (len(alias) < 2 or len(alias) > MAX_ALIAS_LEN or alias == base
                or alias in GENERIC_ALIASES or alias in out):
            continue
        out.append(alias)
        if len(out) >= MAX_ALIASES:
            break
    return out


_EXPLICIT = (r"(?:又称|人称|别名|别称|外号|绰号|诨号|小名|乳名|化名|尊称|被称为|被称作|被叫作|被叫做|被唤作"
             r"|称作|叫作|叫做|唤作)")
_CALL = r"(?:称|叫|唤|喊)[他她其]?(?:作|做|为)?"
_QUOTE = r"[「“\"『]([^「」“”\"『』\n]{1,8})[」”\"』]"
_QUOTED_AFTER = re.compile(
    r"(?:%s|%s)\s*[：:]?\s*%s((?:\s*[、,，或和与及/]\s*%s)*)" % (_EXPLICIT, _CALL, _QUOTE, _QUOTE))
_BARE_AFTER = re.compile(r"%s\s*[：:]?\s*(?:是|为)?([^\s，。；、,;：:（）()「」“”\"『』！？!?]{2,6})" % _EXPLICIT)


def aliases_from_bio(bio: str | None, name: str = "") -> list[str]:
    """从人物小传里找别名：「街坊都叫他『周老板』」「又称老周头」「外号“铁算盘”」。
    只认紧跟在称呼词后面的，免得把「他叫道『快跑』」这类台词当别名。"""
    text = str(bio or "")
    if not text.strip():
        return []
    found: list[str] = []
    for m in _QUOTED_AFTER.finditer(text):
        found.append(m.group(1))
        found += re.findall(_QUOTE, m.group(2) or "")
    for m in _BARE_AFTER.finditer(text):
        found.append(m.group(1))
    return normalize_aliases(found, name=name)


def _aliases_of(asset) -> list[str]:
    return normalize_aliases(getattr(asset, "aliases", None), name=str(getattr(asset, "name", "") or ""))


def alias_owner_map(assets) -> dict[str, str]:
    """登记过的别名 → 素材 id。和任一素材正式名相同、或被两个素材同时登记的都不算（认不准就不认）。"""
    items = list(assets or [])
    names = {str(getattr(a, "name", "") or "").strip() for a in items} - {""}
    owners: dict[str, set[str]] = {}
    for asset in items:
        for alias in _aliases_of(asset):
            owners.setdefault(alias, set()).add(str(asset.id))
    return {alias: next(iter(ids)) for alias, ids in owners.items() if len(ids) == 1 and alias not in names}


def alias_name_map(assets) -> dict[str, str]:
    """别名 → 素材正式名（给 clip_prompt.inline_asset_refs 用）。"""
    items = list(assets or [])
    by_id = {str(a.id): str(getattr(a, "name", "") or "").strip() for a in items}
    return {alias: by_id[aid] for alias, aid in alias_owner_map(items).items() if by_id.get(aid)}


def alias_note(asset) -> str:
    """【角色信息】行里放在冒号后面：「- @老周：（剧本里也叫：店主、周老板）六十上下…」。
    放冒号后面是因为 h3_official.annotate_assets 按第一个冒号取名字判断有没有定妆图。"""
    aliases = _aliases_of(asset)
    return f"（剧本里也叫：{'、'.join(aliases)}）" if aliases else ""


def asset_vocabulary(assets) -> set[str]:
    """有歧义的别名也要占位，防止其中的短名被单独认出。"""
    return {str(getattr(a, "name", "") or "").strip() for a in assets} - {""} | {
        alias for a in assets for alias in _aliases_of(a)
    }


DIALOGUE_TAG = re.compile(r"(<d>.*?</d>)", re.S)


def mentioned_names(text: str, names) -> set[str]:
    """按出现位置取最长名称。只写林老头土屋不代表林老头在场。"""
    text = DIALOGUE_TAG.sub("\n", text)
    candidates = sorted({name for name in names if name and name in text}, key=len, reverse=True)
    if not candidates:
        return set()
    return set(re.findall("|".join(map(re.escape, candidates)), text))


def _mention_pattern(assets):
    names = sorted(asset_vocabulary(assets), key=len, reverse=True)
    return re.compile("@(" + "|".join(map(re.escape, names)) + ")")


def canonical_mentions(text: str, assets, *, shots=()) -> str:
    """只规范视觉描述里的 @别名，台词原样保留。"""
    value = text or ""
    if "@" not in value:
        return value
    items = list(assets or [])
    amap = alias_name_map(items)
    # 同地点整段只有一种明确时段时才对齐旧稿的日夜图。日夜切换的片段保留每镜自己的引用。
    settings = {}
    for shot in shots or ():
        if not isinstance(shot, dict) or not shot.get("scene_name"):
            continue
        name = str(shot["scene_name"]).strip()
        base, tag = scene_variant(name)
        light = scene_light(shot.get("scene_time")) or tag
        settings.setdefault(base, set()).add((name, light))
    if not amap and not settings:
        return value
    scenes = {a.name for a in items if a.kind == "scene" and a.name} if settings else set()

    def replace(m):
        name = amap.get(m[1], m[1])
        if name in scenes:
            base, tag = scene_variant(name)
            selected = settings.get(base, ())
            if tag and len(selected) == 1:
                target, light = next(iter(selected))
                if light and light != tag:
                    return "@" + target
        return "@" + name

    pattern = _mention_pattern(items)
    parts = DIALOGUE_TAG.split(value)
    for i in range(0, len(parts), 2):
        parts[i] = pattern.sub(replace, parts[i])
    return "".join(parts)


def official_mention_ids(text: str, assets) -> list[str]:
    """只从视觉描述取明确的 @名称，按出现顺序绑图；同名时不靠数据库顺序猜。"""
    text = DIALOGUE_TAG.sub("\n", text or "")
    if "@" not in text:
        return []
    items = list(assets or [])
    owners = alias_owner_map(items)
    for a in items:
        name = str(getattr(a, "name", "") or "").strip()
        if name:
            aid = str(a.id)
            owners[name] = aid if owners.get(name, aid) == aid else ""
    return list(dict.fromkeys(aid for m in _mention_pattern(items).finditer(text) if (aid := owners.get(m[1]))))
