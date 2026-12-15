"""打磨 12（11-25 晚）：AI 创作助手的「动作建议」。

助手回复里的 :::action 块解析成按钮（去某一步 / 剧本分析 / 拆分镜 / 写英文稿 / 出素材图 / 出片 / 定位），
后端只解析 + 校验：集数、片段、素材真实存在，动作名合法；非法的丢掉并记日志，最多 3 个。
另外发给模型的上下文里多一段「项目进度」摘要，长度有上限。

全是纯函数测试：不连库、不调模型，不花钱。
"""

from __future__ import annotations

import logging
from types import SimpleNamespace as SN

from app.api import workspace_assistant as wa

LOGGER = "app.api.workspace_assistant"


# ---------------------------------------------------------------- 测试数据


def _status(**over):
    episodes = [
        SN(id="e1", index=1, title="开端", script_text="正文"),
        SN(id="e2", index=2, title="转折", script_text="正文"),
        SN(id="e3", index=3, title="空集", script_text=""),
    ]
    # 第 1 集：5 个分镜，按 clip_index 分成 4 段（片段 1 有两镜）
    fragments = [
        SN(episode_id="e1", clip_index=c, index=i, video_url="v.mp4" if c == 1 else None,
           status="ready" if c == 1 else "pending")
        for i, c in enumerate([1, 1, 2, 3, 4], 1)
    ]
    clips = [
        SN(id=f"c{k}", episode_id="e1", index=k, prompt="Shot 1 ..." if k < 3 else "",
           video_status="ready" if k == 1 else ("rendering" if k == 3 else "pending"), video_url=None)
        for k in (1, 2, 3, 4)
    ]
    assets = [
        SN(id="a1", name="林一", kind="character", image_url=None, status="pending", sort_order=0),
        SN(id="a2", name="林家老宅", kind="scene", image_url="x.png", status="ready", sort_order=1),
        SN(id="a3", name="铜钥匙", kind="prop", image_url=None, status="failed", sort_order=2),
    ]
    kwargs = dict(
        analyzed=True, has_raw_text=True, episodes=episodes, fragments=fragments, clips=clips,
        assets=assets, tasks=[], cloud_total=1, cloud_online=1, video_model="",
    )
    kwargs.update(over)
    return wa.build_status(**kwargs)


def _one(text: str, status=None):
    out = wa.parse_actions(text, status or _status())
    assert len(out) == 1, out
    return out[0]


# ---------------------------------------------------------------- 块的切分


def test_iter_action_blocks_closed_single_line_unclosed_and_inside_change():
    text = (
        "说明\n"
        ":::action do=goto step=assets\n先补图\n:::\n"
        ":::action do=analyze :::\n"
        ":::change target=story\n:::action do=render episode=1\n正文里的不算\n:::\n"
        ":::action do=render episode=1\n没闭合"
    )
    blocks = list(wa.iter_action_blocks(text))
    assert blocks[0] == ("do=goto step=assets", "先补图", True)
    assert blocks[1] == ("do=analyze", "", True)
    # :::change 块里面的那行不算动作；最后一个没闭合
    assert len(blocks) == 3
    assert blocks[2][0] == "do=render episode=1" and blocks[2][2] is False


def test_change_blocks_still_parse_next_to_actions():
    state = {"episodes": [], "characters": [], "raw_text": "旧", "summary": {}, "analyzed": False}
    text = ":::change target=story\n新的故事\n:::\n\n:::action do=analyze\n:::\n"
    proposals = wa.parse_proposals(text, state)
    assert [p["target"] for p in proposals] == ["story"]
    assert proposals[0]["content"] == "新的故事"


# ---------------------------------------------------------------- 解析与校验


def test_render_with_clips_maps_clip_numbers_to_real_clips():
    a = _one(":::action do=render episode=1 clips=2,4\n先出这两段\n:::")
    assert a["do"] == "render" and a["cost"] == "render" and a["status"] == "pending"
    assert a["episode_id"] == "e1" and a["episode_index"] == 1
    assert a["clip_nos"] == [2, 4] and a["clip_ids"] == ["c2", "c4"] and a["clip_indexes"] == [2, 4]
    assert a["label"] == "出第1集片段 02、04"
    assert a["reason"] == "先出这两段"


def test_clip_list_formats():
    assert wa._int_list("01、02") == [1, 2]
    assert wa._int_list("1-3") == [1, 2, 3]
    assert wa._int_list("3,1,3") == [3, 1]
    assert wa._int_list(None) is None and wa._int_list("") is None
    assert wa._int_list("abc") == []
    assert wa._nos([1, 2, 3, 5, 7, 8]) == "01–03、05、07、08"


def test_bare_action_name_and_aliases():
    a = _one(":::action prompts episode=1\n:::")
    assert a["do"] == "prompts" and a["cost"] == "text" and a["label"] == "给第1集写英文稿"
    b = _one(":::action do=goto step=素材设定 :::")
    assert b["do"] == "goto" and b["step"] == "assets" and b["cost"] == "free"
    c = _one(":::action do=storyboard episode=2\n:::")
    assert c["label"] == "给第2集拆分镜" and c["cost"] == "text"
    d = _one(":::action do=storyboard episode=1\n:::")
    assert d["label"] == "重新拆第1集的分镜"


def test_goto_keeps_episode_only_for_storyboard_step():
    a = _one(":::action do=goto step=video episode=2\n:::")
    assert a["episode_id"] == "e2" and a["label"] == "去分镜脚本 · 第2集"
    b = _one(":::action do=goto step=outline episode=2\n:::")
    assert "episode_id" not in b and b["label"] == "去「分集大纲」"


def test_assets_and_locate():
    a = _one(":::action do=assets\n:::")
    assert a["cost"] == "image" and a["label"] == "给缺图的素材出图（2 个）"
    b = _one(":::action do=assets kind=character\n:::")
    assert b["kind"] == "character" and b["label"] == "给缺图的角色出图（1 个）"
    c = _one(':::action do=locate asset="林家老宅"\n:::')  # 有图的素材也能定位
    assert c["asset_id"] == "a2" and c["cost"] == "free"
    d = _one(":::action do=locate episode=1 clip=3\n:::")
    assert d["clip_ids"] == ["c3"] and d["label"] == "定位到第1集片段 03"


def test_analyze_label_follows_state():
    assert _one(":::action do=analyze\n:::")["label"] == "重新分析剧本"
    fresh = _status(analyzed=False, episodes=[], fragments=[], clips=[])
    assert _one(":::action do=analyze\n:::", fresh)["label"] == "开始剧本分析"


def test_invalid_actions_are_dropped_and_logged(caplog):
    caplog.set_level(logging.INFO, logger=LOGGER)
    text = "\n".join([
        ":::action do=render episode=9\n:::",            # 集不存在
        ":::action do=prompts episode=1 clips=7\n:::",   # 片段不存在
        ":::action do=prompts episode=3 clips=1\n:::",   # 第 3 集还没拆分镜，没有片段 1
        ":::action do=explode episode=1\n:::",           # 动作名不认识
        ":::action do=goto step=nowhere\n:::",           # 步骤不认识
        ":::action do=assets kind=monster\n:::",         # 素材类型不认识
        ":::action do=locate asset=不存在的人\n:::",       # 素材不存在
        ":::action do=render clips=1\n:::",              # 写了片段没写集
        ":::action do=storyboard\n:::",                  # 拆分镜没写集
        ":::action do=render episode=1 clips=abc\n:::",  # 片段号认不出
        ":::action do=render episode=1",                 # 没闭合
    ])
    assert wa.parse_actions(text, _status()) == []
    logs = [r.getMessage() for r in caplog.records if r.name == LOGGER]
    assert len(logs) == 11
    assert any("第9集不存在" in m for m in logs)
    assert any("第1集没有片段 07" in m for m in logs)
    assert any("动作名不认识" in m for m in logs)
    assert any("没有闭合" in m for m in logs)


def test_at_most_three_and_no_duplicates(caplog):
    caplog.set_level(logging.INFO, logger=LOGGER)
    text = "\n".join([
        ":::action do=goto step=assets\n:::",
        ":::action do=goto step=assets\n:::",  # 重复
        ":::action do=assets\n:::",
        ":::action do=storyboard episode=2\n:::",
        ":::action do=render episode=1\n:::",  # 第 4 个
    ])
    out = wa.parse_actions(text, _status())
    assert [a["do"] for a in out] == ["goto", "assets", "storyboard"]
    assert len({a["id"] for a in out}) == 3
    logs = " ".join(r.getMessage() for r in caplog.records if r.name == LOGGER)
    assert "重复" in logs and "最多 3 个" in logs


# ---------------------------------------------------------------- 项目进度


def test_build_status_clip_numbering_and_readiness():
    st = _status()
    ep1 = st["episodes"][0]
    assert [c["no"] for c in ep1["clips"]] == [1, 2, 3, 4]
    assert ep1["clips"][0]["shots"] == 2 and ep1["clips"][0]["ready"] is True
    assert [c["has_prompt"] for c in ep1["clips"]] == [True, True, False, False]
    assert ep1["clips"][2]["rendering"] is True
    assert st["episodes"][1]["clips"] == [] and st["episodes"][2]["has_script"] is False
    assert [m["name"] for m in st["assets_missing"]] == ["林一", "铜钥匙"]
    assert st["assets_missing"][1]["failed"] is True


def test_build_status_folds_child_tasks():
    tasks = [
        SN(id="t1", status="running", task_type="render_episode", domain="comic",
           payload={"episode_id": "e1"}, result={"comfy_child_task_id": "t2", "render_children": {"c3": "t3"}}),
        SN(id="t2", status="running", task_type="generate", domain="comfyui", payload={}, result={}),
        SN(id="t3", status="running", task_type="render_episode", domain="comic", payload={"episode_id": "e1"}, result={}),
        SN(id="t4", status="pending", task_type="render_fragment", domain="comic",
           payload={"episode_id": "e1", "render_parent_id": "t1"}, result={}),
        SN(id="t5", status="succeeded", task_type="analyze_script", domain="comic", payload={}, result={}),
        SN(id="t6", status="running", task_type="extract_assets", domain="comic", payload={}, result={}),
    ]
    st = _status(tasks=tasks)
    assert sorted((t["label"], t["episode_index"], t["count"]) for t in st["tasks"]) == [
        ("出片", 1, 1), ("出素材图", None, 1),
    ]


def test_status_text_content():
    text = wa.status_text(_status(cloud_online=0, video_model="__comfy_workflow__:wf1"))
    assert "第1集「开端」" in text and "分镜 5 镜 / 4 段" in text
    assert "英文稿 2/4（缺 03、04）" in text and "成片 1/4" in text and "出片中 03" in text
    assert "第2集「转折」：正文✓｜还没拆分镜" in text
    assert "第3集「空集」：正文✗" in text
    assert "缺图 2 个" in text and "林一（角色）" in text and "铜钥匙（道具·出图失败）" in text
    assert "正在跑的任务：无" in text
    assert "云机：1 台，在线 0 台" in text and "出不了片" in text


def test_status_text_stays_under_limit_for_big_projects():
    episodes = [SN(id=f"e{i}", index=i, title="很长的标题" * 6, script_text="x") for i in range(1, 301)]
    assets = [SN(id=f"a{i}", name=f"素材{i}" * 3, kind="prop", image_url=None, status="pending", sort_order=i)
              for i in range(80)]
    st = wa.build_status(analyzed=True, has_raw_text=True, episodes=episodes, fragments=[], clips=[],
                         assets=assets, tasks=[])
    text = wa.status_text(st)
    assert len(text) <= wa.STATUS_LIMIT
    assert "其余第" in text and "细节略" in text  # 放不下的集合成一行
    assert "等 80 个" in text
    assert len(wa.status_text(st, limit=600)) <= 600


def test_context_carries_progress_and_system_prompt_documents_actions():
    project = SN(title="测试剧", config_json={}, prod_style="live")
    state = {"episodes": [], "characters": [], "raw_text": "故事", "summary": {}, "analyzed": False}
    body = wa.AssistantIn(message="下一步做什么")
    ctx = wa._build_context(project, state, body, "## 项目进度（测试）")
    assert "## 项目进度（测试）" in ctx
    assert "## 项目进度" not in wa._build_context(project, state, body)  # 不传就不带，老调用方不受影响
    for word in (":::action", "最多 3 个", "goto step=", "render episode=N", "不编造", "会调用 1 次文本模型"):
        assert word in wa._SYSTEM


def test_message_out_returns_actions():
    msg = SN(id="m1", role="assistant", content="x", created_at=None,
             content_json={"proposals": [], "actions": [{"id": "a", "do": "goto"}]})
    assert wa._message_out(msg)["actions"] == [{"id": "a", "do": "goto"}]
    old = SN(id="m2", role="assistant", content="x", created_at=None, content_json={"proposals": []})
    assert wa._message_out(old)["actions"] == []
