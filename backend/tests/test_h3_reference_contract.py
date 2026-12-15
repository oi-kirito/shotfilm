import pytest

from app.services.tasks.context import HandlerError
from app.services.tasks.handlers.comfyui import _require_reference_uploads
from app.services.production_prompts import (
    validate_reference_contract,
    validate_workbench_h3,
)
from app.services.h3_prompt_template import H3_REF2VA_SYSTEM
from app.services.ark.text import TextResult
from app.services.production_prompts import compile_workbench_h3


SOURCE = """subject_definitions:
<Picture 1> is Shen Li, shown in the single-character sheet, with a high black ponytail and dark red combat outfit.
<Picture 2> is Shen Yan, shown in the single-character sheet, with tied half-up black hair and a black short coat.
<Picture 3> is the rainy courtyard with four wooden columns and wet stone.
<Picture 4> is exactly two matching short blades.

summary:
[reference generation] A 5-second fight.

retention_analysis:
<Picture 1>: fully_preserved - Shen Li identity.
<Picture 2>: fully_preserved - Shen Yan identity.
<Picture 3>: fully_preserved - courtyard.
<Picture 4>: fully_preserved - exactly two blades.

detailed_description:
[Shot 1] Shen Li (S2) attacks; Shen Yan (S1) blocks, saying <d>[Chinese] 交出钥匙。</d>

overall_soundscape:
Rain on stone.

non_diegetic_music:
N/A
"""


def _valid(**changes):
    text = SOURCE
    for before, after in changes.items():
        text = text.replace(before, after)
    return text


def test_rejects_empty_or_duplicate_reference_slots():
    with pytest.raises(ValueError, match='空参考图槽'):
        validate_reference_contract(SOURCE, SOURCE, reference_paths=['a.png', ''])
    with pytest.raises(ValueError, match='重复'):
        validate_reference_contract(
            SOURCE, SOURCE, reference_paths=['a.png', 'a.png', 'b.png', 'c.png'],
        )


def test_rejects_picture_count_drift():
    with pytest.raises(ValueError, match='H3 稿与实际槽位不一致'):
        validate_reference_contract(
            SOURCE, SOURCE, reference_paths=['a.png', 'b.png', 'c.png', 'd.png', 'e.png'],
        )


def test_rejects_swapped_picture_character_binding():
    drifted = _valid(**{
        '<Picture 1> is Shen Li': '<Picture 1> is Shen Yan',
        '<Picture 2> is Shen Yan': '<Picture 2> is Shen Li',
    })
    with pytest.raises(ValueError, match='主体绑定'):
        validate_reference_contract(SOURCE, drifted)


def test_chinese_character_description_does_not_become_many_subject_names():
    source = (
        "subject_definitions:\n"
        "<Picture 1> 是沈砚，成年男性，黑发束起，穿朴素古代常服；"
        "不添加原文没有的伤痕或饰物。\n\n"
        "summary:\n5 seconds.\n\n"
        "retention_analysis:\n<Picture 1>: fully_preserved.\n\n"
        "detailed_description:\n[Shot 1] 沈砚抬手。\n\n"
        "overall_soundscape:\nRain.\n\nnon_diegetic_music:\nN/A\n"
    )
    validate_reference_contract(source, source, reference_paths=["shen-yan.png"])



def test_rejects_changed_dialogue():
    with pytest.raises(ValueError, match='原对白'):
        validate_reference_contract(
            SOURCE, _valid(**{'交出钥匙。': '交出钥匙吧。'}),
        )


def test_workbench_validator_enforces_reference_contract():
    drifted = SOURCE.replace(
        '[Shot 1]',
        'Primary cinematic reference: Example Film (2000).\n[Shot 1]',
    )
    with pytest.raises(ValueError, match='电影参考'):
        validate_workbench_h3(
            SOURCE,
            drifted,
            4,
            reference_paths=['shen-li.png', 'shen-yan.png', 'yard.png', 'blades.png'],
        )


def test_final_prompt_rejects_contract_after_late_picture_or_audio_binding():
    late_picture = SOURCE.replace(
        '<Picture 4> is exactly two matching short blades.',
        '<Picture 4> is exactly two matching short blades.\n'
        '<Picture 5> is the actual final frame of the preceding shot.',
    )
    with pytest.raises(ValueError, match='参考图编号不完整'):
        validate_workbench_h3(
            late_picture,
            late_picture,
            4,
            reference_paths=['shen-li.png', 'shen-yan.png', 'yard.png', 'blades.png'],
        )
    late_audio = SOURCE.replace(
        'Rain on stone.',
        'Rain on stone.\n<Audio 1> is the voice reference exclusively for Shen Li.',
    )
    with pytest.raises(ValueError, match='音频绑定'):
        validate_workbench_h3(SOURCE, late_audio, 4)


def test_submit_rejects_any_missing_reference_upload():
    with pytest.raises(HandlerError, match='避免误用工作流里的示例图'):
        _require_reference_uploads(['a.png', 'b.png'], 1)


def test_h3_template_separates_current_story_from_asset_and_history():
    template = H3_REF2VA_SYSTEM.lower()
    assert 'current shot/card is the sole story source' in template
    assert 'asset cards define appearance' in template
    assert 'later events must not appear early' in template
    assert 'past-shot context' in template


@pytest.mark.asyncio
async def test_compiler_retries_and_blocks_a_picture_swap(monkeypatch):
    import app.services.production_prompts as prompts

    swapped = SOURCE.replace(
        '<Picture 1> is Shen Li', '<Picture 1> is Shen Yan',
    ).replace(
        '<Picture 2> is Shen Yan', '<Picture 2> is Shen Li',
    )
    calls = 0

    async def fake_chat(*_args, **_kwargs):
        nonlocal calls
        calls += 1
        return TextResult(swapped, raw={})

    monkeypatch.setattr(prompts, 'chat', fake_chat)
    with pytest.raises(ValueError, match='主体绑定'):
        await compile_workbench_h3(
            SOURCE, 4, object(), 'model',
            reference_paths=['a.png', 'b.png', 'c.png', 'd.png'],
        )
    assert calls == 2
