"""11-24 提示词质量（打磨_提示词.md 的 P1 / P2 / P3 / P4 / P8）。"""

from types import SimpleNamespace

from app.services import h3_official as o
from app.services import production_rules as rules
from app.services.tasks.handlers import comic

UMBRELLA = "深灰色油纸伞，细竹伞骨，直竹柄，伞沿有浅磨痕"


def _prop(name, description):
    return SimpleNamespace(name=name, description=description, kind="prop", image_url=None)


def test_p1_umbrella_lock_defaults_to_furled():
    line = comic._h3_prop_lock(_prop("深灰油纸伞", UMBRELLA))
    assert "By default it is furled" in line
    reminder = comic._h3_prop_reminder(_prop("深灰油纸伞", UMBRELLA))
    assert reminder.startswith("The dark gray oil-paper umbrella in this shot is the solid dark gray one defined above")
    assert "stays furled unless this shot explicitly describes it as open" in reminder


def test_p1_non_umbrella_prop_has_no_furled_note():
    line = comic._h3_prop_lock(_prop("墙上挂钟", "深褐色木框圆形挂钟，米白色钟面"))
    assert "furled" not in line


def test_p1_p2_extraction_rules_default_state_and_no_text():
    assert "静置时的默认状态" in rules.ASSET_EXTRACTION_RULES and "不写封面、纸面上的具体文字" in rules.ASSET_EXTRACTION_RULES
    assert "室内不撑伞" in rules.SHOT_CONTINUITY_RULES


def test_p3_platform_rule_extra_people_not_duplicates():
    assert "7. 信息库里没有的人物" in o.PLATFORM_RULES and "not a duplicate of" in o.PLATFORM_RULES


def test_p4_pictured_character_colour_follows_sheet():
    text = o.annotate_assets("- 林川：二十多岁男子\n- 樵夫：中年人", ["林川定妆图"], kind="character")
    pictured, plain = text.split("\n")
    assert "服装颜色以定妆图为准" in pictured and "不写颜色" in pictured
    assert plain.endswith("出场时必须写进英文稿）")
    assert "有定妆图的角色服装颜色以定妆图为准" in o.PLATFORM_RULES


def test_p8_voice_binding_uses_picture_number_and_keeps_unpictured_name():
    draft = ("Scene：@书店\nCharacters：@林川\n\nintegrated_multimodal_description:\n[Shot 1] @林川 says hi.\n"
             "overall_soundscape: rain")
    out = o.bind_pictures(draft, [("林川", "character", 2)])
    out = o.bind_voice_references(out, [("林川", "a"), ("老周", "b")])
    assert "Only <Picture 2> speaks using <Audio 1>" in out and "Only 林川 speaks" not in out
    assert "Only 老周 speaks using <Audio 2>" in out
    assert "<Audio 1> 是林川（<Picture 2>）的音色参考" in out.partition("\n")[0]


def test_official_scope_props_do_not_fall_back_to_whole_project():
    a = lambda i, kind: SimpleNamespace(id=i, kind=kind, name=i)
    assets = [a("c1", "character"), a("c2", "character"), a("s1", "scene"), a("p1", "prop"), a("p2", "prop")]
    pick = comic._official_scope_assets(assets, ["c1"])
    assert [x.id for x in pick("character")] == ["c1"]
    assert [x.id for x in pick("scene")] == ["s1"]  # 场景没有引用时仍退回全项目
    assert pick("prop") == []
    assert [x.id for x in comic._official_scope_assets(assets, ["p2"])("prop")] == ["p2"]


def test_official_rules_furl_umbrella_indoors_over_previous_end_state():
    r = o.PLATFORM_RULES
    assert "8. 雨具与帽子的常识状态" in r and "优先于第 3 条" in r and "人在室内不撑伞" in r
    assert "furled / closed" in r and "例外见第 8 条" in r


def test_subtitle_reinforced_only_when_dialogue():
    draft = ("Scene：@书店\nCharacters：@林川\n\nintegrated_multimodal_description:\nVertical.\n\n"
             "[Shot 1] @林川 says: <d>[Chinese]打烊了。</d> He stops.\n\n[Shot 2] Rain.\n\noverall_soundscape:\nRain.")
    out = o.bind_pictures(draft, [("林川", "character", 1)])
    shot1, shot2 = out.split("[Shot 1]", 1)[1].split("[Shot 2]", 1)
    assert o.SPOKEN_LINE_RULE in shot1 and o.SPOKEN_LINE_RULE not in shot2
    assert out.count("<d>") == out.count("</d>") == 1
    assert "<d>" not in shot2
    assert o.NO_SUBTITLE_TAIL in out and out.index(o.NO_SUBTITLE_TAIL) < out.index("overall_soundscape:")
    assert o.reinforce_no_subtitles(out) == out  # 不重复加
    silent = draft.replace("says: <d>[Chinese]打烊了。</d>", "nods.")
    assert o.SPOKEN_LINE_RULE not in o.bind_pictures(silent, [("林川", "character", 1)])


def test_subtitle_rules_follow_shots_and_repair_partial_coverage():
    for sep in ("\n", "\r\n\r\n"):
        draft = sep.join([
            "integrated_multimodal_description:",
            "[Shot 1] <d>[Chinese]行，成交！</d> " + o.SPOKEN_LINE_RULE,
            "[Shot 2] <d>[Chinese]数数吧。</d>",
            "[Shot 3] Hands only.",
            "overall_soundscape:",
            "Paper rustles.",
        ])
        out = o.reinforce_no_subtitles(draft)
        shots = o._shots(out)
        assert [shot.count(o.SPOKEN_LINE_RULE) for _, shot in shots] == [1, 1, 0]
        assert out.count(o.NO_SUBTITLE_TAIL) == 1
        assert out.endswith("overall_soundscape:" + sep + "Paper rustles.")
        assert o.reinforce_no_subtitles(out) == out


def test_official_rule_props_stay_in_hand():
    assert "9. 持物连续" in o.PLATFORM_RULES and "不得凭空消失" in o.PLATFORM_RULES



def test_c14_less_ai_look_rules():
    from app.services import h3_official as o
    from app.services.production_rules import H3_PROJECT_STYLE
    r = o.PLATFORM_RULES
    for key in ("10. 风格段不堆质感词", "11. 动作节奏", "12. 服装锁", "13. 强调物件用切镜", "14. 构图"):
        assert key in r
    assert "no outfit change" in r and "cut to a close-up insert" in r
    style = H3_PROJECT_STYLE["realistic"]
    assert "ARRI" not in style and "pores" not in style and "live-action" in style
