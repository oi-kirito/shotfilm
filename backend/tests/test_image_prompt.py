"""资产出图的三套固定模板（角色 / 场景 / 道具），服务端拼装。

对齐参考站 aimetis：请求体只发纯描述，模板在服务端拼。这里只测拼装形状，
不连库、不打上游。
"""

from app.services.image_prompt import (
    ASSET_IMAGE_RATIO,
    TEMPLATES,
    build_asset_image_prompt,
    strip_scene_people,
)
from app.services import storage
import pytest


def test_paper_prop_drops_requested_lettering_preserves_material():
    prompt = build_asset_image_prompt(
        "prop", "正红色硬卡纸，边角起翘。背面写着黑色楷体字：婚礼邀请。",
        name="红色请柬",
    )
    assert "正红色硬卡纸" in prompt
    assert "婚礼邀请" not in prompt
    assert "纸面与封面保持空白" in prompt


def test_scene_reserves_separately_designed_props():
    prompt = build_asset_image_prompt(
        "scene", "深夜的出租屋。墙面漏水。桌上摆着绿色旧收音机，天线歪斜。",
        prop_names=("旧收音机",),
    )
    assert "墙面漏水" in prompt
    assert "天线歪斜" not in prompt
    assert "不画旧收音机" in prompt


def _sections(text: str) -> dict[str, str]:
    out: dict[str, str] = {}
    for line in text.splitlines():
        if line.startswith("【") and "】" in line:
            head, _, body = line.partition("】")
            out[head + "】"] = body
    return out


def test_three_kinds_have_their_own_template():
    assert set(TEMPLATES) == {"character", "scene", "prop"}


def test_character_prompt_has_the_three_view_board():
    out = build_asset_image_prompt("character", "成年女性，气场强大的职业女性。五官精致，身穿职业套裙。")
    sec = _sections(out)
    assert sec["【主体】"] == "成年女性，气场强大的职业女性。"
    assert sec["【外观】"] == "五官精致，身穿职业套裙"
    # 三视图的硬要求必须原样在里面（这是模板存在的理由）
    assert "画面左侧约 30% 为正面头部特写" in sec["【构图】"]
    assert "正视、严格 90° 左侧视、后视" in sec["【构图】"]
    assert "不得裁切" in sec["【构图】"]
    assert "纯白背景" in sec["【约束】"]
    assert "无字幕/水印/UI/画面文字" in sec["【约束】"]


def test_scene_uses_space_wording_not_character_wording():
    out = build_asset_image_prompt("scene", "临街餐饮店铺的营业大堂，长方形单一连续空间。地面为浅色水磨石地砖。")
    sec = _sections(out)
    assert "【空间主体】" in sec and "【空间结构】" in sec
    assert "【主体】" not in sec
    assert "不做多角度拼贴" in sec["【光照与构图】"]
    # 场景参考图要的是「整个空间」的广角：用户报过「场景不应该广角吗」—— 出图成了
    # 纺织机大特写 / 一条窄走廊，视频模型照着锁场景就锁到物件上了。
    compose = sec["【光照与构图】"]
    assert "广角" in compose, compose
    assert "顶面" in compose, compose
    assert "禁止特写" in compose, compose
    assert "特写" in sec["【约束】"], sec["【约束】"]
    # 空镜约束：不要求连续文案，但「无人物 / 无人群」必须都在
    assert "无人物" in sec["【约束】"] and "无人群" in sec["【约束】"]


def test_scene_prompt_leads_with_the_empty_shot_rule():
    """场景是无人空镜：铁律要放在最前面，且负面清单里必须出现「人物」类词。

    实测只写一句「无人物」时模型仍会画人（描述里的「推车穿梭」会被画成人），
    所以这里锁死「开头铁律 + 约束段重申 + 负面词」三保险。
    """
    out = build_asset_image_prompt(
        "scene", "医院走廊，推车穿梭，空气中有消毒水味道。", negative="低质量" 
    )
    sec = _sections(out)
    assert "【空镜铁律】" in sec, out
    assert "无人空镜" in sec["【空镜铁律】"]
    assert "人物" in sec["【约束】"]


def test_prop_uses_its_own_structure_section():
    out = build_asset_image_prompt("prop", "餐饮店柜台用纸质账簿，长方形厚本。硬壳封面外覆深棕色仿皮质。")
    sec = _sections(out)
    assert "【结构与材质】" in sec
    assert "略俯视的三分之二侧主视角" in sec["【展示构图】"]
    assert "不得出现人物、人脸、手部或人体特写" in sec["【约束】"]


def test_prop_subject_carries_the_asset_name():
    """道具描述常常不含物件名（例：“手机”的描述只写了谁在用），主体段得补上名字。"""
    out = build_asset_image_prompt(
        "prop", "苏念所用，存有苏阳撞人逃逸视频，可外放。", name="手机"
    )
    assert _sections(out)["【主体】"] == "手机：苏念所用，存有苏阳撞人逃逸视频，可外放。"
    # 角色 / 场景的描述本身就写明主体，不加名字前缀
    char = build_asset_image_prompt("character", "成年女性。", name="苏念")
    assert _sections(char)["【主体】"] == "成年女性"


def test_prop_style_drops_face_and_rim_light_words():
    """「脸部设计」「戏剧化轮廓光」会把道具拉去画人像，且与道具模板的“无人物 / 无轮廓光”打架。"""
    style = "厚涂三维剧集动画风格，戏剧化轮廓光，富有表现力的棱角脸部设计，丰富的材质纹理"
    prop = _sections(build_asset_image_prompt("prop", "一只杯子。", style=style))["【风格】"]
    assert "脸部" not in prop
    assert "轮廓光" not in prop
    assert "厚涂三维剧集动画风格" in prop


def test_single_sentence_description_omits_the_detail_section():
    """描述只有一句 → 不出空的【外观】段。"""
    out = build_asset_image_prompt("character", "成年女性，气场强大的职业女性。")
    assert "【外观】" not in out
    assert "【主体】成年女性，气场强大的职业女性\n" in out


def test_style_goes_into_the_style_section():
    out = build_asset_image_prompt("character", "成年女性。", style="国漫风格，电影感构图")
    sec = _sections(out)
    assert sec["【风格】"].startswith("国漫风格")
    # 打光要求与风格无关，模板必须补上
    assert "均匀中性棚拍光" in sec["【风格】"]


def test_3d_style_gets_an_explicit_lock_before_the_template():
    out = build_asset_image_prompt(
        "scene",
        "普通老居民楼的客厅，靠墙摆沙发和电视机。",
        style="厚涂三维剧集动画风格，丰富的材质纹理",
    )
    sec = _sections(out)
    assert sec["【风格锁定】"].startswith("最终画面必须是三维动画剧照")
    assert "不是真人实拍照片" in sec["【风格锁定】"]
    assert out.index("【风格锁定】") < out.index("【光照与构图】")


def test_style_reference_is_explicitly_limited_to_visual_language():
    out = build_asset_image_prompt(
        "scene",
        "普通公寓书房。",
        style="厚涂三维剧集动画风格",
        style_reference=True,
    )
    anchor = _sections(out)["【画风锚点】"]
    assert "第 1 张参考图" in anchor
    assert "只用于对齐画风、笔触、材质与光影语言" in anchor
    assert "人物、服装、道具、构图和背景都不得照搬" in anchor


def test_style_reference_url_is_served_from_the_frontend_style_catalog():
    assert storage.style_reference_url("painterly-3d-series") == (
        "/comic-styles/painterly-3d-series.webp"
    )
    assert storage.style_reference_url("../painterly-3d-series") == ""
    path = storage.local_path("/comic-styles/painterly-3d-series.webp")
    assert path is not None and path.is_file()
    absolute_path = storage.local_path(
        "http://127.0.0.1:8100/comic-styles/painterly-3d-series.webp"
    )
    assert absolute_path == path
    assert storage.inline_image("/comic-styles/painterly-3d-series.webp").startswith(
        "data:image/"
    )


def test_style_is_trimmed_per_asset_kind():
    """参考站对同一份风格词按类别裁剪：设定板不留背景 / 构图，环境图不留人体 / 人物设计。"""
    style = (
        "现代赛璐璐日式动漫，干净利落的线稿，富有表现力的眼睛，"
        "电影化动漫背景，精致的主视觉构图"
    )
    char = _sections(build_asset_image_prompt("character", "成年女性。", style=style))["【风格】"]
    assert "电影化动漫背景" not in char
    assert "精致的主视觉构图" not in char
    assert "富有表现力的眼睛" in char

    scene = _sections(build_asset_image_prompt("scene", "一条街。", style=style))["【风格】"]
    assert "富有表现力的眼睛" not in scene
    assert "电影化动漫背景" in scene


def test_style_trim_never_empties_the_style():
    """整段都被裁掉时保留原文，不能把风格段清空。"""
    out = build_asset_image_prompt("character", "成年女性。", style="电影感构图")
    assert "电影感构图" in out


def test_muse_reference_sheets_do_not_inherit_scene_lighting():
    style = "电影写实古装悬疑，自然肤质，统一夜间书房灯光"
    for kind in ("character", "prop"):
        out = build_asset_image_prompt(
            kind, "主体描述", style=style, prompt_profile="muse"
        )
        assert "统一夜间书房灯光" not in out
        assert "电影写实古装悬疑" in out
        assert "中性棚拍光" in out
    scene = build_asset_image_prompt(
        "scene", "夜晚书房", style=style, prompt_profile="muse"
    )
    assert "统一夜间书房灯光" in scene


def test_negative_follows_the_project_style_not_a_hardcoded_list():
    """约束段末尾的负向词跟着项目风格走 —— 选了动漫风格时不能还写「避免动漫」。"""
    out = build_asset_image_prompt(
        "character", "成年女性。", style="日漫", negative="照片写实，三维渲染"
    )
    cons = _sections(out)["【约束】"]
    assert "避免照片写实，三维渲染。" in cons
    assert "避免动漫" not in cons

    # 项目没配负向词时退回兜底清单，不至于一条负向都没有
    fallback = _sections(build_asset_image_prompt("character", "成年女性。"))["【约束】"]
    assert "避免卡通，动漫" in fallback


def test_empty_description_returns_empty_string():
    """描述是空的 → 返回空串，由调用方决定退回什么（comic.asset_image_params）。"""
    assert build_asset_image_prompt("character", "") == ""
    assert build_asset_image_prompt("character", "   ") == ""


def test_unknown_kind_falls_back_to_prop_template():
    out = build_asset_image_prompt("mystery", "一个东西。")
    assert "【主体】" in out and "【展示构图】" in out


def test_all_three_use_the_same_ratio():
    """参考站三套模板都是 16:9（成品 2048×1152）。"""
    assert ASSET_IMAGE_RATIO == "16:9"


# 场景必须空镜：描述里带人的从句要整段删掉 —— 只写「不得出现人物」不够，模型会照着
# 描述把人画出来（用户报「不对还是有人」，描述里写着「周围聚集着静止的人群剪影」）。
def test_scene_description_drops_people_clauses():
    text = (
        "开阔的圆形石板广场，中央用黄色绳索围出一块正方形区域，"
        "周围聚集着静止的人群剪影，背景是白色圆柱楼的外壁，天空呈现淡蓝色"
    )
    head = build_asset_image_prompt("scene", text).splitlines()[0]
    assert head.startswith("【空间主体】")
    assert "人群" not in head and "剪影" not in head
    assert "石板广场" in head and "外壁" in head and "淡蓝色" in head


def test_strip_scene_people_keeps_original_when_all_clauses_have_people():
    text = "人群聚集的广场，观众站满台阶"
    assert strip_scene_people(text) == text   # 删干净了反而没得画，保留原文


def test_scene_description_drops_clauses_with_character_names():
    # 实测线上场景描述写的是剧情：「陈磊和李雪在楼顶训练」「陈小满昏迷在病床上」。
    # 名字不在通用词表里，光靠词表挡不住，出图里就是那几个角色站在场景里。
    names = ("陈磊", "李雪", "陈小满")
    assert (
        strip_scene_people(
            "烂尾楼顶，陈磊和李雪在楼顶训练，背景可见高维具象化的天空", names
        )
        == "烂尾楼顶，背景可见高维具象化的天空"
    )
    assert (
        strip_scene_people("医院急诊室，陈小满昏迷在病床上，生命体征正常", names)
        == "医院急诊室，生命体征正常"
    )


def test_scene_description_drops_common_people_words_without_names():
    # 「秃顶老板站在门口」——老板不在角色名里，得靠通用词表挡
    assert (
        strip_scene_people("城南老街，秃顶老板站在面馆门口，橘猫趴在门口", ("陈磊",))
        == "城南老街，橘猫趴在门口"
    )


def test_character_description_keeps_people():
    head = build_asset_image_prompt("character", "一个少年，站在人群中").splitlines()[0]
    assert "少年" in head   # 角色本来就要画人，不能跟着场景一起删


@pytest.mark.parametrize("kind", ["character", "scene", "prop"])
@pytest.mark.parametrize("style,forbidden", [
    ("日漫赛璐璐风格", ("卡通", "动漫")),
    ("国漫三维动画风格", ("卡通", "动漫", "三维渲染感")),
])
def test_default_negatives_do_not_reject_the_selected_animation_style(kind, style, forbidden):
    out = build_asset_image_prompt(kind, "主体描述。", style=style)
    constraints = _sections(out)["【约束】"]
    for word in forbidden:
        assert word not in constraints


def test_character_template_does_not_add_unrelated_aging_or_skin_requirements():
    out = build_asset_image_prompt("character", "六岁女孩，圆脸。", style="日漫赛璐璐风格")
    rules = _sections(out)["【角色还原】"]
    assert "必须" in rules
    assert "皱纹" not in rules
    assert "中老年" not in rules
    assert "禁止皮肤光滑" not in rules


def test_generic_character_sheet_locks_identity_and_distinct_viewpoints():
    out = build_asset_image_prompt(
        "character", "二十岁女子，黑色短发，戴黑框眼镜，灰色连帽卫衣。", style="电影照片写实"
    )
    identity = _sections(out)["【角色一致性】"]
    assert "不是四个人" in identity
    for feature in ("性别", "脸型", "发型", "眼镜", "服装", "鞋履"):
        assert feature in identity
    compose = _sections(out)["【构图】"]
    assert "侧视只显示一侧轮廓" in compose
    assert "后视背对镜头" in compose
    assert "不得用三个正面人物替代" in compose
