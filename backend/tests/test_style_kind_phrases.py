"""11-24：SHUO 导入风格的场景 / 道具专用短风格句（style_presets.ASSET_KIND_STYLES）。"""

from __future__ import annotations

from app.services import style_presets as sp
from app.services.image_prompt import build_asset_image_prompt


def test_every_imported_preset_has_scene_and_prop_phrase():
    assert len(sp.ASSET_KIND_STYLES) == 94
    for key, phrases in sp.ASSET_KIND_STYLES.items():
        assert key in sp.STYLE_PRESETS
        assert phrases["scene"] and phrases["prop"]


def test_kind_style_only_for_exact_preset_prompt():
    pixel = sp.STYLE_PRESETS["pixel-art"].prompt
    assert sp.asset_kind_style(pixel, "scene") == sp.ASSET_KIND_STYLES["pixel-art"]["scene"]
    assert sp.asset_kind_style(pixel, "prop") == sp.ASSET_KIND_STYLES["pixel-art"]["prop"]
    assert sp.asset_kind_style(pixel, "character") == ""
    assert sp.asset_kind_style(pixel + "，再加一点雾", "scene") == ""  # 用户改过的自定义风格不替换
    assert sp.asset_kind_style(sp.STYLE_PRESETS["cinematic-realism"].prompt, "scene") == ""  # 原 15 个没有


def test_scene_and_prop_prompts_use_kind_phrase():
    style = sp.STYLE_PRESETS["nineties-hong-kong-film"].prompt
    negative = sp.STYLE_PRESETS["nineties-hong-kong-film"].negative
    scene = build_asset_image_prompt("scene", "雨夜的老街面馆。霓虹招牌映在湿地面上。", style=style, negative=negative)
    assert "【风格】" + sp.ASSET_KIND_STYLES["nineties-hong-kong-film"]["scene"] in scene
    assert "真人电影剧照质感" in scene  # 短句没有「实拍」，锁定句按完整风格判断
    prop = build_asset_image_prompt("prop", "一只旧铁皮饭盒。", name="饭盒", style=style, negative=negative)
    assert sp.ASSET_KIND_STYLES["nineties-hong-kong-film"]["prop"] in prop
    character = build_asset_image_prompt("character", "二十多岁男子。穿灰色夹克。", style=style, negative=negative)
    assert sp.ASSET_KIND_STYLES["nineties-hong-kong-film"]["scene"] not in character


def test_kind_phrase_prompt_is_not_style_stale():
    style = sp.STYLE_PRESETS["pixel-art"].prompt
    scene = build_asset_image_prompt("scene", "一间小木屋。", style=style)
    assert not sp.asset_style_stale(scene, style)


def test_style_lock_matches_category_for_imported_presets():
    from app.services.image_prompt import _style_lock

    expect = {"真人电影级": "真人电影剧照", "3D动漫": "三维动画剧照", "2D插画": "二维动画剧照"}
    for key in sp.ASSET_KIND_STYLES:
        preset = sp.STYLE_PRESETS[key]
        lock = _style_lock(preset.prompt)
        if lock:  # 少数没有类型词的不锁，但锁了就不能锁错类
            assert expect[preset.category] in lock, key
    assert "二维" in _style_lock(sp.STYLE_PRESETS["dark-thick-paint-illustration"].prompt)
