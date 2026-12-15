import pytest
from sqlalchemy.ext.asyncio import create_async_engine, async_sessionmaker

from app.models import Base, ProjectClip, ProjectFragment
from app.services.clip_versions import invalidate_following_clips


@pytest.mark.asyncio
@pytest.mark.parametrize('boundary', ['scene_change', 'manual', 'none', 'time_jump', 'cut'])
async def test_rerender_invalidates_same_scene_chain_regardless_of_first_frame_mode(boundary):
    engine = create_async_engine('sqlite+aiosqlite:///:memory:')
    async with engine.begin() as connection:
        await connection.run_sync(Base.metadata.create_all)
    async with async_sessionmaker(engine, expire_on_commit=False)() as session:
        clips = []
        members = []
        for i in range(1, 5):
            transition = boundary if i == 3 and boundary in ('scene_change', 'time_jump', 'cut') else 'continue'
            clips.append(ProjectClip(id=f'c{i}', project_id='p', episode_id='e', index=i,
                shots=[{'scene_name': '候车亭', 'scene_time': '夜', 'transition_type': transition}],
                video_url=f'/old-{i}.mp4', last_frame_url=f'/old-{i}.jpg',
                video_status='rendering' if i == 2 else 'ready', version=1))
            members.append(ProjectFragment(id=f'f{i}', project_id='p', episode_id='e',
                clip_id=f'c{i}', index=i, video_url=f'/old-{i}.mp4',
                first_frame_url=f'/first-{i}.jpg', first_frame_origin=(boundary if i == 3 and boundary in ('manual', 'none') else 'auto'),
                status='rendering' if i == 2 else 'ready'))
        session.add_all([*clips, *members])
        await session.flush()
        count = 3 if boundary in ('manual', 'none') else 1
        assert await invalidate_following_clips(session, clips[0]) == count
        assert clips[1].version == 2  # Reject the old in-flight result by its submitted version.
        assert clips[1].video_status == 'rendering'
        assert clips[1].last_frame_url is None
        assert members[1].first_frame_url is None
        assert members[1].video_url == '/old-2.mp4'
        assert clips[2].version == clips[3].version == (2 if count == 3 else 1)
        assert members[2].first_frame_url == ('/first-3.jpg' if boundary != 'none' else None)
        clips[1].video_status = 'ready'
        members[1].status = 'ready'
        assert await invalidate_following_clips(session, clips[0]) == count
        assert clips[1].video_status == members[1].status == 'stale'
    await engine.dispose()
