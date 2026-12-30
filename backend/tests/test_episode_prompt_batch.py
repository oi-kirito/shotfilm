"""整集提示词批量重写：一次请求、整批校验、失败零写回。"""

import json
from types import SimpleNamespace

import pytest

from app.services.ark.text import TextResult
from app.services.clip_prompt import BATCH_CLIP_SYSTEM
from app.services.tasks.context import HandlerError
from app.services.tasks.handlers import comic


class _Rows:
    def __init__(self, rows):
        self._rows = rows

    def scalars(self):
        return self

    def all(self):
        return self._rows

    def scalar_one_or_none(self):
        return self._rows[0] if self._rows else None


class _Session:
    def __init__(self, results, get_value=None):
        self._results = iter(results)
        self._get_value = get_value
        self.flushes = 0

    async def execute(self, _stmt):
        if _stmt.column_descriptions[0]["entity"] is comic.ModelEntry:
            return _Rows([])
        return _Rows(next(self._results))

    async def get(self, _model, _row_id):
        return self._get_value

    async def flush(self):
        self.flushes += 1


def _clip(index: int):
    return SimpleNamespace(
        id=f"c{index}",
        index=index,
        status="pending",
        title=f"片段{index}",
        referenced_asset_ids=[],
        shots=[],
        video_url=None,
    )


def _fragment(clip: SimpleNamespace, index: int, kind="对白"):
    return SimpleNamespace(
        clip_id=clip.id,
        clip_index=clip.index,
        index=index,
        kind=kind,
        body=f"角色{index}：第{index}句台词。",
        duration_sec=3.0,
    )


def _batch(count: int, *, include: int | None = None):
    indices = range(1, count + 1) if include is None else range(1, include + 1)
    return {
        "clips": [
            {
                "clip_index": index,
                "title": f"片段{index}",
                "atmosphere_and_image_quality": {},
                "base_settings": {},
                "shots": [{"shot_size": "中景"}],
            }
            for index in indices
        ]
    }


def _ctx(session):
    return SimpleNamespace(
        session=session,
        param=lambda _key, default=None: default,
    )


def _phase_ctx(session, *, reuse=True, **params):
    payload = {"episode_id": "e1", "reuse_prompts": reuse, "models": {"video_generation": "test:video"}, **params}
    return SimpleNamespace(
        session=session,
        task=SimpleNamespace(result={"phase": "prompts"}),
        param=lambda key, default=None: payload.get(key, default),
    )


def test_batch_system_explicitly_requires_one_episode_response():
    assert "整集批量模式" in BATCH_CLIP_SYSTEM
    assert "一次返回整集所有片段" in BATCH_CLIP_SYSTEM
    assert "不遗漏" in BATCH_CLIP_SYSTEM


def test_marked_script_preserves_h3_groups_and_ignores_inline_asset_mentions():
    group = "\n".join(
        f"镜头{i}（{seconds}秒）：\n周雯：@何会计，请看这张单据。"
        for i, seconds in enumerate([4, 4, 4, 3], 1)
    )
    shots = comic._marked_script_shots(f"{group}\n@\n{group}", h3_groups=True)
    assert [shot["production_group"] for shot in shots] == [1] * 4 + [2] * 4
    assert sum(shot["duration"] for shot in shots[:4]) == 15
    assert shots[0]["body"] == "周雯：@何会计，请看这张单据。"
    # 11-23 起：整段剧本只够一组时允许短组（不足 15 秒也不拦截），只保留原镜头时长
    short = comic._marked_script_shots(group.replace("3秒", "2秒"), h3_groups=True)
    assert [shot["duration"] for shot in short] == [4, 4, 4, 2]


def test_speech_budget_counts_clean_dialogue_not_the_delivery_prefix():
    clip = _clip(1)
    member = _fragment(clip, 1)
    member.body = "沈砚：你袖口有檀香。"
    member.duration_sec = 3.0
    member.frame_prompt = ""
    member.video_prompt = ""
    prepared = comic._prepare_clip_prompt_update(
        SimpleNamespace(description=""), None, clip, [member], [],
        {"shots": [{
            "speech_timing": {"lead_in_sec": 0.3, "tail_sec": 0.3},
            "speech": [{
                "speaker": "沈砚",
                "text": "沈砚（低沉缓慢地说出这句话并直视对方）：你袖口有檀香。",
            }],
        }]},
    )
    shot = prepared["shots"][0]
    assert shot["speech"][0]["text"] == "你袖口有檀香。"
    assert "speech_timing_warning" not in shot
    assert shot["speech"][0]["end_sec"] < 3.0


def test_clean_dialogue_that_is_really_too_long_is_still_rejected():
    clip = _clip(1)
    member = _fragment(clip, 1)
    text = "这句台词确实很长，不能靠删除台词或者加速念完来绕过时长校验。"
    member.body = f"角色1：{text}"
    with pytest.raises(HandlerError, match="台词及停顿"):
        comic._prepare_clip_prompt_update(
            SimpleNamespace(description=""), None, clip, [member], [],
            {"shots": [{
                "speech_timing": {"lead_in_sec": 0.3, "tail_sec": 0.3},
                "speech": [{"speaker": "角色1", "text": text}],
            }]},
        )


@pytest.mark.asyncio
async def test_finished_prompt_task_keeps_its_verified_direction_plan(monkeypatch):
    clip = _clip(1)
    ctx = SimpleNamespace(
        session=_Session([[clip]]),
        task=SimpleNamespace(result={
            "done_ids": [clip.id],
            "episode_direction": {"fingerprint": "verified", "plan": {"shots": []}},
        }),
        param=lambda _key, default=None: default,
    )

    async def project(_ctx):
        return SimpleNamespace(id="p1")

    monkeypatch.setattr(comic, "_get_project", project)
    out = await comic.ComicGenerateClipPrompt()._run(ctx)
    assert out.result["episode_direction"] == ctx.task.result["episode_direction"]


def test_json_parser_accepts_bare_array_only_for_batch_call():
    payload = json.dumps(_batch(2)["clips"], ensure_ascii=False)

    parsed = comic._loads_json(payload, allow_list=True)

    assert [item["clip_index"] for item in parsed] == [1, 2]


def test_episode_batch_accepts_bare_clip_array():
    clips = [_clip(1), _clip(2)]
    found = comic._validate_episode_prompt_batch(
        _batch(2)["clips"], clips, {1: 1, 2: 1}
    )

    assert set(found) == {1, 2}


def test_episode_batch_accepts_nested_data_wrapper():
    clips = [_clip(1), _clip(2)]
    found = comic._validate_episode_prompt_batch(
        {"data": _batch(2)}, clips, {1: 1, 2: 1}
    )

    assert set(found) == {1, 2}


def test_episode_batch_infers_missing_clip_index_by_order():
    clips = [_clip(1), _clip(2)]
    payload = _batch(2)["clips"]
    for item in payload:
        item.pop("clip_index")

    found = comic._validate_episode_prompt_batch(payload, clips, {1: 1, 2: 1})

    assert set(found) == {1, 2}


def test_episode_batch_accepts_index_alias():
    clips = [_clip(1), _clip(2)]
    payload = _batch(2)["clips"]
    for item in payload:
        item["index"] = item.pop("clip_index")

    found = comic._validate_episode_prompt_batch(payload, clips, {1: 1, 2: 1})

    assert set(found) == {1, 2}


@pytest.mark.asyncio
async def test_auto_episode_reuses_complete_prompts_without_text_request(monkeypatch):
    clips = [_clip(1), _clip(2)]
    for clip in clips:
        clip.prompt = "existing"
    episode = SimpleNamespace(id="e1", project_id="p1")
    project = SimpleNamespace(id="p1")
    session = _Session([clips], get_value=episode)
    rewrite_calls = []

    async def fake_project(_ctx):
        return project

    async def fake_rewrite(*args):
        rewrite_calls.append(args)

    monkeypatch.setattr(comic, "_get_project", fake_project)
    monkeypatch.setattr(comic, "_rewrite_episode_prompts", fake_rewrite)

    out = await comic.ComicAutoEpisode()._run(_phase_ctx(session))

    assert rewrite_calls == []
    assert out.status == "requeued"
    assert out.stage == "复用已有提示词，开始出片"


@pytest.mark.asyncio
async def test_auto_episode_rewrites_one_clip_at_a_time(monkeypatch):
    clips = [_clip(1), _clip(2)]
    episode = SimpleNamespace(id="e1", project_id="p1")
    project = SimpleNamespace(id="p1")
    session = _Session([clips, clips, clips, clips], get_value=episode)
    rewrite_calls = []
    planning_calls = []

    async def fake_project(_ctx):
        return project

    async def fake_rewrite(_ctx, _project, _episode, targets):
        assert _ctx.task.result["episode_direction"]["plan"] == "shared-plan"
        rewrite_calls.append(list(targets))
        return len(targets)

    async def fake_plan(_ctx, _project, _episode, targets):
        planning_calls.append(list(targets))
        state = dict(_ctx.task.result)
        state["episode_direction"] = {"plan": "shared-plan"}
        _ctx.task.result = state

    monkeypatch.setattr(comic, "_get_project", fake_project)
    monkeypatch.setattr(comic, "_rewrite_episode_prompts", fake_rewrite)
    monkeypatch.setattr(comic, "_ensure_episode_direction", fake_plan)

    ctx = _phase_ctx(session, reuse=False)
    first = await comic.ComicAutoEpisode()._run(ctx)
    assert rewrite_calls == []
    assert first.status == "requeued"
    assert first.progress == 16
    assert "正在生成分镜提示词 1/2" in first.stage
    assert ctx.task.result["prompt_active_id"] == clips[0].id

    ctx.task.result = dict(ctx.task.result)
    second = await comic.ComicAutoEpisode()._run(ctx)
    assert rewrite_calls == [[clips[0]]]
    assert second.status == "requeued"
    assert second.progress == 28
    assert "分镜提示词 1/2 已完成" in second.stage
    assert ctx.task.result["prompt_done_ids"] == [clips[0].id]
    assert "prompt_active_id" not in ctx.task.result

    ctx.task.result = dict(ctx.task.result)
    third = await comic.ComicAutoEpisode()._run(ctx)
    assert rewrite_calls == [[clips[0]]]
    assert third.status == "requeued"
    assert third.progress == 28
    assert "正在生成分镜提示词 2/2" in third.stage
    assert ctx.task.result["prompt_active_id"] == clips[1].id

    ctx.task.result = dict(ctx.task.result)
    fourth = await comic.ComicAutoEpisode()._run(ctx)
    assert rewrite_calls == [[clips[0]], [clips[1]]]
    assert fourth.status == "requeued"
    assert fourth.progress == 40
    assert fourth.stage == "2 个分镜提示词已生成，开始出片"
    assert ctx.task.result["phase"] == "render"
    assert planning_calls == [["c1", "c2"]] * 2


@pytest.mark.asyncio
async def test_auto_episode_retries_transient_prompt_failure_and_continues_after_validation_error(monkeypatch):
    clips = [_clip(1), _clip(2)]
    session = _Session([clips] * 6, get_value=SimpleNamespace(id="e1", project_id="p1"))
    calls = []

    async def project(_ctx):
        return SimpleNamespace(id="p1")

    async def plan(*args):
        pass

    async def rewrite(_ctx, _project, _episode, targets):
        calls.append(targets[0].id)
        if len(calls) == 1:
            raise comic.ArkError("text upstream timeout", status_code=524)
        if targets[0].id == "c1":
            raise comic.EpisodePromptValidationError("持物连续性未通过")

    monkeypatch.setattr(comic, "_get_project", project)
    monkeypatch.setattr(comic, "_ensure_episode_direction", plan)
    monkeypatch.setattr(comic, "_rewrite_episode_prompts", rewrite)
    ctx = _phase_ctx(session, reuse=False)
    ctx.task.progress = 16
    handler = comic.ComicAutoEpisode()
    await handler.run(ctx)
    retry = await handler.run(ctx)
    assert retry.retry_after_sec == 10
    assert ctx.task.result["prompt_active_id"] == "c1"
    for _ in range(4):
        out = await handler.run(ctx)
        assert out.status == "requeued"

    assert calls == ["c1", "c1", "c2"]
    assert ctx.task.result["phase"] == "render"
    assert ctx.task.result["prompt_failures"] == {"c1": "持物连续性未通过"}
    assert "1 个分镜待修正" in out.stage


@pytest.mark.asyncio
async def test_auto_episode_from_clip_only_prepares_prompts_from_start(monkeypatch):
    clips = [_clip(index) for index in range(1, 7)]
    episode = SimpleNamespace(id="e1", project_id="p1")
    project = SimpleNamespace(id="p1")
    session = _Session([clips], get_value=episode)

    async def fake_project(_ctx):
        return project

    async def fake_plan(_ctx, _project, _episode, targets):
        assert targets == ["c5", "c6"]

    monkeypatch.setattr(comic, "_get_project", fake_project)
    monkeypatch.setattr(comic, "_ensure_episode_direction", fake_plan)

    ctx = _phase_ctx(session, reuse=False, start_clip_index=5)
    ctx.task.result["range_prepared"] = True
    out = await comic.ComicAutoEpisode()._run(ctx)

    assert out.status == "requeued"
    assert "正在生成分镜提示词 1/2" in out.stage
    assert ctx.task.result["prompt_active_id"] == clips[4].id


@pytest.mark.asyncio
async def test_reuse_mode_keeps_original_targets_as_prompts_become_ready(monkeypatch):
    clips = [_clip(1), _clip(2)]
    episode = SimpleNamespace(id="e1", project_id="p1")
    session = _Session([clips] * 4, get_value=episode)
    planned = []
    scheduled = []

    async def schedule(_self, _ctx, *, waiting_for_prompts):
        scheduled.append(waiting_for_prompts)

    async def fake_project(_ctx):
        return SimpleNamespace(id="p1")

    async def fake_plan(_ctx, _project, _episode, targets):
        planned.append(list(targets))

    async def fake_rewrite(_ctx, _project, _episode, targets):
        targets[0].prompt = "newly ready prompt"

    monkeypatch.setattr(comic, "_get_project", fake_project)
    monkeypatch.setattr(comic, "_ensure_episode_direction", fake_plan)
    monkeypatch.setattr(comic, "_rewrite_episode_prompts", fake_rewrite)
    monkeypatch.setattr(comic.ComicRenderEpisode, "_schedule_videos", schedule)
    ctx = _phase_ctx(session, reuse=True)
    for _ in range(4):
        await comic.ComicAutoEpisode()._run(ctx)
    assert scheduled == [{"c2"}]
    assert planned == [["c1", "c2"]] * 2


@pytest.mark.asyncio
async def test_auto_group_accepts_more_than_24_shots(monkeypatch):
    rows = [
        SimpleNamespace(
            index=index,
            clip_index=0,
            clip_id=None,
            duration_sec=4.0,
            continuity_key="",
            kind="对白",
            video_prompt="",
            prompt="",
            status="pending",
        )
        for index in range(1, 28)
    ]
    session = _Session([rows])
    synced = []

    async def fake_sync(_session, episode):
        synced.append(episode.id)

    from app.api import projects

    monkeypatch.setattr(projects, "_sync_episode_clips", fake_sync)

    made = await comic.auto_group_episode_clips(
        session, SimpleNamespace(id="e1")
    )

    assert made == 27
    assert [row.clip_index for row in rows] == list(range(1, 28))
    assert synced == ["e1"]


@pytest.mark.asyncio
async def test_episode_prompts_use_one_model_call_and_apply_every_clip(monkeypatch):
    clips = [_clip(1), _clip(2)]
    fragments = [_fragment(clips[0], 1), _fragment(clips[1], 1)]
    session = _Session([fragments, [], []])
    project = SimpleNamespace(
        id="p1",
        type="短剧",
        prod_style="3d",
        shot_tier=10,
        description="",
        config_json={},
    )
    episode = SimpleNamespace(
        id="e1",
        synopsis="",
        script_text="",
        index=1,
        title="第一集",
    )
    calls = []
    applied = []

    async def fake_ark_chat(*_args, **kwargs):
        assert session.flushes == 0
        assert [clip.status for clip in clips] == ["pending", "pending"]
        calls.append(kwargs["messages"])
        return TextResult(json.dumps(_batch(2), ensure_ascii=False))

    async def fake_pick_model(*_args, **_kwargs):
        return SimpleNamespace(provider_key="test", upstream_model="test-model")

    async def fake_resolve(*_args, **kwargs):
        assert "整集批量模式" not in kwargs["base"]
        return "CUSTOM TEMPLATE"

    def fake_prepare(_project, _episode, clip, *_args, **_kwargs):
        return {
            "title": clip.title,
            "shots": [{"shot_number": 1}],
            "base_settings": {},
            "atmosphere_and_image_quality": {},
            "referenced_asset_ids": [],
            "duration_sec": 3.0,
            "prompt": f"prompt-{clip.index}",
        }

    async def fake_apply(_session, clip, _members, prepared):
        applied.append((clip.index, prepared["prompt"]))
        clip.status = "ready"
        return True

    monkeypatch.setattr(comic, "ark_chat", fake_ark_chat)
    monkeypatch.setattr(comic, "get_ark_client", lambda _key: object())
    monkeypatch.setattr(comic, "pick_model", fake_pick_model)
    monkeypatch.setattr(comic, "resolve_system_prompt", fake_resolve)
    monkeypatch.setattr(comic, "_prepare_clip_prompt_update", fake_prepare)
    monkeypatch.setattr(comic, "_apply_clip_prompt_update", fake_apply)

    rewritten = await comic._rewrite_episode_prompts(
        _ctx(session), project, episode, clips
    )

    assert rewritten == 2
    assert len(calls) == 1
    assert calls[0][0]["content"].startswith("CUSTOM TEMPLATE")
    assert "整集批量模式" in calls[0][0]["content"]
    assert "## 片段 1" in calls[0][1]["content"]
    assert "## 片段 2" in calls[0][1]["content"]
    assert applied == [(1, "prompt-1"), (2, "prompt-2")]
    assert [clip.status for clip in clips] == ["ready", "ready"]


@pytest.mark.asyncio
async def test_missing_clip_rejects_entire_batch_without_writeback(monkeypatch):
    clips = [_clip(1), _clip(2)]
    fragments = [_fragment(clips[0], 1), _fragment(clips[1], 1)]
    session = _Session([fragments, [], []])
    project = SimpleNamespace(
        id="p1",
        type="短剧",
        prod_style="3d",
        shot_tier=10,
        description="",
        config_json={},
    )
    episode = SimpleNamespace(
        id="e1",
        synopsis="",
        script_text="",
        index=1,
        title="第一集",
    )
    applied = []

    async def fake_ark_chat(*_args, **_kwargs):
        return TextResult(json.dumps(_batch(2, include=1), ensure_ascii=False))

    async def fake_pick_model(*_args, **_kwargs):
        return SimpleNamespace(provider_key="test", upstream_model="test-model")

    async def fake_resolve(*_args, **kwargs):
        return kwargs["base"]

    async def fake_apply(*args, **kwargs):
        applied.append((args, kwargs))

    monkeypatch.setattr(comic, "ark_chat", fake_ark_chat)
    monkeypatch.setattr(comic, "get_ark_client", lambda _key: object())
    monkeypatch.setattr(comic, "pick_model", fake_pick_model)
    monkeypatch.setattr(comic, "resolve_system_prompt", fake_resolve)
    monkeypatch.setattr(comic, "_apply_clip_prompt_update", fake_apply)

    with pytest.raises(HandlerError, match="缺少片段：2"):
        await comic._rewrite_episode_prompts(
            _ctx(session), project, episode, clips
        )

    assert applied == []
    assert [clip.status for clip in clips] == ["pending", "pending"]


@pytest.mark.asyncio
async def test_malformed_episode_batch_retries_once_as_complete_batch(monkeypatch):
    clips = [_clip(1), _clip(2)]
    fragments = [_fragment(clips[0], 1), _fragment(clips[1], 1)]
    session = _Session([fragments, [], []])
    project = SimpleNamespace(
        id="p1",
        type="短剧",
        prod_style="3d",
        shot_tier=10,
        description="",
        config_json={},
    )
    episode = SimpleNamespace(
        id="e1",
        synopsis="",
        script_text="",
        index=1,
        title="第一集",
    )
    responses = iter(
        [
            TextResult('{"data":{"shots":[]}}'),
            TextResult(json.dumps(_batch(2), ensure_ascii=False)),
        ]
    )
    calls = []
    applied = []

    async def fake_ark_chat(*_args, **kwargs):
        assert session.flushes == 0
        assert [clip.status for clip in clips] == ["pending", "pending"]
        calls.append(kwargs["messages"])
        return next(responses)

    async def fake_pick_model(*_args, **_kwargs):
        return SimpleNamespace(provider_key="test", upstream_model="test-model")

    async def fake_resolve(*_args, **kwargs):
        return kwargs["base"]

    def fake_prepare(_project, _episode, clip, *_args, **_kwargs):
        return {
            "title": clip.title,
            "shots": [{"shot_number": 1}],
            "base_settings": {},
            "atmosphere_and_image_quality": {},
            "referenced_asset_ids": [],
            "duration_sec": 3.0,
            "prompt": f"prompt-{clip.index}",
        }

    async def fake_apply(_session, clip, _members, prepared):
        applied.append((clip.index, prepared["prompt"]))
        clip.status = "ready"

    monkeypatch.setattr(comic, "ark_chat", fake_ark_chat)
    monkeypatch.setattr(comic, "get_ark_client", lambda _key: object())
    monkeypatch.setattr(comic, "pick_model", fake_pick_model)
    monkeypatch.setattr(comic, "resolve_system_prompt", fake_resolve)
    monkeypatch.setattr(comic, "_prepare_clip_prompt_update", fake_prepare)
    monkeypatch.setattr(comic, "_apply_clip_prompt_update", fake_apply)

    rewritten = await comic._rewrite_episode_prompts(
        _ctx(session), project, episode, clips
    )

    assert rewritten == 2
    assert len(calls) == 2
    assert "全部 2 个片段" in calls[1][-1]["content"]
    assert "片段1=1、片段2=1" in calls[1][-1]["content"]
    assert applied == [(1, "prompt-1"), (2, "prompt-2")]
    assert [clip.status for clip in clips] == ["ready", "ready"]


@pytest.mark.asyncio
async def test_malformed_retry_writes_nothing_and_restores_status(monkeypatch):
    clips = [_clip(1), _clip(2)]
    fragments = [_fragment(clips[0], 1), _fragment(clips[1], 1)]
    session = _Session([fragments, [], []])
    project = SimpleNamespace(
        id="p1",
        type="短剧",
        prod_style="3d",
        shot_tier=10,
        description="",
        config_json={},
    )
    episode = SimpleNamespace(
        id="e1",
        synopsis="",
        script_text="",
        index=1,
        title="第一集",
    )
    calls = []
    applied = []

    async def fake_ark_chat(*_args, **kwargs):
        calls.append(kwargs["messages"])
        return TextResult("这不是 JSON")

    async def fake_pick_model(*_args, **_kwargs):
        return SimpleNamespace(provider_key="test", upstream_model="test-model")

    async def fake_resolve(*_args, **kwargs):
        return kwargs["base"]

    async def fake_apply(*args, **kwargs):
        applied.append((args, kwargs))

    monkeypatch.setattr(comic, "ark_chat", fake_ark_chat)
    monkeypatch.setattr(comic, "get_ark_client", lambda _key: object())
    monkeypatch.setattr(comic, "pick_model", fake_pick_model)
    monkeypatch.setattr(comic, "resolve_system_prompt", fake_resolve)
    monkeypatch.setattr(comic, "_apply_clip_prompt_update", fake_apply)

    with pytest.raises(HandlerError, match="连续两次校验失败"):
        await comic._rewrite_episode_prompts(
            _ctx(session), project, episode, clips
        )

    assert len(calls) == 2
    assert applied == []
    assert [clip.status for clip in clips] == ["pending", "pending"]


@pytest.mark.asyncio
@pytest.mark.parametrize("repaired", [True, False])
@pytest.mark.parametrize("gap", [False, True])
async def test_continuity_failure_retries_before_any_clip_is_written(monkeypatch, repaired, gap):
    count = 3 if gap else 2
    clips = [_clip(index) for index in range(1, count + 1)]
    session = _Session([[_fragment(clip, 1) for clip in clips], [], []])
    project = SimpleNamespace(
        id="p1", type="短剧", prod_style="3d", shot_tier=10,
        description="", config_json={},
    )
    episode = SimpleNamespace(id="e1", synopsis="", script_text="")
    calls, applied = [], []

    async def chat(*_args, **kwargs):
        calls.append(kwargs["messages"])
        data = _batch(count)
        data["clips"][-1]["shots"][0]["start_state"] = {
            "characters": [{
                "character_name": "沈砚",
                "left_hand": "空手" if repaired and len(calls) == 2 else "铁链",
            }],
        }
        return TextResult(json.dumps(data, ensure_ascii=False))

    async def pick(*_args, **_kwargs):
        return SimpleNamespace(provider_key="test", upstream_model="test-model")

    async def resolve(*_args, **kwargs):
        return kwargs["base"]

    def prepare(_project, _episode, clip, _members, _assets, data, previous):
        from app.services.clip_prompt import continuity_issues

        issues = continuity_issues(data["shots"], previous)
        if issues:
            raise HandlerError("分镜连戏校验未过：" + "；".join(issues))
        return {"shots": [{"end_state": {
            "characters": [{
                "character_name": "裴执" if gap and clip.index == 2 else "沈砚",
                "left_hand": "空手",
            }],
        }}]}

    async def apply(_session, clip, *_args):
        applied.append(clip.id)

    monkeypatch.setattr(comic, "ark_chat", chat)
    monkeypatch.setattr(comic, "get_ark_client", lambda _key: object())
    monkeypatch.setattr(comic, "pick_model", pick)
    monkeypatch.setattr(comic, "resolve_system_prompt", resolve)
    monkeypatch.setattr(comic, "_prepare_clip_prompt_update", prepare)
    monkeypatch.setattr(comic, "_apply_clip_prompt_update", apply)

    if repaired:
        assert await comic._rewrite_episode_prompts(_ctx(session), project, episode, clips) == count
        assert applied == [clip.id for clip in clips]
    else:
        with pytest.raises(HandlerError, match="连续两次校验失败"):
            await comic._rewrite_episode_prompts(_ctx(session), project, episode, clips)
        assert applied == []
        assert session.flushes == 0
    assert len(calls) == 2
    assert calls[1][-2]["role"] == "assistant"
    assert "铁链" in calls[1][-2]["content"]
    assert "左手持物" in calls[1][-1]["content"]
    assert "start_state" in calls[1][-1]["content"]
