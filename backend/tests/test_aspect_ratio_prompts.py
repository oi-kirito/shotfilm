"""生成链路必须跟随项目画幅，不能在提示词里暗默认成竖屏。"""

from types import SimpleNamespace

from app.api.projects import _OPTIMIZE_FIELD_RULES, _project_ratio
from app.services.clip_prompt import CLIP_SYSTEM
from app.services.tasks.handlers.comic import (
    _EPISODE_SCRIPT_SYSTEM,
    _SCRIPT_SYSTEM,
    _canvas_size,
    _ratio_of,
)


def test_default_ratio_is_landscape_16_9():
    assert _project_ratio({}) == "16:9"
    assert _ratio_of(SimpleNamespace(config_json={})) == "16:9"
    assert _canvas_size(None) == (1280, 720)


def test_saved_ratio_and_legacy_ratio_have_the_same_precedence():
    for config, expected in (
        ({"ratio": "9:16"}, "9:16"),
        ({"ratio": "16:9"}, "16:9"),
        ({"aspect_ratio": "9:16", "ratio": "16:9"}, "9:16"),
    ):
        assert _project_ratio(config) == expected
        assert _ratio_of(SimpleNamespace(config_json=config)) == expected


def test_generation_prompts_do_not_hardcode_vertical_drama():
    prompts = (
        _SCRIPT_SYSTEM,
        _EPISODE_SCRIPT_SYSTEM,
        CLIP_SYSTEM,
        _OPTIMIZE_FIELD_RULES,
    )
    assert all("竖屏漫剧" not in prompt for prompt in prompts)
    assert "用户给出的项目画幅" in _OPTIMIZE_FIELD_RULES
