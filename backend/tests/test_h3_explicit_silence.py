"""把分镜改成无人声后，不能从旧参数恢复旁白，也不能把画面描述当成旁白。"""

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.services import h3_official as h3
from app.services.clip_prompt import strip_marks
from app.services.dialogue import align_shot_voice_directions, shot_speech_lines
from app.services.tasks.handlers import video
from test_video_handler_continuity import _generate_inputs


@pytest.mark.parametrize("marker", ["无人声", " 对白：无人声。 ", "台词内容: 无人声."])
@pytest.mark.parametrize(("mode", "saved"), [
    ("voiceover", "旧台词。"), ("dialogue", "叶青（心声）：旧台词。"),
    ("voiceover", "列车广播：旧台词。"), ("dialogue", "旁白：旧台词。"),
])
def test_no_human_voice_suppresses_stale_audio_at_video_submission(monkeypatch, marker, mode, saved):
    source = "叶青望向窗外。\r\n" + marker + "\r\n音效：阵雨。"
    prompt = _generate_inputs(monkeypatch, {
        "prompt": source, "audio_mode": mode, "generate_audio": True, "speaker": "叶青",
        "dialogue": saved, "characters": ["叶青"],
    })["prompt"]
    assert video.SILENT_MODE_RULE in prompt and video.VOICEOVER_MODE_RULE not in prompt
    assert "叶青望向窗外。" in prompt and "音效：阵雨。" in prompt
    assert "旧台词" not in prompt and "只有叶青开口" not in prompt


def test_old_template_does_not_order_an_actor_to_speak_after_removing_the_voice():
    source = ("音频模式：角色对白，不唱歌。\n本镜唯一主说话人：叶青；其他在场角色闭口无声。\n"
              "叶青望向窗外。\n无人声。")
    assert align_shot_voice_directions(source, [], "叶青", "dialogue") == "叶青望向窗外。\n无人声。"


@pytest.mark.parametrize("marker", ["台词：无", "无对白", "无台词。", "叶青看到“无人声”三个字。", "屏幕文字：无人声。"])
def test_no_dialogue_and_surface_text_still_allow_the_independent_thought(marker):
    assert shot_speech_lines("叶青", "叶青（心声）：下雨了。", "voiceover", source=marker) == [
        ("叶青", "下雨了。", "inner")]


def test_explicit_words_and_already_tagged_manual_draft_take_priority():
    assert shot_speech_lines("叶青", "旧台词。", source="叶青：无人声。") == [("叶青", "无人声。", "dialogue")]
    assert shot_speech_lines("叶青", "旧台词。", source="无人声。\n旁白：夜深了。") == [("", "夜深了。", "narration")]
    tagged = "无人声。\n[Shot 1] Narration: <d>[Chinese]夜深了。</d>"
    assert shot_speech_lines("", "旁白：夜深了。", source=tagged) == [("", "夜深了。", "narration")]


def _draft(*shots):
    return ("Scene: Station\nCharacters: @叶青\nDuration: 4 seconds\n"
            "Scene Layout: Closed Cast Lock: Exactly one unique human being.\n"
            "integrated_multimodal_description:\n" + "\n".join(
                f"[Shot {index}] Exactly one person is visible: @叶青. {body}" for index, body in enumerate(shots, 1))
            + "\noverall_soundscape: Rain.\nnon_diegetic_music: None.")


def test_silence_is_local_to_its_own_shot_and_respects_unlabelled_legacy_narration():
    rows = ["叶青望向窗外。\n无人声。", "夜深了。"]
    narration = "Narration: <d>[Chinese]夜深了。</d>"
    assert not h3.repair_issues(_draft("She looks out.", narration), source=rows, lines=[])
    wrong = _draft(narration, "She looks out.")
    issue = dict(h3.repair_issues(wrong, source=rows, lines=[]))["turns"]
    assert "无人声" in issue and "1" in issue
    assert not h3.repair_issues(wrong, source=["夜深了。", "叶青望向窗外。"], lines=[])


@pytest.mark.asyncio
@pytest.mark.parametrize("repair", [True, False])
async def test_writer_does_not_read_the_action_back_after_a_silence_edit(monkeypatch, repair):
    from app.models import Project, ProjectAsset, ProjectClip, ProjectEpisode, ProjectFragment
    from app.services.tasks.context import TaskContext
    from app.services.tasks.handlers import comic

    source = "△ 叶青望向窗外。\n无人声。"
    assert h3.card_dialogue([strip_marks(source)]) == []
    wrong = _draft("She looks out. Narration: <d>[Chinese]叶青望向窗外。</d>")
    right = _draft("She looks out.")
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
            project = Project(id="p", user_id="u", config_json={"official_auto_repair": repair})
            clip = ProjectClip(id="c", project_id="p", episode_id="e", index=1)
            db.add_all([project, ProjectEpisode(id="e", project_id="p", index=1), clip])
            await db.flush()
            ctx = TaskContext(db, SimpleNamespace(payload={}, result={}, user_id="u"), SimpleNamespace(id="u"))
            members = [ProjectFragment(index=1, duration_sec=4, body=source)]
            result = await comic._generate_official_h3_impl(
                ctx, project, clip, members, [], SimpleNamespace(workflow_json={}, field_map={}))
            assert result["repaired"] == (["turns"] if repair else [])
            assert chat.await_count == (2 if repair else 1) and clip.prompt == (right if repair else wrong)
            final, _ = await comic._clip_video_prompt(db, clip, members, project=project, profile=comic.H3, audio_refs=[])
            assert ("<d>" not in final) == repair and "She looks out." in final and "Rain." in final
    finally:
        await engine.dispose()
