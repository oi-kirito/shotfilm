from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from app.services.clip_prompt import continuity_issues, EXECUTION_CONSTRAINTS
from app.services.tasks.handlers import comic


@pytest.mark.asyncio
async def test_h3_english_preview_returns_text_without_replacing_clip_prompt(monkeypatch):
    clip = SimpleNamespace(id="clip", version=1, prompt="中文原稿")
    project = SimpleNamespace(id="project", type="drama", prod_style="3d")
    session = SimpleNamespace(execute=AsyncMock(return_value=SimpleNamespace(
        scalars=lambda: SimpleNamespace(all=lambda: [clip]),
    )), scalars=AsyncMock(return_value=SimpleNamespace(first=lambda: None)))
    payload = {"clip_ids": [clip.id], "h3_preview_workflow": "u24"}
    ctx = SimpleNamespace(session=session, param=payload.get, task=SimpleNamespace(user_id="owner"))
    workflow = SimpleNamespace(id="u24", workflow_json={}, field_map={})
    monkeypatch.setattr(comic, "_get_project", AsyncMock(return_value=project))
    monkeypatch.setattr(comic, "_production_comfy_workflow", AsyncMock(return_value=workflow))
    monkeypatch.setattr(comic.comfy_service, "is_h3_video_workflow", lambda graph: True)
    monkeypatch.setattr(comic, "_clip_video_prompt", AsyncMock(return_value=("plan", "")))
    monkeypatch.setattr(comic, "_h3_reference_images", AsyncMock(return_value=["scene.png"]))
    monkeypatch.setattr(comic, "pick_model", AsyncMock(return_value=SimpleNamespace(
        provider_key="text", upstream_model="writer",
    )))
    monkeypatch.setattr(comic, "get_ark_client", lambda provider: None)
    monkeypatch.setattr(comic, "resolve_system_prompt", AsyncMock(return_value="system"))
    compiler = AsyncMock(return_value="English H3 prompt")
    monkeypatch.setattr("app.services.production_prompts.compile_workbench_h3", compiler)

    outcome = await comic.ComicGenerateClipPrompt()._run(ctx)

    assert outcome.result["english_prompt"] == "English H3 prompt"
    assert outcome.result["english_preview_key"]
    assert clip.prompt == "中文原稿"
    assert compiler.await_args.kwargs["reference_paths"] == ["scene.png"]
    session.scalars.side_effect = [
        SimpleNamespace(first=lambda: None),
        SimpleNamespace(first=lambda: SimpleNamespace(result=outcome.result)),
    ]
    cached = await comic.ComicGenerateClipPrompt()._run(ctx)
    assert cached.result == outcome.result
    assert compiler.await_count == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("durations, expected", [([4, 12], 12), ([4, 12, 30], 30)])
async def test_thirty_second_grouping_requires_model_duration_support(monkeypatch, durations, expected):
    project = SimpleNamespace(shot_tier=30, config_json={"video_model": "ark:seedance-2-5"})
    ctx = SimpleNamespace(session=None, param=lambda key: None)
    entry = SimpleNamespace(specs={"duration": durations})
    monkeypatch.setattr(comic, "_production_rules", AsyncMock(return_value=""))
    monkeypatch.setattr(comic, "resolve_model_entry", AsyncMock(return_value=entry))
    monkeypatch.setattr("app.services.model_catalog.resolve", comic.resolve_model_entry)

    assert await comic._clip_group_limit(ctx, project, None) == expected


def test_explicit_opening_does_not_borrow_end_composition_or_first_action_result():
    shot = {
        "shot_size": "特写",
        "composition": "柳婆倒地，沈砚已蹲下检查",
        "performance_flow": ["柳婆毒发倒地"],
        "start_state": {"characters": [
            {"character_name": "柳婆", "position": "坐地", "injury": "无"},
            {"character_name": "沈砚", "position": "站立"},
        ]},
    }
    prompt = comic._shot_first_frame_prompt(shot)
    assert "坐地" in prompt and "站立" in prompt
    assert "倒地" not in prompt and "蹲下" not in prompt
    shot["opening_composition"] = "柳婆坐在画面左侧，沈砚站在右侧"
    assert shot["opening_composition"] in comic._shot_first_frame_prompt(shot)


def test_references_exclude_previous_scene_and_people_only_named_in_dialogue():
    assets = [
        SimpleNamespace(id="shen", name="沈砚", kind="character"),
        SimpleNamespace(id="uncle", name="沈庭槐", kind="character"),
        SimpleNamespace(id="old", name="柴房", kind="scene"),
        SimpleNamespace(id="now", name="提刑司值房", kind="scene"),
        SimpleNamespace(id="letter", name="密信", kind="prop"),
    ]
    shots = [{
        "scene_name": "提刑司值房",
        "scene_continuity": "从柴房切入",
        "character_states": [{"character_name": "沈砚", "state": "坐在桌前"}],
        "visual_content": "沈砚看着密信",
        "speech": [{"speaker": "沈砚", "text": "沈庭槐在柴房。"}],
    }]
    assert comic._visual_clip_asset_ids(shots, [a.id for a in assets], assets) == [
        "shen", "now", "letter",
    ]


@pytest.mark.asyncio
async def test_reference_labels_match_filtered_images_and_limit(monkeypatch):
    assets = [
        SimpleNamespace(id="old", name="柴房", kind="scene", description="", image_url="/old.png"),
        SimpleNamespace(id="now", name="值房", kind="scene", description="", image_url="/now.png"),
        SimpleNamespace(id="shen", name="沈砚", kind="character", description="", image_url="/shen.png"),
    ]
    clip = SimpleNamespace(referenced_asset_ids=["old", "now", "shen"], shots=[{
        "scene_name": "值房", "scene_continuity": "离开柴房",
        "character_states": [{"character_name": "沈砚", "state": "坐在桌前"}],
    }])

    class Session:
        async def get(self, *_args):
            return clip

        async def execute(self, *_args):
            return SimpleNamespace(scalars=lambda: SimpleNamespace(all=lambda: assets))

    monkeypatch.setattr(comic.storage, "absolute_url", lambda value: value)
    images = await comic._clip_asset_images_named(Session(), "c", limit=1)
    labels = await comic._reference_definition_block(Session(), clip, limit=1)
    assert [item[0] for item in images] == ["/now.png"]
    assert "参考图第 1 张 = 场景1（值房）" in labels
    assert "柴房" not in labels and "沈砚" not in labels


@pytest.mark.parametrize("bodies", [
    ["沈砚：宁王没有中毒。"],
    ["裴执：寿宴那晚，你用酒壶砸了他。"],
])
def test_missing_or_reassigned_key_accusation_is_detected(bodies):
    assert comic._storyboard_dialogue_issues("沈砚：寿宴那晚，你用酒壶砸了他。", bodies)


def test_dialogue_coverage_accepts_split_lines_and_asset_tokens():
    source = "沈砚[creative-asset:s]：我问的不是这个。我问你为什么护我。"
    assert not comic._storyboard_dialogue_issues(source, [
        "沈砚：我问的不是这个。", "沈砚：我问你为什么护我。",
    ])
    assert comic._storyboard_dialogue_issues("沈砚：别动！\n沈砚：别动！", ["沈砚：别动！"])


@pytest.mark.parametrize(("source", "altered", "owner"), [
    ("宋安（心声）：她知道了。", "梁宁（心声）：她知道了。", "宋安"),
    ("宋安（心声）：她知道了。", "旁白：她知道了。", "宋安"),
    ("宋安（心声）：她知道了。", "宋安：她知道了。", "宋安"),
    ("宋安（画外音）：她知道了。", "宋安（心声）：她知道了。", "宋安"),
    ("火车广播：前方到站。", "旁白：前方到站。", "火车广播"),
    ("宋安（心声）：快走！\n梁宁（心声）：快走！", "宋安（心声）：快走！\n宋安（心声）：快走！", "梁宁"),
])
def test_storyboard_keeps_voice_owner_and_channel(source, altered, owner):
    issues = comic._storyboard_dialogue_issues(source, [altered])
    assert len(issues) == 1 and owner in issues[0]


def test_storyboard_allows_equivalent_split_inner_lines():
    assert not comic._storyboard_dialogue_issues("【镜头2】【OS】宋安：她知道了。得赶紧走。", [
        "宋安（心声）：她知道了。", "宋安：（内心独白）得赶紧走。",
    ])


def test_scene_change_does_not_heal_a_hand_wound_but_time_jump_can_reset_it():
    previous = [{"end_state": {"characters": [
        {"character_name": "裴执", "injury": "右掌血口", "left_hand": "剪刀"},
    ]}}]
    shot = {"transition_type": "scene_change", "transition_reason": "转入值房",
            "start_state": {"characters": [
                {"character_name": "裴执", "injury": "无", "left_hand": "空手"},
            ]}}
    issues = continuity_issues([shot], previous)
    assert len(issues) == 1 and "伤势" in issues[0]
    shot["transition_type"] = "time_jump"
    shot["transition_reason"] = "数月后"
    assert not continuity_issues([shot], previous)
    shot["transition_type"] = "scene_change"
    del shot["start_state"]
    context = comic._clip_ending_state(None, shots=[*previous, shot])
    assert "右掌血口" in context


@pytest.mark.asyncio
@pytest.mark.parametrize("style", ["3d", "realistic"])
async def test_h3_storyboard_uses_chinese_split_rules_with_workflow_target(monkeypatch, style):
    from app.services.tasks.context import HandlerError

    class Session:
        async def get(self, _model, workflow_id):
            assert workflow_id == "u24"
            return SimpleNamespace(user_id="user", output_type="video", workflow_json={
                "1": {"class_type": "MiniMaxH3ReferenceToVideo", "inputs": {}},
            })

    async def pick(*_args):
        return SimpleNamespace(provider_key="text", upstream_model="model")

    async def system(*_args, **_kwargs):
        return "base rules"

    async def chat(*_args, **kwargs):
        assert "按原镜序和场次切点直接拆出" in kwargs["messages"][0]["content"]
        assert "production_group" in kwargs["messages"][0]["content"]
        assert "林铮：别动！" in kwargs["messages"][1]["content"]
        assert kwargs["json_mode"] is True
        return SimpleNamespace(text='{"shots":[]}')

    monkeypatch.setattr(comic, "pick_model", pick)
    monkeypatch.setattr(comic, "resolve_system_prompt", system)
    monkeypatch.setattr(comic, "get_ark_client", lambda _key: object())
    monkeypatch.setattr(comic, "ark_chat", chat)
    session = Session()
    ctx = SimpleNamespace(session=session, task=SimpleNamespace(user_id="user"), param=lambda *_args: None)
    project = SimpleNamespace(title="测试", type="comic", prod_style=style,
                              config_json={"video_model": "__comfy_workflow__:u24", "h3_prompt_mode": "fast"})
    episode = SimpleNamespace(index=1, title="刹车", synopsis="", script_text="林铮：别动！")
    # 覆盖校验已改为只提醒（22:27 用户决定），空结果最终落到「没有拆出镜头」
    with pytest.raises(HandlerError, match="没有拆出镜头"):
        await comic.split_episode_shots(session, project, episode, ctx)


def test_live_action_storyboard_keeps_half_second_cuts_and_complete_dialogue_in_one_group():
    shots = [
        {"production_group": group, "duration": duration, "body": "△ 他看向门口。",
         "frame_prompt": "门框前的近景", "video_prompt": "镜头缓缓靠近"}
        for group in (1, 2) for duration in (3.5, 2.5, 4, 5)
    ]
    source = "林铮：我知道你昨晚，其实根本没有回家。"
    shots[0]["body"] = "林铮：我知道你昨晚，"
    shots[1]["body"] = "林铮：其实根本没有回家。"
    comic._validate_live_action_groups(source, shots)
    shots[1]["body"], shots[4]["body"] = shots[4]["body"], shots[1]["body"]
    with pytest.raises(ValueError, match="完整句跨组"):
        comic._validate_live_action_groups(source, shots)
    shots[0]["duration"] = 3
    with pytest.raises(ValueError, match="合计必须为 15 秒"):
        comic._validate_live_action_groups(source, shots)


@pytest.mark.asyncio
@pytest.mark.parametrize("style,api", [("realistic", False), ("3d", False), ("3d", True)])
async def test_live_action_h3_saves_a_single_fifteen_second_clip_with_four_cuts(monkeypatch, style, api):
    import json
    from unittest.mock import AsyncMock

    from sqlalchemy import select
    from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

    from app.models import Base, ComfyWorkflow, Project, ProjectClip, ProjectEpisode, ProjectFragment

    engine = create_async_engine("sqlite+aiosqlite://")
    try:
        async with engine.begin() as connection:
            await connection.run_sync(Base.metadata.create_all)
        async with async_sessionmaker(engine, expire_on_commit=False)() as session:
            project = Project(id="p", user_id="u", prod_style=style,
                              config_json={"video_model": "qy:minimax-h3-720p" if api else "__comfy_workflow__:h3"})
            actions = ["△ 他看向门口。", "△ 门锁轻响。", "△ 她放下茶杯。", "△ 门向内打开。"]
            episode = ProjectEpisode(id="e", project_id="p", script_text="\n".join(actions))
            workflow = ComfyWorkflow(id="h3", user_id="u", name="H3", output_type="video", workflow_json={
                "1": {"class_type": "MiniMaxH3ReferenceToVideo", "inputs": {}},
            })
            session.add_all([project, episode, workflow])
            await session.flush()
            durations = [3.5, 2.5, 4, 5]
            shots = [
                {"group": index, "production_group": 1, "duration": duration, "body": action,
                 "frame_prompt": "门框前的近景", "video_prompt": "镜头缓缓靠近"}
                for index, (duration, action) in enumerate(zip(durations, actions), start=1)
            ]
            monkeypatch.setattr(comic, "pick_model", AsyncMock(return_value=SimpleNamespace(
                provider_key="text", upstream_model="planner")))
            if api:
                monkeypatch.setattr(comic, "resolve_model_entry", AsyncMock(return_value=SimpleNamespace(
                    upstream_model="minimax-h3-720p", provider_key="qy", capabilities={})))
                monkeypatch.setattr("app.services.model_catalog.resolve", comic.resolve_model_entry)
            monkeypatch.setattr(comic, "get_ark_client", lambda _key: object())
            monkeypatch.setattr(comic, "ark_chat", AsyncMock(return_value=SimpleNamespace(
                text=json.dumps({"shots": shots}))))
            ctx = SimpleNamespace(session=session, task=SimpleNamespace(user_id="u"), param=lambda *_args: None)
            assert await comic.split_episode_shots(session, project, episode, ctx) == (4, [])
            clip = (await session.execute(select(ProjectClip))).scalar_one()
            fragments = (await session.execute(select(ProjectFragment).order_by(ProjectFragment.index))).scalars().all()
            assert clip.duration_sec == 15
            assert [fragment.duration_sec for fragment in fragments] == durations
            assert [fragment.clip_id for fragment in fragments] == [clip.id] * 4
            assert [fragment.continuity_key for fragment in fragments] == ["1", "2", "3", "4"]
            assert comic._video_duration(clip.duration_sec, SimpleNamespace(
                upstream_model="minimax-h3-720p", capabilities={}, specs={})) == 15
    finally:
        await engine.dispose()


@pytest.mark.asyncio
async def test_storyboard_retry_cannot_delete_existing_work_when_dialogue_stays_missing(monkeypatch):
    from app.services.tasks.context import HandlerError

    calls = []

    async def pick(*_args):
        return SimpleNamespace(provider_key="text", upstream_model="model")

    async def system(*_args, **_kwargs):
        return "system"

    async def chat(*_args, **kwargs):
        calls.append(list(kwargs["messages"]))
        return SimpleNamespace(text='{"shots":[{"body":"沈砚：别动。","video_prompt":"站立"}]}')

    async def forbidden(*_args):
        pytest.fail("无效拆镜不能清空旧分镜")

    monkeypatch.setattr(comic, "pick_model", pick)
    monkeypatch.setattr(comic, "resolve_system_prompt", system)
    monkeypatch.setattr(comic, "get_ark_client", lambda _key: object())
    monkeypatch.setattr(comic, "ark_chat", chat)
    monkeypatch.setattr(comic, "_clear_episode_storyboard", forbidden)
    project = SimpleNamespace(title="测试", type="comic", config_json={})
    episode = SimpleNamespace(index=2, title="第三口棺", synopsis="", script_text="沈砚：寿宴那晚，你用酒壶砸了他。")
    with pytest.raises(HandlerError, match="漏了"):  # 打磨13 起报错改成人话（「…漏了 1 句台词…」），类型仍是 HandlerError 子类
        await comic.split_episode_shots(None, project, episode, SimpleNamespace(param=lambda *_args: None))
    assert len(calls) == 2
    assert "遗漏" in calls[1][-1]["content"]


def test_current_clip_progress_is_not_mistaken_for_whole_episode_progress():
    status = SimpleNamespace(raw={"progress": 10})
    progress, label = comic._episode_clip_poll_progress(status, 5, 21, 1)
    assert progress == 64
    assert "当前片段 10%" in label
    assert comic._episode_clip_poll_progress(status, 5, 21, 1)[0] == progress
    progress, label = comic._episode_clip_poll_progress(SimpleNamespace(raw={}), 5, 21, 1)
    assert progress == 64 and "等待上游" in label


@pytest.mark.asyncio
async def test_batched_storyboard_checks_each_part_before_replacing_existing_shots(monkeypatch):
    import json
    from unittest.mock import AsyncMock
    from app.services.tasks.context import HandlerError

    paragraphs = [f"周雯：{'这是必须保留的原文。' * 12}{index}。" for index in range(3)]
    calls = []

    async def chat(*_args, **kwargs):
        content = kwargs["messages"][1]["content"]
        if "当前段" not in content:
            return SimpleNamespace(text=json.dumps({"groups": [
                {"start": index, "end": index, "direction": "坐姿不变，保留桌面持物与句尾反应"}
                for index in range(1, 4)
            ]}))
        calls.append(content)
        assert "当前段" in content
        body = paragraphs[0] if len(calls) == 1 else "周雯：被改写了。"
        return SimpleNamespace(text=json.dumps({"shots": [{"group": 1, "body": body}]}))

    monkeypatch.setattr(comic, "pick_model", AsyncMock(return_value=SimpleNamespace(
        provider_key="text", upstream_model="planner")))
    monkeypatch.setattr(comic, "resolve_system_prompt", AsyncMock(return_value="system"))
    monkeypatch.setattr(comic, "get_ark_client", lambda _key: object())
    monkeypatch.setattr(comic, "ark_chat", chat)
    clear = AsyncMock()
    monkeypatch.setattr(comic, "_clear_episode_storyboard", clear)
    project = SimpleNamespace(title="测试", type="comic", prod_style="3d", config_json={})
    episode = SimpleNamespace(index=1, title="原文", synopsis="", script_text="\n\n".join(paragraphs))
    session = SimpleNamespace(commit=AsyncMock())
    ctx = SimpleNamespace(task=SimpleNamespace(), param=lambda *_args: None)
    with pytest.raises(HandlerError, match="漏了"):  # 打磨13 起报错改成人话（「…漏了 1 句台词…」），类型仍是 HandlerError 子类
        await comic.split_episode_shots(session, project, episode, ctx)
    assert len(calls) == 3
    assert "当前段 1/3" in calls[0]
    assert "当前段 2/3" in calls[1]
    clear.assert_not_awaited()


@pytest.mark.parametrize("groups", [
    [{"start": 2, "end": 3, "direction": "遗漏开场"}],
    [{"start": 1, "end": 2, "direction": "遗漏结尾"}],
    [{"start": 1, "end": 2, "direction": "第一段"}, {"start": 2, "end": 3, "direction": "重复"}],
])
def test_storyboard_plan_rejects_missing_or_repeated_source(groups):
    from app.services.tasks.context import HandlerError
    with pytest.raises(HandlerError, match="遗漏|重复"):
        comic._storyboard_plan_batches("开门。\n\n甲：你来了。\n\n乙：我来了。", {"groups": groups})


def test_storyboard_plan_keeps_a_long_dialogue_exchange_together():
    text = "甲：" + "这是完整对白。" * 50 + "\n\n乙：我明白了。\n\n两人放下信封。"
    batches = comic._storyboard_plan_batches(text, {"groups": [
        {"start": 1, "end": 2, "direction": "共享构图完成对话"},
        {"start": 3, "end": 3, "direction": "信封落桌，关系改变"},
    ]})
    assert batches[0][0] == text.rsplit("\n\n", 1)[0]
    assert "\n\n".join(batch for batch, _direction in batches) == text


def test_storyboard_coverage_detects_missing_action_after_complete_dialogue():
    source = "1-1 财务室｜日｜内\n周雯：这张是我签的。\n周雯将信封压在签领单上。"
    issues = comic._storyboard_source_issues(source, ["周雯：这张是我签的。"])
    assert len(issues) == 1 and "信封" in issues[0]
    assert not comic._storyboard_source_issues(source, [
        "周雯：这张是我签的。", "△ 周雯将信封压在签领单上。",
    ])


@pytest.mark.asyncio
async def test_semantic_storyboard_saves_details_and_passes_actual_ending_to_next_batch(monkeypatch):
    import json
    from unittest.mock import AsyncMock
    from sqlalchemy import select
    from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
    from app.models import Base, Project, ProjectEpisode, ProjectFragment

    paragraphs = ["△ 她检查签领单上的姓名与日期。" * 10, "△ 她把信封压在签领单上。" * 10, "周雯：这张是我签的。"]
    calls = []

    async def chat(*_args, **kwargs):
        user = kwargs["messages"][1]["content"]
        calls.append(user)
        if len(calls) == 1:
            assert "3D" in user or "3d" in user.lower()
            return SimpleNamespace(text=json.dumps({"groups": [
                {"start": 1, "end": 2, "direction": "检查后放下信封，共享桌面构图"},
                {"start": 3, "end": 3, "direction": "信封留在桌面，抬眼说话"},
            ]}))
        if len(calls) == 3:
            assert "上一批实际结束状态" in user and "信封留在桌面" in user
        body = "\n\n".join(paragraphs[:2]) if len(calls) == 2 else paragraphs[2]
        return SimpleNamespace(text=json.dumps({"shots": [{
            "body": body, "group": 1, "duration": 8,
            "frame_prompt": "3D画风，桌子西侧中景，坐姿，右手按信封",
            "video_prompt": "右手放下信封后抬眼，结束态：信封留在桌面，人物保持坐姿",
        }]}))

    monkeypatch.setattr(comic, "pick_model", AsyncMock(return_value=SimpleNamespace(
        provider_key="text", upstream_model="planner")))
    monkeypatch.setattr(comic, "get_ark_client", lambda _key: object())
    monkeypatch.setattr(comic, "ark_chat", chat)
    engine = create_async_engine("sqlite+aiosqlite://")
    try:
        async with engine.begin() as connection:
            await connection.run_sync(Base.metadata.create_all)
        async with async_sessionmaker(engine, expire_on_commit=False)() as session:
            project = Project(id="p", user_id="u", title="测试", prod_style="3d", config_json={"style_prompt": "3D半写实动画"})
            episode = ProjectEpisode(id="e", project_id="p", script_text="\n\n".join(paragraphs))
            session.add_all([project, episode])
            await session.flush()
            ctx = SimpleNamespace(session=session, task=SimpleNamespace(user_id="u"), param=lambda *_args: None)
            assert await comic.split_episode_shots(session, project, episode, ctx) == (2, [])
            fragments = (await session.execute(select(ProjectFragment).order_by(ProjectFragment.index))).scalars().all()
            assert "信封留在桌面" in fragments[0].video_prompt
            assert not comic._storyboard_source_issues(episode.script_text, [fragment.body for fragment in fragments])
            assert len(calls) == 3
    finally:
        await engine.dispose()


def test_prop_text_is_distinct_from_screen_subtitles_in_image_and_video_rules():
    for text in [EXECUTION_CONSTRAINTS[0], comic.FIRST_FRAME_RULE, comic.VISUAL_RULE]:
        assert "道具" in text and "文字" in text
    prompt = comic._restyle_prompt("电影写实", spec_text="纸面上写着：令妹骨灰在我手上")
    assert "令妹骨灰在我手上" in prompt
    assert "原图里一切像文字的东西必须擦干净" not in prompt
    assert "字幕、水印、商标全部清除" in prompt
