"""剪映/CapCut 导出：把一集的片段成片打包成剪映草稿（draft_content.json + draft_meta_info.json）。

和 `project_package.py` 的 .aicpkg 导出同一套"后台任务 + 轮询进度 + 下载"结构，但 Job 注册表是
独立的一份（`_JOBS`），不复用也不改动 project_package.py——避免这个新功能的 bug 影响到已经在跑、
已经有测试的 .aicpkg 导出/导入。

取片段的逻辑直接复用 `app.services.episode_export.collect_episode_segments`（整集导出 mp4 用的
同一个函数），缺片段/文件丢失的判断和措辞跟整集导出完全一致，不是另起一套。

使用方式（给人工看代码/写前端对接用的说明，zip 里也会带一份"使用说明.txt"）：
1. 调用 POST 拿到 job_id，轮询 GET 直到 done。
2. 下载 GET .../file 拿到一个 zip，解压后有 draft_content.json + draft_meta_info.json。
3. 把这两个文件放进一个新建的文件夹（文件夹名就是草稿名），整个文件夹复制到剪映的草稿目录
   （Windows 常见路径形如 `%AppData%\\JianyingPro\\User Data\\Projects\\com.lveditor.draft\\`，
   具体以用户机器上剪映"全局设置 -> 草稿位置"为准），重新打开剪映即可在草稿列表看到。
4. 已知限制见 `app/services/jianying_export.py` 模块文档：只有视频轨、素材按本机绝对路径引用、
   剪映 6.0+ 的草稿加密未逆向（这版只处理"全新生成"，不处理"改一个已有的加密草稿"）。
"""

from __future__ import annotations

import asyncio
import json
import logging
import re
import tempfile
import time
import uuid
import zipfile
from dataclasses import asdict
from pathlib import Path
from typing import Callable

from fastapi import APIRouter, HTTPException, status
from fastapi.responses import FileResponse
from sqlalchemy import select
from starlette.background import BackgroundTask

from app.api.projects import _own, _project_ratio
from app.deps import CurrentUser, SessionDep
from app.models import Asset, ProjectEpisode, User
from app.services import storage
from app.services.episode_export import collect_episode_segments
from app.services.jianying_export import build_jianying_draft

logger = logging.getLogger(__name__)
router = APIRouter(tags=["剪映导出"])

JOB_TTL_SEC = 2 * 3600


class _Job:
    def __init__(self, user_id: str, title: str) -> None:
        self.id = uuid.uuid4().hex
        self.user_id = user_id
        self.title = title
        self.stage = "preparing"
        self.percent = 0.0
        self.message = "正在准备…"
        self.started = time.monotonic()
        self.created_at = time.time()
        self.done = False
        self.error: str | None = None
        self.file: Path | None = None
        self.filename: str | None = None
        self.missing: list[dict] = []
        self.stale: list[int] = []
        self.clip_count = 0
        self.duration_sec = 0.0

    def out(self) -> dict:
        return {
            "id": self.id,
            "title": self.title,
            "stage": self.stage,
            "percent": round(self.percent, 1),
            "message": self.message,
            "elapsed_sec": round(time.monotonic() - self.started, 1),
            "done": self.done,
            "error": self.error,
            "filename": self.filename,
            "missing": self.missing,
            "stale": self.stale,
            "clip_count": self.clip_count,
            "duration_sec": self.duration_sec,
        }


_JOBS: dict[str, _Job] = {}
_TASKS: set[asyncio.Task] = set()


def _gc_jobs() -> None:
    now = time.time()
    for job_id, job in list(_JOBS.items()):
        if now - job.created_at > JOB_TTL_SEC:
            if job.file is not None:
                job.file.unlink(missing_ok=True)
            _JOBS.pop(job_id, None)


def _spawn(job: _Job, coro_factory: Callable) -> None:
    async def runner() -> None:
        try:
            await coro_factory()
        except Exception as exc:  # noqa: BLE001
            logger.exception("剪映导出任务失败 %s", job.id)
            job.error = f"导出失败（{type(exc).__name__}），详细原因已记在后端日志"
        finally:
            job.done = True
            if job.error:
                if job.file is not None:
                    job.file.unlink(missing_ok=True)
                job.stage = "error"
                job.message = job.error

    task = asyncio.create_task(runner())
    _TASKS.add(task)
    task.add_done_callback(_TASKS.discard)


def _job_for(job_id: str, user: User) -> _Job:
    job = _JOBS.get(job_id)
    if job is None or job.user_id != user.id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "任务不存在或已过期")
    return job


async def _episode(session, project, episode_id: str) -> ProjectEpisode:
    ep = await session.get(ProjectEpisode, episode_id)
    if ep is None or ep.project_id != project.id:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "分集不存在")
    return ep


async def _run_export(job: _Job, project_id: str, episode_id: str) -> None:
    """后台任务主体：取片段 -> 拼草稿 -> 打 zip。project/episode 的存在性这里重新查一遍——
    后台任务不能依赖进入时那个已经关闭的请求级 session。"""
    from app.db import session_scope
    from app.models import Project

    async with session_scope() as session:
        project = await session.get(Project, project_id)
        if project is None or project.status == "deleted":
            raise HTTPException(status.HTTP_404_NOT_FOUND, "项目不存在")
        ep = await session.get(ProjectEpisode, episode_id)
        if ep is None or ep.project_id != project.id:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "分集不存在")

        job.stage, job.message, job.percent = "collecting", "正在收集片段…", 10.0
        segments = await collect_episode_segments(session, ep)
        # 素材落库时已探测时长和尺寸。一次查齐，避免逐个启动 ffprobe。
        root = storage.static_root()
        urls = {path: storage.public_url(path) for seg in segments if seg.ready
                for path in seg.paths if path.is_relative_to(root)}
        media = {}
        if urls:
            rows = await session.execute(select(Asset.url, Asset.duration_sec, Asset.width, Asset.height).where(
                Asset.user_id == job.user_id, Asset.type == "video", Asset.url.in_(urls.values()),
            ))
            media = {row["url"]: row for row in rows.mappings()}
        seg_dicts = [
            {**asdict(seg), "paths": [str(p) for p in seg.paths],
             "media": [media.get(urls.get(p), {}) for p in seg.paths]}
            for seg in segments
        ]

        job.stage, job.message, job.percent = "building", "正在生成剪映草稿…", 50.0
        ratio = _project_ratio(project.config_json)
        title = f"{project.title or 'ShotFilm'} - 第{ep.index}集"
        draft_content, draft_meta_info, missing = build_jianying_draft(
            seg_dicts, name=title, aspect_ratio=ratio,
        )
        job.missing = missing
        job.clip_count = len(segments) - len(missing)
        job.duration_sec = draft_content["duration"] / 1_000_000
        skipped = {item["index"] for item in missing}
        job.stale = [s.index for s in segments if s.stale and s.index not in skipped]
        # 12-25（sub07 审查发现）：这一集一个能用的片段都没有（零片段，或者全部没出片/文件丢了）时，
        # 之前会「静默成功」生成一个空草稿还显示「无缺失」，容易误导用户以为导出正常。
        # 改成明确报错，别静默过去——跟整集导出 mp4 那边 plan_segments 遇到空集合直接抛错的口径一致。
        if not draft_content["tracks"][0]["segments"]:
            job.error = "这一集没有可用的片段成片（还没出片，或者成片文件都找不到了），没法生成剪映草稿"
            return

        job.stage, job.message, job.percent = "packaging", "正在打包…", 85.0
        with (
            tempfile.NamedTemporaryFile(prefix="sf_jianying_", suffix=".zip", delete=False) as out_zip,
            zipfile.ZipFile(out_zip, "w", zipfile.ZIP_DEFLATED) as zf,
        ):
            job.file = Path(out_zip.name)
            zf.writestr("draft_content.json", json.dumps(draft_content, ensure_ascii=False, indent=2))
            zf.writestr("draft_meta_info.json", json.dumps(draft_meta_info, ensure_ascii=False, indent=2))
            readme = (
                "这是 ShotFilm 导出的剪映草稿（仅视频轨，素材按本机绝对路径引用，"
                "不要把这两个文件挪到别的电脑上用）。\n"
                "用法：新建一个文件夹（文件夹名就是草稿名），把这两个 json 放进去，"
                "整个文件夹复制到剪映的草稿目录下，重新打开剪映即可看到。\n"
                f"使用旧版成片的片段编号 {'、'.join(map(str, job.stale)) or '无'}\n"
                "本次跳过的片段\n" + ("\n".join(f"片段 {m['index']:02} · {m['reason']}" for m in missing) or "无")
            )
            zf.writestr("使用说明.txt", readme)

        safe_title = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "", title).strip(" .")[:90]
        job.filename = f"{safe_title}-剪映草稿.zip"
        job.percent = 100.0
        job.stage, job.message = "done", "已生成"


@router.post(
    "/projects/{project_id}/episodes/{episode_id}/jianying-export",
    summary="导出剪映草稿（开始任务）",
)
async def start_jianying_export(
    project_id: str, episode_id: str, user: CurrentUser, session: SessionDep,
) -> dict:
    _gc_jobs()
    project = await _own(session, user, project_id)
    ep = await _episode(session, project, episode_id)
    job = _Job(user.id, f"{project.title or 'ShotFilm'} - 第{ep.index}集")
    _JOBS[job.id] = job
    _spawn(job, lambda: _run_export(job, project_id, episode_id))
    return {"job": job.out()}


@router.get("/jianying-export/jobs/{job_id}", summary="剪映导出任务进度")
async def jianying_export_status(job_id: str, user: CurrentUser) -> dict:
    return _job_for(job_id, user).out()


@router.get("/jianying-export/jobs/{job_id}/file", summary="下载剪映草稿")
async def jianying_export_file(job_id: str, user: CurrentUser) -> FileResponse:
    job = _job_for(job_id, user)
    if not job.done or job.error or job.file is None or not job.file.is_file():
        raise HTTPException(status.HTTP_409_CONFLICT, "草稿还没准备好")
    path = job.file

    def cleanup() -> None:
        path.unlink(missing_ok=True)
        _JOBS.pop(job_id, None)

    return FileResponse(
        path,
        media_type="application/zip",
        filename=job.filename or "jianying_draft.zip",
        background=BackgroundTask(cleanup),
    )
