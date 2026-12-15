from app.services import h3_official as o


def test_length_rule_keeps_structure():
    r = o.PLATFORM_RULES
    assert "6. 篇幅" in r and "7000" in r and "Closed Cast Lock" in r
    assert "不删字段" in r and "不删台词" in r and "颜色" in r
    assert o.LENGTH_WARN == 7000

def test_length_warning_not_truncate():
    text = "subject_definitions:\nx\ndetailed_description:\n" + "a" * 7100
    w = o.check_output(text, picture_count=1)
    assert any("未截断" in x for x in w)
    assert o.clean_output(text) == text


def test_annotate_exact_name_match():
    pics = ["林川定妆图", "茶馆场景图", "用户附加参考图"]
    props = "- 林：短名物品\n- 茶馆：x"
    out = o.annotate_assets(props, pics, kind="prop").split("\n")
    assert out[0].endswith(o._NO_PIC)      # 「林」不再被「林川定妆图」误判为有图
    assert not out[1].endswith(o._NO_PIC)  # 有场景图（kind 不同也按名字+后缀匹配）
    scenes = o.annotate_assets("- 茶馆：木桌", pics, kind="scene")
    assert o._NO_PIC not in scenes


def test_annotate_truncated_labels_mark_no_pic():
    # comic 里 labels 已按 limit 截断，被截掉的素材应标「无参考图」
    out = o.annotate_assets("- 玉佩：青色", ["林川定妆图"], kind="prop")
    assert out.endswith(o._NO_PIC)


def test_characters_always_get_costume_note():
    out = o.annotate_assets("- 林川：暗青灰短褐", [], kind="character")
    assert out.endswith(o._CHAR_NOTE) and o._NO_PIC not in out
