import json
from types import SimpleNamespace

import pytest

from app.services.canvas_agent import ProductionPlanError, _canvas_skills, _normalize_workflow_duration, _sanitize_actions
from app.services.canvas_graph import build_preview, graph_signatures
from app.services import canvas_agent


def plan():
    return {'type': 'create_workflow', 'name': '送信', 'image_prompt': 'locked assets',
            'params': {'image_model': '__comfy_workflow__:qwen', 'video_model': '__comfy_workflow__:h3', 'connection_pool': 'remote'},
            'production_assets': [{'key': 'woman', 'kind': 'character', 'label': '女子', 'image_prompt': 'portrait'}],
            'shots': [{'label': f'shot {i}', 'duration': 5, 'video_prompt': 'subject_definitions: woman', 'image_prompt': f'frame {i}', 'reference_keys': ['woman']} for i in range(2)]}


def test_preserves_per_shot_assets_and_authored_duration_instead_of_merging():
    source = plan()
    cleaned = _sanitize_actions([source], {'nodes': [], 'edges': []})[0]
    result = _normalize_workflow_duration(cleaned, 10)
    assert len(result['shots']) == 2
    assert [shot['image_prompt'] for shot in result['shots']] == ['frame 0', 'frame 1']
    assert result['params']['image_model'].endswith('qwen')
    assert result['params']['video_model'].endswith('h3')
    assert result['production_assets'] == source['production_assets']


def test_bad_reference_or_duration_is_not_silently_replaced():
    source = plan()
    source['shots'][0]['reference_keys'] = ['unknown']
    with pytest.raises(ProductionPlanError, match='不存在'):
        _sanitize_actions([source], {'nodes': [], 'edges': []})
    with pytest.raises(ProductionPlanError, match='时长'):
        _normalize_workflow_duration(plan(), 12)


def test_duplicate_image_edges_do_not_shift_h3_picture_numbers():
    source = plan()
    source['shots'][0]['reference_keys'] = ['woman', 'woman']
    cleaned = _sanitize_actions([source], {'nodes': [], 'edges': []})[0]
    assert cleaned['shots'][0]['reference_keys'] == ['woman']


def test_one_click_loads_production_skill_but_layout_does_not():
    assert '一键出片' in [name for name, _ in _canvas_skills('用ComfyUI一键出片10秒')]
    assert not _canvas_skills('把画布排紧凑')


def test_quick_video_recipes_load_production_rules_but_image_recipes_do_not():
    assert [name for name, _ in _canvas_skills('$快捷生成 $一键出片 按单人表演制作完整短片，单镜头')] == ['一键出片', '快捷生成']
    assert [name for name, _ in _canvas_skills('$快捷生成 按人物设定只生成图片')] == ['快捷生成']


def test_failed_shot_resumes_without_regenerating_locked_assets_or_accepted_shot():
    nodes = [{'id': key, 'type': kind, 'position': {'x': i * 400, 'y': 0}, 'data': {}}
             for i, (key, kind) in enumerate([('actor', 'image_generation'), ('scene', 'image_generation'),
                  ('frame1', 'image_generation'), ('frame2', 'image_generation'),
                  ('video1', 'video_generation'), ('video2', 'video_generation'), ('output', 'output')])]
    pairs = [('actor', 'frame1'), ('scene', 'frame1'), ('actor', 'frame2'), ('scene', 'frame2'),
             ('frame1', 'video1'), ('frame2', 'video2'), ('video1', 'output'), ('video2', 'output')]
    graph = {'nodes': nodes, 'edges': [{'id': f'e{i}', 'source': a, 'target': b} for i, (a, b) in enumerate(pairs)]}
    signatures = graph_signatures(graph)
    previous = {key: {'status': 'succeeded', 'input_signature': value, 'asset_ids': [key + '-asset']} for key, value in signatures.items()}
    previous['video2']['status'] = 'failed'
    preview = build_preview(graph, target_node_id='output', all_nodes=False, previous=previous)
    actions = {entry['node_id']: entry['action'] for entry in preview['entries']}
    assert [actions[key] for key in ['actor', 'scene', 'frame1', 'frame2', 'video1']] == ['reuse'] * 5
    assert actions['video2'] == actions['output'] == 'run'


@pytest.mark.asyncio
async def test_one_click_drama_is_not_stopped_at_script_writing(monkeypatch):
    async def resolve(*args, **kwargs):
        return SimpleNamespace(provider_key='text', upstream_model='text')

    async def chat(*args, **kwargs):
        return SimpleNamespace(text=json.dumps({'reply': '已规划', 'actions': [plan()]}, ensure_ascii=False))

    monkeypatch.setattr(canvas_agent, 'resolve', resolve)
    monkeypatch.setattr(canvas_agent, 'get_ark_client', lambda _: SimpleNamespace(enabled=True))
    monkeypatch.setattr(canvas_agent, 'ark_chat', chat)
    result = await canvas_agent.canvas_agent_reply(None, graph={'nodes': [], 'edges': []},
        message='一键生成10秒短剧并出片', selected_node_ids=[], model_str=None)
    assert [action['type'] for action in result['actions']] == ['create_workflow', 'generate']
    assert not canvas_agent.is_production_request('一键生成剧本')


@pytest.mark.asyncio
async def test_u30_pins_the_selected_workflow_and_links_only_consecutive_same_scene_shots(monkeypatch):
    source = plan()
    first, second = source['shots']
    first.update(scene_key='street')
    second.update(scene_key='street', scene_change=False)
    first.update(characters=['甲', '乙'])
    second.update(characters=['乙'])
    source['shots'].append({**second, 'label': 'reverse angle', 'characters': ['丙']})
    source['shots'].append({**second, 'label': 'next scene', 'scene_key': 'house', 'scene_change': True})

    async def resolve(*args, **kwargs):
        return SimpleNamespace(provider_key='text', upstream_model='text')

    async def chat(*args, **kwargs):
        return SimpleNamespace(text=json.dumps({'reply': '已规划', 'actions': [source]}, ensure_ascii=False))

    async def compile_h3(actions, *args):
        assert actions[0]['shots'][1]['continuity_reference'] is True

    monkeypatch.setattr(canvas_agent, 'resolve', resolve)
    monkeypatch.setattr(canvas_agent, 'get_ark_client', lambda _: SimpleNamespace(enabled=True))
    monkeypatch.setattr(canvas_agent, 'ark_chat', chat)
    monkeypatch.setattr(canvas_agent, 'compile_production_h3', compile_h3)
    result = await canvas_agent.canvas_agent_reply(None, graph={'nodes': [], 'edges': []},
        message='用U30一键整片 20秒，生成并合成', selected_node_ids=[], model_str=None,
        available_workflows=[{'id': 'quality', 'prompt_profile': 'h3', 'quality_u30': True}])
    action = result['actions'][0]
    assert action['params']['video_model'] == '__comfy_workflow__:quality'
    assert [bool(shot.get('continuity_reference')) for shot in action['shots']] == [False, True, False, False]
    assert result['actions'][-1]['type'] == 'generate'
