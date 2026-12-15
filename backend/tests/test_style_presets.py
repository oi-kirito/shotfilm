"""P7：项目生效风格只有一个来源（services/style_presets.py），且与前端 comic.ts 一致。"""

from __future__ import annotations

import re
from pathlib import Path
from types import SimpleNamespace

from app.services import style_presets as sp
from app.services.tasks.handlers import comic

COMIC_TS = Path(__file__).resolve().parents[2] / "frontend" / "src" / "lib" / "comic.ts"

OLD_GUOMAN_PROMPT = (
    "【主体】二十多岁男子\n【外观】长脸\n【风格】国漫风格，干净线条，鲜明色彩；均匀中性棚拍光，无环境光。\n【约束】纯白背景"
)


def _ts_presets() -> list[tuple[str, str, str, str, str]]:
    text = COMIC_TS.read_text(encoding="utf-8")
    body = text[text.index("export const STYLE_PRESETS"):text.index("export const DEFAULT_STYLE_KEY")]
    return re.findall(
        r"key: '([^']+)',\s*label: '([^']+)',\s*category: '([^']+)',.*?prompt: '([^']*)',\s*negative: '([^']*)'",
        body, re.S,
    )


def test_backend_presets_match_frontend_comic_ts():
    presets = _ts_presets()
    assert len(presets) == len(sp.STYLE_PRESETS) >= 15
    for key, label, category, prompt, negative in presets:
        preset = sp.STYLE_PRESETS[key]
        assert (preset.label, preset.category, preset.prompt, preset.negative) == (label, category, prompt, negative)
        assert preset.prod_style == ("realistic" if category == "真人电影级" else "3d")
    text = COMIC_TS.read_text(encoding="utf-8")
    legacy = dict(re.findall(r"(\w+): '([\w-]+)'", text[text.index("const LEGACY_STYLE_MAP"):text.index("/** 按 key 取风格")]))
    assert legacy == sp.LEGACY_STYLE_MAP
    assert re.search(rf"DEFAULT_STYLE_KEY = '{sp.DEFAULT_STYLE_KEY}'", text)


def test_resolution_order():
    realism = sp.STYLE_PRESETS["cinematic-realism"]
    assert sp.effective_style({"style_prompt": "自定义风格"}) == "自定义风格"
    assert sp.effective_style({"style_key": "cinematic-realism"}) == realism.prompt
    assert sp.effective_style({"style_key": "guoman"}) == sp.STYLE_PRESETS["hong-kong-cinema"].prompt
    assert sp.effective_style({}, "realistic") == realism.prompt
    assert sp.effective_style({"prod_style": "realistic"}) == realism.prompt
    assert sp.effective_style({}) == sp.DEFAULT_STYLE
    assert sp.effective_style_negative({"style_key": "cinematic-realism"}) == realism.negative
    assert "卡通" in realism.negative and "动漫" in realism.negative and "三维渲染感" in realism.negative
    assert sp.effective_style_negative({"style_prompt": "自定义"}) == ""
    assert sp.effective_style_negative({"style_prompt": realism.prompt, "style_key": "cinematic-realism"}) == realism.negative
    assert sp.is_live_action({"style_key": "cinematic-realism"}) and not sp.is_live_action({"style_key": "modern-cel-anime"})


def test_u24_project_no_longer_falls_back_to_guoman():
    project = SimpleNamespace(config_json={"style_key": "cinematic-realism"}, prod_style="realistic")
    assert comic._style_of(project).startswith("电影级照片写实感")
    assert "国漫" not in comic._style_of(project)
    assert "三维渲染感" in comic._style_negative_of(project)


def test_asset_prompt_with_old_style_is_stale():
    current = sp.STYLE_PRESETS["cinematic-realism"].prompt
    assert sp.asset_style_stale(OLD_GUOMAN_PROMPT, current)
    assert sp.asset_style_stale("国漫风格，电影感构图，干净线条，鲜明色彩，高质量。苏晚：二十岁", current)
    assert not sp.asset_style_stale("【风格】电影级照片写实感，真实皮肤纹理；均匀中性棚拍光，无环境光。", current)
    assert not sp.asset_style_stale("", current)


def test_regenerated_asset_prompt_uses_current_style():
    asset = SimpleNamespace(kind="character", name="林川", description="二十多岁男子，穿靛蓝交领短褐。",
                            prompt=OLD_GUOMAN_PROMPT, image_prompt_override=None)
    project = SimpleNamespace(config_json={"style_key": "cinematic-realism"}, prod_style="realistic")
    prompt, _ = comic.asset_image_params(asset, comic._style_of(project), comic._style_negative_of(project))
    assert "国漫" not in prompt
    assert not sp.asset_style_stale(prompt, comic._style_of(project))


def test_h3_live_action_direction_is_explicit():
    project = SimpleNamespace(config_json={"style_key": "cinematic-realism"}, prod_style="realistic", title="t")
    prompt = comic._assemble_h3_prompt(
        shots=[{"shot_number": 1, "start_sec": 0, "end_sec": 5, "visual_content": "林川站在门边。"}],
        base_settings={}, project=project, duration=5, dialogue=[], voiceover=[], assets=[],
        doc_prompt=None, fallback_prompt="",
    )
    assert "Photorealistic live-action film" in prompt
    assert sp.LIVE_ACTION_NEGATIVE_EN in prompt
    assert "Project style: 电影级照片写实感" in prompt
