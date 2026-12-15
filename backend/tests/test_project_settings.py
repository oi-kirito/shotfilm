"""项目设置里的「制作风格 / 分镜档位」——提示词模板按 (type, prod_style, stage, shot_tier) 选。

只测两件不连库的事：
  1. PATCH 入参收得下这两个字段（schema 层）；
  2. 项目下发（`project_out`）带出这两列 —— 少一个，前端设置框就只能显示默认值。
真实的写库路径（`patch_project`）靠 8100 起来后的实测验证，不在这里假造 session。
"""

from types import SimpleNamespace

import pytest
from pydantic import ValidationError

from app.api._ser import project_out
from app.api.projects import _merge_project_config
from app.schemas import ProjectPatch


def test_patch_accepts_prod_style_and_shot_tier():
    body = ProjectPatch.model_validate({"prod_style": "realistic", "shot_tier": 15})
    assert body.prod_style == "realistic"
    assert body.shot_tier == 15


def test_patch_leaves_prod_settings_unset_when_absent():
    """只改标题不该顺手把风格/档位重置成默认值。"""
    body = ProjectPatch.model_validate({"title": "改个名"})
    assert body.prod_style is None
    assert body.shot_tier is None


@pytest.mark.parametrize("bad", [0, 61])
def test_patch_rejects_out_of_range_shot_tier(bad):
    with pytest.raises(ValidationError):
        ProjectPatch.model_validate({"shot_tier": bad})


def _project(**overrides) -> SimpleNamespace:
    base = dict(
        id="p1",
        type="lishi_gudai",
        prod_style="3d",
        shot_tier=10,
        title="测试项目",
        description=None,
        status="active",
        cover_url=None,
        config_json={},
        created_at=None,
        updated_at=None,
    )
    base.update(overrides)
    return SimpleNamespace(**base)


def test_project_out_carries_prod_settings():
    out = project_out(_project(prod_style="realistic", shot_tier=15))
    assert out["prod_style"] == "realistic"
    assert out["shot_tier"] == 15


def test_patch_accepts_type():
    """题材（type）是提示词模板的第一层键，所以设置里也要能改。"""
    body = ProjectPatch.model_validate({"type": "shenmo_xiuxian"})
    assert body.type == "shenmo_xiuxian"


def test_switching_project_video_model_clears_episode_overrides():
    current = {
        "video_model": "old-video",
        "episode_video_models": {"ep-1": "old-video"},
    }

    merged = _merge_project_config(current, {"video_model": "Agnes Video 2.5 Flash"})

    assert merged["video_model"] == "Agnes Video 2.5 Flash"
    assert merged["episode_video_models"] == {}


def test_other_project_settings_keep_episode_video_overrides():
    current = {
        "video_model": "old-video",
        "episode_video_models": {"ep-1": "episode-video"},
    }

    merged = _merge_project_config(current, {"resolution": "1080p"})

    assert merged["episode_video_models"] == {"ep-1": "episode-video"}
