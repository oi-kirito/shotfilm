import copy
import json
from types import SimpleNamespace

import pytest

from app.services import scene_direction as direction
from app.services.tasks.context import HandlerError
from app.services.tasks.handlers import comic


def plan():
    return {
        "scenes": [{
            "scene_id": "S1", "scene_name": "地牢",
            "layout": "父亲在木栅栏内，女儿在栅栏外",
            "axis": "父女连线，摄影机始终在门口这一侧",
            "lighting": "窗光从父亲身后照入，油灯在女儿右后方",
            "eyelines": {"父亲": "right", "女儿": "left"},
        }],
        "shots": [
            {
                "clip_index": 1, "shot_index": 1, "scene_id": "S1",
                "coverage": "ots", "subject": "父亲", "camera_side": "A",
                "gaze_direction": "right", "foreground_character": "女儿",
                "shoulder": "left", "foreground_side": "right",
                "cut_reason": "父亲说出认罪，观察女儿接收前的表情",
            },
            {
                "clip_index": 2, "shot_index": 1, "scene_id": "S1",
                "coverage": "reaction", "subject": "女儿", "camera_side": "A",
                "gaze_direction": "left", "foreground_character": "",
                "shoulder": "", "foreground_side": "",
                "cut_reason": "接收父亲的话，女儿从震惊到心疼",
            },
        ],
    }


def test_plan_requires_complete_shot_coverage():
    value = plan()
    value["shots"].pop()
    with pytest.raises(ValueError, match="镜头"):
        direction.validate_plan(value, {(1, 1), (2, 1)}, {"父亲", "女儿", "地牢"})


def test_known_pair_in_relationship_shot_is_not_an_invented_subject():
    value = plan()
    value["shots"][0].update(coverage="two_shot", subject="父亲、女儿", foreground_character="", shoulder="", foreground_side="")
    direction.normalize_group_subjects(value, {"父亲", "女儿"})
    assert value["shots"][0]["subject"] == ""
    direction.validate_plan(value, {(1, 1), (2, 1)}, {"父亲", "女儿", "地牢"})


def test_unknown_member_of_pair_still_fails_with_actionable_error():
    value = plan()
    value["shots"][0].update(coverage="two_shot", subject="父亲、陌生人")
    direction.normalize_group_subjects(value, {"父亲", "女儿"})
    with pytest.raises(ValueError, match="未知主体.*陌生人.*允许的完整资产名"):
        direction.validate_plan(value, {(1, 1), (2, 1)}, {"父亲", "女儿", "地牢"})


@pytest.mark.parametrize("field,value", [
    ("camera_side", "B"), ("gaze_direction", "left"),
    ("foreground_character", "路人"), ("shoulder", ""),
    ("foreground_side", ""), ("subject", "女儿"),
])
def test_invalid_axis_eyeline_or_ots_is_rejected(field, value):
    value_plan = plan()
    value_plan["shots"][0][field] = value
    with pytest.raises(ValueError):
        direction.validate_plan(value_plan, {(1, 1), (2, 1)}, {"父亲", "女儿", "地牢"})


def test_eyeline_error_identifies_shot_subject_and_both_values():
    value = plan()
    value["shots"][0]["gaze_direction"] = "left"
    with pytest.raises(ValueError) as error:
        direction.validate_plan(value, {(1, 1), (2, 1)}, {"父亲", "女儿", "地牢"})
    assert "分镜1镜头1" in str(error.value)
    assert "主体父亲" in str(error.value)
    assert "实际left" in str(error.value)
    assert "场景约定right" in str(error.value)


def test_action_category_reports_exact_shot_and_legal_coverage():
    value = plan()
    value["shots"][0]["coverage"] = "action"
    with pytest.raises(ValueError) as error:
        direction.validate_plan(value, {(1, 1), (2, 1)}, {"父亲", "女儿", "地牢"})
    message = str(error.value)
    for detail in ("分镜1镜头1", "coverage='action'", "single", "two_shot", "不改剧情"):
        assert detail in message


@pytest.mark.parametrize("field,value,detail", [
    ("scene_id", "S99", "引用未知场次"),
    ("cut_reason", " ", "cut_reason为空"),
])
def test_scene_and_cut_reason_errors_identify_the_exact_shot(field, value, detail):
    value_plan = plan()
    value_plan["shots"][0][field] = value
    with pytest.raises(ValueError) as error:
        direction.validate_plan(value_plan, {(1, 1), (2, 1)}, {"父亲", "女儿", "地牢"})
    assert "分镜1镜头1" in str(error.value)
    assert detail in str(error.value)


def test_missing_character_eyeline_identifies_the_shot_and_missing_mapping():
    value = plan()
    value["scenes"][0]["eyelines"].pop("父亲")
    with pytest.raises(ValueError) as error:
        direction.validate_plan(value, {(1, 1), (2, 1)}, {"父亲", "女儿", "地牢"})
    message = str(error.value)
    for detail in ("分镜1镜头1", "场次S1", "主体父亲", "eyelines", "父亲"):
        assert detail in message


def test_missing_subject_does_not_masquerade_as_a_missing_scene_eyeline():
    value = plan()
    value["shots"][1]["subject"] = ""
    with pytest.raises(ValueError, match="分镜2镜头1.*主体为空"):
        direction.validate_plan(value, {(1, 1), (2, 1)}, {"父亲", "女儿", "地牢"})


@pytest.mark.parametrize("coverage", ["single", "reaction", "two_shot"])
@pytest.mark.parametrize("gaze", ["up", "down"])
def test_vertical_attention_does_not_cross_horizontal_dialogue_axis(coverage, gaze):
    value = plan()
    value["shots"] = [{
        **value["shots"][0], "coverage": coverage, "gaze_direction": gaze,
        "foreground_character": "", "shoulder": "", "foreground_side": "",
        "cut_reason": "低头查看自己的手，或抬头看高处气窗",
    }]
    direction.validate_plan(value, {(1, 1)}, {"父亲", "女儿", "地牢"})


def test_truncated_repair_reports_missing_shots_before_eyeline_errors():
    value = plan()
    value["shots"][0]["gaze_direction"] = "down"
    value["shots"].pop()
    with pytest.raises(ValueError, match="应有2.*实际1"):
        direction.validate_plan(value, {(1, 1), (2, 1)}, {"父亲", "女儿", "地牢"})


def test_single_shot_can_turn_to_environment_without_moving_camera_across_axis():
    value = plan()
    value["shots"] = [{
        **value["shots"][0], "coverage": "single", "gaze_direction": "left",
        "foreground_character": "", "shoulder": "", "foreground_side": "",
        "cut_reason": "角色转头查看左侧墙上的刻痕，摄影机仍在A侧",
    }]
    direction.validate_plan(value, {(1, 1)}, {"父亲", "女儿", "地牢"})


@pytest.mark.parametrize("eyelines,detail", [
    (["父亲", "女儿"], "实际为list"),
    ({"狱卒": "right"}, "狱卒"),
    ({"父亲": "朝向女儿"}, "朝向女儿"),
    ({"父亲": ["left", "right"]}, "单个值"),
])
def test_invalid_scene_eyelines_report_exact_problem(eyelines, detail):
    value = plan()
    value["scenes"][0]["eyelines"] = eyelines
    with pytest.raises(ValueError) as error:
        direction.validate_plan(value, {(1, 1), (2, 1)}, {"父亲", "女儿", "地牢"})
    assert "场景视线表无效：场次S1" in str(error.value)
    assert detail in str(error.value)


@pytest.mark.parametrize("label,canonical", [
    ("左", "left"), ("右", "right"), ("上", "up"), ("下", "down"),
    ("无", "none"), (" RIGHT ", "right"),
])
def test_gaze_normalization_preserves_unambiguous_direction(label, canonical):
    value = plan()
    value["scenes"][0]["eyelines"]["父亲"] = label
    value["shots"][0]["gaze_direction"] = label
    direction.normalize_gaze_labels(value)
    assert value["scenes"][0]["eyelines"]["父亲"] == canonical
    assert value["shots"][0]["gaze_direction"] == canonical


def test_gaze_normalization_does_not_guess_ambiguous_direction():
    value = plan()
    value["scenes"][0]["eyelines"]["父亲"] = "左或右"
    direction.normalize_gaze_labels(value)
    with pytest.raises(ValueError, match="单个值"):
        direction.validate_plan(value, {(1, 1), (2, 1)}, {"父亲", "女儿", "地牢"})


def test_directed_shots_cannot_silently_change_the_plan():
    expected = direction.clip_directions(plan(), 1)
    shot = {"direction": {**expected[0], "camera_side": "B"}}
    with pytest.raises(ValueError, match="机位方案"):
        direction.bind_directions([shot], expected)


def test_ots_requires_both_subject_and_foreground_in_frame():
    expected = direction.clip_directions(plan(), 1)
    shot = {
        "direction": expected[0],
        "character_states": [{"character_name": "父亲"}],
    }
    with pytest.raises(ValueError, match="入画"):
        direction.bind_directions([shot], expected)


def test_direction_reaches_markdown_first_frame_and_video():
    expected = direction.clip_directions(plan(), 1)
    shot = {
        "direction": copy.deepcopy(expected[0]),
        "character_states": [{"character_name": name} for name in ("父亲", "女儿")],
        "shot_number": 1, "start_sec": 0.0, "end_sec": 5.0,
        "performance_flow": ["父亲凝视女儿", "压低声音说话"],
    }
    direction.bind_directions([shot], expected)
    from app.services.clip_prompt import render_clip_markdown

    rendered = [
        render_clip_markdown(index=1, shots=[shot]),
        comic._shot_first_frame_prompt(shot),
        comic._shot_video_prompt(shot),
        comic._assemble_h3_prompt(
            shots=[shot], base_settings=None, project=None, duration=5,
            dialogue=[], voiceover=[], assets=[], doc_prompt=None, fallback_prompt="",
        ),
    ]
    for text in rendered:
        assert "女儿的左肩" in text
        assert "画面右侧前景" in text
        assert "父亲" in text and "向画面右侧" in text
        assert "窗光" in text and "木栅栏" in text


def test_single_clip_context_includes_adjacent_reaction_without_generating_it():
    context = direction.direction_context(plan(), [1])
    assert "相邻镜头仅供承接不输出" in context
    assert "接收父亲的话" in context


def test_new_coverage_never_reuses_previous_composition():
    shots = [
        {"scene_name": "地牢", "direction": direction.clip_directions(plan(), 1)[0],
         "character_states": [{"character_name": name} for name in ("父亲", "女儿")]}
    ]
    previous = SimpleNamespace(shots=shots)
    current = SimpleNamespace(shots=copy.deepcopy(shots))
    assert comic.can_reuse_previous_frame(current, previous)
    current.shots[0]["direction"]["shoulder"] = "right"
    assert not comic.can_reuse_previous_frame(current, previous)


def test_legacy_shots_remain_usable_without_direction():
    direction.bind_directions([{"shot_size": "近景"}], [])
    assert direction.direction_text({}) == ""


CAMERA_CASES = [
    pytest.param("establishing", "", "none", "", "", "", "A", id="establishing"),
    pytest.param("two_shot", "", "none", "", "", "", "A", id="two-shot"),
    pytest.param("ots", "父亲", "right", "女儿", "left", "right", "A", id="ots-left-shoulder"),
    pytest.param("ots", "女儿", "left", "父亲", "right", "left", "A", id="ots-right-shoulder"),
    pytest.param("single", "父亲", "right", "", "", "", "A", id="single-forward"),
    pytest.param("single", "女儿", "left", "", "", "", "A", id="single-reverse"),
    pytest.param("reaction", "女儿", "left", "", "", "", "A", id="listener-reaction"),
    pytest.param("insert", "血字条", "none", "", "", "", "A", id="prop-insert"),
    pytest.param("establishing", "", "none", "", "", "", "neutral", id="neutral-axis"),
]


@pytest.mark.parametrize(
    "coverage,subject,gaze,foreground,shoulder,side,camera_side", CAMERA_CASES,
)
def test_nine_camera_cases_reach_all_outputs_and_reject_changed_framing(
    coverage, subject, gaze, foreground, shoulder, side, camera_side,
):
    value = plan()
    value["shots"] = [{
        **value["shots"][0], "coverage": coverage, "subject": subject,
        "gaze_direction": gaze, "foreground_character": foreground,
        "shoulder": shoulder, "foreground_side": side, "camera_side": camera_side,
    }]
    direction.validate_plan(value, {(1, 1)}, {"父亲", "女儿", "地牢", "血字条"})
    expected = direction.clip_directions(value, 1)
    shot = {
        "scene_name": "地牢", "direction": copy.deepcopy(expected[0]),
        "character_states": [{"character_name": name} for name in ("父亲", "女儿")],
        "shot_number": 1, "start_sec": 0.0, "end_sec": 5.0,
        "performance_flow": ["保持动作连续"],
    }
    direction.bind_directions([shot], expected)
    from app.services.clip_prompt import render_clip_markdown

    outputs = [
        render_clip_markdown(index=1, shots=[shot]),
        comic._shot_first_frame_prompt(shot),
        comic._shot_video_prompt(shot),
        comic._assemble_h3_prompt(
            shots=[shot], base_settings=None, project=None, duration=5,
            dialogue=[], voiceover=[], assets=[], doc_prompt=None, fallback_prompt="",
        ),
    ]
    for text in outputs:
        assert f"镜头覆盖：{coverage}" in text
        assert f"机位侧别：{camera_side}" in text
        assert "木栅栏" in text and "窗光" in text
        if subject:
            assert f"主体：{subject}" in text
        if foreground:
            shoulder_label = {"left": "左", "right": "右"}[shoulder]
            side_label = {"left": "左", "right": "右"}[side]
            assert f"从{foreground}的{shoulder_label}肩后拍{subject}" in text
            assert f"画面{side_label}侧前景" in text
            assert "不遮住主体眼口" in text
        else:
            assert "肩后拍" not in text
    previous = SimpleNamespace(shots=[shot])
    current = SimpleNamespace(shots=[copy.deepcopy(shot)])
    assert comic.can_reuse_previous_frame(current, previous)
    current.shots[0]["direction"]["camera_side"] = (
        "neutral" if camera_side == "A" else "A"
    )
    assert not comic.can_reuse_previous_frame(current, previous)
    with pytest.raises(ValueError, match="机位方案"):
        direction.bind_directions(current.shots, expected)


@pytest.mark.parametrize("foreground_gaze", ["right", "none"])
def test_horizontal_ots_rejects_same_or_missing_foreground_eyeline(foreground_gaze):
    value = plan()
    value["shots"] = value["shots"][:1]
    value["scenes"][0]["eyelines"]["女儿"] = foreground_gaze
    with pytest.raises(ValueError, match="视线"):
        direction.validate_plan(value, {(1, 1)}, {"父亲", "女儿", "地牢"})


def test_ots_subject_requires_eyeline():
    value = plan()
    value["shots"] = value["shots"][:1]
    value["shots"][0]["gaze_direction"] = "none"
    value["scenes"][0]["eyelines"]["父亲"] = "none"
    with pytest.raises(ValueError, match="视线"):
        direction.validate_plan(value, {(1, 1)}, {"父亲", "女儿", "地牢"})


@pytest.mark.parametrize("foreground_gaze", ["up", "down"])
def test_ots_preserves_vertical_eyelines_for_different_character_heights(foreground_gaze):
    value = plan()
    value["shots"] = value["shots"][:1]
    value["scenes"][0]["eyelines"]["女儿"] = foreground_gaze
    direction.validate_plan(value, {(1, 1)}, {"父亲", "女儿", "地牢"})


def test_prop_insert_cannot_carry_character_eyeline():
    value = plan()
    value["shots"] = [{
        **value["shots"][0], "coverage": "insert", "subject": "血字条",
        "gaze_direction": "right", "foreground_character": "",
        "shoulder": "", "foreground_side": "",
    }]
    with pytest.raises(ValueError, match="视线"):
        direction.validate_plan(value, {(1, 1)}, {"父亲", "女儿", "地牢", "血字条"})


class Rows:
    def __init__(self, items):
        self.items = items

    def scalars(self):
        return self

    def all(self):
        return self.items

    def scalar_one_or_none(self):
        return self.items[0] if self.items else None


@pytest.mark.asyncio
@pytest.mark.parametrize("drift", [False, True])
async def test_rewrite_uses_shared_plan_and_rejects_drift_before_write(monkeypatch, drift):
    clip = SimpleNamespace(id="c1", index=1, title="", shots=[])
    fragment = SimpleNamespace(clip_id="c1", kind="对白", duration_sec=5, body="父亲：别怕。")
    results = iter([[fragment], [], []])

    class Session:
        async def get(self, _model, _key):
            return SimpleNamespace(id="e1", project_id="p1", index=1)

        async def execute(self, _stmt):
            return Rows(next(results))

        async def flush(self):
            pass

    ctx = SimpleNamespace(
        session=Session(), task=SimpleNamespace(result={"episode_direction": {"plan": plan()}}),
        param=lambda _key, default=None: default,
    )
    project = SimpleNamespace(
        id="p1", type="comic_v3", description="", config_json={},
        prod_style="3d", shot_tier=10,
    )
    episode = SimpleNamespace(id="e1", synopsis="", script_text="")
    planned = direction.clip_directions(plan(), 1)[0]
    shot = {"direction": {**planned, "camera_side": "B" if drift else "A"},
            "character_states": [{"character_name": name} for name in ("父亲", "女儿")]}
    response = {"clips": [{
        "clip_index": 1, "atmosphere_and_image_quality": {}, "base_settings": {},
        "shots": [shot],
    }]}
    writes = []

    async def chat(*_args, **kwargs):
        assert "相邻镜头仅供承接不输出" in kwargs["messages"][1]["content"]
        assert "接收父亲的话" in kwargs["messages"][1]["content"]
        return SimpleNamespace(text=json.dumps(response, ensure_ascii=False), raw={})

    async def pick(*_args):
        return SimpleNamespace(provider_key="test", upstream_model="test")

    async def resolve(*_args, **kwargs):
        return kwargs["base"]

    def prepare(*_args):
        assert _args[5]["shots"][0]["direction"]["scene_layout"] == "父亲在木栅栏内，女儿在栅栏外"
        return {"shots": _args[5]["shots"]}

    async def apply(*_args):
        writes.append(True)

    monkeypatch.setattr(comic, "ark_chat", chat)
    monkeypatch.setattr(comic, "pick_model", pick)
    monkeypatch.setattr(comic, "get_ark_client", lambda _key: object())
    monkeypatch.setattr(comic, "resolve_system_prompt", resolve)
    monkeypatch.setattr(comic, "_prepare_clip_prompt_update", prepare)
    monkeypatch.setattr(comic, "_apply_clip_prompt_update", apply)
    if drift:
        with pytest.raises(HandlerError, match="机位方案"):
            await comic._rewrite_episode_prompts(ctx, project, episode, [clip])
        assert writes == []
    else:
        assert await comic._rewrite_episode_prompts(ctx, project, episode, [clip]) == 1
        assert writes == [True]


@pytest.mark.asyncio
@pytest.mark.parametrize("rewrite_ids", [["c1", "c2"], ["c2"]])
@pytest.mark.parametrize("response_mode", [
    "valid", "repair", "repair_action", "invalid", "invalid_eyelines", "invalid_action",
])
async def test_planning_reads_whole_episode_caches_and_rejects_drift(
    monkeypatch, rewrite_ids, response_mode,
):
    clips = [SimpleNamespace(id=f"c{i}", index=i, shots=[]) for i in (1, 2)]
    clips[0].shots = [{
        "direction": direction.clip_directions(plan(), 1)[0],
        "character_states": [{"character_name": name} for name in ("父亲", "女儿")],
    }]
    members = [
        SimpleNamespace(clip_id=f"c{i}", index=1, body=body, duration_sec=5, kind="对白")
        for i, body in ((1, "父亲：别怕。"), (2, "女儿听后愣住。"))
    ]
    assets = [SimpleNamespace(name=name, kind=kind, description="")
              for name, kind in (("父亲", "character"), ("女儿", "character"), ("地牢", "scene"))]
    values = [clips, members, assets]

    class Session:
        calls = 0

        async def execute(self, _stmt):
            result = Rows(values[self.calls % 3])
            self.calls += 1
            return result

        async def flush(self):
            pass

    ctx = SimpleNamespace(
        session=Session(), task=SimpleNamespace(result={}),
        param=lambda _key, default=None: default,
    )
    project = SimpleNamespace(id="p1", description="", config_json={}, prod_style="realistic")
    episode = SimpleNamespace(id="e1", synopsis="", script_text="父女在地牢对话")
    requests = []

    async def fake_pick(*_args):
        return SimpleNamespace(provider_key="test", upstream_model="test")

    async def fake_chat(*_args, **kwargs):
        requests.append(copy.deepcopy(kwargs["messages"]))
        value = plan()
        if response_mode == "valid" and "c1" not in rewrite_ids:
            value["scenes"][0].update(
                layout="模型改写了布局", axis="模型改写了轴线", lighting="模型改写了光线",
            )
        if response_mode == "invalid" or (response_mode == "repair" and len(requests) == 1):
            value["shots"][0]["gaze_direction"] = "left"
        if response_mode == "repair" and len(requests) == 1:
            value["shots"][1]["gaze_direction"] = "sideways"
        if response_mode == "invalid_eyelines":
            value["scenes"][0]["eyelines"]["狱卒"] = "看向牢房"
        if response_mode == "invalid_action" or (
            response_mode == "repair_action" and len(requests) == 1
        ):
            value["shots"][0]["coverage"] = "action"
        return SimpleNamespace(text=json.dumps(value, ensure_ascii=False), raw={})

    monkeypatch.setattr(comic, "pick_model", fake_pick)
    monkeypatch.setattr(comic, "get_ark_client", lambda _key: object())
    monkeypatch.setattr(comic, "ark_chat", fake_chat)
    if response_mode in ("invalid", "invalid_eyelines", "invalid_action"):
        with pytest.raises(HandlerError, match="已修正1次") as error:
            await comic._ensure_episode_direction(ctx, project, episode, rewrite_ids)
        assert ("狱卒" if response_mode == "invalid_eyelines" else "分镜1镜头1") in str(error.value)
        assert len(requests) == 2
        assert "episode_direction" not in ctx.task.result
        attempts = ctx.task.result["episode_direction_attempts"]
        assert len(attempts) == 2
        assert attempts[-1]["plan"]["scenes"][0]["scene_id"] == "S1"
        assert attempts[-1]["error"] in str(error.value)
        return
    first = await comic._ensure_episode_direction(ctx, project, episode, rewrite_ids)
    second = await comic._ensure_episode_direction(ctx, project, episode, ["c2"])
    assert first == second
    if response_mode == "valid" and "c1" not in rewrite_ids:
        assert first["scenes"] == plan()["scenes"]
    request_count = 1 if response_mode == "valid" else 2
    assert len(requests) == request_count
    if response_mode == "repair":
        assert requests[1][2]["role"] == "assistant"
        assert "实际left" in requests[1][3]["content"]
        assert "分镜2镜头1" in requests[1][3]["content"]
        assert "必须完整输出2镜" in requests[1][3]["content"]
        assert "不要靠翻转场景视线表" in requests[1][3]["content"]
    if response_mode == "repair_action":
        assert "分镜1镜头1" in requests[1][3]["content"]
        assert "coverage='action'" in requests[1][3]["content"]
        assert "two_shot" in requests[1][3]["content"]
    assert ctx.task.result["episode_direction"]["rewrite_ids"] == rewrite_ids
    assert "女儿听后愣住" in requests[0][1]["content"]
    assert "父亲：别怕" in requests[0][1]["content"]
    contract = json.loads(requests[0][1]["content"])["direction_contract"]
    assert contract["character_names"] == ["父亲", "女儿"]
    assert contract["scene_names"] == ["地牢"]
    assert contract["gaze_values"] == ["left", "right", "up", "down", "none"]
    assert set(contract["coverage_values"]) == direction.COVERAGE
    assert contract["camera_side_values"] == ["A", "neutral"]
    members[1].body = "女儿转身离开"
    with pytest.raises(HandlerError, match="变化"):
        await comic._ensure_episode_direction(ctx, project, episode, rewrite_ids)
    assert len(requests) == request_count


@pytest.mark.asyncio
@pytest.mark.parametrize("change", ["none", "unwritten", "legacy_contract", "script", "asset", "locked_camera"])
async def test_new_prompt_task_reuses_verified_plan_only_for_unchanged_inputs(monkeypatch, change):
    clips = [
        SimpleNamespace(id=f"c{i}", index=i, shots=[{
            "direction": direction.clip_directions(plan(), i)[0],
            "character_states": [{"character_name": name} for name in ("父亲", "女儿")],
        }])
        for i in (1, 2)
    ]
    if change == "unwritten":
        for clip in clips:
            clip.shots = []
    members = [
        SimpleNamespace(clip_id=f"c{i}", body="父亲：别怕。", duration_sec=5, kind="对白")
        for i in (1, 2)
    ]
    assets = [SimpleNamespace(name=name, kind=kind, description="")
              for name, kind in (("父亲", "character"), ("女儿", "character"), ("地牢", "scene"))]
    candidates, calls = [], []

    class Session:
        def __init__(self):
            self.reads = iter([clips, members, assets, candidates])

        async def execute(self, _stmt):
            return Rows(next(self.reads))

        async def flush(self):
            pass

    async def pick(*_args):
        return SimpleNamespace(provider_key="test", upstream_model="test")

    async def chat(*_args, **kwargs):
        calls.append(kwargs)
        return SimpleNamespace(text=json.dumps(plan(), ensure_ascii=False), raw={})

    monkeypatch.setattr(comic, "pick_model", pick)
    monkeypatch.setattr(comic, "get_ark_client", lambda _key: object())
    monkeypatch.setattr(comic, "ark_chat", chat)
    project = SimpleNamespace(
        id="p1", user_id="u1", description="", config_json={}, prod_style="realistic",
    )
    episode = SimpleNamespace(id="e1", synopsis="", script_text="父女在地牢对话")

    def context():
        return SimpleNamespace(
            session=Session(), task=SimpleNamespace(result={}),
            param=lambda _key, default=None: default,
        )

    first = context()
    await comic._ensure_episode_direction(first, project, episode, ["c2"])
    candidates.append(SimpleNamespace(id="previous-task", result=copy.deepcopy(first.task.result)))
    if change == "legacy_contract":
        import hashlib

        legacy_input = json.loads(calls[0]["messages"][1]["content"])
        legacy_input["direction_contract"].pop("coverage_values")
        legacy_input["direction_contract"].pop("camera_side_values")
        candidates[0].result["episode_direction"]["fingerprint"] = hashlib.sha256(
            json.dumps(legacy_input, ensure_ascii=False, sort_keys=True).encode("utf-8"),
        ).hexdigest()
    elif change == "script":
        members[0].body = "父亲：快走。"
    elif change == "asset":
        assets[0].description = "白衣"
    elif change == "locked_camera":
        clips[1].shots[0]["direction"]["camera_side"] = "neutral"
    second = context()
    if change == "locked_camera":
        with pytest.raises(HandlerError, match="已修正1次"):
            await comic._ensure_episode_direction(second, project, episode, ["c1"])
        assert len(calls) == 3
        assert "episode_direction" not in second.task.result
        return
    assert await comic._ensure_episode_direction(second, project, episode, ["c1"]) == plan()
    assert len(calls) == (1 if change in ("none", "unwritten", "legacy_contract") else 2)
    assert second.task.result["episode_direction"]["rewrite_ids"] == ["c1"]
