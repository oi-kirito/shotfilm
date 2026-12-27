"""U24 / MiniMax H3 快速英文编译：代码锁定骨架，模型只写中文单元的英文。

工作台稿（comic._assemble_h3_prompt）本身已是英文六段式骨架：段名、身份句、summary、
retention_analysis、[Shot N] 时间头与转场、人数 / 画外 / 防克隆句、对白整句（<d>、说话人、
(S1)、发声窗）、无字幕与声音规则都由代码生成。真正需要翻译的只有资产描述、分镜字段值
和声音条目。旧编译让模型把 7～8k 字整份重抄，绝大部分输出花在复制骨架上；这里把骨架原样
保留，只把中文单元打成 JSON 交给模型，一次返回后按原顺序拼回，再走同一套
validate_workbench_h3 校验。校验不过只重修出错的单元。
"""

from __future__ import annotations

import hashlib
import json
import re

from app.services.ark.text import chat
from app.services.h3_official import VOICEOVER_CLOSURE
from app.services.production_prompts import (
    EDIT_NOTES_SEPARATOR,
    SECTIONS,
    requests_subtitles,
    validate_workbench_h3,
)

# 11-23 晚：主体定义改成 SHUO 式「只取外观 + 多视图设定板」，无图道具锁定挪进 subject_definitions。
FAST_COMPILER_VERSION = "h3-fast-20261123-sheet"

_CJK = re.compile(r"[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\uff01-\uff5e\u3000-\u303f]")
_TAG = re.compile(r"<(?:Subject|Picture|Audio|Video) \d+>")
_TOKEN = re.compile(r"⟦T\d+⟧")
_HEADER = re.compile(r"^(" + "|".join(SECTIONS) + r"):[ \t]*", re.MULTILINE)
_SHOT_PREFIX = re.compile(
    r"^\[Shot \d+\] (?:\d+(?:\.\d+)?-\d+(?:\.\d+)? seconds\."
    r"|At \d+:\d{2}\.\d{3}, (?:<scenetrans> the camera cuts to|continue the preceding action in the same camera setup\.))"
)
_DIALOGUE = re.compile(
    r"(?:<Subject \d+> \([^()\n]*\)|the (?:off|on)-screen speaker [^()<>\n]+?) \((S\d+(?:,S\d+)*)\) says"
    rf"(?: in an off-screen voiceover)?: <d>.*?</d>(?:{re.escape(VOICEOVER_CLOSURE)})?"
    r"(?: Speak only within (\d+(?:\.\d+)?)-(\d+(?:\.\d+)?) seconds; keep the surrounding pauses for listening "
    r"and reaction, without repeating the line\.)?",
    re.DOTALL,
)
_SUBJECT_HEAD = re.compile(r"^(<Subject \d+> is [^,\n]+, the [^\n]*? shown in <Picture \d+>)(?:: |\.\s*)")
_SUBTITLE_REQUEST = re.compile(r"(?i)\b(?:add|render|generate|include)\b[^.\n]{0,40}\b(?:subtitles?|captions?)\b")
_FILM_REFERENCE = re.compile(r"\b(?:Primary cinematic reference|film reference)\s*:", re.IGNORECASE)

# 与英文规则重复的中文句：中文的直接删，带额外信息的换成英文等价句。
_REDUNDANT_ZH = (
    ("人体锁定：人数按每镜在场名单，每人只有完整的一副身体；严禁第三只手、重复手臂、断手或从衣袖、道具旁额外长出的手。", ""),
    ("所有开口必须逐字使用中文普通话念出 <d> 内的台词，严禁日语、英语、韩语、粤语、方言、自创台词或含混人声。",
     "Every spoken line is delivered verbatim in Mandarin Chinese exactly as tagged; no Japanese, English, "
     "Korean, Cantonese, dialect, invented lines or mumbled voices."),
    ("没有对白时禁止新增台词或可辨认词语；仅保留本镜明确写出的环境声与动作音效。", ""),
)

FAST_CONTRACT = """FAST COMPILE CONTRACT (this request only; it overrides any output-format instruction above)
The application has already locked every section header, reference label, identity clause, summary, retention line, shot header and cut time, cast-count sentence and tagged dialogue line. You write English only for the supplied units.
Return ONE JSON object that maps every unit id to its English text. No other keys, no Markdown, no commentary.
Unit types:
- shot: rewrite the Chinese shot plan as ONE concise English paragraph in playback order: exact framing, camera side and position, focus and visible cast; the observable action chain with the acting hand, prop handling and physical result; the visible emotional progression through gaze, breath, posture and small facial changes timed to the action; the camera plan with its timing; the landing state. Write each action once instead of repeating it as opening state, ending state and steps. Keep every fact, hand, count, direction, prop state and time value; drop field labels and director commentary. When lead is "cut_to", begin with a lowercase noun phrase that completes "the camera cuts to ...". Empty speech means a silent shot: all mouths stay still. Never quote, translate or paraphrase dialogue; the tagged lines are appended after your paragraph, and listeners never move their lips.
- phrase: faithful English translation of the description, same facts, no additions.
- sound: the listed ambience and physical sound events in one or two English sentences; no speech, voices or music unless listed.
Colours are facts: translate every colour word exactly (深灰 = dark gray, 朱红 = vermilion red) and never soften a dark prop into a pale, beige or translucent one.
Every unit: zero Chinese characters except the listed names, which stay exactly as written; keep every ⟦T1⟧-style token and every <Subject N>/<Picture N> tag unchanged; never add new tags, [Shot N] labels, MM:SS timestamps, subtitles, captions, on-screen text, film titles, people, props, sounds or music. Clothing belongs to the character reference; do not list it as a separate prop.
- glossary: when the payload has a "glossary", every listed Chinese term is rendered with exactly its English text. Keep garment type, colour and length exactly: a short jacket never becomes a robe, gown or long coat, and a long robe never becomes a jacket. Keep every "Wardrobe lock" and "Prop lock" sentence meaning intact."""

LIVE_ACTION_FAST = """LIVE-ACTION MEDIUM: photorealistic live-action film. Express lens, camera height and axis, motivated practical light and real material texture (skin pores, fabric weave, wet surfaces) as shootable results. Never use anime, cel-shaded, cartoon, stylized CG, 3D render or toon wording. Locked cast, hand ownership and prop states outrank any style idea. Name a film or director only if the unit already names one."""


# ------------------------------------------------------------------ 易错词术语表
# U24 实测：林川定妆是「靛蓝交领短褐」，成片穿成深色长袍。编译器把「短褐」这类
# 古装词交给模型自由翻译时容易变成 robe / gown；这里把易错词钉死，快速编译随请求
# 下发，单元校验时检查关键名词有没有丢；comic 也用它确定性地拼服装 / 道具锁定句。
TERM_GLOSSARY: dict[str, str] = {
    "交领短褐": "short cross-collar jacket (hip-length)",
    "短褐": "short cross-collar jacket (hip-length)",
    "短打": "short hip-length jacket",
    "短褂": "short hip-length jacket",
    "短袄": "short padded jacket (hip-length)",
    "短衫": "short hip-length top",
    "短衣": "short hip-length top",
    "交领短衫": "short cross-collar top (hip-length)",
    "长袍": "long robe",
    "长衫": "long gown",
    "道袍": "long Taoist robe",
    "斗篷": "cloak",
    "布裤": "cloth trousers",
    "长裤": "long trousers",
    "布裙": "cloth skirt",
    "麻布裙": "linen skirt",
    "厚底布鞋": "thick-soled cloth shoes",
    "布鞋": "cloth shoes",
    "布腰带": "cloth sash",
    "腰带": "sash",
    "织带": "woven sash",
    "交领": "cross-collar",
    "油纸伞": "oil-paper umbrella",
    "伞骨": "umbrella ribs",
    "伞柄": "umbrella handle",
    "竹柄": "bamboo handle",
    "束髻": "tied topknot",
    "低髻": "low bun",
}
COLOR_TERMS: dict[str, str] = {
    "靛蓝": "indigo", "炭灰": "charcoal-gray", "深灰": "dark gray", "浅灰": "light gray",
    "灰白": "gray-white", "米白": "off-white", "米黄": "cream-yellow", "赭褐": "ochre-brown",
    "深棕": "dark brown", "暗褐": "dark brown", "深褐": "dark brown", "灰褐": "gray-brown",
    "朱红": "vermilion red", "松石绿": "turquoise green", "藏青": "navy blue", "墨绿": "dark green",
    "黑": "black", "白": "white", "红": "red", "褐": "brown", "棕": "brown", "灰": "gray",
    "蓝": "blue", "绿": "green", "黄": "yellow", "紫": "purple", "青": "blue-green", "粉": "pink",
}
MATERIAL_TERMS: dict[str, str] = {
    "粗棉": "coarse cotton", "细棉": "fine cotton", "棉布": "cotton cloth", "粗麻": "coarse hemp",
    "麻布": "linen", "丝绸": "silk", "油纸": "oil-paper", "厚底": "thick-soled",
    "棉": "cotton", "麻": "hemp", "布": "cloth", "绸": "silk", "缎": "satin", "皮": "leather",
    "竹": "bamboo", "木": "wooden", "铜": "bronze",
}
SHORT_TOP_TERMS = ("短褐", "短打", "短褂", "短袄", "短衫", "短衣", "短上衣", "夹克", "短外套")
LONG_GARMENT_TERMS = ("长袍", "长衫", "道袍", "长裙", "斗篷", "大氅", "长衣", "长外套", "风衣", "袍")
# 关键名词：源文里有这个词，英文里必须出现对应的英文中心词，否则判为译错。
CRITICAL_HEADS: dict[str, str] = {
    "短褐": "jacket", "短打": "jacket", "短褂": "jacket", "短袄": "jacket",
    "短衫": "top", "长袍": "robe", "长衫": "gown", "油纸伞": "umbrella",
}
# 单字兜底：「棉布裤」先吃掉「棉布」后剩下的「裤」。
_GARMENT_CHARS: dict[str, str] = {"裤": "trousers", "鞋": "shoes", "袍": "robe", "裙": "skirt", "衫": "shirt", "靴": "boots"}
_ALL_TERMS = sorted({**_GARMENT_CHARS, **TERM_GLOSSARY, **COLOR_TERMS, **MATERIAL_TERMS}.items(),
                    key=lambda kv: -len(kv[0]))
_SKIP_CHARS = set("的色之")


def glossary_for(text: str) -> dict[str, str]:
    """text 里出现的术语（长词优先，被长词覆盖的短词不重复列）。"""
    found: dict[str, str] = {}
    covered = text or ""
    for zh, en in sorted(TERM_GLOSSARY.items(), key=lambda kv: -len(kv[0])):
        if zh in covered:
            found[zh] = en
            covered = covered.replace(zh, "\u0000")
    return found


def translate_terms(text: str) -> str | None:
    """只用术语表做确定性英译；有任何查不到的汉字就返回 None（交给模型翻）。"""
    text = (text or "").strip()
    if not text:
        return None
    words: list[str] = []
    index = 0
    while index < len(text):
        if text[index] in _SKIP_CHARS or text[index].isspace():
            index += 1
            continue
        for zh, en in _ALL_TERMS:
            if text.startswith(zh, index):
                words.append(en)
                index += len(zh)
                break
        else:
            return None
    english = " ".join(words)
    return english or None


def garment_length(text: str) -> str:
    """'short'：上身是短上衣且没有长袍类；'long'：有长袍类且没有短上衣；否则 ''。"""
    text = text or ""
    short = any(term in text for term in SHORT_TOP_TERMS)
    long = any(term in text for term in LONG_GARMENT_TERMS)
    if short and not long:
        return "short"
    if long and not short:
        return "long"
    return ""


def glossary_problem(source: str, english: str) -> str:
    """源文关键词的英文中心词丢了 → 返回问题描述；没问题返回 ''。"""
    lower = (english or "").lower()
    for zh, head in CRITICAL_HEADS.items():
        if zh in (source or "") and head not in lower:
            return f"mistranslated {zh}; use the glossary: {TERM_GLOSSARY.get(zh, head)}"
    if garment_length(source) == "short" and re.search(r"(?i)\b(?:robes?|gowns?|long coats?|kaftans?)\b", lower):
        return "turned a short jacket into a robe or gown; keep it a short hip-length jacket"
    if "道具锁定" in (source or ""):
        # 无图道具的中文锁定句：实测模型会缩成「保持设定的颜色和材质」，颜色全丢（挂钟、门铃）。
        missing = [en for en in prop_lock_colours(source) if not _colour_kept(en, lower)]
        if missing:
            return ("shortened the prop lock and dropped its colour (" + ", ".join(missing) + "); "
                    "keep every colour, material, size and shape detail of the prop")
    return ""


def prop_lock_colours(source: str) -> list[str]:
    """中文道具锁定句里写明的颜色（长词优先，不算固定尾句「不得变浅、变白」）。"""
    text = re.sub(r"不得变浅、变白或换成别的颜色。?", "", source or "")
    found: list[str] = []
    for zh, en in sorted(COLOR_TERMS.items(), key=lambda kv: -len(kv[0])):
        if zh in text:
            text = text.replace(zh, "\u0000")
            if en not in found:
                found.append(en)
    return found


def _colour_kept(colour: str, lower: str) -> bool:
    head = re.split(r"[ -]", colour)[-1]
    return any(word in lower for word in {head, head.replace("gray", "grey")})

def fast_system(h3_system: str, *, live_action: bool) -> str:
    """实际下发的系统提示词：后台可改的 H3 规则 + 精简契约（写实只加提炼规则，不拼 7.6 万字母提示词）。"""
    parts = [h3_system.strip(), FAST_CONTRACT]
    if live_action:
        parts.append(LIVE_ACTION_FAST)
    return "\n\n".join(part for part in parts if part)


def compile_key(source: str, pictures: list[str], system: str, known_names: list[str] | None,
                live_action: bool) -> str:
    """缓存键：会影响英文稿的全部输入。

    - source 是最终提交前的工作台稿（含 <Picture N> 编号、主体绑定、附加参考图行、保存的编辑）；
    - pictures 是最终参考图的有序 URL：增删、换序、换图都会变；
    - 首帧 / 尾帧不进键：U24 动态首尾帧不占 <Picture N>，编译器也看不到它们。
    """
    return hashlib.sha256(json.dumps(
        [FAST_COMPILER_VERSION, source, list(pictures), system, sorted(set(known_names or [])), bool(live_action)],
        ensure_ascii=False, separators=(",", ":"),
    ).encode("utf-8")).hexdigest()


def allowed_names(source: str, known_names: list[str] | None = None) -> list[str]:
    """和 validate_english_h3 同一口径：这些名字允许原样保留中文。"""
    names = list(known_names or [])
    names += re.findall(r"<Subject \d+> is ([^,\n]+), the ", source)
    names += re.findall(r"the (?:off|on)-screen speaker ([^\n(]+?) \(S\d+\)", source)
    names += re.findall(r"(?:^|[；;。\s])([\u3400-\u9fff]{2,12})在画外[，,]", source)
    return sorted({name.strip() for name in names if name and name.strip()}, key=len, reverse=True)


def _has_cjk(text: str, names: list[str]) -> bool:
    prose = re.sub(r"<d>.*?</d>", "", text, flags=re.DOTALL)
    for name in names:
        prose = prose.replace(name, "")
    prose = _TOKEN.sub("", prose)
    return bool(_CJK.search(prose))


def _sentences(text: str) -> list[str]:
    """按句切分且可原样拼回：英文句号后需空白，中文句号直接断。"""
    pieces, start = [], 0
    for match in re.finditer(r"[.!?](?=\s)|[。！？]", text):
        end = match.end()
        while end < len(text) and text[end] in " \t":
            end += 1
        pieces.append(text[start:end])
        start = end
    if start < len(text):
        pieces.append(text[start:])
    return [piece for piece in pieces if piece]


def _split_locked(text: str, names: list[str]) -> tuple[str, str, str]:
    """(前置锁定英文, 含中文的连续片段, 后置锁定英文)。"""
    parts = _sentences(text)
    flagged = [index for index, part in enumerate(parts) if _has_cjk(part, names)]
    if not flagged:
        return text.strip(), "", ""
    first, last = flagged[0], flagged[-1]
    return ("".join(parts[:first]).strip(), "".join(parts[first:last + 1]).strip(),
            "".join(parts[last + 1:]).strip())


def _join(*parts: str) -> str:
    return " ".join(part.strip() for part in parts if part and part.strip())


class FastPlan:
    """把工作台稿拆成锁定片段与待翻译单元；fill() 按原顺序拼回。"""

    def __init__(self, source: str, *, known_names: list[str] | None = None) -> None:
        main, _, edits = source.partition(EDIT_NOTES_SEPARATOR)
        self.source = main
        self.edits = edits.strip()
        for zh, en in _REDUNDANT_ZH:
            main = main.replace(" " + zh, (" " + en) if en else "").replace(zh, en)
        self.names = allowed_names(self.source, known_names)
        self.literals: list[str] = []
        for literal in re.findall(r"关键原文：([^；\n]+)", self.source):
            literal = literal.strip()
            if literal and literal not in self.literals:
                self.literals.append(literal)
        self.units: dict[str, dict] = {}
        self._layout: list = []  # str 片段或 ("unit", id)
        headers = list(_HEADER.finditer(main))
        if [match.group(1) for match in headers] != list(SECTIONS) or main[:headers[0].start()].strip():
            raise ValueError("H3 工作台稿不是完整六段式，无法快速编译")
        for index, match in enumerate(headers):
            end = headers[index + 1].start() if index + 1 < len(headers) else len(main)
            self._layout.append(main[match.start():match.end()])
            body = main[match.end():end]
            self._section(match.group(1), body)

    # ------------------------------------------------------------------ 拆分
    def _protect(self, text: str) -> str:
        for index, literal in enumerate(self.literals, 1):
            text = text.replace(literal, f"⟦T{index}⟧")
        return text

    def _unit(self, kind: str, text: str, **extra) -> tuple[str, str]:
        prefix = {"shot": "s", "phrase": "t", "sound": "a"}[kind]
        unit_id = f"{prefix}{sum(1 for key in self.units if key[0] == prefix) + 1}"
        self.units[unit_id] = {"type": kind, "text": self._protect(text), **extra}
        return ("unit", unit_id)

    def _plain(self, text: str, kind: str, **extra) -> list:
        lead, middle, tail = _split_locked(text, self.names)
        if not middle:
            return [text]
        out: list = []
        if lead:
            out += [lead, " "]
        out.append(self._unit(kind, middle, **extra))
        if tail:
            out += [" ", tail]
        return out

    def _section(self, name: str, body: str) -> None:
        leading = body[:len(body) - len(body.lstrip())]
        trailing = body[len(body.rstrip()):]
        core = body.strip()
        self._layout.append(leading)
        if name == "detailed_description":
            paragraphs = re.split(r"(\n\s*\n)", core)
            for piece in paragraphs:
                if not piece.strip():
                    self._layout.append(piece)
                elif piece.startswith("[Shot "):
                    self._shot(piece)
                else:
                    self._layout.extend(self._plain(piece, "phrase", section=name))
        elif name == "overall_soundscape":
            self._layout.extend(self._plain(core, "sound", section=name))
        else:
            lines = core.split("\n")
            for line_index, line in enumerate(lines):
                if line_index:
                    self._layout.append("\n")
                head = _SUBJECT_HEAD.match(line) if name == "subject_definitions" else None
                if head:
                    rest = line[head.end():]
                    sep = line[len(head.group(1)):head.end()]
                    if _has_cjk(rest, self.names):
                        self._layout.append(head.group(1) + ": ")
                        self._layout.extend(self._plain(rest, "phrase", section=name, subject=head.group(1)))
                    else:
                        self._layout.append(head.group(1) + sep + rest)
                else:
                    self._layout.extend(self._plain(line, "phrase", section=name))
        self._layout.append(trailing)

    def _shot(self, paragraph: str) -> None:
        prefix_match = _SHOT_PREFIX.match(paragraph)
        if not prefix_match:
            # 不认识的镜头头：整段按普通句子处理，[Shot N] 与时间仍原样保留在锁定部分。
            self._layout.extend(self._plain(paragraph, "phrase", section="detailed_description"))
            return
        prefix = prefix_match.group(0)
        body = paragraph[prefix_match.end():]
        speech, dialogue = [], []
        for match in _DIALOGUE.finditer(body):
            dialogue.append(match.group(0))
            speaker = match.group(1)
            who = re.match(r"<Subject \d+> \(([^()]*)\)|the (?:off|on)-screen speaker (.+?) \(", match.group(0))
            name = (who.group(1) or who.group(2) or "").strip() if who else ""
            window = f" {match.group(2)}-{match.group(3)}s" if match.group(2) else ""
            offscreen = " off-screen" if "off-screen" in match.group(0) else ""
            speech.append(f"{speaker} {name}{offscreen} speaks{window}")
        rest = _DIALOGUE.sub(" ", body)
        rest = re.sub(r"[ \t]{2,}", " ", rest).strip()
        lead, middle, tail = _split_locked(rest, self.names)
        if not middle:
            self._layout.append(paragraph)
            return
        shot_label = re.match(r"\[Shot \d+\]", prefix).group(0)
        cut = prefix.endswith("the camera cuts to")
        self._layout.append(prefix + " ")
        self._layout.append(self._unit(
            "shot", middle, shot=shot_label, lead="cut_to" if cut else "sentence", speech=speech,
        ))
        locked = _join(lead, tail, *dialogue)
        if locked:
            self._layout.append(" " + locked)

    # ------------------------------------------------------------------ 请求与拼回
    def request(self, unit_ids: list[str] | None = None) -> str:
        ids = unit_ids or list(self.units)
        payload = {
            "names": self.names,
            "units": [{"id": unit_id, **self.units[unit_id]} for unit_id in ids],
        }
        terms = glossary_for("\n".join(self.units[unit_id]["text"] for unit_id in ids))
        if terms:
            payload["glossary"] = terms
        if self.edits:
            payload["saved_edits"] = (
                "Apply these saved edits to the matching shot units, overriding conflicting draft prose; "
                "keep locked timing, references and dialogue:\n" + self.edits
            )
        return json.dumps(payload, ensure_ascii=False)

    def max_tokens(self, unit_ids: list[str] | None = None) -> int:
        total = 200
        for unit_id in unit_ids or list(self.units):
            text = self.units[unit_id]["text"]
            cjk = len(_CJK.findall(text))
            total += int(cjk * 1.1 + (len(text) - cjk) / 3.5) + (140 if self.units[unit_id]["type"] == "shot" else 20)
        return max(900, min(4000, total))

    def problems(self, english: dict[str, str], *, allow_film_reference: bool = False,
                 unit_ids: list[str] | None = None) -> dict[str, str]:
        issues: dict[str, str] = {}
        wanted = set(unit_ids) if unit_ids is not None else None
        for unit_id, unit in self.units.items():
            if wanted is not None and unit_id not in wanted:
                continue
            value = english.get(unit_id)
            if not isinstance(value, str) or not value.strip():
                issues[unit_id] = "missing"
                continue
            source = unit["text"]
            if _has_cjk(value, self.names):
                issues[unit_id] = "contains untranslated Chinese"
            elif set(_TOKEN.findall(source)) - set(_TOKEN.findall(value)):
                issues[unit_id] = "dropped a ⟦T⟧ token"
            elif set(_TAG.findall(source)) - set(_TAG.findall(value)):
                issues[unit_id] = "dropped a <Subject/Picture> tag"
            elif set(_TAG.findall(value)) - set(_TAG.findall(source)):
                issues[unit_id] = "added a reference tag"
            elif "<d>" in value or "</d>" in value or "[Shot" in value:
                issues[unit_id] = "contains dialogue tags or shot labels"
            elif re.search(r"\b\d{1,2}:\d{2}(?:\.\d+)?\b", value):
                issues[unit_id] = "contains an MM:SS timestamp"
            elif requests_subtitles(value):
                issues[unit_id] = "mentions rendering subtitles or captions; say 'no on-screen text' instead"
            elif not allow_film_reference and _FILM_REFERENCE.search(value):
                issues[unit_id] = "adds a film reference"
            elif glossary_problem(source, value):
                issues[unit_id] = glossary_problem(source, value)
        return issues

    def fill(self, english: dict[str, str]) -> str:
        out = []
        for part in self._layout:
            if isinstance(part, tuple):
                value = english[part[1]].strip()
                for index, literal in enumerate(self.literals, 1):
                    value = value.replace(f"⟦T{index}⟧", literal)
                out.append(value)
            else:
                out.append(part)
        text = "".join(out)
        return re.sub(r"[ \t]+\n", "\n", re.sub(r"[ \t]{2,}", " ", text))


def _parse_units(text: str) -> dict[str, str]:
    raw = (text or "").strip()
    if raw.startswith("```"):
        raw = "\n".join(raw.splitlines()[1:]).removesuffix("```").strip()
    start, end = raw.find("{"), raw.rfind("}")
    if start < 0 or end <= start:
        raise ValueError("快速编译未返回 JSON")
    data = json.loads(raw[start:end + 1])
    if not isinstance(data, dict):
        raise ValueError("快速编译返回的不是 JSON 对象")
    if isinstance(data.get("units"), dict):
        data = data["units"]
    return {str(key): value for key, value in data.items() if isinstance(value, str)}


def unit_groups(plan: "FastPlan", *, parallel: bool) -> list[list[str]]:
    """并行时每个镜头一个请求，资产描述和声音合成一个请求；否则全部一个请求。"""
    ids = list(plan.units)
    shots = [unit_id for unit_id in ids if plan.units[unit_id]["type"] == "shot"]
    if not parallel or len(shots) < 2:
        return [ids] if ids else []
    rest = [unit_id for unit_id in ids if unit_id not in shots]
    return [[unit_id] for unit_id in shots] + ([rest] if rest else [])


def _context_for(plan: "FastPlan", group: list[str]) -> str:
    """单镜请求附上其他镜头的中文，只读，保证各镜用词和人物指代一致。"""
    others = {
        unit_id: unit["text"][:900]
        for unit_id, unit in plan.units.items()
        if unit["type"] == "shot" and unit_id not in group
    }
    if not others or len(group) != 1:
        return ""
    return ("\n\nRead-only context: the other shots of this clip in playback order. "
            "Do not translate or return them; use them only to keep names, hands and props consistent: "
            + json.dumps(others, ensure_ascii=False))


async def _translate_group(plan: "FastPlan", group: list[str], *, system: str, client, model: str,
                           allow_film_reference: bool, timeout_sec: float, stats: dict) -> dict[str, str]:
    english: dict[str, str] = {}
    pending = list(group)
    context = _context_for(plan, group)
    issues: dict[str, str] = {}
    for attempt in range(2):
        content = plan.request(pending) + context
        if attempt:
            content += (
                "\n\nThese units failed validation; return corrected English for them only: "
                + json.dumps({unit_id: issues[unit_id] for unit_id in pending}, ensure_ascii=False)
            )
        result = await chat(
            client, model=model,
            messages=[{"role": "system", "content": system}, {"role": "user", "content": content}],
            temperature=0.2, max_tokens=plan.max_tokens(pending), json_mode=True,
            disable_thinking=True, timeout_sec=timeout_sec, stream=True,
        )
        stats["calls"] += 1
        if getattr(result, "usage", None):
            stats["usage"].append(result.usage)
        if (getattr(result, "raw", None) or {}).get("mock"):
            raise ValueError("H3 编译收到演示素材，请配置真实文本模型")
        try:
            english.update({key: value for key, value in _parse_units(result.text).items() if key in pending})
        except (ValueError, json.JSONDecodeError) as exc:
            if attempt:
                raise ValueError(f"快速编译返回内容无法解析：{exc}") from exc
        issues = plan.problems(english, allow_film_reference=allow_film_reference, unit_ids=group)
        if not issues:
            return english
        if attempt:
            raise ValueError("快速编译单元校验未过：" + "；".join(f"{k} {v}" for k, v in list(issues.items())[:3]))
        pending = list(issues)
        stats["repaired"].extend(pending)
        for unit_id in pending:
            english.pop(unit_id, None)
    return english


async def compile_workbench_fast(
    source: str,
    picture_count: int,
    client,
    model: str,
    *,
    h3_system: str,
    live_action: bool = False,
    known_names: list[str] | None = None,
    reference_paths: list[str] | None = None,
    allow_film_reference: bool = False,
    timeout_sec: float = 90,
    parallel: bool = False,
    concurrency: int = 4,
) -> tuple[str, dict]:
    """返回 (通过 validate_workbench_h3 的英文六段式, 统计信息)。失败抛 ValueError。

    parallel=True（用户在等的同步路径）：每个镜头单独一个请求并发，资产和声音合成一个请求；
    后台预编译用 parallel=False，一次请求更省 token。
    """
    import asyncio

    plan = FastPlan(source, known_names=known_names)
    if not plan.units:
        # 没有中文单元（极少见）：交给旧整段编译，行为与升级前一致
        raise ValueError("工作台稿没有需要翻译的中文内容，改用完整编译")
    groups = unit_groups(plan, parallel=parallel)
    stats = {"mode": "fast-parallel" if len(groups) > 1 else "fast", "units": len(plan.units),
             "requests": len(groups), "calls": 0, "repaired": [], "usage": []}
    english: dict[str, str] = {}
    if groups:
        system = fast_system(h3_system, live_action=live_action)
        gate = asyncio.Semaphore(max(1, int(concurrency)))

        async def run(group: list[str]) -> dict[str, str]:
            async with gate:
                return await _translate_group(
                    plan, group, system=system, client=client, model=model,
                    allow_film_reference=allow_film_reference, timeout_sec=timeout_sec, stats=stats,
                )

        results = await asyncio.gather(*(run(group) for group in groups), return_exceptions=True)
        for item in results:
            if isinstance(item, BaseException):
                raise item
            english.update(item)
    text = plan.fill(english)
    validated = validate_workbench_h3(
        source, text, picture_count, known_names=known_names,
        reference_paths=reference_paths, allow_film_reference=allow_film_reference,
    )
    return validated, stats
