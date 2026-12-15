"""打磨15（11-26）：轻语式「剧本里直接写好分镜」——按符号切分镜（不调模型），以及剧本阶段的输出格式规则。

轻语的做法：小说转剧本时就直接写出带符号的 15 秒分镜剧本，拆分镜只是按符号切开，不再调一次文本模型。
剧本格式（与轻语官方小说转剧本模板「十七、正式输出模板」一致）：

    【第1集-01｜15秒】
    场景：……
    人物：……
    物品：……
    站位：……
    风格：……
    【35mm中景·摄影机南侧，约3秒：北方最高火山口猛然喷发……】
    【配音指令：庆缜｜VoiceID：使用音频文件｜状态：远望、惋惜｜语气特点：低沉、缓慢、尾音轻收｜对白：可惜了。】
    情绪：……
    音效：……
    (no srt，no music)
    @
    【第1集-02｜15秒】
    ……

本模块全是纯函数（不碰数据库、不调模型）；comic.py 负责接进拆镜 / 写剧本流程。
"""

from __future__ import annotations

import re

from app.services.dialogue import dialogue_lines

# 组与组之间：单独一行 @（与 comic._SCRIPT_GROUP_BREAK 一致）
GROUP_BREAK = re.compile(r"(?m)^[ \t]*[@＠]+[ \t]*\r?$")
# 判断剧本里有没有轻语式镜头标记（和 comic._SCRIPT_TIMED_SHOT 同口径，但不要求在行首）
TIMED_MARK = re.compile(r"【[^】\r\n]*?约[ \t]*\d+(?:\.\d+)?[ \t]*秒[ \t]*[：:]")
_BRACKET = re.compile(r"【([^【】]*)】")
# 镜头：【焦段景别·机位，约3秒：动作】
_SHOT_BRACKET = re.compile(r"^(?P<cam>.*?)[，,、\s]*约\s*(?P<sec>\d+(?:\.\d+)?)\s*秒\s*[：:]\s*(?P<act>.*)$", re.S)
_VOICE = re.compile(r"^\s*配音指令\s*[：:](?P<rest>.*)$", re.S)
_TITLE_SEC = re.compile(r"[｜|]\s*(?P<sec>\d+(?:\.\d+)?)\s*秒\s*$")
_TITLE_EP = re.compile(r"^\s*第[^：:]{1,20}?[集章回节]")
HEAD_KEYS = ("场景", "人物", "物品", "站位", "风格")
_HEAD_LINE = re.compile(r"^\s*(?P<key>场景|人物|物品|站位|风格)\s*[：:]\s*(?P<val>.*)$")
_SHOT_LINE = re.compile(r"^\s*(?P<key>情绪|音效)\s*[：:]\s*(?P<val>.*)$")
_NO_SRT = re.compile(r"^[（(]?\s*no\s*srt.*$", re.I)
_PLACEHOLDER = re.compile(r"^[.…。·\s]*$")
_SHOT_SIZES = (("大特写", "特写"), ("特写", "特写"), ("中近景", "近景"), ("近景", "近景"), ("中全景", "全景"),
               ("中景", "中景"), ("大远景", "远景"), ("远景", "远景"), ("全景", "全景"))
_NARRATION = {"旁白", "画外音", "VO", "vo", "解说"}
_OS_SUFFIX = re.compile(r"^(?P<name>.*?)\s*(?P<tag>OS|os|VO|vo|内心|心声|画外音|独白)$")


class MarkedScriptError(ValueError):
    """剧本里的分镜标记有问题；problems 是给人看的一条条说明。"""

    def __init__(self, problems: list[str]):
        self.problems = list(problems)
        super().__init__("；".join(self.problems))


def has_timed_marks(text: str | None) -> bool:
    return bool(TIMED_MARK.search(text or ""))


def _fmt(sec: float) -> str:
    return f"{float(sec):g}"


def _shot_size(cam: str) -> str:
    for word, size in _SHOT_SIZES:
        if word in cam:
            return size
    return ""


def _voice_line(rest: str) -> tuple[str, str, dict]:
    """配音指令 → (角色, 台词, 其它字段)。台词逐字保留（只去掉首尾空白）。"""
    m = re.search(r"对白\s*[：:]", rest)
    if not m:
        return "", "", {}
    head, line = rest[:m.start()], rest[m.end():].strip()
    role = ""
    info: dict[str, str] = {}
    for index, part in enumerate(p.strip() for p in re.split(r"[｜|]", head)):
        if not part:
            continue
        kv = re.match(r"^(?P<k>[^：:]{1,8})\s*[：:]\s*(?P<v>.*)$", part)
        if kv:
            key, value = kv.group("k").strip(), kv.group("v").strip()
            if key in ("角色", "人物", "说话人"):
                role = value
            else:
                info[key] = value
        elif index == 0 or not role:
            role = part
    return role, line, info


def _speaker_prefix(role: str, state: str) -> str:
    """配音指令的角色 → 正文里的说话人前缀：`名字（状态）`、`旁白`、`名字（内心）`。"""
    role = role.strip() or "旁白"
    if role in _NARRATION or role.startswith("旁白"):
        return role if role.startswith("旁白") else "旁白"
    if re.search(r"[（(][^）)]*[）)]", role):
        return role  # 已经带了括号（如「庆缜（内心）」），原样用
    m = _OS_SUFFIX.match(role)
    if m and m.group("name").strip():
        note = "画外音" if m.group("tag") in ("VO", "vo", "画外音") else "内心"
        return f"{m.group('name').strip()}（{note}）"
    state = re.sub(r"[（()）：:\n]", "", state or "").strip()
    return f"{role}（{state}）" if state else role


def _new_shot(cam: str, seconds: str, act: str) -> dict:
    return {"cam": " ".join(cam.split()), "seconds": seconds, "act": " ".join(act.split()),
            "lines": [], "voice_notes": [], "emotion": "", "sound": "", "extra": [], "_open": ""}


class _Bracket:
    __slots__ = ("_s", "_e", "_inner")

    def __init__(self, s: int, e: int, inner: str):
        self._s, self._e, self._inner = s, e, inner

    def start(self) -> int:
        return self._s

    def end(self) -> int:
        return self._e

    def group(self, _index: int = 1) -> str:
        return self._inner


def _iter_brackets(raw: str):
    """找出【…】，允许里面再套【…】（台词里写「你说【约定】是什么」时整条配音指令不被截断）。
    没配对的【（换行后紧跟下一条【…】也算没配对）跳过，和原来 _BRACKET 一样不吞后面的标记。"""
    i, n = 0, len(raw)
    while True:
        s = raw.find("【", i)
        if s < 0:
            return
        depth, j, ok = 0, s, False
        while j < n:
            ch = raw[j]
            if ch == "【":
                depth += 1
            elif ch == "】":
                depth -= 1
                if depth == 0:
                    ok = True
                    break
            elif ch == "\n" and raw[j + 1:].lstrip(" \t\r").startswith("【"):
                break
            j += 1
        if ok:
            yield _Bracket(s, j + 1, raw[s + 1:j])
            i = j + 1
        else:
            i = s + 1


def _parse_group(raw: str) -> dict:
    group = {"title": "", "title_sec": None, "head": {}, "head_extra": [], "shots": [], "loose": []}
    label = [""]

    def plain(chunk: str) -> None:
        for line in chunk.split("\n"):
            text = line.strip()
            if not text or _NO_SRT.match(text) or _PLACEHOLDER.match(text):
                continue
            shot = group["shots"][-1] if group["shots"] else None
            if shot is None:
                head = _HEAD_LINE.match(text)
                if head:
                    key = head.group("key")
                    old = group["head"].get(key, "")
                    group["head"][key] = (old + "\n" + head.group("val").strip()).strip()
                    label[0] = key
                elif label[0]:
                    # 组头续行（轻语站位常写成「苏景阔：餐桌北侧」，长得像台词，但它是组头，不能当台词念）
                    key = label[0]
                    group["head"][key] = (group["head"].get(key, "") + "\n" + text).strip()
                else:
                    group["loose"].append(text)
                continue
            extra = _SHOT_LINE.match(text)
            if extra:
                key = "emotion" if extra.group("key") == "情绪" else "sound"
                shot[key] = (shot[key] + " " + extra.group("val").strip()).strip()
                shot["_open"] = key
            elif shot["_open"] and not dialogue_lines(text):
                shot[shot["_open"]] = (shot[shot["_open"]] + " " + text).strip()
            else:
                shot["_open"] = ""
                shot["lines"].append(text)  # 镜头外写的台词 / 动作：照抄进这一镜正文，不丢

    pos = 0
    for m in _iter_brackets(raw):
        plain(raw[pos:m.start()])
        pos = m.end()
        inner = m.group(1).strip()
        label[0] = ""
        shot = group["shots"][-1] if group["shots"] else None
        if shot is not None:
            shot["_open"] = ""
        voice = _VOICE.match(inner)
        if voice:
            role, line, info = _voice_line(voice.group("rest"))
            if not line:
                (shot["voice_notes"] if shot is not None else group["head_extra"]).append(f"【{inner}】")
                continue
            entry = f"{_speaker_prefix(role, info.get('状态', ''))}：{line}"
            if shot is None:
                group["loose"].append(entry)
                continue
            shot["lines"].append(entry)
            note = "｜".join(f"{k}：{v}" for k, v in info.items() if k != "VoiceID" and v)
            shot["voice_notes"].append(f"{role or '旁白'}" + (f"｜{note}" if note else ""))
            continue
        timed = _SHOT_BRACKET.match(inner)
        if timed:
            group["shots"].append(_new_shot(timed.group("cam"), timed.group("sec"), timed.group("act")))
            continue
        title_sec = _TITLE_SEC.search(inner)
        if shot is None and not group["head"] and not group["title"] and len(inner) <= 40 and (
                title_sec or _TITLE_EP.match(inner)):
            group["title"] = inner
            group["title_sec"] = float(title_sec.group("sec")) if title_sec else None
            continue
        (shot["extra"] if shot is not None else group["head_extra"]).append(f"【{inner}】")
    plain(raw[pos:])
    return group


# 组标题单独一行（【第1集-02｜15秒】）：模型忘了写 @ 时也在这里分组
_TITLE_LINE = re.compile(
    r"(?m)^(?=[ \t]*【第[^】\r\n]{1,20}?[集章回节][^】\r\n]{0,20}[｜|][ \t]*\d+(?:\.\d+)?[ \t]*秒[ \t]*】[ \t]*\r?$)"
)


def parse_groups(text: str) -> list[dict]:
    """按 @（以及单独一行的组标题）和【…】把剧本切成组：[{title, title_sec, head{场景…}, head_extra[], shots[...], loose[]}]。不做校验。"""
    raws: list[str] = []
    for chunk in GROUP_BREAK.split(text or ""):
        raws += [piece for piece in _TITLE_LINE.split(chunk) if piece.strip()] or [chunk]
    return [_parse_group(raw) for raw in raws]


def _head_text(group: dict, *, with_style: bool = True) -> str:
    rows = [f"{key}：{group['head'][key]}" for key in HEAD_KEYS
            if group["head"].get(key) and (with_style or key != "风格")]
    return "\n".join(rows + group["head_extra"])


def marked_shots(text: str, *, h3_groups: bool, group_sec: float = 15.0, min_shots: int = 3) -> list[dict]:
    """轻语格式剧本 → 拆镜 shots（字段和模型拆出来的 shots JSON 一样）。有问题抛 MarkedScriptError（人话）。

    - body：动作原文 + `名字（状态）：台词`（配音指令里的台词逐字搬过来），配音 / 字幕都从这里抽；
    - frame_prompt：这一组的 场景 / 人物 / 物品 / 站位 + 这一镜的机位与动作 + 风格；
    - video_prompt：焦段景别·机位：动作、配音状态 / 语气、情绪；sound_effects：音效；
    - production_group：第几个 15 秒组（只数有镜头的组，从 1 起）；group：连续机位组号
      （同场景、同机位写法的相邻镜沿用，否则 +1，和模型拆镜「切机位就换组号」同口径）；
    - marked_header：这一组完整组头（含风格），给后面写英文稿 / 排查时看。
    """
    problems: list[str] = []
    shots: list[dict] = []
    groups = parse_groups(text)
    shot_groups = sum(1 for g in groups if g["shots"])
    group_no = cont = 0
    prev_key = None
    for raw_index, group in enumerate(groups, 1):
        if not group["shots"]:
            leftover = [line for line in group["loose"] if dialogue_lines(line) or len(line) > 40]
            if leftover or group["head"]:
                first = (leftover or [next(iter(group["head"].values()))])[0]
                problems.append(f"第 {raw_index} 段（@ 分开的一段）没有【…约x秒：…】镜头，这段内容进不了分镜（开头是「{first[:16]}」）")
            continue
        group_no += 1
        label = f"第 {group_no} 组"
        if len(group["loose"]) > 2:
            # 一大段没进镜头的内容：多半是普通剧本里碰巧有个【…约x秒：…】，整段塞进一镜会挤成一个镜头
            problems.append(
                f"{label}第一个【…约x秒：…】镜头前面还有 {len(group['loose'])} 行内容（开头是「{group['loose'][0][:16]}」）："
                "请把它们写进镜头里；不想自己分镜的话，删掉剧本里所有【…约x秒：…】，改由 AI 拆分镜"
            )
        if group["loose"]:
            group["shots"][0]["lines"][:0] = group["loose"]  # 组头和第一镜之间写的台词 / 动作：并进第一镜
        total = 0.0
        head = _head_text(group, with_style=False)
        style = group["head"].get("风格", "")
        for shot_index, raw_shot in enumerate(group["shots"], 1):
            sec = float(raw_shot["seconds"])
            if not 1 <= sec <= 5 or sec * 2 != int(sec * 2):
                problems.append(f"{label}第 {shot_index} 镜写的是约 {_fmt(sec)} 秒：每个镜头要在 1–5 秒之间，按 0.5 秒取")
            total += sec
            body = "\n".join(([raw_shot["act"]] if raw_shot["act"] else []) + raw_shot["lines"]).strip()
            if not body:
                problems.append(f"{label}第 {shot_index} 镜没有写动作或台词")
            opening = "：".join(x for x in (raw_shot["cam"], raw_shot["act"]) if x)
            frame = "\n".join(x for x in (head, f"本镜：{opening}" if opening else "", f"风格：{style}" if style else "") if x)
            video = [opening] if opening else []
            video += [f"配音：{note}" for note in raw_shot["voice_notes"]] + raw_shot["extra"]
            if raw_shot["emotion"]:
                video.append(f"情绪：{raw_shot['emotion']}")
            key = (group["head"].get("场景", ""), raw_shot["cam"])
            if key != prev_key:
                cont += 1
            prev_key = key
            spoken = [who for line in raw_shot["lines"] for who, _t in dialogue_lines(line)]
            shots.append({
                "shot": f"镜头{len(shots) + 1}",
                "kind": "对白" if any(spoken) else ("旁白" if spoken else "动作"),
                "body": body or opening,
                "duration": sec,
                "frame_prompt": frame or body or opening,
                "video_prompt": "\n".join(video) or body,
                "shot_size": _shot_size(raw_shot["cam"]),
                "camera_movement": "",
                "sound_effects": raw_shot["sound"],
                "group": cont,
                "production_group": group_no,
                "marked_header": _head_text(group),
            })
        if not h3_groups:
            continue
        count = len(group["shots"])
        short_ok = shot_groups == 1 and 0 < total < group_sec
        sum_bad = not short_ok and abs(total - group_sec) > 1e-6
        if sum_bad:
            more = "超过" if total > group_sec else "不够"
            problems.append(f"{label}秒数加起来 {_fmt(total)} 秒，{more} {_fmt(group_sec)} 秒")
        elif group["title_sec"] and abs(group["title_sec"] - total) > 1e-6 and not short_ok:
            problems.append(f"{label}标题写 {_fmt(group['title_sec'])} 秒，镜头加起来是 {_fmt(total)} 秒")
        low = 1 if short_ok else min_shots
        if not low <= count <= 5:
            problems.append(f"{label}有 {count} 个镜头：每组要 {low}–5 个")
    if not shots and not problems:
        problems.append("剧本里没有找到【…约x秒：…】镜头")
    marks = len(TIMED_MARK.findall(text or ""))
    if shots and marks > len(shots):
        problems.append(f"剧本里有 {marks} 个【…约x秒：】标记，只认出 {len(shots)} 个镜头：多半是哪个镜头少写了右括号「】」")
    if problems:
        raise MarkedScriptError(problems)
    return shots


def problems_message(problems: list[str]) -> str:
    """拆镜失败时给用户看的话（不调模型，也不偷偷改回 AI 拆）。"""
    shown = problems[:5]
    more = f"（共 {len(problems)} 处，这里只列前 5 处）" if len(problems) > len(shown) else ""
    return (
        "剧本里已经写好了分镜标记，这次按标记直接切分、没有调用模型，但有地方要改："
        + "；".join(shown) + more
        + "。请在「剧本正文」里改一下秒数或镜头再点「生成分镜」；"
        "想改回由 AI 拆分镜，就删掉剧本里的【…约x秒：…】标记（会调用文本模型）。"
    )


# ---------------------------------------------------------------- 剧本阶段：有没有漏原文（不花钱）
_QUOTE = re.compile(r"[“「『]([^”」』]{2,})[”」』]")
_CHAPTER = re.compile(r"^\s*第[0-9一二三四五六七八九十百千零〇两]+[章节回卷集部篇]")


def _norm(text: str) -> str:
    return re.sub(r"[\W_]+", "", text or "")


def source_issues(source: str, script: str, *, skip_line=None, limit: int = 30) -> list[str]:
    """剧本写完后对照这一集的小说原文做一次本地检查，只提醒、不重写（重写要花钱）。

    - 台词逐字：原文引号里的话（“……”「……」『……』）和 `名字：台词` 行，按句在剧本里找原样（只忽略标点空白）；
    - 动作覆盖：剧本是改写，不要求逐字；按「这段原文的字在剧本里出现了多少」粗查，覆盖很低才提醒；
    - 章节标题不查；skip_line(line) 为真的行也不查（comic 传 _is_scene_meta_line：场次标题、出场人物行）。
    """
    plain_script = _norm(script)
    issues: list[str] = []
    seen: set[str] = set()
    quotes = [m.group(1) for m in _QUOTE.finditer(source or "")]
    quotes += [line for _who, line in dialogue_lines(source or "")]
    for quote in quotes:
        for sentence in re.split(r"(?<=[。！？!?；;…])", quote):
            key = _norm(sentence)
            if len(key) < 2 or key in seen:
                continue
            seen.add(key)
            if key not in plain_script:
                issues.append(f"台词没找到原样：{sentence.strip()[:40]}")
    script_chars = set(plain_script)
    bigrams = {plain_script[i:i + 2] for i in range(len(plain_script) - 1)}
    for paragraph in (source or "").splitlines():
        if _CHAPTER.match(paragraph) or dialogue_lines(paragraph) or (skip_line and skip_line(paragraph)):
            continue
        rest = _QUOTE.sub("", paragraph)
        key = _norm(rest)
        if len(key) < 12:
            continue
        grams = [key[i:i + 2] for i in range(len(key) - 1)]
        gram_hit = sum(1 for g in grams if g in bigrams) / len(grams)
        char_hit = sum(1 for ch in key if ch in script_chars) / len(key)
        if gram_hit < 0.35 and char_hit < 0.6:
            issues.append(f"这段原文可能没写进剧本：{rest.strip()[:30]}…")
    if len(issues) > limit:
        return issues[:limit] + [f"……另有 {len(issues) - limit} 处"]
    return issues


# ---------------------------------------------------------------- 剧本阶段：输出格式规则（只在官方 H3 模式追加）
def template_rules(live_action: bool) -> str:
    """轻语官方小说转剧本模板的规则部分（「一」到「十六」，去掉输出模板、检查清单和 {{小说原文}}）。
    和 h3_official.storyboard_rules 读同一个文件，但不把 4—5 镜改成 3—5 镜（剧本阶段照轻语原文）。"""
    from app.services.h3_official import _read

    text = _read("qingyu_storyboard_official_live.md" if live_action else "qingyu_storyboard_official_3d.md")
    cut = text.find("十七、正式输出模板")
    if cut > 0:
        text = text[:text.rfind("=====", 0, cut)].rstrip("=\n ")
    return text


def script_format_rules(rules: str, *, group_sec: float = 15.0) -> str:
    """分集剧本 system 末尾追加：轻语分镜规则 + 能被 marked_shots 解析的输出格式。"""
    sec = _fmt(group_sec)
    return (
        "\n\n## 官方 H3 模式：剧本直接写成 15 秒分镜剧本（本节优先于上文的剧本格式和字数要求）\n"
        "下面是轻语小说转剧本模板的分镜规则。规则里说的「原剧本 / 原稿 / 剧本」，在这里就是用户给的【可用材料】（小说原文）。\n"
        "上文「动作行以 △ 开头、对白写 名字（情绪）：台词」和「成稿不超过材料 1.5 倍」两条在本模式下不用："
        "分镜标记本身会让字数变多；但仍然不加戏、不扩写剧情、不跳章、不合并段落、不调换顺序。\n\n"
        "## 轻语分镜规则\n" + rules.strip()
        + "\n\n## 输出格式（系统会按这些符号直接切分镜、不再调模型，格式不对就切不了）\n"
        "JSON 仍是 {\"script\": \"…\"}，script 字段里按下面的格式写这一段的分镜剧本：\n"
        f"1. 每个 {sec} 秒组第一行写组标题：【第X集-两位组号｜{sec}秒】，例如【第3集-01｜{sec}秒】。\n"
        "2. 组标题下面依次写 5 行组头，每行一个标签开头：场景：…／人物：…／物品：…／站位：…／风格：…。"
        "场景写清东南西北方位和固定家具门窗；站位写清每人在哪一侧、朝向、相对距离、摄影机在哪一侧；"
        "物品没有就写「无」；风格照用户消息里的【风格】写一句，没有时照上文固定风格栏。每组都写完整，不写「同上」。场景只写这一组开场时就在的环境和固定物，后面才发生的事（来车、来人、天色变化）不写进场景，写在发生的那个镜头行里（组头会被这一组每个镜头共用，写进场景的事件会在每一镜都出现）。\n"
        "3. 然后每个镜头单独一行：【焦段景别·机位，约N秒：具体动作。】，"
        "例如【35mm中景·摄影机南侧，约3秒：她把信封压在签领单上。】。"
        f"N 为 1–5、0.5 步长（2.5、3.5 可以），每组 4–5 镜，秒数相加正好 {sec} 秒；"
        f"整段演完不足 {sec} 秒时只出一组，按实际时长。\n"
        "4. 这一镜有台词 / 旁白 / 内心声时，紧跟在镜头行下面各写一行："
        "【配音指令：角色名｜VoiceID：使用音频文件｜状态：…｜语气特点：…｜对白：原台词】。"
        "角色名用原文里的名字；旁白写「旁白」，内心声写「角色名（内心）」。对白一字不改照抄原文（标点也照抄）；"
        "一句话不拆进两个组，长句可以在同一组里拆到相邻两三镜的配音指令里。台词不要写在镜头行里。\n"
        "5. 需要时在镜头下面写「情绪：…」「音效：…」各一行；每组最后一行写 (no srt，no music)。\n"
        "6. 组与组之间单独一行写 @（这一行只有 @）。不写检查报告、不写分析过程、不写「承接上一组」。\n"
        "7. 原文的台词、旁白、内心声全部要落进配音指令，一句不漏；原文的动作和信息按顺序落进镜头行；"
        "换场和硬跳切在原位置切开，不补过场。\n"
    )
