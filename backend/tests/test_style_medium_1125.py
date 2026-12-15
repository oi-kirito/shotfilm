"""11-25 晚：定格动画等非动漫 3D 预设不再套「3D anime CG, cel-shaded」；素材图锁成手工实体模型；物件状态只往前走。"""

from __future__ import annotations

from app.services import h3_official as official
from app.services import style_presets as sp
from app.services.image_prompt import _style_lock, build_asset_image_prompt


def test_medium_only_for_listed_presets():
    assert "Stop-motion" in sp.style_medium_en("stop-motion-animation")
    assert sp.style_medium_en("", sp.STYLE_PRESETS["stop-motion-animation"].prompt)  # 只有风格正文也认得出
    assert sp.style_medium_en("modern-cel-anime") == ""  # 动漫类照旧
    assert sp.style_medium_en("") == ""
    for key, text in sp.STYLE_MEDIUM_EN.items():
        assert key in sp.STYLE_PRESETS, key
        assert "cel-shaded" not in text and "anime" not in text.lower(), key
        assert "live-action footage" not in text or "rather than live-action" in text, key


def test_official_system_swaps_3d_anime_lock():
    medium = sp.style_medium_en("stop-motion-animation")
    system = official.official_system(False, medium_3d=medium)
    head = system.split("\n## ", 1)[0]
    assert "按项目风格预设" in head and medium.rstrip(".") in head
    assert "3D动漫版 · 最高优先级" not in system
    assert "17. 物件状态只往前走" in system
    assert "18. 没有台词的镜头也要有情绪" in system and "19. 运镜要有动机" in system
    # 不传或写实项目不受影响
    assert "3D动漫版 · 最高优先级" in official.official_system(False)
    assert official.official_system(True, medium_3d=medium) == official.official_system(True)
    # 2D 优先
    assert "2D 插画" in official.official_system(False, flat_2d=True, medium_3d=medium).split("\n", 1)[0]


def test_stop_motion_asset_lock_is_puppet_not_photo():
    preset = sp.STYLE_PRESETS["stop-motion-animation"]
    lock = _style_lock(preset.prompt)
    assert "三维动画剧照" in lock and "人偶" in lock and "不是真人实拍" in lock
    assert "无关玩偶化" not in preset.negative and "真人照片" in preset.negative
    out = build_asset_image_prompt("character", "七十岁老人。穿灰色呢外套。", style=preset.prompt, negative=preset.negative)
    assert "【风格锁定】最终画面必须是手工实体模型" in out
    assert "黏土" in _style_lock(sp.STYLE_PRESETS["clay-animation"].prompt)
