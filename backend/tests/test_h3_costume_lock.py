"""P7：服装锁定、无图道具硬约束、字幕约束（U24 片段 02 实测问题）。"""

from __future__ import annotations

import re
from types import SimpleNamespace

from app.services import clip_prompt
from app.services import h3_fast_compile as fast
from app.services.production_prompts import validate_reference_contract
from app.services.tasks.handlers import comic

LIN = (
    "二十多岁男子，身高中等，肩窄身瘦，真人比例。长脸，颧骨略突，浓直眉，窄长内双眼，深褐瞳，鼻梁窄直，"
    "下唇略厚，眼下有浅青，颌边留短胡茬。肤色偏黄，指节突出，手背略干。黑色长发中分向后收束成髻，以旧布带扎住。"
    "穿靛蓝粗棉交领短褐、炭灰布裤和黑布鞋，袖口与鞋尖泛白，系深灰布腰带。；性格：好奇，遇到异象时警觉。"
)
ZHOU = (
    "六十上下男子，身量偏矮，腰背微弓，躯干厚实，真人比例。宽方脸，眉尾稀疏下垂，细长眼，深褐瞳，鼻梁略低、鼻头宽，"
    "薄唇，留短灰须，额头和眼尾皱纹明显。肤色棕黄，手背有斑点，指腹粗糙。灰白相间的长发贴头向后梳，在脑后挽成低髻，"
    "以褐布束紧。穿赭褐粗麻长袍、灰白棉布裤和深棕厚底布鞋，袍襟边缘磨软，系暗褐织带。；性格：寡言。"
)
UMBRELLA = "展开约一臂宽的深灰近圆形油纸伞，细竹伞骨从中轴向外张开，直竹柄，伞沿有浅磨痕，尖端可见水珠。"


def _asset(name, kind, description, image="/static/x.png"):
    return SimpleNamespace(id=name, name=name, kind=kind, description=description, image_url=image)


def _shot(costume="靛蓝粗棉交领短褐、炭灰布裤、黑布鞋、深灰布腰带"):
    state = {
        "characters": [
            {"character_name": "林川", "position": "门槛内", "right_hand": "深灰油纸伞", "costume": costume},
            {"character_name": "老周", "position": "柜台后", "costume": "赭褐粗麻长袍、灰白棉布裤"},
        ],
        "props": [{"prop_name": "深灰油纸伞", "state": "撑开", "appearance": "深灰油纸面"}],
    }
    return {
        "shot_number": 1, "start_sec": 0, "end_sec": 5,
        "visual_content": "老周低头说「打烊了。」林川右手握着深灰油纸伞。",
        "performance_flow": ["老周说打烊了。", "林川开口解释。"],
        "start_state": state, "end_state": state,
        "character_states": [{"character_name": "林川", "state": "站着"}, {"character_name": "老周", "state": "坐着"}],
        "speech": [{"speaker": "老周", "text": "打烊了。"}, {"speaker": "林川", "text": "我就躲会儿雨。"}],
    }


def _prompt(shot=None):
    return comic._assemble_h3_prompt(
        shots=[shot or _shot()], base_settings={}, project=None, duration=5,
        dialogue=[{"who": "老周", "text": "打烊了。", "start": 0.4, "end": 1.29},
                  {"who": "林川", "text": "我就躲会儿雨。", "start": 1.69, "end": 3.24}],
        voiceover=[], assets=[_asset("林川", "character", LIN), _asset("老周", "character", ZHOU)],
        doc_prompt=None, fallback_prompt="",
        imageless_props=[_asset("深灰油纸伞", "prop", UMBRELLA, image=None)],
    )


# ------------------------------------------------------------------ 原因：90 字截断丢了服装
def test_full_ident_keeps_costume_that_90_char_cut_dropped():
    asset = _asset("林川", "character", LIN)
    assert "短褐" not in comic._asset_ident_text(asset)  # 旧口径：截到 90 字，服装没了
    full = comic._video_asset_full_ident(asset)
    assert "靛蓝粗棉交领短褐" in full and "深灰布腰带" in full
    assert "性格" not in full


def test_costume_items_from_asset_description():
    assert clip_prompt.costume_items(LIN) == ["靛蓝粗棉交领短褐", "炭灰布裤", "黑布鞋", "深灰布腰带"]
    assert clip_prompt.costume_items(ZHOU)[0] == "赭褐粗麻长袍"
    assert clip_prompt.costume_items("穿和服与木屐") == ["和服", "木屐"]


# ------------------------------------------------------------------ 服装锁定：分镜只能补状态
def test_locked_costume_rejects_style_change_but_keeps_condition():
    assert clip_prompt.locked_costume("靛蓝粗棉交领短褐、炭灰布裤、黑布鞋", LIN) is None
    fixed = clip_prompt.locked_costume("深色长袍，衣摆湿透", LIN)
    assert fixed.startswith("靛蓝粗棉交领短褐、炭灰布裤、黑布鞋、深灰布腰带")
    assert "湿透" in fixed and "长袍" not in fixed
    assert clip_prompt.locked_costume("换上一身官服", LIN) is None  # 原文明写换装


def test_lock_shot_costumes_and_base_settings():
    shot = _shot("深蓝长袍、湿透")
    base = {"characters": [{"name": "林川", "description": "二十多岁，穿深色长袍，神情警觉"}]}
    changes = clip_prompt.lock_shot_costumes([shot], {"林川": LIN}, base)
    assert changes
    assert shot["start_state"]["characters"][0]["costume"].startswith("靛蓝粗棉交领短褐")
    assert "长袍" not in base["characters"][0]["description"]
    assert "靛蓝粗棉交领短褐" in base["characters"][0]["description"]


def test_wardrobe_lock_is_hard_english_sentence():
    prompt = _prompt()
    definitions = prompt.split("summary:")[0]
    assert "Wardrobe lock: 林川 wears exactly this outfit in every shot: indigo coarse cotton short cross-collar jacket (hip-length)" in definitions
    assert "NOT a long robe, gown or long coat" in definitions
    assert "Wardrobe lock: 老周" in definitions and "long robe" in definitions
    assert "<Picture 1> is cropped near the collar" in definitions
    assert "The reference outfit is the default only" not in prompt
    assert "explicit shot costume states override" not in prompt
    assert "Wardrobe check: 林川 wears a short hip-length jacket over trousers, never a long robe" in prompt


def test_render_time_costume_conflict_is_corrected_on_copy():
    shot = _shot("深色长袍")
    prompt = _prompt(shot)
    assert "造型：深色长袍" not in prompt
    assert shot["start_state"]["characters"][0]["costume"] == "深色长袍"  # 不改原数据


# ------------------------------------------------------------------ 快速编译器术语表
def test_glossary_fixes_short_jacket_terms():
    assert fast.translate_terms("靛蓝粗棉交领短褐") == "indigo coarse cotton short cross-collar jacket (hip-length)"
    assert fast.translate_terms("灰白棉布裤") == "gray-white cotton cloth trousers"
    assert fast.translate_terms("旧布带束髻") is None
    assert fast.glossary_for("穿靛蓝交领短褐")["交领短褐"] == "short cross-collar jacket (hip-length)"
    assert fast.glossary_problem("穿靛蓝交领短褐", "wears an indigo robe")
    assert fast.glossary_problem("林川穿短褐，老周穿长袍", "a short jacket; a long robe") == ""


def test_fast_plan_sends_glossary_and_rejects_robe_translation():
    plan = fast.FastPlan(_prompt(), known_names=["林川", "老周"])
    import json

    request = json.loads(plan.request())
    assert request["glossary"]["交领短褐"].startswith("short cross-collar jacket")
    unit = next(uid for uid, u in plan.units.items() if "短褐" in u["text"] and u.get("subject"))
    english = {uid: "A man in a short cross-collar jacket, long robe, umbrella." for uid in plan.units}
    english[unit] = "A man in an indigo long robe."
    assert unit in plan.problems(english)
    filled = plan.fill({uid: "A man in a short cross-collar jacket, long robe, umbrella." for uid in plan.units})
    assert "Wardrobe lock: 林川 wears exactly this outfit" in filled  # 锁定句不交给模型改写
    assert "Prop lock (no reference picture)" in filled


# ------------------------------------------------------------------ 无图道具
def test_imageless_prop_colour_is_hard_constraint():
    line = comic._h3_prop_lock(_asset("深灰油纸伞", "prop", UMBRELLA, image=None))
    assert line.startswith("Prop lock (no reference picture): the dark gray oil-paper umbrella")
    assert "colour dark gray" in line and "Never render it white, cream, beige, pale" in line
    assert "Prop lock (no reference picture)" in _prompt()


def test_imageless_prop_without_glossary_falls_back_to_chinese_lock():
    line = comic._h3_prop_lock(_asset("铜镜", "prop", "巴掌大的圆形铜镜，背面刻云纹。", image=None))
    assert line.startswith("道具锁定（没有素材图）：铜镜")


# ------------------------------------------------------------------ 字幕
def test_no_text_rule_wording_and_positions():
    prompt = _prompt()
    assert "Render the supplied dialogue" not in prompt
    assert comic.H3_NO_VISIBLE_TEXT_RULE in prompt
    assert "without subtitles, captions" in prompt
    summary = prompt.split("summary:")[1].split("retention_analysis:")[0]
    assert "free of subtitles and on-screen text" in summary
    assert prompt.count(comic.H3_SHOT_NO_TEXT) == 1
    assert "preserve only source-required text" not in prompt  # 没有道具文字要求时不邀请写字
    # validate 的字幕正则不能误判新写法
    assert not re.search(r"(?i)\b(?:add|render|generate|include)\b[^.\n]{0,40}\b(?:subtitles?|captions?)\b", prompt)


def test_no_text_rule_allows_required_prop_text():
    shot = _shot()
    shot["evidence"] = {"subject": "日记", "required_text": "明天九点，你会遇见她。"}
    assert comic.H3_SOURCE_TEXT_CLAUSE.strip() in _prompt(shot)


def test_dialogue_is_not_repeated_in_visual_fields():
    detail = _prompt().split("detailed_description:")[1]
    body = re.sub(r"<d>.*?</d>", "", detail, flags=re.DOTALL)
    assert "打烊了" not in body
    assert "这句台词" in body


def test_validate_reference_contract_accepts_new_rule():
    prompt = _prompt()
    validate_reference_contract(prompt, prompt)


# ------------------------------------------------------------------ 11-23：伞成浅米色、挂钟/门铃颜色在英文稿里丢了
def test_dark_imageless_prop_states_solid_opaque_colour():
    line = comic._h3_prop_lock(_asset("深灰油纸伞", "prop", UMBRELLA, image=None))
    assert "solid, opaque dark gray, even when wet or backlit" in line
    assert "unlike a typical pale, translucent oil-paper umbrella" in line
    assert "Never render it white, cream, beige, pale" in line
    assert not fast._has_cjk(line, [])  # 整句英文：快速编译原样锁定，不交给模型改写
    red = comic._h3_prop_lock(_asset("红油纸伞", "prop", "朱红油纸伞面，竹柄。", image=None))
    assert "opaque" not in red and "Never render it any other colour" in red


def test_chinese_prop_lock_keeps_description_and_colour_is_validated():
    clock = comic._h3_prop_lock(_asset("挂钟", "prop", "约两掌宽的圆形挂钟，深棕木框，米白表盘。", image=None))
    assert clock.startswith("道具锁定（没有素材图）：挂钟在每个镜头里都保持这一外观：约两掌宽的圆形挂钟，深棕木框，米白表盘")
    assert "设定的颜色" not in clock
    assert set(fast.prop_lock_colours(clock)) == {"off-white", "dark brown"}
    vague = "Prop lock (no reference image): keep the wall clock's specified colours and materials exactly."
    assert "dropped its colour" in fast.glossary_problem(clock, vague)
    good = ("Prop lock (no reference image): the round wall clock, about two palms wide, keeps a dark brown "
            "wooden frame and an off-white face in every shot.")
    assert fast.glossary_problem(clock, good) == ""
    assert fast.glossary_problem("道具锁定（没有素材图）：门铃：深灰铜铃。", "a dark grey bronze bell") == ""
