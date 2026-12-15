import json
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest

from app.services import h3_local_optimizer as optimizer
from app.services.tasks.context import TaskContext
from app.services.tasks.handlers import comic, comfyui


def prompt():
    return '\n\n'.join(key + ':\n' + body for key, body in {
        'subject_definitions':
            '<Picture 1> is Shen Li, shown in the single-character sheet.\n'
            '<Picture 2> is the rainy courtyard with wet stone.',
        'summary': '[reference generation] A 5.00-second shot.',
        'retention_analysis':
            '<Picture 1>: fully_preserved - Shen Li identity.\n'
            '<Picture 2>: fully_preserved - courtyard.',
        'detailed_description': '[Shot 1] Shen Li turns in the rainy courtyard.',
        'overall_soundscape': 'Rain.', 'non_diegetic_music': 'N/A',
    }.items())


def test_optimizer_uses_only_real_ordered_images_and_no_example_inputs():
    graph = optimizer.optimizer_graph(prompt(), ['woman.png', 'shelter.png'])
    assert graph['1']['inputs']['image'] == 'woman.png'
    assert graph['2']['inputs']['image'] == 'shelter.png'
    assert '3' not in graph and '9' not in graph
    assert graph['15']['inputs']['图片2'] == ['2', 0]
    assert '图片3' not in graph['15']['inputs']
    assert graph['15']['inputs']['提示词'] == prompt()
    assert graph['15']['inputs']['生成后自动卸载'] is True
    with pytest.raises(ValueError):
        optimizer.optimizer_graph(prompt(), [])


def test_optimizer_accepts_panel_json_envelope():
    data = {key: 'Body.' for key in optimizer.SECTIONS}
    data['subject_definitions'] = ['<Subject 1> from <Picture 1>.']
    result = optimizer.optimizer_text({'13': {'text': [json.dumps(data)]}})
    assert result.startswith('subject_definitions:\n<Subject 1>')
    assert result.count('summary:') == 1


@pytest.mark.asyncio
async def test_local_vision_reads_images_and_returns_validated_text(monkeypatch):
    upload = AsyncMock(return_value='actual.png')
    monkeypatch.setattr(comfyui, '_upload_remote_image_url', upload)
    submitted = []

    class Client:
        async def __aenter__(self): return self
        async def __aexit__(self, *_args): pass
        async def get(self, url):
            data = ({'queue_running': [], 'queue_pending': []} if url.endswith('/queue') else
                    {'vision-job': {'outputs': {'13': {'text': [prompt()]}},
                                    'status': {'status_str': 'success'}}})
            return httpx.Response(200, json=data, request=httpx.Request('GET', url))
        async def post(self, url, json):
            submitted.append(json)
            return httpx.Response(200, json={'prompt_id': 'vision-job'}, request=httpx.Request('POST', url))

    monkeypatch.setattr(optimizer.httpx, 'AsyncClient', lambda **_kwargs: Client())
    result = await optimizer.compile_local_h3(
        prompt(), ['/shen-li.png', '/courtyard.png'], 'https://comfy'
    )
    assert result == prompt()
    assert submitted[0]['prompt']['1']['inputs']['image'] == 'actual.png'
    assert [call.args[2] for call in upload.await_args_list] == [
        '/shen-li.png', '/courtyard.png',
    ]


@pytest.mark.asyncio
async def test_workbench_local_mode_never_calls_paid_text_model(monkeypatch):
    compile_local = AsyncMock(return_value=prompt())
    monkeypatch.setattr(optimizer, 'compile_local_h3', compile_local)
    monkeypatch.setattr(comic.comfy_service, 'choose_instance', AsyncMock(
        return_value=SimpleNamespace(scope='remote', base_url='https://comfy')))
    monkeypatch.setattr(comic, 'pick_model', AsyncMock(side_effect=AssertionError('No text API fallback')))
    create = AsyncMock(return_value=SimpleNamespace(id='video-child'))
    monkeypatch.setattr(comic, 'create_task_run', create)
    task = SimpleNamespace(user_id='user', result={}, payload={})
    workflow = SimpleNamespace(id='workflow', workflow_json={
        '1': {'class_type': 'MiniMaxH3ReferenceToVideo', 'inputs': {}}},
        field_map={'prompt_optimizer': 'local_vision'})
    session = SimpleNamespace(commit=AsyncMock())
    # The transport test uses the same compiled text as its actual two-image
    # reference list, so the final contract remains enforceable.
    compile_local.return_value = prompt()
    await comic.ComicRenderEpisode()._queue_comfy_video(
        TaskContext(session, task, None), project=SimpleNamespace(id='project', type='comic_v3', prod_style='3d', config_json={'h3_prompt_mode': 'fast'}),
        workflow=workflow, prompt=prompt(), first_frame_url=None, last_frame_url=None,
        reference_image_urls=['shen-li.png', 'courtyard.png'], duration=5, stage='submit')
    assert compile_local.call_args.args[1] == ['shen-li.png', 'courtyard.png']
    assert create.call_args.kwargs['payload']['prompt'] == prompt()
    session.commit.assert_awaited_once()


@pytest.mark.asyncio
@pytest.mark.parametrize('style', ['3d', 'realistic'])
async def test_extra_picture_numbers_match_upload_order_with_a_scene_anchor(monkeypatch, style):
    compile_prompt = AsyncMock(side_effect=lambda source, *_args, **_kwargs: source)
    monkeypatch.setattr('app.services.production_prompts.compile_workbench_h3', compile_prompt)
    monkeypatch.setattr(comic, 'pick_model', AsyncMock(return_value=SimpleNamespace(
        provider_key='text', upstream_model='planner')))
    monkeypatch.setattr(comic, 'get_ark_client', lambda _: object())
    create = AsyncMock(return_value=SimpleNamespace(id='video-child'))
    monkeypatch.setattr(comic, 'create_task_run', create)
    workflow = SimpleNamespace(id='workflow', workflow_json={
        '1': {'class_type': 'MiniMaxH3ReferenceToVideo', 'inputs': {}}}, field_map={})
    task = SimpleNamespace(user_id='user', result={}, payload={})
    session = SimpleNamespace(
        commit=AsyncMock(),
        scalars=AsyncMock(return_value=SimpleNamespace(first=lambda: None)),
        execute=AsyncMock(return_value=SimpleNamespace(
            scalars=lambda: SimpleNamespace(all=lambda: []),
        )),
    )
    await comic.ComicRenderEpisode()._queue_comfy_video(
        TaskContext(session, task, None), project=SimpleNamespace(id='project', type='comic_v3', prod_style=style, config_json={'h3_prompt_mode': 'fast'}),
        workflow=workflow, prompt=prompt(), first_frame_url=None, last_frame_url=None,
        reference_image_urls=['identity.png'],
        extra_h3_images=['identity.png', 'detail.png', 'detail.png'],
        scene_state_reference='tail.jpg', duration=5, stage='submit')
    payload = create.call_args.kwargs['payload']
    assert payload['reference_image_urls'] == ['identity.png', 'detail.png', 'tail.jpg']
    assert '<Picture 2>: An additional user-provided visual reference' in payload['prompt']
    assert '<Picture 3> is the actual final frame' in payload['prompt']
    assert compile_prompt.call_args.args[1] == 2
    assert '<Picture 3>' not in compile_prompt.call_args.args[0]
    assert compile_prompt.call_args.kwargs['allow_film_reference'] is (style == 'realistic')
    system = compile_prompt.call_args.kwargs['system_prompt']
    assert ('Source & Continuity Kernel' in system) is (style == 'realistic')


@pytest.mark.asyncio
async def test_changing_optimizer_preserves_character_reference_choice():
    from app.api.comfyui import patch_workflow
    from app.schemas import ComfyWorkflowPatch
    row = SimpleNamespace(id='w', user_id='u', project_id=None, name='H3',
        workflow_json={'1': {'class_type': 'MiniMaxH3ReferenceToVideo', 'inputs': {}}},
        field_map={'character_reference_mode': 'sheet'}, output_node_id=None,
        output_type='video', enabled=True)
    session = SimpleNamespace(get=AsyncMock(return_value=row), flush=AsyncMock())
    await patch_workflow('w', ComfyWorkflowPatch(prompt_optimizer='local_vision'), SimpleNamespace(id='u'), session)
    assert row.field_map == {'character_reference_mode': 'sheet', 'prompt_optimizer': 'local_vision'}
    await patch_workflow('w', ComfyWorkflowPatch(character_reference_mode='bust'), SimpleNamespace(id='u'), session)
    assert row.field_map['prompt_optimizer'] == 'local_vision'


@pytest.fixture(autouse=True)
def resolve_templates_for_transport(monkeypatch):
    monkeypatch.setattr(comic, 'resolve_system_prompt', AsyncMock(
        side_effect=lambda _session, **kwargs: kwargs['base']))
