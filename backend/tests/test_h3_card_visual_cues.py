"""正式写稿前的清洗不能把画面栏变成对白，也不能丢失道具原字。"""

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.services import h3_official as h3
from app.services.clip_prompt import strip_marks
from app.services.dialogue import fragment_speech_lines


def _draft(body):
    return ("Scene: Station\nCharacters: @叶青\nDuration: 4 seconds\n"
            "Scene Layout: Closed Cast Lock: Exactly one unique human being.\n"
            "integrated_multimodal_description:\n[Shot 1] Exactly one person is visible: @叶青. "
            + body + "\noverall_soundscape: Rain.\nnon_diegetic_music: None.")


@pytest.mark.parametrize("mark", ["【音效：咔哒】", "【动作：按住门把手】", "【道具文字：出口】"])
def test_inline_cue_keeps_the_rest_of_the_same_sentence_and_the_visual(mark):
    original = f"叶青（心声）：等等{mark}别走。"
    cleaned = strip_marks(original, names={"叶青"})
    assert h3.card_dialogue([cleaned]) == ["等等别走。"]
    assert fragment_speech_lines(original) == [("叶青", "等等别走。", "inner")]
    assert mark in h3.card_text([(4, cleaned)])
    draft = _draft("@叶青 (S1) says: <d>[Chinese]等等别走。</d>")
    directed = h3.direct_voiceovers(draft, [original], [("叶青", "sample")])
    final = h3.bind_pictures(directed, [("叶青", "character", 1)])
    assert "Internal voice-over (S1), audio only using <Audio 1>" in final
    assert final.count("<d>[Chinese]等等别走。</d>") == 1 and h3.VOICEOVER_CLOSURE in final


@pytest.mark.parametrize("heading", ["画面", "动作", "道具文字", "听者反应"])
def test_visual_heading_prevents_colon_after_a_name_becoming_a_spoken_line(heading):
    body = f"【{heading}】叶青：望向窗外。"
    cleaned = strip_marks(body, names={"叶青"})
    assert "望向窗外。" in cleaned and not h3.card_dialogue([cleaned], names={"叶青"})


@pytest.mark.parametrize("words", ["她说“注意【画面】后面的字”。", "他说「【音效】和△都要保留」。", "‘【人名条】是栏目名。’"])
def test_quoted_words_are_literal_even_when_they_look_like_stage_directions(words):
    cleaned = strip_marks(f"△**叶青**：{words}【人名条：店主】")
    assert h3.card_dialogue([cleaned]) == [words]
    assert cleaned == f"叶青：{words}"


@pytest.mark.parametrize("source", ["道具文字：明天九点，站台见。", "【屏幕文字】明天九点，站台见。", "【道具文字：明天九点，站台见。】"])
def test_prop_words_belong_on_the_surface_not_in_an_invented_voice(source):
    bodies = [strip_marks(source)]
    visual = _draft('The phone reads "明天九点，站台见。"')
    spoken = _draft('Narration: <d>[Chinese]明天九点，站台见。</d>')
    assert not h3.repair_issues(visual, source=bodies, lines=[])
    assert "turns" in dict(h3.repair_issues(spoken, source=bodies, lines=[]))
    # 旧稿只有一段未标注的配音词时照常接受，不跨行拼出一句新词。
    assert not h3.repair_issues(spoken, source=["明天九点，站台见。"], lines=[])
    assert not h3.repair_issues(spoken, source=["明天九点，站台见。\n" + bodies[0]], lines=[])


@pytest.mark.asyncio
async def test_writer_repairs_the_voice_and_keeps_the_original_phone_message(monkeypatch):
    from app.models import Project, ProjectAsset, ProjectClip, ProjectEpisode, ProjectFragment
    from app.services.tasks.context import TaskContext
    from app.services.tasks.handlers import comic

    source = "【画面】叶青：望向窗外。\n【道具文字：明天九点，站台见。】"
    wrong = _draft("@叶青 says: <d>[Chinese]望向窗外。</d>")
    right = _draft('She looks out. The phone reads "明天九点，站台见。"')
    chat = AsyncMock(side_effect=[SimpleNamespace(text=t) for t in (wrong, right)])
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
            members = [ProjectFragment(index=1, duration_sec=4, body=source)]
            result = await comic._generate_official_h3_impl(
                ctx, project, clip, members, [], SimpleNamespace(workflow_json={}, field_map={}))
            assert source in chat.await_args_list[0].kwargs["messages"][1]["content"]
            assert result["repaired"] == ["turns"] and clip.prompt == right
            final, speech = await comic._clip_video_prompt(
                db, clip, members, project=project, profile=comic.H3, audio_refs=[])
            assert not speech and "<d>" not in final and 'phone reads "明天九点，站台见。"' in final
    finally:
        await engine.dispose()
