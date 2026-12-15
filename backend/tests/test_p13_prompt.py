"""打磨13：英文稿平台规则编号 / 互相引用、篇幅来源统计、老项目旧预设词落盘同步、109 个风格两条链路媒介一致。

都是纯函数，不调模型、不连库。
"""

from __future__ import annotations

import re

import pytest

from app.services import h3_official as o
from app.services import image_prompt as ip
from app.services import style_presets as sp
from app.services.production_rules import H3_PROJECT_STYLE


# ---------------------------------------------------------------- ③ PLATFORM_RULES 编号与互相引用

def _rule_titles() -> dict[int, str]:
    return {int(n): title for n, title in re.findall(r"(?m)^(\d+)\. ([^：:（\n]+)", o.PLATFORM_RULES)}


def test_platform_rules_numbered_1_to_20_once_each():
    numbers = [int(n) for n in re.findall(r"(?m)^(\d+)\. ", o.PLATFORM_RULES)]
    assert numbers == list(range(1, 24))  # 11-27 加了第 21 条（可写字表面留白）、第 22 条（比喻按尺度画）、第 23 条（相邻同人镜头换景别）


def test_rule_cross_references_point_to_existing_rules():
    refs = {int(n) for n in re.findall(r"第 (\d+) 条", o.PLATFORM_RULES)}
    # 「上文…第 6 条」指母提示词「保留对白、禁止对白字幕」那一节，也在 1–20 范围内
    assert refs and all(1 <= n <= 20 for n in refs)


def test_quality_hints_cite_the_matching_rule():
    titles = _rule_titles()
    assert "篇幅" in titles[6] and "服装锁" in titles[12] and "物件状态" in titles[17]
    assert "情绪" in titles[18] and "运镜" in titles[19]
    source = open(o.__file__, encoding="utf-8").read()
    body = source[source.index("def quality_hints"):source.index("def _condense_one")]
    cited = {int(n) for n in re.findall(r"第 (\d+) 条", body)}
    assert cited <= {6, 12, 17, 18, 19}


def test_platform_rules_insert_stays_inside_card_shot():
    """11-26 用户拍板方案 A1：强调物件不再另起 [Shot N]，写在分镜卡对应的那个镜头里。"""
    r = o.PLATFORM_RULES
    assert "另起一个 [Shot N]" not in r and "在分镜卡里对应的那个 [Shot N] 写 cut to a close-up insert" in r
    assert "不停在单人大特写" in r


# ---------------------------------------------------------------- ⑤ 篇幅来源统计

def _long_draft() -> str:
    head = ("Scene：@候车亭\nCharacters：@老人, @女孩\nObjects：N/A\nStyle：Stop-motion animation.\n"
            "Duration：15 seconds\nH3 Mode：T2VA\nScene Layout：Closed Cast Lock: Exactly two unique human beings "
            "exist in the entire video: @老人 and @女孩.\n\nintegrated_multimodal_description:\nA quiet dusk.\n\n")
    shots = []
    for i in range(1, 6):
        shots.append(
            f"[Shot {i}] Exactly one person is visible: @老人. The camera performs a slow Push In to a medium shot. "
            "@老人 remains seated at the entrance-side end of the bench, facing the floor in front of it, with both "
            "feet planted and hips on the slats. @女孩 remains off-screen, standing in front of the far right end, "
            "facing the seat with both boots planted and hands empty. @老人's lips stay closed and motionless with "
            "zero speech-related mouth or jaw articulation. His brow loosens and he exhales slowly. " + "x" * 900)
    return head + "\n\n".join(shots) + "\n\noverall_soundscape:\nWind.\n\nnon_diegetic_music:\nNone."


def test_length_breakdown_counts_repeated_sentence_kinds():
    counts = o.length_breakdown(_long_draft())
    assert counts["offscreen"] >= 5 * 110 and counts["silent"] >= 5 * 80
    assert counts["pose"] > 4 * 80  # Shot 1 的站位本来就要写全，不算
    assert counts["headcount"] > 0 and counts["system"] == 0


def test_length_sources_skip_headcount_and_small_parts():
    text = o.length_sources(_long_draft())
    assert text.startswith("画外人物约") or text.startswith("不说话口型说明约")
    assert "人数名单" not in text and "系统补" not in text
    assert o.length_sources("") == "" and o.length_breakdown(None)["offscreen"] == 0


def test_long_warning_names_sources_and_keeps_plain_prefix():
    w = [h for h in o.check_output(_long_draft(), picture_count=0) if "超过 7000" in h]
    assert w and re.match(r"^英文稿 \d+ 字符，超过 7000（未截断）", w[0])
    assert "重复性的句子主要在：" in w[0]


def test_offscreen_speaker_sentence_not_counted():
    text = _long_draft().replace(
        "@女孩 remains off-screen, standing in front of the far right end, facing the seat with both boots planted "
        "and hands empty.", "@女孩 continues as the off-screen dialogue source and says: <d>[Chinese]好</d>")
    assert o.length_breakdown(text)["offscreen"] == 0


# ---------------------------------------------------------------- 公开查找函数（h3_official 不再读私有名字）

def test_preset_of_style_matches_old_private_lookup():
    for key, preset in sp.STYLE_PRESETS.items():
        assert sp.preset_of_style(key, "") is preset
        assert sp.preset_of_style("", preset.prompt) is preset
        assert sp.preset_of_style("", "  " + preset.prompt.replace("，", "， ", 1) + " ") in (preset, None)
        assert o._preset(key, "") is preset and o._preset("", preset.prompt) is preset
    for old, new in sp.LEGACY_STYLE_MAP.items():
        assert sp.preset_of_style(old, "") is sp.STYLE_PRESETS[new]
    assert sp.preset_of_style("", "") is None and sp.preset_of_style("no-such-key", "自定义") is None


def test_strip_negated_same_as_private_regex():
    for text in ("二维手绘，不要三维感", "避免真人照片，黏土动画", "非常写实的三维渲染", "", None):
        assert sp.strip_negated(text) == sp._NEGATED.sub("", str(text or ""))
        assert o._strip_negated(str(text or "")) == sp.strip_negated(text)


# ---------------------------------------------------------------- ② 老项目旧预设词落盘同步

def _history_cases():
    for key, olds in sp.PRESET_NEGATIVE_HISTORY.items():
        for old in olds:
            yield key, old


def test_every_recorded_old_negative_is_synced():
    cases = list(_history_cases())
    assert len(cases) >= 5
    for key, old in cases:
        preset = sp.STYLE_PRESETS[key]
        cfg = {"style_key": key, "style_prompt": preset.prompt, "style_negative": old, "other": 1}
        synced, changed = sp.sync_stored_style(cfg)
        assert changed == ["style_negative"] and synced["style_negative"] == preset.negative
        assert synced["other"] == 1 and synced["style_prompt"] == preset.prompt
        assert cfg["style_negative"] == old  # 原 config 不变
        # 同步前后实际生效的词一样（读的时候本来就会换新）
        assert sp.effective_style_negative(synced) == sp.effective_style_negative(cfg) == preset.negative
        assert sp.effective_style(synced) == sp.effective_style(cfg)
        assert sp.style_effective_info(cfg)["negative_source"] == sp.STYLE_SOURCE_UPGRADED
        assert sp.style_effective_info(synced)["negative_source"] == sp.STYLE_SOURCE_PRESET


def test_sync_matches_without_key_and_with_extra_whitespace():
    old = sp.PRESET_NEGATIVE_HISTORY["stop-motion-animation"][0]
    preset = sp.STYLE_PRESETS["stop-motion-animation"]
    synced, changed = sp.sync_stored_style({"style_prompt": preset.prompt, "style_negative": old})
    assert changed == ["style_negative"] and synced["style_negative"] == preset.negative
    synced, changed = sp.sync_stored_style({"style_key": preset.key, "style_negative": "  " + old + "\n"})
    assert changed == ["style_negative"]


@pytest.mark.parametrize("negative", [
    "过分光滑数码表面，无关玩偶化，刻意模糊，低质量，模糊，水印，标志，文字，字幕，我自己加的",  # 用户改过
    "",  # 没存
    None,
])
def test_sync_leaves_user_edits_and_empty_alone(negative):
    cfg = {"style_key": "stop-motion-animation", "style_negative": negative}
    synced, changed = sp.sync_stored_style(cfg)
    assert changed == [] and synced is cfg


def test_sync_leaves_current_and_other_presets_old_words_alone():
    preset = sp.STYLE_PRESETS["stop-motion-animation"]
    cfg = {"style_key": preset.key, "style_prompt": preset.prompt, "style_negative": preset.negative}
    assert sp.sync_stored_style(cfg) == (cfg, [])
    other_old = sp.PRESET_NEGATIVE_HISTORY["3d-cartoon-miniature"][0]
    cfg = {"style_key": "stop-motion-animation", "style_negative": other_old}
    assert sp.sync_stored_style(cfg) == (cfg, [])
    cfg = {"style_prompt": "我自己写的风格", "style_negative": sp.PRESET_NEGATIVE_HISTORY["stop-motion-animation"][0]}
    assert sp.sync_stored_style(cfg) == (cfg, [])  # 认不出属于哪个预设


@pytest.mark.parametrize("config", [None, [], "x", 3])
def test_sync_non_dict_config_returned_as_is(config):
    assert sp.sync_stored_style(config) == (config, [])
    assert sp.stored_style_updates(config) == {}


def test_sync_prompt_history_too():
    key = "stop-motion-animation"
    preset = sp.STYLE_PRESETS[key]
    saved = dict(sp.PRESET_PROMPT_HISTORY)
    try:
        sp.PRESET_PROMPT_HISTORY[key] = ("旧版定格动画正文",)
        cfg = {"style_prompt": "旧版定格动画正文", "style_negative": sp.PRESET_NEGATIVE_HISTORY[key][0]}
        synced, changed = sp.sync_stored_style(cfg)
        assert sorted(changed) == ["style_negative", "style_prompt"]
        assert synced["style_prompt"] == preset.prompt and synced["style_negative"] == preset.negative
        # 风格 hash 按生效正文算，同步前后一样 → 已出的素材不会因为落盘被判过期
        assert sp.style_hash(sp.effective_style(cfg)) == sp.style_hash(sp.effective_style(synced))
    finally:
        sp.PRESET_PROMPT_HISTORY.clear()
        sp.PRESET_PROMPT_HISTORY.update(saved)


# ---------------------------------------------------------------- ④ 109 个风格：定妆图和英文稿走同一种媒介

_DESC = {"character": "七十岁老人，脸上皱纹很深，穿深蓝色棉袄。", "scene": "乡村候车亭，木长凳，铁皮顶棚。",
         "prop": "牛皮纸袋，装着三个橘子。"}
_LOCK_HEAD = {
    "live": "## 风格锁定（真人仿真版",
    "flat": "## 风格锁定（2D 插画 / 二维动画版",
    "preset3d": "## 风格锁定（按项目风格预设",
    "anime3d": "## 风格锁定（3D动漫版",
}


def _official_branch(key: str, style: str, live: bool):
    """和 comic._generate_official_h3_impl 里判断画风的几行同一口径（那边改了这里也要跟）。"""
    flat = not live and o.is_flat_2d(key, style)
    anime = flat and o.is_anime_cel(key, style)
    medium_3d = "" if (live or flat) else sp.style_medium_en(key, style)
    base = medium_3d or (o.ANIME_CEL_BASE if anime else H3_PROJECT_STYLE["realistic" if live else ("2d" if flat else "3d")])
    head = o.official_system(live, flat_2d=flat, medium_3d=medium_3d, anime_cel=anime).split("\n", 1)[0]
    return flat, medium_3d, base, head


@pytest.mark.parametrize("key", sorted(sp.STYLE_PRESETS))
def test_every_preset_same_medium_in_asset_sheet_and_official_draft(key):
    preset = sp.STYLE_PRESETS[key]
    cfg = {"style_key": key, "style_prompt": preset.prompt, "style_negative": preset.negative}
    style = sp.effective_style(cfg, preset.prod_style)
    negative = sp.effective_style_negative(cfg, preset.prod_style)
    live = sp.is_live_action(cfg, preset.prod_style)
    medium = ip._medium_of(style)
    assert medium == sp.preset_medium(key)
    assert live == (preset.prod_style == "realistic") == (medium == sp.MEDIUM_LIVE)
    for kind, desc in _DESC.items():
        assert "【风格锁定】" in ip.build_asset_image_prompt(kind, desc, name="X", style=style, negative=negative)
    flat, medium_3d, base, head = _official_branch(key, style, live)
    assert base.strip()
    if medium == sp.MEDIUM_LIVE:
        assert head.startswith(_LOCK_HEAD["live"])
    elif medium in (sp.MEDIUM_2D, sp.MEDIUM_2D_PAINT):
        assert flat and head.startswith(_LOCK_HEAD["flat"])
    elif medium in (sp.MEDIUM_PHYSICAL, sp.MEDIUM_3D_REAL):
        assert medium_3d and head.startswith(_LOCK_HEAD["preset3d"])  # 不能落到「3D anime CG, cel-shaded」
    else:
        assert medium == sp.MEDIUM_3D and not flat
        assert head.startswith(_LOCK_HEAD["preset3d"] if medium_3d else _LOCK_HEAD["anime3d"])
