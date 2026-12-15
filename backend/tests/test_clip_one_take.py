"""超过单次上限的合并片段：仍整段生成一次，不逐镜。

上游单次最长 12 秒（Agnes / Seedance 2.5 都是 4/5/8/10/12，Mini 只到 8）。
合并本身不设时长门槛（只在前端提醒）；出片时整段提交一次，时长夹到当前模型的
最大档位 —— 用户拍板「不要走逐镜生成」。
"""

from types import SimpleNamespace

from app.services.tasks.handlers.comic import _video_duration


def _entry(durations) -> SimpleNamespace:
    return SimpleNamespace(specs={"duration": durations})


def test_over_limit_clip_snaps_to_the_model_max():
    # 15 秒的合并片段：仍然是一次片段级生成，时长落到模型最大档 12 秒
    assert _video_duration(15, _entry([4, 5, 8, 10, 12])) == 12


def test_long_clip_uses_the_models_own_max():
    # 各模型上限不同：Seedance 2.0 Mini 只到 8 秒
    assert _video_duration(20, _entry([4, 5, 8])) == 8


def test_in_range_duration_is_kept():
    assert _video_duration(10, _entry([4, 5, 8, 10, 12])) == 10
