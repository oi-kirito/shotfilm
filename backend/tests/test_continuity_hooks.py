"""衔接台账挂接（comic.py 挂接点 A / B / C）：手动衔接类型、硬约束文本、生成后比对、同场切镜状态参考。"""

from types import SimpleNamespace

import pytest

from app.services.tasks.handlers import comic


def _project(junctions=None):
    return SimpleNamespace(id="p", config_json={"clip_junctions": junctions or {}})


def _shot(**extra):
    data = {
        "scene_name": "旧书店", "scene_time": "夜", "transition_type": "",
        "start_state": {"characters": [{"character_name": "林川", "position": "柜台后，坐在木凳上",
                                         "left_hand": "空手", "right_hand": "日记本"}], "props": []},
        "end_state": {"characters": [{"character_name": "林川", "position": "柜台后，坐在木凳上",
                                       "left_hand": "空手", "right_hand": "日记本"}], "props": []},
    }
    data.update(extra)
    return data


def test_override_is_read_from_project_config():
    project = _project({"c2": {"override": "continuous"}, "c3": {"override": "bogus"}})
    assert comic._junction_override_from(project, "c2") == "continuous"
    assert comic._junction_override_from(project, "c3") == ""
    assert comic._junction_override_from(project, "missing") == ""
    assert comic._junction_override_from(SimpleNamespace(config_json=None), "c2") == ""


@pytest.mark.asyncio
async def test_manual_kind_controls_previous_frame_dependency():
    class Session:
        def __init__(self, override):
            self.override = override

        async def get(self, _model, _key):
            return _project({"c2": {"override": self.override}})

    current = SimpleNamespace(id="c2", project_id="p", shots=[{"transition_type": "cut"}])
    previous = SimpleNamespace(id="c1", video_status="ready")
    assert await comic._requires_previous_frame(Session("continuous"), current, previous) is True
    assert await comic._requires_previous_frame(Session("scene_change"), current, previous) is False
    # 没有手动指定：按原来的分镜规则（声明了 cut → 不接）
    assert await comic._requires_previous_frame(Session(""), current, previous) is False


def test_batch_context_builds_brief_and_keys_without_database():
    clip = SimpleNamespace(id="c2")
    members = [SimpleNamespace(continuity_key="7")]
    previous_members = [SimpleNamespace(continuity_key="7")]
    context = comic._batch_continuity_context(_project(), clip, members, previous_members, [_shot()])
    assert context["prev_key"] == context["cur_key"] == "7"
    assert "连续性台账" in context["brief"] and "同机位连续" in context["brief"]
    assert "林川" in context["brief"]
    empty = comic._batch_continuity_context(_project(), clip, members, [], [])
    assert empty["brief"] == ""


def test_repair_notes_flag_posture_jump_only_as_hard_conflict():
    previous = [_shot()]
    standing = _shot()
    for edge in ("start_state", "end_state"):
        standing[edge]["characters"][0]["position"] = "柜台后，站着"
    notes = comic._continuity_repair_notes([standing], previous, {"override": "", "prev_key": "", "cur_key": ""})
    assert any("姿态" in note for note in notes)
    assert comic._continuity_repair_notes([_shot()], previous, {}) == []
    # 坏数据不影响主流程
    assert comic._continuity_repair_notes(None, None, {}) == []


@pytest.mark.asyncio
async def test_cut_state_reference_only_for_same_scene_cut(monkeypatch):
    async def key(*_args, **_kwargs):
        return ""

    async def tail(*_args, **_kwargs):
        return "/static/c1_tail.jpg"

    monkeypatch.setattr(comic, "_clip_edge_continuity_key", key)
    monkeypatch.setattr(comic, "_prev_clip_last_frame", tail)
    monkeypatch.setattr(comic.storage, "absolute_url", lambda url: "http://host" + url)
    prompt = "\n".join(f"{name}:\nx" for name in (
        "subject_definitions", "summary", "retention_analysis", "detailed_description",
        "overall_soundscape", "non_diegetic_music"))
    previous = SimpleNamespace(id="c1", video_status="ready", shots=[_shot()])
    current = SimpleNamespace(id="c2", shots=[_shot(transition_type="cut")])
    handler = comic.ComicRenderEpisode()
    args = dict(enabled=True, asset_images=["http://host/a.png"], limit=9, prompt=prompt, project=_project())
    ref = await handler._cut_state_reference(None, current, previous, [], **args)
    assert ref == "http://host/static/c1_tail.jpg"
    # 角色原图已裁成肖像，原图作为附加图重复出现时不应挤掉同场状态参考。
    members = [SimpleNamespace(ref_image_urls=["/original.png"])]
    two = {**args, "limit": 2}
    assert await handler._cut_state_reference(None, current, previous, members, **two, extra_images=[]) == ref
    assert await handler._cut_state_reference(
        None, current, previous, members, **two, extra_images=["http://host/original.png"]
    ) is None
    # 换场不给；参考图满了不给（不挤掉身份参考）；上一镜过期不给；未启用不给
    changed = SimpleNamespace(id="c2", shots=[_shot(scene_name="街口", transition_type="scene_change",
                                                    transition_reason="原文：他走出书店")])
    assert await handler._cut_state_reference(None, changed, previous, [], **args) is None
    assert await handler._cut_state_reference(None, current, previous, [], **{**args, "limit": 1}) is None
    stale = SimpleNamespace(id="c1", video_status="stale", shots=[_shot()])
    assert await handler._cut_state_reference(None, current, stale, [], **args) is None
    assert await handler._cut_state_reference(None, current, previous, [], **{**args, "enabled": False}) is None
