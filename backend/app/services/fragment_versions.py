"""片段版本历史：覆盖渲染产物前先存一份快照。

为什么单独一个模块：快照点分散在任务 handler（`tasks/handlers/comic.py`）和
API（`api/projects.py`），放任何一边都会让两边互相 import。这里只依赖 models，
谁都能用。
"""

from sqlalchemy.ext.asyncio import AsyncSession

from app.models.project import ProjectFragment, ProjectFragmentVersion


def snapshot_fragment(
    session: AsyncSession, frag: ProjectFragment
) -> ProjectFragmentVersion | None:
    """把片段当前的**成片**存成一条历史版本。

    调用方负责在之后 flush（和它自己的写入在同一个事务里）。

    只存有成片的片段。以前连「只有首帧」的中间态也存，而视频镜重出时首帧并
    不会被清掉（见 comic.py 的重置分支）—— 于是每轮出片没过质检、回退重出都会
    存下一条与当前一模一样的「版本」：弹窗里看着像两版，点「设为当前」却什么
    都换不动，也没有成片可播（用户实测报告）。首帧不是成品，不值得单独存一版。
    """
    if not frag.video_url:
        return None
    row = ProjectFragmentVersion(
        fragment_id=frag.id,
        video_url=frag.video_url,
        first_frame_url=frag.first_frame_url,
        last_frame_url=frag.last_frame_url,
    )
    session.add(row)
    return row
