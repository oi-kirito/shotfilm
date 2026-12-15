"""d11：复制项目的标题后缀、片段 id 键重映射、媒体计数。"""
from types import SimpleNamespace as NS

from app.api import project_package as pp


def test_copy_title_first_copy():
    assert pp._copy_title("空状态测试") == "空状态测试 - 副本"


def test_copy_title_increments_instead_of_stacking():
    assert pp._copy_title("空状态测试 - 副本") == "空状态测试 - 副本 2"
    assert pp._copy_title("空状态测试 - 副本 2") == "空状态测试 - 副本 3"
    assert "副本 - 副本" not in pp._copy_title("A - 副本")


def test_copy_title_keeps_import_suffix_and_limit():
    # 11-24 用户定：复制时去掉「 - 导入」
    assert pp._copy_title("空状态测试 - 导入") == "空状态测试 - 副本"
    assert pp._copy_title("空状态测试 - 导入 - 副本") == "空状态测试 - 副本 2"
    assert pp._copy_title("空状态测试 - 导入 - 副本 2") == "空状态测试 - 副本 3"
    assert pp._copy_title(" - 导入") == " - 导入 - 副本"  # 整个标题就是后缀时不去，免得变成空名
    assert len(pp._copy_title("长" * 400)) <= 255
    assert pp._copy_title("长" * 400).endswith(" - 副本")


def _manifest():
    return {"workspace": {
        "episodes": [{"id": "e-old", "index": 1}],
        "clips": [
            {"id": "c-old-1", "episode_id": "e-old", "index": 1},
            {"id": "c-old-2", "episode_id": "e-old", "index": 2},
        ],
    }}


def test_clip_id_pairs_and_config_remap():
    eps = [NS(id="e-new", index=1)]
    clips = [NS(id="c-new-2", episode_id="e-new", index=2), NS(id="c-new-1", episode_id="e-new", index=1)]
    pairs = pp._clip_id_pairs(_manifest(), clips, eps)
    assert pairs == {"c-old-1": "c-new-1", "c-old-2": "c-new-2"}

    config = {
        "text_model": "x",
        "clip_junctions": {"c-old-1": {"verify": 1}, "gone": {"verify": 2}},
        "clip_char_checks": {"c-old-2": {"ok": True}},
    }
    out, mapped, dropped = pp._remap_clip_keyed_config(config, pairs)
    assert out["clip_junctions"] == {"c-new-1": {"verify": 1}}
    assert out["clip_char_checks"] == {"c-new-2": {"ok": True}}
    assert out["text_model"] == "x"
    assert (mapped, dropped) == (2, 1)
    assert "c-old-1" in config["clip_junctions"]  # 不改入参


def test_clip_id_pairs_count_mismatch_maps_nothing():
    eps = [NS(id="e-new", index=1)]
    assert pp._clip_id_pairs(_manifest(), [NS(id="c", episode_id="e-new", index=1)], eps) == {
        "c-old-1": "c"
    }
    # 第 2 个片段没落库 → 只映射对得上的，剩下的旧键被丢弃而不是残留
    out, mapped, dropped = pp._remap_clip_keyed_config(
        {"clip_junctions": {"c-old-2": {}}}, {"c-old-1": "c"}
    )
    assert out["clip_junctions"] == {} and dropped == 1
