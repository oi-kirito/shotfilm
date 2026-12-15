"""打磨12（首页与工作台前段）：续导入解析接口的纯函数。

- continuation_rows：模型结果里的分集，标题缺了按「续集」补，正文缺了整体不合格；
- continuation_failure_text：演示模式 / 被长度截断 / 格式不对，三种说法分开；
- continuation_upstream_error：上游报错照原因说，并告诉用户内容还在；
- slim_list_config：项目列表不带整份剧本原文 / 草稿 / 拆镜断点（首页轮询变轻），别的键原样。
"""

from app.api.projects import (
    LIST_HEAVY_CONFIG_KEYS,
    continuation_failure_text,
    continuation_rows,
    continuation_upstream_error,
    slim_list_config,
)


def test_rows_ok_and_title_fallback():
    rows = continuation_rows({"episodes": [
        {"title": " 旧案 ", "script_text": "继续调查"},
        {"title": "", "script_text": "发现证据"},
        {"script_text": "没有标题字段"},
    ]})
    assert rows == [
        {"title": "旧案", "script_text": "继续调查"},
        {"title": "续集", "script_text": "发现证据"},
        {"title": "续集", "script_text": "没有标题字段"},
    ]


def test_rows_reject_bad_shapes():
    assert continuation_rows(None) is None
    assert continuation_rows({}) is None
    assert continuation_rows({"episodes": []}) is None
    assert continuation_rows({"episodes": "x"}) is None
    assert continuation_rows({"episodes": [{"title": "a", "script_text": "  "}]}) is None
    assert continuation_rows({"episodes": [{"title": "a", "script_text": "b"}, "bad"]}) is None
    assert continuation_rows([{"title": "a", "script_text": "b"}]) is None


def test_failure_text_variants():
    mock = continuation_failure_text(mock=True, finish="", chars=100)
    assert "演示模式" in mock and "ARK_MOCK" in mock
    cut = continuation_failure_text(mock=False, finish="length", chars=11800)
    assert "11800" in cut and "切短" in cut
    other = continuation_failure_text(mock=False, finish="stop", chars=100)
    assert "再点一次" in other
    for text in (mock, cut, other):
        assert "JSON" not in text and "finish" not in text


def test_upstream_error_keeps_reason_and_says_content_is_safe():
    msg = continuation_upstream_error("余额不足，请充值后重试")
    assert "余额不足" in msg and "还在输入框里" in msg
    assert "模型服务请求失败" in continuation_upstream_error("")
    assert len(continuation_upstream_error("x" * 1000)) < 300


def test_slim_list_config_drops_only_heavy_keys():
    cfg = {
        "stage": "script", "source": "upload", "style_key": "x", "import_parts": [{"head": "h"}],
        "seed_text": "字" * 100000, "story_draft": "稿", "story_draft_partial": {"text": "半"},
        "storyboard_checkpoints": {"ep1": {}},
    }
    out = slim_list_config(cfg)
    assert out == {"stage": "script", "source": "upload", "style_key": "x", "import_parts": [{"head": "h"}]}
    assert "seed_text" in cfg  # 不改原对象
    assert set(LIST_HEAVY_CONFIG_KEYS) == {"seed_text", "story_draft", "story_draft_partial", "storyboard_checkpoints"}
    assert slim_list_config(None) == {} and slim_list_config("bad") == {}
