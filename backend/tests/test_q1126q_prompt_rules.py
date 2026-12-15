"""11-26 用户拍板：英文稿平台规则方案 A（A1–A5）+ B1（每镜预算）+ D（美漫图像小说改分类）。

都是纯函数，不调模型、不连库。
"""

from __future__ import annotations

import re

from app.services import h3_official as o
from app.services import style_presets as sp


def _rule(n: int) -> str:
    """规则第 n 条的全文（到下一条编号为止）。"""
    m = re.search(rf"(?ms)^{n}\. .*?(?=^{n + 1}\. |\Z)", o.PLATFORM_RULES)
    assert m, n
    return m.group(0)


def test_rules_still_numbered_1_to_20():
    assert [int(n) for n in re.findall(r"(?m)^(\d+)\. ", o.PLATFORM_RULES)] == list(range(1, 24))  # 11-27 加了第 21 条（可写字表面留白）、第 22 条（比喻按尺度画）、第 23 条（相邻同人镜头换景别）


def test_a1_insert_written_inside_the_card_shot():
    r13 = _rule(13)
    assert "在分镜卡里对应的那个 [Shot N] 写 cut to a close-up insert" in r13
    assert "不为强调物件另加 [Shot N]，镜头数和切点按用户消息里的分镜卡不变" in r13
    assert "另起一个 [Shot N]" not in o.PLATFORM_RULES
    assert "按第 4 条不变" not in o.PLATFORM_RULES   # 第 4 条只讲时长画幅，不能拿来管镜头数


def test_a2_card_ending_on_insert_is_allowed():
    r19 = _rule(19)
    assert "分镜卡最后一镜本身就是物件或手部特写时，照卡片写这个特写" in r19
    assert "只要求最后 1 秒停稳" in r19 and "情绪落点放在前面最后一个能看见人脸的镜头" in r19
    assert "不停在单人大特写或只拍手、物件的插入特写上" in r19   # 一般情况的要求还在


def test_a3_cinematic_approach_name():
    r11 = _rule(11)
    assert "Cinematic approach（即上文的 Primary cinematic reference）只借光线" in r11
    assert "Primary cinematic reference 只借" not in o.PLATFORM_RULES
    assert "`Cinematic approach: `" in _rule(15)


def test_a4_body_actions_only_for_shots_with_people():
    r11 = _rule(11)
    assert "每个有人物的 [Shot N] 至少写 2 个" in r11 and "空镜、只拍物件或动物的镜头不算" in r11
    assert "每个 [Shot N] 至少写 2 个" not in o.PLATFORM_RULES


def test_a5_outfit_lock_merge_scope():
    r12 = _rule(12)
    assert "（同一个镜头里第一次出场的多个角色合成一句）" in r12
    assert "（多个角色合成一句）" not in o.PLATFORM_RULES


def test_b1_per_shot_budget():
    r6 = _rule(6)
    assert "每个 [Shot N] 平均约 700，6 镜及以上约 600" in r6
    assert "平均约 900" not in o.PLATFORM_RULES
    assert "7000 字符以内" in r6 and o.LENGTH_WARN == 7000   # 总上限不变
    # 6 镜按新预算：1500 + 600 + 6×600 + 400 = 6100，落在 7000 内
    assert 1500 + 600 + 6 * 600 + 400 <= o.LENGTH_WARN


def test_d_american_graphic_novel_is_2d_paint():
    p = sp.STYLE_PRESETS["american-graphic-novel"]
    assert p.category == "2D插画" and p.prod_style == "3d"
    assert sp.preset_medium("american-graphic-novel") == sp.MEDIUM_2D_PAINT       # 不是二维动画
    assert sp.style_medium_kind("american-graphic-novel", p.prompt) == sp.MEDIUM_2D_PAINT
    assert sp.style_medium_kind("", p.prompt) == sp.MEDIUM_2D_PAINT              # 只有正向词也一样
    assert sp.is_flat_2d_style("american-graphic-novel")


def test_d_other_presets_medium_unchanged():
    expect = {
        "cinematic-realism": sp.MEDIUM_LIVE,
        "modern-cel-anime": sp.MEDIUM_2D,
        "pixel-art": sp.MEDIUM_2D,
        "american-comic-animation": sp.MEDIUM_2D,
        "dark-thick-paint-illustration": sp.MEDIUM_2D,
        "dark-fantasy-illustration": sp.MEDIUM_2D_PAINT,
        "oriental-ink-fantasy": sp.MEDIUM_2D_PAINT,
        "high-quality-3d-animation": sp.MEDIUM_3D,
        "painterly-3d-series": sp.MEDIUM_3D,
        "anime-2d-on-3d": sp.MEDIUM_3D,
        "stop-motion-animation": sp.MEDIUM_PHYSICAL,
        "ue5-realistic-render": sp.MEDIUM_3D_REAL,
    }
    for key, medium in expect.items():
        assert sp.preset_medium(key) == medium, key
    counts: dict[str, int] = {}
    for key in sp.STYLE_PRESETS:
        m = sp.preset_medium(key)
        counts[m] = counts.get(m, 0) + 1
    assert counts == {sp.MEDIUM_LIVE: 41, sp.MEDIUM_2D: 33, sp.MEDIUM_2D_PAINT: 3,
                      sp.MEDIUM_PHYSICAL: 5, sp.MEDIUM_3D_REAL: 3, sp.MEDIUM_3D: 24}
    assert sp.STYLE_PRESETS["painterly-3d-series"].category == "3D动漫"
    assert sp.STYLE_PRESETS["dark-fantasy-illustration"].category == "风格实验室"
