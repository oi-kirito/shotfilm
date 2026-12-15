"""打磨15（11-26）：轻语式剧本直接分镜——剧本里写好【…约x秒：…】等符号时按符号切，不调模型。"""
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from app.services import qingyu_marked
from app.services.dialogue import dialogue_lines
from app.services.tasks.context import HandlerError
from app.services.tasks.handlers import comic

# 轻语拆解报告第 4 节的分镜卡原样（一组，只有一个镜头）
QINGYU_CARD = """【第99章-02｜15秒】
场景：……北侧为最高火山口……南侧为城市废墟边缘……
人物：庆缜、庆缜身边人、任小粟远处。
物品：无。
站位：庆缜站在北侧高处，面朝北方火山；身边人位于庆缜右后方半步；……摄影机位于南侧，保持火山—庆缜—任小粟的轴线。
风格：真人写实……以50mm人物关系中近景、近景为主……无普通对白字幕，无SRT，无音乐。
【35mm中景·摄影机南侧，约3秒：北方最高火山口猛然喷发……】
【配音指令：庆缜｜VoiceID：使用音频文件｜状态：远望、惋惜｜语气特点：低沉、缓慢、尾音轻收｜对白：可惜了。】
"""

GROUP_1 = """【第99章-02｜15秒】
场景：废墟高地，北侧为最高火山口，南侧为城市废墟边缘。
人物：庆缜、身边人、任小粟。
物品：无。
站位：
庆缜：北侧高处，面朝北方火山
身边人：庆缜右后方半步
风格：真人写实，无普通对白字幕，无SRT，无音乐。
【35mm中景·摄影机南侧，约3秒：北方最高火山口猛然喷发，庆缜远望。】
【配音指令：庆缜｜VoiceID：使用音频文件｜状态：远望、惋惜｜语气特点：低沉、缓慢、尾音轻收｜对白：可惜了。】
【50mm近景·摄影机南侧偏东，约4秒：身边人侧头看向庆缜。】
【配音指令：身边人｜VoiceID：使用音频文件｜状态：疑惑｜语气特点：小声｜对白：大人，可惜什么？】
情绪：疑惑60%＋敬畏40%。
【85mm特写·摄影机南侧，约4秒：庆缜眼神微动。】
【配音指令：庆缜（内心）｜状态：平静｜对白：那孩子，本该有更好的路。】
【35mm全景·摄影机南侧高处，约4秒：远处任小粟的身影走进烟尘。】
音效：火山轰鸣
(no srt，no music)"""

GROUP_2 = """【第99章-03｜15秒】
场景：废墟高地。
人物：庆缜、任小粟。
物品：无。
站位：庆缜北侧，任小粟南侧。
风格：真人写实。
【35mm中景·摄影机南侧，约4秒：任小粟停步回头。】
【配音指令：任小粟｜VoiceID：使用音频文件｜状态：倔强｜语气特点：短促｜对白：我不需要你可惜。】
【50mm近景·摄影机南侧，约3.5秒：庆缜沉默。】
【50mm近景·摄影机南侧，约3.5秒：庆缜转身。】
【配音指令：旁白｜状态：低沉｜对白：那一天，火山整整喷发了三个时辰。】
【35mm全景·摄影机南侧，约4秒：两人各自走远。】
(no srt，no music)"""

GROUP_3 = """【第99章-04｜15秒】
场景：南侧废墟街口。
人物：任小粟。
物品：背包。
站位：任小粟站在街口东侧，面朝西。
风格：真人写实。
【35mm中景·摄影机北侧，约5秒：任小粟紧了紧背包。】
【50mm近景·摄影机北侧，约5秒：任小粟抬头看天。】
【配音指令：任小粟｜状态：低声｜对白：走吧。】
【35mm全景·摄影机北侧，约5秒：任小粟走出画面。】"""

THREE_GROUPS = "\n@\n".join([GROUP_1, GROUP_2, GROUP_3])


def test_qingyu_card_sample_keeps_header_and_dialogue():
    shots = qingyu_marked.marked_shots(QINGYU_CARD, h3_groups=True)
    assert len(shots) == 1  # 只有一组、整段不足 15 秒：按实际时长出一组短组
    shot = shots[0]
    assert shot["duration"] == 3 and shot["production_group"] == 1
    # 台词逐字归到这一镜，说话人 / 状态写成 `名字（状态）：台词`
    assert dialogue_lines(shot["body"]) == [("庆缜", "可惜了。")]
    assert "庆缜（远望、惋惜）：可惜了。" in shot["body"]
    # 组头 5 行进了这一镜的首帧描述，没有被当成镜头或台词
    for key in ("场景：", "人物：", "物品：无。", "站位：", "风格："):
        assert key in shot["frame_prompt"], key
    assert "场景" not in shot["body"] and "站位" not in shot["body"]
    assert "语气特点：低沉、缓慢、尾音轻收" in shot["video_prompt"]
    assert shot["shot_size"] == "中景"


def test_three_groups_count_seconds_groups_and_dialogue():
    shots = comic._marked_script_shots(THREE_GROUPS, h3_groups=True, strict=True, qingyu_min_shots=3)
    assert len(shots) == 11
    assert [s["production_group"] for s in shots] == [1] * 4 + [2] * 4 + [3] * 3
    assert [s["duration"] for s in shots] == [3, 4, 4, 4, 4, 3.5, 3.5, 4, 5, 5, 5]
    for group in (1, 2, 3):
        assert sum(s["duration"] for s in shots if s["production_group"] == group) == 15
    spoken = [dialogue_lines(s["body"]) for s in shots]
    assert spoken[0] == [("庆缜", "可惜了。")]
    assert spoken[1] == [("身边人", "大人，可惜什么？")]
    assert spoken[2] == [("", "那孩子，本该有更好的路。")]  # 内心声：不开口，走画外音
    assert spoken[4] == [("任小粟", "我不需要你可惜。")]
    assert spoken[6] == [("", "那一天，火山整整喷发了三个时辰。")]  # 旁白
    assert spoken[9] == [("任小粟", "走吧。")]
    # 站位里「庆缜：北侧高处」是组头续行，不能当台词念
    assert all(("庆缜", "北侧高处，面朝北方火山") not in s for s in spoken)
    assert "庆缜：北侧高处" in shots[0]["frame_prompt"] and "庆缜：北侧高处" in shots[3]["frame_prompt"]
    assert "南侧废墟街口" in shots[8]["frame_prompt"]
    assert shots[1]["video_prompt"].endswith("情绪：疑惑60%＋敬畏40%。")
    assert shots[3]["sound_effects"] == "火山轰鸣"
    # 连续机位组号：同场景同机位写法的相邻镜沿用，切机位就换号
    assert shots[5]["group"] == shots[6]["group"] != shots[4]["group"]


def test_bad_seconds_give_plain_message_and_no_fallback():
    bad = THREE_GROUPS.replace("约4秒：两人各自走远", "约6秒：两人各自走远")
    with pytest.raises(HandlerError) as err:
        comic._marked_script_shots(bad, h3_groups=True, strict=True, qingyu_min_shots=3)
    text = str(err.value)
    assert "第 2 组第 4 镜写的是约 6 秒" in text
    assert "第 2 组秒数加起来 17 秒，超过 15 秒" in text
    assert "没有调用模型" in text and "剧本正文" in text
    # 非 strict（老调用）照旧返回空列表
    assert comic._marked_script_shots(bad, h3_groups=True) == []


def _official_h3(monkeypatch, *, model_guard=True):
    from app.services import comfyui as comfy_service
    from app.services.tasks.handlers import h3_precompile
    import app.api.projects as projects_api

    monkeypatch.setattr(comic, "_production_rules", AsyncMock(return_value=""))
    monkeypatch.setattr(comic, "_production_video_target", lambda *_a, **_k: "__comfy_workflow__:w1")
    monkeypatch.setattr(comic, "_production_comfy_workflow",
                        AsyncMock(return_value=SimpleNamespace(workflow_json={}, field_map={})))
    monkeypatch.setattr(comfy_service, "is_h3_video_workflow", lambda *_a, **_k: True)
    monkeypatch.setattr(comfy_service, "detect_fields", lambda *_a, **_k: {})
    monkeypatch.setattr(h3_precompile, "needs_text_compile", lambda *_a, **_k: True)
    monkeypatch.setattr(projects_api, "_sync_episode_clips", AsyncMock())
    if model_guard:
        monkeypatch.setattr(comic, "pick_model", AsyncMock(side_effect=AssertionError("不该选文本模型")))
        monkeypatch.setattr(comic, "ark_chat", AsyncMock(side_effect=AssertionError("不该调文本模型")))


async def _with_episode(script: str, run):
    from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
    from app.models import Base, Project, ProjectEpisode

    engine = create_async_engine("sqlite+aiosqlite://")
    try:
        async with engine.begin() as connection:
            await connection.run_sync(Base.metadata.create_all)
        async with async_sessionmaker(engine, expire_on_commit=False)() as session:
            project = Project(id="p", user_id="u", title="测试", prod_style="3d", config_json={})
            episode = ProjectEpisode(id="e", project_id="p", index=1, script_text=script)
            session.add_all([project, episode])
            await session.flush()
            ctx = SimpleNamespace(session=session, task=SimpleNamespace(user_id="u", stage="", progress=0, id="t"),
                                  param=lambda *_args: None)
            return await run(session, project, episode, ctx)
    finally:
        await engine.dispose()


@pytest.mark.asyncio
async def test_split_marked_script_saves_shots_without_model(monkeypatch):
    from sqlalchemy import select
    from app.models import ProjectFragment

    _official_h3(monkeypatch)

    async def run(session, project, episode, ctx):
        saved, _over = await comic.split_episode_shots(session, project, episode, ctx)
        rows = (await session.execute(select(ProjectFragment).order_by(ProjectFragment.index))).scalars().all()
        return saved, rows, ctx.task.stage

    saved, rows, stage = await _with_episode(THREE_GROUPS, run)
    assert saved == 11 and len(rows) == 11
    assert [r.clip_index for r in rows] == [1] * 4 + [2] * 4 + [3] * 3
    assert [r.duration_sec for r in rows] == [3, 4, 4, 4, 4, 3.5, 3.5, 4, 5, 5, 5]
    assert "庆缜（远望、惋惜）：可惜了。" in rows[0].body
    assert "场景：废墟高地" in rows[0].frame_prompt
    assert rows[0].audio_status == "pending" and rows[3].audio_status == "skipped"
    assert stage.startswith(comic.MARKED_SPLIT_STAGE) and "不调用模型" in stage


@pytest.mark.asyncio
async def test_split_marked_script_with_bad_seconds_does_not_call_model(monkeypatch):
    _official_h3(monkeypatch)
    bad = THREE_GROUPS.replace("约5秒：任小粟走出画面", "约7秒：任小粟走出画面")

    async def run(session, project, episode, ctx):
        with pytest.raises(HandlerError) as err:
            await comic.split_episode_shots(session, project, episode, ctx)
        return str(err.value)

    text = await _with_episode(bad, run)
    assert "第 3 组秒数加起来 17 秒，超过 15 秒" in text
    comic.ark_chat.assert_not_called()
    comic.pick_model.assert_not_called()


@pytest.mark.asyncio
async def test_script_without_marks_still_goes_to_model(monkeypatch):
    _official_h3(monkeypatch, model_guard=False)

    class ModelCalled(Exception):
        pass

    monkeypatch.setattr(comic, "pick_model", AsyncMock(side_effect=ModelCalled()))

    async def run(session, project, episode, ctx):
        with pytest.raises(ModelCalled):
            await comic.split_episode_shots(session, project, episode, ctx)
        return True

    assert await _with_episode("△ 庆缜站在高处。\n庆缜（惋惜）：可惜了。", run)


def test_source_issues_flags_missing_quote_and_paragraph_only():
    novel = (
        "第九十九章 火山\n"
        "北方最高的火山口猛然喷发，庆缜站在高处远望。\n"
        "“可惜了。”庆缜低声说。\n"
        "身边人侧头看向他：“大人，可惜什么？”\n"
        "“你走吧。”任小粟说。\n"
        "城市废墟边缘的居民纷纷逃向南方的地下避难所，哭喊声此起彼伏。\n"
    )
    issues = qingyu_marked.source_issues(novel, THREE_GROUPS)
    assert any("你走吧" in issue for issue in issues)
    assert any("地下避难所" in issue for issue in issues)
    assert not any("可惜" in issue or "火山口" in issue or "第九十九章" in issue for issue in issues)


def test_script_format_rules_describe_parseable_format():
    rules = qingyu_marked.script_format_rules(qingyu_marked.template_rules(False))
    for token in ("【第X集-两位组号｜15秒】", "约N秒", "【配音指令：", "单独一行写 @", "每组 4–5 镜", "十六、声音规则"):
        assert token in rules, token
    assert "十七、正式输出模板" not in rules and "{{小说原文}}" not in rules


@pytest.mark.asyncio
async def test_official_target_false_without_comfy_workflow():
    ctx = SimpleNamespace(param=lambda *_a: None, session=None, task=SimpleNamespace(user_id="u"))
    project = SimpleNamespace(config_json={"video_model": "some-api-model"})
    assert await comic._official_h3_target(ctx, project) is False
    assert await comic._official_h3_target(ctx, SimpleNamespace(config_json={})) is False



# ---- 11-26 主助手核查补的边界情况（.bak_q1126p3） ----
def _check_group(n: int) -> str:
    return (f"【第1集-0{n}｜15秒】\n场景：王府正厅\n人物：徐凤年\n"
            "【中景，约5秒：徐凤年抬头】\n【近景，约5秒：徐凤年起身】\n【特写，约5秒：手按剑柄】\n")


def test_check_dialogue_with_nested_brackets_kept_verbatim():
    text = ("【第1集-01｜15秒】\n场景：厅\n【中景，约5秒：雪落】\n"
            "【配音指令：徐凤年｜对白：你说【约定】是什么？】\n【近景，约5秒：人走】\n【特写，约5秒：手】")
    shots = qingyu_marked.marked_shots(text, h3_groups=True)
    assert "徐凤年：你说【约定】是什么？" in shots[0]["body"]


def test_check_missing_at_still_splits_on_group_title():
    shots = qingyu_marked.marked_shots(_check_group(1) + _check_group(2), h3_groups=True)
    assert [s["production_group"] for s in shots] == [1, 1, 1, 2, 2, 2]


def test_check_plain_script_with_one_mark_is_not_crammed_into_one_shot():
    text = "徐凤年走进来。\n徐凤年：爹。\n徐骁：嗯。\n【中景，约3秒：徐骁抬头】\n徐骁：回来了。"
    with pytest.raises(qingyu_marked.MarkedScriptError) as exc:
        qingyu_marked.marked_shots(text, h3_groups=True)
    assert "镜头前面还有 3 行内容" in str(exc.value)


def test_check_unclosed_bracket_is_reported():
    text = ("【第1集-01｜15秒】\n场景：厅\n【中景，约5秒：雪落\n【近景，约5秒：人走】\n"
            "【特写，约5秒：手】\n【全景，约5秒：门】")
    with pytest.raises(qingyu_marked.MarkedScriptError) as exc:
        qingyu_marked.marked_shots(text, h3_groups=True)
    assert "右括号" in str(exc.value)
