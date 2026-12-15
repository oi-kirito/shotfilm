"""11-23 晚：U24 V2 提示词按「完整定妆图（多视图设定板）」口径，对齐 SHUO 的主体定义写法。

- 参考图是同一人物的多视图设定板：只取身份 / 五官 / 发型 / 体型 / 服装，不当成多个人，不继承构图、白底、姿势和文字；
- 提示词里不再出现「裁切 / crop」；
- 无图道具锁定挪进 subject_definitions，每个出现该道具的镜头再加一句短提醒；
- 画面描述开头有「不混入参考图 / 无水印」；
- 画面里可见角色的内心独白不对口型；
- 「无字幕」类否定句不再被当成要加字幕。
"""

from __future__ import annotations

from types import SimpleNamespace

from app.services import h3_fast_compile as fast
from app.services.production_prompts import is_reference_prompt, requests_subtitles, validate_reference_contract
from app.services.tasks.handlers import comic

LIN = (
    "二十多岁男子，身高中等，肩窄身瘦，真人比例。长脸，浓直眉。黑色长发中分向后收束成髻，以旧布带扎住。"
    "穿靛蓝粗棉交领短褐、炭灰布裤和黑布鞋，系深灰布腰带。；性格：好奇。"
)
ZHOU = "六十上下男子，身量偏矮。灰白长发在脑后挽成低髻。穿赭褐粗麻长袍、灰白棉布裤和深棕厚底布鞋。；性格：寡言。"
SCENE = "架空古代市井书铺内景，雨夜。右上方的低亮暖黄光斜照木架。"
UMBRELLA = "展开约一臂宽的深灰近圆形油纸伞，细竹伞骨，直竹柄。"


def _asset(name, kind, description, image="/static/x.png"):
    return SimpleNamespace(id=name, name=name, kind=kind, description=description, image_url=image)


def _shot():
    return {
        "shot_number": 1, "start_sec": 0, "end_sec": 5,
        "visual_content": "林川右手握着深灰油纸伞站在门槛内，老周坐在柜台后。",
        "character_states": [{"character_name": "林川", "state": "站着"}, {"character_name": "老周", "state": "坐着"}],
    }


def _prompt(mode="sheet", dialogue=None, voiceover=None):
    return comic._assemble_h3_prompt(
        shots=[_shot()], base_settings={}, project=None, duration=5,
        dialogue=dialogue or [], voiceover=voiceover or [],
        assets=[_asset("林川", "character", LIN), _asset("老周", "character", ZHOU),
                _asset("旧书店角落书架区", "scene", SCENE)],
        doc_prompt=None, fallback_prompt="", character_reference_mode=mode,
        imageless_props=[_asset("深灰油纸伞", "prop", UMBRELLA, image=None)],
    )


def test_sheet_subject_definition_extracts_appearance_only():
    definitions = _prompt().split("summary:")[0]
    assert "<Picture 1> is a multi-view character sheet of this one person" in definitions
    assert "render exactly one 林川, never one person per view" in definitions
    assert ("From <Picture 1> take only 林川's identity, facial features, hairstyle, body proportions and outfit; "
            "do not copy the sheet layout, white background, standing poses, view arrangement or any text.") in definitions
    assert "Action, expression, gaze, position and camera follow each shot." in definitions
    assert "Never duplicate, mirror, clone, or merge body parts or views of this person." in definitions
    assert "From <Picture 3> take only the spatial layout, fixed furnishings" in definitions
    assert "Wardrobe lock: 林川 wears exactly this outfit" in definitions


def test_sheet_prompt_has_no_crop_wording():
    prompt = _prompt()
    assert "crop" not in prompt.lower()
    assert "半身" not in prompt and "裁切" not in prompt
    # bust 模式（其他模型）仍说明裁切，行为不变
    assert "<Picture 1> is cropped near the collar" in _prompt("bust")


def test_imageless_prop_lock_moves_into_subject_definitions_with_shot_reminder():
    prompt = _prompt()
    definitions, rest = prompt.split("summary:", 1)
    assert "Prop lock (no reference picture): the dark gray oil-paper umbrella" in definitions
    assert "Prop lock" not in rest
    shot = prompt.split("[Shot 1]", 1)[1]
    assert "The dark gray oil-paper umbrella in this shot is the solid dark gray one defined above" in shot
    assert is_reference_prompt(prompt, 3)
    validate_reference_contract(prompt, prompt)


def test_clean_frame_rule_blocks_reference_leak_and_watermark():
    detail = _prompt().split("detailed_description:")[1]
    assert comic.H3_CLEAN_FRAME_RULE in detail
    assert detail.index(comic.H3_CLEAN_FRAME_RULE) < detail.index("[Shot 1]")
    assert "no watermark, logo or channel mark" in comic.H3_CLEAN_FRAME_RULE


def test_visible_character_inner_voice_has_no_lip_sync():
    prompt = _prompt(voiceover=[{"who": "林川", "text": "这本日记怎么会知道？", "start": 2.0, "end": 4.0}])
    assert "the off-screen speaker 林川 (S1) says in an off-screen voiceover" in prompt
    assert "林川 stays visible but silent: lips closed, no lip-sync" in prompt
    assert "Their face and body must never appear in the frame" not in prompt


def test_fast_plan_keeps_new_english_sentences_locked():
    plan = fast.FastPlan(_prompt(), known_names=["林川", "老周"])
    filled = plan.fill({uid: "English text." for uid in plan.units})
    for sentence in ("is a multi-view character sheet of this one person", "Prop lock (no reference picture)",
                     "in this shot is the solid dark gray one defined above", comic.H3_CLEAN_FRAME_RULE):
        assert sentence in filled
    assert all("multi-view" not in unit["text"] for unit in plan.units.values())


def test_negated_subtitle_sentences_are_not_subtitle_requests():
    for text in ("Render the supplied dialogue as audible speech only, without subtitles, captions.",
                 "Do not add subtitles.", "Never render subtitles or captions.", "don't include subtitles",
                 comic.H3_NO_VISIBLE_TEXT_RULE):
        assert not requests_subtitles(text), text
    assert requests_subtitles("Add subtitles at the bottom.")
    assert requests_subtitles("Include burned-in captions for each line.")
    plan = fast.FastPlan(_prompt(), known_names=["林川", "老周"])
    english = {uid: "A calm shot without subtitles; do not add captions." for uid in plan.units}
    assert not any("subtitles" in issue for issue in plan.problems(english).values())


def test_short_top_with_skirt_is_not_called_jacket_over_trousers():
    su = "二十岁出头女子，身量略矮。穿松石绿细棉交领短衫、浅灰麻布裙和深灰布鞋，袖口带窄白滚边。；性格：有礼。"
    line = comic._h3_wardrobe_lock("苏晚", su, "<Picture 2>", cropped=False)
    assert "The top is a short top that ends at the hip with the skirt visible below it" in line
    assert "trousers" not in line and "jacket" not in line
    prompt = comic._assemble_h3_prompt(
        shots=[_shot()], base_settings={}, project=None, duration=5, dialogue=[], voiceover=[],
        assets=[_asset("苏晚", "character", su)], doc_prompt=None, fallback_prompt="",
        character_reference_mode="sheet",
    )
    assert "Wardrobe check: 苏晚 wears a short hip-length top over a skirt, never a long robe." in prompt
