"""分镜卡清洗和写稿返修必须遵守原文的发声方式与镜头边界。"""

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.services import h3_official as h3
from app.services.clip_prompt import strip_marks


@pytest.mark.parametrize("body,spoken,cue", [
    ("【旁白】雨下大了。", ["雨下大了。"], "Narration"),
    ("【广播】前方到站。", ["前方到站。"], "PA announcement"),
    ("【心声】林逸：她来了。", ["她来了。"], "Internal voice-over｜音色：林逸"),
    ("【内心独白：难道是她？】", ["难道是她？"], "Internal voice-over"),
    ("林逸：等一下！【OS】她不能知道。", ["等一下！", "她不能知道。"], "第2句｜Internal voice-over｜音色：林逸"),
    ("林逸：快走！△她转身。", ["快走！"], "她转身。"),
    ("【心声】林逸：她来了。【特写】", ["她来了。"], "Internal voice-over｜音色：林逸"),
    ("林逸：快走！【动作】她转身。", ["快走！"], "她转身。"),
    ("△**林逸**（诚恳）：你好。【人名条：老板】", ["你好。"], "状态：诚恳"),
])
def test_card_keeps_audio_metadata_and_excludes_stage_directions(body, spoken, cue):
    cleaned = strip_marks(body)
    assert h3.card_dialogue([cleaned]) == spoken
    card = h3.card_text([(4, cleaned)])
    assert cue in card
    assert "人名条" not in card and "**" not in card


def _draft(*shots):
    head = ("Scene: Station\nCharacters: @林逸\nDuration: 6 seconds\n"
            "Scene Layout: Closed Cast Lock: Exactly one unique human being.\n"
            "integrated_multimodal_description:\n")
    return head + "\n".join(shots) + "\noverall_soundscape: Rain.\nnon_diegetic_music: None."


def _issues(draft, bodies):
    return dict(h3.repair_issues(draft, source=bodies, lines=h3.card_dialogue(bodies),
                                 card_shots=len(bodies), duration=6))


def test_repair_finds_correct_words_shifted_to_the_wrong_shot():
    bodies = ["林逸：快走！", "林逸转身。", "旁白：天快亮了。"]
    draft = _draft("[Shot 1] He nods.", "[Shot 2] He turns. <d>[Chinese]快走！</d>",
                   "[Shot 3] Narration: <d>[Chinese]天快亮了。</d>")
    issue = _issues(draft, bodies)["turns"]
    assert "1" in issue and "2" in issue and "3" not in issue
    assert not h3.repair_issues(draft, source="\n".join(bodies), lines=h3.card_dialogue(bodies))


def test_repair_allows_same_speaker_split_and_merge_within_a_shot():
    draft = _draft("[Shot 1] <d>[Chinese]快</d><d>[Chinese]走！</d>", "[Shot 2] <d>[Chinese]风停了。天亮了。</d>")
    assert not _issues(draft, ["林逸：快走！", "旁白：风停了。\n旁白：天亮了。"])


def test_silent_card_does_not_accept_an_invented_line_or_erase_unlabelled_source():
    draft = _draft("[Shot 1] He nods. <d>[Chinese]再见。</d>")
    assert "turns" in _issues(draft, ["林逸点头。"])
    assert not _issues(draft, ["再见。"])
    assert not _issues(draft, [""])
    assert not h3.repair_issues(draft)  # 旧稿未带剧本，不猜台词


def test_soundscape_dialogue_cannot_substitute_for_a_shot_line():
    draft = _draft("[Shot 1] He nods.").replace("Rain.", "He says <d>[Chinese]再见。</d>")
    assert "turns" in _issues(draft, ["林逸：再见。"])


@pytest.mark.parametrize("second", ["[Shot 1] Rain.", "[Shot 3] Rain.", "[Shot 2]   "])
def test_repair_rejects_duplicate_missing_and_empty_shots_even_when_count_matches(second):
    assert "shots" in _issues(_draft("[Shot 1] Rain.", second), ["下雨。", "雨停。"])


def test_repair_requires_the_known_duration_to_be_written():
    assert "duration" in _issues(_draft("[Shot 1] Rain.").replace("6 seconds", "unknown"), ["下雨。"])


@pytest.mark.asyncio
@pytest.mark.parametrize("repair", [True, False])
async def test_writer_uses_the_original_shot_boundaries_and_honours_repair_setting(monkeypatch, repair):
    from app.models import Project, ProjectAsset, ProjectClip, ProjectEpisode, ProjectFragment
    from app.services.tasks.context import TaskContext
    from app.services.tasks.handlers import comic

    line = "Narration: <d>[Chinese]天亮了。</d>"
    early = _draft("[Shot 1] He stops. " + line, "[Shot 2] He turns.")
    correct = _draft("[Shot 1] He stops.", "[Shot 2] He turns. " + line)
    chat = AsyncMock(side_effect=[SimpleNamespace(text=t) for t in (early, correct)])
    entry = SimpleNamespace(provider_key="", upstream_model="mock")
    monkeypatch.setattr(comic, "pick_model", AsyncMock(return_value=entry))
    monkeypatch.setattr(comic, "get_ark_client", lambda _: None)
    monkeypatch.setattr(comic, "ark_chat", chat)

    engine = create_async_engine("sqlite+aiosqlite://")
    try:
        async with engine.begin() as conn:
            for model in (Project, ProjectAsset, ProjectClip, ProjectEpisode, ProjectFragment):
                await conn.run_sync(model.__table__.create)
        async with async_sessionmaker(engine, expire_on_commit=False)() as db:
            project = Project(id="p", user_id="u", config_json={"official_auto_repair": repair})
            clip = ProjectClip(id="c", project_id="p", episode_id="e", index=1)
            db.add_all([project, ProjectEpisode(id="e", project_id="p", index=1), clip])
            await db.flush()
            ctx = TaskContext(db, SimpleNamespace(payload={}, result={}, user_id="u"), SimpleNamespace(id="u"))
            members = [ProjectFragment(index=1, duration_sec=3, body="林逸停下。"),
                       ProjectFragment(index=2, duration_sec=3, body="林逸转身。\n【旁白】天亮了。")]
            result = await comic._generate_official_h3_impl(
                ctx, project, clip, members, [], SimpleNamespace(workflow_json={}, field_map={}))
            assert chat.await_count == (2 if repair else 1)
            assert "仅声音｜第1句｜Narration" in chat.await_args_list[0].kwargs["messages"][1]["content"]
            assert result["repaired"] == (["turns"] if repair else [])
            assert clip.prompt == (correct if repair else early)
    finally:
        await engine.dispose()
