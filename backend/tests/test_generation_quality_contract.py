from types import SimpleNamespace
import json

import pytest

from app.services.clip_prompt import boundary_text, continuity_issues
from app.services.tasks.handlers import comic


def test_prop_state_and_scale_cannot_reset_across_a_cut_or_reaction():
    previous = [{"end_state": {"props": [{
        "prop_name": "药丸", "state": "剖成两半", "scale": "指尖大小",
    }]}}]
    shots = [
        {"direction": {"coverage": "reaction"}},
        {"transition_type": "cut", "start_state": {"props": [{
            "prop_name": "药丸", "state": "完整", "scale": "拳头大小",
        }]}},
    ]
    issues = continuity_issues(shots, previous)
    assert any("药丸" in issue and "形态" in issue for issue in issues)
    assert any("药丸" in issue and "尺度" in issue for issue in issues)


def test_prop_changes_happen_in_action_not_before_it():
    shots = [{
        "start_state": {"props": [{"prop_name": "信", "state": "未拆"}]},
        "end_state": {"props": [{"prop_name": "信", "state": "已拆"}]},
    }, {"start_state": {"props": [{"prop_name": "信", "state": "已拆"}]}}]
    assert continuity_issues(shots) == []
    assert "已拆" in boundary_text(shots[0], "end_state")


def test_new_prompt_cannot_omit_declared_visible_prop_states():
    from app.services.clip_prompt import prop_contract_issues

    shot = {"visual_content": "切开药丸"}
    base = {"props": [{"name": "药丸"}, {"name": "未入画的杯子"}]}
    issues = prop_contract_issues([shot], base)
    assert len(issues) == 2 and all("药丸" in issue for issue in issues)
    shot.update(start_state={"props": [{"prop_name": "药丸", "state": "完整"}]},
                end_state={"props": [{"prop_name": "药丸", "state": "两半"}]})
    assert prop_contract_issues([shot], base) == []


def test_scene_change_keeps_prop_shape_but_allows_relocation():
    previous = [{"end_state": {"props": [{
        "prop_name": "册页", "state": "展开", "location": "书案",
    }]}}]
    shot = {"transition_type": "scene_change", "transition_reason": "带册到公堂",
            "start_state": {"props": [{
                "prop_name": "册页", "state": "展开", "location": "公案",
            }]}}
    assert continuity_issues([shot], previous) == []
    shot["start_state"]["props"][0]["state"] = "撕碎"
    assert continuity_issues([shot], previous)


def test_first_frame_uses_explicit_opening_without_character_states():
    shot = {
        "opening_composition": "未拆的信封占满画面",
        "composition": "信封已经拆开",
        "scene_description": "纸条已抽出",
        "visual_content": "抽出纸条",
    }
    prompt = comic._shot_first_frame_prompt(shot)
    assert "未拆的信封" in prompt
    assert "已经拆开" not in prompt and "纸条已抽出" not in prompt


def test_prop_memory_is_included_in_next_clip_context():
    context = comic._clip_ending_state(None, shots=[{
        "end_state": {"props": [{"prop_name": "药丸", "state": "两半", "scale": "指尖大小"}]},
    }, {"direction": {"coverage": "reaction"}}])
    assert "药丸" in context and "两半" in context


def test_generated_dialogue_must_come_from_spoken_source_not_action_prose():
    members = [SimpleNamespace(index=1, body="△ 她从衣角抽出纸条。\n甲：找到证据了。")]
    shots = [{"speech": [{"speaker": "甲", "text": "她从衣角抽出纸条。"}]}]
    issues = comic._shot_speech_source_issues(shots, members)
    assert issues and "原文" in issues[0]


def test_dialogue_source_check_allows_source_narration_and_dialogue():
    members = [SimpleNamespace(index=1, body="旁白：夜深了。\n甲：找到证据了！")]
    shots = [{"speech": [
        {"speaker": "旁白", "text": "夜深了。", "speech_type": "voice_over"},
        {"speaker": "甲", "text": "找到证据了！", "speech_type": "dialogue"},
    ]}]
    assert comic._shot_speech_source_issues(shots, members) == []


def test_evidence_contract_requires_visible_detail_and_readable_text_carrier():
    from app.services.clip_prompt import evidence_issues

    shot = {"direction": {"coverage": "insert"},
            "evidence": {"subject": "册页", "detail": "", "required_text": "真相"}}
    assert evidence_issues([shot])
    shot["evidence"].update(detail="末页遗言", text_delivery="prop")
    assert not evidence_issues([shot])
    assert evidence_issues([{"direction": {"coverage": "insert"}}], require_contract=True)


def test_content_review_rejects_wrong_evidence_and_does_not_pass_unknown_text():
    from app.services.clip_qa import _review_content

    shots = [{"evidence": {"subject": "册页", "detail": "遗言",
                          "required_text": "真相", "text_delivery": "prop"}}]
    verdict = {"evidence_visible_ok": False, "evidence_text_ok": True}
    assert _review_content(verdict, shots)
    assert verdict["content_review"] == "failed"
    verdict = {"evidence_visible_ok": True, "evidence_text_ok": None}
    assert _review_content(verdict, shots) == []
    assert verdict["content_review"] == "unverified"
    verdict["evidence_text_ok"] = True
    assert _review_content(verdict, shots) == []
    assert verdict["content_review"] == "passed"


@pytest.mark.parametrize("coverage", ["insert", "single"])
def test_evidence_and_prop_contracts_reach_video_prompt(coverage):
    shot = {
        "direction": {
            "coverage": coverage, "subject": "指甲", "scene_id": "S1", "camera_side": "A",
            "scene_layout": "桌边", "scene_axis": "桌", "scene_lighting": "窗光",
            "gaze_direction": "none", "foreground_character": "", "shoulder": "", "foreground_side": "",
            "cut_reason": "辨认证据",
        },
        "evidence": {"subject": "指甲", "detail": "指甲缝灰白蜡屑"},
        "start_state": {"props": [{"prop_name": "药丸", "scale": "指尖大小"}]},
    }
    prompt = comic._shot_video_prompt(shot)
    assert "灰白蜡屑" in prompt and "指尖大小" in prompt


def test_motion_normalization_keeps_timing_and_landing_instead_of_stripping_them():
    from app.services.clip_prompt import normalize_camera_movement

    shot = {"camera_movement": "前2秒静止，随后缓慢推近，幅度小，落幅为近景，末句后停稳，不越轴"}
    normalize_camera_movement([shot])
    assert "前2秒静止" in shot["camera_movement"]
    assert "落幅为近景" in shot["camera_movement"]
    assert "末句后停稳" in shot["camera_movement"]


def test_dialogue_source_check_accepts_asset_marked_speaker():
    members = [SimpleNamespace(index=1, body="沈砚[creative-asset:role-id]：证据在这里。")]
    assert comic._shot_speech_source_issues([{
        "speech": [{"speaker": "沈砚", "text": "证据在这里。"}],
    }], members) == []


def test_insert_video_cast_does_not_force_faces_back_into_frame():
    prompt = comic._cast_rule([{
        "direction": {"coverage": "insert"},
        "character_states": [{"character_name": "甲", "state": "只有手"}],
    }])
    assert "局部归属" in prompt and "不拍脸" in prompt
    assert "有且只有 1 个角色" not in prompt


def test_h3_does_not_replace_timed_motion_with_a_generic_small_push():
    movement = "前2秒静止，随后快速右摇，幅度大，5秒后停稳"
    assert movement in comic._h3_camera_line(movement)


@pytest.mark.parametrize("movement", [
    "前2秒向左摇摄，幅度小，速度平稳，随后停稳",
    "缓慢向右横移，幅度小，不晃动",
    "缓慢推进，幅度小，禁止抖动",
])
def test_common_camera_terms_and_negative_constraints_do_not_freeze_motion(movement):
    from app.services.clip_prompt import normalize_camera_movement

    shot = {"camera_movement": movement}
    normalize_camera_movement([shot])
    assert "固定机位" not in shot["camera_movement"]
    assert f"- 镜头1：{shot['camera_movement']}" in comic._camera_direction_block([shot])
    assert "固定机位" not in comic._video_doc_prompt(
        f"- 运镜手法：{shot['camera_movement']}", keep_dialogue=True,
    )


@pytest.mark.asyncio
async def test_content_failure_in_real_qa_path_is_not_reported_as_passed(monkeypatch, tmp_path):
    from app.services import clip_qa
    from app.services.ark.text import TextResult

    frame = tmp_path / "sample.jpg"
    frame.write_bytes(b"\xff\xd8\xff\xd9")
    monkeypatch.setattr(clip_qa.storage, "probe_media", lambda _: {"duration_sec": 5})
    monkeypatch.setattr(clip_qa.storage, "motion_stats", lambda _: {})

    async def extract(*args, **kwargs):
        return [frame, frame, frame]

    async def chat(*args, **kwargs):
        request = json.dumps(kwargs["messages"], ensure_ascii=False)
        assert "evidence_visible_ok" in request and "蜡屑" in request
        verdict = {key: True for key in clip_qa._KEYS}
        verdict.update(evidence_visible_ok=False, issues=["拍成掌心伤口，指甲蜡屑未展示"])
        return TextResult(json.dumps(verdict))

    monkeypatch.setattr(clip_qa, "_extract_frames", extract)
    monkeypatch.setattr(clip_qa, "ark_chat", chat)
    result = await clip_qa.check_clip(
        client=SimpleNamespace(enabled=True), model="test", video_path=tmp_path / "video.mp4",
        out_dir=tmp_path, shots=[{
            "start_sec": 0, "end_sec": 5,
            "evidence": {"subject": "指甲", "detail": "蜡屑"},
        }],
    )
    assert result is not None and result.ok is False
    assert result.verdict["content_review"] == "failed"
    assert any("掌心伤口" in issue for issue in result.issues)


@pytest.mark.asyncio
async def test_saved_old_template_cannot_disable_new_generation_contract(monkeypatch):
    from app.services import prompt_templates

    async def builtin(*args, **kwargs):
        return SimpleNamespace(enabled=True, body="管理员的旧版片段模板")

    async def guide(*args, **kwargs):
        return None

    monkeypatch.setattr(prompt_templates, "load_builtin_row", builtin)
    monkeypatch.setattr(prompt_templates, "lookup_prompt_template", guide)
    prompt = await prompt_templates.resolve_system_prompt(
        None, project_type="any-new-drama", stage="clip", base="fallback",
    )
    assert "管理员的旧版片段模板" in prompt
    assert "start_state.props" in prompt and "evidence" in prompt
    assert "动作说明" in prompt


def test_prepare_prompt_rejects_action_prose_spoken_by_a_character():
    from app.services.tasks.context import HandlerError

    with pytest.raises(HandlerError, match="不属于本镜原文"):
        comic._prepare_clip_prompt_update(
            SimpleNamespace(description=""), None,
            SimpleNamespace(index=1, title="证据", referenced_asset_ids=[]),
            [SimpleNamespace(index=1, body="△ 她从衣角抽出纸条。", duration_sec=8)], [],
            {"shots": [{"speech": [{"speaker": "甲", "text": "她从衣角抽出纸条。"}]}]},
        )


@pytest.mark.parametrize("movement", [
    "缓慢横移，避免晃动", "缓慢横移，不要抖动",
    "镜头缓慢上升，幅度小", "镜头缓慢下降，幅度小",
    "先推近，随后拉远回到全景",
    "缓慢推进，随后快速拉远", "缓慢横移，禁止手持、抖动和晃动",
])
def test_camera_plan_preserves_negative_constraints_and_ordered_moves(movement):
    from app.services.clip_prompt import normalize_camera_movement

    shot = {"camera_movement": movement}
    normalize_camera_movement([shot])
    assert movement in shot["camera_movement"]


def test_unrelated_dialogue_cannot_explain_required_evidence_text():
    from app.services.clip_prompt import evidence_issues

    shot = {"evidence": {"subject": "纸条", "detail": "暗号", "required_text": "今夜子时",
                         "text_delivery": "dialogue"},
            "speech": [{"speaker": "甲", "text": "你是谁？"}]}
    assert evidence_issues([shot])
    shot["speech"][0]["text"] = "上面写的是：今夜子时。"
    assert evidence_issues([shot]) == []


def test_prop_state_known_synonyms_are_not_a_continuity_error():
    assert continuity_issues([
        {"end_state": {"props": [{"prop_name": "信", "state": "折成两折"}]}},
        {"start_state": {"props": [{"prop_name": "信", "state": "对折"}]}},
    ]) == []


def test_declared_prop_scale_cannot_be_omitted():
    from app.services.clip_prompt import prop_contract_issues

    shot = {"visual_content": "药丸在掌心",
            "start_state": {"props": [{"prop_name": "药丸", "state": "完整"}]},
            "end_state": {"props": [{"prop_name": "药丸", "state": "完整"}]}}
    assert prop_contract_issues([shot], {"props": [{"name": "药丸", "scale": "指尖大小"}]})


@pytest.mark.asyncio
async def test_previous_clip_context_includes_previous_episode_and_is_project_scoped():
    statements = []

    async def get(*args):
        return SimpleNamespace(id="e2", project_id="p", index=2)

    async def execute(stmt):
        statements.append(str(stmt))
        return SimpleNamespace(scalars=lambda: SimpleNamespace(all=lambda: [
            SimpleNamespace(shots=[{"end_state": {"props": [
                {"prop_name": "药丸", "state": "两半"},
            ]}}]),
        ]))

    shots = await comic._previous_clip_shots(
        SimpleNamespace(get=get, execute=execute), "e2", 1,
    )
    assert "project_episodes.project_id" in statements[0]
    assert "project_episodes.index" in statements[0]
    assert shots[0]["end_state"]["props"][0]["state"] == "两半"


@pytest.mark.asyncio
async def test_cross_episode_context_real_sqlite_does_not_leak_other_projects_or_future():
    from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
    from app.models.base import Base
    from app.models.project import ProjectClip, ProjectEpisode

    engine = create_async_engine("sqlite+aiosqlite://")
    try:
        async with engine.begin() as connection:
            await connection.run_sync(Base.metadata.create_all)
        async with async_sessionmaker(engine, expire_on_commit=False)() as session:
            session.add_all([
                ProjectEpisode(id="e1", project_id="p", index=1),
                ProjectEpisode(id="e2", project_id="p", index=2),
                ProjectEpisode(id="e3", project_id="p", index=3),
                ProjectEpisode(id="other", project_id="other-project", index=1),
            ])
            for ep, index, value in [
                ("e1", 1, "previous"), ("e2", 1, "current-before"),
                ("e2", 2, "current-target"), ("e3", 1, "future"), ("other", 1, "private"),
            ]:
                session.add(ProjectClip(
                    project_id="other-project" if ep == "other" else "p",
                    episode_id=ep, index=index, shots=[{"value": value}],
                ))
            await session.commit()
            shots = await comic._previous_clip_shots(session, "e2", 2)
            assert [shot["value"] for shot in shots] == ["previous", "current-before"]
            session.add_all([
                ProjectClip(episode_id="e2", project_id="p", index=3, is_current=False,
                            shots=[{"value": "inactive"}]),
                ProjectClip(episode_id="e2", project_id="p", index=4, prompt_stale=True,
                            shots=[{"value": "old-members"}]),
                ProjectClip(episode_id="e2", project_id="p", index=5,
                            shots=[{"value": "new-scene"}]),
            ])
            await session.commit()
            target = SimpleNamespace(episode_id="e2", index=4)
            assert (await comic._prev_clip_row(session, target)).index == 2
            assert await comic._previous_clip_shots(session, "e2", 5) == []
            assert await comic._previous_clip_shots(session, "e2", 6) == [{"value": "new-scene"}]
    finally:
        await engine.dispose()


def test_previously_known_scale_is_required_in_reappearing_prop():
    assert continuity_issues([{
        "start_state": {"props": [{"prop_name": "药丸", "state": "完整"}]},
    }], [{
        "end_state": {"props": [{"prop_name": "药丸", "state": "完整", "scale": "指尖大小"}]},
    }])


@pytest.mark.asyncio
async def test_cross_episode_frame_review_uses_immediate_previous_output_not_other_project():
    from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
    from app.models.base import Base
    from app.models.project import ProjectClip, ProjectEpisode, ProjectFragment

    engine = create_async_engine("sqlite+aiosqlite://")
    try:
        async with engine.begin() as connection:
            await connection.run_sync(Base.metadata.create_all)
        async with async_sessionmaker(engine, expire_on_commit=False)() as session:
            session.add_all([
                ProjectEpisode(id="e1", project_id="p", index=1),
                ProjectEpisode(id="e2", project_id="p", index=2),
                ProjectEpisode(id="other", project_id="other", index=1),
                ProjectClip(id="pc", project_id="p", episode_id="e1", index=1,
                            video_status="ready", video_url="/previous.mp4", last_frame_url="/previous.jpg",
                            shots=[{"scene_name": "牢房"}]),
                ProjectFragment(id="pf", project_id="p", episode_id="e1", index=1,
                                clip_id="pc", status="ready"),
                ProjectFragment(id="foreign", project_id="other", episode_id="other", index=100,
                                status="ready", last_frame_url="/private.jpg"),
            ])
            await session.commit()
            first = SimpleNamespace(id="current", episode_id="e2", index=1, clip_id="current-clip")
            context = SimpleNamespace(session=session)
            pair = await comic._previous_quality_input(context, [first], [{"scene_name": "牢房"}])
            assert pair["expected"] is True
            assert pair["previous_frame_url"] == "/previous.jpg"
            pc = await session.get(ProjectClip, "pc")
            pc.video_status = "stale"
            pair = await comic._previous_quality_input(context, [first], [{"scene_name": "牢房"}])
            assert pair["expected"] is True and not pair["previous_frame_url"]
            assert await comic._previous_quality_input(
                context, [first], [{"scene_name": "公堂"}],
            ) == {}
            session.add(ProjectEpisode(id="e3", project_id="p", index=3))
            await session.commit()
            pair = await comic._previous_quality_input(
                context, [SimpleNamespace(id="latest", episode_id="e3", index=1, clip_id=None)],
                [{"scene_name": "牢房"}],
            )
            assert pair["expected"] is True and not pair["previous_frame_url"]
    finally:
        await engine.dispose()
