"""用户明确发起生成：先恢复失败预算，再建出片任务。

实测片段 7 的 `failed_hard` 状态让 `render_episode` 在候选筛选时直接空跑成 0/1，
任务一秒成功但根本没有提交视频模型。整集生成也必须恢复旧失败，否则会空跑成 0/N。
"""

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from app.api import projects
from app.schemas import RenderEpisodeIn, RenderFragmentIn


@pytest.fixture(autouse=True)
def isolate_render_budget_tests(monkeypatch):
    # Episode locking and overlap are exercised with a real session in
    # test_episode_continuation; these doubles isolate render budget recovery.
    monkeypatch.setattr(projects, "_ensure_episode_render_idle", AsyncMock())
    monkeypatch.setattr(projects, "resync_ai_character_voices", AsyncMock())


class _Rows:
    def __init__(self, rows):
        self.rows = rows

    def scalars(self):
        return self

    def all(self):
        return self.rows


class FakeSession:
    def __init__(self, results):
        self.results = list(results)
        self.flushes = 0
        self.get_calls = 0

    async def get(self, model, key):
        self.get_calls += 1
        return SimpleNamespace(id="ep1", project_id="p1")

    async def execute(self, stmt):
        return _Rows(self.results.pop(0))

    async def flush(self):
        self.flushes += 1


def _fragment(**over):
    base = dict(
        id="f1",
        project_id="p1",
        episode_id="ep1",
        clip_id="c1",
        status="failed_hard",
        task_id="old-task",
        attempts=3,
        video_url=None,
    )
    base.update(over)
    return SimpleNamespace(**base)


@pytest.mark.asyncio
async def test_single_rerender_keeps_project_image_model_for_first_frame(monkeypatch):
    captured = {}
    fragment = _fragment()

    class FragmentSession:
        async def get(self, model, key):
            return fragment

    async def own(*args, **kw):
        return SimpleNamespace(
            id="p1", config_json={
                "image_model": "agnes:agnes-image-2.5-flash",
                "video_model": "old:video",
                "aspect_ratio": "9:16",
            },
        )

    async def create_task(sess, user, **kw):
        captured.update(kw)
        return SimpleNamespace(id="task1")

    monkeypatch.setattr(projects, "_own", own)
    monkeypatch.setattr(projects.task_svc, "create_task", create_task)
    monkeypatch.setattr(projects, "task_out", lambda task: {"id": task.id})
    await projects.render_fragment(
        "p1", "ep1", "f1", SimpleNamespace(id="owner"), FragmentSession(),
        RenderFragmentIn(model_str="ag2:agnes-video-2.5-flash"),
    )
    assert captured["payload"]["models"] == {
        "image_generation": "agnes:agnes-image-2.5-flash",
        "video_generation": "ag2:agnes-video-2.5-flash",
    }
    assert captured["payload"]["fragment_ids"] == ["f1"]


@pytest.mark.asyncio
async def test_explicit_scoped_reset_uses_rerender_handler(monkeypatch):
    session = FakeSession([[], []])
    captured = {}

    async def own(*args, **kwargs):
        return SimpleNamespace(id="p1", config_json={"aspect_ratio": "9:16"})

    async def create_task(sess, user, **kwargs):
        captured.update(kwargs)
        return SimpleNamespace(id="task1")

    monkeypatch.setattr(projects, "_own", own)
    monkeypatch.setattr(projects.task_svc, "create_task", create_task)
    monkeypatch.setattr(projects, "task_out", lambda task: {"id": task.id})
    await projects.render_episode(
        "p1", "ep1",
        RenderEpisodeIn(fragment_ids=["f1", "f2"], reset=True),
        SimpleNamespace(id="owner"), session,
    )
    assert captured["task_type"] == "render_fragment"
    assert captured["payload"]["fragment_ids"] == ["f1", "f2"]
    assert captured["payload"]["reset"] is True


@pytest.mark.asyncio
async def test_explicit_failed_clip_gets_a_fresh_render_budget(monkeypatch):
    frag = _fragment()
    clip = SimpleNamespace(
        id="c1",
        project_id="p1",
        episode_id="ep1",
        video_status="failed_hard",
        video_url=None,
    )
    session = FakeSession([[frag], [clip]])
    captured = {}

    async def own(*args, **kw):
        return SimpleNamespace(id="p1", config_json={"aspect_ratio": "9:16"})

    async def create_task(sess, user, **kw):
        captured.update(kw)
        return SimpleNamespace(id="task1")

    monkeypatch.setattr(projects, "_own", own)
    monkeypatch.setattr(projects.task_svc, "create_task", create_task)
    monkeypatch.setattr(projects, "task_out", lambda task: {"id": task.id})

    out = await projects.render_episode(
        "p1",
        "ep1",
        RenderEpisodeIn(fragment_ids=["f1"], mode="video"),
        SimpleNamespace(id="owner"),
        session,
    )

    assert frag.status == "pending"
    assert frag.task_id is None
    assert frag.attempts == 0
    assert clip.video_status == "pending"
    assert session.flushes == 1
    assert captured["task_type"] == "render_episode"
    assert captured["payload"]["fragment_ids"] == ["f1"]
    assert out == {"task": {"id": "task1"}}


@pytest.mark.asyncio
async def test_explicit_failed_clip_keeps_old_video_playable(monkeypatch):
    frag = _fragment(status="failed_hard", video_url=None)
    clip = SimpleNamespace(
        id="c1",
        project_id="p1",
        episode_id="ep1",
        video_status="failed_hard",
        video_url="/static/generated/old.mp4",
    )
    session = FakeSession([[frag], [clip]])

    async def own(*args, **kw):
        return SimpleNamespace(id="p1", config_json={})

    async def create_task(sess, user, **kw):
        return SimpleNamespace(id="task1")

    monkeypatch.setattr(projects, "_own", own)
    monkeypatch.setattr(projects.task_svc, "create_task", create_task)
    monkeypatch.setattr(projects, "task_out", lambda task: {"id": task.id})

    await projects.render_episode(
        "p1",
        "ep1",
        RenderEpisodeIn(fragment_ids=["f1"]),
        SimpleNamespace(id="owner"),
        session,
    )

    assert clip.video_url == "/static/generated/old.mp4"
    assert clip.video_status == "stale"


@pytest.mark.asyncio
async def test_explicit_clip_revives_when_member_failed_and_clip_failed_hard(monkeypatch):
    frag = _fragment(status="failed", video_url=None)
    clip = SimpleNamespace(
        id="c1",
        project_id="p1",
        episode_id="ep1",
        video_status="failed_hard",
        video_url=None,
    )
    session = FakeSession([[frag], [clip]])

    async def own(*args, **kw):
        return SimpleNamespace(id="p1", config_json={})

    async def create_task(sess, user, **kw):
        return SimpleNamespace(id="task1")

    monkeypatch.setattr(projects, "_own", own)
    monkeypatch.setattr(projects.task_svc, "create_task", create_task)
    monkeypatch.setattr(projects, "task_out", lambda task: {"id": task.id})

    await projects.render_episode(
        "p1",
        "ep1",
        RenderEpisodeIn(fragment_ids=["f1"]),
        SimpleNamespace(id="owner"),
        session,
    )

    assert frag.status == "pending"
    assert clip.video_status == "pending"


@pytest.mark.asyncio
async def test_auto_episode_revives_all_previous_hard_failures(monkeypatch):
    frag = _fragment()
    clip = SimpleNamespace(
        id="c1",
        project_id="p1",
        episode_id="ep1",
        video_status="failed_hard",
        video_url=None,
    )
    session = FakeSession([[frag], [clip]])
    captured = {}

    async def own(*args, **kw):
        return SimpleNamespace(
            id="p1",
            config_json={
                "text_model": "text-model",
                "image_model": "image-model",
                "video_model": "video-model",
            },
        )

    async def create_task(sess, user, **kw):
        captured.update(kw)
        return SimpleNamespace(id="task1")

    monkeypatch.setattr(projects, "_own", own)
    monkeypatch.setattr(projects.task_svc, "create_task", create_task)
    monkeypatch.setattr(projects, "task_out", lambda task: {"id": task.id})

    await projects.auto_episode(
        "p1",
        "ep1",
        RenderEpisodeIn(mode="video"),
        SimpleNamespace(id="owner"),
        session,
    )

    assert frag.status == "pending"
    assert frag.task_id is None
    assert frag.attempts == 0
    assert clip.video_status == "pending"
    assert session.flushes == 1
    assert captured["task_type"] == "auto_episode"
    assert captured["payload"]["episode_id"] == "ep1"


@pytest.mark.asyncio
async def test_auto_episode_from_clip_only_revives_and_renders_tail(monkeypatch):
    frag5 = _fragment(id="f5", clip_id="c5")
    frag6 = _fragment(id="f6", clip_id="c6")
    clip5 = SimpleNamespace(
        id="c5",
        project_id="p1",
        episode_id="ep1",
        video_status="failed_hard",
        video_url=None,
    )
    clip6 = SimpleNamespace(
        id="c6",
        project_id="p1",
        episode_id="ep1",
        video_status="failed_hard",
        video_url=None,
    )
    session = FakeSession([["f5", "f6"], [frag5, frag6], [clip5, clip6]])
    captured = {}

    async def own(*args, **kw):
        return SimpleNamespace(id="p1", config_json={})

    async def create_task(sess, user, **kw):
        captured.update(kw)
        return SimpleNamespace(id="task1")

    monkeypatch.setattr(projects, "_own", own)
    monkeypatch.setattr(projects.task_svc, "create_task", create_task)
    monkeypatch.setattr(projects, "task_out", lambda task: {"id": task.id})

    await projects.auto_episode(
        "p1",
        "ep1",
        RenderEpisodeIn(
            mode="video",
            fresh=True,
            reuse_prompts=False,
            start_clip_index=5,
        ),
        SimpleNamespace(id="owner"),
        session,
    )

    assert captured["payload"]["fragment_ids"] == ["f5", "f6"]
    assert captured["payload"]["start_clip_index"] == 5
    assert captured["payload"]["fresh"] is False
    assert captured["payload"]["reuse_prompts"] is False
    assert frag5.status == "pending"
    assert frag6.status == "pending"
    assert clip5.video_status == "pending"
    assert clip6.video_status == "pending"
