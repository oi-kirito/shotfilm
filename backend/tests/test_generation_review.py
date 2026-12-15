from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from app.services import generation_review
from app.services.media_quality import continuity_source_verified, media_review
from app.services.tasks.handlers import comic


def test_render_resolves_saved_episode_model_without_a_stale_browser_override():
    from app.api.projects import _video_only_models
    cfg = {'video_model': 'default', 'episode_video_models': {'episode': 'reference-workflow'}}
    assert _video_only_models(cfg, episode_id='episode') == {'video_generation': 'reference-workflow'}
    assert _video_only_models(cfg, episode_id='other') == {'video_generation': 'default'}
    assert _video_only_models(cfg, 'explicit-api-choice', episode_id='episode') == {'video_generation': 'explicit-api-choice'}


@pytest.mark.parametrize('names,prop', [(['林岚', '周远'], '信封'), (['Mara', 'Eli'], 'wrench')])
def test_structural_review_rejects_duplicate_people_or_early_prop_transfer(names, prop):
    verdict = {key: True for key in generation_review.VIDEO_CHECKS}
    verdict['cast_ok'] = False
    verdict['props_ok'] = False
    verdict['issues'] = [f'{names[0]} duplicated; {prop} transferred before the planned handover']
    review = generation_review.assessment(verdict, generation_review.VIDEO_CHECKS)
    assert review['status'] == 'failed'
    assert review['issues'][0] == verdict['issues'][0]


def test_missing_or_unknown_structural_checks_never_pass():
    verdict = {key: True for key in generation_review.VIDEO_CHECKS}
    verdict['end_ok'] = None
    assert generation_review.assessment(verdict, generation_review.VIDEO_CHECKS)['status'] == 'unverified'
    del verdict['end_ok']
    assert generation_review.assessment(verdict, generation_review.VIDEO_CHECKS)['status'] == 'unverified'
    verdict['end_ok'] = 'true'
    assert generation_review.assessment(verdict, generation_review.VIDEO_CHECKS)['status'] == 'unverified'


def test_low_resolution_finger_detail_does_not_fail_structural_review():
    verdict = {key: True for key in generation_review.VIDEO_CHECKS}
    verdict['finger_detail_ok'] = None
    assert generation_review.assessment(verdict, generation_review.VIDEO_CHECKS)['status'] == 'passed'


@pytest.mark.asyncio
async def test_source_review_rejects_internal_action_state_conflict(monkeypatch):
    chat = AsyncMock(return_value=SimpleNamespace(text='{"valid":false,"issues":["empty hand conflicts with opening grip"]}'))
    monkeypatch.setattr(generation_review, 'chat', chat)
    clips = [{'index': 2, 'shots': [{'start_state': {'characters': [
        {'character_name': 'Mara', 'right_hand': 'empty'}]},
        'opening_composition': 'Mara is already gripping Eli’s wrist and lets go.'}]}]
    review = await generation_review.review_storyboard(object(), 'planner', clips)
    assert review['status'] == 'failed'
    assert 'opening_composition' in chat.call_args.kwargs['messages'][1]['content']


@pytest.mark.asyncio
async def test_storyboard_suspected_conflict_is_rechecked_against_original(monkeypatch):
    judge = AsyncMock(side_effect=[
        {'valid': False, 'issues': ['Opening seated, then rises; actually no conflict.']},
        {'valid': True, 'issues': []},
    ])
    monkeypatch.setattr(generation_review, '_judge', judge)
    clips = [{'index': 8, 'shots': [{'opening_composition': 'Mara sits.',
                                   'visual_content': 'Mara rises and stands.'}]}]
    result = await generation_review.review_storyboard(object(), 'planner', clips)
    assert result['status'] == 'passed'
    assert 'Mara rises and stands.' in judge.await_args_list[1].args[3]


@pytest.mark.asyncio
async def test_storyboard_review_compares_only_current_clip_and_immediate_prior_end(monkeypatch):
    judge = AsyncMock(return_value={'valid': True, 'issues': []})
    monkeypatch.setattr(generation_review, '_judge', judge)
    clips = [{'index': i, 'shots': [{'start_state': {'owner': 'Mara'}, 'end_state': {'step': i}}]} for i in range(1, 4)]
    result = await generation_review.review_storyboard(object(), 'planner', clips, {'step': 0})
    assert result['status'] == 'passed'
    assert judge.await_count == 3
    import json
    inputs = [json.loads(call.args[3]) for call in judge.await_args_list]
    for data in inputs:
        assert len(data['clips']) == 1
        assert data['previous_end']['step'] == data['clips'][0]['index'] - 1


@pytest.mark.asyncio
async def test_demo_or_invalid_source_review_is_not_accepted(monkeypatch):
    monkeypatch.setattr(generation_review, 'chat', AsyncMock(return_value=SimpleNamespace(
        text='{"valid":true,"issues":[]}', raw={'mock': True})))
    assert (await generation_review.review_storyboard(object(), 'planner', []))['status'] == 'unverified'


@pytest.mark.parametrize('change', ['none', 'url', 'version', 'stale', 'manual'])
def test_old_review_does_not_gate_continuation_but_is_bound_to_its_render(change):
    item = SimpleNamespace(video_url='/a.mp4', version=2, video_status='ready', quality_review={
        'video_url': '/a.mp4', 'prompt_version': 2, 'status': 'pending_review',
        'structure_review': {'status': 'passed'},
    })
    if change == 'url':
        item.video_url = '/b.mp4'
    elif change == 'version':
        item.version = 3
    elif change == 'stale':
        item.video_status = 'stale'
    elif change == 'manual':
        item.quality_review.update(source='manual', status='passed', structure_review={})
    assert continuity_source_verified(item) is (change != 'stale')
    review = media_review(item)
    if change in ('none', 'manual'):
        assert review == item.quality_review
    else:
        assert review['status'] == 'pending_review'
        assert 'structure_review' not in review


@pytest.mark.asyncio
@pytest.mark.parametrize('media', [
    {'width': 1920, 'height': 1080, 'duration_sec': 5},
    {'width': 0, 'height': 1080, 'duration_sec': 5},
    {'width': 1920, 'height': 0, 'duration_sec': 5},
    {'width': 1920, 'height': 1080, 'duration_sec': 0},
])
async def test_video_gate_checks_playability_and_preserves_existing_media(monkeypatch, tmp_path, media):
    target = SimpleNamespace(id='f', video_url='/old.mp4', status='rendering')
    clip = SimpleNamespace(id='c', video_url='/old-clip.mp4', video_status='rendering')
    flush = AsyncMock()
    ctx = SimpleNamespace(session=SimpleNamespace(flush=flush), task=SimpleNamespace(result={}))
    reviewer = AsyncMock()
    monkeypatch.setattr(comic, '_review_generation_media', reviewer)
    monkeypatch.setattr(comic.storage, 'probe_media', lambda _: media)

    outcome = await comic._clip_qa_gate(ctx, path=tmp_path/'candidate.mp4', spec_text='Mara alone',
        ref_url='', targets=[target], clip=clip, label='clip', candidate_url='/candidate.mp4')

    reviewer.assert_not_awaited()
    assert ctx.task.result == {}
    assert clip.video_url == '/old-clip.mp4' and target.video_url == '/old.mp4'
    if all(media.values()):
        assert outcome is None
        assert clip.video_status == target.status == 'rendering'
        flush.assert_not_awaited()
    else:
        assert outcome.status == 'failed'
        assert clip.video_status == target.status == 'failed_hard'
        flush.assert_awaited_once()


@pytest.mark.asyncio
async def test_edited_plan_does_not_trigger_a_content_review_at_dispatch(monkeypatch):
    ctx = SimpleNamespace(task=SimpleNamespace(result={'render_children': {'c': 'child'}}))
    clip = SimpleNamespace(id='c', index=1, version=2, shots=[{'opening_composition': 'holding envelope'}])
    model = AsyncMock()
    reviewer = AsyncMock()
    monkeypatch.setattr(comic, 'pick_model', model)
    monkeypatch.setattr(generation_review, 'review_storyboard', reviewer)
    assert await comic._generation_plan_gate(ctx, [clip]) is None
    model.assert_not_awaited()
    reviewer.assert_not_awaited()


@pytest.mark.asyncio
async def test_incomplete_frame_coverage_never_calls_vision_or_authorizes(monkeypatch, tmp_path):
    monkeypatch.setattr(generation_review.storage, 'probe_media', lambda _: {'duration_sec': 5})
    monkeypatch.setattr(generation_review, '_frame_sample_plan', lambda *_: ([0.5], True))
    monkeypatch.setattr(generation_review, '_extract_frames', AsyncMock(return_value=[]))
    judge = AsyncMock()
    monkeypatch.setattr(generation_review, '_judge', judge)
    result = await generation_review.review_media(client=object(), model='vision', path=tmp_path/'a.mp4',
        shots=[], spec_text='one person', out_dir=tmp_path/'qa')
    assert result['status'] == 'unverified'
    judge.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize('answer,expected', [('AAAAAA', True), ('unknown', False)])
async def test_image_input_probe_requires_the_hidden_visual_code(monkeypatch, answer, expected):
    monkeypatch.setattr(generation_review.secrets, 'choice', lambda _: 'A')
    judge = AsyncMock(return_value={'visible_code': answer})
    monkeypatch.setattr(generation_review, '_judge', judge)
    assert await generation_review.verify_image_input(object(), 'model') is expected
    args = judge.call_args.args
    assert 'AAAAAA' not in args[2]
    assert args[3][0]['image_url']['url'].startswith('data:image/png;base64,')


@pytest.mark.asyncio
async def test_canonical_prop_transfer_conflict_does_not_block_dispatch(monkeypatch):
    previous = SimpleNamespace(shots=[{'end_state': {'props': [{'prop_name': 'wrench', 'owner': 'Mara'}]}}])
    clip = SimpleNamespace(id='c', index=2, version=1, shots=[{
        'start_state': {'props': [{'prop_name': 'wrench', 'owner': 'Eli'}]},
    }])
    ctx = SimpleNamespace(task=SimpleNamespace(result={}))
    model = AsyncMock()
    monkeypatch.setattr(comic, 'pick_model', model)
    assert await comic._generation_plan_gate(ctx, [clip], previous) is None
    model.assert_not_awaited()


@pytest.mark.asyncio
async def test_review_observes_actual_picture_before_receiving_story(monkeypatch, tmp_path):
    picture = tmp_path/'frame.png'
    picture.write_bytes(b'image')
    judge = AsyncMock(side_effect=[
        {'frames': [{'people': ['left foreground shoulder', 'center woman', 'right man'], 'props': ['box']}]},
        {**{key: True for key in generation_review.IMAGE_CHECKS}, 'cast_ok': False},
    ])
    monkeypatch.setattr(generation_review, '_judge', judge)
    result = await generation_review.review_media(client=object(), model='vision', path=picture,
        shots=[{'opening_composition': 'Mara and Eli only'}], spec_text='Mara and Eli only',
        out_dir=tmp_path/'qa', image=True)
    assert result['status'] == 'failed'
    first_content = judge.await_args_list[0].args[3]
    assert 'Mara' not in str(first_content)
    assert 'foreground shoulder' in str(judge.await_args_list[1].args[3])
    assert len(result['observations'][0]['people']) == 3


@pytest.mark.asyncio
async def test_reference_only_workflow_can_submit_a_story_without_generating_first_frame(monkeypatch):
    create = AsyncMock(return_value=SimpleNamespace(id='video-child'))
    monkeypatch.setattr(comic, 'create_task_run', create)
    graph = {'1': {'class_type': 'MiniMaxH3ReferenceToVideo', 'inputs': {}}}
    ctx = SimpleNamespace(session=None,user=None,task=SimpleNamespace(result={}),param=lambda key,default=None: default)
    workflow = SimpleNamespace(id='ref2va',workflow_json=graph, field_map={})
    synth = AsyncMock()
    monkeypatch.setattr(comic, '_synth_first_frame_gated', synth)
    await comic.ComicRenderEpisode()._queue_comfy_video(ctx, project=SimpleNamespace(id='p',config_json={}), workflow=workflow,
            prompt='story', first_frame_url=None, last_frame_url=None, reference_image_urls=[],
            duration=5, clip_id='any-story', stage='Generating')
    assert create.call_args.kwargs['payload']['first_frame_url'] is None
    synth.assert_not_awaited()


@pytest.mark.asyncio
async def test_comfy_image_selection_never_silently_uses_another_image_provider(monkeypatch):
    model = AsyncMock()
    monkeypatch.setattr(comic, 'pick_model', model)
    synth = AsyncMock(return_value='/first.png')
    monkeypatch.setattr(comic, '_comfy_first_frame', synth)
    monkeypatch.setattr(comic, '_fragment_ref_images_named', AsyncMock(return_value=[('/ref.png', 'Mara', '')]))
    def no_external_encoding(_url):
        raise AssertionError('ComfyUI must receive original paths, not external-provider data URLs')
    monkeypatch.setattr(comic, '_upstream_image', no_external_encoding)
    ctx = SimpleNamespace(param=lambda key, default=None: {'image_generation': '__comfy_workflow__:chosen'} if key == 'models' else default)
    assert await comic.synth_first_frame(ctx, None, SimpleNamespace(id='p', config_json={}),
        prompt='new scene', prev_frame=None, clip_id=None) == '/first.png'
    assert synth.call_args.args[2] == 'chosen'
    model.assert_not_awaited()


@pytest.mark.asyncio
async def test_comfy_first_frame_waits_reuses_and_preserves_cloud_route(monkeypatch):
    workflow = SimpleNamespace(id='workflow', user_id='u', enabled=True, output_type='image',
        workflow_json={'4': {'class_type': 'TextEncodeQwenImage21', 'inputs': {}}})
    child = SimpleNamespace(id='child', user_id='u', status='pending', result={})
    asset = SimpleNamespace(id='image', type='image', cdn_url=None, url='/first.png')
    async def get(model, key):
        return workflow if model is comic.ComfyWorkflow else child if model is comic.TaskRun else asset
    ctx = SimpleNamespace(session=SimpleNamespace(get=get), user=None,
        task=SimpleNamespace(user_id='u', result={}, asset_ids=[]),
        param=lambda key, default=None: ['seetacloud'] if key == 'required_tags' else default)
    create = AsyncMock(return_value=child)
    monkeypatch.setattr(comic, 'create_task_run', create)
    for _ in range(2):
        with pytest.raises(comic._FirstFramePending):
            await comic._comfy_first_frame(ctx, SimpleNamespace(id='p', config_json={}), 'workflow', 'Mara alone', ['/ref.png'], '16:9')
    create.assert_awaited_once()
    assert create.call_args.kwargs['payload']['required_tags'] == ['seetacloud']
    assert create.call_args.kwargs['payload']['reference_image_urls'] == ['/ref.png']
    child.status = 'succeeded'
    child.result = {'assets': [{'id': 'image'}]}
    assert await comic._comfy_first_frame(ctx, SimpleNamespace(id='p'), 'workflow', 'Mara alone', ['/ref.png'], '16:9') == '/first.png'
    assert ctx.task.asset_ids == ['image']
    child.status = 'failed'
    child.error = 'OOM'
    with pytest.raises(comic.HandlerError, match='OOM'):
        await comic._comfy_first_frame(ctx, SimpleNamespace(id='p'), 'workflow', 'Mara alone', ['/ref.png'], '16:9')
    create.assert_awaited_once()


@pytest.mark.asyncio
async def test_render_handler_waits_for_image_child_and_resumes_without_video_poll(monkeypatch):
    handler = comic.ComicRenderEpisode()
    handler._run = AsyncMock(side_effect=comic._FirstFramePending('image-child'))
    ctx = SimpleNamespace(task=SimpleNamespace(result={'comfy_first_frame': {'child_id': 'image-child'}}, upstream_task_id='image-child'),
        session=SimpleNamespace(get=AsyncMock(return_value=SimpleNamespace(status='running'))))
    assert (await handler.run(ctx)).status == 'awaiting_poll'
    handler._poll = AsyncMock()
    assert (await handler.poll(ctx)).status == 'running'
    ctx.session.get.return_value.status = 'succeeded'
    assert (await handler.poll(ctx)).status == 'requeued'
    handler._poll.assert_not_awaited()
