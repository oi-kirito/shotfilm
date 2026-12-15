"""11-26：「连续生成」每轮都往后看，后来才写好提示词的段也能接上；下一段提示词正在写时先等它。"""

from types import SimpleNamespace

import pytest

from app.services.tasks.handlers import comic


def _episode(prompts):
    clips = [
        SimpleNamespace(id=f"c{i}", index=i, prompt=p, video_status="idle")
        for i, p in enumerate(prompts, start=1)
    ]
    fragments = [SimpleNamespace(id=f"f{i}", clip_id=f"c{i}", clip_index=i) for i in range(1, len(prompts) + 1)]
    return clips, fragments


def _patch(monkeypatch, *, other=None, follows=True, writing=()):
    async def other_scope(*_a, **_k):
        return set(other or ())

    async def follows_tail(_session, clip, prev, members=None):
        return follows(clip) if callable(follows) else follows

    async def being_written(_session, _ctx, _episode_id, clip_id):
        return clip_id in writing

    monkeypatch.setattr(comic, "_other_render_scope", other_scope)
    monkeypatch.setattr(comic, "_follows_previous_tail", follows_tail)
    monkeypatch.setattr(comic, "_prompt_being_written", being_written)


@pytest.mark.asyncio
async def test_prompt_written_later_is_picked_up(monkeypatch):
    clips, fragments = _episode(["a", "b", "", "d"])
    _patch(monkeypatch, writing={"c3"})
    ids, waiting = await comic._extend_follow_chain(None, None, "ep", clips, fragments, {"f1"})
    assert ids == {"f1", "f2"}
    assert waiting == 3  # 片段 03 正在写提示词：先等，不结束


@pytest.mark.asyncio
async def test_no_prompt_and_nobody_writing_stops_without_waiting(monkeypatch):
    clips, fragments = _episode(["a", "", "c"])
    _patch(monkeypatch)
    ids, waiting = await comic._extend_follow_chain(None, None, "ep", clips, fragments, {"f1"})
    assert ids == {"f1"}
    assert waiting is None


@pytest.mark.asyncio
async def test_clip_not_taking_tail_is_still_rendered_when_not_rendered_yet(monkeypatch):
    # 11-26（用户选 A）：换场 / 切镜的段也接着出——还没出过片就带进来，按顺序排队
    clips, fragments = _episode(["a", "b", "c", "d"])
    _patch(monkeypatch, follows=lambda clip: clip.id != "c3")
    ids, waiting = await comic._extend_follow_chain(None, None, "ep", clips, fragments, {"f1"})
    assert ids == {"f1", "f2", "f3", "f4"}
    assert waiting is None


@pytest.mark.asyncio
async def test_ready_clip_not_taking_tail_is_skipped(monkeypatch):
    clips, fragments = _episode(["a", "b", "c", "d"])
    clips[2].video_status = "ready"
    _patch(monkeypatch, follows=lambda clip: clip.id != "c3")
    ids, _waiting = await comic._extend_follow_chain(None, None, "ep", clips, fragments, {"f1"})
    assert ids == {"f1", "f2", "f4"}  # 已经出好的换场段不重出、不花钱，链越过它


@pytest.mark.asyncio
async def test_stale_clip_not_taking_tail_stops_and_says_why(monkeypatch):
    clips, fragments = _episode(["a", "b", "c", "d"])
    clips[2].video_status = "stale"
    _patch(monkeypatch, follows=lambda clip: clip.id != "c3")
    notes = []
    ids, _waiting = await comic._extend_follow_chain(None, None, "ep", clips, fragments, {"f1"}, notes)
    assert ids == {"f1", "f2"}
    assert notes and "片段 03" in notes[0] and "过期" in notes[0]


@pytest.mark.asyncio
async def test_clip_owned_by_other_render_task_is_not_taken(monkeypatch):
    clips, fragments = _episode(["a", "b", "c"])
    _patch(monkeypatch, other={"f2"})
    ids, waiting = await comic._extend_follow_chain(None, None, "ep", clips, fragments, {"f1"})
    assert ids == {"f1"}  # 别的出片任务在出片段 02：不带进来，免得同一段出两遍


@pytest.mark.asyncio
async def test_rendering_clip_is_not_taken(monkeypatch):
    clips, fragments = _episode(["a", "b"])
    clips[1].video_status = "rendering"
    _patch(monkeypatch)
    ids, _waiting = await comic._extend_follow_chain(None, None, "ep", clips, fragments, {"f1"})
    assert ids == {"f1"}
