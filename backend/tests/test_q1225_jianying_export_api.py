"""12-25：剪映/CapCut 导出 API/Job 层（app/api/jianying_export.py）。

services/jianying_export.py 的纯函数已经在 test_q1224_jianying_export.py 里测过了，这里补的是
这周新加的 API/Job 层——_Job 的输出形状、任务归属校验（_job_for）、下载接口的 409 守卫，以及
_run_export 的整体控制流（取片段 -> 拼草稿 -> 打 zip）用 mock 走一遍。

和 test_submission_and_export_recovery.py / test_episode_export_continuity.py 的风格保持一致：
- DB 相关的用内存 sqlite（aiosqlite）+ Base.metadata.create_all，session_scope 用 monkeypatch 换成
  指向这个内存库的版本（_run_export 内部是 `from app.db import session_scope` 的延迟导入，所以要
  patch 的是 app.db 模块上的属性，不是 jianying_export 模块）。
- 不碰数据库的用 SimpleNamespace 搭个假 user，直接调用路由函数本体（不经 FastAPI 的依赖注入/
  TestClient，CurrentUser 只是类型标注，直接传位置参数即可，和 projects.export_episode(...) 的
  现有测试写法一样）。
- 异步测试一律 @pytest.mark.asyncio，和仓库里其它测试一致。

这些断言没有被 pytest 实跑过（环境不让跑 subprocess/pytest），完全是读源码逐行对出来的——具体
判断依据见 docs/交接资料/sub04_jianying_api_tests.md。
"""

from __future__ import annotations

import asyncio
import io
import json
import zipfile
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
import pytest_asyncio
from contextlib import asynccontextmanager
from fastapi import FastAPI, HTTPException
from httpx import ASGITransport, AsyncClient
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.api import jianying_export as je
from app import deps
from app.models import Asset, Project, ProjectClip, ProjectEpisode, ProjectFragment
from app.models.base import Base
from app.services import storage
from app.services.video_concat import Segment


# ---------------------------------------------------------------- _Job.out()


def test_job_out_has_expected_shape_and_defaults():
    job = je._Job("u1", "我的剧 - 第1集")
    out = job.out()

    assert out["id"] == job.id and isinstance(job.id, str) and job.id
    assert out["title"] == "我的剧 - 第1集"
    assert out["stage"] == "preparing"
    assert out["percent"] == 0.0
    assert out["message"] == "正在准备…"
    assert out["done"] is False
    assert out["error"] is None
    assert out["filename"] is None
    assert out["missing"] == []
    # elapsed_sec 是 time.monotonic() 的差值，非负、是 float
    assert isinstance(out["elapsed_sec"], float)
    assert out["elapsed_sec"] >= 0


def test_job_out_rounds_percent_to_one_decimal():
    job = je._Job("u1", "t")
    job.percent = 33.3333
    assert job.out()["percent"] == 33.3

    job.percent = 100
    assert job.out()["percent"] == 100.0


def test_job_out_reflects_mutated_state():
    """out() 是每次现读字段拼出来的 dict，不是构造时缓存的快照。"""
    job = je._Job("u1", "t")
    job.stage, job.message, job.percent = "building", "正在生成剪映草稿…", 50.0
    job.missing = [{"index": 2, "reason": "未出片"}]
    out = job.out()
    assert out["stage"] == "building"
    assert out["message"] == "正在生成剪映草稿…"
    assert out["percent"] == 50.0
    assert out["missing"] == [{"index": 2, "reason": "未出片"}]


# ---------------------------------------------------------------- _job_for


def test_job_for_raises_404_when_job_id_unknown():
    user = SimpleNamespace(id="u1")
    with pytest.raises(HTTPException) as exc:
        je._job_for("does-not-exist", user)
    assert exc.value.status_code == 404


def test_job_for_raises_404_for_a_different_users_job():
    """归属校验：job.user_id 要跟传入的 user.id 对上，否则当成不存在（不泄露"存在但不是你的"）。"""
    owner = SimpleNamespace(id="owner-1")
    stranger = SimpleNamespace(id="stranger-2")
    job = je._Job(owner.id, "t")
    je._JOBS[job.id] = job
    try:
        with pytest.raises(HTTPException) as exc:
            je._job_for(job.id, stranger)
        assert exc.value.status_code == 404

        # 换回真正的 owner 能正常拿到同一个 job 对象（不是拷贝）
        assert je._job_for(job.id, owner) is job
    finally:
        je._JOBS.pop(job.id, None)


# ---------------------------------------------------------------- jianying_export_file 的 409 守卫


@pytest.mark.asyncio
async def test_download_conflicts_when_job_not_done_yet():
    user = SimpleNamespace(id="u1")
    job = je._Job(user.id, "t")  # 新建的 job：done=False
    je._JOBS[job.id] = job
    try:
        with pytest.raises(HTTPException) as exc:
            await je.jianying_export_file(job.id, user)
        assert exc.value.status_code == 409
    finally:
        je._JOBS.pop(job.id, None)


@pytest.mark.asyncio
async def test_download_conflicts_when_job_done_but_errored():
    user = SimpleNamespace(id="u1")
    job = je._Job(user.id, "t")
    job.done = True
    job.error = "导出失败（RuntimeError）"
    je._JOBS[job.id] = job
    try:
        with pytest.raises(HTTPException) as exc:
            await je.jianying_export_file(job.id, user)
        assert exc.value.status_code == 409
    finally:
        je._JOBS.pop(job.id, None)


@pytest.mark.asyncio
async def test_download_conflicts_when_file_path_is_none():
    user = SimpleNamespace(id="u1")
    job = je._Job(user.id, "t")
    job.done = True
    job.error = None
    job.file = None  # 没有产物
    je._JOBS[job.id] = job
    try:
        with pytest.raises(HTTPException) as exc:
            await je.jianying_export_file(job.id, user)
        assert exc.value.status_code == 409
    finally:
        je._JOBS.pop(job.id, None)


@pytest.mark.asyncio
async def test_download_conflicts_when_file_was_already_cleaned_up(tmp_path):
    """job.file 指向的路径已经不存在（比如被 GC / 之前下载过一次清理掉了）也要 409，不能 500。"""
    user = SimpleNamespace(id="u1")
    job = je._Job(user.id, "t")
    job.done = True
    job.error = None
    job.file = tmp_path / "already_gone.zip"  # 故意不创建这个文件
    je._JOBS[job.id] = job
    try:
        with pytest.raises(HTTPException) as exc:
            await je.jianying_export_file(job.id, user)
        assert exc.value.status_code == 409
    finally:
        je._JOBS.pop(job.id, None)


@pytest.mark.asyncio
async def test_download_succeeds_and_schedules_cleanup_when_ready(tmp_path):
    user = SimpleNamespace(id="u1")
    job = je._Job(user.id, "t")
    job.done = True
    job.error = None
    zip_path = tmp_path / "jianying_draft.zip"
    zip_path.write_bytes(b"PK\x03\x04fake-zip")
    job.file = zip_path
    job.filename = "我的剧-剪映草稿.zip"
    je._JOBS[job.id] = job
    try:
        response = await je.jianying_export_file(job.id, user)
        # FileResponse 的这几个属性是 starlette 一直以来的公开字段，构造时就赋值好的
        assert str(response.path) == str(zip_path)
        assert response.media_type == "application/zip"
        assert response.filename == "我的剧-剪映草稿.zip"
        # 后台清理任务已经挂好了，但还没跑（要等响应真正发出去才会跑），这里只确认挂上了
        assert response.background is not None
    finally:
        je._JOBS.pop(job.id, None)


# ---------------------------------------------------------------- _run_export 的整体控制流


@pytest_asyncio.fixture
async def sqlite_sessions(tmp_path, monkeypatch):
    """内存 sqlite 引擎，并把 app.db.session_scope 换成指向它的版本。

    _run_export 内部是 `from app.db import session_scope`（延迟导入），每次调用都会从
    app.db 模块上现查这个名字，所以在这里 monkeypatch 模块属性就能生效，不需要碰
    jianying_export 模块本身。
    """
    from app import db as db_module

    engine = create_async_engine(f"sqlite+aiosqlite:///{tmp_path / 'jianying.db'}")
    factory = async_sessionmaker(engine, expire_on_commit=False, autoflush=False)
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)

    @asynccontextmanager
    async def scope():
        async with factory() as session:
            yield session
            await session.commit()

    monkeypatch.setattr(db_module, "session_scope", scope)
    try:
        yield factory
    finally:
        await engine.dispose()


@pytest.mark.asyncio
async def test_run_export_happy_path_builds_zip_with_both_drafts(sqlite_sessions, monkeypatch, tmp_path):
    async with sqlite_sessions.begin() as session:
        session.add(Project(id="p1", user_id="u1", title="我的剧", config_json={}))
        session.add(ProjectEpisode(id="e1", project_id="p1", index=3))

    fake_segments = [
        Segment(index=1, title="第一段", duration=5.0, paths=[tmp_path / "a.mp4"]),
        Segment(index=2, title="第二段", duration=3.0, paths=[tmp_path / "b.mp4"]),
    ]
    collect_mock = AsyncMock(return_value=fake_segments)
    monkeypatch.setattr(je, "collect_episode_segments", collect_mock)

    job = je._Job("u1", "占位标题")
    await je._run_export(job, "p1", "e1")

    # collect_episode_segments 收到的是这一集的 ProjectEpisode 对象（而不是别的）
    collect_mock.assert_awaited_once()
    _, called_episode = collect_mock.await_args.args
    assert called_episode.id == "e1"

    assert job.error is None
    assert job.stage == "done"
    assert job.message == "已生成"
    assert job.percent == 100.0
    assert job.missing == []
    assert job.filename == "我的剧 - 第3集-剪映草稿.zip"
    assert job.file is not None and job.file.is_file()

    try:
        with zipfile.ZipFile(job.file) as zf:
            names = set(zf.namelist())
            assert names == {"draft_content.json", "draft_meta_info.json", "使用说明.txt"}
            draft = json.loads(zf.read("draft_content.json"))
            meta = json.loads(zf.read("draft_meta_info.json"))
            # 5s + 3s 两段首尾相接，时长应为 8_000_000 微秒（和 test_q1224 里对 build_jianying_draft
            # 本身的断言一致，这里只确认 API 层把 collect 到的段落原样传进去了）
            assert draft["duration"] == 8_000_000
            assert len(draft["tracks"][0]["segments"]) == 2
            assert meta["draft_name"] == "我的剧 - 第3集"
            readme = zf.read("使用说明.txt").decode("utf-8")
            assert "无" in readme  # 没有缺失片段时，占位文字是"无"
    finally:
        job.file.unlink(missing_ok=True)


@pytest.mark.asyncio
async def test_run_export_records_missing_segments_without_raising(sqlite_sessions, monkeypatch, tmp_path):
    """有缺片段时整段导出不应该失败——跳过缺的，job.missing 记下来，其余段正常打包。"""
    async with sqlite_sessions.begin() as session:
        session.add(Project(id="p1", user_id="u1", title="我的剧", config_json={}))
        session.add(ProjectEpisode(id="e1", project_id="p1", index=1))

    fake_segments = [
        Segment(index=1, duration=5.0, paths=[tmp_path / "a.mp4"]),
        Segment(index=2, duration=0.0, paths=[], reason="未出片"),
    ]
    monkeypatch.setattr(je, "collect_episode_segments", AsyncMock(return_value=fake_segments))

    job = je._Job("u1", "占位标题")
    await je._run_export(job, "p1", "e1")

    assert job.error is None
    assert job.stage == "done"
    assert job.missing == [{"index": 2, "reason": "未出片"}]
    assert job.file is not None and job.file.is_file()

    try:
        with zipfile.ZipFile(job.file) as zf:
            readme = zf.read("使用说明.txt").decode("utf-8")
            assert "未出片" in readme
    finally:
        job.file.unlink(missing_ok=True)


@pytest.mark.asyncio
async def test_export_download_round_trip_uses_actual_durations_and_skips_incomplete_clips(
    sqlite_sessions, monkeypatch, tmp_path,
):
    monkeypatch.setattr(storage, "static_root", lambda: tmp_path)
    app = FastAPI()
    app.include_router(je.router)

    async def session():
        async with sqlite_sessions() as db:
            yield db

    app.dependency_overrides[deps.get_session] = session
    app.dependency_overrides[deps.get_current_user] = lambda: SimpleNamespace(id="u")
    async with sqlite_sessions.begin() as db:
        db.add(Project(id="p", user_id="u", title="夜车：进站?", config_json={}))
        db.add(ProjectEpisode(id="ep", project_id="p", index=1))
        for index in (1, 2):
            db.add(ProjectClip(id=f"c{index}", project_id="p", episode_id="ep", index=index,
                               duration_sec=6, video_status="stale"))
        for index, duration in enumerate([2.2, 3.5, 2.0, None], 1):
            url = f"/static/{index}.mp4" if duration else None
            if url:
                (tmp_path / f"{index}.mp4").write_bytes(b"test")
                db.add(Asset(user_id="u", type="video", url=url, duration_sec=duration, width=320, height=180))
            db.add(ProjectFragment(project_id="p", episode_id="ep", index=index, clip_id="c1" if index <= 2 else "c2",
                                   video_url=url, duration_sec=3))
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        start = await client.post("/projects/p/episodes/ep/jianying-export")
        assert start.status_code == 200
        job_id = start.json()["job"]["id"]
        endpoint = f"/jianying-export/jobs/{job_id}"
        await asyncio.wait_for(asyncio.gather(*je._TASKS), timeout=5)
        status = (await client.get(endpoint)).json()
        assert status["done"] and not status["error"]
        artifact = je._JOBS[job_id].file
        response = await client.get(endpoint + "/file")
        assert response.status_code == 200
        assert job_id not in je._JOBS and not artifact.exists()
        assert (tmp_path / "1.mp4").is_file()
        assert status["missing"] == [{"index": 2, "reason": "部分分镜未出片"}]
        assert status["stale"] == [1]
        assert status["clip_count"] == 1 and status["duration_sec"] == 5.7
        assert "?" not in status["filename"]
        with zipfile.ZipFile(io.BytesIO(response.content)) as archive:
            draft = json.loads(archive.read("draft_content.json"))
            assert draft["duration"] == 5_700_000
            assert [(m["width"], m["height"]) for m in draft["materials"]["videos"]] == [(320, 180)] * 2
            assert [s["target_timerange"] for s in draft["tracks"][0]["segments"]] == [
                {"start": 0, "duration": 2_200_000}, {"start": 2_200_000, "duration": 3_500_000},
            ]


@pytest.mark.asyncio
async def test_run_export_raises_404_when_project_missing(sqlite_sessions, monkeypatch):
    """project_id 在后台任务真正跑起来时已经不存在了（比如被删）：_run_export 自己重新查一遍，
    不依赖进入请求时那个已经关闭的 session——这里验证它查不到项目时的行为。"""
    monkeypatch.setattr(je, "collect_episode_segments", AsyncMock(return_value=[]))
    job = je._Job("u1", "t")
    with pytest.raises(HTTPException) as exc:
        await je._run_export(job, "missing-project", "missing-episode")
    assert exc.value.status_code == 404


@pytest.mark.asyncio
async def test_run_export_raises_404_when_project_soft_deleted(sqlite_sessions, monkeypatch):
    async with sqlite_sessions.begin() as session:
        session.add(Project(id="p1", user_id="u1", status="deleted", config_json={}))
        session.add(ProjectEpisode(id="e1", project_id="p1", index=1))
    monkeypatch.setattr(je, "collect_episode_segments", AsyncMock(return_value=[]))

    job = je._Job("u1", "t")
    with pytest.raises(HTTPException) as exc:
        await je._run_export(job, "p1", "e1")
    assert exc.value.status_code == 404


@pytest.mark.asyncio
async def test_run_export_raises_404_when_episode_belongs_to_another_project(sqlite_sessions, monkeypatch):
    async with sqlite_sessions.begin() as session:
        session.add(Project(id="p1", user_id="u1", config_json={}))
        session.add(Project(id="p2", user_id="u1", config_json={}))
        session.add(ProjectEpisode(id="e1", project_id="p2", index=1))  # 属于 p2，不是 p1
    monkeypatch.setattr(je, "collect_episode_segments", AsyncMock(return_value=[]))

    job = je._Job("u1", "t")
    with pytest.raises(HTTPException) as exc:
        await je._run_export(job, "p1", "e1")
    assert exc.value.status_code == 404
