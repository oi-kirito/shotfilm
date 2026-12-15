from types import SimpleNamespace

from app.services.comfyui import (
    apply_fields,
    detect_fields,
    detect_output_type,
    is_h3_video_workflow,
    is_h3_v2v_workflow,
    is_openjutsu_workflow,
)
from app.services.tasks.handlers.comfyui import (
    _field_values,
    _pixel_dimensions,
    _prompt_with_character_reference,
)


def test_openjutsu_detects_fixed_character_and_source_without_overwriting_describers():
    workflow = {
        "2": {"class_type": "LoadImage", "inputs": {"image": ""}},
        "5": {"class_type": "VHS_LoadVideo", "inputs": {"video": ""}},
        "4": {"class_type": "TextGenerate", "inputs": {"prompt": "describe character"}},
        "11": {"class_type": "H3OneClickSwapPlan", "inputs": {
            "picture_1": ["2", 0], "source_frames": ["5", 0], "seed": 0,
            "resolution": "736p", "roles": "",
        }},
        "67": {"class_type": "MiniMaxH3ChainAssemble", "inputs": {}},
    }
    assert is_openjutsu_workflow(workflow)
    assert detect_output_type(workflow) == "video"
    fields = detect_fields(workflow)
    assert fields["source_video"]["path"] == "5.inputs.video"
    assert fields["reference_images"]["paths"] == ["2.inputs.image"]
    assert fields["seed"]["path"] == "11.inputs.seed"
    assert "positive_prompt" not in fields
    assert "negative_prompt" not in fields
    injected = apply_fields(workflow, fields, {
        "source_video": "uploaded/source.mp4", "reference_images": ["uploaded/character.png"],
        "positive_prompt": "must not replace describe prompt", "seed": 42,
    })
    assert injected["4"]["inputs"]["prompt"] == "describe character"
    assert injected["11"]["inputs"]["seed"] == 42
    assert workflow["2"]["inputs"]["image"] == ""


def test_openjutsu_does_not_classify_plain_h3_or_advanced_swap():
    assert not is_openjutsu_workflow({"1": {"class_type": "MiniMaxH3ReferenceToVideo"}})
    assert not is_openjutsu_workflow({"1": {"class_type": "H3AdvancedSwapPlan"}})


def test_detects_custom_text_display_and_skips_read_only_output():
    workflow = {
        "1": {
            "class_type": "TE_text_display",
            "inputs": {"text": "", "use_edited_text": False},
            "_meta": {"title": "① 分镜文本（在这里写剧情/分镜）"},
        },
        "11": {
            "class_type": "TE_text_display",
            "inputs": {"text": "", "input_text": ["2", 0]},
            "_meta": {"title": "② 增强后的提示词（只读核对）"},
        },
    }

    fields = detect_fields(workflow)

    assert fields["positive_prompt"]["path"] == "1.inputs.text"
    assert "negative_prompt" not in fields


def test_applies_prompt_to_detected_custom_text_input():
    workflow = {
        "1": {
            "class_type": "TE_text_display",
            "inputs": {"text": "", "use_edited_text": False},
            "_meta": {"title": "分镜文本（在这里写剧情/分镜）"},
        }
    }
    fields = detect_fields(workflow)

    result = apply_fields(
        workflow,
        fields,
        {"positive_prompt": "雨夜老街，女孩撑伞回头"},
    )

    assert result["1"]["inputs"]["text"] == "雨夜老街，女孩撑伞回头"


def test_apply_fields_flattens_legacy_nested_dynamic_inputs():
    workflow = {
        "1": {
            "class_type": "CustomVideo",
            "inputs": {
                "values": {"a": ["2", 0]},
                "ref_images": {"ref_image_0": ["3", 0]},
            },
        },
    }

    result = apply_fields(workflow, {}, {})

    assert result["1"]["inputs"] == {
        "values.a": ["2", 0],
        "ref_images.ref_image_0": ["3", 0],
    }


def test_apply_fields_bypasses_h3_sage_attention_patch():
    workflow = {
        "1": {"class_type": "UNETLoader", "inputs": {"unet_name": "h3"}},
        "2": {
            "class_type": "MiniMaxH3MemoryEfficientSageAttentionPatch",
            "inputs": {"model": ["1", 0]},
        },
        "3": {
            "class_type": "LoraLoaderModelOnly",
            "inputs": {"model": ["2", 0], "lora_name": "turbo"},
        },
    }

    result = apply_fields(workflow, {}, {})

    assert "2" not in result
    assert result["3"]["inputs"]["model"] == ["1", 0]


def test_h3_prompt_is_not_wrapped_in_character_sheet_instructions():
    workflow = {
        "1": {
            "class_type": "MiniMaxH3ReferenceToVideo",
            "inputs": {"prompt": "old"},
        }
    }
    prompt = "subject_definitions:\n<Subject 1> is 林一.\n\nnon_diegetic_music: N/A"

    result = _prompt_with_character_reference(
        prompt,
        {"character_reference_mode": "sheet"},
        has_references=True,
        h3=is_h3_video_workflow(workflow),
    )

    assert result == prompt


def test_still_detects_standard_negative_text_encoder():
    workflow = {
        "1": {
            "class_type": "CLIPTextEncode",
            "inputs": {"text": ""},
            "_meta": {"title": "正向提示词"},
        },
        "2": {
            "class_type": "CLIPTextEncode",
            "inputs": {"text": ""},
            "_meta": {"title": "负向提示词"},
        },
    }

    fields = detect_fields(workflow)

    assert fields["positive_prompt"]["path"] == "1.inputs.text"
    assert fields["negative_prompt"]["path"] == "2.inputs.text"


def test_detects_video_workflow_from_save_video_node():
    workflow = {
        "1": {"class_type": "LoadImage", "inputs": {"image": "first.png"}},
        "2": {"class_type": "CreateVideo", "inputs": {"images": ["1", 0]}},
        "3": {"class_type": "SaveVideo", "inputs": {"video": ["2", 0]}},
    }

    assert detect_output_type(workflow) == "video"


def test_detects_first_and_last_frames_through_resize_nodes():
    workflow = {
        "1": {"class_type": "LoadImage", "inputs": {"image": "first.png"}},
        "2": {"class_type": "LoadImage", "inputs": {"image": "last.png"}},
        "3": {
            "class_type": "ImageResize",
            "inputs": {"image": ["1", 0]},
        },
        "4": {
            "class_type": "ImageResize",
            "inputs": {"image": ["2", 0]},
        },
        "5": {
            "class_type": "MiniMaxH3ImageToVideo",
            "inputs": {
                "first_frame": ["3", 0],
                "last_frame": ["4", 0],
            },
        },
    }

    fields = detect_fields(workflow)

    assert fields["first_frame"]["path"] == "1.inputs.image"
    assert fields["last_frame"]["path"] == "2.inputs.image"
    assert "reference_images" not in fields


def test_detects_custom_video_output_node():
    workflow = {
        "1": {"class_type": "WanVideoSampler", "inputs": {"seed": 1}},
        "2": {"class_type": "StudioVideoExport", "inputs": {"images": ["1", 0]}},
    }

    assert detect_output_type(workflow) == "video"


def test_detects_h3_v2v_source_video_loader():
    workflow = {
        "10": {
            "class_type": "VHS_LoadVideo",
            "inputs": {"video": "source.mp4"},
        },
        "20": {
            "class_type": "H3V2VGranularFractionalDenoise",
            "inputs": {"video_latent": ["10", 0]},
        },
        "30": {
            "class_type": "SaveVideo",
            "inputs": {"video": ["20", 0], "filename_prefix": "v2v/out"},
        },
    }

    fields = detect_fields(workflow)

    assert is_h3_v2v_workflow(workflow) is True
    assert fields["source_video"] == {
        "path": "10.inputs.video",
        "label": "源视频（H3 V2V）",
    }


def test_plain_video_loader_does_not_become_h3_v2v_source():
    workflow = {
        "10": {
            "class_type": "VHS_LoadVideo",
            "inputs": {"video": "source.mp4"},
        },
        "30": {
            "class_type": "SaveVideo",
            "inputs": {"video": ["10", 0], "filename_prefix": "video/out"},
        },
    }

    assert is_h3_v2v_workflow(workflow) is False
    assert "source_video" not in detect_fields(workflow)


def test_detects_video_output_from_filename():
    workflow = {
        "1": {"class_type": "StudioExport", "inputs": {"filename": "result.webm"}},
    }

    assert detect_output_type(workflow) == "video"


def test_converts_image_size_and_ratio_to_pixel_dimensions():
    assert _pixel_dimensions("2K", "2:3") == (832, 1216)
    assert _pixel_dimensions("2K", "16:9") == (1280, 720)
    assert _pixel_dimensions("2K", "") is None


def test_comfy_seed_is_fresh_unless_explicitly_set(monkeypatch):
    workflow = {"1": {"class_type": "RandomNoise", "inputs": {"noise_seed": 42}}}
    field_map = {"seed": {"path": "1.inputs.noise_seed"}}

    def context(payload):
        return SimpleNamespace(param=lambda key, default=None: payload.get(key, default))

    monkeypatch.setattr(
        "app.services.tasks.handlers.comfyui.secrets.randbelow",
        lambda _limit: 123456,
    )

    automatic = _field_values(context({}), workflow, field_map)
    explicit = _field_values(context({"seed": 7}), workflow, field_map)
    nested = _field_values(context({"params": {"seed": 9}}), workflow, field_map)

    assert automatic["seed"] == 123456
    assert explicit["seed"] == 7
    assert nested["seed"] == 9


def test_u24_random_seed_reaches_sampler_even_with_fixed_seed_mapping(monkeypatch):
    workflow = {"11": {"class_type": "RandomNoise", "inputs": {"noise_seed": 42}}}
    field_map = {"seed": {"path": "11.inputs.noise_seed", "value": 42}}
    payload = {"seed": 7, "params": {"seed": 9}}
    ctx = SimpleNamespace(param=lambda key, default=None: payload.get(key, default))
    seeds = iter([123456, 654321])
    monkeypatch.setattr(
        "app.services.tasks.handlers.comfyui.secrets.randbelow",
        lambda _limit: next(seeds),
    )

    actual = []
    for _ in range(2):
        values = _field_values(ctx, workflow, field_map, randomize_seed=True)
        prompt = apply_fields(workflow, field_map, values)
        actual.append(prompt["11"]["inputs"]["noise_seed"])
    assert actual == [123456, 654321]
    assert workflow["11"]["inputs"]["noise_seed"] == 42
