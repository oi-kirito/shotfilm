import json
from pathlib import Path
from types import SimpleNamespace

import pytest

from app.services import clip_qa
from app.services.ark.text import TextResult
from app.services.tasks.context import HandlerError
from app.services.tasks.handlers import comic


def test_ending_state_uses_the_explicit_end_not_the_opening_pose():
    clip = SimpleNamespace(shots=[{
        "character_states": [{"character_name": "甲", "state": "右手拿着剑"}],
        "end_state": {"characters": [{"character_name": "甲", "right_hand": "空手"}]},
        "audio_continuity": "雨声延续",
    }])
    text = comic._clip_ending_state(clip)
    assert "空手" in text
    assert "右手拿着剑" not in text
    assert "雨声延续" in text


@pytest.mark.parametrize("time_jump", [False, True])
def test_prompt_context_remembers_offscreen_props_until_a_documented_jump(time_jump):
    shots = [
        {"end_state": {"characters": [{"character_name": "甲", "right_hand": "血字纸"}]}},
        {
            "transition_type": "time_jump" if time_jump else "cut",
            "transition_reason": "次日" if time_jump else "",
            "end_state": {"characters": [{"character_name": "乙", "left_hand": "空手"}]},
        },
    ]
    text = comic._clip_ending_state(None, shots=shots)
    assert ("血字纸" in text) is not time_jump
    if not time_jump:
        assert "画外" in text


@pytest.mark.parametrize("reaction_cut", [False, True])
def test_prompt_context_exposes_exact_physical_fields_for_copying(reaction_cut):
    character = {
        "character_name": "监斩官", "left_hand": "收回身侧或按在桌上",
        "right_hand": "挥出后收回", "injury": "无",
    }
    shots = [{"end_state": {"characters": [character]}}]
    if reaction_cut:
        shots.append({"end_state": {"characters": [{"character_name": "甲"}]}})
    text = comic._clip_ending_state(None, shots=shots)
    assert "start_state 中对应物理字段须逐字复制" in text
    memory = json.loads(text.split("物理状态原值 JSON：", 1)[1])
    assert memory["characters"][0] == character


def test_first_frame_uses_start_state_not_the_action_result():
    prompt = comic._shot_first_frame_prompt({
        "start_state": {"characters": [{"character_name": "甲", "right_hand": "剑"}]},
        "end_state": {"characters": [{"character_name": "甲", "right_hand": "空手"}]},
    })
    assert "右手持物：剑" in prompt
    assert "空手" not in prompt


def test_camera_qa_feedback_preserves_the_planned_movement():
    directive = clip_qa.compact_issues(["机位运动不连贯"])[0]
    assert "完全静止" not in directive
    assert "分镜" in directive


@pytest.mark.asyncio
@pytest.mark.parametrize("boundary_ok", [True, False, None])
async def test_pair_quality_checks_real_boundary_frames_in_the_same_request(
    monkeypatch, tmp_path, boundary_ok,
):
    previous = tmp_path / "previous.jpg"
    previous.write_bytes(b"previous")
    frames = [tmp_path / f"frame{i}.jpg" for i in range(3)]
    for frame in frames:
        frame.write_bytes(b"current")
    calls = []

    async def extract(*args):
        return frames

    def grab(source, dest, **kwargs):
        assert kwargs["fraction"] == 0.0
        dest.write_bytes(b"opening")
        return True

    async def chat(*args, **kwargs):
        calls.append(kwargs["messages"][0]["content"])
        verdict = {key: True for key in clip_qa._KEYS}
        if boundary_ok is not None:
            verdict["boundary_continuity_ok"] = boundary_ok
        return TextResult(json.dumps(verdict))

    monkeypatch.setattr(clip_qa.storage, "local_path", lambda _: previous)
    monkeypatch.setattr(clip_qa.storage, "probe_media", lambda _: {"duration_sec": 5})
    monkeypatch.setattr(clip_qa.storage, "motion_stats", lambda _: {})
    monkeypatch.setattr(clip_qa.storage, "grab_frame_at", grab)
    monkeypatch.setattr(clip_qa, "_extract_frames", extract)
    monkeypatch.setattr(clip_qa, "ark_chat", chat)
    result = await clip_qa.check_clip(
        client=SimpleNamespace(enabled=True), model="m", video_path=tmp_path / "v.mp4",
        out_dir=tmp_path, previous_frame_url="/static/previous.jpg",
        previous_spec_text="右手持剑",
    )
    assert len(calls) == 1
    assert len([item for item in calls[0] if item["type"] == "image_url"]) == 5
    assert result.ok is (boundary_ok is not False)
    assert result.verdict["boundary_review"] == (
        "passed" if boundary_ok is True else "failed" if boundary_ok is False else "unverified"
    )
    assert previous.exists()
    assert not list(tmp_path.glob("qa_*"))


@pytest.mark.asyncio
async def test_partial_quality_json_is_unknown_not_a_fabricated_failure(monkeypatch, tmp_path):
    frame = tmp_path / "f.jpg"
    frame.write_bytes(b"frame")

    async def extract(*args):
        return [frame, frame]

    async def chat(*args, **kwargs):
        return TextResult('{"person_count_ok": true}')

    monkeypatch.setattr(clip_qa.storage, "probe_media", lambda _: {"duration_sec": 5})
    monkeypatch.setattr(clip_qa.storage, "motion_stats", lambda _: {})
    monkeypatch.setattr(clip_qa, "_extract_frames", extract)
    monkeypatch.setattr(clip_qa, "ark_chat", chat)
    assert await clip_qa.check_clip(
        client=SimpleNamespace(enabled=True), model="m", video_path=tmp_path / "v.mp4",
        out_dir=tmp_path,
    ) is None


def test_prompt_write_rejects_a_hand_reset_before_touching_the_clip():
    clip = SimpleNamespace(index=2, title="old", referenced_asset_ids=[], prompt="old")
    previous = {"end_state": {"characters": [{"character_name": "甲", "right_hand": "剑"}]}}
    current = {"start_state": {"characters": [{"character_name": "甲", "right_hand": "空手"}]}}
    with pytest.raises(HandlerError, match="连戏"):
        comic._prepare_clip_prompt_update(
            SimpleNamespace(description=""), None, clip,
            [SimpleNamespace(index=1, body="", duration_sec=5)], [], {"shots": [current]}, [previous],
        )
    assert clip.prompt == "old"


@pytest.mark.asyncio
async def test_explicit_camera_cut_never_reuses_the_previous_composition():
    current = SimpleNamespace(shots=[{"transition_type": "cut"}])
    assert await comic.can_auto_continue_previous_frame(None, current, object()) is False


def test_smooth_camera_movement_is_not_replaced_by_a_static_camera():
    text = "- 运镜手法：缓慢推近，幅度小，无晃动"
    assert comic._video_doc_prompt(text, keep_dialogue=True) == text


def test_overlong_new_dialogue_requires_more_time_instead_of_rushed_speech():
    clip = SimpleNamespace(index=1, title="old", referenced_asset_ids=[], prompt="old")
    shot = {
        "speech": [{"speaker": "甲", "text": "这句话不可能在两秒内自然说完，更不能为了赶时间让人物加速念台词。"}],
        "speech_timing": {"lead_in_sec": 0.3, "tail_sec": 0.3, "turn_pause_sec": 0.2},
    }
    with pytest.raises(HandlerError, match="延长或拆镜"):
        comic._prepare_clip_prompt_update(
            SimpleNamespace(description=""), None, clip,
            [SimpleNamespace(index=1, body="", duration_sec=2)], [], {"shots": [shot]},
        )
    assert clip.prompt == "old"


@pytest.mark.asyncio
async def test_pair_review_uses_the_exact_previous_shot_inside_a_clip(monkeypatch):
    previous = SimpleNamespace(
        id="f1", episode_id="e", index=1, clip_id="c", last_frame_url="/previous.jpg",
        status="ready", body="",
    )
    current = SimpleNamespace(id="f2", episode_id="e", index=2, clip_id="c")
    shots = [
        {"end_state": {"characters": [{"character_name": "甲", "right_hand": "剑"}]}},
        {"end_state": {"characters": [{"character_name": "甲", "right_hand": "空手"}]}},
    ]
    clip = SimpleNamespace(id="c", shots=shots, video_status="ready")

    async def execute(*args):
        return SimpleNamespace(scalar_one_or_none=lambda: previous)

    async def get(*args):
        return clip

    async def members(*args):
        return [previous, current]

    monkeypatch.setattr(comic, "_clip_members", members)
    ctx = SimpleNamespace(session=SimpleNamespace(execute=execute, get=get))
    result = await comic._previous_quality_input(ctx, [current], [shots[1]])
    assert result["previous_frame_url"] == "/previous.jpg"
    assert "右手持物：剑" in result["previous_spec_text"]
    assert "空手" not in result["previous_spec_text"]


def test_single_shot_timeline_is_local_without_changing_the_stored_script():
    shot = {
        "shot_number": 3, "start_sec": 10.0, "end_sec": 15.0,
        "speech": [{"speaker": "甲", "text": "等等！", "start_sec": 10.3, "end_sec": 11.3}],
    }
    local = comic._shot_local_timeline(shot, 5.0)
    assert (local["shot_number"], local["start_sec"], local["end_sec"]) == (1, 0, 5)
    assert local["speech"][0]["start_sec"] == pytest.approx(0.3)
    assert local["speech"][0]["end_sec"] == pytest.approx(1.3)
    assert shot["speech"][0]["start_sec"] == 10.3
    assert shot["shot_number"] == 3
    dialogue, voiceover = comic._shots_speech([local])
    prompt = _h3_prompt([local], dialogue, voiceover)
    assert "Speak only within 0.30-1.30 seconds" in prompt
    assert "10.30-11.30" not in prompt


def test_repeated_dialogue_at_distinct_moments_survives_extraction_and_merge():
    shots = [
        {"speech": [{"speaker": "甲", "text": "等等！", "start_sec": start, "end_sec": start + 1}]}
        for start in (0.3, 5.3)
    ]
    dialogue, voiceover = comic._shots_speech(shots)
    dialogue, _ = comic._merge_body_speech(
        dialogue, voiceover, [
            SimpleNamespace(index=i, body="甲：等等！") for i in (1, 2)
        ],
    )
    assert [item["start"] for item in dialogue] == [0.3, 5.3]


def test_source_repetition_is_not_lost_when_only_one_occurrence_is_structured():
    dialogue, _ = comic._merge_body_speech(
        [{"who": "甲", "text": "等等！", "start": 0.3, "end": 1.3}], [],
        [SimpleNamespace(index=1, body="甲：等等！\n甲：等等！")],
    )
    assert len(dialogue) == 2
    assert dialogue[0]["start"] == 0.3
    assert dialogue[1]["start"] is None


def test_two_repeated_lines_in_one_shot_keep_their_separate_time_windows():
    dialogue, _ = comic._shots_speech([{"speech": [
        {"speaker": "甲", "text": "等等！", "start_sec": start, "end_sec": start + 1}
        for start in (0.3, 2.3)
    ]}])
    assert [item["start"] for item in dialogue] == [0.3, 2.3]


def test_first_frame_does_not_count_an_explicitly_offscreen_character():
    clip = SimpleNamespace(shots=[{
        "character_states": [
            {"character_name": "甲", "state": "门旁站立"},
            {"character_name": "乙", "state": "画外，仅声音"},
        ],
    }])
    prompt = comic._first_frame_prompt_for_clip([], clip)
    assert "只出现 1 人：甲" in prompt
    assert "甲、乙" not in prompt


def test_looking_offscreen_does_not_remove_a_visible_character():
    assert comic._shot_state_in_frame({"character_name": "甲", "state": "看向画外，警惕"})


def _h3_prompt(shots, dialogue, voiceover=None, assets=None):
    return comic._assemble_h3_prompt(
        shots=shots, base_settings={}, project=None, duration=10,
        dialogue=dialogue, voiceover=voiceover or [], assets=assets or [],
        doc_prompt="", fallback_prompt="",
    )


@pytest.mark.parametrize("state", [
    "坐在窗边，听到父亲的画外音，缓慢抬头",
    "画外音响起时，握紧车票",
    "内心独白以画外音呈现，嘴唇紧闭，望向窗外",
    "从画外走入车厢，回头寻找声音的来源",
    "看向画外，警惕",
])
def test_listener_remains_visible_when_a_voice_is_heard(state):
    assert comic._shot_state_in_frame({"character_name": "小夏", "state": state})


@pytest.mark.parametrize("state", [
    "画外音", "仅以画外音形式存在", "只闻其声", "电话另一端，未入镜", "坐在后排（画外）", "不出镜，仅有声音",
])
def test_voice_only_person_does_not_enter_a_reaction_shot(state):
    assert not comic._shot_state_in_frame({"character_name": "老赵", "state": state})


def test_dialogue_and_voice_only_states_cannot_restore_absent_cast():
    shot = {
        "character_states": [
            {"character_name": "小夏", "state": "听到老赵的画外音，握紧车票"},
            {"character_name": "老赵", "state": "画外音"},
        ],
        "visual_content": "小夏凝望站台。老赵的声音从画外传来。",
        "speech": [{"speaker": "老赵", "text": "替我向小吴问好。"}],
        "body": "老赵（画外）：替我向小吴问好。",
        "sound_environment": ["小吴的留言声"],
    }
    base = {"characters": [{"name": name} for name in ["小夏", "老赵", "小吴"]]}
    assert comic._shots_cast_names([shot], base) == ["小夏"]
    assert comic._shots_cast_names([shot, {"visual_content": "小吴推开门。"}], base) == ["小夏", "小吴"]
    prompt = _h3_prompt([shot], [{"who": "老赵", "text": "替我向小吴问好。"}])
    assert "Exactly 1 person is visible in this shot: 小夏." in prompt
    assert "Keep 老赵 outside the frame" in prompt
    assert "the off-screen speaker 老赵" in prompt


def test_shared_tail_never_binds_an_offscreen_speaker_to_the_listener():
    actors = [
        SimpleNamespace(id="z", name="赵小雨", aliases=["小赵"], kind="character", description="", image_url="/z.jpg"),
        SimpleNamespace(id="l", name="李小雨", kind="character", description="", image_url="/l.jpg"),
    ]
    shot = {"start_sec": 0, "end_sec": 5, "character_states": [
        {"character_name": "赵小雨", "state": "倾听"},
        {"character_name": "李小雨", "state": "画外音"},
    ]}
    assert comic._visual_clip_asset_ids([shot], ["l", "z"], actors) == ["z"]
    prompt = _h3_prompt([shot], [
        {"who": "李小雨", "text": "等等。", "start": 0.1, "end": 1.5},
        {"who": "小赵", "text": "好的。", "start": 2, "end": 3},
    ], assets=actors)
    assert "the off-screen speaker 李小雨 (S1)" in prompt
    assert "<Subject 1> (赵小雨) (S2) says" in prompt
    assert "Referenced subjects in this shot: <Subject 1> (赵小雨), <Subject 2>" not in prompt
    shot["character_states"] = [{"character_name": "@小赵"}]
    assert comic._visual_clip_asset_ids([shot], ["l", "z"], actors) == ["z"]
    shot["character_states"] = [{"character_name": "小雨"}]
    assert comic._visual_clip_asset_ids([shot], ["l", "z"], actors) == []
    assert comic._visual_clip_asset_ids([shot], ["z"], actors[:1]) == ["z"]


def test_h3_offscreen_status_is_scoped_to_each_shot_not_the_whole_clip():
    shots = [
        {"start_sec": 0, "end_sec": 5, "character_states": [
            {"character_name": "甲", "state": "听"},
            {"character_name": "乙", "state": "画外，仅声音"},
        ]},
        {"start_sec": 5, "end_sec": 10, "character_states": [
            {"character_name": "乙", "state": "入画"},
        ]},
    ]
    prompt = _h3_prompt(shots, [
        {"who": "乙", "text": "先别回头。", "start": 0.3, "end": 2},
        {"who": "乙", "text": "现在看我。", "start": 5.3, "end": 7},
    ])
    assert "the off-screen speaker 乙 (S1) says" in prompt
    assert "the on-screen speaker 乙 (S1) says" in prompt
    assert "strictly off-screen and voice-only: 乙" not in prompt
    assert "Exactly 1 person is visible in this shot: 甲." in prompt
    assert "Keep 乙 outside the frame throughout this shot." in prompt
    assert "Exactly 1 person is visible in this shot: 乙." in prompt


def test_h3_does_not_introduce_an_offscreen_subject_reference_into_the_shot():
    prompt = _h3_prompt(
        [{"start_sec": 0, "end_sec": 5, "character_states": [
            {"character_name": "甲", "state": "站着"},
            {"character_name": "乙", "state": "画外，仅声音"},
        ]}],
        [{"who": "乙", "text": "别回头。", "start": 0.3, "end": 2}],
        assets=[SimpleNamespace(name="乙", kind="character", description="", image_url="/b.jpg")],
    )
    assert "the off-screen speaker 乙" in prompt
    assert "Referenced subjects in this shot: <Subject 1> (乙)" not in prompt


def test_h3_mixed_narration_does_not_silence_the_actual_dialogue():
    prompt = _h3_prompt(
        [{"start_sec": 0, "end_sec": 10}],
        [{"who": "甲", "text": "我回来了。", "start": 3, "end": 5}],
        [{"who": "旁白", "text": "他终于推开门。", "start": 0.3, "end": 2}],
    )
    narration, dialogue = prompt.split("the on-screen speaker 甲")
    assert "<d>[Chinese] 我回来了。</d>" in dialogue
    assert "lips remain completely closed" not in dialogue
    assert "<d>[Chinese] 他终于推开门。</d> while all visible lips remain completely closed." in narration
    assert "On-screen characters do not lip-sync off-screen voiceover" in prompt


def test_single_shot_video_prompt_keeps_both_boundaries_and_the_sound_handoff():
    prompt = comic._shot_video_prompt({
        "start_state": {"characters": [{"character_name": "甲", "right_hand": "剑"}]},
        "end_state": {"characters": [{"character_name": "甲", "right_hand": "空手"}]},
        "audio_continuity": "承接雨声，不新增音乐",
        "performance_flow": ["把剑放在桌面"],
    })
    assert "开场状态：" in prompt
    assert "右手持物：剑" in prompt
    assert "结束状态：" in prompt
    assert "右手持物：空手" in prompt
    assert "承接雨声，不新增音乐" in prompt
