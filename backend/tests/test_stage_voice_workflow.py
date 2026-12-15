import asyncio
from types import SimpleNamespace

import pytest
import pytest_asyncio
from fastapi import HTTPException
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.api import projects as api
from app.models import Project, ProjectAsset, ProjectClip, ProjectEpisode, ProjectFragment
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
