import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.api import projects
from app.schemas import ClipPatch, FragmentPatch
from app.api.project_canvas import merge_workspace_media
from app.services.canvas_graph import blank_graph
from app.models import Base, Project, ProjectAsset, ProjectClip
from app.models.project import ProjectClipVersion, ProjectFragment


def setup_edit(monkeypatch):
    clip = SimpleNamespace(
        id="c1", prompt="旧稿", version=3, video_status="ready",
        video_url="/static/old.mp4", referenced_asset_ids=[],
    )
    result = Mock()
    result.rowcount = 1
    result.scalars.return_value.all.return_value = []
    session = SimpleNamespace(execute=AsyncMock(return_value=result), flush=AsyncMock())
    monkeypatch.setattr(projects, "_own", AsyncMock(return_value=SimpleNamespace(id="p1")))
    monkeypatch.setattr(projects, "_own_clip", AsyncMock(return_value=clip))
    monkeypatch.setattr(projects, "snapshot_clip", Mock())
    monkeypatch.setattr(projects, "sync_clip_refs_from_prompt", AsyncMock())
    monkeypatch.setattr(projects, "clip_out", lambda value, _: vars(value).copy())
    return clip, session


@pytest.mark.asyncio
async def test_stale_editor_cannot_overwrite_newer_prompt(monkeypatch):
    clip, session = setup_edit(monkeypatch)
    with pytest.raises(HTTPException) as error:
        await projects.patch_clip(
            "p1", "c1", ClipPatch(prompt="覆盖稿", expected_version=2), None, session,
        )
    assert error.value.status_code == 409
    assert clip.prompt == "旧稿"
    assert clip.version == 3
    projects.snapshot_clip.assert_not_called()
    session.flush.assert_not_awaited()


@pytest.mark.asyncio
async def test_simultaneous_saves_only_accept_one_edit_of_the_same_clip_version(monkeypatch, tmp_path):
    engine = create_async_engine(f"sqlite+aiosqlite:///{tmp_path.as_posix()}/clip.db")
    sessions = async_sessionmaker(engine, expire_on_commit=False)
    read = asyncio.Barrier(2)
    own_clip = projects._own_clip

    async def same_snapshot(session, project, clip_id):
        clip = await own_clip(session, project, clip_id)
        await asyncio.wait_for(read.wait(), timeout=5)
        return clip

    async def edit(text):
        try:
            async with sessions.begin() as session:
                await projects.patch_clip(
                    "p1", "c1", ClipPatch(prompt=text, expected_version=1), SimpleNamespace(id="u"), session,
                )
            return 200
        except HTTPException as exc:
            return exc.status_code

    monkeypatch.setattr(projects, "_own_clip", same_snapshot)
    monkeypatch.setattr(projects, "_queue_h3_precompile", AsyncMock())
    try:
        async with engine.begin() as connection:
            await connection.run_sync(Base.metadata.create_all)
        async with sessions.begin() as session:
            session.add(Project(id="p1", user_id="u"))
            session.add(ProjectClip(id="c1", project_id="p1", episode_id="e1", version=1, prompt="原稿"))
        drafts = ["车厢里，广播响起。", "站台上，列车停稳。"]
        statuses = await asyncio.gather(*(edit(text) for text in drafts))
        assert sorted(statuses) == [200, 409]
        async with sessions() as session:
            clip = await session.get(ProjectClip, "c1")
            assert (clip.version, clip.prompt) == (2, drafts[statuses.index(200)])
            assert list(await session.scalars(select(ProjectClipVersion.prompt))) == ["原稿"]
        projects._queue_h3_precompile.assert_awaited_once()
    finally:
        await engine.dispose()


@pytest.mark.asyncio
async def test_current_editor_saves_prompt_and_preserves_old_video(monkeypatch):
    clip, session = setup_edit(monkeypatch)
    result = await projects.patch_clip(
        "p1", "c1", ClipPatch(prompt="新稿", expected_version=3), None, session,
    )
    assert result["clip"]["prompt"] == "新稿"
    assert clip.prompt_edited is True
    assert clip.version == 4
    assert clip.video_status == "stale"
    assert clip.video_url == "/static/old.mp4"
    projects.snapshot_clip.assert_called_once()
    projects.sync_clip_refs_from_prompt.assert_awaited_once()


@pytest.mark.asyncio
async def test_unchanged_prompt_does_not_invalidate_video(monkeypatch):
    clip, session = setup_edit(monkeypatch)
    await projects.patch_clip(
        "p1", "c1", ClipPatch(prompt="旧稿", expected_version=3), None, session,
    )
    assert clip.version == 3
    assert clip.video_status == "ready"
    projects.snapshot_clip.assert_not_called()


@pytest.mark.asyncio
@pytest.mark.parametrize(("before", "after"), [("ready", "stale"), ("rendering", "rendering")])
async def test_remove_last_reference_without_prompt_change(monkeypatch, before, after):
    clip, session = setup_edit(monkeypatch)
    clip.referenced_asset_ids = ["door"]
    clip.video_status = before
    await projects.patch_clip(
        "p1", "c1", ClipPatch(prompt="旧稿", referenced_asset_ids=[], expected_version=3), None, session,
    )
    assert clip.referenced_asset_ids == []
    assert clip.version == 4
    assert clip.prompt_edited is True
    assert clip.video_status == after
    assert clip.video_url == "/static/old.mp4"
    projects.snapshot_clip.assert_called_once()
    projects.sync_clip_refs_from_prompt.assert_not_awaited()
    await projects.patch_clip(
        "p1", "c1", ClipPatch(referenced_asset_ids=[], expected_version=4), None, session,
    )
    assert clip.version == 4
    projects.snapshot_clip.assert_called_once()


@pytest.mark.parametrize("version", [0, -1, True, "2", 1.5])
def test_history_restore_rejects_invalid_versions(version):
    with pytest.raises(ValueError):
        projects.ClipVersionRestore(expected_version=version)


@pytest.mark.asyncio
async def test_prompt_history_compares_and_restores_the_reviewed_revision_only(monkeypatch):
    monkeypatch.setattr(projects, "_queue_h3_precompile", AsyncMock())
    user = SimpleNamespace(id="u")
    engine = create_async_engine("sqlite+aiosqlite://")
    sessions = async_sessionmaker(engine, expire_on_commit=False)
    try:
        async with engine.begin() as connection:
            await connection.run_sync(Base.metadata.create_all)
        async with sessions.begin() as session:
            session.add_all([
                Project(id="p1", user_id="u"),
                ProjectAsset(id="day", project_id="p1", name="渡口日景", kind="scene"),
                ProjectAsset(id="night", project_id="p1", name="渡口夜景", kind="scene"),
                ProjectClip(id="c1", project_id="p1", episode_id="e1", version=3,
                            prompt="渡口", referenced_asset_ids=["day"], video_url="/old.mp4"),
                ProjectClipVersion(id="old", clip_id="c1", project_id="p1", prompt="渡口",
                                   referenced_asset_ids=["night"]),
            ])
            for i, origin in enumerate(("manual", "auto"), 1):
                session.add(ProjectFragment(id=origin, index=i, project_id="p1", episode_id="e1",
                                            clip_id="c1", first_frame_origin=origin,
                                            first_frame_url=f"/{origin}.jpg", status="framed"))
        async with sessions.begin() as session:
            history = await projects.list_clip_versions("p1", "c1", user, session)
            assert history["version"] == 3
            assert [item["referenced_asset_ids"] for item in history["items"]] == [["day"], ["night"]]
            await projects.patch_clip("p1", "c1", ClipPatch(prompt="新场景", expected_version=3), user, session)
        async with sessions.begin() as session:
            with pytest.raises(HTTPException) as conflict:
                await projects.restore_clip_version("p1", "c1", "old", user, session,
                                                    projects.ClipVersionRestore(expected_version=history["version"]))
            assert conflict.value.status_code == 409
            latest = await projects.list_clip_versions("p1", "c1", user, session)
            assert latest["version"] == 4 and latest["items"][0]["prompt"] == "新场景"
            assert len(latest["items"]) == 3
            assert (await session.get(ProjectFragment, "auto")).first_frame_url == "/auto.jpg"
            result = await projects.restore_clip_version("p1", "c1", "old", user, session,
                                                         projects.ClipVersionRestore(expected_version=4))
            assert result["clip"]["version"] == 5
            assert result["clip"]["referenced_asset_ids"] == ["night"]
            assert result["clip"]["video_status"] == "stale"
            assert (await session.get(ProjectFragment, "auto")).first_frame_url is None
            assert (await session.get(ProjectFragment, "manual")).first_frame_url == "/manual.jpg"
            after = await projects.list_clip_versions("p1", "c1", user, session)
            assert len(after["items"]) == 3
            assert any(item["prompt"] == "新场景" and item["referenced_asset_ids"] == ["day"]
                       for item in after["items"][1:])
    finally:
        await engine.dispose()


@pytest.mark.asyncio
async def test_canvas_patch_resolves_named_references_and_preserves_unedited_bindings(monkeypatch):
    monkeypatch.setattr(projects, "_queue_h3_precompile", AsyncMock())
    engine = create_async_engine("sqlite+aiosqlite://")
    sessions = async_sessionmaker(engine, expire_on_commit=False)
    try:
        async with engine.begin() as connection:
            await connection.run_sync(Base.metadata.create_all)
        async with sessions.begin() as session:
            session.add_all([
                Project(id="p1", user_id="u"),
                ProjectAsset(id="door", project_id="p1", name="木门", kind="prop"),
                ProjectAsset(id="room", project_id="p1", name="林老头土屋堂屋", kind="scene"),
                ProjectAsset(id="lin", project_id="p1", name="林老头", aliases=["店主"]),
                ProjectAsset(id="mei", project_id="p1", name="阿梅", aliases=["梅姐", "店主"]),
                ProjectAsset(id="other", project_id="p2", name="外乡人", aliases=["梅姐"]),
                ProjectClip(id="c1", project_id="p1", episode_id="e1", version=1,
                            prompt="Scene: @林老头土屋堂屋\nCharacters: @林老头",
                            referenced_asset_ids=["door", "room", "lin"]),
            ])
        async with sessions.begin() as session:
            async def edit(prompt, version, **fields):
                result = await projects.patch_clip(
                    "p1", "c1", ClipPatch(prompt=prompt, expected_version=version, **fields),
                    SimpleNamespace(id="u"), session,
                )
                assert result["clip"]["prompt"] == prompt
                return result["clip"]["referenced_asset_ids"]

            # 场景长名不能误绑已移除的同名前缀角色；无图、别名、重复和重名均按项目匹配。
            prompt = "Scene: @林老头土屋堂屋\nCharacters: @梅姐, @梅姐, @店主, @外乡人"
            assert await edit(prompt, 1) == ["door", "room", "mei"]
            mixed = "Scene: @林老头土屋堂屋\n阿梅[creative-asset:mei] 外乡人[creative-asset:other]"
            assert await edit(mixed, 2) == ["door", "room", "mei"]
            assert await edit("Scene: empty", 3) == ["door"]
            assert await edit("Scene: @林老头土屋堂屋", 4, referenced_asset_ids=[]) == []
            assert await edit("木门[creative-asset:door] 外乡人[creative-asset:other]", 5) == ["door"]
            # 旧版本未存引用，恢复时只取该版提及的素材。
            session.add(ProjectClipVersion(id="legacy", clip_id="c1", project_id="p1", prompt="@梅姐"))
            await session.flush()
            restored = await projects.restore_clip_version("p1", "c1", "legacy", SimpleNamespace(id="u"), session)
            assert restored["clip"]["referenced_asset_ids"] == ["mei"]
            assert await edit("", 7) == []
            # 参考图不一定在正文中有标记，移除一张后再改纯文字或加图不能丢掉另一张。
            assert await edit("进屋。", 8, referenced_asset_ids=["room", "door"]) == ["room", "door"]
            assert await edit("进屋。", 9, referenced_asset_ids=["room"]) == ["room"]
            assert await edit("推门进屋。", 10) == ["room"]
            assert await edit("推门进屋。 木门[creative-asset:door]", 11) == ["room", "door"]
            assert await edit("推门进屋。", 12) == ["room"]
    finally:
        await engine.dispose()


def test_canvas_projection_exposes_stale_state_without_removing_video():
    clip = ProjectClip(
        id="c1", project_id="p1", episode_id="e1", index=1, title="改稿",
        prompt="新稿", duration_sec=8, referenced_asset_ids=[],
        video_status="stale", video_url="/static/old.mp4",
    )
    graph = merge_workspace_media(blank_graph(), [], [clip], [])
    data = graph["nodes"][0]["data"]
    assert data["workspace_video_status"] == "stale"
    assert data["video_url"] == "/static/old.mp4"
    assert data["prompt"] == "新稿"


@pytest.mark.asyncio
async def test_legacy_canvas_draft_cannot_overwrite_newer_shot(monkeypatch):
    frag = SimpleNamespace(project_id="p1", episode_id="e1", video_prompt="新版", prompt="")
    session = SimpleNamespace(get=AsyncMock(return_value=frag), flush=AsyncMock())
    monkeypatch.setattr(projects, "_own", AsyncMock(return_value=SimpleNamespace(id="p1")))
    with pytest.raises(HTTPException) as error:
        await projects.patch_fragment(
            "p1", "e1", "f1",
            FragmentPatch(video_prompt="草稿", expected_prompt="旧版"), None, session,
        )
    assert error.value.status_code == 409
    assert frag.video_prompt == "新版"
    session.flush.assert_not_awaited()
