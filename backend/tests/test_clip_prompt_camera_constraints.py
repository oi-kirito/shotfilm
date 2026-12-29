"""禁止的运镜不能挤掉真正的运镜，起幅人物位置和落幅时间按原计划提交。"""

from types import SimpleNamespace

import pytest

from app.services.clip_prompt import FIXED_CAMERA, normalize_camera_movement
from app.services.tasks.handlers import comic
from app.services.video_prompt_profiles import AGNES, GENERIC, MUSE, SEEDANCE


PLANS = [
    "双人中景，林逸居左，叶青居右，不要推近，前2秒保持两人同框，2-5秒缓慢右摇至叶青，幅度小，最后1秒停稳",
    "前2秒镜头不移动，2-5秒缓慢横移至林逸，幅度小，落幅为近景，最后1秒停稳",
]


@pytest.mark.parametrize("plan", PLANS)
def test_negative_motion_before_real_motion_preserves_the_timed_plan(plan):
    shot = {"camera_movement": plan}
    assert normalize_camera_movement([shot]) == 0
    assert shot["camera_movement"] == plan
    assert plan in comic._camera_direction_block([shot])


@pytest.mark.parametrize("restriction", ["禁止推近、拉远", "不推近", "镜头不要移动", "禁止快速推近"])
def test_prohibitions_alone_do_not_get_an_amplitude_or_speed(restriction):
    shot = {"camera_movement": restriction}
    normalize_camera_movement([shot])
    assert shot["camera_movement"] == FIXED_CAMERA


@pytest.mark.parametrize("plan", ["禁止快速推近，横移至叶青", "横移至叶青，禁止快速推近"])
def test_prohibited_speed_is_not_copied_to_the_planned_movement(plan):
    shot = {"camera_movement": plan}
    normalize_camera_movement([shot])
    assert shot["camera_movement"] == plan + "，幅度小，速度平稳"
    assert not normalize_camera_movement([shot])


def test_constraints_do_not_permit_conflicting_or_unstable_camera_work():
    shots = [{"camera_movement": "不要推近，快速右摇，缓慢左摇"},
             {"camera_movement": "禁止推近，手持横移"}]
    normalize_camera_movement(shots)
    assert shots[0]["camera_movement"] == "不要推近，快速右摇，幅度大"
    assert shots[1]["camera_movement"] == FIXED_CAMERA


def _draft():
    members = [SimpleNamespace(index=i, duration_sec=6, body=f"△ {name}抬头。", frame_prompt="",
                               video_prompt="", prompt="") for i, name in enumerate(("叶青", "林逸"), 1)]
    clip = SimpleNamespace(index=1, title="站台", referenced_asset_ids=[], shots=[], prompt="", base_settings={})
    shots = [{"camera_movement": plan, "visual_content": member.body} for plan, member in zip(PLANS, members)]
    update = comic._prepare_clip_prompt_update(
        SimpleNamespace(description=""), None, clip, members, [], {"shots": shots})
    clip.shots, clip.prompt = update["shots"], update["prompt"]
    return clip, members


@pytest.mark.asyncio
@pytest.mark.parametrize("profile", [GENERIC, AGNES, MUSE, SEEDANCE], ids=lambda p: p.name)
async def test_both_speakers_keep_their_own_camera_plan_in_the_request(profile):
    clip, members = _draft()
    submitted, _ = await comic._clip_video_prompt(None, clip, members, profile=profile)
    assert submitted.index(PLANS[0]) < submitted.index(PLANS[1])
    assert all(clip.prompt.count(plan) == 1 for plan in PLANS)


def test_h3_structured_request_does_not_drop_or_swap_the_camera_target():
    clip, _ = _draft()
    submitted = comic._assemble_h3_prompt(
        shots=clip.shots, base_settings={}, project=None, duration=12, dialogue=[],
        voiceover=[], assets=[], doc_prompt=None, fallback_prompt="",
    )
    first, second = submitted.split("[Shot 1]")[1].split("[Shot 2]")
    assert PLANS[0] in first and PLANS[1] not in first
    assert PLANS[1] in second and PLANS[0] not in second


@pytest.mark.asyncio
async def test_agnes_camera_score_uses_only_the_edited_shot_without_rewriting_the_document():
    clip, members = _draft()
    revised = "全程固定机位，只拍林逸。"
    clip.prompt_edited = True
    manual = clip.prompt = clip.prompt.replace(PLANS[1], revised)
    submitted, _ = await comic._clip_video_prompt(None, clip, members, profile=AGNES)
    assert f"- 镜头1：{PLANS[0]}" in submitted and f"- 镜头2：{revised}" in submitted
    assert PLANS[1] not in submitted and f"- 运镜手法：{revised}" in submitted
    assert clip.prompt == manual and clip.shots[1]["camera_movement"] == PLANS[1]


@pytest.mark.asyncio
@pytest.mark.parametrize("manual", ["", "叶青站在门边。", "- 运镜手法：   ", "叶青：镜头不动。"])
async def test_edit_without_camera_instruction_keeps_both_plans(manual):
    clip, members = _draft()
    clip.prompt_edited, clip.prompt = True, manual
    submitted, _ = await comic._clip_video_prompt(None, clip, members, profile=AGNES)
    for i, plan in enumerate(PLANS, 1):
        assert f"- 镜头{i}：{plan}" in submitted


@pytest.mark.asyncio
async def test_single_shot_camera_edit_needs_no_heading_or_internal_asset_id():
    clip, members = _draft()
    clip.shots = clip.shots[:1]
    clip.prompt_edited = True
    clip.prompt = "- 运镜手法：定镜，林逸[creative-asset:lin]站在门边。"
    submitted, _ = await comic._clip_video_prompt(None, clip, members[:1], profile=AGNES)
    assert "- 镜头1：定镜，林逸站在门边。" in submitted
    assert "creative-asset:" not in submitted and PLANS[0] not in submitted


def test_only_unambiguous_edited_fields_replace_the_normalized_defaults():
    shots = [{"shot_number": 5, "camera_movement": "推近", "shot_size": "中景"},
             {"shot_number": 8, "camera_movement": "横移", "shot_size": "近景"}]
    doc = ("#### 镜头8｜2.00-4.00秒\n- 景别：全景\n- 运镜手法：\n"
           "#### 镜头5｜0.00-2.00秒\n- 运镜手法：推近\n- 运镜手法：右摇\n"
           "### 【执行约束】\n- 景别：大特写")
    score = comic._camera_direction_block(shots, edited_doc=doc)
    assert "- 镜头5：推近，幅度小，速度平稳；景别：中景" in score
    assert "- 镜头8：横移，幅度小，速度平稳；景别：全景" in score
    assert "右摇" not in score and "大特写" not in score


@pytest.mark.asyncio
async def test_unedited_camera_score_still_comes_from_structured_shots():
    clip, members = _draft()
    clip.prompt_edited = False
    clip.prompt = clip.prompt.replace(PLANS[0], "定镜。")
    submitted, _ = await comic._clip_video_prompt(None, clip, members, profile=AGNES)
    assert f"- 镜头1：{PLANS[0]}" in submitted and "- 镜头1：定镜。" not in submitted
