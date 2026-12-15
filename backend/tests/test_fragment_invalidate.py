"""改台本时的「什么时候该把产物打回待生成」。

只测一条规则：**内容真的变了才重出**。
以前不比较 —— 自动优化时模型把提示词原样吐回来也会把成片清掉（用户截图：优化过怎么视频得重新生成）。
不打上游、不连库：不触发失效的那些用例 session 传 None 就行。
"""

from types import SimpleNamespace

from app.api import projects
from app.api.projects import _apply_fragment_fields


def _frag(**kw) -> SimpleNamespace:
    base = dict(
        id="f1",
        video_url="/static/generated/p3/shot_061.mp4",
        first_frame_url="/static/generated/p3/shot_61_cover.jpg",
        video_prompt="旧视频提示词",
        prompt="旧视频提示词",
        frame_prompt="旧首帧提示词",
        status="ready",
        kind="对白",
        body="林一（推眼镜）：是地砖松动，不是我的问题。",
        audio_status="skipped",
    )
    base.update(kw)
    return SimpleNamespace(**base)


def test_identical_video_prompt_keeps_the_render():
    """提示词原样吐回来 → 成片不该被清掉（这条以前是错的）。"""
    frag = _frag()
    _apply_fragment_fields(None, frag, {"video_prompt": "旧视频提示词"})
    assert frag.video_url == "/static/generated/p3/shot_061.mp4"
    assert frag.status == "ready"


def test_identical_frame_prompt_keeps_the_first_frame():
    frag = _frag()
    _apply_fragment_fields(None, frag, {"frame_prompt": "旧首帧提示词"})
    assert frag.first_frame_url == "/static/generated/p3/shot_61_cover.jpg"


def test_changed_video_prompt_archives_and_clears(monkeypatch):
    """真变了 → 先存档再清空、打回待生成。"""
    seen = []
    monkeypatch.setattr(projects, "snapshot_fragment", lambda s, f: seen.append(f.video_url))
    frag = _frag()
    _apply_fragment_fields(None, frag, {"video_prompt": "新视频提示词"})
    assert seen == ["/static/generated/p3/shot_061.mp4"], "必须先把旧成片存档"
    assert frag.video_url is None
    assert frag.status == "pending"
    assert frag.video_prompt == "新视频提示词"


def test_changed_frame_prompt_clears_the_first_frame():
    frag = _frag(status="framed")
    _apply_fragment_fields(None, frag, {"frame_prompt": "新首帧提示词"})
    assert frag.first_frame_url is None
    assert frag.status == "pending"
    # 已经有成片时状态是 ready，不该被降级（成片还在，只是首帧图要重出）
    frag2 = _frag()
    _apply_fragment_fields(None, frag2, {"frame_prompt": "新首帧提示词"})
    assert frag2.status == "ready"


def test_prompt_alias_counts_as_video_prompt():
    """老前端只发 prompt（= 视频提示词的历史名），比较也要生效。"""
    frag = _frag()
    _apply_fragment_fields(None, frag, {"prompt": "旧视频提示词"})
    assert frag.video_url is not None


# ------------------------------------------------------- 正文（body）与配音
def test_body_edit_with_same_lines_keeps_audio():
    """只改画面描述、台词一个字没动 → 已经合好的配音不该被打回。"""
    frag = _frag(body="林一（推眼镜）：是地砖松动，不是我的问题。", audio_status="ready")
    _apply_fragment_fields(
        None,
        frag,
        {"body": "△ 林一推开门，蹲下敲了敲地砖。\n林一（推眼镜）：是地砖松动，不是我的问题。"},
    )
    assert frag.body.startswith("△ 林一推开门")
    assert frag.audio_status == "ready"


def test_body_edit_with_new_lines_resets_audio():
    """台词真变了 → 配音得重来。"""
    frag = _frag(body="林一（推眼镜）：是地砖松动。", audio_status="ready")
    _apply_fragment_fields(None, frag, {"body": "林一：这地砖下面埋着东西。"})
    assert frag.audio_status == "pending"


def test_body_without_lines_marks_audio_skipped():
    """正文里没有台词行 → 这一镜不用配音。"""
    frag = _frag(body="林一（推眼镜）：是地砖松动。", audio_status="ready")
    _apply_fragment_fields(None, frag, {"body": "△ 镜头掠过空荡的走廊。"})
    assert frag.audio_status == "skipped"
