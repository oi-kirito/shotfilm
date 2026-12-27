from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.api import projects
from app.models import Asset, Base, Project, ProjectClip, ProjectEpisode
from app.models.project import ProjectClipVersion
from app.services.clip_versions import (
    backfill_clip_video_versions,
    snapshot_clip_video,
)


class _Rows:
    def __init__(self, rows):
        self.rows = rows

    def scalars(self):
        return self

    def all(self):
        return self.rows


class _Session:
    def __init__(self, *, version=None, members=None):
        self.version = version
        self.members = members or []
        self.added = []
        self.deleted = []
        self.flushes = 0

    async def get(self, model, key):
        return self.version

    async def execute(self, stmt):
        return _Rows(self.members)

    def add(self, row):
        self.added.append(row)

    async def delete(self, row):
        self.deleted.append(row)

    async def flush(self):
        self.flushes += 1


def _clip(**over):
    base = dict(
        id="clip1",
        project_id="p1",
        episode_id="ep1",
        index=3,
        title="片段 3",
        duration_sec=5,
        prompt="当前提示词",
        shots=[],
        base_settings={},
        atmosphere_and_image_quality={},
        referenced_asset_ids=["asset1"],
        video_url="/static/current.mp4",
        video_status="ready",
        last_frame_url="/static/current.jpg",
        version=2,
        is_current=True,
        status="ready",
        created_at=None,
        updated_at=None,
    )
    base.update(over)
    return SimpleNamespace(**base)


def _version(**over):
    base = dict(
        id="ver1",
        clip_id="clip1",
        video_url="/static/old.mp4",
        last_frame_url="/static/old.jpg",
        prompt="旧提示词",
        referenced_asset_ids=[],
    )
    base.update(over)
    return SimpleNamespace(**base)


def test_snapshot_clip_video_keeps_prompt_context():
    session = _Session()
    clip = _clip()

    row = snapshot_clip_video(session, clip)

    assert row is not None
    assert row.video_url == "/static/current.mp4"
    assert row.last_frame_url == "/static/current.jpg"
    assert row.prompt == "当前提示词"
    assert row.referenced_asset_ids == ["asset1"]
    assert session.added == [row]


@pytest.mark.asyncio
async def test_episode_review_exposes_only_existing_videos_in_player_order_for_the_owner():
    engine = create_async_engine("sqlite+aiosqlite://")
    try:
        async with engine.begin() as conn:
            for model in (Project, ProjectEpisode, ProjectClip, ProjectClipVersion):
                await conn.run_sync(model.__table__.create)
        async with async_sessionmaker(engine).begin() as session:
            owner = SimpleNamespace(id="u")
            session.add(Project(id="p", user_id=owner.id))
            for i in (1, 2):
                session.add(ProjectEpisode(id=f"e{i}", project_id="p", index=i))
                session.add(ProjectClip(id=f"c{i}", project_id="p", episode_id=f"e{i}", index=1, video_url=f"/{i}.mp4"))
            session.add(ProjectClip(id="c3", project_id="p", episode_id="e1", index=2))
            session.add(ProjectClip(id="old", project_id="p", episode_id="e1", index=3, is_current=False, video_url="/retired.mp4"))
            for i, (project, clip, url) in enumerate([
                ("p", "c1", "/old.mp4"), ("p", "c1", None), ("p", "c1", "/recent.mp4"),
                ("p", "c2", "/episode-2.mp4"), ("other", "c1", "/other.mp4"), ("p", "c3", "/older.mp4"),
            ]):
                session.add(ProjectClipVersion(id=str(i), project_id=project, clip_id=clip, video_url=url, prompt="私有稿"))
            await session.flush()
            index = await projects.episode_review_versions("p", "e1", owner, session)
            assert index == {"c1": ["/1.mp4", "/recent.mp4", "/old.mp4"], "c3": ["/older.mp4"]}
            assert not session.dirty and not session.new
            for episode, user in (("e1", SimpleNamespace(id="other")), ("unknown", owner)):
                with pytest.raises(HTTPException) as error:
                    await projects.episode_review_versions("p", episode, user, session)
                assert error.value.status_code == 404
    finally:
        await engine.dispose()


@pytest.mark.asyncio
async def test_backfill_uses_explicit_clip_id_and_is_idempotent():
    engine = create_async_engine("sqlite+aiosqlite://")
    Session = async_sessionmaker(engine, expire_on_commit=False)
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    try:
        async with Session() as session:
            clip = _clip(video_url="/static/current.mp4")
            session.add_all(
                [
                    Asset(
                        user_id="u1",
                        project_id="p1",
                        type="video",
                        url="/static/current.mp4",
                        cdn_url="/static/current.mp4",
                        source_prompt="当前提示词",
                        source_params={"clip_id": "clip1"},
                        title="片段 3",
                    ),
                    Asset(
                        user_id="u1",
                        project_id="p1",
                        type="video",
                        url="/static/old.mp4",
                        cdn_url="/static/old.mp4",
                        source_prompt="旧提示词",
                        source_params={"clip_id": "clip1"},
                        title="片段 3",
                    ),
                    Asset(
                        user_id="u1",
                        project_id="p1",
                        type="video",
                        url="/static/other.mp4",
                        cdn_url="/static/other.mp4",
                        source_params={"clip_id": "other-clip"},
                    ),
                ]
            )
            await session.flush()

            first = await backfill_clip_video_versions(session, clip)
            second = await backfill_clip_video_versions(session, clip)

            rows = (
                await session.execute(
                    ProjectClipVersion.__table__.select().where(
                        ProjectClipVersion.clip_id == "clip1"
                    )
                )
            ).all()
            assert [row.video_url for row in first] == ["/static/old.mp4"]
            assert second == []
            assert len(rows) == 1
    finally:
        await engine.dispose()


@pytest.mark.asyncio
async def test_restore_exchanges_current_and_marks_changed_prompt_stale(monkeypatch):
    clip = _clip()
    ver = _version()
    member = SimpleNamespace(id="frag1", clip_id="clip1", index=1, status="ready")
    session = _Session(version=ver, members=[member])

    async def own(*_args, **_kwargs):
        return SimpleNamespace(id="p1")

    async def own_clip(*_args, **_kwargs):
        return clip

    monkeypatch.setattr(projects, "_own", own)
    monkeypatch.setattr(projects, "_own_clip", own_clip)

    out = await projects.restore_clip_render_version(
        "p1", "clip1", "ver1", None, session
    )

    assert clip.video_url == "/static/old.mp4"
    assert clip.last_frame_url == "/static/old.jpg"
    assert clip.video_status == "stale"
    assert member.status == "ready"
    assert session.added[0].video_url == "/static/current.mp4"
    assert session.deleted == [ver]
    assert out["clip"]["video_url"] == "/static/old.mp4"


@pytest.mark.asyncio
async def test_restore_clip_does_not_race_an_active_render(monkeypatch):
    clip = _clip(video_status="rendering")
    session = _Session(version=_version())

    async def own(*args):
        return SimpleNamespace(id="p1")

    async def own_clip(*args):
        return clip

    monkeypatch.setattr(projects, "_own", own)
    monkeypatch.setattr(projects, "_own_clip", own_clip)
    from fastapi import HTTPException

    with pytest.raises(HTTPException) as error:
        await projects.restore_clip_render_version("p1", "clip1", "ver1", None, session)
    assert error.value.status_code == 409
    assert not session.added and not session.deleted


@pytest.mark.asyncio
@pytest.mark.parametrize("member_count", [1, 2])
async def test_restored_fragment_is_not_hidden_by_current_clip_video(monkeypatch, member_count):
    clip = _clip()
    fragment = SimpleNamespace(
        id="f1", project_id="p1", episode_id="ep1", clip_id="clip1", status="ready",
        video_url="/current-fragment.mp4", first_frame_url=None, last_frame_url=None,
    )
    version = SimpleNamespace(
        id="fv1", fragment_id="f1", video_url="/old-fragment.mp4",
        first_frame_url="/old.jpg", last_frame_url="/old-last.jpg",
    )
    session = _Session(members=[fragment] * member_count)

    async def get(model, key):
        return {"f1": fragment, "fv1": version, "clip1": clip}[key]

    async def own(*args):
        return SimpleNamespace(id="p1")

    session.get = get
    monkeypatch.setattr(projects, "_own", own)
    monkeypatch.setattr(projects, "fragment_out", lambda value: {"video_url": value.video_url})
    if member_count > 1:
        from fastapi import HTTPException
        with pytest.raises(HTTPException) as error:
            await projects.restore_fragment_version("p1", "ep1", "f1", "fv1", None, session)
        assert error.value.status_code == 409
        assert not session.added
    else:
        await projects.restore_fragment_version("p1", "ep1", "f1", "fv1", None, session)
        assert clip.video_url is None
        assert clip.video_status == "stale"
        assert fragment.status == "stale"
        assert fragment.video_url == "/old-fragment.mp4"
        assert any(row.video_url == "/static/current.mp4" for row in session.added)
