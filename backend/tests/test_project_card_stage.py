"""项目卡片阶段按实际进度算（有剧本 → 素材图齐 → 有分镜 → 有提示词 → 有成片），不看上次停在哪一步。"""

from app.api.projects import progress_stage

BASE = dict(analyzed=True, episode_count=1, asset_total=3, asset_ready=3,
            fragment_total=4, prompt_clips=2, clip_total=2, fragment_ready=4)


def step(**changes):
    return progress_stage(**{**BASE, **changes})


def test_each_milestone_maps_to_its_stage():
    assert step(analyzed=False, episode_count=0)["step"] == "script"
    assert step(analyzed=False, episode_count=0)["stage"] == "script"
    assert step(asset_ready=2) == {"stage": "assets", "step": "assets", "label": "素材设定中"}
    assert step(asset_total=0, asset_ready=0)["stage"] == "assets"
    assert step(fragment_total=0, fragment_ready=0)["step"] == "storyboard"
    assert step(prompt_clips=1)["step"] == "prompts"
    assert step(fragment_ready=0)["label"] == "待出片"
    assert step(fragment_ready=2)["label"] == "出片中"
    assert step() == {"stage": "video", "step": "done", "label": "已成片"}


def test_episodes_without_analyzed_flag_still_count_as_past_script():
    assert step(analyzed=False)["stage"] == "video"
