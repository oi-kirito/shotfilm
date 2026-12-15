"""打磨12：素材定妆图风格一致性第二轮（零调用，不连库）。

见 docs/交接资料/打磨12_定妆图风格.md：
- 默认风格「国漫」（没选预设的老项目）原来不加风格锁，视频那边却一律按 3D anime CG 写 → 定妆图按三维锁；
- 角色 / 道具设定板的【风格】段里「戏剧化逆光、霓虹招牌、湿润路面、浅景深、35 毫米镜头」这类打光 / 环境 / 镜头短语
  和同一行的「均匀中性棚拍光」、约束段的「无逆光、无霓虹/街道」打架 → 裁掉（带配色 / 材质的保留）；
- 预设负向词里和模板打架的（港片「无菌感棚拍光线」「空旷街道」、黑色电影「平淡光线」）只在素材出图里去掉；
- 人偶类角色脸偏写实：主体句点明人偶、【角色还原】不再要求「肤质」、负向词补写实人脸类、描述里的写实细节改概括表现；
- 实体模型类场景 / 道具 / 人偶同一微缩比例；
- 设置弹窗显示「实际生效」的风格词：style_effective_info 与前端 effectiveStyleInfo 同一口径。
"""

from __future__ import annotations

import re
from pathlib import Path

import pytest

from app.services import style_presets as sp
from app.services.image_prompt import (
    CHARACTER_LIVE_LOCK,
    PHYSICAL_LOCKS,
    PUPPET_FACE_NOTE,
    PUPPET_NEGATIVE_EXTRA,
    PUPPET_SUBJECT_PREFIX,
    _SCENE_NEGATIVE_EXTRA,
    _SHEET_SOFT_DROP,
    _adapt_style,
    _sheet_soft_drop,
    build_asset_image_prompt,
)

FRONTEND = Path(__file__).resolve().parents[2] / "frontend" / "src"
KINDS = ("character", "scene", "prop")
LOCK_3D = "最终画面必须是三维动画剧照，明确不是真人实拍照片、不是实景摄影，不使用真人演员与真实摄影质感。"
DESC = {
    "character": "七十岁老人，脸上皱纹很深，皮肤黝黑粗糙。穿深蓝棉袄，围红围巾。",
    "scene": "清晨的乡村候车亭，木质长凳，铁皮顶棚。远处是田野与薄雾。",
    "prop": "一个牛皮纸袋，装着三个橘子。",
}
NAMES = {"character": "老人", "scene": "候车亭", "prop": "纸袋"}


def _sections(text: str) -> dict[str, str]:
    out = {}
    for line in text.split("\n"):
        m = re.match(r"(【[^】]+】)(.*)", line)
        if m:
            out[m.group(1)] = m.group(2)
    return out


def _prompt(key: str, kind: str, **kw) -> str:
    preset = sp.STYLE_PRESETS[key]
    return build_asset_image_prompt(kind, DESC[kind], name=NAMES[kind], style=preset.prompt,
                                    negative=preset.negative, **kw)


def _style_line(prompt: str) -> str:
    return _sections(prompt)["【风格】"].split("；均匀")[0]


# ------------------------------------------------------------------ 默认国漫加三维锁
@pytest.mark.parametrize("kind", KINDS)
def test_default_guoman_style_gets_3d_lock(kind):
    out = build_asset_image_prompt(kind, DESC[kind], name=NAMES[kind], style=sp.DEFAULT_STYLE)
    assert _sections(out)["【风格锁定】"] == LOCK_3D
    # 前后空白不影响
    out2 = build_asset_image_prompt(kind, DESC[kind], name=NAMES[kind], style=f"  {sp.DEFAULT_STYLE} ")
    assert _sections(out2)["【风格锁定】"] == LOCK_3D


def test_default_lock_only_for_the_exact_default_text():
    assert sp.style_medium_kind("", sp.DEFAULT_STYLE) == sp.MEDIUM_3D
    assert sp.guess_medium(sp.DEFAULT_STYLE) == ""          # 关键词猜测口径不变（打磨11 测试依赖）
    assert sp.style_medium_kind("", "国漫风格") == ""        # 用户自己写的短词不擅自锁
    assert "【风格锁定】" not in build_asset_image_prompt("character", "少年。", style="国漫风格，电影感构图")
    # 默认国漫的兜底负向词仍去掉「卡通 / 动漫 / 三维渲染感」，不和三维锁打架
    cons = _sections(build_asset_image_prompt("character", "少年。", style=sp.DEFAULT_STYLE))["【约束】"]
    assert "三维渲染感" not in cons and "卡通" not in cons.split("避免")[-1]


# ------------------------------------------------------------------ 设定板裁掉打光 / 环境 / 镜头
def test_hong_kong_character_sheet_has_no_street_or_backlight():
    line = _style_line(_prompt("hong-kong-cinema", "character"))
    assert line.startswith("港片电影氛围")           # 媒介句保住（原来带「氛围」被整句裁掉）
    for word in ("霓虹", "街道", "柏油路", "路灯", "逆光", "手持", "运动模糊"):
        assert word not in line, word


def test_sheet_drops_conflicting_clauses_for_many_presets():
    cases = {
        "classic-film-noir": ("路面", "夜色", "布光"),
        "oriental-ink-fantasy": ("山峦",),
        "dark-fantasy-illustration": ("遗迹", "迷雾", "逆光"),
        "cinematic-realism": ("景深", "35毫米镜头"),
        "symmetrical-fairy-tale": ("摄影机",),
        "claymation-stop-motion": ("浅景深", "手工制作的道具"),
    }
    for key, words in cases.items():
        for kind in ("character", "prop"):
            if kind == "prop" and key in sp.ASSET_KIND_STYLES:
                continue  # SHUO 道具专用短句原样用（打磨11 回归测试）
            line = _style_line(_prompt(key, kind))
            for word in words:
                if kind == "prop" and word == "手工制作的道具":
                    continue
                assert word not in line, (key, kind, word)


def test_sheet_keeps_palette_and_material_clauses():
    wuxia = _style_line(_prompt("wuxia-realistic-cinematography", "character"))
    assert "沉稳的墨绿、灰褐与自然暖光" in wuxia and "山水" not in wuxia
    clay = _style_line(_prompt("clay-animation", "character"))
    assert "哑光粘土表面" in clay
    neon = _style_line(_prompt("neon-cyber-cinema", "character"))
    assert "品红" in neon                               # 配色不丢
    assert not _sheet_soft_drop("沉稳的墨绿、灰褐与自然暖光")
    assert not _sheet_soft_drop("柔和棚光、真实接触阴影和哑光粘土表面")
    assert _sheet_soft_drop("戏剧化逆光") and _sheet_soft_drop("35毫米镜头")


def test_every_preset_sheet_style_is_clean_and_non_empty():
    for key in sp.STYLE_PRESETS:
        for kind in ("character", "prop"):
            out = _prompt(key, kind)
            line = _style_line(out)
            assert line.strip(), (key, kind)
            if kind == "prop" and sp.asset_kind_style(sp.STYLE_PRESETS[key].prompt, "prop"):
                continue
            clauses = [c for c in re.split(r"[，,；;]", line) if c.strip()]
            for i, c in enumerate(clauses):
                if i == 0:
                    continue
                assert not _sheet_soft_drop(c), (key, kind, c)
            # 只是裁剪，不算「风格已过期」
            assert not sp.asset_style_stale(out, sp.STYLE_PRESETS[key].prompt), (key, kind)


def test_scene_reference_drops_motion_blur_and_handheld():
    line = _sections(_prompt("hong-kong-cinema", "scene"))["【风格】"]
    assert "运动模糊" not in line and "手持" not in line and "霓虹招牌" in line  # 场景里的环境照留


def test_adapt_style_never_returns_empty():
    for text in ("戏剧化逆光，霓虹招牌", "浅景深", ""):
        for kind in ("character", "prop"):
            assert _adapt_style(text, kind) == text.strip() or _adapt_style(text, kind)


# ------------------------------------------------------------------ 负向词和模板打架的去掉
def test_negative_clash_with_template_removed_only_in_asset_prompts():
    hk = sp.STYLE_PRESETS["hong-kong-cinema"]
    assert "无菌感棚拍光线" in hk.negative and "空旷街道" in hk.negative   # 预设本身没改（视频那边照用）
    char = _sections(_prompt("hong-kong-cinema", "character"))["【约束】"]
    assert "无菌感棚拍光线" not in char and "水印" in char
    scene = _sections(_prompt("hong-kong-cinema", "scene"))["【约束】"]
    assert "空旷街道" not in scene and scene.rstrip("。").endswith(_SCENE_NEGATIVE_EXTRA)
    noir = _sections(_prompt("classic-film-noir", "prop"))["【约束】"]
    assert "平淡光线" not in noir and "明亮日光" in noir


# ------------------------------------------------------------------ 人偶脸
PHYSICAL = [k for k in sp.STYLE_PRESETS if sp.preset_medium(k) == sp.MEDIUM_PHYSICAL]


def test_physical_character_subject_says_puppet_first():
    assert len(PHYSICAL) == 5
    for key in PHYSICAL:
        sec = _sections(_prompt(key, "character"))
        assert sec["【主体】"].startswith(PUPPET_SUBJECT_PREFIX), key
        assert "肤质" not in sec["【角色还原】"] and "人偶面部材质" in sec["【角色还原】"], key
        cons = sec["【约束】"]
        for word in PUPPET_NEGATIVE_EXTRA.split("，"):
            assert word in cons, (key, word)
        assert cons.count("写实人脸") == 1
    note = PUPPET_FACE_NOTE
    assert "深皱纹" in note and "黝黑" in note and "同一比例" in note


def test_puppet_changes_only_for_physical_characters():
    for key in sp.STYLE_PRESETS:
        if key in PHYSICAL:
            continue
        sec = _sections(_prompt(key, "character"))
        assert not sec["【主体】"].startswith(PUPPET_SUBJECT_PREFIX), key
        assert "肤质" in sec["【角色还原】"], key
        assert "写实老人肖像" not in sec["【约束】"], key
    for key in PHYSICAL:
        for kind in ("scene", "prop"):
            out = _prompt(key, kind)
            assert PUPPET_SUBJECT_PREFIX not in out and "写实老人肖像" not in out, (key, kind)


def test_custom_stop_motion_and_muse_also_get_puppet_treatment():
    out = build_asset_image_prompt("character", "老人。", style="定格动画，毛毡人偶")
    assert _sections(out)["【主体】"].startswith(PUPPET_SUBJECT_PREFIX)
    assert "写实人脸" in _sections(out)["【约束】"]
    clay = sp.STYLE_PRESETS["clay-animation"]
    muse = build_asset_image_prompt("character", "老人，满脸皱纹。", style=clay.prompt, negative=clay.negative,
                                    prompt_profile="muse")
    sec = _sections(muse)
    assert sec["【主体】"].startswith(PUPPET_SUBJECT_PREFIX) and "写实人脸" in sec["【排除】"]
    live = build_asset_image_prompt("character", "老人。", style=sp.STYLE_PRESETS["cinematic-realism"].prompt,
                                    prompt_profile="muse")
    assert PUPPET_SUBJECT_PREFIX not in live


def test_physical_scene_and_prop_share_scale_without_mentioning_people():
    scene, prop = PHYSICAL_LOCKS["scene"], PHYSICAL_LOCKS["prop"]
    assert "同一微缩比例" in scene and "人物" not in scene and "人偶" not in scene
    assert "同一比例" in prop and "人物" not in prop


def test_live_lock_sentences_unchanged():
    assert _sections(_prompt("cinematic-realism", "character"))["【风格锁定】"] == CHARACTER_LIVE_LOCK


# ------------------------------------------------------------------ 设置弹窗回显：实际生效的值 + 来源
def _info(cfg, prod=None):
    info = sp.style_effective_info(cfg, prod)
    assert info["prompt"] == sp.effective_style(cfg, prod)
    assert info["negative"] == sp.effective_style_negative(cfg, prod)
    return info


def test_style_effective_info_sources():
    sm = sp.STYLE_PRESETS["stop-motion-animation"]
    old = sp.PRESET_NEGATIVE_HISTORY["stop-motion-animation"][0]
    i = _info({"style_key": sm.key, "style_prompt": sm.prompt, "style_negative": old}, "3d")
    assert (i["prompt_source"], i["negative_source"]) == ("preset", "upgraded") and i["negative"] == sm.negative
    i = _info({"style_key": sm.key, "style_prompt": sm.prompt, "style_negative": sm.negative})
    assert (i["prompt_source"], i["negative_source"]) == ("preset", "preset")
    i = _info({"style_key": sm.key, "style_prompt": sm.prompt + "，再暖一点"})
    assert (i["prompt_source"], i["negative_source"]) == ("custom", "none")
    i = _info({"style_key": sm.key, "style_negative": "我自己的"})
    assert (i["prompt_source"], i["negative_source"]) == ("preset", "custom")
    i = _info({"style_prompt": sm.prompt, "style_negative": old})          # 没存 key，正文认得出预设
    assert (i["prompt_source"], i["negative_source"], i["preset_key"]) == ("preset", "upgraded", sm.key)
    i = _info({})
    assert (i["prompt_source"], i["negative_source"], i["medium"]) == ("default", "none", sp.MEDIUM_3D)
    i = _info({}, "realistic")
    assert (i["prompt_source"], i["preset_key"], i["medium"]) == ("preset", "cinematic-realism", sp.MEDIUM_LIVE)
    i = _info({"style_key": "guoman"})                                     # 旧 key
    assert i["preset_key"] == "hong-kong-cinema" and i["prompt_source"] == "preset"
    i = _info(None)
    assert i["prompt"] == sp.DEFAULT_STYLE


# ------------------------------------------------------------------ 前端同步
def _comic_ts() -> str:
    return (FRONTEND / "lib" / "comic.ts").read_text(encoding="utf-8")


def test_frontend_default_style_and_history_match_backend():
    text = _comic_ts()
    m = re.search(r"export const DEFAULT_STYLE_TEXT = '([^']*)'", text)
    assert m and m.group(1) == sp.DEFAULT_STYLE
    body = text[text.index("const PRESET_NEGATIVE_HISTORY"):text.index("export type StyleSource")]
    ts_hist = dict(re.findall(r"'([\w-]+)': \['([^']*)'\]", body))
    assert ts_hist == {k: v[0] for k, v in sp.PRESET_NEGATIVE_HISTORY.items()}
    assert all(len(v) == 1 for v in sp.PRESET_NEGATIVE_HISTORY.values())  # 前端表按一条旧版写，多条时要一起改
    assert re.search(r"const PRESET_PROMPT_HISTORY: Record<string, string\[\]> = \{\}", text) and not sp.PRESET_PROMPT_HISTORY
    assert "export function effectiveStyleInfo" in text


def test_settings_modal_shows_effective_style():
    text = (FRONTEND / "components" / "ComicSettingsModal.tsx").read_text(encoding="utf-8")
    assert "effectiveStyleInfo(" in text and "style_effective" in text
    assert "(cfg.style_key as string) || DEFAULT_STYLE_KEY\n" not in text   # 不再把没选风格的老项目显示成电影级写实
    for word in ("跟随预设", "已自定义", "更多"):
        assert word in text
