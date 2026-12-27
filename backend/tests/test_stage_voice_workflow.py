import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
import pytest_asyncio
from fastapi import HTTPException
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.api import projects as api
from app.models import Project, ProjectAsset, ProjectClip, ProjectEpisode, ProjectFragment
from app.services import model_catalog
from app.services.tasks.handlers import comic


OWNER = SimpleNamespace(id="owner")
PLANS = [
    {"id": "young", "label": "幼年", "from_episode": 1, "look_id": "current", "voice_key": "child"},
    {"id": "older", "label": "少年", "from_episode": 2, "look_id": "current", "voice_key": "male_young"},
]


@pytest_asyncio.fixture
async def sessions(tmp_path):
    engine = create_async_engine(f"sqlite+aiosqlite:///{tmp_path / 'project.db'}")
    factory = async_sessionmaker(engine, expire_on_commit=False)
    try:
        async with engine.begin() as conn:
            for model in (Project, ProjectAsset, ProjectClip, ProjectEpisode, ProjectFragment):
                await conn.run_sync(model.__table__.create)
        async with factory.begin() as db:
            db.add(Project(id="p", user_id=OWNER.id))
            db.add(ProjectAsset(id="lu", project_id="p", kind="character", name="陆云",
                                image_url="/old.png", voice_key="child"))
            for i in (1, 2):
                db.add(ProjectEpisode(id=f"e{i}", project_id="p", index=i))
                db.add(ProjectClip(id=f"c{i}", project_id="p", episode_id=f"e{i}", index=1,
                                   referenced_asset_ids=["lu"], video_url=f"/v{i}.mp4", video_status="ready"))
        yield factory
    finally:
        await engine.dispose()


@pytest.mark.asyncio
async def test_h3_heading_stops_at_a_new_setting_or_time_even_without_full_heading(sessions):
    async with sessions.begin() as db:
        clip = await db.get(ProjectClip, "c1")
        first = ProjectFragment(index=3, body="他放下车票。")
        old = "1-1 土屋堂屋｜夜｜内"
        middle = ProjectFragment(id="m", project_id="p", episode_id="e1", index=2,
                                 body="陆云：明天去车站。")
        db.add_all([ProjectFragment(id="start", project_id="p", episode_id="e1", index=1, body=old), middle])
        await db.flush()
        assert await comic._scene_heading_for(db, clip, [first]) == old
        for body in ("场景：火车车厢", "【场景】站台\n行人匆匆。", "△ 翌日，火车进站。", "时段：清晨", "EXT. STATION"):
            middle.body = body
            await db.flush()
            assert await comic._scene_heading_for(db, clip, [first]) == "", body
        middle.body = "陆云（心声）：三天后才能回来。"
        await db.flush()
        assert await comic._scene_heading_for(db, clip, [first]) == old
        clip.shots = [{"scene_name": "火车硬座车厢"}]
        assert await comic._scene_heading_for(db, clip, [first]) == ""
        clip.shots = [{"scene_name": "土屋堂屋", "scene_time": "夜"}]
        assert await comic._scene_heading_for(db, clip, [first]) == old
        clip.shots = [{"scene_name": "土屋堂屋", "scene_time": "日"}]
        assert await comic._scene_heading_for(db, clip, [first]) == ""


@pytest.mark.asyncio
async def test_shared_legacy_portrait_keeps_episode_voice_after_reopen(sessions, monkeypatch):
    async with sessions.begin() as db:
        out = await api.put_asset_look_plans("p", "lu", api.LookPlansIn(plans=PLANS), OWNER, db)
        look = out["asset"]["looks"][0]["id"]
        assert look != "current"
        assert [p["look_id"] for p in out["asset"]["look_plans"]] == [look, look]
        assert (await db.get(ProjectClip, "c1")).video_status == "ready"
        c2 = await db.get(ProjectClip, "c2")
        assert c2.video_status == "stale" and c2.video_url == "/v2.mp4"

    async with sessions.begin() as db:
        out = await api.set_clip_looks("p", "e2", api.ClipLookIn(
            asset_id="lu", look_id=look, clip_ids=["c2"]), OWNER, db)
        assert out["changed"] == []

    async with sessions() as db:
        shot = {"speech": [{"speaker": "陆云", "text": "我回来了", "start_sec": 0, "end_sec": 2}]}
        monkeypatch.setattr(comic.storage, "public_voice_sample_url", lambda path: path.name)
        for i, sample in [(1, "child.mp3"), (2, "male_young.mp3")]:
            clip = await db.get(ProjectClip, f"c{i}")
            assert await comic._clip_audio_refs(db, clip, [], shot=shot, public_samples=True) == [("陆云", sample)]


@pytest.mark.asyncio
async def test_single_speaker_voice_is_local_to_edited_shots_and_respects_asset(sessions, monkeypatch):
    monkeypatch.setattr(comic.storage, "public_voice_sample_url", lambda path: path.name)
    async with sessions.begin() as db:
        clip = await db.get(ProjectClip, "c1")
        asset = await db.get(ProjectAsset, "lu")
        member = ProjectFragment(index=1, body="陆云（轻声）：我回来了。", prompt_edited=True,
                                 voice_key="male_deep", duration_sec=3)

        async def sample():
            return await comic._clip_audio_refs(db, clip, [member], public_samples=True)

        assert await sample() == [("陆云", "child.mp3")]
        asset.voice_key = None
        monkeypatch.setattr(comic, "_usable_voice", lambda _: "male_young")
        assert await sample() == [("陆云", "male_deep.mp3")]
        assert asset.voice_key is None
        member.voice_key = comic.DEFAULT_VOICE_KEY
        assert await sample() == [("陆云", "male_young.mp3")]
        member.voice_key = "male_deep"
        member.prompt_edited = False
        assert await sample() == [("陆云", "male_young.mp3")]


@pytest.mark.asyncio
async def test_episode_voice_check_reads_current_clips_once_and_isolates_bad_voice_plans(sessions, monkeypatch):
    resolve = AsyncMock(return_value=SimpleNamespace(provider_key="", display_name="本地 H3",
                        upstream_model="h3", capabilities={"prompt_profile": "h3"}))
    monkeypatch.setattr(model_catalog, "resolve", resolve)
    monkeypatch.setattr(comic, "_clip_episode_index", lambda *_: pytest.fail("整集已有集号"))
    monkeypatch.setattr(comic.storage, "voice_sample_data_url", lambda *_: pytest.fail("核对不应转码"))
    async with sessions.begin() as db:
        (await db.get(Project, "p")).config_json = {"episode_video_models": {"e2": "qa:h3"}}
        (await db.get(ProjectAsset, "lu")).look_plans = PLANS
        db.add(ProjectClip(id="old", project_id="p", episode_id="e2", index=9, is_current=False))
        for i in range(2, 15):
            db.add(ProjectClip(id=f"ep-{i}", project_id="p", episode_id="e2", index=i))
        for i, clip_id, body in [
            (1, "c2", "陆云（心声）：风大了。"),
            (2, "ep-2", "甲：快走！乙：不行！丙：停下！丁：等等！"),
            (3, "ep-3", "陆云：我还要等她回来。"),
            (4, "old", "陆云：旧稿。"),
        ]:
            db.add(ProjectFragment(id=f"line-{i}", project_id="p", episode_id="e2", index=i,
                                   clip_id=clip_id, shot_no=f"镜头 {i}", duration_sec=1, body=body))
    async with sessions.begin() as db:
        from sqlalchemy import event
        queries = []
        conn = await db.connection()
        event.listen(conn.sync_connection, "before_cursor_execute", lambda *args: queries.append(args[2]))
        result = await api.episode_voice_check("p", "e2", OWNER, db)
        resolve.assert_awaited_once_with(db, "qa:h3", scene="video_generation")
        assert len(queries) <= 5
        assert [c["index"] for c in result["clips"]] == list(range(1, 15))
        first, invalid, third = result["clips"][:3]
        assert first["id"] == "c2" and first["items"][0]["lines"][0]["kind"] == "inner"
        assert first["voices"][0]["voice_key"] == "male_young"
        assert "3" in invalid["error"] and not third["error"]
        assert third["items"][0]["speech_seconds"] > 2 and third["items"][0]["duration"] == 1
        assert not db.dirty and not db.new
        for user, episode in [(SimpleNamespace(id="stranger"), "e2"), (OWNER, "missing")]:
            with pytest.raises(HTTPException) as denied:
                await api.episode_voice_check("p", episode, user, db)
            assert denied.value.status_code == 404


@pytest.mark.asyncio
async def test_voice_check_uses_the_same_roles_order_and_samples_as_submission(sessions, monkeypatch):
    resolve = AsyncMock(return_value=SimpleNamespace(provider_key="", display_name="本地 H3",
                        upstream_model="h3", capabilities={"prompt_profile": "h3"}))
    monkeypatch.setattr(model_catalog, "resolve", resolve)
    monkeypatch.setattr(comic.storage, "voice_sample_data_url", lambda *_: pytest.fail("核对不应转码"))
    monkeypatch.setattr(comic.storage, "public_voice_sample_url", lambda path: path.name)
    async with sessions.begin() as db:
        project = await db.get(Project, "p")
        project.config_json = {"video_model": "qa:other", "episode_video_models": {"e2": "qa:h3"}}
        (await db.get(ProjectAsset, "lu")).look_plans = PLANS
        db.add(ProjectAsset(id="lin", project_id="p", kind="character", name="小林", voice_key="female_bright"))
        db.add(ProjectAsset(id="other", project_id="p", kind="character", name="林", voice_key="male_deep"))
        f = ProjectFragment(id="s1", project_id="p", episode_id="e2", index=3, clip_id="c2", duration_sec=3,
                            shot_no="镜头 3", body="陆云（心声）：她还在等我。小林：走吧！\n列车广播：前方到站。")
        db.add(f)
        await db.flush()
        out = await api.clip_voice_check("p", "c2", OWNER, db)
        resolve.assert_awaited_once_with(db, "qa:h3", scene="video_generation")
        # 与画布核对一致，短句不把标点计为朗读字数。
        assert out["items"][0]["speech_seconds"] == 3.2
        assert [(row["speaker"], row["kind"]) for row in out["items"][0]["lines"]] == [
            ("陆云", "inner"), ("小林", "dialogue"), ("列车广播", "broadcast")]
        refs = await comic._clip_audio_refs(db, await db.get(ProjectClip, "c2"), [f],
                                            public_samples=True, include_narrator=True)
        assert [r["speaker"] for r in out["voices"]] == [who for who, _ in refs] == ["小林", "陆云", "旁白"]
        assert [r["asset_id"] for r in out["voices"]] == ["lin", "lu", None]
        assert out["voices"][1]["voice_key"] == "male_young"
        assert not db.dirty and not db.new
        with pytest.raises(HTTPException) as denied:
            await api.clip_voice_check("p", "c2", SimpleNamespace(id="stranger"), db)
        assert denied.value.status_code == 404


@pytest.mark.asyncio
async def test_official_write_keeps_scene_order_and_excludes_remote_people_and_outdated_art(sessions, monkeypatch):
    from app.services.tasks.context import TaskContext

    draft = ("Scene: Rain outside\nCharacters: @陆云, @小林\nintegrated_multimodal_description:\n"
             "[Shot 1] @陆云 waits at @候车亭·日. @小林 (S1), offscreen: <d>[Chinese]我到了。</d>\n"
             "[Shot 2] @陆云 turns.")
    chat = AsyncMock(return_value=SimpleNamespace(text=draft))
    monkeypatch.setattr(comic, "pick_model", AsyncMock(return_value=SimpleNamespace(provider_key="", upstream_model="mock")))
    monkeypatch.setattr(comic, "get_ark_client", lambda key: None)
    monkeypatch.setattr(comic, "ark_chat", chat)
    async with sessions() as db:
        project = await db.get(Project, "p")
        clip = await db.get(ProjectClip, "c1")
        assets = [await db.get(ProjectAsset, "lu"), ProjectAsset(id="lin", project_id="p", kind="character", name="小林")]
        for key, name in [("room", "车站大厅"), ("day", "候车亭·日"), ("night", "候车亭·夜")]:
            assets.append(ProjectAsset(id=key, project_id="p", kind="scene", name=name, description=name + "的陈设"))
        db.add_all(assets[1:])
        await db.flush()
        original = "时段：夜\n△ @候车亭·日，陆云看手机。\n小林（电话音）：我到了。"
        members = [ProjectFragment(index=1, duration_sec=4, body=original),
                   ProjectFragment(index=2, duration_sec=4, body="场景：车站大厅\n陆云转身。")]
        ctx = TaskContext(db, SimpleNamespace(payload={}, result={}, user_id=OWNER.id), OWNER)
        workflow = SimpleNamespace(workflow_json={}, field_map={})
        await comic._generate_official_h3_impl(ctx, project, clip, members, assets, workflow)
        assert members[0].body == original
        assert clip.prompt.startswith("Scene:@候车亭·夜") and "Characters: @陆云\n" in clip.prompt
        assert "候车亭·日" not in clip.prompt and "<d>[Chinese]我到了。</d>" in clip.prompt
        assert "lin" not in clip.referenced_asset_ids and "day" not in clip.referenced_asset_ids
        user = chat.await_args.kwargs["messages"][1]["content"]
        assert "候车亭·夜" in user and "候车亭·日" not in user
        assert "陆云看手机" in user and "我到了。" in user


@pytest.mark.asyncio
@pytest.mark.parametrize("place", ["火车硬座车厢", "新建的小站"])
async def test_official_card_omits_stale_setting_but_keeps_action_and_the_saved_draft(sessions, monkeypatch, place):
    from app.services.tasks.context import TaskContext

    calls = []

    async def chat(_client, *, messages, **kwargs):
        calls.append(messages[1]["content"])
        return SimpleNamespace(text=f"Scene：{place}\nCharacters：@陆云\nintegrated_multimodal_description:\n"
                                    "[Shot 1] Exactly one person is visible: @陆云. He turns.")

    monkeypatch.setattr(comic, "pick_model", AsyncMock(return_value=SimpleNamespace(provider_key="", upstream_model="mock")))
    monkeypatch.setattr(comic, "get_ark_client", lambda key: None)
    monkeypatch.setattr(comic, "ark_chat", chat)
    async with sessions() as db:
        project = await db.get(Project, "p")
        clip = await db.get(ProjectClip, "c1")
        assets = [await db.get(ProjectAsset, "lu")]
        for key, name in [("room", "土屋堂屋"), ("train", "火车硬座车厢")]:
            assets.append(ProjectAsset(id=key, project_id="p", kind="scene", name=name, description=name + "的陈设"))
        db.add_all(assets[1:])
        await db.flush()
        frame, video = "场景：土屋堂屋，半身构图。\n时段：深夜", "【场景】土屋堂屋，镜头推近。\n场景时间：深夜"
        member = ProjectFragment(index=1, duration_sec=4, body=f"场景：{place}\n时段：清晨\n陆云转身。",
                                 frame_prompt=frame, video_prompt=video)
        ctx = TaskContext(db, SimpleNamespace(payload={}, result={}, user_id=OWNER.id), OWNER)
        workflow = SimpleNamespace(workflow_json={}, field_map={})
        await comic._generate_official_h3_impl(ctx, project, clip, [member], assets, workflow)
        assert calls and (member.frame_prompt, member.video_prompt) == (frame, video)
        for user in calls:
            assert "土屋堂屋" not in user and "深夜" not in user
            assert all(word in user for word in (place, "清晨", "半身构图", "镜头推近"))
            assert ("火车硬座车厢的陈设" in user) == (place == "火车硬座车厢")


@pytest.mark.asyncio
@pytest.mark.parametrize("instruction", ["00:01.72 口型 · 只有叶青开口，其他人闭口反应。", ""])
async def test_official_h3_honors_adjustments_outside_dialogue_in_both_draft_and_repair(sessions, monkeypatch, instruction):
    from app.services.tasks.context import TaskContext

    calls = []

    async def chat(_client, *, messages, **kwargs):
        calls.append(messages[1]["content"])
        return SimpleNamespace(text="Scene：空镜\nCharacters：@陆云\nintegrated_multimodal_description:\n"
                                    "[Shot 1] Exactly one person is visible: @陆云. He sits still.")

    monkeypatch.setattr(comic, "pick_model", AsyncMock(return_value=SimpleNamespace(provider_key="", upstream_model="mock")))
    monkeypatch.setattr(comic, "get_ark_client", lambda key: None)
    monkeypatch.setattr(comic, "ark_chat", chat)
    async with sessions() as db:
        project = await db.get(Project, "p")
        clip = await db.get(ProjectClip, "c1")
        actor = await db.get(ProjectAsset, "lu")
        member = ProjectFragment(index=1, duration_sec=4, body="陆云（心声）：他还在等我。")
        ctx = TaskContext(db, SimpleNamespace(payload={"instruction": instruction}, result={}, user_id=OWNER.id), OWNER)
        workflow = SimpleNamespace(workflow_json={}, field_map={})
        await comic._generate_official_h3_impl(ctx, project, clip, [member], [actor], workflow)
        assert len(calls) == 2
        for user in calls:
            assert user.count("他还在等我。") == 1
            if instruction:
                assert user.count(instruction) == 1
                assert user.index(instruction) > user.index("【当前剧本分镜结束】")
                assert instruction not in clip.prompt
            else:
                assert "本片段调整要求" not in user


@pytest.mark.asyncio
async def test_lightweight_shot_resolves_only_registered_long_names_even_when_speech_fields_are_missing(sessions, monkeypatch):
    monkeypatch.setattr(model_catalog, "resolve", AsyncMock(return_value=SimpleNamespace(
        provider_key="", display_name="本地 H3", upstream_model="h3", capabilities={"prompt_profile": "h3"})))
    monkeypatch.setattr(comic.storage, "public_voice_sample_url", lambda path: path.name)
    async with sessions.begin() as db:
        project = await db.get(Project, "p")
        project.config_json = {"video_model": "qa:h3"}
        db.add(ProjectAsset(id="mary", project_id="p", kind="character", name="Mary Jane",
                            image_url="/mary.jpg", aliases=["玛丽·简·李斯特"], voice_key="female_bright"))
        clip = await db.get(ProjectClip, "c1")
        clip.referenced_asset_ids = ["mary"]
        f = ProjectFragment(id="s1", project_id="p", episode_id="e1", index=1, clip_id="c1", duration_sec=3,
                            body="车厢天花板材质：木质\n玛丽·简·李斯特（内心）：他没认出我。\nMary Jane：好")
        db.add(f)
        await db.flush()
        review = await api.clip_voice_check("p", "c1", OWNER, db)
        assert [line["kind"] for line in review["items"][0]["lines"]] == ["inner", "dialogue"]
        assert [voice["asset_id"] for voice in review["voices"]] == ["mary"]
        refs = await comic._clip_audio_refs(db, clip, [f], public_samples=True, include_narrator=True, bind_to_assets=True)
        assert refs == [("Mary Jane", "female_bright.mp3")]
        draft = ("Scene：车厢\nCharacters：@Mary Jane\nintegrated_multimodal_description:\n"
                 "[Shot 1] Exactly one person is visible: @Mary Jane. "
                 "@Mary Jane (S1) is the ACTIVE SPEAKER: <d>[Chinese]他没认出我。</d> "
                 "She replies: <d>[Chinese]好</d>")
        final = await comic._official_submit_text(db, clip, draft, project=project, limit=3, offset=0,
                                                  members=[f], audio_refs=refs)
        from app.services import h3_official as h3
        final = h3.pin_speaking_turns(h3.bind_voice_references(final, refs), refs)
        assert "Internal voice-over" in final and "<Picture 1> During this line" not in final
        assert "Only <Picture 1> speaks and lip-syncs using <Audio 1> for this line" in final
        assert final.count("他没认出我。") == final.count("<d>[Chinese]好</d>") == 1


@pytest.mark.asyncio
async def test_registered_aliases_share_one_slot_in_review_and_final_speech(sessions, monkeypatch):
    monkeypatch.setattr(model_catalog, "resolve", AsyncMock(return_value=SimpleNamespace(
        provider_key="", display_name="本地 H3", upstream_model="h3", capabilities={"prompt_profile": "h3"})))
    monkeypatch.setattr(comic.storage, "public_voice_sample_url", lambda path: path.name)
    async with sessions.begin() as db:
        project = await db.get(Project, "p")
        project.config_json = {"video_model": "qa:h3"}
        (await db.get(ProjectAsset, "lu")).aliases = ["小陆", "阿云", "云哥"]
        clip = await db.get(ProjectClip, "c1")
        f = ProjectFragment(id="f", project_id="p", episode_id="e1", index=1, clip_id="c1", duration_sec=6,
                            body="小陆：走。\n陆云：快点！\n阿云：车来了。\n云哥（心声）：晚了。")
        db.add(f)
        await db.flush()
        review = await api.clip_voice_check("p", "c1", OWNER, db)
        assert not review["error"]
        assert len(review["voices"]) == 1
        assert set(review["voices"][0]["aliases"]) == {"小陆", "阿云", "云哥"}
        assert review["items"][0]["lines"][0]["speaker"] == "小陆"
        refs = await comic._clip_audio_refs(db, clip, [f], public_samples=True, include_narrator=True)
        assert refs == [("陆云", "child.mp3")]
        only_alias = ProjectFragment(index=1, duration_sec=3, body="云哥（心声）：晚了。")
        refs = await comic._clip_audio_refs(db, clip, [only_alias], public_samples=True, include_narrator=True,
                                            bind_to_assets=True)
        assert refs == [("陆云", "child.mp3")]
        draft = ("Scene：车站\nCharacters：@陆云\nintegrated_multimodal_description:\n"
                 "[Shot 1] Exactly one person is visible: @陆云. "
                 "@陆云 (S1) is the ACTIVE SPEAKER: <d>[Chinese]晚了。</d>")
        final = await comic._official_submit_text(db, clip, draft, project=project, limit=3, offset=0,
                                                  members=[only_alias], audio_refs=refs)
        assert "Internal voice-over (S1), audio only using <Audio 1>" in final
        assert "ACTIVE SPEAKER" not in final


@pytest.mark.asyncio
async def test_ambiguous_voice_alias_is_rejected_but_formal_name_has_precedence(sessions, monkeypatch):
    monkeypatch.setattr(comic.storage, "public_voice_sample_url", lambda path: path.name)
    async with sessions.begin() as db:
        (await db.get(ProjectAsset, "lu")).aliases = ["小陆", "陆青"]
        db.add(ProjectAsset(id="qing", project_id="p", kind="character", name="陆青", aliases=["小陆"],
                            voice_key="male_young"))
        clip = await db.get(ProjectClip, "c1")
        member = ProjectFragment(index=1, duration_sec=3, body="小陆：我回来了。")
        with pytest.raises(comic.HandlerError, match="小陆.*多个角色"):
            await comic._clip_audio_refs(db, clip, [member], public_samples=True)
        member.body = "陆青：我回来了。"
        refs = await comic._clip_audio_refs(db, clip, [member], public_samples=True)
        assert refs == [("陆青", "male_young.mp3")]


@pytest.mark.asyncio
async def test_voice_plan_respects_bracketed_inner_speech_without_a_colon(sessions):
    async with sessions.begin() as db:
        clip = await db.get(ProjectClip, "c1")
        for body in ("【陆云·心声】快到站了。", "[陆云OS]快到站了。"):
            member = ProjectFragment(index=1, duration_sec=3, body=body)
            refs = await comic._clip_voice_plan(db, clip, [member], include_narrator=True)
            assert [(r.speaker, r.asset.id) for r in refs] == [("陆云", "lu")]
            assert await comic._clip_voice_plan(db, clip, [member]) == []


@pytest.mark.asyncio
async def test_voice_plan_never_borrows_a_different_full_names_voice_by_shared_tail(sessions):
    async with sessions.begin() as db:
        db.add(ProjectAsset(id="yu", project_id="p", kind="character", name="赵小雨", voice_key="child"))
        clip = await db.get(ProjectClip, "c1")
        member = ProjectFragment(index=1, duration_sec=4, body="李小雨：走吗？")
        assert await comic._clip_voice_plan(db, clip, [member]) == []
        member.body = "小雨：走吗？赵小雨：我在这。"
        refs = await comic._clip_voice_plan(db, clip, [member])
        assert [r.asset.id for r in refs] == ["yu"]
        db.add(ProjectAsset(id="li", project_id="p", kind="character", name="李小雨", voice_key="male_deep"))
        with pytest.raises(comic.HandlerError, match="无法唯一对应"):
            await comic._clip_voice_plan(db, clip, [member])


@pytest.mark.asyncio
async def test_duplicate_names_do_not_silently_choose_the_last_voice(sessions):
    async with sessions.begin() as db:
        db.add(ProjectAsset(id="duplicate", project_id="p", kind="character", name="陆云", voice_key="male_deep"))
        member = ProjectFragment(index=1, duration_sec=3, body="陆云：我回来了。")
        with pytest.raises(comic.HandlerError, match="无法唯一对应"):
            await comic._clip_audio_refs(db, await db.get(ProjectClip, "c1"), [member], public_samples=True)


def test_official_speakers_skip_only_the_offscreen_turn():
    assert comic._official_speakers("陆云（心声）：要迟到了。小林：走吗？陆云：好。") == ["小林", "陆云"]


@pytest.mark.asyncio
async def test_untimed_legacy_script_uses_the_same_voice_order_in_review_and_submission(sessions, monkeypatch):
    from app.services.clip_voice_review import _shot_items

    monkeypatch.setattr(comic.storage, "public_voice_sample_url", lambda path: path.name)
    async with sessions.begin() as db:
        clip = await db.get(ProjectClip, "c1")
        db.add(ProjectAsset(id="lin", project_id="p", kind="character", name="小林", voice_key="female_bright"))
        clip.shots = [{"duration": 4, "speech": [
            {"speaker": "陆云", "speech_type": "voice_over", "text": "真的是她。"},
            {"speaker": "小林", "text": "小林：等一下！"},
            {"speaker": "旁白", "text": "三天后。"},
        ]}]
        await db.flush()
        items = _shot_items(clip, [])
        assert [(line["speaker"], line["kind"], line["text"]) for line in items[0]["lines"]] == [
            ("陆云", "offscreen", "真的是她。"), ("小林", "dialogue", "等一下！"), ("", "narration", "三天后。")]
        refs = await comic._clip_audio_refs(db, clip, [], include_narrator=True, public_samples=True)
        assert [who for who, _ in refs] == ["小林", "陆云", "旁白"]
        assert comic._voice_cues(clip, []) == []  # 无时间码不能凭空烧录字幕。


@pytest.mark.asyncio
async def test_can_edit_voice_when_an_old_bound_image_was_deleted(sessions):
    plans = [dict(PLANS[0], look_id=None), dict(PLANS[1], look_id="deleted")]
    async with sessions.begin() as db:
        asset = await db.get(ProjectAsset, "lu")
        asset.look_plans = plans
    async with sessions.begin() as db:
        out = await api.put_asset_look_plans("p", "lu", api.LookPlansIn(
            plans=[plans[0], dict(plans[1], voice_key="male_deep")]), OWNER, db)
        stage = out["asset"]["look_plans"][1]
        assert stage["look_id"] is None and stage["voice_key"] == "male_deep"


@pytest.mark.asyncio
async def test_voice_edit_keeps_new_portrait_and_detects_competing_voice_edit(sessions):
    base = [dict(p, look_id=None) for p in PLANS]
    async with sessions.begin() as db:
        asset = await db.get(ProjectAsset, "lu")
        asset.look_plans = base
        look = comic._bind_plan_look(asset, base[1], "/generated/older.png")
    desired = [base[0], dict(base[1], voice_key="male_deep")]
    async with sessions.begin() as db:
        out = await api.put_asset_look_plans("p", "lu", api.LookPlansIn(plans=desired, base_plans=base), OWNER, db)
        assert out["asset"]["look_plans"][1]["look_id"] == look
        assert out["asset"]["look_plans"][1]["voice_key"] == "male_deep"
    async with sessions.begin() as db:
        for stale in ([], [base[0], dict(base[1], voice_key="child")]):
            with pytest.raises(HTTPException) as conflict:
                await api.put_asset_look_plans("p", "lu", api.LookPlansIn(plans=stale, base_plans=base), OWNER, db)
            assert conflict.value.status_code == 409
        assert (await db.get(ProjectAsset, "lu")).look_plans[1]["voice_key"] == "male_deep"


@pytest.mark.asyncio
async def test_delayed_generation_keeps_manual_binding_and_retains_generated_image(sessions):
    async with sessions.begin() as db:
        asset = await db.get(ProjectAsset, "lu")
        asset.looks = [{"id": "manual", "url": "/manual.png"}]
        asset.look_plans = [dict(PLANS[1], look_id="manual", voice_key="male_deep")]
        new_id = comic._bind_plan_look(asset, PLANS[1], "/generated/late.png")
        assert any(item["id"] == new_id for item in asset.looks)
        assert asset.look_plans[0]["look_id"] == "manual"
        assert asset.look_plans[0]["voice_key"] == "male_deep"


@pytest.mark.asyncio
async def test_overlapping_episode_and_voice_edits_both_persist(sessions):
    base = [dict(p, look_id=None) for p in PLANS]
    async with sessions.begin() as db:
        (await db.get(ProjectAsset, "lu")).look_plans = base

    async def edit(**fields):
        async with sessions.begin() as db:
            await api.put_asset_look_plans("p", "lu", api.LookPlansIn(
                plans=[base[0], dict(base[1], **fields)], base_plans=base), OWNER, db)

    await asyncio.gather(edit(from_episode=5), edit(voice_key="male_deep"))
    async with sessions() as db:
        stage = (await db.get(ProjectAsset, "lu")).look_plans[1]
        assert (stage["from_episode"], stage["voice_key"]) == (5, "male_deep")
