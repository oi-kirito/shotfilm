from types import SimpleNamespace

import pytest
from sqlalchemy import select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.api.projects import create_fragment, delete_fragment, delete_fragments, patch_fragment
from app.models import Project, ProjectClip, ProjectEpisode, ProjectFragment
from app.models.base import Base
from app.schemas import ClipGroupIn, FragmentCreate, FragmentPatch


@pytest.mark.asyncio
async def test_insert_keeps_existing_ids_and_videos_and_duration_is_synced():
    engine = create_async_engine("sqlite+aiosqlite://")
    sessions = async_sessionmaker(engine, expire_on_commit=False)
    try:
        async with engine.begin() as connection:
            await connection.run_sync(Base.metadata.create_all)
        async with sessions() as session:
            session.add_all([
                Project(id="p", user_id="u"), ProjectEpisode(id="e", project_id="p"),
                ProjectClip(id="c1", project_id="p", episode_id="e", index=1, video_url="/1.mp4"),
                ProjectClip(id="c2", project_id="p", episode_id="e", index=2, video_url="/2.mp4"),
                ProjectFragment(id="f1", project_id="p", episode_id="e", index=1, clip_index=1, clip_id="c1"),
                ProjectFragment(id="f2", project_id="p", episode_id="e", index=2, clip_index=2, clip_id="c2", shot_no="镜头2"),
            ])
            await session.flush()
            result = await create_fragment(
                "p", "e", SimpleNamespace(id="u"), session,
                FragmentCreate(after_fragment_id="f1"),
            )
            new_id = result["fragment"]["id"]
            await patch_fragment(
                "p", "e", new_id, FragmentPatch(duration_sec=8),
                SimpleNamespace(id="u"), session,
            )
            clips = list((await session.execute(
                select(ProjectClip).order_by(ProjectClip.index)
            )).scalars())
            assert [c.index for c in clips] == [1, 2, 3]
            assert clips[0].id == "c1" and clips[0].video_url == "/1.mp4"
            assert clips[2].id == "c2" and clips[2].video_url == "/2.mp4"
            assert clips[1].duration_sec == 8
            old = await session.get(ProjectFragment, "f2")
            assert old.index == 3 and old.clip_index == 3 and old.clip_id == "c2"
            assert old.shot_no == "镜头3"
            await delete_fragment("p", "e", new_id, SimpleNamespace(id="u"), session)
            assert await session.get(ProjectFragment, new_id) is None
            assert old.index == 2 and old.shot_no == "镜头2" and old.clip_id == "c2"
            assert (await session.get(ProjectClip, "c1")).video_url == "/1.mp4"
            assert (await session.get(ProjectClip, "c2")).video_url == "/2.mp4"
            inserted_ids = []
            for _ in range(2):
                inserted = await create_fragment(
                    "p", "e", SimpleNamespace(id="u"), session, FragmentCreate(after_fragment_id="f1"),
                )
                inserted_ids.append(inserted["fragment"]["id"])
            await delete_fragments(
                "p", "e", ClipGroupIn(fragment_ids=inserted_ids), SimpleNamespace(id="u"), session,
            )
            assert old.index == 2 and old.shot_no == "镜头2"
            assert (await session.get(ProjectClip, "c2")).video_url == "/2.mp4"
    finally:
        await engine.dispose()
