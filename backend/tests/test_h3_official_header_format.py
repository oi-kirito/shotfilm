"""官方模式照母提示词原样输出（11-24）：@ 版存稿，提交时换 <Picture N> + 中文对照句。"""

import asyncio
from types import SimpleNamespace

from app.services import h3_official as o

DRAFT = ("Scene：@旧书店\nCharacters：@林川, @林川家仆, 樵夫\nObjects：@深灰伞\nH3 Mode：T2VA\n"
         "Scene Layout：Closed Cast Lock: Exactly three unique human beings.\n\n"
         "integrated_multimodal_description:\nThe styling follows...\n\n[Shot 1] Exactly three people are visible: "
         "@林川, @林川家仆 and the woodcutter. @林川 says: <d>[Chinese]打烊了。</d>\n\n"
         "overall_soundscape:\nRain.\n\nnon_diegetic_music:\nNone.")


def test_header_format_is_h3_text():
    assert o.is_header_format(DRAFT) and o.is_h3_text(DRAFT)
    assert o.is_official_prompt(SimpleNamespace(config_json={}), DRAFT)
    assert not o.is_header_format("Scene：x\n没有段落") and not o.is_h3_text("# 片段 01")


def test_bind_pictures_longest_name_first_and_strip_unpictured_at():
    out = o.bind_pictures(DRAFT, [("旧书店", "scene", 1), ("林川", "character", 2)],
                          library_names=["林川家仆", "深灰伞"])
    first, _, body = out.partition("\n")
    assert first == "<Picture 1> 是场景旧书店，<Picture 2> 是角色林川的定妆图（多视图均为同一人，仅按本镜可见名单入画）。"
    assert o.CAST_SHEET_RULE in body
    assert "Scene：<Picture 1>" in body and "Characters：<Picture 2>, 林川家仆, 樵夫" in body
    assert "Objects：深灰伞" in body and "@" not in out
    assert o.is_header_format(out) and o.check_output(out, lines=["打烊了。"], picture_count=2) == []


def test_cast_sheet_does_not_put_both_references_in_a_solo_shot():
    draft = (
        "Scene: Room\nCharacters: @林逸, @林老头\n"
        "Scene Layout: @林逸 stands left. @林老头 sits right.\n"
        "integrated_multimodal_description:\n"
        "[Shot 1] Exactly one person is visible: @林老头. He speaks.\n"
        "[Shot 2] Exactly one person is visible: @林逸, hands only.\n"
    )
    out = o.bind_pictures(draft, [("林逸", "character", 1), ("林老头", "character", 2)])
    assert "render exactly one instance of each character" not in out and "只生成一个" not in out
    assert "only its listed cast" in out and "fully off screen" in out
    assert "[Shot 1] Exactly one person is visible: <Picture 2>." in out
    assert "[Shot 2] Exactly one person is visible: <Picture 1>, hands only." in out
    assert "full face with headroom" in out and "supplied first frames" in out
    assert "单人画内对白从第一帧" in o.PLATFORM_RULES
    assert "手动首帧" in o.PLATFORM_RULES and "过肩" in o.PLATFORM_RULES


def test_bind_pictures_shared_image_and_opening_frame():
    out = o.bind_pictures(DRAFT, [("旧书店", "scene", 2), ("林川", "character", 3)], opening_frame=True)
    assert out.startswith("<Picture 1> 是开场接戏帧")
    assert "<Picture 2> 是场景旧书店" in out and "Scene：<Picture 2>" in out


def test_state_voice_and_extra_bindings_on_header_format():
    from app.services.production_prompts import bind_previous_state
    from app.services.tasks.handlers import comic

    base = o.bind_pictures(DRAFT, [("林川", "character", 1)])
    out = comic._bind_h3_voice_references(bind_previous_state(base, 2), [("林川", "u")])
    out = o.bind_extra_pictures(out, range(3, 4))
    first = out.partition("\n")[0]
    assert "<Picture 2> 是上一镜真实尾帧" in first and "<Audio 1> 是林川（<Picture 1>）的音色参考" in first
    assert "<Picture 3> 是用户附加参考图" in first
    section = out.split("integrated_multimodal_description:\n", 1)[1]
    assert section.startswith("Only <Picture 1> speaks using <Audio 1>") and "use <Picture 2> for physical continuity" in section
    assert o.is_header_format(out)


def test_clip_video_prompt_binds_header_draft_without_session():
    from app.services.tasks.handlers import comic
    from app.services.video_prompt_profiles import H3

    clip = SimpleNamespace(id="c1", prompt=DRAFT, shots=[], duration_sec=15, base_settings={},
                           referenced_asset_ids=[], prompt_edited=False)
    project = SimpleNamespace(id="p1", config_json={}, prod_style="realistic")
    prompt, _ = asyncio.run(comic._clip_video_prompt(None, clip, [], profile=H3, project=project))
    assert prompt.startswith("Scene：旧书店") and "@" not in prompt


def test_comfy_prompt_not_prefixed_for_header_format():
    from app.services.tasks.handlers import comfyui

    text = "<Picture 1> 是角色林川。\nScene：x\n\nintegrated_multimodal_description:\ny"
    assert comfyui._prompt_with_character_reference(text, {}, has_references=True, h3=True,
                                                    h3_has_first_frame=True) == text
