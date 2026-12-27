from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
import pytest_asyncio
from fastapi import HTTPException
from sqlalchemy.ext.asyncio import create_async_engine, async_sessionmaker

from app.api import projects
from app.models import Base, ProjectClip, ProjectFragment, ComfyWorkflow
from app.schemas import ClipBridgeIn
from app.services import clip_repair, production_prompts
from app.services import comfyui as workflow_service
from app.services.tasks.handlers import comic, comfyui


@pytest_asyncio.fixture
async def bridge_setup(monkeypatch, tmp_path):
    engine = create_async_engine('sqlite+aiosqlite:///:memory:')
    async with engine.begin() as conn:
        await conn.run_sync(Base.metadata.create_all)
    async with async_sessionmaker(engine, expire_on_commit=False)() as session:
        clips = []
        for i in range(1, 4):
            (tmp_path / f'{i}.mp4').write_bytes(b'video')
            clip = ProjectClip(id=f'c{i}', project_id='p', episode_id='e', index=i,
                prompt='current draft', version=2, video_status='stale', video_url=f'/{i}.mp4')
            session.add_all([clip, ProjectFragment(id=f'f{i}', project_id='p', episode_id='e',
                clip_id=clip.id, index=i, status='stale')])
            clips.append(clip)
        await session.flush()
        monkeypatch.setattr(clip_repair.storage, 'local_path', lambda url: tmp_path / url.lstrip('/'))
        monkeypatch.setattr(projects, '_own', AsyncMock(return_value=SimpleNamespace(id='p', config_json={})))
        monkeypatch.setattr(projects, '_own_clip', AsyncMock(return_value=clips[1]))
        yield session, clips
    await engine.dispose()


@pytest.mark.asyncio
async def test_bridge_uses_confirmed_stale_boundaries_and_preserves_original(bridge_setup, monkeypatch):
    session, clips = bridge_setup
    create = AsyncMock(return_value=SimpleNamespace(id='task'))
    monkeypatch.setattr(projects.task_svc, 'create_task', create)
    monkeypatch.setattr(projects, 'task_out', lambda row: {'id': row.id})
    body = ClipBridgeIn(version=2, previous_video_urls=['/1.mp4'], next_video_urls=['/3.mp4'])
    await projects.bridge_clip('p', 'c2', body, SimpleNamespace(id='u'), session)
    payload = create.call_args.kwargs['payload']
    assert payload['bridge_previous_urls'] == ['/1.mp4']
    assert payload['bridge_next_urls'] == ['/3.mp4']
    assert payload['resolution'] == '480p'
    assert clips[1].video_url == '/2.mp4'
    workflow = await session.get(ComfyWorkflow, payload['bridge_workflow_id'])
    assert workflow.field_map['first_frame']['path'] == '114.inputs.image'
    assert workflow.field_map['last_frame']['path'] == '144.inputs.image'
    assert workflow.field_map['width']['path'] == '122.inputs.自定义宽'
    assert '124' not in workflow.workflow_json


@pytest.mark.asyncio
@pytest.mark.parametrize('change', ['target_draft', 'neighbor_video', 'neighbor_rendering', 'neighbor_missing', 'first_clip'])
async def test_bridge_rejects_changed_or_unavailable_boundaries(bridge_setup, monkeypatch, change):
    session, clips = bridge_setup
    create = AsyncMock()
    monkeypatch.setattr(projects.task_svc, 'create_task', create)
    if change == 'target_draft':
        clips[1].version += 1
    elif change == 'neighbor_video':
        clips[0].video_url = '/3.mp4'
    elif change == 'neighbor_rendering':
        clips[2].video_status = 'rendering'
    elif change == 'neighbor_missing':
        clips[2].video_url = '/missing.mp4'
    else:
        monkeypatch.setattr(projects, '_own_clip', AsyncMock(return_value=clips[0]))
    with pytest.raises(HTTPException) as error:
        await projects.bridge_clip('p', 'c2', ClipBridgeIn(version=2,
            previous_video_urls=['/1.mp4'], next_video_urls=['/3.mp4']), SimpleNamespace(id='u'), session)
    assert error.value.status_code == 409
    create.assert_not_awaited()


def keyframe_prompt():
    return ('integrated_multimodal_description: [Shot 1] The woman raises her forearm once and says '
            '<d>[Chinese] 你干什么！</d>\n\noverall_soundscape: Rain.\n\nnon_diegetic_music: N/A')


@pytest.mark.asyncio
async def test_first_only_preset_has_native_first_frame_and_no_last_frame(bridge_setup):
    session, _ = bridge_setup
    workflow = await clip_repair.repair_workflow(session, 'u', first_frame_only=True)
    assert workflow.field_map['first_frame']['path'] == '114.inputs.image'
    assert 'last_frame' not in workflow.field_map
    assert 'last_frame' not in workflow.workflow_json['139']['inputs']
    assert '144' not in workflow.workflow_json
    assert (await clip_repair.repair_workflow(session, 'u', first_frame_only=True)).id == workflow.id


@pytest.mark.asyncio
async def test_first_only_compiler_uses_one_actual_image_and_no_tail_preface(monkeypatch):
    chat = AsyncMock(return_value=SimpleNamespace(text=keyframe_prompt()))
    monkeypatch.setattr(production_prompts, 'chat', chat)
    text = await production_prompts.compile_keyframe_h3(keyframe_prompt(), 5, object(), 'text',
        first_frame_only=True, boundary_images=['data:image/png;base64,first'])
    assert text.startswith('For the target video, at 0.00 seconds')
    assert 'Picture 2' not in text
    assert comfyui._prompt_with_character_reference(text, {}, has_references=False,
        h3=True, h3_has_first_frame=True) == text
    assert 'data:image/png;base64,first' in str(chat.call_args.kwargs['messages'])
    chat.return_value = SimpleNamespace(text=keyframe_prompt() + '\n<Picture 2>')
    with pytest.raises(ValueError, match='未提供'):
        await production_prompts.compile_keyframe_h3(keyframe_prompt(), 5, object(), 'text', first_frame_only=True)


@pytest.mark.asyncio
@pytest.mark.parametrize('review_status', ['passed', 'failed', 'unverified'])
async def test_native_first_queue_keeps_the_frame_without_content_review(bridge_setup, monkeypatch, tmp_path, review_status):
    session, _ = bridge_setup
    workflow = await clip_repair.repair_workflow(session, 'u', first_frame_only=True)
    first = tmp_path/'first.png'
    first.touch()
    monkeypatch.setattr(comic.storage, 'local_path', lambda _: first)
    reviewer = AsyncMock(return_value={'status': review_status, 'issues': ['test']})
    monkeypatch.setattr(comic, '_review_generation_media', reviewer)
    create = AsyncMock(return_value=SimpleNamespace(id='child'))
    monkeypatch.setattr(comic, 'create_task_run', create)
    ctx = SimpleNamespace(session=session, user=None, task=SimpleNamespace(result={}),
        param=lambda key, default=None: default)
    operation = comic.ComicRenderEpisode()._queue_comfy_video(ctx, project=SimpleNamespace(id='p', config_json={}),
        workflow=workflow, prompt=keyframe_prompt(), first_frame_url='/first.png', last_frame_url=None,
        reference_image_urls=['/identity.png'], extra_h3_images=['/extra.png'],
        scene_state_reference='/previous.png', duration=5, stage='Generating', clip_id='c')
    await operation
    payload = create.call_args.kwargs['payload']
    assert payload['first_frame_url'] == '/first.png'
    assert payload['reference_image_urls'] == []
    reviewer.assert_not_awaited()


def test_h3_fixed_dimensions_follow_requested_resolution_and_ratio():
    workflow = {'1': {'class_type': 'MiniMaxH3ImageToVideo', 'inputs': {}}}
    ctx = SimpleNamespace(param=lambda key, default=None: {'resolution': '480p', 'ratio': '9:16'}.get(key, default))
    fields = comfyui._field_values(ctx, workflow, {})
    assert (fields['width'], fields['height']) == (480, 864)


def test_h3_resolution_reaches_native_latent_preset_in_submitted_graph():
    import json
    from pathlib import Path

    graph = json.loads((Path(__file__).parents[1] / 'workflows/h3-seetacloud/u02-first-last-frame.api.json').read_text(encoding='utf-8'))
    fields = workflow_service.detect_fields(graph)
    ctx = SimpleNamespace(param=lambda key, default=None: {'resolution': '480p', 'ratio': '9:16'}.get(key, default))
    out = workflow_service.apply_fields(graph, fields, comfyui._field_values(ctx, graph, fields))
    assert (out['122']['inputs']['自定义宽'], out['122']['inputs']['自定义高']) == (480, 864)


@pytest.mark.asyncio
async def test_keyframe_compiler_preserves_dialogue_and_alignment_without_i2v_prefix(monkeypatch):
    monkeypatch.setattr(production_prompts, 'chat', AsyncMock(return_value=SimpleNamespace(text=keyframe_prompt())))
    text = await production_prompts.compile_keyframe_h3(keyframe_prompt(), 5, object(), 'text')
    assert 'Picture 2 (from Shot 1) aligns with the 5.00-second mark' in text
    assert comfyui._prompt_with_character_reference(text, {}, has_references=False,
        h3=True, h3_has_first_frame=True) == text


@pytest.mark.asyncio
async def test_keyframe_compiler_receives_actual_boundaries_in_opening_ending_order(monkeypatch):
    chat = AsyncMock(return_value=SimpleNamespace(text=keyframe_prompt()))
    monkeypatch.setattr(production_prompts, 'chat', chat)
    await production_prompts.compile_keyframe_h3(keyframe_prompt(), 5, object(), 'vision',
        boundary_images=['data:image/jpeg;base64,FIRST', 'data:image/jpeg;base64,LAST'])
    content = chat.call_args.kwargs['messages'][1]['content']
    assert [part['image_url']['url'] for part in content if part['type'] == 'image_url'] == [
        'data:image/jpeg;base64,FIRST', 'data:image/jpeg;base64,LAST']
    assert 'opening frame' in content[1]['text']
    assert 'ending frame' in content[3]['text']
    chat.reset_mock()
    with pytest.raises(ValueError, match='两张'):
        await production_prompts.compile_keyframe_h3(keyframe_prompt(), 5, object(), 'vision', boundary_images=['one'])
    chat.assert_not_awaited()


@pytest.mark.asyncio
async def test_keyframe_compiler_allows_actual_first_and_last_picture_references(monkeypatch):
    prompt = keyframe_prompt().replace('The woman', 'From <Picture 1> toward <Picture 2>, the woman')
    monkeypatch.setattr(production_prompts, 'chat', AsyncMock(return_value=SimpleNamespace(text=prompt)))
    assert '<Picture 2>' in await production_prompts.compile_keyframe_h3(keyframe_prompt(), 5, object(), 'text')


@pytest.mark.asyncio
async def test_keyframe_compiler_resolves_known_source_subject_without_new_reference_slot(monkeypatch):
    source = '<Subject 1> is Alice, the woman shown in <Picture 1>.\n' + keyframe_prompt()
    prompt = keyframe_prompt().replace('The woman', '<Subject 1>')
    monkeypatch.setattr(production_prompts, 'chat', AsyncMock(return_value=SimpleNamespace(text=prompt)))
    result = await production_prompts.compile_keyframe_h3(source, 5, object(), 'text')
    assert 'Alice raises her forearm' in result
    assert '<Subject' not in result


@pytest.mark.asyncio
@pytest.mark.parametrize("first_frame_only", [False, True])
async def test_keyframe_preserves_inner_audio_without_moving_the_visible_mouth(monkeypatch, first_frame_only):
    source = keyframe_prompt().replace('and says', 'and listens. The off-screen speaker Alice (S1) says in an off-screen voiceover:')
    source = source.replace('</d>', '</d> Speak only within 0.30-1.41 seconds. Alice (S1) says: <d>[Chinese] 别动。</d>')
    wrong = source.replace('The off-screen speaker Alice (S1) says in an off-screen voiceover:', 'Alice (S1) says:')
    chat = AsyncMock(return_value=SimpleNamespace(text=wrong))
    monkeypatch.setattr(production_prompts, 'chat', chat)
    with pytest.raises(ValueError, match='画外'):
        await production_prompts.compile_keyframe_h3(source, 5, object(), 'text', first_frame_only=first_frame_only)
    chat.return_value = SimpleNamespace(text=source)
    text = await production_prompts.compile_keyframe_h3(source, 5, object(), 'text', first_frame_only=first_frame_only)
    assert '你干什么！</d> while all visible lips remain completely closed. Speak only within 0.30-1.41' in text
    assert 'Alice (S1) says: <d>[Chinese] 别动。</d>' in text
    assert text.count('lips remain completely closed') == 1


@pytest.mark.asyncio
async def test_keyframe_compiler_rejects_a_dialogue_speaker_swap(monkeypatch):
    source = keyframe_prompt().replace('says', '(S1) says')
    monkeypatch.setattr(production_prompts, 'chat', AsyncMock(return_value=SimpleNamespace(text=source.replace('(S1)', '(S2)'))))
    with pytest.raises(ValueError, match='说话人'):
        await production_prompts.compile_keyframe_h3(source, 5, object(), 'text')


@pytest.mark.asyncio
@pytest.mark.parametrize('replacement', ['', 'Speak only within 0.30-2.50 seconds'])
async def test_keyframe_compiler_rejects_missing_or_changed_speech_window(monkeypatch, replacement):
    window = 'Speak only within 0.30-1.41 seconds'
    source = keyframe_prompt().replace('</d>', '</d> ' + window)
    chat = AsyncMock(return_value=SimpleNamespace(text=source.replace(window, replacement)))
    monkeypatch.setattr(production_prompts, 'chat', chat)
    with pytest.raises(ValueError, match='发声时间窗'):
        await production_prompts.compile_keyframe_h3(source, 5, object(), 'text')
    chat.return_value = SimpleNamespace(text=source.replace('0.30-1.41', '0.3–1.410'))
    assert '</d>' in await production_prompts.compile_keyframe_h3(source, 5, object(), 'text')


@pytest.mark.asyncio
@pytest.mark.parametrize('text', [keyframe_prompt().replace('你干什么！', '别动！'),
    keyframe_prompt().replace('[Shot 1]', '[Shot 2]'), keyframe_prompt() + '\n<Audio 1>',
    keyframe_prompt().replace('Rain.', '')])
async def test_keyframe_compiler_blocks_changed_contract_before_submission(monkeypatch, text):
    monkeypatch.setattr(production_prompts, 'chat', AsyncMock(return_value=SimpleNamespace(text=text)))
    with pytest.raises(ValueError):
        await production_prompts.compile_keyframe_h3(keyframe_prompt(), 5, object(), 'text')


@pytest.mark.asyncio
async def test_bridge_resume_finishes_or_fails_without_resubmitting(bridge_setup):
    session, clips = bridge_setup
    handler = comic.ComicRenderFragment()
    handler._queue_comfy_video = AsyncMock()
    ctx = SimpleNamespace(session=session, task=SimpleNamespace(result={'bridge_started': True}),
        param=lambda key, default=None: {'bridge_clip_id': 'c2', 'project_id': 'p'}.get(key, default))
    with pytest.raises(comic.HandlerError):
        await handler._run(ctx)
    assert clips[1].video_url == '/2.mp4'
    clips[1].video_status = 'ready'
    assert (await handler._run(ctx)).status == 'succeeded'
    handler._queue_comfy_video.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize('vision', [True, False])
async def test_bridge_preparation_sends_real_images_or_stops_before_submission(bridge_setup, monkeypatch, vision):
    session, clips = bridge_setup
    workflow = await clip_repair.repair_workflow(session, 'u')
    monkeypatch.setattr(clip_repair, 'extract_boundary', AsyncMock(side_effect=['/first.jpg', '/last.jpg']))
    monkeypatch.setattr(comic, '_get_project', AsyncMock(return_value=SimpleNamespace(id='p')))
    monkeypatch.setattr(comic, '_clip_video_prompt', AsyncMock(return_value=(keyframe_prompt(), '')))
    monkeypatch.setattr(comic.comfy_service, 'choose_instance', AsyncMock())
    monkeypatch.setattr(comic, 'pick_model', AsyncMock(return_value=SimpleNamespace(
        capabilities={'input_formats': ['text', 'image'] if vision else ['text']},
        provider_key='test', upstream_model='vision')))
    monkeypatch.setattr(comic, 'get_ark_client', lambda key: object())
    monkeypatch.setattr(comic.storage, 'inline_image', lambda url: 'data:' + url)
    compile = AsyncMock(return_value=keyframe_prompt())
    monkeypatch.setattr(production_prompts, 'compile_keyframe_h3', compile)
    handler = comic.ComicRenderFragment()
    handler._queue_comfy_video = AsyncMock(return_value=comic.TaskOutcome.awaiting('child'))
    params = {'bridge_clip_id': 'c2', 'project_id': 'p', 'bridge_version': 2,
        'bridge_previous_urls': ['/1.mp4'], 'bridge_next_urls': ['/3.mp4'],
        'bridge_workflow_id': workflow.id}
    ctx = SimpleNamespace(session=session, task=SimpleNamespace(id='task', user_id='u', result={}),
        param=lambda key, default=None: params.get(key, default))
    if vision:
        await handler._run_bridge(ctx)
        assert compile.call_args.kwargs['boundary_images'] == ['data:/first.jpg', 'data:/last.jpg']
        assert handler._queue_comfy_video.await_count == 1
        assert clips[1].video_url == '/2.mp4'
    else:
        with pytest.raises(comic.HandlerError, match='支持图片输入'):
            await handler._run_bridge(ctx)
        compile.assert_not_awaited()
        handler._queue_comfy_video.assert_not_awaited()
        assert clips[1].video_status == 'stale'


@pytest.mark.asyncio
async def test_queued_repairs_cannot_overwrite_each_others_boundary_uploads():
    import httpx

    filenames = []
    async def post(url, *, files, data):
        filenames.append(files['image'][0])
        assert data['overwrite'] == 'false'
        return httpx.Response(200, json={'name': filenames[-1]}, request=httpx.Request('POST', url))
    client = SimpleNamespace(post=post)
    first = await comfyui._upload_remote_image(client, 'https://comfy.example',
        filename='shotfilm_first_frame.png', data=b'first boundary', mime='image/png')
    second = await comfyui._upload_remote_image(client, 'https://comfy.example',
        filename='shotfilm_first_frame.png', data=b'different boundary', mime='image/png')
    assert first != second
    assert first == filenames[0] and second == filenames[1]


@pytest.mark.asyncio
async def test_video_child_keeps_requested_cloud_routing(monkeypatch):
    create = AsyncMock(return_value=SimpleNamespace(id='child'))
    monkeypatch.setattr(comic, 'create_task_run', create)
    ctx = SimpleNamespace(session=None, user=None, task=SimpleNamespace(result={}),
        param=lambda key, default=None: {'required_tags': ['seetacloud']}.get(key, default))
    workflow = SimpleNamespace(id='workflow', workflow_json={}, field_map={})
    await comic.ComicRenderEpisode()._queue_comfy_video(ctx, project=SimpleNamespace(id='p'),
        workflow=workflow, prompt='English plan', first_frame_url=None, last_frame_url=None,
        reference_image_urls=[], duration=5, stage='Generating')
    assert create.call_args.kwargs['payload']['required_tags'] == ['seetacloud']


@pytest.mark.asyncio
async def test_episode_request_keeps_requested_cloud_routing(monkeypatch):
    from app.schemas import RenderEpisodeIn

    create = AsyncMock(return_value=SimpleNamespace(id='task'))
    monkeypatch.setattr(projects, '_own', AsyncMock(return_value=SimpleNamespace(id='p', config_json={})))
    monkeypatch.setattr(projects, '_ensure_episode_render_idle', AsyncMock())
    monkeypatch.setattr(projects, '_revive_failed_renders', AsyncMock())
    monkeypatch.setattr(projects.task_svc, 'create_task', create)
    monkeypatch.setattr(projects, 'task_out', lambda task: {'id': task.id})
    session = SimpleNamespace(get=AsyncMock(return_value=SimpleNamespace(id='e', project_id='p')))
    await projects.render_episode('p', 'e', RenderEpisodeIn(fragment_ids=['f'], reset=False,
        required_tags=['seetacloud']), SimpleNamespace(id='u'), session)
    assert create.call_args.kwargs['payload']['required_tags'] == ['seetacloud']
