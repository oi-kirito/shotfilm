import json
from copy import deepcopy
from pathlib import Path

import pytest

from app.services.comfyui import (
    apply_fields, detect_fields, rebuild_reference_slots, reference_slot_capacity,
)


def workflow():
    return json.loads((Path(__file__).parents[1] / 'workflows/qwen21/quality.api.json').read_text('utf-8'))


def test_qwen21_positive_and_negative_are_independent_inputs():
    source = workflow()
    fields = detect_fields(source)
    assert fields['positive_prompt']['path'] == '4.inputs.prompt'
    assert fields['negative_prompt']['path'] == '4.inputs.negative_prompt'
    result = apply_fields(source, fields, {'positive_prompt': 'new scene', 'negative_prompt': 'watermark'})
    assert result['4']['inputs']['prompt'] == 'new scene'
    assert result['4']['inputs']['negative_prompt'] == 'watermark'
    assert source['4']['inputs']['negative_prompt'] == ''


@pytest.mark.parametrize('nested', [False, True])
def test_qwen21_references_resize_in_order_without_sample_leak(nested):
    source = workflow()
    source['11'] = {'class_type': 'LoadImage', 'inputs': {'image': 'sample.png'}}
    source['12'] = {'class_type': 'LoadImage', 'inputs': {'image': 'sample-2.png'}}
    slots = {'image_2': ['12', 0], 'image_1': ['11', 0]}
    source['4']['inputs'].update({'images': slots} if nested else {f'images.{k}': v for k, v in slots.items()})
    original = deepcopy(source)
    assert reference_slot_capacity(source) == 9  # ShotFilm supports up to nine images.
    assert detect_fields(source)['reference_images']['paths'] == ['11.inputs.image', '12.inputs.image']

    expanded, paths = rebuild_reference_slots(source, 3)
    fields = detect_fields(expanded)
    fields['reference_images'] = {'paths': paths}
    injected = apply_fields(expanded, fields, {'reference_images': ['one.png', 'two.png', 'three.png']})
    for i, path in enumerate(paths, 1):
        node = path.split('.')[0]
        assert injected['4']['inputs'][f'images.image_{i}'] == [node, 0]
        assert injected[node]['inputs']['image'] == ['one.png', 'two.png', 'three.png'][i - 1]

    smaller, paths = rebuild_reference_slots(expanded, 1)
    smaller = apply_fields(smaller, {}, {})
    assert smaller['4']['inputs']['images.image_1'] == ['11', 0]
    assert 'images.image_2' not in smaller['4']['inputs']
    empty, paths = rebuild_reference_slots(expanded, 0)
    assert paths == []
    assert not any(k == 'images' or k.startswith('images.') for k in empty['4']['inputs'])
    assert source == original


def test_qwen21_empty_encoder_can_add_first_reference():
    source = workflow()
    assert reference_slot_capacity(source) == 9
    rebuilt, paths = rebuild_reference_slots(source, 1)
    assert len(paths) == 1
    assert rebuilt['4']['inputs']['images.image_1'][1] == 0
