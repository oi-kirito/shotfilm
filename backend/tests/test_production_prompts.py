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
@pytest.mark.parametrize('separator', ['\n', ''])
async def test_canvas_h3_fixes_the_voice_source_without_changing_the_next_speaking_turn(monkeypatch, separator):
    source = f'在场角色：林逸、女孩。\n本镜道具：耳机。\n林逸（OS）：她认识我？{separator}女孩：你坐这里吗？'
    wrong = canonical_prompt().replace(
        'The woman knocks and waits.',
        '<Subject 1> (S1) is the ACTIVE SPEAKER: <d>[Chinese] 她认识我？</d> '
        '[Shot 2] At 00:02.000, she turns. (S2) says <d>[Chinese] 你坐这里吗？</d>',
    )
    chat = AsyncMock(return_value=SimpleNamespace(text=wrong))
    monkeypatch.setattr(prompts, 'chat', chat)
    result = await prompts.compile_canvas_h3(source, 5, SimpleNamespace(enabled=True), 'text', pictures=['identity', 'room'])
    assert chat.await_count == 1
    thought, spoken = result.split('[Shot 2]')
    assert 'Internal voice-over (S1)' in thought and 'lips closed' in thought
    assert 'ACTIVE SPEAKER' not in thought and 'No lip-sync, subtitles' in thought
    assert '(S2) says <d>[Chinese] 你坐这里吗？</d>' in spoken
    assert result.count('她认识我？') == 1


@pytest.mark.asyncio
async def test_performance_notes_in_mid_sentence_keep_exact_speech_and_mouth_ownership(monkeypatch):
    source = '林逸（心声）：他……（停顿）认出我了？\n女孩：你【动作：抬头】来啦！'
    correct = canonical_prompt().replace(
        'The woman knocks and waits.',
        '(S1) says <d>[Chinese] 他……认出我了？</d> (S2) says <d>[Chinese] 你来啦！</d>',
    )
    chat = AsyncMock(return_value=SimpleNamespace(text=correct))
    monkeypatch.setattr(prompts, 'chat', chat)

    async def compile_shot():
        return await prompts.compile_canvas_h3(
            source, 5, SimpleNamespace(enabled=True), 'text', pictures=['identity', 'room'],
            characters=['林逸', '女孩'],
        )

    result = await compile_shot()
    assert chat.await_count == 1
    assert 'Internal voice-over (S1)' in result and 'lips closed' in result
    assert result.count('他……认出我了？') == result.count('你来啦！') == 1
    request = chat.await_args.kwargs['messages'][1]['content']
    assert '【动作：抬头】' in request and '你来啦！' in request and '只有女孩开口' in request
    for altered in ('你【动作：抬头】来啦！', '你来了吗？', '你', '抬头'):
        chat.return_value = SimpleNamespace(text=correct.replace('你来啦！', altered))
        with pytest.raises(ValueError, match='对白'):
            await compile_shot()


@pytest.mark.asyncio
@pytest.mark.parametrize('source', ['女孩：（摇头）', '电话铃声：叮铃铃。', 'SFX: rain and knocking'])
async def test_canvas_h3_action_instead_of_a_line_allows_sound_but_no_invented_speech(monkeypatch, source):
    mock = AsyncMock(return_value=SimpleNamespace(text=canonical_prompt()))
    monkeypatch.setattr(prompts, 'chat', mock)
    result = await prompts.compile_canvas_h3(
        source, 5, SimpleNamespace(enabled=True), 'text', pictures=['identity', 'room'],
        characters=['女孩'], speaker='女孩', dialogue='旧台词。', audio_mode='dialogue',
    )
    assert 'No human voices' in mock.await_args.kwargs['messages'][0]['content']
    assert 'mouths stay naturally closed' in result and '<d>' not in result
    assert 'Rain and knocking.' in result


@pytest.mark.asyncio
async def test_canvas_h3_keeps_script_os_when_dialogue_metadata_only_contains_words(monkeypatch):
    wrong = canonical_prompt().replace('The woman knocks and waits.', '(S1) says <d>[Chinese] 好奇怪。</d>')
    monkeypatch.setattr(prompts, 'chat', AsyncMock(return_value=SimpleNamespace(text=wrong)))
    result = await prompts.compile_canvas_h3(
        '女子（OS）：好奇怪。', 5, SimpleNamespace(enabled=True), 'text', pictures=['a', 'b'],
        speaker='女子', dialogue='好奇怪。', audio_mode='dialogue',
    )
    assert 'Internal voice-over (S1)' in result and 'lips closed' in result
    assert '(S1) says' not in result and result.count('好奇怪。') == 1


@pytest.mark.asyncio
async def test_canvas_h3_rejects_changed_speaker_on_return_turn(monkeypatch):
    source = '(S1) says <d>[Chinese] 等等。</d> (S2) says <d>[Chinese] 怎么了？</d> (S1) says <d>[Chinese] 你的包。</d>'
    bad = canonical_prompt().replace('The woman knocks and waits.', source.replace('(S1) says <d>[Chinese] 你的包', '(S2) says <d>[Chinese] 你的包'))
    monkeypatch.setattr(prompts, 'chat', AsyncMock(return_value=SimpleNamespace(text=bad)))
    with pytest.raises(ValueError, match='说话人'):
        await prompts.compile_canvas_h3(source, 5, SimpleNamespace(enabled=True), 'text', pictures=['a', 'b'])


def test_workbench_h3_checks_each_speaker_turn_even_if_the_same_ids_exist():
    exchange = '(S1) says <d>[Chinese] 等等。</d> (S2) says <d>[Chinese] 怎么了？</d> (S1) says <d>[Chinese] 你的包。</d>'
    source = canonical_prompt().replace('The woman knocks and waits.', exchange)
    bad = source.replace('(S1) says <d>[Chinese] 你的包', '(S2) says <d>[Chinese] 你的包')
    with pytest.raises(ValueError, match='说话人'):
        prompts.validate_workbench_h3(source, bad, 2)


@pytest.mark.asyncio
async def test_rebind_generated_canvas_audio_without_rewriting_existing_shots_or_requesting_a_model(monkeypatch):
    chat = AsyncMock(return_value=SimpleNamespace(text=exchange_prompt()))
    monkeypatch.setattr(prompts, 'chat', chat)
    script = '林一（心声）：等等。\n苏晚：怎么了？'
    options = dict(dialogue=script, characters=['林一', '苏晚'], pictures=['visual', 'visual'],
                   picture_names={1: '苏晚', 2: '林一'})
    first = await prompts.compile_canvas_h3(
        script, 5, SimpleNamespace(enabled=True), 'text', audio_count=2, voice_actors=['苏晚', '林一'], **options)
    assert '<Audio 2> for timbre only' in first
    for actors in (['苏晚', '林一'], ['林一', '苏晚'], ['苏晚'], []):
        updated = await prompts.compile_canvas_h3(
            first, 5, None, None, audio_count=len(actors), voice_actors=actors, **options)
        if actors == ['苏晚', '林一']:
            assert first == updated
        assert updated.count('supplies the voice timbre') == len(actors)
        assert updated.count('<Audio ') == len(actors) + int('林一' in actors)
        for slot, actor in enumerate(actors, 1):
            speaker = 'S3' if actor == '林一' else 'S1'
            assert f'<Audio {slot}> supplies the voice timbre of ({speaker}) only' in updated
            if actor == '林一':
                assert f'Internal voice-over (S3), audio only using <Audio {slot}>' in updated
        assert updated.count('<d>') == 2
        assert '<Subject 2> (苏晚) (S1) says: <d>[Chinese] 怎么了？</d> Only <Picture 1>' in updated
        assert '<d>[Chinese] 等等。</d> while all visible lips remain completely closed.' in updated
    with pytest.raises(ValueError, match="槽位"):
        await prompts.compile_canvas_h3(first.replace("summary:", "summary: <Audio 8>", 1),
                                        5, None, None, audio_count=2, voice_actors=['苏晚', '林一'], **options)
    assert chat.await_count == 1


def exchange_prompt():
    return canonical_prompt().replace(
        '<Subject 1> is the woman in <Picture 1>. <Picture 2> is the composition.',
        '<Subject 1> is 林一, the person shown in <Picture 2>.\n<Subject 2> is 苏晚, the person shown in <Picture 1>.',
    ).replace('The woman knocks and waits.',
              '<Subject 1> (林一) (S3) says: <d>[Chinese] 等等。</d> '
              '<Subject 2> (苏晚) (S1) says: <d>[Chinese] 怎么了？</d>')


@pytest.mark.asyncio
async def test_compact_voice_change_uses_correct_faces_without_speaking_the_listener_reaction(monkeypatch):
    script = "林一（心声）：等等（开口）苏晚：怎么了？（林一默默点头）"
    reply = exchange_prompt().replace("等等。</d>", "等等</d>")
    chat = AsyncMock(return_value=SimpleNamespace(text=reply))
    monkeypatch.setattr(prompts, "chat", chat)
    options = dict(pictures=["visual", "visual"], picture_names={1: "苏晚", 2: "林一"},
                   dialogue=script, characters=["林一", "苏晚"])
    result = await prompts.compile_canvas_h3(script, 5, SimpleNamespace(enabled=True), "text", **options)
    assert "等等</d> while all visible lips remain completely closed." in result
    assert "怎么了？</d> Only <Picture 1> articulates this line" in result
    assert "默默点头" not in result and result.count("<d>") == 2
    assert prompts._dialogue_faces(result) == ["offscreen", "<Picture 1>"]
    assert await prompts.compile_canvas_h3(result, 5, None, None, **options) == result
    assert chat.await_count == 1


def test_a_correct_speaker_number_cannot_drive_a_different_face_or_picture():
    source = exchange_prompt()
    swapped = source.replace('<Subject 1> (林一) (S3)', '<Subject 2> (苏晚) (S3)')
    wrong_pictures = source.replace('<Picture 2>', '<Picture 0>').replace('<Picture 1>', '<Picture 2>').replace('<Picture 0>', '<Picture 1>')
    for wrong in (swapped, wrong_pictures):
        with pytest.raises(ValueError, match='主体|角色|说话人'):
            prompts.validate_workbench_h3(source, wrong, 2)
    same = source.replace('<Subject 1> (林一) (S3)', '<Picture 2> (S3)')
    assert prompts.validate_workbench_h3(source, same, 2) == same


@pytest.mark.parametrize('old,new', [
    ('<Subject 1> is 林一,', '<Subject 1> is 苏晚,'),
    ('<Subject 1> (林一) (S3)', '<Subject 1> (苏晚) (S3)'),
    ('<Subject 1> (林一) (S3)', '(S3)'),
])
def test_workbench_rejects_renamed_actor_and_lost_speaking_face(old, new):
    source = exchange_prompt()
    with pytest.raises(ValueError, match='主体|说话人'):
        prompts.validate_workbench_h3(source, source.replace(old, new), 2)


def test_workbench_restores_audio_only_lip_closure_without_duplicating_on_second_pass():
    source = exchange_prompt().replace('<Subject 1> (林一) (S3) says:', 'Internal voice-over (S3), audio only:')
    result = prompts.validate_workbench_h3(source, source, 2)
    assert '等等。</d> while all visible lips remain completely closed.' in result
    assert result.count('visible lips') == 1
    assert prompts.validate_workbench_h3(source, result, 2) == result


@pytest.mark.asyncio
async def test_canvas_assigns_listeners_before_compiling_and_closes_each_named_turn(monkeypatch):
    good = exchange_prompt()
    chat = AsyncMock(return_value=SimpleNamespace(text=good))
    monkeypatch.setattr(prompts, 'chat', chat)
    text = await prompts.compile_canvas_h3(
        '林一：等等。\n苏晚：怎么了？', 5, SimpleNamespace(enabled=True), 'text',
        pictures=['visual', 'visual'], picture_names={1: '苏晚', 2: '林一'}, characters=['林一', '苏晚'],
    )
    request = chat.await_args.kwargs['messages'][1]['content']
    assert '只有林一开口，苏晚闭口倾听' in request and '只有苏晚开口，林一闭口倾听' in request
    assert request.count('等等。') == request.count('怎么了？') == 1
    assert '等等。</d> Only <Picture 2> articulates this line' in text
    assert '怎么了？</d> Only <Picture 1> articulates this line' in text
    assert text.count('listeners keep their lips closed') == 2
    assert prompts._dialogue_speakers(text) == ['(S3)', '(S1)']
    assert prompts._dialogue_faces(text) == ['<Picture 2>', '<Picture 1>']
    assert chat.await_count == 1


@pytest.mark.asyncio
@pytest.mark.parametrize('opening', ['林一（心声）', '车站广播'])
async def test_canvas_resumes_visible_lip_sync_after_an_audio_only_line(monkeypatch, opening):
    monkeypatch.setattr(prompts, 'chat', AsyncMock(return_value=SimpleNamespace(text=exchange_prompt())))
    script = f'{opening}：等等。\n苏晚：怎么了？'
    options = dict(pictures=['visual', 'visual'], picture_names={1: '苏晚', 2: '林一'},
                   dialogue=script, characters=['林一', '苏晚'])
    result = await prompts.compile_canvas_h3(script, 5, SimpleNamespace(enabled=True), 'text', **options)
    assert '等等。</d> while all visible lips remain completely closed.' in result
    assert '怎么了？</d> Only <Picture 1> articulates this line' in result
    assert result.count('listeners keep their lips closed') == 1
    assert prompts._dialogue_faces(result) == ['offscreen', '<Picture 1>']
    assert await prompts.compile_canvas_h3(result, 5, None, None, **options) == result


@pytest.mark.asyncio
async def test_canvas_binds_audio_slots_by_script_owner_even_when_speaker_ids_are_reversed(monkeypatch):
    good = exchange_prompt()
    chat = AsyncMock(return_value=SimpleNamespace(text=good))
    monkeypatch.setattr(prompts, 'chat', chat)
    compiled = await prompts.compile_canvas_h3(
        '林一：等等。\n苏晚：怎么了？', 5, SimpleNamespace(enabled=True), 'text',
        pictures=['visual', 'visual'], audio_count=2, voice_actors=['苏晚', '林一'],
    )
    definitions = compiled.partition('\nsummary:')[0]
    assert '<Audio 1> supplies the voice timbre of (S1) only' in definitions
    assert '<Audio 2> supplies the voice timbre of (S3) only' in definitions
    assert compiled.partition('\nsummary:')[2] == good.partition('\nsummary:')[2]
    assert chat.await_count == 1


@pytest.mark.asyncio
async def test_canvas_bound_inner_voice_uses_only_the_right_sample_and_closes_lips(monkeypatch):
    chat = AsyncMock(return_value=SimpleNamespace(text=exchange_prompt()))
    monkeypatch.setattr(prompts, 'chat', chat)
    result = await prompts.compile_canvas_h3(
        '林一（心声）：等等。\n苏晚：怎么了？', 5, SimpleNamespace(enabled=True), 'text',
        pictures=['visual', 'visual'], audio_count=2, voice_actors=['苏晚', '林一'],
    )
    assert 'Internal voice-over (S3), audio only using <Audio 2> for timbre only' in result
    assert 'lips closed' in result
    assert '<Subject 2> (苏晚) (S1) says: <d>[Chinese] 怎么了？</d>' in result
    assert result.count('等等。') == 1


@pytest.mark.asyncio
@pytest.mark.parametrize(('thought', 'announcement'), [('叶青（心声）：', '车站广播'), ('叶青：OS：', '车站广播声'),
                                                        ('叶青（内心独白）', '列车女声广播')])
async def test_canvas_same_actor_can_think_then_reply_without_voicing_the_station_pa(monkeypatch, thought, announcement):
    script = f'{thought}他认出我了？\n林默：你也来了？\n叶青：嗯。\n{announcement}：请先下后上。'
    # 模拟上游把心声和广播都分给画面角色开口，音色顺序与主体编号相反。
    raw = exchange_prompt().replace('林一', '叶青').replace('苏晚', '林默').replace('等等。', '他认出我了？')
    raw = raw.replace('怎么了？</d>', '你也来了？</d> <Subject 1> (叶青) (S3) says: <d>[Chinese] 嗯。</d> '
                      '<Subject 2> (林默) (S4) says: <d>[Chinese] 请先下后上。</d>')
    monkeypatch.setattr(prompts, 'chat', AsyncMock(return_value=SimpleNamespace(text=raw)))
    result = await prompts.compile_canvas_h3(
        script, 5, SimpleNamespace(enabled=True), 'text', dialogue=script, audio_mode='dialogue',
        pictures=['visual', 'visual'], picture_names={1: '林默', 2: '叶青'},
        audio_count=2, voice_actors=['林默', '叶青'], characters=['林默', '叶青'],
    )
    assert 'Internal voice-over (S3), audio only using <Audio 2>' in result
    assert '<Subject 2> (林默) (S1) says: <d>[Chinese] 你也来了？</d>' in result
    assert '<Subject 1> (叶青) (S3) says: <d>[Chinese] 嗯。</d>' in result
    assert 'PA announcement (S4), audio only, filtered' in result
    assert result.count('visible lips remain completely closed') == 2
    assert result.count('No lip-sync, subtitles or written words') == 2
    assert result.count('<d>') == 4


@pytest.mark.asyncio
async def test_canvas_h3_retries_when_an_unspoken_note_is_copied_verbatim_as_dialogue(monkeypatch):
    good = canonical_prompt()
    wrong = good.replace('The woman knocks and waits.',
                         'The woman says <d>[Chinese] 她穿着浅色衬衫。</d>.')
    chat = AsyncMock(side_effect=[SimpleNamespace(text=wrong), SimpleNamespace(text=good)])
    monkeypatch.setattr(prompts, 'chat', chat)
    compiled = await prompts.compile_canvas_h3(
        '动作：她敲了敲门。\n备注：她穿着浅色衬衫。', 5, SimpleNamespace(enabled=True), 'text',
        pictures=['visual', 'visual'],
    )
    assert chat.await_count == 2
    assert '<d>' not in compiled


@pytest.mark.asyncio
async def test_canvas_refuses_partial_audio_assignments_before_compilation():
    with pytest.raises(ValueError, match="音色"):
        await prompts.compile_canvas_h3('林一：等等。', 5, None, None,
                                        pictures=[], audio_count=1, voice_actors=['苏晚', '林一'])


@pytest.mark.asyncio
async def test_canvas_uses_authoritative_script_speaker_when_ai_swaps_only_the_name(monkeypatch):
    good = exchange_prompt()
    wrong = good.replace('<Subject 1> (林一) (S3)', '<Subject 1> (苏晚) (S3)')
    chat = AsyncMock(side_effect=[SimpleNamespace(text=wrong), SimpleNamespace(text=good)])
    monkeypatch.setattr(prompts, 'chat', chat)
    compiled = await prompts.compile_canvas_h3('林一：等等。\n苏晚：怎么了？', 5, SimpleNamespace(enabled=True), 'text',
                                              pictures=['visual', 'visual'])
    assert compiled == good and chat.await_count == 2


@pytest.mark.asyncio
@pytest.mark.parametrize('speaker', ['<Picture 1>', '<Subject 1>', 'The listener'])
async def test_script_owner_must_match_the_actual_canvas_picture_even_if_the_compiler_drops_names(monkeypatch, speaker):
    first = canonical_prompt().replace('<Picture 2> is the composition.', '<Picture 2> is the other person.')
    first = first.replace('The woman knocks and waits.', speaker + ' (S3) says: <d>[Chinese] 等等。</d>')
    good = first.replace(speaker + ' (S3) says:', '<Picture 2> (S3) says:')
    chat = AsyncMock(side_effect=[SimpleNamespace(text=first), SimpleNamespace(text=good)])
    monkeypatch.setattr(prompts, 'chat', chat)
    compiled = await prompts.compile_canvas_h3(
        '林一：等等。', 5, SimpleNamespace(enabled=True), 'text', pictures=['visual', 'visual'],
        picture_names={1: '苏晚', 2: '林一'}, characters=['林一', '苏晚'],
    )
    assert compiled == good and chat.await_count == 2
    assert '林一' in chat.await_args.kwargs['messages'][-1]['content']


@pytest.mark.asyncio
async def test_canvas_missing_face_cannot_be_silently_given_to_a_different_visible_actor(monkeypatch):
    wrong = canonical_prompt().replace('The woman knocks and waits.', '<Picture 1> (S1) says: <d>[Chinese] 等等。</d>')
    chat = AsyncMock(return_value=SimpleNamespace(text=wrong))
    monkeypatch.setattr(prompts, 'chat', chat)
    with pytest.raises(ValueError, match=r'林一.*<Picture 2>'):
        await prompts.compile_canvas_h3(
            '林一：等等。', 5, SimpleNamespace(enabled=True), 'text',
            pictures=['visual', 'visual'], picture_names={1: '苏晚', 2: '林一'},
        )
    assert chat.await_count == 2


@pytest.mark.asyncio
async def test_canvas_inner_voice_never_requires_a_visible_picture_even_with_a_known_owner(monkeypatch):
    raw = canonical_prompt().replace('The woman knocks and waits.', 'Internal voice-over (S1): <d>[Chinese] 等等。</d>')
    chat = AsyncMock(return_value=SimpleNamespace(text=raw))
    monkeypatch.setattr(prompts, 'chat', chat)
    result = await prompts.compile_canvas_h3(
        '林一（内心）：等等。', 5, SimpleNamespace(enabled=True), 'text',
        pictures=['visual', 'visual'], picture_names={1: '苏晚', 2: '林一'},
    )
    assert chat.await_count == 1 and 'lips closed' in result


@pytest.mark.asyncio
async def test_reordered_canvas_references_follow_names_without_rewriting_words_or_ids():
    source = exchange_prompt().replace('等等。', '等等。<Picture 1>').replace(
        'Static Shot.', 'Static Shot. <Picture 2> watches <Picture 1>.')
    result = await prompts.compile_canvas_h3(source, 5, None, None, pictures=['visual', 'visual'],
                                            picture_names={1: '林一', 2: '苏晚'})
    assert '<Subject 1> is 林一, the person shown in <Picture 1>' in result
    assert '<Subject 2> is 苏晚, the person shown in <Picture 2>' in result
    assert '<Picture 1> watches <Picture 2>.' in result
    assert '<Subject 1> (林一) (S3) says: <d>[Chinese] 等等。<Picture 1></d>' in result
    assert await prompts.compile_canvas_h3(result, 5, None, None, pictures=['visual', 'visual'],
                                           picture_names={1: '林一', 2: '苏晚'}) == result


@pytest.mark.asyncio
@pytest.mark.parametrize('opening', ['previous frame for physical continuity', 'actual opening frame'])
async def test_inserted_first_slot_renumbers_characters_without_moving_the_speaker(opening):
    result = await prompts.compile_canvas_h3(exchange_prompt(), 5, None, None, pictures=[opening, 'su', 'lin'],
                                            picture_names={2: '苏晚', 3: '林一'})
    assert '<Subject 1> is 林一, the person shown in <Picture 3>' in result
    assert '<Subject 2> is 苏晚, the person shown in <Picture 2>' in result
    assert '<Subject 1> (林一) (S3) says: <d>[Chinese] 等等。</d>' in result
    assert prompts.is_reference_prompt(result, 3)
    assert ('preceding shot' in result) == opening.startswith('previous')
    assert await prompts.compile_canvas_h3(result, 5, None, None, pictures=[opening, 'su', 'lin'],
                                           picture_names={2: '苏晚', 3: '林一'}) == result


@pytest.mark.asyncio
async def test_native_boundary_inputs_keep_explicit_characters_first_and_no_previous_scene():
    result = await prompts.compile_canvas_h3(exchange_prompt(), 5, None, None, pictures=['su', 'lin'],
                                            first_frame=True, last_frame=True)
    assert '<Subject 1> is 林一, the person shown in <Picture 2>' in result
    assert '<Picture 3> is the actual opening frame' in result
    assert '<Picture 4> is the actual ending frame' in result
    assert 'preceding shot' not in result


@pytest.mark.asyncio
async def test_incomplete_rebinding_does_not_move_a_named_character_onto_an_unknown_image():
    with pytest.raises(ValueError, match='参考图.*林一'):
        await prompts.compile_canvas_h3(exchange_prompt(), 5, None, None, pictures=['visual', 'visual'],
                                        picture_names={1: '林一'})


@pytest.mark.asyncio
async def test_production_follows_the_real_scene_and_character_slots_even_for_precompiled_prompts():
    action = plan()
    source = canonical_prompt().replace(
        '<Subject 1> is the woman in <Picture 1>. <Picture 2> is the composition.',
        '<Subject 1> is 女子, the person shown in <Picture 2>.\n<Subject 2> is 门口, the location shown in <Picture 1>.',
    )
    action['shots'][0]['video_prompt'] = source
    await prompts.compile_production_h3([action], [{'id': 'h3', 'prompt_profile': 'h3'}], None, 'text')
    result = action['shots'][0]['video_prompt']
    assert '女子, the person shown in <Picture 1>' in result
    assert '门口, the location shown in <Picture 2>' in result


@pytest.mark.asyncio
async def test_canvas_retries_wrong_actor_and_accepts_non_sequential_speaker_and_picture_numbers(monkeypatch):
    good = exchange_prompt()
    wrong = good.replace('<Subject 1> (林一) (S3)', '<Subject 2> (苏晚) (S3)')
    chat = AsyncMock(side_effect=[SimpleNamespace(text=wrong), SimpleNamespace(text=good)])
    monkeypatch.setattr(prompts, 'chat', chat)
    text = await prompts.compile_canvas_h3('林一：等等。\n苏晚：怎么了？', 5, SimpleNamespace(enabled=True), 'text',
                                          pictures=['visual reference (苏晚)', 'visual reference (林一)'])
    assert chat.await_count == 2 and text == good


@pytest.mark.asyncio
@pytest.mark.parametrize('replacement', [
    'the off-screen speaker 林一 (S3) says in an off-screen voiceover:',
    '(S3) says:',
])
async def test_canvas_named_dialogue_keeps_the_visible_actor(monkeypatch, replacement):
    good = exchange_prompt()
    wrong = good.replace('<Subject 1> (林一) (S3) says:', replacement)
    chat = AsyncMock(side_effect=[SimpleNamespace(text=wrong), SimpleNamespace(text=good)])
    monkeypatch.setattr(prompts, 'chat', chat)
    text = await prompts.compile_canvas_h3('林一：等等。\n苏晚：怎么了？', 5, SimpleNamespace(enabled=True), 'text',
                                          pictures=['visual', 'visual'], characters=['苏晚', '林一'])
    assert chat.await_count == 2 and text == good


@pytest.mark.asyncio
async def test_canvas_respects_explicit_offscreen_direction_in_saved_script():
    source = exchange_prompt().replace(
        '<Subject 1> (林一) (S3) says:', 'the off-screen speaker 林一 (S3) says in an off-screen voiceover:')
    result = await prompts.compile_canvas_h3(source, 5, None, None, pictures=['visual', 'visual'],
                                            dialogue='林一：等等。\n苏晚：怎么了？', audio_mode='dialogue')
    assert 'visible lips remain completely closed.' in result and result.count('voiceover:') == 1
    assert '<Subject 2> (苏晚) (S1) says:' in result


def test_workbench_rejects_offscreen_line_rewritten_as_visible_dialogue():
    source = exchange_prompt().replace('<Subject 1> (林一) (S3) says:', 'the off-screen speaker 林一 (S3) says in an off-screen voiceover:')
    with pytest.raises(ValueError, match='画外'):
        prompts.validate_workbench_h3(source, exchange_prompt(), 2)


def test_equal_shot_order_does_not_allow_the_listener_shot_to_inherit_dialogue():
    line = '<Subject 2> (苏晚) (S1) says:'
    cut = '[Shot 2] At 00:02.000, <scenetrans> the camera cuts to the listener. '
    source = exchange_prompt().replace(line, cut + line)
    shifted = exchange_prompt().replace('overall_soundscape:', cut + '\n\noverall_soundscape:')
    with pytest.raises(ValueError, match='对白.*镜头'):
        prompts.validate_workbench_h3(source, shifted, 2)


@pytest.mark.parametrize('replacement', ['', ' Speak only within 1.0-2.5 seconds.'])
def test_workbench_preserves_per_turn_lip_sync_windows(replacement):
    window = ' Speak only within 0.20-1.50 seconds.'
    source = exchange_prompt().replace('</d>', '</d>' + window, 1)
    with pytest.raises(ValueError, match='发声时间窗'):
        prompts.validate_workbench_h3(source, source.replace(window, replacement), 2)
    same = source.replace(window, ' Speak only within 0.2 – 1.5 seconds.')
    assert prompts.validate_workbench_h3(source, same, 2) == same


@pytest.mark.asyncio
async def test_canvas_does_not_lip_sync_a_voice_outside_the_declared_cast(monkeypatch):
    source = '苏晚：快走。\n林一：等等。'
    reply = canonical_prompt().replace('The woman knocks and waits.',
        '<Subject 1> (S2) is the ACTIVE SPEAKER: <d>[Chinese] 快走。</d> '
        '<Subject 1> (S3) says: <d>[Chinese] 等等。</d>')
    monkeypatch.setattr(prompts, 'chat', AsyncMock(return_value=SimpleNamespace(text=reply)))
    result = await prompts.compile_canvas_h3(source, 5, SimpleNamespace(enabled=True), 'text',
                                            pictures=['identity', 'room'], characters=['林一'])
    assert 'Off-screen voice (S2)' in result and 'ACTIVE SPEAKER' not in result
    assert '<Subject 1> (S3) says: <d>[Chinese] 等等。</d>' in result


@pytest.mark.asyncio
@pytest.mark.parametrize('bad_ids', [('S3', 'S3', 'S3'), ('S3', 'S1', 'S1'), ('S3', 'S1', 'S2')])
async def test_canvas_h3_checks_speaker_changes_in_a_plain_script(monkeypatch, bad_ids):
    source = '@林一：等等。\n苏晚：怎么了？\n林一：你的包。'

    def reply(ids):
        turns = ' '.join(f'({who}) says <d>[Chinese] {words}</d>' for who, words in
                         zip(ids, ['等等。', '怎么了？', '你的包。']))
        return canonical_prompt().replace('The woman knocks and waits.', turns)

    good = reply(('S3', 'S1', 'S3'))
    chat = AsyncMock(side_effect=[SimpleNamespace(text=reply(bad_ids)), SimpleNamespace(text=good)])
    monkeypatch.setattr(prompts, 'chat', chat)
    result = await prompts.compile_canvas_h3(source, 5, SimpleNamespace(enabled=True), 'text', pictures=['a', 'b'])
    assert result == good
    assert chat.await_count == 2


@pytest.mark.asyncio
@pytest.mark.parametrize('tagged', [True, False])
async def test_canvas_silence_overrides_saved_speech_but_keeps_action_cuts_and_ambient_sound(monkeypatch, tagged):
    visual = canonical_prompt().replace('knocks and waits.', 'knocks. [Shot 2] At 00:02.000, she waits.')
    original = visual.replace('knocks.', 'knocks. <Subject 1> (S2) says <d>[Chinese] 开门。</d>') if tagged else '她敲门。\n女子：开门。'
    chat = AsyncMock(return_value=SimpleNamespace(text=visual))
    monkeypatch.setattr(prompts, 'chat', chat)
    kwargs = dict(pictures=['woman', 'door'], audio_mode='silent', speaker='女子', dialogue='开门。')
    result = await prompts.compile_canvas_h3(original, 5, SimpleNamespace(enabled=True), 'text', **kwargs)
    assert chat.await_count == 1
    instructions = chat.await_args.kwargs['messages'][0]['content']
    assert 'No human voices' in instructions and 'Keep each line once' not in instructions
    assert '<d>' not in result and '开门' not in result and '(S2)' not in result
    assert '[Shot 2] At 00:02.000' in result and 'Rain and knocking.' in result
    assert 'mouths stay naturally closed' in result
    assert await prompts.compile_canvas_h3(result, 5, None, None, **kwargs) == result


@pytest.mark.asyncio
async def test_silent_h3_agent_does_not_recycle_a_tagged_speaking_prompt(monkeypatch):
    action = plan()
    shot = action['shots'][0]
    shot.update(audio_mode='silent', dialogue='请等我。', video_prompt=canonical_prompt().replace(
        'knocks and waits.', 'knocks. (S3) <d>[Chinese] 请等我。</d>'))
    chat = AsyncMock(return_value=SimpleNamespace(text=canonical_prompt()))
    monkeypatch.setattr(prompts, 'chat', chat)
    await prompts.compile_production_h3([action], [{'id': 'h3', 'prompt_profile': 'h3'}], object(), 'text')
    assert chat.await_count == 1 and 'No human voices' in chat.await_args.kwargs['messages'][0]['content']
    assert 'mouths stay naturally closed' in shot['video_prompt'] and '<d>' not in shot['video_prompt']
    assert shot['dialogue'] == '请等我。'


@pytest.mark.asyncio
async def test_silent_h3_cannot_read_camera_directions_as_speech(monkeypatch):
    shot = plan()
    shot['shots'][0].update(video_prompt='她站在门口。', audio_mode='silent')
    bad = canonical_prompt().replace('The woman knocks and waits.', '(S1) says <d>[Chinese] 她站在门口。</d>')
    monkeypatch.setattr(prompts, 'chat', AsyncMock(return_value=SimpleNamespace(text=bad)))
    with pytest.raises(ValueError, match='无人声|静音'):
        await prompts.compile_production_h3([shot], [{'id': 'h3', 'prompt_profile': 'h3'}], object(), 'text')
    with pytest.raises(ValueError, match='无人声|静音'):
        await prompts.compile_canvas_h3('她站在门口。', 5, SimpleNamespace(enabled=True), 'text',
                                        pictures=['a', 'b'], audio_mode='silent')


@pytest.mark.asyncio
async def test_compiled_canvas_h3_voiceover_is_not_attached_to_a_face_or_applied_twice():
    text = ('integrated_multimodal_description: [Shot 1] The woman waits. (S1) says <d>[Chinese] 别着急。</d>\n'
            'overall_soundscape: Quiet footsteps.\nnon_diegetic_music: N/A')
    params = dict(pictures=[], speaker='女孩', dialogue='别着急。', audio_mode='voiceover')
    result = await prompts.compile_canvas_h3(text, 5, None, None, **params)
    assert 'Off-screen voice (S1)' in result and 'lips closed' in result and '(S1) says' not in result
    assert await prompts.compile_canvas_h3(result, 5, None, None, **params) == result


@pytest.mark.asyncio
async def test_canvas_h3_retries_added_subtitles_without_changing_required_prop_text(monkeypatch):
    source = '△ 她看到车站标牌。\n关键原文：松山站；信息交代方式：prop'
    good = canonical_prompt().replace('The woman knocks and waits.', 'The sign reads 松山站. No subtitles.')
    bad = good.replace('No subtitles.', 'Add Chinese subtitles.')
    chat = AsyncMock(side_effect=[SimpleNamespace(text=bad), SimpleNamespace(text=good)])
    monkeypatch.setattr(prompts, 'chat', chat)
    assert await prompts.compile_canvas_h3(source, 5, SimpleNamespace(enabled=True), 'text', pictures=['a', 'b']) == good
    assert chat.await_count == 2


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
    return {'production_assets': [{'key': 'woman', 'label': '女子', 'kind': 'character', 'image_prompt': 'portrait'},
                                  {'key': 'door', 'label': '门口', 'kind': 'scene', 'image_prompt': 'doorway'}],
            'params': {'video_model': '__comfy_workflow__:h3'},
            'shots': [{'label': '敲门', 'duration': 5, 'reference_keys': ['woman', 'door'], 'image_prompt': 'woman at the door', 'video_prompt': 'The woman knocks.'}]}


@pytest.mark.asyncio
@pytest.mark.parametrize('saved', [False, True])
async def test_agent_never_assigns_a_line_to_the_scene_picture(monkeypatch, saved):
    action = plan()
    wrong = canonical_prompt().replace('The woman knocks and waits.', '<Picture 2> (S2) says: <d>[Chinese] 等一下。</d>')
    shot = action['shots'][0]
    shot.update(video_prompt=wrong if saved else '女子：等一下。', dialogue='女子：等一下。', characters=['女子'])
    chat = AsyncMock(return_value=SimpleNamespace(text=wrong))
    monkeypatch.setattr(prompts, 'chat', chat)
    with pytest.raises(ValueError, match=r'女子.*<Picture 1>'):
        await prompts.compile_production_h3([action], [{'id': 'h3', 'prompt_profile': 'h3'}], object(), 'text')
    assert chat.await_count == int(not saved)


@pytest.mark.asyncio
async def test_saved_picture_mismatch_shows_the_actual_error_without_a_text_model():
    wrong = canonical_prompt().replace('The woman knocks and waits.', '<Picture 2> (S2) says: <d>[Chinese] 等一下。</d>')
    with pytest.raises(ValueError, match=r'女子.*<Picture 1>'):
        await prompts.compile_canvas_h3(wrong, 5, None, None, pictures=['portrait', 'door'], dialogue='女子：等一下。',
                                        picture_names={1: '女子', 2: '门口'}, characters=['女子'])


@pytest.mark.asyncio
@pytest.mark.parametrize('source', ['列车广播', '旁白'])
async def test_pa_and_narrator_cannot_share_a_role_id_even_without_voice_samples(monkeypatch, source):
    script = '女子：等一下。\n' + source + '：请上车。'
    wrong = canonical_prompt().replace('The woman knocks and waits.',
        '<Subject 1> (S2) says: <d>[Chinese] 等一下。</d> (S2) says: <d>[Chinese] 请上车。</d>')
    fixed = wrong.replace('(S2) says: <d>[Chinese] 请上车。', '(S4) says: <d>[Chinese] 请上车。')
    chat = AsyncMock(side_effect=[SimpleNamespace(text=wrong), SimpleNamespace(text=fixed)])
    monkeypatch.setattr(prompts, 'chat', chat)
    out = await prompts.compile_canvas_h3(script, 5, SimpleNamespace(enabled=True), 'text',
                                          pictures=['portrait', 'door'], picture_names={1: '女子', 2: '门口'})
    assert chat.await_count == 2
    assert prompts._dialogue_speakers(out) == ['(S2)', '(S4)']
    assert prompts._dialogue_faces(out) == ['<Picture 1>', 'offscreen']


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
    assert '<Picture 3>' not in calls[0]['messages'][1]['content']
    assert 'woman at the door' in calls[0]['messages'][1]['content']
    await prompts.compile_production_h3([action], [{'id': 'h3', 'prompt_profile': 'h3'}], object(), 'text')
    assert len(calls) == 1  # A valid existing model-facing prompt is preserved.


@pytest.mark.asyncio
async def test_production_numbers_only_connected_images_plus_real_continuity(monkeypatch):
    action = plan()
    shot = action['shots'][0]
    shot['reference_keys'] = ['woman']
    action['shots'].append({**shot, 'continuity_reference': True})
    single = canonical_prompt().replace(' <Picture 2> is the composition.', '')
    follow = canonical_prompt().replace('the composition', 'the previous frame')
    chat = AsyncMock(side_effect=[SimpleNamespace(text=single), SimpleNamespace(text=follow)])
    monkeypatch.setattr(prompts, 'chat', chat)
    await prompts.compile_production_h3([action], [{'id': 'h3', 'prompt_profile': 'h3'}], object(), 'text')
    assert [s['video_prompt'] for s in action['shots']] == [single, follow]
    assert '<Picture 2>' not in chat.await_args_list[0].kwargs['messages'][1]['content']
    assert 'previous_clip_last_frame' in chat.await_args_list[1].kwargs['messages'][1]['content']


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


@pytest.mark.asyncio
async def test_production_corrects_internal_voice_in_both_new_and_saved_h3(monkeypatch):
    action = plan()
    shot = action['shots'][0]
    shot.update(speaker='女子', audio_mode='voiceover', dialogue='女子（心声）：还有人吗？')
    generated = canonical_prompt().replace('The woman knocks and waits.', 'She waits. (S1) says <d>[Chinese] 还有人吗？</d>')
    chat = AsyncMock(return_value=SimpleNamespace(text=generated))
    monkeypatch.setattr(prompts, 'chat', chat)
    for _ in range(2):
        await prompts.compile_production_h3([action], [{'id': 'h3', 'prompt_profile': 'h3'}], object(), 'text')
        assert 'Internal voice-over (S1)' in shot['video_prompt'] and '(S1) says' not in shot['video_prompt']
        assert shot['video_prompt'].count('lips closed') == 1
    assert chat.await_count == 1


@pytest.mark.asyncio
@pytest.mark.parametrize('extra', [' (S1) says <d>[Chinese] 这是新加的台词。</d>', ' Add Chinese subtitles.'])
async def test_production_rejects_invented_speech_or_subtitles(monkeypatch, extra):
    bad = canonical_prompt().replace('The woman knocks and waits.', 'She waits.' + extra)
    monkeypatch.setattr(prompts, 'chat', AsyncMock(return_value=SimpleNamespace(text=bad)))
    with pytest.raises(ValueError, match='对白|字幕'):
        await prompts.compile_production_h3([plan()], [{'id': 'h3', 'prompt_profile': 'h3'}], object(), 'text')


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

