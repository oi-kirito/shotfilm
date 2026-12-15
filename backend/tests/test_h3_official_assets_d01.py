from app.services import h3_official as o


def test_props_without_picture_marked():
    out = o.annotate_assets("- 红伞：油纸红伞，竹骨\n- 旧日记：深褐皮面", ["旧日记道具图"], kind="prop")
    assert "红伞：油纸红伞，竹骨" + o._NO_PIC in out
    assert out.endswith("深褐皮面")


def test_character_costume_note_and_build_user():
    user = o.build_user(characters="- 林川：靛蓝交领短褐", scenes="无", props="- 深灰伞：深灰布伞",
                        style="s", card="c", previous_end="", previous_prompts="", pictures=["林川定妆图"],
                        first_frame=False, last_frame=False, duration=15, ratio="16:9")
    # 11-24 P4：有定妆图的角色，服装颜色以定妆图为准
    assert "靛蓝交领短褐" + o._CHAR_NOTE_PICTURED in user
    unpictured = o.annotate_assets("- 樵夫：灰布短褂", [], kind="character")
    assert unpictured.endswith(o._CHAR_NOTE)
    assert "深灰布伞" + o._NO_PIC in user


def test_platform_rules_costume():
    assert "服装、道具颜色以【角色信息】和【物品信息】为准" in o.official_system(True)
