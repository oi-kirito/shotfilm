"""打磨11：素材定妆图的风格锁按「媒介」判（真人 / 2D / 2D 绘画 / 3D / 写实三维 / 实体模型），零调用。

审计发现（见 docs/交接资料/打磨11_定妆图风格.md）：
- 角色设定板按类裁剪风格时，把开头的媒介句（「风格化三维画面」「二维黑白水墨画面」）当「画面」类描述整句裁掉，
  19 个预设的角色图既没有媒介词也没有风格锁；
- 黑色电影、港片没有「真人」字样不锁；美漫、暗黑奇幻插画、水墨奇幻一个预设都不锁；
- 微缩景观、盲盒的场景 / 角色锁不一致；写实三维（UE5 / PBR）只套「三维动画剧照」，最容易出成真人照片；
- 3D卡通微缩景观负向词「把人物变成无关玩偶」和人偶锁打架（同定格动画那次）；
- 日式动漫、美漫等二维预设在官方 H3 被当 3D 动漫写成 3D anime CG。
"""

from __future__ import annotations

import re

import pytest

from app.services import style_presets as sp
from app.services.image_prompt import (
    CHARACTER_LIVE_LOCK,
    PHYSICAL_LOCKS,
    PUPPET_FACE_NOTE,
    _adapt_style,
    _style_lock,
    build_asset_image_prompt,
)

KINDS = ("character", "scene", "prop")

# 原来就对的三句锁（老项目已出的图、已有测试都按这几句），一字不能变
LOCK_LIVE = "最终画面必须保持真人电影剧照质感，不要卡通或二维动画。"
LOCK_2D = "最终画面必须是二维动画剧照，明确不是真人实拍照片、不是实景摄影。"
LOCK_3D = "最终画面必须是三维动画剧照，明确不是真人实拍照片、不是实景摄影，不使用真人演员与真实摄影质感。"
LOCK_PHYSICAL_CHARACTER = (
    "最终画面必须是手工实体模型的三维动画剧照：人物是手工制作的人偶（黏土、树脂或布料等实体材质），"
    "五官与比例带人偶的概括感，明确不是真人实拍照片、不是真人演员，不使用真实人类皮肤与真实摄影质感。"
)

EXPECT_MEDIUM = {
    "stop-motion-animation": sp.MEDIUM_PHYSICAL,
    "claymation-stop-motion": sp.MEDIUM_PHYSICAL,
    "clay-animation": sp.MEDIUM_PHYSICAL,
    "3d-cartoon-miniature": sp.MEDIUM_PHYSICAL,
    "3d-blind-box-paint": sp.MEDIUM_PHYSICAL,
    "ue5-realistic-render": sp.MEDIUM_3D_REAL,
    "3d-pbr-realism": sp.MEDIUM_3D_REAL,
    "high-definition-3d-realism": sp.MEDIUM_3D_REAL,
    "american-graphic-novel": sp.MEDIUM_2D_PAINT,
    "dark-fantasy-illustration": sp.MEDIUM_2D_PAINT,
    "oriental-ink-fantasy": sp.MEDIUM_2D_PAINT,
    "modern-cel-anime": sp.MEDIUM_2D,
    "warm-hand-drawn-anime": sp.MEDIUM_2D,
    "anime-2d-on-3d": sp.MEDIUM_3D,          # 二渲二：三维形体，H3 照旧走 3D 动漫
    "classic-film-noir": sp.MEDIUM_LIVE,
    "hong-kong-cinema": sp.MEDIUM_LIVE,
}

LOCK_MARK = {
    sp.MEDIUM_LIVE: "真人电影剧照",
    sp.MEDIUM_2D: "二维动画剧照",
    sp.MEDIUM_2D_PAINT: "二维绘画插画",
    sp.MEDIUM_3D: "三维动画剧照",
    sp.MEDIUM_3D_REAL: "写实风格的三维动画剧照",
    sp.MEDIUM_PHYSICAL: "手工实体模型的三维动画剧照",
}


def _sections(text: str) -> dict[str, str]:
    out = {}
    for line in text.split("\n"):
        m = re.match(r"(【[^】]+】)(.*)", line)
        if m:
            out[m.group(1)] = m.group(2)
    return out


def _prompt(key: str, kind: str) -> str:
    preset = sp.STYLE_PRESETS[key]
    return build_asset_image_prompt(kind, "七十岁老人，脸上皱纹很深。穿灰色呢外套。", name="外套",
                                    style=preset.prompt, negative=preset.negative)


# ------------------------------------------------------------------ 第 1 / 2 轮：每个预设都锁对媒介
def test_every_preset_has_a_medium_and_known_exceptions():
    for key in sp.STYLE_PRESETS:
        assert sp.preset_medium(key) in LOCK_MARK, key
    for key, medium in EXPECT_MEDIUM.items():
        assert sp.preset_medium(key) == medium, key
    live = [k for k, p in sp.STYLE_PRESETS.items() if p.category == "真人电影级"]
    assert all(sp.preset_medium(k) == sp.MEDIUM_LIVE for k in live)
    flat = [k for k, p in sp.STYLE_PRESETS.items() if p.category in ("2D插画", "日式动漫")]
    # 11-26：美漫图像小说挪进 2D插画，但按 key 定死二维绘画（EXPECT_MEDIUM 里有）
    assert all(sp.preset_medium(k) == EXPECT_MEDIUM.get(k, sp.MEDIUM_2D) for k in flat)


@pytest.mark.parametrize("kind", KINDS)
def test_every_preset_every_kind_gets_the_right_lock(kind):
    for key in sp.STYLE_PRESETS:
        medium = sp.preset_medium(key)
        lock = _sections(_prompt(key, kind)).get("【风格锁定】", "")
        if kind == "character" and medium == sp.MEDIUM_LIVE:
            assert lock == CHARACTER_LIVE_LOCK, key
        else:
            assert LOCK_MARK[medium] in lock, (key, kind, lock)


def test_character_lock_no_longer_lost_when_medium_clause_is_trimmed():
    # 「风格化三维画面」带「画面」，原来在角色设定板里被整句裁掉 → 角色图无锁、无媒介词
    for key, head in (("stylized-3d-render", "风格化三维画面"), ("black-white-ink", "二维黑白水墨画面"),
                      ("ue5-realistic-render", "写实三维电影画面"), ("wilderness-film", "真人自然环境电影摄影")):
        sec = _sections(_prompt(key, "character"))
        assert sec["【风格】"].startswith(head), key
        assert sec.get("【风格锁定】"), key


def test_only_the_leading_medium_clause_is_protected():
    # 后面带媒介词的「电影化动漫背景」「高级封面插画构图」照样从设定板裁掉
    assert "电影化动漫背景" not in _adapt_style(sp.STYLE_PRESETS["modern-cel-anime"].prompt, "character")
    assert "高级封面插画构图" not in _adapt_style(sp.STYLE_PRESETS["american-graphic-novel"].prompt, "character")
    assert "童话书般的真人电影场景" not in _adapt_style(sp.STYLE_PRESETS["symmetrical-fairy-tale"].prompt, "prop")


def test_regression_correct_presets_keep_exact_lock():
    # 原来就对的：真人 / 2D / 日漫 / 3D 动漫，锁句一字不变
    for key in ("cinematic-realism", "japanese-film-look", "nineties-hong-kong-film", "horror-film"):
        assert _sections(_prompt(key, "character"))["【风格锁定】"] == CHARACTER_LIVE_LOCK, key
        assert _sections(_prompt(key, "scene"))["【风格锁定】"] == LOCK_LIVE, key
        assert _sections(_prompt(key, "prop"))["【风格锁定】"] == LOCK_LIVE, key
    for key in ("pixel-art", "dark-thick-paint-illustration", "chinese-shadow-puppet", "modern-cel-anime",
                "warm-hand-drawn-anime"):
        for kind in KINDS:
            assert _sections(_prompt(key, kind))["【风格锁定】"] == LOCK_2D, (key, kind)
    for key in ("high-quality-3d-animation", "painterly-3d-series", "anime-2d-on-3d", "3d-cartoon-render"):
        for kind in KINDS:
            assert _sections(_prompt(key, kind))["【风格锁定】"] == LOCK_3D, (key, kind)
    assert _style_lock(sp.STYLE_PRESETS["stop-motion-animation"].prompt) == LOCK_PHYSICAL_CHARACTER


def test_regression_scene_prop_style_line_unchanged_for_kind_phrases():
    # 场景 / 道具的【风格】段仍是 SHUO 专用短句，没被改动
    for key in ("nineties-hong-kong-film", "pixel-art", "stop-motion-animation", "ue5-realistic-render"):
        for kind in ("scene", "prop"):
            assert _sections(_prompt(key, kind))["【风格】"].startswith(sp.ASSET_KIND_STYLES[key][kind]), (key, kind)
        assert not sp.asset_style_stale(_prompt(key, "character"), sp.STYLE_PRESETS[key].prompt)


def test_physical_scene_and_prop_locks_do_not_mention_people():
    for key in ("stop-motion-animation", "3d-cartoon-miniature"):
        scene = _sections(_prompt(key, "scene"))["【风格锁定】"]
        assert scene == PHYSICAL_LOCKS["scene"] and "人物" not in scene and "人偶" not in scene
        assert "微缩实景布景" in scene and "不是真实街景" in scene
        prop = _sections(_prompt(key, "prop"))["【风格锁定】"]
        assert prop == PHYSICAL_LOCKS["prop"] and "人物" not in prop


def test_puppet_face_note_only_for_physical_characters():
    for key in sp.STYLE_PRESETS:
        sec = _sections(_prompt(key, "character"))
        assert ("【人偶质感】" in sec) == (sp.preset_medium(key) == sp.MEDIUM_PHYSICAL), key
        for kind in ("scene", "prop"):
            assert "【人偶质感】" not in _prompt(key, kind), (key, kind)
    note = _sections(_prompt("stop-motion-animation", "character"))["【人偶质感】"]
    assert note == PUPPET_FACE_NOTE
    assert "无毛孔" in note and "不做写实老人肖像" in note and "珠状" in note
    out = _prompt("stop-motion-animation", "character")
    assert out.index("【风格锁定】") < out.index("【人偶质感】") < out.index("【角色还原】")


def test_3d_realistic_lock_is_render_not_photo():
    for key in ("ue5-realistic-render", "3d-pbr-realism", "high-definition-3d-realism"):
        for kind in KINDS:
            lock = _sections(_prompt(key, kind))["【风格锁定】"]
            assert "写实三维 CG 渲染" in lock and "不是真人实拍照片" in lock, (key, kind)
        assert sp.STYLE_PRESETS[key].negative.startswith("真人实拍照片感，"), key


def test_physical_negatives_do_not_ban_puppets():
    for key, preset in sp.STYLE_PRESETS.items():
        if sp.preset_medium(key) == sp.MEDIUM_PHYSICAL:
            assert "无关玩偶" not in preset.negative and "玩偶化" not in preset.negative, key
    assert "真人照片" in sp.STYLE_PRESETS["3d-cartoon-miniature"].negative


# ------------------------------------------------------------------ 第 3 轮：对抗用例（自定义 / 改过一个字）
@pytest.mark.parametrize("text,medium", [
    ("二维手绘，不要三维感", sp.MEDIUM_2D),           # 否定说法不算
    ("非真人，三维卡通", sp.MEDIUM_3D),
    ("不是定格动画，二维动画", sp.MEDIUM_2D),
    ("避免真人照片，黏土动画", sp.MEDIUM_PHYSICAL),
    ("非常写实的三维渲染", sp.MEDIUM_3D_REAL),          # 「非常」不是否定
    ("UE5写实渲染", sp.MEDIUM_3D_REAL),
    ("定格动画，毛毡人偶", sp.MEDIUM_PHYSICAL),
    ("水墨风格", sp.MEDIUM_2D_PAINT),
    ("手绘厚涂", sp.MEDIUM_2D_PAINT),
    ("厚涂插画，暗黑奇幻", sp.MEDIUM_2D_PAINT),         # 2D 厚涂不能当三维
    ("2D厚涂插画", sp.MEDIUM_2D),
    ("厚涂三维剧集动画风格", sp.MEDIUM_3D),
    ("厚涂", sp.MEDIUM_3D),                             # 旧口径：只写厚涂当三维
    ("黑白漫画", sp.MEDIUM_2D),
    ("日漫风", sp.MEDIUM_2D),
    ("黑白电影，强对比", sp.MEDIUM_LIVE),
    ("电影摄影，冷色调", sp.MEDIUM_LIVE),
    ("黑白", ""),
    (sp.DEFAULT_STYLE, ""),                             # 国漫默认风格不擅自锁（2D / 3D 都有可能）
])
def test_guess_medium_adversarial(text, medium):
    assert sp.guess_medium(text) == medium


def test_keyword_guess_agrees_with_preset_map():
    # 用户把预设正文改了一个字（不再是预设原文）时按关键词猜，结果要和预设本身一致
    for key, preset in sp.STYLE_PRESETS.items():
        assert sp.guess_medium(preset.prompt + "，再冷一点") == sp.preset_medium(key), key
        edited = preset.prompt.replace("，", "、", 1)
        assert sp.style_medium_kind("", edited) == sp.preset_medium(key), key


def test_custom_style_locks():
    out = build_asset_image_prompt("character", "女孩。穿红围巾。", style="手工定格动画，毛毡质感，温暖色调")
    sec = _sections(out)
    assert sec["【风格锁定】"] == LOCK_PHYSICAL_CHARACTER and "【人偶质感】" in sec
    # 没配负向词：兜底清单补「真人照片」，不再禁「塑料皮肤 / 三维渲染感」
    assert "避免真人照片，真人演员" in sec["【约束】"] and "塑料皮肤" not in sec["【约束】"]
    ink = build_asset_image_prompt("scene", "江边渡口。", style="水墨写意，留白")
    assert "二维绘画插画" in _sections(ink)["【风格锁定】"]
    flat = build_asset_image_prompt("character", "少年。", style="二维手绘，不要三维感")
    assert _sections(flat)["【风格锁定】"] == LOCK_2D
    assert "【风格锁定】" not in build_asset_image_prompt("character", "少年。", style="黑白，高对比")


def test_muse_profile_also_locks():
    preset = sp.STYLE_PRESETS["stop-motion-animation"]
    out = build_asset_image_prompt("character", "七十岁老人。", style=preset.prompt, negative=preset.negative,
                                   prompt_profile="muse")
    assert "【风格锁定】" + LOCK_PHYSICAL_CHARACTER in out and "【人偶质感】" in out
    live = sp.STYLE_PRESETS["cinematic-realism"]
    out = build_asset_image_prompt("character", "男子。", style=live.prompt, prompt_profile="muse")
    assert "【风格锁定】" + CHARACTER_LIVE_LOCK in out
    assert "【风格锁定】" not in build_asset_image_prompt("scene", "空房间。", style="随便", prompt_profile="muse")


# ------------------------------------------------------------------ H3 用的两个开关
def test_flat_2d_now_covers_japanese_anime_and_2d_paint():
    for key in ("modern-cel-anime", "warm-hand-drawn-anime", "retro-urban-anime", "stylish-action-anime",
                "american-graphic-novel", "dark-fantasy-illustration", "oriental-ink-fantasy"):
        assert sp.is_flat_2d_style(key), key
        assert sp.is_flat_2d_style("", sp.STYLE_PRESETS[key].prompt), key
    for key in ("anime-2d-on-3d", "high-quality-3d-animation", "stop-motion-animation", "cinematic-realism"):
        assert not sp.is_flat_2d_style(key), key


def test_style_medium_en_coverage():
    assert "Chinese fantasy 3D CG animation" in sp.style_medium_en("chinese-3d-fantasy-animation")
    for key in sp.STYLE_MEDIUM_EN:
        assert sp.preset_medium(key) in (sp.MEDIUM_3D, sp.MEDIUM_3D_REAL, sp.MEDIUM_PHYSICAL), key
    for key in sp.STYLE_PRESETS:
        if sp.preset_medium(key) in (sp.MEDIUM_PHYSICAL, sp.MEDIUM_3D_REAL):
            assert key in sp.STYLE_MEDIUM_EN, key   # 最容易被写成 3D anime / 真人的两类必须有英文媒介句


# ------------------------------------------------------------------ 老项目存的旧预设词
OLD_STOP_NEG = "过分光滑数码表面，无关玩偶化，刻意模糊，低质量，模糊，水印，标志，文字，字幕"


def test_old_stored_negative_upgrades_to_current_preset():
    preset = sp.STYLE_PRESETS["stop-motion-animation"]
    cfg = {"style_key": "stop-motion-animation", "style_prompt": preset.prompt, "style_negative": OLD_STOP_NEG}
    assert sp.upgrade_stored_style(cfg, "negative") == preset.negative
    assert sp.effective_style_negative(cfg) == preset.negative
    assert sp.effective_style(cfg) == preset.prompt
    # 没存 style_key，但正向词就是该预设原文，也认
    assert sp.effective_style_negative({"style_prompt": preset.prompt, "style_negative": OLD_STOP_NEG}) == preset.negative
    # 存的是当前版本、或用户改过的词：照用存的
    assert sp.upgrade_stored_style({**cfg, "style_negative": preset.negative}, "negative") == ""
    custom = OLD_STOP_NEG + "，不要雪"
    assert sp.effective_style_negative({**cfg, "style_negative": custom}) == custom
    # 别的预设的旧词不串
    assert sp.effective_style_negative({"style_key": "cinematic-realism", "style_negative": OLD_STOP_NEG}) == OLD_STOP_NEG
    # 空白差异也认
    assert sp.effective_style_negative({**cfg, "style_negative": " " + OLD_STOP_NEG + " "}) == preset.negative


def test_history_entries_are_really_old_versions():
    for table, field in ((sp.PRESET_NEGATIVE_HISTORY, "negative"), (sp.PRESET_PROMPT_HISTORY, "prompt")):
        for key, olds in table.items():
            assert key in sp.STYLE_PRESETS, key
            current = getattr(sp.STYLE_PRESETS[key], field)
            assert olds and all(old != current for old in olds), key
