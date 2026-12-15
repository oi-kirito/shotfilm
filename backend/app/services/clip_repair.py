"""首尾帧补拍只使用用户确认过的相邻成片，不改变原视频。"""

import json
import uuid
from pathlib import Path

from sqlalchemy import select
from starlette.concurrency import run_in_threadpool

from app.models import ComfyWorkflow, ProjectClip, ProjectFragment
from app.services import comfyui, storage


async def clip_members(session, clip):
    return (await session.execute(select(ProjectFragment).where(
        ProjectFragment.clip_id == clip.id,
    ).order_by(ProjectFragment.index))).scalars().all()


def video_urls(clip, members):
    return [clip.video_url] if clip.video_url else [m.video_url for m in members]


async def bridge_boundaries(session, clip):
    clips = (await session.execute(select(ProjectClip).where(
        ProjectClip.project_id == clip.project_id,
        ProjectClip.episode_id == clip.episode_id,
        ProjectClip.is_current.is_(True),
    ).order_by(ProjectClip.index))).scalars().all()
    position = next((i for i, row in enumerate(clips) if row.id == clip.id), -1)
    if position <= 0 or position >= len(clips) - 1:
        raise ValueError('首尾帧补拍需要当前镜头前后都有相邻成片')
    boundaries = []
    for neighbor in (clips[position - 1], clips[position + 1]):
        members = await clip_members(session, neighbor)
        urls = video_urls(neighbor, members)
        if neighbor.video_status == 'rendering' or any(m.status == 'rendering' for m in members):
            raise ValueError('相邻镜头正在生成，请完成后再补拍')
        if not urls or not all(urls):
            raise ValueError('请先生成前后相邻镜头的视频')
        if any((p := storage.local_path(url)) is None or not p.is_file() for url in urls):
            raise ValueError('相邻成片文件缺失，请重新生成或恢复素材')
        boundaries.append(urls)
    return boundaries


async def repair_workflow(session, user_id, *, first_frame_only=False):
    name = 'H3 · 连续剧情首帧' if first_frame_only else 'H3 · 首尾帧补拍'
    existing = (await session.execute(select(ComfyWorkflow).where(
        ComfyWorkflow.user_id == user_id, ComfyWorkflow.name == name,
    ))).scalars().first()
    if existing:
        if not existing.enabled:
            raise ValueError(f'{name}工作流已停用，请在设置中启用')
        return existing
    path = Path(__file__).resolve().parents[2] / 'workflows/h3-seetacloud/u02-first-last-frame.api.json'
    graph = json.loads(path.read_text(encoding='utf-8'))
    graph['92']['inputs']['video'] = ['138', 0]
    del graph['124']  # 生成不需要清理其他进程或系统文件缓存。
    if first_frame_only:
        del graph['139']['inputs']['last_frame']
        del graph['144']
    workflow = ComfyWorkflow(
        user_id=user_id, name=name, workflow_json=graph,
        field_map=comfyui.detect_fields(graph), output_node_id='92', output_type='video',
    )
    session.add(workflow)
    await session.flush()
    return workflow


async def extract_boundary(user_id, url, *, last):
    path = storage.local_path(url)
    if path is None or not path.is_file():
        raise ValueError('补拍边界视频文件已丢失')
    dest = storage.user_dir(user_id) / f'bridge_{uuid.uuid4().hex}.jpg'
    if last:
        ok = await run_in_threadpool(storage.grab_last_frame, path, dest)
    else:
        ok = await run_in_threadpool(storage.grab_frame_at, path, dest, at_sec=0)
    if not ok:
        raise ValueError('无法从相邻成片提取补拍边界帧')
    return storage.public_url(dest)
