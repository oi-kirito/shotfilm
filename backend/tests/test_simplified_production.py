from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from app.services.h3_prompt_template import H3_REF2VA_SYSTEM
from app.services.media_quality import continuity_source_verified
from app.services.tasks.handlers import comic


@pytest.mark.asyncio
@pytest.mark.parametrize('legacy_qa', [True, False])
async def test_playable_video_needs_no_content_reviewer_or_retry(monkeypatch, legacy_qa):
    reviewer = AsyncMock(side_effect=AssertionError('content review must not run'))
    monkeypatch.setattr(comic, 'pick_model', reviewer)
    monkeypatch.setattr(comic, '_review_generation_media', reviewer)
    monkeypatch.setattr(comic.storage, 'probe_media', lambda _: {'width': 1280, 'height': 720, 'duration_sec': 5})
    fragment = SimpleNamespace(status='rendering', video_url='/old.mp4')
    clip = SimpleNamespace(video_status='rendering', video_url='/old.mp4')
    ctx = SimpleNamespace(session=SimpleNamespace(flush=AsyncMock()), task=SimpleNamespace(result={}))
    result = await comic._clip_qa_gate(
        ctx, path=Path('new.mp4'), spec_text='two characters', ref_url='',
        targets=[fragment], clip=clip, label='分镜1', project=SimpleNamespace(config_json={'clip_qa': legacy_qa}),
    )
    assert result is None
    reviewer.assert_not_called()
    assert ctx.task.result == {}
    assert clip.video_url == fragment.video_url == '/old.mp4'


@pytest.mark.asyncio
async def test_unplayable_file_fails_without_destroying_the_old_video(monkeypatch):
    monkeypatch.setattr(comic.storage, 'probe_media', lambda _: {})
    fragment = SimpleNamespace(status='rendering', video_url='/old.mp4')
    clip = SimpleNamespace(video_status='rendering', video_url='/old.mp4')
    ctx = SimpleNamespace(session=SimpleNamespace(flush=AsyncMock()))
    result = await comic._clip_qa_gate(ctx, path=Path('broken.mp4'), spec_text='', ref_url='',
                                     targets=[fragment], clip=clip, label='分镜1')
    assert result.status == 'failed'
    assert fragment.status == clip.video_status == 'failed_hard'
    assert fragment.video_url == clip.video_url == '/old.mp4'


@pytest.mark.asyncio
async def test_planning_does_not_call_a_content_review_model(monkeypatch):
    reviewer = AsyncMock(side_effect=AssertionError('no generation-time review'))
    monkeypatch.setattr(comic, 'pick_model', reviewer)
    assert await comic._generation_plan_gate(SimpleNamespace(), [SimpleNamespace(shots=[{}])]) is None
    reviewer.assert_not_called()


@pytest.mark.asyncio
async def test_first_frame_is_generated_once_without_content_review(monkeypatch):
    image = AsyncMock(return_value='/first.png')
    reviewer = AsyncMock(side_effect=AssertionError('no first-frame review'))
    monkeypatch.setattr(comic, 'synth_first_frame', image)
    monkeypatch.setattr(comic, 'pick_model', reviewer)
    result = await comic._synth_first_frame_gated(None, None, None, prompt='a woman', prev_frame=None,
        clip_id='c', hold_frame=False, spec_text='a woman', label='first frame')
    assert result == '/first.png'
    image.assert_awaited_once()
    reviewer.assert_not_called()


@pytest.mark.asyncio
async def test_native_narration_is_not_burned_into_subtitles(monkeypatch):
    burn = AsyncMock(side_effect=AssertionError('no subtitle encoding'))
    monkeypatch.setattr(comic.storage, 'burn_subtitles', burn)
    original = (Path('native.mp4'), '/native.mp4')
    assert await comic._attach_narration_subtitles(*original, shot={
        'speech': [{'speaker': '旁白', 'text': '夜色渐深。', 'speech_type': 'voice_over'}],
    }) == original
    burn.assert_not_called()


def test_continuity_requires_current_output_not_content_approval():
    video = SimpleNamespace(video_url='/current.mp4', video_status='ready', quality_review=None)
    assert continuity_source_verified(video)
    video.video_status = 'stale'
    assert not continuity_source_verified(video)
    video.video_status, video.video_url = 'ready', None
    assert not continuity_source_verified(video)


def test_native_dialogue_and_voiceover_survive_without_captions():
    prompt = comic._assemble_h3_prompt(
        shots=[{'shot_number': 1, 'start_sec': 0, 'end_sec': 8,
                'visual_content': '女子站在门边。',
                'character_states': [{'character_name': '小林', 'state': 'standing'}]}],
        base_settings={}, project=None, duration=8,
        dialogue=[{'who': '小林', 'text': '是谁？', 'start': 0.5, 'end': 2}],
        voiceover=[{'who': '旁白', 'text': '门外没有回答。', 'start': 3, 'end': 6}],
        assets=[], doc_prompt=None, fallback_prompt='',
    )
    assert prompt.count('<d>[Chinese] 是谁？</d>') == 1
    assert prompt.count('<d>[Chinese] 门外没有回答。</d>') == 1
    assert 'says in an off-screen voiceover' in prompt
    assert 'without subtitles, captions' in prompt
    assert 'No voice-over narration is generated' not in prompt
    assert 'preserve source-required' in H3_REF2VA_SYSTEM.lower()
