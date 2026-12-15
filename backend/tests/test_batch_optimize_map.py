"""批量台本优化的两处纯逻辑：一镜的字段清单 / 批量结果按键取回。

不打上游、不连库 —— 只测「提示词里放什么」和「模型回什么算哪一镜」。
"""

from types import SimpleNamespace

from app.api.projects import (
    _asset_hint_lines,
    _assets_in_frag,
    _batch_shot_data,
    _frag_script_pairs,
)


def _frag(**kw) -> SimpleNamespace:
    base = dict(
        shot_no=None,
        prompt=None,
        video_prompt=None,
        frame_prompt=None,
        kind=None,
        body=None,
    )
    base.update(kw)
    return SimpleNamespace(**base)


def test_script_pairs_use_video_prompt_with_prompt_fallback():
    frag = _frag(kind="对白", body="林晚：你来了", prompt="旧字段里的视频提示词")
    pairs = dict(_frag_script_pairs(frag))
    assert pairs["类型"] == "对白"
    assert pairs["正文"] == "林晚：你来了"
    assert pairs["视频提示词"] == "旧字段里的视频提示词"
    # 一镜只有这四条，顺序固定（老那 7 个台本字段已废弃）
    assert [k for k, _ in _frag_script_pairs(frag)] == [
        "类型",
        "正文",
        "首帧图提示词",
        "视频提示词",
    ]


def test_assets_in_frag_only_counts_names_that_appear():
    ready = [
        SimpleNamespace(name="林晚", kind="character"),
        SimpleNamespace(name="天台", kind="scene"),
        SimpleNamespace(name="路人甲", kind="character"),
    ]
    # 正文是整段剧本原文，角色 / 场景基本都在里面点名
    frag = _frag(body="△ 林晚站在天台上，回头看了一眼。")
    assert [a.name for a in _assets_in_frag(ready, frag)] == ["林晚", "天台"]
    # 两条提示词也参与判定
    assert _assets_in_frag(ready, _frag(video_prompt="推近林晚")) == [
        a for a in ready if a.name == "林晚"
    ]
    # 一个字都没提到 → 空
    assert _assets_in_frag(ready, _frag(body="风很大。")) == []


def test_asset_hint_lines_empty_when_no_assets():
    assert _asset_hint_lines([]) == []
    lines = _asset_hint_lines([SimpleNamespace(name="林晚", kind="character")])
    assert lines[0].startswith("\n本镜已出现的资产")
    assert lines[1] == "- @林晚（角色）"


def test_batch_shot_data_reads_by_sequence_number():
    obj = {"1": {"kind": " 对白 ", "video_prompt": ""}, "2": {"frame_prompt": "乙"}}
    assert _batch_shot_data(obj, 1, _frag()) == {"kind": "对白"}
    # 空字符串不算「改了」，不进 data
    assert _batch_shot_data(obj, 2, _frag()) == {"frame_prompt": "乙"}


def test_batch_shot_data_ignores_body():
    """正文是用户粘贴的原文，模型就算回传也不许写回。"""
    obj = {"1": {"body": "模型擅自改写过的正文", "video_prompt": "正常提示词"}}
    assert _batch_shot_data(obj, 1, _frag()) == {"video_prompt": "正常提示词"}


def test_batch_shot_data_falls_back_to_shot_no():
    obj = {"7": {"kind": "镜号当键"}}
    assert _batch_shot_data(obj, 1, _frag(shot_no="7")) == {"kind": "镜号当键"}
    # 既没有序号键也没有镜号键 → 空，调用方跳过这一镜
    assert _batch_shot_data({}, 1, _frag(shot_no="9")) == {}
    # 值不是对象（模型写成了字符串）也不能炸
    assert _batch_shot_data({"1": "不是对象"}, 1, _frag()) == {}
