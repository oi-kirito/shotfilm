"""连续性台账：按集、按场维护「世界状态」，逐项比较上下镜衔接。

只读结构化字段（shots[].start_state / end_state / direction / scene_* / transition_type），
不依赖提示词正文的语言或格式，也不调用任何模型 —— 全部是纯函数，可离线测试。

台账记录：
- 角色：位置锚点、坐站姿态、画面左右、朝向、视线、左右手持物、造型、伤势、是否在画内；
- 道具：状态（开合 / 破损）、归属、持有人与持物手、位置；
- 场景：场景名 / 场次、时段、主光、天气、门窗、锚点物；
- 机位：轴线侧别（direction.camera_side）、覆盖类型、主体。

衔接类型（每个镜头边界一种）：
- continuous   同机位连续：上一镜尾帧就是本镜真首帧（U24 Hybrid）；
- cut          同场切镜：不当首帧，只作场景状态参考；保持轴线与左右关系；
- scene_change 换场：重新建立开场，只继承造型、伤势、道具损坏；
- time_jump    时间跳跃：重新建立开场，造型、伤势作为参考继承。
"""

from __future__ import annotations

import hashlib
import json
import re
from copy import deepcopy

KINDS = ("continuous", "cut", "scene_change", "time_jump")
KIND_LABELS = {
    "continuous": "同机位连续",
    "cut": "同场切镜",
    "scene_change": "换场",
    "time_jump": "时间跳跃",
}
_KIND_ALIASES = {
    "continuous": "continuous", "continue": "continuous", "continued": "continuous",
    "连续": "continuous", "同机位连续": "continuous", "接续": "continuous",
    "cut": "cut", "切镜": "cut", "同场切镜": "cut", "切机位": "cut",
    "scene_change": "scene_change", "scene": "scene_change", "换场": "scene_change",
    "time_jump": "time_jump", "jump": "time_jump", "时间跳跃": "time_jump", "时间跳转": "time_jump",
}
SAME_SCENE_KINDS = ("continuous", "cut")

# 已由 clip_prompt.continuity_issues 逐字校验过的项：生成后修复时不重复报
EXISTING_VALIDATOR_RULES = frozenset({
    "hand_mismatch", "hand_swap", "prop_vanished", "costume", "injury",
    "prop_owner",
})

SEVERITY_ORDER = {"error": 0, "warn": 1, "info": 2}

POSTURE_LABELS = {
    "lying": "躺/卧", "kneeling": "跪", "crouching": "蹲",
    "sitting": "坐", "standing": "站", "walking": "走动",
}
_POSTURE_GROUP = {"standing": "upright", "walking": "upright"}
_TIME_LABELS = {"dawn": "清晨", "day": "白天", "dusk": "傍晚", "night": "夜"}
_SIDE_LABELS = {"left": "画左", "center": "画中", "right": "画右"}
_SIDE_RANK = {"left": -1, "center": 0, "right": 1}


# --------------------------------------------------------------------------- 文本工具
def _s(value) -> str:
    if value is None or isinstance(value, (dict, list, tuple, set)):
        return ""
    return str(value).strip()


def _key(value) -> str:
    return re.sub(r"[\s，,。．.；;、：:（）()\[\]【】\"'“”‘’!！?？…—\-]+", "", _s(value)).lower()


def normalize_kind(value) -> str:
    return _KIND_ALIASES.get(_s(value).lower(), "")


def _edge(shot: dict, edge: str) -> dict:
    value = shot.get(edge) if isinstance(shot, dict) else None
    return value if isinstance(value, dict) else {}


def _edge_characters(shot: dict, edge: str) -> list[dict]:
    return [
        c for c in _edge(shot, edge).get("characters") or []
        if isinstance(c, dict) and _s(c.get("character_name"))
    ]


def _edge_props(shot: dict, edge: str) -> list[dict]:
    return [
        p for p in _edge(shot, edge).get("props") or []
        if isinstance(p, dict) and _s(p.get("prop_name"))
    ]


def _direction(shot: dict) -> dict:
    value = shot.get("direction") if isinstance(shot, dict) else None
    return value if isinstance(value, dict) else {}


def _flow(shot: dict) -> list[str]:
    flow = shot.get("performance_flow")
    if isinstance(flow, list):
        return [_s(x) for x in flow if _s(x)]
    return [_s(flow)] if _s(flow) else []


def _character_state_text(shot: dict, name: str) -> str:
    for item in shot.get("character_states") or []:
        if isinstance(item, dict) and _s(item.get("character_name")) == name:
            return _s(item.get("state"))
    return ""


_CLAUSE_SPLIT = re.compile(r"[，,。；;、\n]")
_SENTENCE_SPLIT = re.compile(r"[。；;\n]")


def _clauses(text: str, *, fine: bool = True) -> list[str]:
    parts = (_CLAUSE_SPLIT if fine else _SENTENCE_SPLIT).split(text or "")
    return [p.strip() for p in parts if p.strip()]


def _shot_names(shot: dict) -> list[str]:
    names: list[str] = []
    for edge in ("start_state", "end_state"):
        for c in _edge_characters(shot, edge):
            if c["character_name"] not in names:
                names.append(_s(c["character_name"]))
    for item in shot.get("character_states") or []:
        if isinstance(item, dict) and _s(item.get("character_name")) and _s(item["character_name"]) not in names:
            names.append(_s(item["character_name"]))
    return names


# --------------------------------------------------------------------------- 姿态
_POSTURE_PATTERNS = (
    ("lying", re.compile(r"躺|仰卧|侧卧|俯卧|趴(?:在|着|伏|下)|倒在地|倒地|卧(?:床|在|倒)")),
    ("kneeling", re.compile(r"跪")),
    ("crouching", re.compile(r"蹲")),
    ("sitting", re.compile(r"坐(?!标|落|骑|视|实|镇)|落座|就座|入座")),
    ("standing", re.compile(r"站|立(?:于|在|着|定|正)|伫立|直立|起身|起立|挺立")),
    ("walking", re.compile(r"走(?:向|到|进|出|近|来|去|过|动|回)|行走|踱步|奔跑|跑(?:向|到|进|出|来|去)|迈步")),
)
_POSTURE_NEGATION = ("准备", "即将", "将要", "想要", "欲", "试图", "打算", "未", "没有", "不再", "没")


def posture_of(text: str, *, last: bool = False) -> str:
    """从一段描述里取姿态；开场取第一个、结束取最后一个。「准备起身」不算已经站起。"""
    text = _s(text)
    if not text:
        return ""
    hits: list[tuple[int, str]] = []
    for label, pattern in _POSTURE_PATTERNS:
        for match in pattern.finditer(text):
            before = text[max(0, match.start() - 3):match.start()]
            if any(word in before for word in _POSTURE_NEGATION):
                continue
            hits.append((match.start(), label))
    if not hits:
        return ""
    hits.sort()
    return hits[-1][1] if last else hits[0][1]


def posture_group(posture: str) -> str:
    return _POSTURE_GROUP.get(posture, posture)


def _named_clause_text(text: str, name: str, names: list[str]) -> str:
    """只取点到该人物的子句；本镜只有一个人物时整段都算他的。"""
    if not text:
        return ""
    if len(names) <= 1:
        return text
    parts = [c for c in _clauses(text) if name in c]
    return "；".join(parts)


def _character_posture(shot: dict, record: dict, *, end: bool, names: list[str]) -> tuple[str, bool]:
    """(姿态, 是否显式)。显式 = 写在 start_state/end_state 的 position / posture 字段里。"""
    explicit = posture_of(" ".join([_s(record.get("posture")), _s(record.get("position"))]), last=end)
    if explicit:
        return explicit, True
    name = _s(record.get("character_name"))
    if end:
        sources = [*reversed(_flow(shot)), _character_state_text(shot, name)]
    else:
        sources = [_s(shot.get("opening_composition")), *(_flow(shot)[:1]), _character_state_text(shot, name)]
    for source in sources:
        found = posture_of(_named_clause_text(source, name, names), last=end)
        if found:
            return found, False
    return "", False


# --------------------------------------------------------------------------- 画面左右
_SIDE_TOKENS = (
    ("left", re.compile(r"画面左|画左|左侧|左边|左半|左前|左中|左后|左三分|frame left|screen left", re.I)),
    ("right", re.compile(r"画面右|画右|右侧|右边|右半|右前|右中|右后|右三分|frame right|screen right", re.I)),
    ("center", re.compile(r"画面中央|画面中间|画面正中|居中|正中|中前|中中|中后")),
)


def side_of(text: str, name: str) -> str:
    """同一子句内离人物名最近的画框方位词；找不到返回空串。"""
    best: tuple[int, str] | None = None
    for clause in _clauses(text):
        start = clause.find(name)
        while start >= 0:
            end = start + len(name)
            for side, pattern in _SIDE_TOKENS:
                for match in pattern.finditer(clause):
                    if match.start() >= end:
                        distance = match.start() - end
                    elif match.end() <= start:
                        distance = start - match.end()
                    else:
                        continue
                    if best is None or distance < best[0]:
                        best = (distance, side)
            start = clause.find(name, end)
    return best[1] if best else ""


def _screen_sides(shot: dict, names: list[str], *, end: bool) -> dict[str, tuple[str, bool]]:
    """{角色: (画框左右, 是否来自过肩机位方案)}。开场看 opening_composition，结束看 composition。"""
    sides: dict[str, tuple[str, bool]] = {}
    direction = _direction(shot)
    foreground = _s(direction.get("foreground_character"))
    fg_side = _s(direction.get("foreground_side"))
    subject = _s(direction.get("subject"))
    if direction.get("coverage") == "ots" and foreground and fg_side in ("left", "right"):
        sides[foreground] = (fg_side, True)
        if subject and subject != foreground:
            sides[subject] = ("right" if fg_side == "left" else "left", True)
    texts = (
        [_s(shot.get("composition")), _s(shot.get("opening_composition"))]
        if end else
        [_s(shot.get("opening_composition")), _s(shot.get("composition"))]
    )
    for name in names:
        if name in sides:
            continue
        for text in texts:
            side = side_of(text, name)
            if side:
                sides[name] = (side, False)
                break
    return sides


# --------------------------------------------------------------------------- 朝向、时段、天气、门窗
def facing_class(text: str) -> str:
    t = _s(text)
    if not t:
        return ""
    if re.search(r"背对镜头|背向镜头|背朝镜头|背影", t):
        return "away"
    if re.search(r"面向镜头|正对镜头|面朝镜头|朝向镜头|正面朝镜头", t):
        return "camera"
    if re.search(r"(?:朝|向|面朝|面向|转向)(?:画面)?左", t):
        return "left"
    if re.search(r"(?:朝|向|面朝|面向|转向)(?:画面)?右", t):
        return "right"
    match = re.search(r"(?:面向|面朝|朝向|转向|对着|看向|背对)([\u4e00-\u9fa5A-Za-z]{1,8})", t)
    if match:
        prefix = "back:" if t[match.start():match.start() + 2] == "背对" else "to:"
        return prefix + match.group(1)
    return ""


_TIME_PATTERNS = (
    ("dawn", re.compile(r"清晨|早晨|黎明|拂晓|破晓|早上|晨光|凌晨")),
    ("dusk", re.compile(r"傍晚|黄昏|日落|暮色|薄暮|夕阳|落日|入暮")),
    ("night", re.compile(r"夜|晚上|深夜|午夜|晚间|入夜")),
    ("day", re.compile(r"白天|上午|中午|正午|午后|下午|白昼|晌午|日间|^日$|^昼$")),
)


def time_bucket(text: str) -> str:
    t = _s(text)
    for bucket, pattern in _TIME_PATTERNS:
        if pattern.search(t):
            return bucket
    return ""


_WEATHER_PATTERNS = (
    ("雨", re.compile(r"雨(?!伞|衣|靴)")),
    ("雪", re.compile(r"雪")),
    ("雾", re.compile(r"雾")),
    ("晴", re.compile(r"晴")),
)


def weather_of(*texts: str) -> list[str]:
    joined = " ".join(_s(t) for t in texts)
    return [label for label, pattern in _WEATHER_PATTERNS if pattern.search(joined)]


_OPEN_WORDS = "推开|打开|敞开|开着|大开|半开|半掩|虚掩|开启|拉开|洞开"
_CLOSE_WORDS = "关上|关着|关好|紧闭|合上|关闭|拉上|掩上|带上|阖上|锁上|锁着"
_OPENING_NOUN = r"(店门|房门|木门|铁门|大门|屋门|院门|车门|柜门|门|窗户|窗子|窗帘|窗)"
_OPENING_AFTER = re.compile(_OPENING_NOUN + r"(?:被|已|已经|仍|还|仍然|依旧)?[^，。；、\s]{0,3}?(" + _OPEN_WORDS + "|" + _CLOSE_WORDS + ")")
_OPENING_BEFORE = re.compile(r"(" + _OPEN_WORDS + "|" + _CLOSE_WORDS + r")了?" + _OPENING_NOUN)


def _opening_class(word: str) -> str:
    return "open" if re.fullmatch(_OPEN_WORDS, word) else "closed"


def _opening_noun(noun: str) -> str:
    if "窗帘" in noun:
        return "窗帘"
    if "窗" in noun:
        return "窗"
    if noun in ("车门", "柜门"):
        return noun
    return "门"


def openings_of(text: str) -> list[tuple[int, str, str]]:
    """[(位置, 门/窗/窗帘, open/closed)]，按出现顺序。"""
    found: list[tuple[int, str, str]] = []
    t = _s(text)
    for match in _OPENING_AFTER.finditer(t):
        found.append((match.start(), _opening_noun(match.group(1)), _opening_class(match.group(2))))
    for match in _OPENING_BEFORE.finditer(t):
        found.append((match.start(), _opening_noun(match.group(2)), _opening_class(match.group(1))))
    found.sort()
    return found


# --------------------------------------------------------------------------- 持物与道具状态
_EMPTY_HAND = re.compile(r"^(空手|空|无|无物|没有|未持物|无持物|none|empty|null)$", re.I)


def norm_hand(value) -> str:
    text = _s(value)
    head = re.split(r"[（(，,；;]", text, maxsplit=1)[0].strip()
    if not head:
        return ""
    if head.startswith("空手") or _EMPTY_HAND.match(head):
        return "空手"
    return head


def _same_item(a: str, b: str) -> bool:
    ka, kb = _key(a), _key(b)
    return bool(ka and kb) and (ka == kb or ka in kb or kb in ka)


_PROP_OPEN = re.compile(r"打开|翻开|敞开|掀开|拆开|开着|展开|摊开|开启|揭开|拉开")
_PROP_CLOSED = re.compile(r"合上|合着|关上|关着|合拢|闭合|关闭|封好|盖上|盖着|折起|合起")
_PROP_BROKEN = re.compile(r"碎|破|断|裂|撕|烧焦|烧毁|损坏|折断|变形|弯折")
_PROP_INTACT = re.compile(r"完好|完整|崭新|无损|复原|如新")


def prop_classes(state: str) -> dict[str, str]:
    """把道具状态归成 openness（open/closed）与 integrity（broken/intact）两类。"""
    text = _s(state)
    out: dict[str, str] = {}
    opened = [m.start() for m in _PROP_OPEN.finditer(text)]
    closed = [m.start() for m in _PROP_CLOSED.finditer(text)]
    if opened or closed:
        out["openness"] = "open" if (max(opened) if opened else -1) > (max(closed) if closed else -1) else "closed"
    if _PROP_INTACT.search(text):
        out["integrity"] = "intact"
    elif _PROP_BROKEN.search(text):
        out["integrity"] = "broken"
    return out


# --------------------------------------------------------------------------- 台账
def empty_ledger() -> dict:
    return {"scene": {}, "camera": {}, "characters": {}, "props": {}, "shot": "", "shot_count": 0}


def _shot_label(shot: dict, fallback: str = "") -> str:
    return _s(shot.get("_label")) or fallback


def _scene_of(shot: dict) -> dict:
    direction = _direction(shot)
    scene = {
        "name": _s(shot.get("scene_name")),
        "scene_id": _s(direction.get("scene_id")),
        "time": _s(shot.get("scene_time")),
        "time_bucket": time_bucket(shot.get("scene_time")) or time_bucket(shot.get("scene_description")),
        "lighting": _s(direction.get("scene_lighting")),
        "axis": _s(direction.get("scene_axis")),
        "anchors": _s(shot.get("scene_anchors")),
        "weather": weather_of(shot.get("scene_time"), shot.get("scene_description")),
    }
    return {k: v for k, v in scene.items() if v}


def apply_transition(ledger: dict, kind: str) -> dict:
    """按衔接类型重置台账。同机位连续 / 同场切镜不重置任何物理状态。"""
    out = deepcopy(ledger)
    if kind in SAME_SCENE_KINDS or not kind:
        return out
    characters = {}
    for name, rec in out["characters"].items():
        kept = {key: rec[key] for key in ("costume", "injury") if rec.get(key)}
        soft = ["costume"] if kept.get("costume") else []
        if kind == "time_jump" and kept.get("injury"):
            soft.append("injury")
        if kept:
            kept["soft"] = soft
            kept["in_frame"] = False
            characters[name] = kept
    out["characters"] = characters
    props = {}
    for name, rec in out["props"].items():
        kept = {key: rec[key] for key in ("state", "owner", "openness", "integrity") if rec.get(key)}
        if kind == "time_jump":
            kept.pop("openness", None)
        if kept:
            kept["soft"] = ["owner"] + (["state"] if kind == "time_jump" else [])
            props[name] = kept
    out["props"] = props
    out["scene"] = {}
    out["camera"] = {}
    return out


def _absorb_edge(ledger: dict, shot: dict, edge: str, names: list[str]) -> None:
    end = edge == "end_state"
    characters = ledger["characters"]
    props = ledger["props"]
    for record in _edge_characters(shot, edge):
        name = _s(record["character_name"])
        rec = characters.setdefault(name, {})
        for key in ("position", "facing", "gaze_target", "costume", "injury"):
            value = _s(record.get(key))
            if value:
                rec[key] = value
                if key in (rec.get("soft") or []):
                    rec["soft"] = [x for x in rec["soft"] if x != key]
        posture, explicit = _character_posture(shot, record, end=end, names=names)
        if posture:
            rec["posture"] = posture
            rec["posture_explicit"] = explicit
        for hand in ("left_hand", "right_hand"):
            value = norm_hand(record.get(hand))
            if not value:
                continue
            previous = rec.get(hand)
            rec[hand] = value
            if previous and previous != "空手" and not _same_item(previous, value):
                for prop_name, prop in props.items():
                    if prop.get("holder") == name and _same_item(prop_name, previous) and prop.get("hand") == hand:
                        prop.pop("holder", None)
                        prop.pop("hand", None)
            if value != "空手":
                key = next((k for k in props if _same_item(k, value)), value)
                prop = props.setdefault(key, {})
                prop["holder"] = name
                prop["hand"] = hand
        rec["in_frame"] = True
    for record in _edge_props(shot, edge):
        name = _s(record["prop_name"])
        prop = next((v for k, v in props.items() if _same_item(k, name)), None)
        if prop is None:
            prop = props.setdefault(name, {})
        for key in ("state", "owner", "location"):
            value = _s(record.get(key))
            if value:
                prop[key] = value
        prop.update(prop_classes(record.get("state")))
        if prop.get("soft"):
            prop["soft"] = [x for x in prop["soft"] if not _s(record.get(x))]
    # 手里的道具若在本边界被放下，持有人随之清空
    for prop_name, prop in props.items():
        holder = prop.get("holder")
        if not holder or holder not in characters:
            continue
        hand = prop.get("hand")
        current = characters[holder].get(hand or "")
        if current is not None and not _same_item(current, prop_name):
            prop.pop("holder", None)
            prop.pop("hand", None)


def advance(ledger: dict, shot: dict, *, kind: str = "", label: str = "") -> dict:
    """先按衔接类型重置，再吸收本镜开场状态，最后用结束状态推进。返回新台账。"""
    out = apply_transition(ledger, kind) if ledger.get("shot_count") else deepcopy(ledger)
    names = _shot_names(shot)
    _absorb_edge(out, shot, "start_state", names)
    _absorb_edge(out, shot, "end_state", names)
    end_names = {_s(c["character_name"]) for c in _edge_characters(shot, "end_state")}
    start_names = {_s(c["character_name"]) for c in _edge_characters(shot, "start_state")}
    in_frame = end_names or start_names
    for name, rec in out["characters"].items():
        rec["in_frame"] = name in in_frame
    sides = _screen_sides(shot, sorted(in_frame), end=True)
    for name, rec in out["characters"].items():
        if name in sides:
            rec["screen_side"] = sides[name][0]
        elif not rec.get("in_frame"):
            rec.pop("screen_side", None)
    direction = _direction(shot)
    subject = _s(direction.get("subject"))
    gaze = _s(direction.get("gaze_direction"))
    if subject and subject in out["characters"] and gaze:
        out["characters"][subject]["gaze_direction"] = gaze
    scene = {**out.get("scene", {}), **_scene_of(shot)}
    openings = dict(scene.get("openings") or {})
    for _pos, noun, state in openings_of(" ".join([_s(shot.get("opening_composition")), _s(shot.get("scene_description"))])):
        openings[noun] = state
    for _pos, noun, state in openings_of("；".join([*_flow(shot), _s(shot.get("visual_content")), _s(shot.get("scene_state_change"))])):
        openings[noun] = state
    if openings:
        scene["openings"] = openings
    change = _s(shot.get("scene_state_change"))
    if change and re.search(r"雨停|雨停了|放晴|雪停", change):
        scene["weather"] = [w for w in scene.get("weather", []) if w not in ("雨", "雪")]
    out["scene"] = scene
    camera = {
        "side": _s(direction.get("camera_side")),
        "coverage": _s(direction.get("coverage")),
        "subject": subject,
        "scene_id": _s(direction.get("scene_id")),
        "shot_size": _s(shot.get("shot_size")),
    }
    out["camera"] = {k: v for k, v in camera.items() if v}
    out["shot"] = label or _shot_label(shot)
    out["shot_count"] = int(out.get("shot_count") or 0) + 1
    out["last_shot"] = {
        key: shot.get(key) for key in ("scene_name", "scene_time", "transition_type", "shot_size", "direction")
        if shot.get(key) not in (None, "", {})
    }
    return out


# --------------------------------------------------------------------------- 衔接类型
_FRAMING_KEYS = ("scene_id", "coverage", "subject", "camera_side", "foreground_character", "shoulder", "foreground_side")


def _size_class(size: str) -> str:
    s = _s(size).split("转")[0]
    if not s:
        return ""
    if any(k in s for k in ("特写", "近景")):
        return "close"
    if any(k in s for k in ("全景", "远景")):
        return "wide"
    return "medium"


def classify(prev_shot: dict | None, cur_shot: dict, *, prev_key: str = "", cur_key: str = "",
             override: str = "") -> dict:
    """判定一个边界的衔接类型：手动 > 分镜声明的 transition_type > 台账推断。"""
    manual = normalize_kind(override)
    if manual:
        return {"kind": manual, "source": "manual", "reason": "已手动指定"}
    if not prev_shot:
        return {"kind": "scene_change", "source": "inferred", "reason": "本集第一个镜头，重新建立开场"}
    declared = normalize_kind(cur_shot.get("transition_type"))
    reason = _s(cur_shot.get("transition_reason"))
    prev_scene, cur_scene = _s(prev_shot.get("scene_name")), _s(cur_shot.get("scene_name"))
    prev_time = time_bucket(prev_shot.get("scene_time"))
    cur_time = time_bucket(cur_shot.get("scene_time"))
    scene_differs = bool(prev_scene and cur_scene and prev_scene != cur_scene)
    prev_id, cur_id = _s(_direction(prev_shot).get("scene_id")), _s(_direction(cur_shot).get("scene_id"))
    scene_id_differs = bool(prev_id and cur_id and prev_id != cur_id)
    time_differs = bool(prev_time and cur_time and prev_time != cur_time)
    if declared in ("scene_change", "time_jump"):
        return {"kind": declared, "source": "declared",
                "reason": reason or "分镜声明了换场 / 时间跳跃，但没有写原文依据"}
    if scene_differs:
        return {"kind": "scene_change", "source": "inferred",
                "reason": f"场景名从「{prev_scene}」变为「{cur_scene}」"
                + (f"，但分镜声明的是{KIND_LABELS[declared]}" if declared else "")}
    if time_differs and not declared:
        # 声明同场（continuous / cut）却换了时段：保留声明，由 diff 报「时段跳变」
        return {"kind": "time_jump", "source": "inferred",
                "reason": f"时段从「{_s(prev_shot.get('scene_time'))}」变为「{_s(cur_shot.get('scene_time'))}」"}
    if scene_id_differs:
        return {"kind": "scene_change", "source": "inferred", "reason": f"场次从 {prev_id} 变为 {cur_id}"}
    if declared == "continuous":
        return {"kind": "continuous", "source": "declared", "reason": reason or "分镜声明为连续动作"}
    if declared == "cut":
        return {"kind": "cut", "source": "declared", "reason": reason or "分镜声明为同场切机位"}
    pk, ck = _s(prev_key), _s(cur_key)
    if pk and ck and pk == ck:
        framing_same = all(
            _direction(prev_shot).get(k) == _direction(cur_shot).get(k) for k in _FRAMING_KEYS
        )
        sizes = _size_class(prev_shot.get("shot_size")), _size_class(cur_shot.get("shot_size"))
        if framing_same and not (sizes[0] and sizes[1] and sizes[0] != sizes[1]):
            return {"kind": "continuous", "source": "inferred", "reason": "同一连续机位组，构图与景别一致"}
    if not (prev_scene and cur_scene):
        return {"kind": "cut", "source": "inferred", "reason": "缺少场景名，按同场切镜处理"}
    return {"kind": "cut", "source": "inferred", "reason": "同一场景、时段，切换机位"}


STRATEGIES = {
    "continuous": {
        "first_frame": "previous_tail", "scene_state_reference": False, "depends_on_previous": True,
        "inherit": ["位置", "姿态", "朝向", "持物", "造型", "伤势", "道具状态", "光线时段", "轴线"],
        "summary": "上一镜尾帧直接作为本镜真首帧（U24 Hybrid），本镜等上一镜成片后再提交",
    },
    "cut": {
        "first_frame": "none", "scene_state_reference": True, "depends_on_previous": False,
        "inherit": ["位置", "姿态", "持物", "造型", "伤势", "道具状态", "光线时段", "轴线与左右关系"],
        "summary": "不接首帧、直接采用新构图；上一镜尾帧作为场景状态参考，保持轴线和人物左右关系",
    },
    "scene_change": {
        "first_frame": "none", "scene_state_reference": False, "depends_on_previous": False,
        "inherit": ["造型", "伤势", "道具损坏状态"],
        "summary": "重新建立开场，只继承造型、伤势和道具损坏等跨场状态",
    },
    "time_jump": {
        "first_frame": "none", "scene_state_reference": False, "depends_on_previous": False,
        "inherit": ["造型（参考）", "伤势（参考）", "道具损坏状态"],
        "summary": "重新建立开场；造型、伤势作为参考继承，位置和时段按新时间点重写",
    },
}


def strategy(kind: str) -> dict:
    data = STRATEGIES.get(kind) or STRATEGIES["cut"]
    return {"kind": kind, "label": KIND_LABELS.get(kind, kind), **deepcopy(data)}


# --------------------------------------------------------------------------- diff
def _conflict(rule, severity, field, label, subject, previous, current, suggestion, *, fuzzy=False, shot="") -> dict:
    return {
        "rule": rule, "severity": severity, "field": field, "label": label, "subject": subject,
        "previous": _s(previous), "current": _s(current), "suggestion": suggestion,
        "fuzzy": bool(fuzzy), "shot": shot,
    }


def _anchor_words(position: str, anchors: list[str]) -> set[str]:
    return {a for a in anchors if a and a in position}


_ACTIONS = {
    "sit": re.compile(r"坐下|落座|坐到|坐回|坐了下来|入座|就座"),
    "stand": re.compile(r"起身|站起|站了起来|起立"),
}


def _actor_of(clause: str, names: list[str], fallback: str, at: int | None = None) -> str:
    """找动作的主语。同一子句里有多个人名时（「林川坐下，抬头看苏晚」），取动词前离得最近的那个。"""
    present = [n for n in dict.fromkeys(names) if n and n in clause]
    if len(present) == 1:
        return present[0]
    if not present:
        return fallback
    if at is None or at < 0:
        return ""
    best, best_pos = "", -1
    for n in present:
        pos = clause.rfind(n, 0, at)
        if pos > best_pos:
            best, best_pos = n, pos
    return best


def _repetition_conflicts(ledger: dict, shot: dict, shot_label: str) -> list[dict]:
    """下一镜重演上一镜已经完成的动作：再次坐下 / 起身 / 开门 / 拿起已在手里的道具。"""
    out: list[dict] = []
    names = _shot_names(shot)
    start_names = [_s(c["character_name"]) for c in _edge_characters(shot, "start_state")]
    fallback = start_names[0] if len(start_names) == 1 else (names[0] if len(names) == 1 else "")
    steps = _flow(shot)[:2] or ([_s(shot.get("visual_content"))] if _s(shot.get("visual_content")) else [])
    text = "；".join(steps)
    if not text:
        return out
    chars = ledger.get("characters") or {}
    for clause_index, clause in enumerate(_clauses(text, fine=False)):
        before_all = "；".join(_clauses(text, fine=False)[:clause_index])
        for action, pattern in _ACTIONS.items():
            match = pattern.search(clause)
            if not match:
                continue
            actor = _actor_of(clause, list(chars) + names, fallback, match.start())
            rec = chars.get(actor) if actor else None
            if not rec or not rec.get("posture"):
                continue
            prior = before_all + clause[:match.start()]
            group = posture_group(rec["posture"])
            if action == "sit" and rec["posture"] == "sitting" and not _ACTIONS["stand"].search(prior):
                out.append(_conflict("repeat_action", "error", "performance_flow", "动作重复", actor,
                                     f"上一镜结束时已{POSTURE_LABELS['sitting']}着", match.group(0),
                                     "上一镜已坐下，本镜不要再演「坐下」；从坐着的状态直接接动作",
                                     fuzzy=not rec.get("posture_explicit"), shot=shot_label))
            if action == "stand" and group == "upright" and not _ACTIONS["sit"].search(prior):
                out.append(_conflict("repeat_action", "error", "performance_flow", "动作重复", actor,
                                     "上一镜结束时已站着", match.group(0),
                                     "上一镜已起身，本镜不要再演「起身 / 站起」",
                                     fuzzy=not rec.get("posture_explicit"), shot=shot_label))
    openings = (ledger.get("scene") or {}).get("openings") or {}
    for pos, noun, state in openings_of(text):
        prior_state = openings.get(noun)
        if not prior_state or prior_state != state:
            continue
        verb_region = text[pos:pos + 8]
        if re.search(r"推开|打开|拉开|关上|合上|带上|阖上|锁上", verb_region):
            out.append(_conflict("repeat_action", "error", "performance_flow", "动作重复", noun,
                                 f"{noun}已{'开着' if state == 'open' else '关着'}", verb_region.strip("；，"),
                                 f"上一镜结束时{noun}已经{'打开' if state == 'open' else '关上'}，本镜不要重演",
                                 shot=shot_label))
    props = ledger.get("props") or {}
    for prop_name, prop in props.items():
        holder = prop.get("holder")
        if holder:
            for match in re.finditer(r"(拿起|捡起|取出|掏出|抓起|拾起|拿出)了?" + re.escape(prop_name), text):
                clause = next((c for c in _clauses(text, fine=False) if match.group(0) in c), text)
                actor = _actor_of(clause, list(chars) + names, fallback, clause.find(match.group(0)))
                if actor == holder:
                    out.append(_conflict("repeat_action", "error", "performance_flow", "动作重复", actor,
                                         f"{prop_name}已在{holder}手中", match.group(0),
                                         f"{holder}上一镜已拿着{prop_name}，本镜不要再演拿取", shot=shot_label))
        openness = prop.get("openness")
        if openness:
            verbs = r"(打开|翻开|掀开|拆开|展开)" if openness == "open" else r"(合上|关上|合拢|盖上)"
            match = re.search(verbs + r"了?" + re.escape(prop_name), text)
            if match:
                out.append(_conflict("repeat_action", "error", "performance_flow", "动作重复", prop_name,
                                     f"{prop_name}已{'打开' if openness == 'open' else '合上'}", match.group(0),
                                     f"上一镜结束时{prop_name}已{'打开' if openness == 'open' else '合上'}，本镜不要重演",
                                     shot=shot_label))
    return out


def diff(ledger: dict, shot: dict, kind: str, *, shot_label: str = "") -> list[dict]:
    """把本镜 start_state 和台账逐项比较，输出冲突清单。"""
    label = shot_label or _shot_label(shot)
    out: list[dict] = []
    if not ledger.get("shot_count"):
        return out
    base = apply_transition(ledger, kind)
    same_scene = kind in SAME_SCENE_KINDS
    chars = base.get("characters") or {}
    names = _shot_names(shot)
    scene = base.get("scene") or {}
    anchors = [a.strip() for a in re.split(r"[、，,；;/]", _s(scene.get("anchors"))) if a.strip()]
    start_chars = _edge_characters(shot, "start_state")
    for record in start_chars:
        name = _s(record["character_name"])
        rec = chars.get(name)
        if not rec:
            continue
        soft = set(rec.get("soft") or [])
        # 姿态
        posture, explicit = _character_posture(shot, record, end=False, names=names)
        prev_posture = rec.get("posture")
        if same_scene and posture and prev_posture and posture_group(posture) != posture_group(prev_posture):
            both = explicit and rec.get("posture_explicit")
            out.append(_conflict(
                "posture", "error" if both else "warn", "position", "坐站姿态", name,
                POSTURE_LABELS.get(prev_posture, prev_posture), POSTURE_LABELS.get(posture, posture),
                f"上一镜结束时{name}是「{POSTURE_LABELS.get(prev_posture)}」，本镜开场应保持；"
                "需要改变姿态就在本镜动作里演出，只写进 end_state",
                fuzzy=not both, shot=label))
        # 持物手
        for hand, other in (("left_hand", "right_hand"), ("right_hand", "left_hand")):
            hand_label = "左手" if hand == "left_hand" else "右手"
            before = rec.get(hand, "")
            now = norm_hand(record.get(hand))
            if not before:
                continue
            severity = "warn" if hand in soft else "error"
            if not now:
                if before != "空手" and same_scene:
                    out.append(_conflict("hand_missing", "warn", hand, f"{hand_label}持物", name, before, "（未声明）",
                                         f"本镜没写{name}{hand_label}，按台账应继续拿着「{before}」", fuzzy=True, shot=label))
                continue
            if _same_item(before, now):
                continue
            if not same_scene:
                continue
            if now != "空手" and _same_item(rec.get(other, ""), now) and before != "空手":
                rule, title = "hand_swap", "道具换手"
            elif now == "空手" and before != "空手":
                held_elsewhere = norm_hand(record.get(other))
                rule = "hand_swap" if _same_item(held_elsewhere, before) else "prop_vanished"
                title = "道具换手" if rule == "hand_swap" else "道具凭空消失"
            elif now != "空手" and _same_item(rec.get(other, ""), now):
                rule, title = "hand_swap", "道具换手"
            else:
                rule, title = "hand_mismatch", f"{hand_label}持物"
            out.append(_conflict(rule, severity, hand, title, name, f"{hand_label}：{before}", f"{hand_label}：{now}",
                                 f"开场保持「{hand_label}：{before}」；换手、放下或拿起必须在本镜动作中演出，只更新 end_state",
                                 shot=label))
        # 造型、伤势
        for key, title in (("costume", "造型"), ("injury", "伤势")):
            before, now = _s(rec.get(key)), _s(record.get(key))
            if not before:
                continue
            if not now:
                if key == "injury" and not re.fullmatch(r"无|没有|无伤|无伤势|完好", before):
                    out.append(_conflict(key, "warn", key, title, name, before, "（未声明）",
                                         f"本镜没写{name}的伤势，按台账保留「{before}」", fuzzy=True, shot=label))
                continue
            if _key(before) == _key(now):
                continue
            severity = "warn" if key in soft else "error"
            out.append(_conflict(key, severity, key, title, name, before, now,
                                 f"保持「{before}」；原文明确更换或痊愈时再在动作中交代",
                                 fuzzy=severity == "warn", shot=label))
        if not same_scene:
            continue
        # 位置锚点（模糊）
        before, now = _s(rec.get("position")), _s(record.get("position"))
        if before and now and _key(before) != _key(now):
            wa, wb = _anchor_words(before, anchors), _anchor_words(now, anchors)
            if wa and wb and not (wa & wb):
                out.append(_conflict("position", "warn", "position", "站位锚点", name, before, now,
                                     "切镜只改变观察角度，人物世界位置不变；移动须在动作中演出",
                                     fuzzy=True, shot=label))
        if kind == "continuous":
            fa, fb = facing_class(rec.get("facing")), facing_class(record.get("facing"))
            if fa and fb and fa != fb:
                out.append(_conflict("facing", "warn", "facing", "身体朝向", name, rec.get("facing"), record.get("facing"),
                                     "同机位连续：开场朝向应与上一镜结束一致", fuzzy=True, shot=label))
            ga, gb = _s(rec.get("gaze_target")), _s(record.get("gaze_target"))
            if ga and gb and not _same_item(ga, gb):
                out.append(_conflict("gaze", "warn", "gaze_target", "视线方向", name, ga, gb,
                                     "同机位连续：开场视线应接上一镜结束时的注视对象", fuzzy=True, shot=label))
    if same_scene:
        out.extend(_axis_conflicts(base, shot, kind, label))
        out.extend(_scene_conflicts(base, shot, label))
        out.extend(_repetition_conflicts(base, shot, label))
    out.extend(_prop_conflicts(base, shot, kind, label))
    declared = normalize_kind(shot.get("transition_type"))
    if declared in ("scene_change", "time_jump") and not _s(shot.get("transition_reason")):
        out.append(_conflict("transition_reason", "warn", "transition_reason", "换场依据", "",
                             "", KIND_LABELS[declared], "换场 / 时间跳跃要写明原文依据，否则不能重置状态", shot=label))
    out.sort(key=lambda c: (SEVERITY_ORDER.get(c["severity"], 9), c["rule"]))
    return out


def _axis_conflicts(ledger: dict, shot: dict, kind: str, label: str) -> list[dict]:
    out: list[dict] = []
    chars = ledger.get("characters") or {}
    camera = ledger.get("camera") or {}
    direction = _direction(shot)
    prev_side, cur_side = _s(camera.get("side")), _s(direction.get("camera_side"))
    if prev_side == "A" and cur_side and cur_side not in ("A", "neutral"):
        out.append(_conflict("axis", "error", "direction.camera_side", "机位越轴", "",
                             "轴线 A 侧", cur_side, "同场所有有方向的机位留在轴线同一侧（A）", shot=label))
    start_names = [_s(c["character_name"]) for c in _edge_characters(shot, "start_state")] or _shot_names(shot)
    cur_sides = _screen_sides(shot, start_names, end=False)
    prev_sides = {
        name: rec.get("screen_side") for name, rec in chars.items()
        if rec.get("in_frame") and rec.get("screen_side") in _SIDE_RANK
    }
    neutral = "neutral" in (prev_side, cur_side)
    common = [n for n in cur_sides if n in prev_sides]
    reported = set()
    for i, a in enumerate(common):
        for b in common[i + 1:]:
            before = _SIDE_RANK[prev_sides[a]] - _SIDE_RANK[prev_sides[b]]
            after = _SIDE_RANK[cur_sides[a][0]] - _SIDE_RANK[cur_sides[b][0]]
            if before and after and (before > 0) != (after > 0) and (a, b) not in reported:
                reported.add((a, b))
                out.append(_conflict(
                    "screen_side", "warn" if neutral else "error", "composition", "人物左右互换（越轴）", f"{a}、{b}",
                    f"{a}{_SIDE_LABELS[prev_sides[a]]}、{b}{_SIDE_LABELS[prev_sides[b]]}",
                    f"{a}{_SIDE_LABELS[cur_sides[a][0]]}、{b}{_SIDE_LABELS[cur_sides[b][0]]}",
                    f"保持 {a} 在 {b} 的{'左' if before < 0 else '右'}侧；摄影机不越过轴线",
                    fuzzy=neutral, shot=label))
    if kind == "cut":
        subject = _s(direction.get("subject"))
        rec = chars.get(subject) if subject else None
        gaze = _s(direction.get("gaze_direction"))
        before = _s((rec or {}).get("gaze_direction"))
        if rec and before in ("left", "right") and gaze in ("left", "right") and before != gaze:
            out.append(_conflict("gaze", "warn", "direction.gaze_direction", "视线方向", subject,
                                 "看向画左" if before == "left" else "看向画右",
                                 "看向画左" if gaze == "left" else "看向画右",
                                 "同场同一人物看同一对象时，视线在画面中的方向保持一致", fuzzy=True, shot=label))
    return out


def _scene_conflicts(ledger: dict, shot: dict, label: str) -> list[dict]:
    out: list[dict] = []
    scene = ledger.get("scene") or {}
    current = _scene_of(shot)
    if scene.get("name") and current.get("name") and scene["name"] != current["name"]:
        out.append(_conflict("scene_name", "warn", "scene_name", "场景名", "", scene["name"], current["name"],
                             "衔接类型是同场，场景名应沿用；真的换场请把衔接类型改为换场", shot=label))
    before, after = scene.get("time_bucket"), current.get("time_bucket")
    if before and after and before != after:
        out.append(_conflict("time_of_day", "error", "scene_time", "时段跳变", "",
                             scene.get("time") or _TIME_LABELS[before], current.get("time") or _TIME_LABELS[after],
                             f"同场时段照抄「{scene.get('time') or _TIME_LABELS[before]}」；确实过了时间请改为时间跳跃并写依据",
                             shot=label))
    if (scene.get("lighting") and current.get("lighting") and scene.get("scene_id")
            and scene.get("scene_id") == current.get("scene_id") and _key(scene["lighting"]) != _key(current["lighting"])):
        out.append(_conflict("lighting", "warn", "direction.scene_lighting", "主光", "", scene["lighting"],
                             current["lighting"], "同一场次主光方向与光源不变", fuzzy=True, shot=label))
    w0, w1 = set(scene.get("weather") or []), set(current.get("weather") or [])
    if w0 and w1 and w0 != w1:
        out.append(_conflict("weather", "warn", "scene_description", "天气", "", "、".join(sorted(w0)),
                             "、".join(sorted(w1)), "同场天气不变；雨停等变化要在 scene_state_change 里交代",
                             fuzzy=True, shot=label))
    openings = scene.get("openings") or {}
    opening_text = " ".join([_s(shot.get("opening_composition")), _s(shot.get("scene_description"))])
    for _pos, noun, state in openings_of(opening_text):
        before_state = openings.get(noun)
        if before_state and before_state != state:
            out.append(_conflict("opening", "warn", "opening_composition", f"{noun}的开关", noun,
                                 "开着" if before_state == "open" else "关着", "开着" if state == "open" else "关着",
                                 f"上一镜结束时{noun}{'开着' if before_state == 'open' else '关着'}，开场应保持",
                                 fuzzy=True, shot=label))
    return out


def _prop_conflicts(ledger: dict, shot: dict, kind: str, label: str) -> list[dict]:
    out: list[dict] = []
    props = ledger.get("props") or {}
    for record in _edge_props(shot, "start_state"):
        name = _s(record["prop_name"])
        prior_name, prior = next(((k, v) for k, v in props.items() if _same_item(k, name)), (None, None))
        if not prior:
            continue
        soft = set(prior.get("soft") or [])
        now = prop_classes(record.get("state"))
        if prior.get("openness") and now.get("openness") and prior["openness"] != now["openness"]:
            severity = "warn" if kind == "time_jump" or "state" in soft else "error"
            out.append(_conflict("prop_state", severity, "props.state", "道具开合", name,
                                 prior.get("state") or prior["openness"], record.get("state"),
                                 f"「{name}」开场保持上一镜结束的开合状态；变化须在动作中演出",
                                 shot=label))
        if prior.get("integrity") == "broken" and now.get("integrity") == "intact":
            out.append(_conflict("prop_state", "warn" if kind == "time_jump" else "error", "props.state", "道具复原", name,
                                 prior.get("state"), record.get("state"),
                                 f"「{name}」已损坏，切镜 / 换场都不能复原", shot=label))
        owner_before, owner_now = _s(prior.get("owner")), _s(record.get("owner"))
        if owner_before and owner_now and not _same_item(owner_before, owner_now) and "owner" not in soft and kind in SAME_SCENE_KINDS:
            out.append(_conflict("prop_owner", "warn", "props.owner", "道具归属", name, owner_before, owner_now,
                                 "归属只在交接动作后改变", fuzzy=True, shot=label))
        holder = prior.get("holder")
        location = _s(record.get("location"))
        if kind in SAME_SCENE_KINDS and holder and location and holder not in location and not re.search(r"手", location):
            held_now = any(
                _same_item(norm_hand(c.get(h)), name)
                for c in _edge_characters(shot, "start_state") for h in ("left_hand", "right_hand")
            )
            if not held_now:
                out.append(_conflict("prop_location", "warn", "props.location", "道具位置", name,
                                     f"在{holder}手中", location, "道具从手里到别处要在动作中交代",
                                     fuzzy=True, shot=label))
    return out


# --------------------------------------------------------------------------- 汇总与文本
def conflict_text(c: dict) -> str:
    subject = f"{c['subject']} " if c.get("subject") else ""
    shot = f"{c['shot']} " if c.get("shot") else ""
    return f"{shot}{subject}{c['label']}：上一镜={c['previous'] or '（无）'}，本镜={c['current'] or '（无）'}；{c['suggestion']}"


def build_ledger(shots: list[dict], *, kinds: dict[int, str] | None = None) -> dict:
    """按顺序推进整串镜头。kinds[i] 可指定进入第 i 镜时的衔接类型（手动改过的边界）。"""
    ledger = empty_ledger()
    previous = None
    for index, shot in enumerate(shots):
        if not isinstance(shot, dict):
            continue
        kind = (kinds or {}).get(index) or (classify(previous, shot)["kind"] if previous else "scene_change")
        ledger = advance(ledger, shot, kind=kind)
        previous = shot
    return ledger


def check_shots(shots: list[dict], prev_shots: list[dict] | None = None, *, override: str = "",
                prev_key: str = "", first_key: str = "") -> list[dict]:
    """生成后检查：上一片段结尾 → 本片段第 1 镜，以及本片段内部各镜之间。"""
    prev_shots = [s for s in (prev_shots or []) if isinstance(s, dict)]
    ledger = build_ledger(prev_shots)
    previous = prev_shots[-1] if prev_shots else None
    conflicts: list[dict] = []
    for index, shot in enumerate(s for s in shots if isinstance(s, dict)):
        label = f"镜头{index + 1}"
        if previous is not None:
            kind = classify(previous, shot, prev_key=prev_key if index == 0 else "",
                            cur_key=first_key if index == 0 else "",
                            override=override if index == 0 else "")["kind"]
            conflicts.extend(diff(ledger, shot, kind, shot_label=label))
        else:
            kind = "scene_change"
        ledger = advance(ledger, shot, kind=kind)
        previous = shot
    return conflicts


def repair_conflicts(shots: list[dict], prev_shots: list[dict] | None = None, *, override: str = "",
                     prev_key: str = "", first_key: str = "") -> list[str]:
    """确定性的硬冲突（现有逐字校验没覆盖的项）。为空就不再调用模型复核。"""
    return [
        conflict_text(c)
        for c in check_shots(shots, prev_shots, override=override, prev_key=prev_key, first_key=first_key)
        if c["severity"] == "error" and not c["fuzzy"] and c["rule"] not in EXISTING_VALIDATOR_RULES
    ]


def needs_model_review(conflicts: list[dict]) -> bool:
    """只剩模糊提醒（文本推断的位置、朝向、视线等）时，才值得让文本模型复核。"""
    hard = any(c["severity"] == "error" and not c["fuzzy"] for c in conflicts)
    return not hard and any(c["fuzzy"] for c in conflicts)


def apply_override(shots: list[dict], override: str) -> bool:
    """手动指定的衔接类型写回本片段第 1 镜的 transition_type（换场补一句依据）。"""
    kind = normalize_kind(override)
    if not kind or not shots or not isinstance(shots[0], dict):
        return False
    first = shots[0]
    first["transition_type"] = kind
    if kind in ("scene_change", "time_jump") and not _s(first.get("transition_reason")):
        first["transition_reason"] = "用户在衔接标记中手动指定"
    return True


def snapshot(ledger: dict) -> dict:
    """给界面看的精简台账。"""
    chars = []
    for name, rec in (ledger.get("characters") or {}).items():
        chars.append({
            "name": name,
            "in_frame": bool(rec.get("in_frame")),
            "position": rec.get("position", ""),
            "posture": POSTURE_LABELS.get(rec.get("posture", ""), ""),
            "screen_side": _SIDE_LABELS.get(rec.get("screen_side", ""), ""),
            "facing": rec.get("facing", ""),
            "gaze": rec.get("gaze_target", ""),
            "left_hand": rec.get("left_hand", ""),
            "right_hand": rec.get("right_hand", ""),
            "costume": rec.get("costume", ""),
            "injury": rec.get("injury", ""),
        })
    props = []
    for name, rec in (ledger.get("props") or {}).items():
        holder = rec.get("holder")
        props.append({
            "name": name, "state": rec.get("state", ""), "owner": rec.get("owner", ""),
            "holder": f"{holder}{'左手' if rec.get('hand') == 'left_hand' else '右手'}" if holder else "",
            "location": rec.get("location", ""),
        })
    scene = ledger.get("scene") or {}
    openings = scene.get("openings") or {}
    return {
        "characters": chars,
        "props": props,
        "scene": {
            "name": scene.get("name", ""), "time": scene.get("time", ""),
            "lighting": scene.get("lighting", ""), "weather": "、".join(scene.get("weather") or []),
            "openings": "、".join(f"{k}{'开着' if v == 'open' else '关着'}" for k, v in openings.items()),
            "axis": scene.get("axis", ""),
        },
        "camera_side": (ledger.get("camera") or {}).get("side", ""),
        "shot": ledger.get("shot", ""),
    }


def brief(ledger: dict, kind: str = "", *, source: str = "") -> str:
    """生成提示词时给模型的硬约束：上一镜结束时每个人的位置、姿态、朝向、持物，以及光线时段。"""
    if not ledger.get("shot_count"):
        return ""
    base = apply_transition(ledger, kind) if kind else ledger
    lines = ["## 连续性台账（上一镜结束时的世界状态，硬约束）"]
    if kind:
        plan = strategy(kind)
        origin = {"manual": "用户手动指定", "declared": "分镜声明", "inferred": "台账推断"}.get(source, "")
        lines.append(f"本片段开场的衔接类型：{plan['label']}" + (f"（{origin}）" if origin else "") + f"。{plan['summary']}。")
        if kind in ("scene_change", "time_jump"):
            lines.append(
                "第 1 镜 transition_type 写 " + kind + "，transition_reason 写原文依据；"
                "位置、姿态、持物按新场景重新建立，只继承下列跨场状态。"
            )
        elif kind == "continuous":
            lines.append("第 1 镜 transition_type 写 continuous：开场画面就是上一镜最后一帧，不重新构图、不重演已完成动作。")
        else:
            lines.append("第 1 镜 transition_type 写 cut：直接采用新构图，物理状态全部保留，摄影机不越过轴线，人物左右关系不变。")
    scene = base.get("scene") or {}
    if kind in SAME_SCENE_KINDS or not kind:
        bits = []
        if scene.get("name"):
            bits.append(f"场景 {scene['name']}")
        if scene.get("time"):
            bits.append(f"时段「{scene['time']}」（scene_time 必须照抄这个词）")
        if scene.get("lighting"):
            bits.append(f"主光 {scene['lighting']}")
        if scene.get("weather"):
            bits.append("天气 " + "、".join(scene["weather"]))
        openings = scene.get("openings") or {}
        if openings:
            bits.append("门窗 " + "、".join(f"{k}{'开着' if v == 'open' else '关着'}" for k, v in openings.items()))
        if bits:
            lines.append("场景：" + "｜".join(bits))
        camera = base.get("camera") or {}
        if camera.get("side") == "A" or scene.get("axis"):
            lines.append("机位：摄影机在轴线 A 侧" + (f"（{scene['axis']}）" if scene.get("axis") else "") + "，切镜不越轴。")
    people = []
    for name, rec in (base.get("characters") or {}).items():
        parts = []
        if rec.get("position"):
            parts.append(f"位置 {rec['position']}")
        if rec.get("posture"):
            parts.append(f"姿态 {POSTURE_LABELS.get(rec['posture'], rec['posture'])}")
        if rec.get("screen_side") and rec.get("in_frame"):
            parts.append(f"画面 {_SIDE_LABELS.get(rec['screen_side'], '')}")
        if rec.get("facing"):
            parts.append(f"朝向 {rec['facing']}")
        if rec.get("gaze_target"):
            parts.append(f"视线 {rec['gaze_target']}")
        for hand, title in (("left_hand", "左手"), ("right_hand", "右手")):
            if rec.get(hand):
                parts.append(f"{title} {rec[hand]}")
        for key, title in (("costume", "造型"), ("injury", "伤势")):
            if rec.get(key):
                parts.append(f"{title} {rec[key]}" + ("（参考）" if key in (rec.get("soft") or []) else ""))
        if parts:
            people.append(f"- {name}{'' if rec.get('in_frame', True) else '（画外）'}：" + "；".join(parts))
    if people:
        lines.append("人物：")
        lines.extend(people)
    items = []
    for name, rec in (base.get("props") or {}).items():
        parts = []
        if rec.get("state"):
            parts.append(f"状态 {rec['state']}")
        if rec.get("holder"):
            parts.append(f"在{rec['holder']}{'左手' if rec.get('hand') == 'left_hand' else '右手'}")
        elif rec.get("location"):
            parts.append(f"位置 {rec['location']}")
        if rec.get("owner"):
            parts.append(f"归属 {rec['owner']}")
        if parts:
            items.append(f"- {name}：" + "；".join(parts))
    if items:
        lines.append("道具：")
        lines.extend(items)
    done = []
    for name, rec in (base.get("characters") or {}).items():
        if rec.get("posture") == "sitting":
            done.append(f"{name}已坐下")
        elif rec.get("posture") in ("standing",) and kind in SAME_SCENE_KINDS:
            done.append(f"{name}已站着")
    for noun, state in ((scene.get("openings") or {}) if kind in SAME_SCENE_KINDS or not kind else {}).items():
        done.append(f"{noun}已{'打开' if state == 'open' else '关上'}")
    for name, rec in (base.get("props") or {}).items():
        if rec.get("holder"):
            done.append(f"{rec['holder']}已拿着{name}")
    if done and (kind in SAME_SCENE_KINDS or not kind):
        lines.append("已完成的动作（本片段不得重演）：" + "、".join(done))
    lines.append(
        "要求：本片段第 1 镜 start_state 中上述人物的 position（写明坐 / 站等姿态）、left_hand、right_hand、"
        "costume、injury 与台账一致；需要改变的，在本镜动作中演出后只写进 end_state。"
    )
    return "\n" + "\n".join(lines)


# --------------------------------------------------------------------------- 出片顺序与失效
def render_order(boundaries: list[dict]) -> dict:
    """boundaries: [{"clip_id", "kind"}] 按片段顺序；kind 是该片段与上一段的衔接类型。

    同机位连续串成一条链（链内串行：后一段等前一段尾帧），链与链之间可以并行。
    """
    chains: list[list[str]] = []
    for index, item in enumerate(boundaries):
        clip_id = item["clip_id"]
        if index and item.get("kind") == "continuous" and chains:
            chains[-1].append(clip_id)
        else:
            chains.append([clip_id])
    waves: list[list[str]] = []
    for chain in chains:
        for depth, clip_id in enumerate(chain):
            while len(waves) <= depth:
                waves.append([])
            waves[depth].append(clip_id)
    depends = {
        item["clip_id"]: boundaries[index - 1]["clip_id"]
        for index, item in enumerate(boundaries) if index and item.get("kind") == "continuous"
    }
    return {"chains": chains, "waves": waves, "depends_on": depends}


def invalidation(kind: str, previous: dict, current: dict) -> dict:
    """上一镜重出 / 换版本后，依赖它尾帧的本镜是否还接得上。

    previous: {"tail", "video", "status"}；current: {"video", "status", "submitted_first_frame",
    "submitted_state_reference", "submitted": bool}。
    """
    if not current.get("video"):
        return {"status": "none", "message": ""}
    if current.get("status") == "stale":
        return {"status": "stale", "message": "本镜成片已过期（上一镜或本镜的稿件 / 成片变了），需要重出"}
    if kind == "continuous":
        used = _s(current.get("submitted_first_frame"))
        tail = _s(previous.get("tail"))
        if not previous.get("video"):
            return {"status": "suspect", "message": "上一镜还没有成片，本镜首帧没有可接的尾帧"}
        if used and tail and used != tail:
            return {"status": "suspect", "message": "上一镜已重新生成或换了版本，本镜首帧仍是旧尾帧，衔接可能失效"}
        if not current.get("submitted"):
            return {"status": "unknown", "message": "找不到本镜的提交记录，无法确认首帧是否接的当前尾帧"}
        if not used:
            return {"status": "suspect", "message": "本镜出片时没有接上一镜尾帧（当时上一镜可能还没成片）"}
        return {"status": "ok", "message": "本镜首帧就是上一镜当前尾帧"}
    if kind == "cut":
        used = _s(current.get("submitted_state_reference"))
        tail = _s(previous.get("tail"))
        if used and tail and used != tail:
            return {"status": "suspect", "message": "上一镜已变化，本镜出片时的状态参考是旧画面"}
        if current.get("submitted") and not used:
            return {"status": "missing_reference", "message": "本镜出片时没有带上一镜的状态参考"}
    return {"status": "ok", "message": ""}


def ack_signature(conflicts: list[dict], *, video: str = "", prev_tail: str = "", kind: str = "") -> str:
    payload = json.dumps({
        "c": [[c["rule"], c["subject"], c["previous"], c["current"]] for c in conflicts],
        "v": video, "t": prev_tail, "k": kind,
    }, ensure_ascii=False, sort_keys=True)
    return hashlib.sha1(payload.encode("utf-8")).hexdigest()[:16]


def junction_status(*, has_shots: bool, conflicts: list[dict], invalid: dict, verify: dict | None,
                    has_videos: bool, acked: bool, notes: list[str]) -> tuple[str, str]:
    """绿：一致；黄：有提醒或未核验；红：有冲突或已失效；灰：还没有分镜结构。"""
    if not has_shots:
        return "gray", "还没有生成提示词，台账无法比较"
    if invalid.get("status") == "stale":
        return "red", invalid["message"]
    errors = [c for c in conflicts if c["severity"] == "error"]
    warns = [c for c in conflicts if c["severity"] == "warn"]
    verify_status = (verify or {}).get("status")
    if acked:
        return "green", "已确认忽略本处提醒"
    if invalid.get("status") == "suspect":
        return "red", invalid["message"]
    if errors:
        return "red", f"{len(errors)} 处冲突"
    verify_message = _s((verify or {}).get("message"))
    review = (verify or {}).get("review") if isinstance((verify or {}).get("review"), dict) else {}
    review_errors = [c for c in review.get("conflicts") or [] if isinstance(c, dict) and c.get("severity") == "error"]
    if verify_status == "failed":
        return "red", "抽帧核验：" + (verify_message or "起止没有接上")
    if review.get("status") == "conflicts" and review_errors:
        return "red", f"AI 复核：{len(review_errors)} 处冲突"
    if warns:
        return "yellow", f"{len(warns)} 处提醒"
    if notes:
        return "yellow", notes[0]
    if has_videos and verify_status in VERIFY_YELLOW:
        return "yellow", "抽帧核验：" + (verify_message or "有提醒")
    if review.get("status") == "conflicts" and review.get("conflicts"):
        return "yellow", f"AI 复核：{len(review['conflicts'])} 处提醒"
    if has_videos and verify_status != "passed":
        return "yellow", "已出片，衔接画面未核验"
    if invalid.get("status") in ("unknown", "missing_reference"):
        return "yellow", invalid["message"]
    return "green", "台账一致" + ("，抽帧核验通过" if verify_status == "passed" else "")


VERIFY_YELLOW = ("warn", "unavailable", "error")


BREAK_REASON = "这里设了断点：不接上一段尾帧，「连续生成」到这里停"


def boundary_kind(prev_shots: list[dict] | None, cur_shots: list[dict] | None, *, override: str = "",
                  prev_key: str = "", cur_key: str = "", auto: dict | None = None,
                  breakpoint: bool = False) -> dict:
    """一个片段边界的衔接类型 {kind, source, reason}（boundary_report 和抽帧核验共用同一口径）。

    auto：官方 H3 模式按片段边界算好的自动类型（comic.official_auto_verdict）；没手动指定时优先用它。
    breakpoint（p12 长链拆分 C）：用户手动设的断点，最优先。手动类型是切镜 / 换场 / 时间跳跃的照旧，
    其余按同场切镜（和出片口径 comic._effective_override 一致）。
    """
    if breakpoint:
        kind = normalize_kind(override)
        return {"kind": kind if kind in ("cut", "scene_change", "time_jump") else "cut",
                "source": "manual", "reason": BREAK_REASON}
    if isinstance(auto, dict) and normalize_kind(auto.get("kind")) and not normalize_kind(override):
        return {"kind": normalize_kind(auto.get("kind")), "source": str(auto.get("source") or "inferred"),
                "reason": str(auto.get("reason") or "")}
    prev_shots = [s for s in prev_shots or [] if isinstance(s, dict)]
    cur_shots = [s for s in cur_shots or [] if isinstance(s, dict)]
    if prev_shots and cur_shots:
        return classify(prev_shots[-1], cur_shots[0], prev_key=prev_key, cur_key=cur_key, override=override)
    if normalize_kind(override):
        return {"kind": normalize_kind(override), "source": "manual", "reason": "已手动指定"}
    if prev_key and cur_key and prev_key == cur_key:
        return {"kind": "continuous", "source": "inferred", "reason": "同一连续机位组"}
    return {"kind": "cut", "source": "inferred", "reason": "还没有分镜结构，暂按同场切镜"}


def current_verify(verify: dict | None, *, kind: str, previous_media: dict, current_media: dict) -> dict | None:
    """存下的抽帧核验结果还算不算数（services/junction_verify.py 写进
    project.config_json.clip_junctions[clip_id].verify）。

    - 本镜成片、上一镜尾帧、上一镜成片、衔接类型任一变了 → 作废，显示「未核验」（前端会自动排一次重新核验）；
    - 换场 / 时间跳跃本来就不比画面：两段都出片了就直接算通过，不用等核验任务。
    两段没有都出片 → None。
    """
    has_videos = bool(previous_media.get("video") and current_media.get("video"))
    if not has_videos:
        return None
    if isinstance(verify, dict) and verify.get("status"):
        same = (verify.get("video") == current_media.get("video")
                and verify.get("prev_tail") == previous_media.get("tail")
                and ("prev_video" not in verify or verify.get("prev_video") == previous_media.get("video"))
                and (not verify.get("kind") or verify.get("kind") == kind))
        if same:
            return verify
    if kind in ("scene_change", "time_jump"):
        return {"status": "passed", "method": "rule", "kind": kind,
                "message": "换场 / 时间跳跃：重新建立开场，不比画面"}
    return {"status": "unverified", "message": "未核验"}


_WEAK_REASONS = ("缺少场景名", "还没有分镜结构")


def junction_uncertain(verdict: dict, *, has_shots: bool, will_use_tail: bool | None) -> tuple[bool, str]:
    """衔接判断拿不准：只靠缺省规则猜出来的，或出片规则没算出来。只用来标黄提示，不改判定。"""
    if verdict.get("source") != "inferred" or not has_shots:
        return False, ""
    reason = _s(verdict.get("reason"))
    if any(word in reason for word in _WEAK_REASONS):
        return True, "衔接拿不准（" + reason + "）；生成提示词后会重新判断"
    if will_use_tail is None:
        return True, "衔接拿不准（出片规则暂时算不出要不要接尾帧）；生成提示词后会重新判断"
    return False, ""


def boundary_report(*, prev_shots: list[dict], cur_shots: list[dict], prior_shots: list[dict] | None = None,
                    override: str = "", prev_key: str = "", cur_key: str = "",
                    previous_media: dict | None = None, current_media: dict | None = None,
                    verify: dict | None = None, ack: str = "", will_use_tail: bool | None = None,
                    auto: dict | None = None, breakpoint: bool = False) -> dict:
    """一个片段边界的完整报告（纯函数）。prior_shots = 上一片段之前的所有镜头（含上一片段）。"""
    prev_shots = [s for s in prev_shots or [] if isinstance(s, dict)]
    cur_shots = [s for s in cur_shots or [] if isinstance(s, dict)]
    history = [s for s in (prior_shots if prior_shots is not None else prev_shots) if isinstance(s, dict)]
    previous_media = previous_media or {}
    current_media = current_media or {}
    has_shots = bool(prev_shots and cur_shots)
    cur_first = cur_shots[0] if cur_shots else {}
    verdict = boundary_kind(prev_shots, cur_shots, override=override, prev_key=prev_key, cur_key=cur_key, auto=auto,
                            breakpoint=breakpoint)
    kind = verdict["kind"]
    ledger = build_ledger(history)
    conflicts = diff(ledger, cur_first, kind, shot_label="本片段第 1 镜") if has_shots else []
    plan = strategy(kind)
    notes: list[str] = []
    if will_use_tail is not None:
        if kind == "continuous" and not will_use_tail:
            notes.append("按衔接类型应接上一镜尾帧，但出片规则判定不接（机位组号、景别或人物不同）；可手动改为同机位连续")
        if kind != "continuous" and will_use_tail:
            notes.append("出片时会把上一镜尾帧当首帧，但本处判定不是同机位连续")
    # 分镜写了「连续」、出片规则却判定不接：只给建议，不改判定规则
    declared = normalize_kind(cur_first.get("transition_type")) if has_shots else ""
    suggest_kind = ""
    if (declared == "continuous" and will_use_tail is False
            and not normalize_kind(override) and not breakpoint):  # 用户手动定过衔接类型 / 设了断点就不再建议
        suggest_kind = "continuous"
        tip = "分镜写了「连续」，但出片规则判定不接上一镜尾帧；建议改成同机位连续"
        notes = [n for n in notes if not n.startswith("按衔接类型应接上一镜尾帧")]
        notes.insert(0, tip)
    uncertain, uncertain_reason = junction_uncertain(verdict, has_shots=has_shots, will_use_tail=will_use_tail)
    if uncertain and not suggest_kind:
        notes.append(uncertain_reason)
    invalid = invalidation(kind, previous_media, current_media)
    has_videos = bool(previous_media.get("video") and current_media.get("video"))
    signature = ack_signature(conflicts, video=_s(current_media.get("video")), prev_tail=_s(previous_media.get("tail")), kind=kind)
    acked = bool(ack) and ack == signature
    verify = current_verify(verify, kind=kind, previous_media=previous_media, current_media=current_media)
    color, text = junction_status(has_shots=has_shots, conflicts=conflicts, invalid=invalid, verify=verify,
                                  has_videos=has_videos, acked=acked, notes=notes)
    return {
        "kind": kind, "kind_label": KIND_LABELS.get(kind, kind), "source": verdict["source"], "reason": verdict["reason"],
        "strategy": plan, "conflicts": conflicts, "notes": notes, "invalidation": invalid,
        "status": color, "status_text": text, "verify": verify, "acked": acked, "signature": signature,
        "needs_review": needs_model_review(conflicts),
        "uncertain": uncertain, "uncertain_reason": uncertain_reason if uncertain else "",
        "suggest_kind": suggest_kind,
        "breakpoint": bool(breakpoint),
        "ledger": snapshot(apply_transition(ledger, kind) if has_shots else ledger),
        "brief": brief(ledger, kind, source=verdict["source"]) if has_shots else "",
    }
