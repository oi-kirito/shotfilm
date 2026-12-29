"""正式 H3 稿的镜头切点不能倒退或挤掉台词镜头。"""

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.services import h3_official as h3


ROWS = [(1.5, "△ 叶青停下。", "", ""), (2, "叶青：走吗？", "", ""), (2.5, "△ 叶青点头。", "", "")]


def _draft(second="At 00:01.500, ", third="At 00:03.500, "):
    return ("Scene: Station\nCharacters: @叶青\nDuration: 6 seconds\n"
            "Scene Layout: Closed Cast Lock: Exactly one unique human being.\n"
            "integrated_multimodal_description:\n[Shot 1] Exactly one person is visible: @叶青. She waits.\n"
            f"[Shot 2] {second}cut to her face. Exactly one person is visible: @叶青. "
            "@叶青 (S1) says: <d>[Chinese]走吗？</d>\n"
            f"[Shot 3] {third}cut. Exactly one person is visible: @叶青. She nods.\n"
            "overall_soundscape: Rain.\nnon_diegetic_music: None.")


@pytest.mark.parametrize("third", ["00:02.500", "00:05.000", "00:06.000", "00:08.000", "01:00.000"])
def test_reverse_duplicate_and_out_of_clip_cuts_need_repair(third):
    draft = _draft("At 00:05.000, ", f"At {third}, ")
    issues = h3.repair_issues(draft, lines=["走吗？"], card_shots=3, duration=6, source=[row[1] for row in ROWS])
    assert len(issues) == 1
    kind, message = issues[0]
    assert kind == "shots" and "Shot 3" in message and third in message and "切点" in message


def test_first_cut_cannot_be_zero_even_if_first_shot_has_no_clock():
    assert "shots" in dict(h3.repair_issues(_draft("At 00:00.000, ")))


def test_header_supplies_clip_limit_without_external_duration():
    assert "shots" in dict(h3.repair_issues(_draft(third="At 00:06.000, ")))
    assert "shots" in dict(h3.repair_issues(_draft(third="At 00:60.000, "), duration=61))


def test_legacy_drafts_and_dialogue_clocks_do_not_trigger_repairs():
    assert not h3.repair_issues(_draft(), duration=6)
    legacy = _draft("", "At the station, ").replace("走吗？", "At 00:09.000, go.")
    assert not h3.repair_issues(legacy, duration=6)
    assert not h3.repair_issues(_draft("At 00:01.500, ", ""), duration=6)


def test_card_supplies_cumulative_cuts_only_with_a_complete_timeline():
    card = h3.card_text(ROWS)
    assert "[Shot 2] At 00:01.500" in card and "[Shot 3] At 00:03.500" in card
    assert "[Shot 1] At" not in card and card.count("走吗？") == 1
    assert "[Shot 2] At" not in h3.card_text([ROWS[0], (0, "", "", ""), ROWS[2]])
    assert "[Shot 2] At" not in h3.card_text([row[:2] for row in ROWS])


def test_precise_cuts_can_be_ordered_but_leave_no_time_for_the_line():
    squeezed = _draft("At 00:03.250, ")
    issues = h3.repair_issues(squeezed, duration=6, shot_durations=[1.5, 2, 2.5])
    assert len(issues) == 1
    kind, message = issues[0]
    assert kind == "shots" and "Shot 2" in message and "00:03.250" in message and "00:01.500" in message


@pytest.mark.parametrize("plan", [[], [1.5, 4.5], [1.5, 0, 4.5], [1.5, 2, 4], [1.5, float("nan"), 2.5]])
def test_incomplete_or_inconsistent_plans_do_not_impose_extra_cut_checks(plan):
    assert not h3.repair_issues(_draft("At 00:03.250, "), duration=6, shot_durations=plan)


@pytest.mark.parametrize("second", ["", "At 00:03, ", "At 00:02.000, ", "At 00:01.100, "])
def test_missing_coarse_or_slightly_shifted_cuts_are_preserved(second):
    assert not h3.repair_issues(_draft(second), duration=6, shot_durations=[1.5, 2, 2.5])


@pytest.mark.asyncio
@pytest.mark.parametrize("wrong,stamp", [
    (_draft("At 00:05.000, ", "At 00:02.500, "), "00:02.500"),
    (_draft("At 00:03.250, "), "00:03.250"),
], ids=["reversed", "squeezed"])
async def test_official_writer_repairs_invalid_cut_before_video_submission(monkeypatch, wrong, stamp):
    from app.models import Project, ProjectAsset, ProjectClip, ProjectEpisode, ProjectFragment
    from app.services.tasks.context import TaskContext
    from app.services.tasks.handlers import comic

    chat = AsyncMock(side_effect=[SimpleNamespace(text=t) for t in (wrong, _draft())])
    monkeypatch.setattr(comic, "pick_model", AsyncMock(return_value=SimpleNamespace(provider_key="", upstream_model="mock")))
    monkeypatch.setattr(comic, "get_ark_client", lambda _: None)
    monkeypatch.setattr(comic, "ark_chat", chat)
    engine = create_async_engine("sqlite+aiosqlite://")
    try:
        async with engine.begin() as conn:
            for model in (Project, ProjectAsset, ProjectClip, ProjectEpisode, ProjectFragment):
                await conn.run_sync(model.__table__.create)
        async with async_sessionmaker(engine, expire_on_commit=False)() as db:
            project = Project(id="p", user_id="u", config_json={"official_auto_repair": True})
            clip = ProjectClip(id="c", project_id="p", episode_id="e", index=1)
            db.add_all([project, ProjectEpisode(id="e", project_id="p", index=1), clip])
            await db.flush()
            ctx = TaskContext(db, SimpleNamespace(payload={}, result={}, user_id="u"), SimpleNamespace(id="u"))
            members = [ProjectFragment(index=i, duration_sec=s, body=b) for i, (s, b, *_) in enumerate(ROWS, 1)]
            result = await comic._generate_official_h3_impl(
                ctx, project, clip, members, [], SimpleNamespace(workflow_json={}, field_map={}))
            assert result["repaired"] == ["shots"] and clip.prompt == _draft()
            assert "[Shot 3] At 00:03.500" in chat.await_args_list[0].kwargs["messages"][1]["content"]
            assert chat.await_count == 2 and stamp in chat.await_args_list[1].kwargs["messages"][-1]["content"]
            final, _ = await comic._clip_video_prompt(db, clip, members, project=project, profile=comic.H3, audio_refs=[])
            assert final.index("[Shot 2] At 00:01.500") < final.index("走吗？") < final.index("[Shot 3] At 00:03.500")
    finally:
        await engine.dispose()
