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

# 行首的编排符号：△ / ▲ / **加粗** / # 标题 / 【BGM：…】这类标记，可以叠好几层
_LEADING = re.compile(r"^\s*(?:[△▲]|\*{1,2}|#{1,6}|\s|【[^】]*】)+")

# 行首的镜号标签：「镜头一：」「镜头 2：」「镜3：」—— 拆镜模型把正文写成
# 「镜头N：<原文>」，这不是说话人。不剥掉的话「镜头二」会被当成角色名，
# 整段旁白 / 动作描写就被当台词念出来（实测每镜都多念一大段，配音就飘了）。
_SHOT_LABEL = re.compile(r"^\s*镜(?:头)?\s*[0-9一二三四五六七八九十百]+\s*[：:]\s*")

# 短名字（中文/字母/·/-/_，≤5 字）+ 可选（情绪或动作）+ 冒号 + 台词
# 名字两侧可以裹 `**` 加粗（参考站的实际排版：`△**李基基**（语气诚恳）：…`）
# 卡到 5 字：中文角色名很少超过 4 字，而「教室门框位置：…」「片头叠字依次浮现：…」
# 这类**带标签的描述行**至少 6 字 —— 长度是最省事的一道闸。
_SPEAKER_LINE = re.compile(
    r"^(?P<who>(?i:O\.S\.?|V\.O\.?)|[一-鿿A-Za-z·\-_][一-鿿A-Za-z0-9·\-_]{0,4})"
    r"\*{0,2}"
    r"(?P<note>(?:\s*[（(【\[][^）)】\]]*[）)】\]])*)"
    r"\*{0,2}"
    r"\s*[：:]\s*"
    r"(?P<text>.+)$"
)

_NOTE_SEPARATOR = re.compile(r"[\s（()）【】\[\]，,、；;：:/｜|·+＋-]+")
_INNER = {"内心", "独白", "心声", "内心独白", "内心声", "内心OS", "OS"}
_OFFSCREEN = {"画外音", "画外", "VO"}
_NARRATOR = {"旁白", "画外旁白", "解说"}
_BROADCAST = {"广播", "广播声", "火车广播", "列车广播", "车厢广播", "车站广播", "站内广播"}
NARRATION_NAMES = _INNER | _OFFSCREEN | _NARRATOR | {"vo", "os", "V.O.", "O.S.", "v.o.", "o.s."}

# 剧本里的结构性标签，长得像「名字：…」但不是台词，别当说话人
_STOP_WHO = {
    "出场人物", "人物", "角色", "角色表", "场景", "时间", "地点", "道具", "类型",
    "标题", "集数", "片名", "剧名", "备注", "镜头", "景别", "运镜", "音乐", "配乐",
    "音效", "BGM", "bgm", "字幕", "画外", "提示", "注意", "说明", "风格", "画幅",
    # 老台本字段回填进来的那些标签（≤5 字的才需要列，长的被 _SPEAKER_LINE 挡掉了）
    "空镜", "画面", "正文", "台词", "对白", "音效设计",
}


class SpeechLine(NamedTuple):
    speaker: str
    text: str
    kind: Literal["dialogue", "inner", "offscreen", "narration", "broadcast"]


def speech_lines(body: str | None) -> list[SpeechLine]:
    """按原文顺序保留每句的音色归属和声音来源。只有 dialogue 对口型。"""
    out: list[SpeechLine] = []
    for raw in (body or "").splitlines():
        line = _LEADING.sub("", raw).strip()
        line = _SHOT_LABEL.sub("", line).strip()
        if not line:
            continue
        m = _SPEAKER_LINE.match(line)
        if m is None:
            continue
        who = m.group("who").strip()
        text = m.group("text").strip()
        # 说话人不能是 @资产 引用（导入的复合文本里有 `@asset:11（os）：…`）
        if not who or "@" in who or who in _STOP_WHO or len(text) < 2:
            continue
        # 只匹配独立标记，避免在角色名、动作描述或台词里误认「心声」「OS」。
        label = who.upper().replace(".", "")
        notes = set(_NOTE_SEPARATOR.split(m.group("note").upper().replace(".", "")))
        speaker = "" if label in NARRATION_NAMES else who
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
        out.append(SpeechLine(speaker, text, kind))
    return out


def dialogue_lines(body: str | None) -> list[tuple[str, str]]:
    """兼容旧调用者，仅画内对白返回角色名，其他声音的说话人留空。"""
    return [(line.speaker if line.kind == "dialogue" else "", line.text) for line in speech_lines(body)]


def voice_text(body: str | None) -> str:
    """这一镜要合成的声音文本：把抽出来的台词行连起来（不含说话人）。

    一行一句，TTS 按换行断句，配音节奏跟剧本一致。
    """
    return "\n".join(text for _, text in dialogue_lines(body))


def voiceover_speaker(body: str | None) -> str | None:
    """这段画外音该用谁的声音；写的是裸旁白（第三人称解说）就返回 None。

    `陈磊（内心）：…` 这种要按陈磊的音色念 —— 旁白在这个体裁里常常就是主角的内心
    独白，一律配第三方解说音色会跟他自己的对白对不上。取第一个有归属的那句。
    """
    for line in speech_lines(body):
        if line.speaker and line.kind not in ("dialogue", "broadcast"):
            return line.speaker
    return None
