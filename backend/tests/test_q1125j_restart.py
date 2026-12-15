"""q1125j（11-25 打磨 6 · 工作台）：「生成分镜」加「从头拆（丢掉已拆好的段）」。

- 只读接口 / 汇总：这一集有没有能接着用的拆镜断点、已拆好几段；
- 拆镜请求带 from_scratch=true 时，先清掉这一集的 storyboard_checkpoints 再拆；
- 默认（不传 / false）照旧接着拆。

全部用替身，不调用任何模型 / 云机接口，不碰真实数据库。
"""
import asyncio
import time
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from app.api import projects as projects_api
from app.services.tasks.handlers import comic


def _ck(done: int, total: int, at: float | None = None) -> dict:
    return {
        "sig": "s",
        "batches": [[f"段{i}", f"方向{i}"] for i in range(total)],
        "done": {str(i): [{"prompt": f"镜{i}"}] for i in range(done)},
        "at": time.time() if at is None else at,
    }


# ---------------------------------------------------------------- 1. 汇总（给前端看的）

def test_summary_available_with_kept_segments():
    cfg = {"storyboard_checkpoints": {"ep1": _ck(8, 12)}}
    out = comic.storyboard_ckpt_summary(cfg, "ep1")
    assert out["available"] is True and out["done"] == 8 and out["total"] == 12
    assert out["saved_at"]


@pytest.mark.parametrize("cfg", [
    {},
    {"storyboard_checkpoints": {}},
    {"storyboard_checkpoints": {"other": _ck(3, 5)}},  # 别的集的断点不算
    {"storyboard_checkpoints": {"ep1": _ck(0, 5)}},  # 只规划了、一段都没拆好
    {"storyboard_checkpoints": {"ep1": _ck(3, 5, at=time.time() - 25 * 3600)}},  # 过了 24 小时
    {"storyboard_checkpoints": {"ep1": {"batches": "坏数据", "done": {}, "at": time.time()}}},
    {"storyboard_checkpoints": "坏数据"},
])
def test_summary_not_available(cfg):
    out = comic.storyboard_ckpt_summary(cfg, "ep1")
    assert out == {"available": False, "done": 0, "total": 0, "saved_at": None}


def test_summary_ignores_out_of_range_keys():
    ck = _ck(2, 3)
    ck["done"]["9"] = []  # 段号超出总段数的脏键不算进「已保留」
    out = comic.storyboard_ckpt_summary({"storyboard_checkpoints": {"ep1": ck}}, "ep1")
    assert out["done"] == 2 and out["total"] == 3


# ---------------------------------------------------------------- 2. from_scratch 清断点

def _project(points: dict):
    return SimpleNamespace(config_json={"stage": "video", "storyboard_checkpoints": points})


def test_restart_clears_only_this_episode():
    project = _project({"ep1": _ck(8, 12), "ep2": _ck(1, 4)})
    session = SimpleNamespace(commit=AsyncMock())
    cleared = asyncio.run(comic.storyboard_restart_if_asked(session, project, "ep1", True))
    assert cleared is True
    points = project.config_json["storyboard_checkpoints"]
    assert "ep1" not in points and "ep2" in points  # 别的集的断点留着
    assert project.config_json["stage"] == "video"  # 其他配置不动
    session.commit.assert_awaited()


def test_restart_last_checkpoint_removes_key():
    project = _project({"ep1": _ck(2, 3)})
    session = SimpleNamespace(commit=AsyncMock())
    asyncio.run(comic.storyboard_restart_if_asked(session, project, "ep1", True))
    assert "storyboard_checkpoints" not in project.config_json


@pytest.mark.parametrize("flag", [False, None, 0])
def test_no_restart_keeps_checkpoint(flag):
    project = _project({"ep1": _ck(8, 12)})
    session = SimpleNamespace(commit=AsyncMock())
    cleared = asyncio.run(comic.storyboard_restart_if_asked(session, project, "ep1", flag))
    assert cleared is False
    assert "ep1" in project.config_json["storyboard_checkpoints"]
    session.commit.assert_not_awaited()


def test_restart_without_checkpoint_is_noop():
    project = SimpleNamespace(config_json={"stage": "video"})
    session = SimpleNamespace(commit=AsyncMock())
    assert asyncio.run(comic.storyboard_restart_if_asked(session, project, "ep1", True)) is False
    session.commit.assert_not_awaited()


# ---------------------------------------------------------------- 3. 接口

def test_request_body_default_and_flag():
    assert projects_api.StoryboardRestartIn().from_scratch is False
    body = projects_api.StoryboardRestartIn(force=True, from_scratch=True)
    assert body.force is True and body.from_scratch is True


def _patch_api(monkeypatch, project):
    monkeypatch.setattr(projects_api, "_own", AsyncMock(return_value=project))
    create = AsyncMock(return_value=SimpleNamespace(id="t1"))
    monkeypatch.setattr(projects_api, "task_svc", SimpleNamespace(create_task=create))
    monkeypatch.setattr(projects_api, "_text_only_models", lambda cfg, model: {"text_generation": model})
    monkeypatch.setattr(projects_api, "task_out", lambda task: {"id": task.id})
    return create


@pytest.mark.parametrize("flag", [True, False])
def test_generate_storyboard_passes_from_scratch(monkeypatch, flag):
    project = SimpleNamespace(id="p1", config_json={})
    episode = SimpleNamespace(id="ep1", project_id="p1", script_text="第一场 ……")
    session = SimpleNamespace(get=AsyncMock(return_value=episode))
    create = _patch_api(monkeypatch, project)
    body = projects_api.StoryboardRestartIn(model_str="m", from_scratch=flag)
    out = asyncio.run(projects_api.generate_storyboard("p1", "ep1", body, object(), session))
    assert out == {"task": {"id": "t1"}}
    payload = create.await_args.kwargs["payload"]
    assert payload["from_scratch"] is flag
    assert create.await_args.kwargs["task_type"] == "generate_storyboard"
    assert payload["episode_id"] == "ep1" and payload["force"] is False


def test_checkpoint_endpoint(monkeypatch):
    project = SimpleNamespace(id="p1", config_json={"storyboard_checkpoints": {"ep1": _ck(8, 12)}})
    episode = SimpleNamespace(id="ep1", project_id="p1")
    session = SimpleNamespace(get=AsyncMock(return_value=episode))
    _patch_api(monkeypatch, project)
    out = asyncio.run(projects_api.storyboard_checkpoint("p1", "ep1", object(), session))
    assert out["available"] is True and out["done"] == 8 and out["total"] == 12


def test_checkpoint_endpoint_other_project_episode_404(monkeypatch):
    from fastapi import HTTPException

    project = SimpleNamespace(id="p1", config_json={})
    session = SimpleNamespace(get=AsyncMock(return_value=SimpleNamespace(id="ep1", project_id="p2")))
    _patch_api(monkeypatch, project)
    with pytest.raises(HTTPException) as err:
        asyncio.run(projects_api.storyboard_checkpoint("p1", "ep1", object(), session))
    assert err.value.status_code == 404
