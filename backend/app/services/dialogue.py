"""从「分镜正文」里抽台词。

分镜正文是**整段剧本原文**（对齐 aimetis /manual 的口径：一镜 = 类型 + 正文 + 时长），
说话人直接写在正文里，和源项目 `E:\\manju\\漫剧演示_雨夜镇魂` 的剧本格式一致：

    ### 场1-1
    △ 林一推开门，门把手黏糊糊的。           ← 动作行，不念
    林一（推眼镜）：是地砖松动，不是我的问题。  ← 对白
    旁白（VO）：三年前的火灾旧案……            ← 旁白，要念

配音只念对白与旁白，而且**不念说话人**——以前整段丢给 TTS，名字也被读出来。

判定说话人纯靠文本（不再单独存字段）：先剥掉行首的 △ / 星号 / markdown 标题 / 【…】编排标记，
再要求「短名字 + 可选（情绪）+ 冒号 + 台词」这一形状；`出场人物：…` 这类剧本标签靠停用词挡掉。
"""

from __future__ import annotations

import re
from typing import Literal, NamedTuple

# 中文台词按自然语速估时，留出起口和收尾的时间。分镜拆分与画布连戏检查共用。
SPEECH_CPS = 4.5
SPEECH_PAD_SEC = 0.8

# 行首的编排符号：△ / ▲ / **加粗** / # 标题 / 【BGM：…】这类标记，可以叠好几层
_LEADING = re.compile(r"^[△▲*#•\s]*(?:[-–—]\s+[△▲*#•\s]*)?")
_BRACKET = re.compile(r"^[（(【\[]([^）)】\]]*)[）)】\]]\s*")

# 行首的镜号标签：「镜头一：」「镜头 2：」「镜3：」—— 拆镜模型把正文写成
# 「镜头N：<原文>」，这不是说话人。不剥掉的话「镜头二」会被当成角色名，
# 整段旁白 / 动作描写就被当台词念出来（实测每镜都多念一大段，配音就飘了）。
_SHOT_LABEL = re.compile(
    r"^(?:(?:分镜|镜头?)\s*[\d零一二三四五六七八九十百]+|第\s*[\d零一二三四五六七八九十百]+\s*镜头?)"
    r"\s*(?:[（(]\s*\d+(?:\.\d+)?\s*(?:秒|[sS])\s*[）)])?\s*[：:]\s*"
)
_DIALOGUE_LABEL = re.compile(r"^(?:(?:台词|对白|对话)(?:内容)?\s*[：:]|\[(?:台词|对白|对话)\])\s*")
_CANVAS_LINE = re.compile(r"^(?:台词|对白)\s*[（(]([^：:]{1,40})[）)](?=\s*[：:])")
_CUE_CLOCK = r"\d{1,3}:[0-5]\d(?::[0-5]\d)?(?:[.,]\d+)?"
_CUE_GAP = r"\s*(?:-->|[-~～—–至])\s*"
_CUE_TIME = re.compile(
    rf"^(?:({_CUE_CLOCK})(?:{_CUE_GAP}({_CUE_CLOCK}))?|第\s*\d+(?:\.\d+)?\s*秒"
    rf"|(\d{{1,5}}(?:\.\d+)?)\s*(?:s|秒)?{_CUE_GAP}(\d{{1,5}}(?:\.\d+)?)\s*(?:s|秒))"
    r"(?=[\s:：|｜]|$)\s*[:：|｜]?\s*", re.I,
)

# 名字 + 可选（情绪或动作）+ 冒号 + 台词。长名字只认明确的分镜角色。
# 名字两侧可以裹 `**` 加粗（参考站的实际排版：`△**李基基**（语气诚恳）：…`）
# 卡到 5 字：中文角色名很少超过 4 字，而「教室门框位置：…」「片头叠字依次浮现：…」
# 这类**带标签的描述行**至少 6 字 —— 长度是最省事的一道闸。
_SPEAKER_LINE = re.compile(
    r"^(?P<who>(?i:O\.S\.?|V\.O\.?)|[一-鿿A-Za-z·\-_][一-鿿A-Za-z0-9·\-_'’ \t]{0,39}?)"
    r"\*{0,2}"
    r"(?P<note>(?:\s*[（(【\[][^）)】\]]*[）)】\]])*)"
    r"\*{0,2}"
    r"\s*[：:]\s*"
    r"(?P<text>.+)$"
)

_NOTE_SEPARATOR = re.compile(r"[\s（()）【】\[\]，,、；;：:/｜|·+＋-]+|(?<=OS)(?=[一-鿿])")
# 中文姓名可紧跟 OS / VO，拉丁姓名必须有空格，避免把 Amos 拆成 Am 和 OS。
_VOICE_SUFFIX = re.compile(r"^([一-鿿A-Za-z·\-_][一-鿿A-Za-z0-9·\-_'’ \t]{0,39}?)(?:\s+|(?<=[一-鿿]))"
                           r"(O\.?S\.?|V\.?O\.?)(?=\s*[：:（(【\[])", re.I)
_INNER = {"内心", "独白", "心声", "内心独白", "内心声", "内心OS", "OS", "内心话", "心里话", "心想", "内心旁白",
          "心里想", "内心想", "心里想着", "内心想着", "心理活动", "心理独白", "腹诽", "心里", "心中", "默念", "暗想", "暗忖",
          "内心独白OS", "内心吐槽", "内心暗想", "内心暗道", "内心暗骂", "心中想", "心中想着",
          "心里吐槽", "心中吐槽", "心中暗骂", "心里暗骂",
          "心中暗想", "心里暗想", "心中暗道", "心里暗道", "心中默念", "心里默念", "心中嘀咕", "心里嘀咕"}
_DEVICES = {"电话", "手机", "耳机", "对讲机", "听筒"}
_REMOTE = {"电话那头", "电话另一端", "电话音"} | {
    device + tag for device in _DEVICES for tag in ("里", "中", "传来")
}
_OFFSCREEN = {"画外音", "画外", "VO"} | _REMOTE
_NAMED_CHANNEL = re.compile(
    r"(.+?)(\s*[·｜|]\s*|的|\s+)?(内心独白(?:OS)?|心声|心想|内心(?:OS|旁白|话|想着?|吐槽|暗道|暗想|暗骂)?|心里(?:话|想着?)|心理活动|心理独白|腹诽|"
    r"心[里中](?:暗想|暗道|默念|嘀咕|吐槽|暗骂|想着?)|默念|暗想|暗忖|画外音|(?<=[一-鿿·｜|\s])(?:O\.?S\.?|V\.?O\.?))", re.I,
)
_SPOKEN_LABEL = re.compile(r"(.+?)(?:对(?!讲机)着?(.+?))?(?:(?:低声|小声|轻声|大声|高声|笑着)?(?:说|问|答|喊|回答|反问|回应)道?|笑道|冷笑道|低语|大喊)")
_NARRATOR = {"旁白", "画外旁白", "解说"}
_BROADCAST = {"系统播报"} | {
    place + source
    for place in ("", "火车", "列车", "车厢", "车站", "站内", "站台", "系统", "车内", "车载", "地铁", "机场")
    for source in ("广播", "广播声", "女声广播", "男声广播", "广播女声", "广播男声")
}
_CHANNELS = _INNER | _OFFSCREEN | _NARRATOR | _BROADCAST
NARRATION_NAMES = _INNER | _OFFSCREEN | _NARRATOR | {"vo", "os", "V.O.", "O.S.", "v.o.", "o.s."}

# 剧本里的结构性标签，长得像「名字：…」但不是台词，别当说话人
_STOP_WHO = {
    "简介", "主题", "背景", "目标", "示例", "内容", "摘要", "设定", "剧情", "任务", "用途", "要求", "梗概", "分镜",
    "剧情简介", "剧情概要", "镜头编号", "分镜编号", "过场", "背景音", "氛围", "时间轴", "视频时长", "插入镜头", "听者反应",
    "出场人物", "人物", "角色", "角色表", "场景", "时间", "地点", "道具", "类型",
    "标题", "集数", "片名", "剧名", "备注", "镜头", "景别", "运镜", "音乐", "配乐",
    "音效", "bgm", "字幕", "提示", "注意", "说明", "风格", "画幅",
    # 老台本字段回填进来的那些标签（≤5 字的才需要列，长的被 _SPEAKER_LINE 挡掉了）
    "空镜", "画面", "正文", "台词", "对白", "音效设计",
    # 正反打、音色和台词抽取共用，场记标签不计入说话人。
    "时段", "出场", "机位", "注", "声音", "动作", "服装", "特写", "内景", "外景", "转场", "换场", "场景切换",
    "场次", "闪回", "回忆", "回忆中", "梦境", "切回", "回到现实", "淡入", "淡出",
    "在场角色", "本镜道具", "音频模式", "关键原文", "切镜", "光线", "灯光", "声源", "环境音",
    "场景时间", "表演", "连续性", "主体动作", "音频同步",
    "出场角色", "出镜角色", "人物表", "物品", "场景名称", "镜头时长", "镜头切换", "长镜头",
    "画面内容", "角色动作", "角色表情", "动作细节", "动作设计", "心情", "表情", "情绪", "语气",
    "环境声", "环境音效", "音效说明", "音色", "说话人", "对白角色", "片头字幕", "结尾字幕", "字幕内容",
    "人物说明", "角色描述", "人物描述", "人物外貌", "角色外观", "外貌", "外貌描述",
    "画面描述", "镜头描述", "镜头动作", "镜头运动", "镜头语言", "分镜描述", "动作描述",
    "场景描述", "声音处理", "声音设计", "对白要求", "口型要求", "口型", "构图", "焦段", "时长",
    "props", "cast", "ratio", "speed", "notes", "bg", "fx", "mood",
    "scene", "style", "light", "audio", "sound", "sfx", "music", "shot", "cut", "frame", "lens", "time", "mode",
}


# 明确的非人声栏目。不要笼统按「声」结尾匹配，车站广播女声、人的名字仍可发声。
_EFFECT_FIELD = re.compile(
    r"(?:手机|电话|门)?铃声|脚步声|敲门声|[开关车]门声|耳机声|汽笛声|画外音效|环境|屏幕文字|画面文字|屏显文字|屏幕字幕"
    r"|道具文字|(?:站牌|路牌|招牌|门牌|标牌|牌匾)(?:文字)?"
)


def is_stage_field(label: str) -> bool:
    return label.lower() in _STOP_WHO or bool(_EFFECT_FIELD.fullmatch(label) or re.fullmatch(r".{1,3}(?:描述|要求|设计|说明)", label))


class SpeechLine(NamedTuple):
    speaker: str
    text: str
    kind: Literal["dialogue", "inner", "offscreen", "narration", "broadcast"]


def measure_speech(text: str) -> tuple[float, int, int]:
    """返回净朗读秒数、字数和英文词数。数字逐位读，英文按约每秒 2.5 词。"""
    chars = len(re.findall(r"[一-鿿0-9０-９]", text))
    words = len(re.findall(r"[A-Za-z]+(?:['’][A-Za-z]+)*", text))
    return chars / SPEECH_CPS + words / 2.5, chars, words


def rehearsal_seconds(lines: list[SpeechLine]) -> float:
    seconds, _, _ = measure_speech("\n".join(line.text for line in lines))
    return round(seconds + SPEECH_PAD_SEC, 1) if seconds else 0


def _named_channel(label: str, names: set[str] | None) -> tuple[str, str] | None:
    # 「林逸心声」仅在角色表中有林逸时拆开。完整角色名（例如林心声）始终优先。
    if len(label) > 40 or (names and label in names) or label in _CHANNELS:
        return None
    # 远端的人经常不在出镜名单里。「耳机里的叶青」仍是一句独立的画外音。
    if any(device in label for device in _DEVICES):
        if call := re.fullmatch(r"(.+?)传来(.+?)的声音", label):
            label = f"{call[1]}的{call[2]}"
        elif call := re.fullmatch(r"(.+?)的声音从(.+?)传来", label):
            label = f"{call[2]}的{call[1]}"
        elif (said := _SPOKEN_LABEL.fullmatch(label)) and not said[2]:
            owner, _, device = said[1].rpartition("在")
            if device in _REMOTE:
                label = f"{device}的{owner}" if owner else device
                if not owner:
                    return device, device
    parts = re.split(r"\s*[·｜|]\s*|的|\s+", label, maxsplit=1)
    if len(parts) == 2:
        mark = parts[0].upper().replace(".", "")
        if names and parts[1] in names and (mark in _INNER or mark in _OFFSCREEN):
            return parts[1], mark
        if mark in _REMOTE:
            said = _SPOKEN_LABEL.fullmatch(parts[1])
            owner = said[1] if said and not said[2] else parts[1]
            if (names and owner in names) or re.fullmatch(r"[一-鿿]{1,5}", owner):
                return owner, mark
    m = _NAMED_CHANNEL.fullmatch(label)
    if not m:
        return None
    owner, separator, tag = m.groups()
    mark = tag.upper().replace(".", "")
    # 明写「小夏·心声」「小夏 OS」时，声源可在出镜名单之外。
    explicit = bool(separator) or mark in {"OS", "VO", "内心独白", "心想", "心中暗道", "心里暗道", "心中暗想", "心里暗想"}
    if (names and owner in names) or (explicit and re.fullmatch(r"[一-鿿]{1,5}", owner)):
        return owner, mark
    return None


_ENCLOSED_VOICE = re.compile(
    r"^(?:@?([一-鿿A-Za-z·_-]{1,40})\s*([：:]?)\s*)?[（(【\[]\s*([^：:（）()【】\[\]]{1,40}?)\s*"
    r"[：:]\s*([^（）()【】\[\]\r\n]+)[）)】\]]\s*$"
)


def _voice_prefix(text: str, *, leading: bool = False, names: set[str] | None = None) -> tuple[str, list[str]]:
    """接收「【心声】角色：…」和「角色：（心声）…」，不改台词中间的字。"""
    marks = []
    # 整句话写在标记里。只解包完整的一句，保留「林逸（心声：惊讶）：原话」和引号里的转述。
    if leading and (wrapped := _ENCLOSED_VOICE.match(text)):
        owner, colon, role, words = wrapped.groups()
        tag = role.upper().replace(".", "")
        if tag in _INNER | _OFFSCREEN and (not owner or colon or (names and owner in names)):
            return f"{owner or tag}：{words.strip()}", [tag]
        if not owner and (named_role := _named_channel(role, names)):
            return f"{named_role[0]}：{words.strip()}", [named_role[1]]
    # 「叶青（心声）原话」沿用下方【叶青】的处理，只在已有角色表和明确声源标记时补冒号。
    if leading and names:
        actor = re.match(r"^@?([^（(【\[：:]{1,40}?)\s*(?=[（(【\[])", text)
        if actor and actor[1] in names:
            text = f"【{actor[1]}】" + text[actor.end():]
    while note := _BRACKET.match(text):
        tail = text[note.end():]
        if leading:
            # 「【画面】叶青：望向窗外」按画面栏目处理。「【音效：广播】叶青：…」已在括号内写完说明。
            if _stage_heading(text):
                return "", []
            owner = note[1].strip().removeprefix("@")
            if _CUE_TIME.fullmatch(owner):
                text = tail
                continue
            role = _named_channel(owner, names)
            if role and (text.startswith(("【", "[")) or (names and role[0] in names)):
                if not tail.startswith(("：", ":")) and not _BRACKET.match(tail):
                    tail = "：" + tail
                return role[0] + tail, [*marks, role[1]]
            # 【林逸】（心声）：… 的第一个括号是说话人，不能作为排版标签丢弃。
            second = _BRACKET.match(tail)
            named = names and owner in names
            if (named and second and not re.search(r"[:：]", second[1])
                    and any(tag in _CHANNELS for tag in _NOTE_SEPARATOR.split(second[1].upper().replace(".", "")))):
                words = tail[second.end():]
                if words and not words.startswith(("：", ":")) and not _BRACKET.match(words) and not _INLINE_STAGE.match(words):
                    return owner + tail[:second.end()] + "：" + words, marks
            if text.startswith(("【", "[")) and owner and not _SHOT_LABEL.match(owner + "：") and (named or (second and owner not in _CHANNELS)):
                candidate = _SPEAKER_LINE.match(owner + tail)
                if candidate and candidate["who"] == owner:
                    return owner + tail, marks
        # 【音效：广播】等排版标签不改变后面角色的发声方式。
        tags = [] if re.search(r"[：:]", note[1]) else [
            tag for tag in _NOTE_SEPARATOR.split(note[1].upper().replace(".", "")) if tag in _CHANNELS
        ]
        if not tags and not (leading and text.startswith("【")):
            cue = _SPEAKER_LINE.match(tail.removeprefix("@")) if leading and names else None
            if (cue and names and cue["who"] in names) or (leading and (_PERFORMANCE.match(text) or _INLINE_SHIFT.match(text))):
                text = tail
                continue
            break
        marks.extend(tags)
        text = tail
        if leading:
            if marks and text and not re.match(r"^[^。！？!?…；;]*[:：]", text) and not _BRACKET.match(text):
                if _INLINE_STAGE.match(text):
                    return "", []
                return marks[0] + "：" + text, marks
            text = _LEADING.sub("", text)
    if leading and marks and text.startswith(("：", ":")):
        text = marks[0] + text
    if not leading:
        label = re.match(r"^([一-鿿A-Za-z.]{1,8})\s*[：:]\s*(.+)$", text)
        if label and (tag := label[1].upper().replace(".", "")) in _CHANNELS:
            return label[2], marks or [tag]
        if marks:
            text = re.sub(r"^[：:]\s*", "", text)
    return text, marks


# 只从发声文本去掉明确的演出提示。保留引号里的原话和「他（林老头）」等普通括注。
QUOTED_SPEECH = r'“[^”\n]*”|‘[^’\n]*’|「[^」\n]*」|『[^』\n]*』|"[^"\n]*"'
_QUIET = (
    r"(?:欲言又止|无台词|无对白|一言不发|沉默不语|闭口(?:不言)?|一声不吭|闭着嘴|(?:双唇|嘴唇)紧闭|抿(?:了抿)?唇"
    r"|(?:没(?:有)?|不)(?:说话|出声|开口)|(?:只(?:是)?|默默|轻轻|缓缓)?(?:点头|摇头)(?:示意)?"
    r"|@?[一-鿿]{1,5}(?:默默|轻轻|缓缓)?(?:点头|摇头|一言不发|闭口不言|沉默不语))"
)
_PERFORMANCE = re.compile(
    QUOTED_SPEECH + r"|[（(【\[]\s*((?:动作|表演|画面|音效|语气|镜头|听者反应|角色动作|角色表情|SFX|BGM|环境音效?|环境声|"
    + _EFFECT_FIELD.pattern + r")\s*[：:][^（）()【】\[\]\r\n]{1,64}"
    r"|(?:停顿?|沉默|稍停|静默)(?:一下|片刻|半晌|[一二三四五六七八九十两0-9.]+\s*秒)?|顿了顿|深吸(?:一口)?气|叹(?:了口)?气"
    r"|压低声音|(?:低声|轻声|小声|大声|高声)(?:说|问|喊|道)?|哽咽|冷笑|苦笑|轻笑"
    rf"|{_QUIET}(?:[，,、]\s*(?:{_QUIET}|转头看向[一-鿿]{{1,8}})){{0,2}}"
    r"|抬头|低头|转身(?:离开)?|(?:放下|拿起|抬手|起身|转头|转向|看向)[一-鿿]{0,10})\s*[）)】\]]", re.I,
)


def without_performance_notes(text: str) -> str:
    words = _PERFORMANCE.sub(lambda m: "" if m[1] else m[0], text).strip()
    return "" if re.fullmatch(r"[…—.。！？!?，,；;\s]+", words) else words


def _speaker_match(raw: str, shot: bool, names: set[str] | None) -> tuple[re.Match | None, list[str], bool]:
    line, before = _voice_prefix(_LEADING.sub("", raw).strip(), leading=True, names=names)
    line = _CUE_TIME.sub("", _SHOT_LABEL.sub("", line).strip())
    line = _DIALOGUE_LABEL.sub("", line)
    if line.startswith(("（", "(", "【", "[")):
        line, extra = _voice_prefix(line, leading=True, names=names)
        before.extend(extra)
    wrapped = shot and _CANVAS_LINE.match(line)
    if wrapped:
        line = wrapped[1].strip() + line[wrapped.end():]
    # 画布里的 @角色名 可以发声，导入的 @asset:11 等素材编号不能作为角色名。
    if line.lower().startswith("@asset:"):
        return None, before, False
    m = _SPEAKER_LINE.match(_VOICE_SUFFIX.sub(r"\1（\2）", line.removeprefix("@")))
    return m, before, bool(wrapped or line.startswith("@"))


def nonverbal_speakers(source: str) -> set[str]:
    """「台词（林逸）：（摇头）」等无言表演不能让旧说话人字段再补一句对白。"""
    quiet = set()
    for raw in source.splitlines():
        m, _, _ = _speaker_match(raw, True, None)
        if not m or is_stage_field(m["who"].strip()):
            continue
        words = _voice_prefix(without_performance_notes(m["text"]))[0]
        if not words or _stage_heading(words):
            quiet.add(m["who"].strip())
    return quiet


def _speech_line(raw: str, shot: bool, names: set[str] | None) -> SpeechLine | None:
    m, before, marked = _speaker_match(raw, shot, names)
    if m is None:
        return None
    who = m.group("who").strip()
    if role := _named_channel(who, names):
        who = role[0]
        before.append(role[1])
    elif names and who not in names and (said := _SPOKEN_LABEL.fullmatch(who)):
        # 「林默对叶青轻声说」只让林默开口。完整角色名优先，不猜未登记的人名。
        if said[1] in names and (not said[2] or said[2] in names or said[2] in _DEVICES):
            who = said[1]
    text, after = _voice_prefix(without_performance_notes(m.group("text")))
    explicit = shot and (marked or (names and who in names))
    if not explicit and who not in _CHANNELS and (len(who) > 5 or re.search(r"[\s'’]", who)):
        return None
    if not who or is_stage_field(who) or (len(text) < 2 and not (shot and text.isalnum())):
        return None
    # 只匹配独立标记，避免在角色名、动作描述或台词里误认「心声」「OS」。
    label = who.upper().replace(".", "")
    notes = set(_NOTE_SEPARATOR.split(m.group("note").upper().replace(".", "")))
    notes.update(before, after)
    speaker = "" if label in NARRATION_NAMES or (shot and who == "指定说话人") else who
    if names and (label in _INNER or label in _OFFSCREEN):
        named = m.group("note").strip()[1:-1].strip().removeprefix("@")
        if named in names:
            speaker = named
    if label in _BROADCAST or notes & _BROADCAST:
        kind = "broadcast"
    elif label in _NARRATOR:
        kind = "narration"
    elif label in _INNER or notes & _INNER:
        kind = "inner"
    elif notes & _NARRATOR:
        kind = "narration"
    elif label in _OFFSCREEN or notes & _OFFSCREEN:
        kind = "offscreen"
    else:
        kind = "dialogue"
    return SpeechLine(speaker, text, kind)


# 同一行可连写多轮对白。引号内的「角色：」只是转述，等到收引号才找下一位。
# 句中只截断明确的演出说明，「时间：10:30」等也可能是台词原话。
_INLINE_STAGE = re.compile(
    r"^\s*(?:[△▲]|[【\[]?(?:动作(?:描述|设计|细节)?|画面(?:描述|内容)?|镜头(?:描述|动作|运动|语言|切换|说明)?"
    r"|角色(?:动作|表情)|运镜|转场|换场|机位|景别|切镜|场景(?:描述|说明|切换)?|语气|音效(?:设计|说明)?|环境音效?|环境声|字幕|备注|听者反应"
    rf"|背景音|(?:旁白|台词|口型|配音)要求|录音说明|BGM|SFX|Scene|Shot|{_EFFECT_FIELD.pattern})\s*[：:】\]])", re.I,
)
_TURN_END = re.compile(_PERFORMANCE.pattern + r'|[。！？!?…；;](?:[ \t]*[）)】\]])?|\.(?=\s)|(?=[（(【\[])', re.I)
_INLINE_SHIFT = re.compile(r"^\s*[（(【\[]\s*(开口(?:说)?|出声|说出口|对白|心声|内心(?:独白|话|声|OS|吐槽)?|心[中里]吐槽|心想|心里想|O\.?S\.?)\s*[）)】\]]\s*[：:]?\s*(?=[^：:\s])", re.I)
_REPORTED = re.compile(r"^(?:[我你他她它您]们?)?(?:说|说道|问|问道|答|回答|想|喊|写道|写着|表示|解释|比如|例如)$")


def _stage_heading(text: str) -> bool:
    """只认独立栏目名。带内容的【音效：…】仍由表演括注处理，后面的对白继续。"""
    note = _BRACKET.match(text) if text.startswith(("【", "[")) else None
    return bool(note and _INLINE_STAGE.fullmatch(note[0].rstrip()))


def is_visual_note(text: str) -> bool:
    """清洗分镜卡时也保留台词解析器能辨认的场记和动作括注。"""
    return _stage_heading(text) or bool(_PERFORMANCE.fullmatch(text))


def speech_turns(raw: str, *, shot: bool = False, names: set[str] | None = None,
                 after_action: bool = False) -> list[str]:
    """按句末和明确的发声切换标记切行，保留原文的名字和括号。"""
    if "：" not in raw and ":" not in raw and "【" not in raw and "[" not in raw:
        return [raw]
    if not after_action and not _speech_line(raw, shot, names):
        return [raw]
    turns = []
    prev = 0
    prefix = ""
    for end in _TURN_END.finditer(raw):
        # 只检查下一句的开头，长段落不重复扫描后面所有正文。
        following = raw[end.end():end.end() + 120]
        # 没写句号的「糟了（开口）别过来」也换声道，但不拆开「叶青（心声）：…」。
        if not end[0]:
            if end.end() > prev and _stage_heading(following):
                if prior_text := raw[prev:end.end()].strip():
                    turns.append(prefix + prior_text)
                prev, prefix = end.end(), ""
                continue
            tag = _INLINE_SHIFT.match(following)
            if not tag or end.end() <= prev:
                continue
            prior = _speech_line(prefix + raw[prev:end.end()].strip(), shot, names)
            if not prior:
                continue
            # 普通圆括号也可能是原话，例如「我说的（心声）是书名」。
            if (following[0] in "（(" and not tag[0].rstrip().endswith(("：", ":"))
                    and not raw[prev:end.end()].rstrip().endswith(("，", ","))
                    and not (prior.kind == "inner" and tag[1] in {"开口", "开口说", "说出口", "出声", "对白"})):
                continue
        # 只在括注两侧都有角色时断开，保留「林逸：（低声）【心声】…」的归属。
        if end[1] and (not raw[prev:end.start()].strip() or not _SPEAKER_LINE.match(following.lstrip().removeprefix("@"))):
            continue
        bracket = _BRACKET.match(following.lstrip())
        enclosed = bracket and _ENCLOSED_VOICE.match(bracket[0])
        aside = bool(enclosed and enclosed[3].upper().replace(".", "") in _INNER)
        cue = _speech_line(bracket[0] if bracket and aside else following, shot, names)
        # 「林逸（心声）：糟了。（开口）等我。」只在同一行继承上一句明确的角色。
        shift = _INLINE_SHIFT.match(following) if not cue or not cue.speaker else None
        next_prefix = ""
        if aside or (shift and not _INLINE_STAGE.match(following[shift.end():])):
            prior = _speech_line(prefix + raw[prev:end.end()].strip(), shot, names)
            if prior and prior.speaker and prior.kind in {"inner", "dialogue"}:
                next_prefix = f"{prior.speaker}：" if aside else f"{prior.speaker}（{shift[1]}）："
        # 「林默：快走。叶青：（摇头）」也要在叶青前断开，但不把她算作发声者。
        if not cue and not shift and not nonverbal_speakers(following):
            if not _INLINE_STAGE.match(following) or _PERFORMANCE.match(following.lstrip()):
                continue
        elif cue and (cue.speaker.lower() in {"http", "https"}
                      or (_REPORTED.fullmatch(cue.speaker) and not (names and cue.speaker in names))):
            continue
        turns.append(prefix + raw[prev:end.end()].strip())
        prefix = next_prefix
        prev = end.end() + (shift.end() if shift and prefix else 0)
    if not turns:
        return [raw]
    return [*turns, prefix + raw[prev:].strip()]


def split_inline_speech(body: str | None, *, names: set[str] | None = None) -> str:
    """拆开「△ 动作。甲：…！乙（心声）：…」中挤在一行的动作和每轮发声。"""
    return "\n".join(turn for line in (body or "").splitlines()
                     for turn in speech_turns(line, shot=True, names=names, after_action=True))


def fragment_speech_lines(body: str | None, *, names: set[str] | None = None) -> list[SpeechLine]:
    """已拆好的分镜允许单字回应和动作之后的发声。原文导入仍按普通段落解析。"""
    return speech_lines(split_inline_speech(body, names=names), shot=True, names=names)


def cue_ranges(source: str, cues: list[SpeechLine]) -> list[tuple[float, float]]:
    """一行只给一句定时。漏标、多人共用区间或旧台词不能拿来定位。"""
    def seconds(stamp: str) -> float:
        value = 0.0
        for part in stamp.replace(",", ".").split(":"):
            value = value * 60 + float(part)
        return value

    if not cues or not re.search(r"\d", source):
        return []
    ranges = []
    names = {cue.speaker for cue in cues if cue.speaker}
    for raw in source.splitlines():
        row = _SHOT_LABEL.sub("", _LEADING.sub("", raw))
        bracket = _BRACKET.match(row)
        stamp = _CUE_TIME.fullmatch(bracket[1].strip()) if bracket else _CUE_TIME.match(row)
        if not stamp or not (stamp[2] or stamp[4]):
            continue
        turns = fragment_speech_lines(row, names=names)
        if not turns:
            continue
        if len(turns) != 1 or len(ranges) == len(cues):
            return []
        expected = cues[len(ranges)]
        if turns[0][:2] != expected[:2]:
            return []
        ranges.append((seconds(stamp[1] or stamp[3]), seconds(stamp[2] or stamp[4])))
    return ranges if len(ranges) == len(cues) else []


def speech_lines(body: str | None, *, shot: bool = False, names: set[str] | None = None) -> list[SpeechLine]:
    """按原文顺序保留每句的音色归属和声音来源。只有 dialogue 对口型。"""
    return [
        cue for raw in (body or "").splitlines() for turn in speech_turns(raw, shot=shot, names=names)
        if (cue := _speech_line(turn, shot, names))
    ]


def is_empty_cast(names: list[str] | set[str]) -> bool:
    """台本显式写了「在场角色：无」；没有填写名单时不能推定为空镜。"""
    return bool(names) and all(name.lower() in {"无", "空镜", "无人物", "无人", "无人出镜", "无角色", "none"} for name in names)


# 只认整行的无对白说明。单字答话「无」和角色说的「无对白。」仍是原文台词。
_NO_DIALOGUE = re.compile(
    r"(?m)^[ \t]*(?:(?:台词|对白|对话)(?:内容)?[ \t]*[：:][ \t]*(?:无|没有|无对白|无台词|无人声)"
    r"|无对白|无台词|无人声)[。.]?[ \t]*\r?$"
)


def no_voice_requested(source: str) -> bool:
    """单独写明「无人声」才排除旁白和心声。「无对白」仍可有独立画外音。"""
    if not source or "无人声" not in source or "<d>" in source:
        return False
    return any("无人声" in note[0] for note in _NO_DIALOGUE.finditer(source))


def nonverbal_only(source: str) -> bool:
    """确认没有解析出台词后，识别无言表演和只含场记的旧台词字段。"""
    rows = [line for line in source.splitlines() if line.strip()]
    return bool(rows and (_NO_DIALOGUE.search(source) or all(_INLINE_STAGE.match(line) for line in rows)
                          or nonverbal_speakers(source)))


def shot_speech_lines(speaker: str, dialogue: str, mode: str = "", *, source: str = "",
                      characters: object = None) -> list[SpeechLine]:
    """画布可能把名字、括号标记和台词拆在不同字段，按剧本同一规则识别。"""
    if mode in {"silent", "singing"}:
        return []
    visible = {str(name or "").strip().removeprefix("@").strip() for name in characters} - {""} if isinstance(characters, list) else set()
    names = visible | {speaker.strip().removeprefix("@").strip()}
    # 旧画布可能把场记栏名另存为说话人，不能从回填字段再把这条说明配成画外音。
    if speaker and is_stage_field(speaker) and re.search(rf"(?m)^\s*{re.escape(speaker)}\s*[：:]", source):
        dialogue = ""
    cues = fragment_speech_lines(dialogue, names=names)
    if dialogue and not cues:
        # 旧画布也可能将「姓名：（动作）」整行存入台词，不能补上第二个说话人再朗读。
        dialogue = "" if nonverbal_only(dialogue) else without_performance_notes(dialogue)
    if dialogue and not cues:
        note = re.match(r"^([（(【\[][^）)】\]]+[）)】\]])\s*[：:]?\s*(.+)$", dialogue)
        if note:
            cues = speech_lines(f"{speaker or '某人'}{note[1]}：{note[2]}", shot=True, names=names)
            if cues and not speaker:
                cues[0] = cues[0]._replace(speaker="")
            if cues and cues[0].kind == "dialogue":
                cues = []
        if not cues:
            cues = speech_lines(f"{speaker}：{dialogue}", shot=True, names=names) if speaker and "\n" not in dialogue else []
        if not cues:
            cues = [SpeechLine(speaker, dialogue, "dialogue")]
    # 用户编辑后的具名剧本优先。相同台词只在一个字段标了画外声时也要保留标记。
    script = fragment_speech_lines(source, names=names) if source and "<d>" not in source else []
    if script:
        if [line.text for line in script] == [line.text for line in cues]:
            cues = [
                saved if line.kind == "dialogue" and saved.kind != "dialogue" and saved.speaker == line.speaker else line
                for line, saved in zip(script, cues)
            ]
        else:
            cues = script
    elif cues and no_voice_requested(source):
        # 没有新台词，且分镜已明确改成无人声，不从上次的参数恢复任何语音。
        return []
    elif cues and source and "<d>" not in source and mode != "voiceover":
        # 原稿把一句改成了无言动作，但画布参数可能还留着上次的对白。保留独立画外声。
        quiet = nonverbal_speakers(source)
        no_dialogue = _NO_DIALOGUE.search(source)
        cues = [line for line in cues if line.kind != "dialogue" or (not no_dialogue and line.speaker not in quiet)]
    if speaker and len(cues) == 1 and not cues[0].speaker and cues[0].kind == "inner":
        cues[0] = cues[0]._replace(speaker=speaker)
    # 明确逐句写了心声再开口时，旧的整镜画外音标记不能把答话也静掉。
    all_offscreen = is_empty_cast(visible) or (mode == "voiceover" and all(line.kind == "dialogue" for line in cues))
    return [
        line._replace(kind="offscreen")
        if line.kind == "dialogue" and (all_offscreen or (visible and line.speaker and line.speaker not in visible))
        else line for line in cues
    ]


def speech_direction(cue: SpeechLine, speaker: str = "", *, characters: object = None) -> str:
    """声音归属与口型分开约束，工作台与画布共用。"""
    owner = cue.speaker or speaker
    if cue.kind == "dialogue":
        listeners = "其他人"
        if owner and isinstance(characters, list):
            cast = dict.fromkeys(str(name or "").strip().removeprefix("@").strip() for name in characters)
            if owner in cast:
                listeners = "、".join(name for name in cast if name and name != owner and not is_empty_cast([name])) or listeners
        return f"只有{owner or '指定说话人'}开口，{listeners}闭口倾听，说完收口再交给下一句"
    voice = {
        "inner": (f"{owner}的" if owner else "") + "内心声，只有观众听见",
        "broadcast": "广播声来自扬声器",
        "narration": "画外旁白",
        "offscreen": f"{owner}的画外音" if owner else "画外音",
    }[cue.kind]
    return f"{voice}，全员闭口，不对口型"


def single_voice_owner(cues: list[SpeechLine]) -> str:
    """单个音色槽只给有明确归属的同一角色，不让一人配完多人或广播。"""
    names = {line.speaker if line.kind != "broadcast" else "" for line in cues}
    return names.pop() if len(names) == 1 else ""


def align_shot_voice_directions(prompt: str, cues: list[SpeechLine], speaker: str, mode: str) -> str:
    """台词编辑后只移除画布模板里互相冲突的整行指令，保留自定义表演要求。"""
    if not any(tag in prompt for tag in ("本镜唯一主说话人：", "音频模式：", "画外音仅保留声音")):
        return prompt
    if cues:
        spoken = any(cue.kind == "dialogue" for cue in cues)
        offscreen = any(cue.kind != "dialogue" for cue in cues)
    elif no_voice_requested(prompt):
        spoken = offscreen = False
    else:
        spoken = mode == "dialogue" or bool(speaker and not mode)
        offscreen = mode == "voiceover"
    kept = []
    for original in prompt.splitlines():
        line = original.strip()
        if line == "音频模式：角色对白，不唱歌。" and (not spoken or offscreen):
            continue
        if line == "画外音仅保留声音，画面人物闭口，不对口型，不出字幕。" and (spoken or not offscreen):
            continue
        if line == "音频模式：无人声。" and (spoken or offscreen):
            continue
        owner = re.fullmatch(r"本镜唯一主说话人：([^；]+)；其他在场角色闭口无声。", line)
        if owner and (not spoken or offscreen or owner[1].removeprefix("@") != speaker.removeprefix("@")):
            continue
        kept.append(original)
    return "\n".join(kept).strip()


def silent_visual_prompt(prompt: str, speaker: str, characters: object) -> str:
    """只在无人声任务的发送稿里去掉明确台词，保留未识别的字段、道具文字与同行动作。"""
    names = {str(name).strip().removeprefix("@") for name in characters} if isinstance(characters, list) else set()
    if speaker:
        names.add(speaker.strip().removeprefix("@"))
    visual = []
    for raw in align_shot_voice_directions(prompt, [], speaker, "silent").splitlines():
        turns = speech_turns(raw, shot=True, names=names, after_action=True)
        kept = []
        for turn in turns:
            line = _SHOT_LABEL.sub("", turn.strip())
            cue = _speech_line(line, True, names)
            if (_CANVAS_LINE.match(line) or _DIALOGUE_LABEL.match(line)
                    or cue and (cue.kind != "dialogue" or cue.speaker in names or line.startswith("@"))):
                continue
            kept.append(turn)
        visual.extend([raw] if len(kept) == len(turns) else kept)
    return "\n".join(visual).strip()


def dialogue_lines(body: str | None) -> list[tuple[str, str]]:
    """兼容旧调用者，仅画内对白返回角色名，其他声音的说话人留空。"""
    return [(line.speaker if line.kind == "dialogue" else "", line.text) for line in speech_lines(body)]


def voice_text(body: str | None, *, fragment: bool = False) -> str:
    """这一镜要合成的声音文本：把抽出来的台词行连起来（不含说话人）。

    一行一句，TTS 按换行断句，配音节奏跟剧本一致。
    """
    lines = fragment_speech_lines(body) if fragment else speech_lines(body)
    return "\n".join(line.text for line in lines)


def voiceover_speaker(body: str | None) -> str | None:
    """这段画外音该用谁的声音；写的是裸旁白（第三人称解说）就返回 None。

    `陈磊（内心）：…` 这种要按陈磊的音色念 —— 旁白在这个体裁里常常就是主角的内心
    独白，一律配第三方解说音色会跟他自己的对白对不上。取第一个有归属的那句。
    """
    for line in speech_lines(body):
        if line.speaker and line.kind not in ("dialogue", "broadcast"):
            return line.speaker
    return None
