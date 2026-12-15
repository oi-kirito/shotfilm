from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from app.services import production_prompts as prompts


def canonical_prompt():
    return '\n\n'.join(f'{section}: ' + {
        'subject_definitions': '<Subject 1> is the woman in <Picture 1>. <Picture 2> is the composition.',
        'summary': '[reference generation] A five-second shot of the woman knocking.',
        'retention_analysis': '<Subject 1> (appears in [Shot 1]): fully_preserved - face and clothes.',
        'detailed_description': 'Naturalistic night lighting. [Shot 1] Static Shot. The woman knocks and waits.',
        'overall_soundscape': 'Rain and knocking.',
        'non_diegetic_music': 'N/A',
    }[section] for section in prompts.SECTIONS)


@pytest.mark.asyncio
async def test_workbench_copies_original_cut_when_translation_omits_it(monkeypatch):
    source = canonical_prompt().replace(
        'overall_soundscape:', '[Shot 2] At 00:01.200, <scenetrans> the camera cuts to her hand.\n\noverall_soundscape:',
    )
    reply = source.replace('At 00:01.200, <scenetrans> the camera cuts to her hand.', 'a close-up of her hand.')
    chat = AsyncMock(return_value=SimpleNamespace(text=reply))
    monkeypatch.setattr(prompts, 'chat', chat)
    result = await prompts.compile_workbench_h3(source, 2, object(), 'text')
    assert '[Shot 2] At 00:01.200, <scenetrans> the camera cuts to a close-up of her hand.' in result
    assert chat.await_count == 1


def test_reference_summary_does_not_reorder_the_actual_shots():
    source = canonical_prompt().replace(
        'overall_soundscape:', '[Shot 2] At 00:01.200, the camera cuts to her hand.\n\noverall_soundscape:',
    )
    reply = source.replace('appears in [Shot 1]', 'appears in [Shot 2], [Shot 1]')
    reply = reply.replace('her hand.', 'her hand while the clock reads 12:30.')
    assert prompts.validate_workbench_h3(source, reply, 2) == reply
    misplaced = reply.replace('[Shot 1] Static Shot.', '[Shot 3] Static Shot.')
    with pytest.raises(ValueError, match='镜头编号'):
        prompts.validate_workbench_h3(source, misplaced, 2)
    with pytest.raises(ValueError, match='切镜时间点'):
        prompts.validate_workbench_h3(source, reply.replace('00:01.200', '00:02.200'), 2)


@pytest.mark.asyncio
async def test_canvas_h3_rejects_wrong_slot_and_changed_dialogue(monkeypatch):
    source = '△ 女子敲门。\n女子：开门！'
    bad = canonical_prompt().replace('<Picture 2> is the composition.', '')
    bad = bad.replace('The woman knocks and waits.', 'The woman knocks. (S1) says <d>[Chinese] 请开门。</d>')
    chat = AsyncMock(return_value=SimpleNamespace(text=bad))
    monkeypatch.setattr(prompts, 'chat', chat)
    with pytest.raises(ValueError, match='改动了原对白'):
        await prompts.compile_canvas_h3(source, 5, SimpleNamespace(enabled=True), 'text', pictures=['identity'])
    assert chat.await_count == 2
    with pytest.raises(ValueError, match='素材槽位'):
        await prompts.compile_canvas_h3(source, 5, SimpleNamespace(enabled=True), 'text', pictures=['identity', 'layout'])


@pytest.mark.asyncio
async def test_canvas_h3_preserves_valid_text_only_prompt_without_a_model():
    text = (
        'integrated_multimodal_description: [Shot 1] A woman knocks.\n'
        'overall_soundscape: Knocking.\nnon_diegetic_music: N/A'
    )
    assert await prompts.compile_canvas_h3(text, 5, None, None, pictures=[]) == text


@pytest.mark.parametrize('wrapped', ['{}', '"{}"', '“{}”', "'{}'", '`{}`'])
def test_required_chinese_screen_text_is_allowed_regardless_of_quote_style(wrapped):
    literal = '订单超时，扣款50元'
    source = '关键原文：' + literal + '；信息交代方式：prop'
    prompts.validate_english_h3(source, 'The phone displays ' + wrapped.format(literal) + '.')
    with pytest.raises(ValueError, match='屏幕亮起'):
        prompts.validate_english_h3(source, '屏幕亮起 ' + wrapped.format(literal))


def plan():
    return {'production_assets': [{'key': 'woman', 'label': '女子', 'kind': 'character', 'image_prompt': 'portrait'}],
            'params': {'video_model': '__comfy_workflow__:h3'},
            'shots': [{'label': '敲门', 'duration': 5, 'reference_keys': ['woman'], 'image_prompt': 'woman at the door', 'video_prompt': 'The woman knocks.'}]}


@pytest.mark.asyncio
async def test_compiles_against_exact_picture_order_before_generation(monkeypatch):
    calls = []
    canonical = canonical_prompt()

    async def chat(*args, **kwargs):
        calls.append(kwargs)
        return SimpleNamespace(text=canonical)

    monkeypatch.setattr(prompts, 'chat', chat)
    action = plan()
    await prompts.compile_production_h3([action], [{'id': 'h3', 'prompt_profile': 'h3'}], object(), 'text')
    assert action['shots'][0]['video_prompt'] == canonical
    assert '<Picture 1>' in calls[0]['messages'][1]['content']
    assert '<Picture 2>' in calls[0]['messages'][1]['content']
    await prompts.compile_production_h3([action], [{'id': 'h3', 'prompt_profile': 'h3'}], object(), 'text')
    assert len(calls) == 1  # A valid existing model-facing prompt is preserved.


@pytest.mark.asyncio
async def test_incomplete_compilation_stops_the_plan(monkeypatch):
    async def chat(*args, **kwargs):
        return SimpleNamespace(text='The woman knocks.')

    monkeypatch.setattr(prompts, 'chat', chat)
    with pytest.raises(ValueError, match='缺少完整字段'):
        await prompts.compile_production_h3([plan()], [{'id': 'h3', 'prompt_profile': 'h3'}], object(), 'text')


@pytest.mark.asyncio
async def test_does_not_apply_h3_format_to_other_video_workflows(monkeypatch):
    async def chat(*args, **kwargs):
        raise AssertionError('A different video workflow must keep its own prompt format')

    monkeypatch.setattr(prompts, 'chat', chat)
    action = plan()
    await prompts.compile_production_h3([action], [{'id': 'h3', 'prompt_profile': None}], object(), 'text')
    assert action['shots'][0]['video_prompt'] == 'The woman knocks.'


@pytest.mark.parametrize('invalid', [
    canonical_prompt().replace('Rain and knocking.', ''),
    canonical_prompt() + '\n<Picture 9> is another reference.',
    canonical_prompt().replace('<Picture 2> is the composition.', '').replace('Rain and knocking.', 'See <Picture 2>.'),
    canonical_prompt().replace('detailed_description:', 'summary: duplicate\ndetailed_description:'),
])
def test_rejects_empty_duplicate_or_unbound_reference_sections(invalid):
    assert not prompts.is_reference_prompt(invalid, 2)


@pytest.mark.asyncio
async def test_existing_six_section_prompt_still_checks_literal_dialogue(monkeypatch):
    async def chat(*args, **kwargs):
        raise AssertionError('A structurally valid prompt need not be recompiled')

    monkeypatch.setattr(prompts, 'chat', chat)
    action = plan()
    action['shots'][0].update(video_prompt=canonical_prompt(), dialogue='别走，别走！')
    with pytest.raises(ValueError, match='未保留原对白'):
        await prompts.compile_production_h3([action], [{'id': 'h3', 'prompt_profile': 'h3'}], object(), 'text')


def test_previous_state_reference_has_its_own_role_and_keeps_identity_ordinals():
    result = prompts.bind_previous_state(canonical_prompt(), 3)
    assert prompts.is_reference_prompt(result, 3)
    assert '<Subject 1> is the woman in <Picture 1>' in result
    assert '<Picture 2> is the composition' in result
    assert '<Picture 3> is the actual final frame' in result
    assert 'Begin directly in the new shot composition' in result
    assert 'already open object stays open' in result
    assert 'Static asset images supply design only' in result


def test_previous_state_can_be_the_only_reference_for_a_text_only_shot():
    source = ('integrated_multimodal_description: [Shot 1] The woman waits.\n\n'
              'overall_soundscape: Rain.\n\nnon_diegetic_music: N/A')
    result = prompts.bind_previous_state(source, 1)
    assert prompts.is_reference_prompt(result, 1)
    assert '[Shot 1] The woman waits.' in result


@pytest.mark.asyncio
async def test_workbench_compiler_repairs_a_validation_error_before_failing(monkeypatch):
    source = canonical_prompt()
    chat = AsyncMock(side_effect=[
        SimpleNamespace(text=source.replace('The woman knocks and waits.', '未翻译的动作。')),
        SimpleNamespace(text=source),
    ])
    monkeypatch.setattr(prompts, 'chat', chat)
    assert await prompts.compile_workbench_h3(source, 2, object(), 'text') == source
    assert chat.await_count == 2


@pytest.mark.asyncio
@pytest.mark.parametrize('changed', ['dialogue', 'picture', 'shot', 'audio'])
async def test_workbench_compiler_rejects_changed_inputs(monkeypatch, changed):
    source = canonical_prompt().replace('The woman knocks and waits.',
        'The woman says <d>[Chinese] 别走，别走！</d> using <Audio 1>.')
    source = source.replace('Rain and knocking.', 'Rain.')
    result = source.replace({
        'dialogue': '别走，别走！', 'picture': '<Picture 2>',
        'shot': '[Shot 1]', 'audio': '<Audio 1>',
    }[changed], {'dialogue': '别走！', 'picture': '<Picture 9>',
                'shot': '[Shot 2]', 'audio': '<Audio 2>'}[changed])
    monkeypatch.setattr(prompts, 'chat', AsyncMock(
        return_value=SimpleNamespace(text=result)))
    with pytest.raises(ValueError):
        await prompts.compile_workbench_h3(source, 2, object(), 'planner')


@pytest.mark.asyncio
async def test_workbench_compiler_receives_roles_and_preserves_dialogue(monkeypatch):
    from unittest.mock import AsyncMock
    source = prompts.bind_previous_state(canonical_prompt(), 3)
    chat = AsyncMock(return_value=SimpleNamespace(text=source))
    monkeypatch.setattr(prompts, 'chat', chat)
    assert await prompts.compile_workbench_h3(source, 3, object(), 'planner') == source
    assert 'previous-state reference is NOT an opening frame' in chat.call_args.kwargs['messages'][0]['content']


def test_workbench_rejects_copied_chinese_directions_but_preserves_names_and_dialogue():
    source = canonical_prompt().replace('the woman in <Picture 1>', '许青, the woman in <Picture 1>')
    source = source.replace('The woman knocks and waits.', '许青 says <d>[Chinese] 别走！</d>.')
    assert prompts.validate_workbench_h3(source, source, 2) == source
    with pytest.raises(ValueError, match='未翻译'):
        prompts.validate_workbench_h3(source, source.replace('Rain and knocking.', '远处雨声。'), 2)


@pytest.mark.asyncio
async def test_saved_clip_edit_reaches_english_compiler_without_changing_dialogue(monkeypatch):
    from app.services.tasks.handlers.comic import _h3_saved_edits

    source = canonical_prompt().replace('The woman knocks and waits.',
        'The woman knocks and says <d>[Chinese] 别走！</d>.')
    clip = SimpleNamespace(prompt_edited=True, prompt='她用左手敲门两次。')
    edited = _h3_saved_edits(source, clip, [], whole_clip=True)
    english = source.replace('knocks and says', 'knocks twice with her left hand and says')
    chat = AsyncMock(return_value=SimpleNamespace(text=english))
    monkeypatch.setattr(prompts, 'chat', chat)
    assert await prompts.compile_workbench_h3(edited, 2, object(), 'planner') == english
    messages = chat.call_args.kwargs['messages']
    assert '她用左手敲门两次。' in messages[1]['content']
    assert 'overriding conflicting draft prose' in messages[0]['content']
def test_english_validation_preserves_explicit_offscreen_character_name():
    from app.services.production_prompts import validate_english_h3

    source = 'Blocking and subject placement: 许青坐在长椅左端；陈默在画外，位于亭外方向。'
    validate_english_h3(source, 'The recorder is held off-screen by 陈默.')
    with pytest.raises(ValueError, match='未翻译'):
        validate_english_h3(source, '陈默 moves. 她坐在长椅上。')
    with pytest.raises(ValueError, match='未翻译'):
        validate_english_h3(source, 'An unknown character 王明 stands outside.')


def test_known_project_name_does_not_allow_untranslated_camera_words():
    from app.services.production_prompts import validate_english_h3

    validate_english_h3('', "陈默's shoulder outline is visible.", known_names=['陈默'])
    with pytest.raises(ValueError, match='未翻译'):
        validate_english_h3('', "陈默's shoulder轮廓 is visible.", known_names=['陈默'])

