"""11-25 提示词 P5-A / P6 / P7-B / P9 / P10 / P11（零调用）。"""
from pathlib import Path

from app.services import h3_official as official
from app.services import style_presets as sp
from app.services.production_rules import H3_PROJECT_STYLE


def _user(card, **kw):
    args = dict(characters="- 林川：靛蓝短褐", scenes="- 旧书店：木架", props="- 红油纸伞：红色伞面", style="项目风格：x",
                card=card, previous_end="无", previous_prompts="无", pictures=["林川定妆图"],
                first_frame=False, last_frame=False, duration=10, ratio="9:16")
    args.update(kw)
    return official.build_user(**args)


def test_p6_flat_2d_replaces_3d_style_lock():
    flat = official.official_system(False, flat_2d=True)
    assert "2D 插画 / 二维动画版" in flat and "3D动漫版 · 最高优先级" not in flat
    assert "## 保留对白、禁止对白字幕" in flat and "ShotFilm 平台适配" in flat  # 其余规则原样保留
    assert "3D动漫版 · 最高优先级" in official.official_system(False)          # 3D 项目不变
    assert official.official_system(True, flat_2d=True) == official.official_system(True)  # 写实不受影响
    assert "2D hand-drawn" in H3_PROJECT_STYLE["2d"]


def test_p6_p10_style_flags():
    flat_keys = [k for k, p in sp.STYLE_PRESETS.items() if p.category == sp.FLAT_2D_CATEGORY]
    assert flat_keys and all(sp.is_flat_2d_style(k) for k in flat_keys)
    assert not sp.is_flat_2d_style("cinematic-realism")
    assert sp.is_flat_2d_style("", sp.STYLE_PRESETS[flat_keys[0]].prompt)  # 只有正向词也能认
    for key in sp.MONOCHROME_STYLE_KEYS:
        assert key in sp.STYLE_PRESETS and sp.is_monochrome_style(key)
    assert not sp.is_monochrome_style("cinematic-realism", sp.STYLE_PRESETS["cinematic-realism"].prompt)


def test_p10_monochrome_rewrites_color_notes():
    card = official.card_text([(5, "林川推门。")])
    mono = _user(card, monochrome=True)
    assert "黑白画面（优先于平台规则第 5 条" in mono and "深浅明暗" in mono
    assert official._CHAR_NOTE_PICTURED not in mono and official._NO_PIC not in mono
    color = _user(card)
    assert "黑白画面" not in color and official._CHAR_NOTE_PICTURED in color


def test_p5a_card_detail():
    old = official.card_text([(4, "林川：打烊了。"), (6, "△林川关门。")])
    assert old == "镜头1（4秒）：林川：打烊了。\n镜头2（6秒）：△林川关门。"  # 只给两项时和以前一样
    new = official.card_text([
        (4, "苏晚（好奇，轻声）：你也躲雨？", "书店门口，苏晚在左，林川在右", "中景，摄影机在门内一侧，苏晚抬头"),
        (6, "△林川关门。", "不该出现", ""),
    ], header="本片段场景：旧书店；人物：苏晚、林川")
    assert new.startswith("本片段场景：旧书店；人物：苏晚、林川")
    assert "【开场站位·构图：书店门口，苏晚在左，林川在右】" in new and "不该出现" not in new
    assert "【焦段·机位·动作：中景，摄影机在门内一侧，苏晚抬头】" in new
    assert "【配音指令：苏晚｜状态：好奇，轻声｜对白：见本镜原文，不重复】" in new
    assert new.count("你也躲雨") == 1 and new.endswith(official.CARD_DETAIL_NOTE)


def test_p7b_compact_keeps_descriptions():
    src = Path(__file__).resolve().parents[1].joinpath("app/services/tasks/handlers/comic.py").read_text(encoding="utf-8")
    assert "资产外观和分集梗概各用一两句" not in src and "description 照原规则写全，不压缩" in src


def test_p9_live_character_uses_studio_lock():
    from app.services.image_prompt import CHARACTER_LIVE_LOCK, build_asset_image_prompt
    style = sp.STYLE_PRESETS["cinematic-realism"].prompt
    character = build_asset_image_prompt("character", "二十多岁男子。穿灰色夹克。", style=style)
    # 只换【风格锁定】这一句；【风格】段是项目自己的风格词（含「真人电影剧照质感」），不动，
    # 否则 asset_style_stale 会把已有定妆图全判成「需重新生成」
    lock = next(line for line in character.split("\n") if line.startswith("【风格锁定】"))
    assert lock == "【风格锁定】" + CHARACTER_LIVE_LOCK
    assert not sp.asset_style_stale(character, style)
    scene = build_asset_image_prompt("scene", "雨夜的老街。", style=style)
    assert "真人电影剧照质感" in scene  # 场景不变


def test_p11_canvas_skills_consistent():
    root = Path(__file__).resolve().parents[1].joinpath("app/data/canvas_skills")
    one = root.joinpath("一键出片/SKILL.md").read_text(encoding="utf-8")
    quick = root.joinpath("快捷生成/SKILL.md").read_text(encoding="utf-8")
    assert "人物名和原对白可用中文" not in one and "不写中文名" in one
    assert "最后一张为本镜构图" not in quick and "不额外请求构图图" in quick
