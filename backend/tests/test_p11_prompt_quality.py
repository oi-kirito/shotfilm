"""11-25 打磨11：官方 H3 英文稿质量（情绪、运镜、篇幅、画外人物、可数物、前面分镜节选）。零调用，纯函数。"""

from app.services import h3_official as o


def _draft(shots, *, arc=True, intro_extra=""):
    head = ("Scene：@候车亭\nCharacters：@老人, @女孩\nObjects：@橘子\nStyle：Stop-motion animation.\n"
            "Duration：15 seconds\nH3 Mode：T2VA\n"
            "Scene Layout：Closed Cast Lock: Exactly two unique human beings exist in the entire video: @老人 and @女孩.\n\n"
            "integrated_multimodal_description:\n16:9. Exactly three @橘子 rest on the bench."
            + (" Emotional arc: worried glance → surprised relief → shy warmth." if arc else "") + intro_extra + "\n\n")
    body = "\n\n".join(f"[Shot {i}] {text}" for i, text in enumerate(shots, 1))
    return head + body + "\n\noverall_soundscape:\nRain.\n\nnon_diegetic_music:\nNone."


GOOD = _draft([
    "Exactly two people are visible: @老人 and @女孩. A slow Truck Left from a wide two-shot to a medium shot follows "
    "@老人 as he sits; his brow furrows with worry. Exactly three @橘子 stay on the seat.",
    "At 00:04.000, exactly one person is visible: @女孩. Cut to a close-up insert, Static Shot, of her hands: her fingers "
    "hesitate, then press the scarf gently. @老人 remains off-screen in place.",
    "At 00:08.000, exactly two people are visible: @老人 and @女孩. A slow Push In from a medium two-shot to a medium "
    "close-up of her face; a small shy smile spreads and her shoulders drop. Exactly two @橘子 remain in the scarf.",
])


def test_rules_priority_budget_and_offscreen():
    r = o.PLATFORM_RULES
    assert r.startswith("## ShotFilm 平台适配（本节各条与上文母提示词冲突时以本节为准")
    assert "不超过20000个字符" in r and "每个 [Shot N] 平均约 700，6 镜及以上约 600" in r
    assert "@B remains off-screen in place." in r and "不写画外人物的手、脚、视线和表情" in r
    assert "全段只写一次" in r and "Exactly two people are visible: @A and @B." in r
    assert "remains seated at the entrance end" in r and "both feet planted" in r


def test_rules_emotion_and_camera_are_concrete():
    r = o.PLATFORM_RULES
    assert "Emotional arc:" in r and "看得见的表情不算上文禁止的「心理结论」" in r
    assert "脸部可见的人物至少写一处脸部反应" in r and "画外人物不写表情" in r
    assert "「构图稳定」" in r and "写清起止构图和速度" in r and "插入特写不要硬加运镜" in r
    assert "结束前至少 1 秒停稳" in r and "不写手持晃动" in r
    assert "台词本身仍逐字照抄" in r and "不把旁白写成角色说的话" in r
    assert "@名称 不能省成代词" in r
    assert "one of the three" in r and "滚落、散开时写清每个落点" in r
    assert "20. 【前面分镜】只用来接人物物品状态" in r


def test_rule_10_no_live_action_for_animated_projects():
    r = o.PLATFORM_RULES
    assert "3D、定格、2D 等项目照上文「风格锁定」给的媒介写法，不改成实拍" in r
    # 手持呼吸感只留给实拍
    assert "不要全程三脚架定死" not in r


def test_system_heads_unchanged_and_cacheable():
    medium = "Stop-motion animation with handcrafted physical puppets"
    cases = {
        "live": o.official_system(True),
        "3d": o.official_system(False),
        "flat": o.official_system(False, flat_2d=True),
        "preset": o.official_system(False, medium_3d=medium),
    }
    assert cases["live"].startswith("## 风格锁定（真人仿真版")
    assert cases["3d"].startswith("## 风格锁定（3D动漫版")
    assert cases["flat"].startswith(o.FLAT_2D_STYLE_LOCK.split("\n", 1)[0])
    assert cases["preset"].startswith("## 风格锁定（按项目风格预设") and medium in cases["preset"]
    for system in cases.values():
        assert system.endswith(o.PLATFORM_RULES) and system.count("## ShotFilm 平台适配") == 1
        assert "{{" not in system
    # 写实、2D 不受 3D 预设影响；同参数两次结果相同（各段 system 相同，可命中前缀缓存）
    assert o.official_system(True, medium_3d=medium) == cases["live"]
    assert o.official_system(False, flat_2d=True, medium_3d=medium) == cases["flat"]
    assert o.official_system(False, medium_3d=medium) == cases["preset"]
    assert "3D anime CG animation" not in cases["live"].split("\n## ", 1)[0]


def test_quality_hints_good_draft_is_quiet():
    assert o.quality_hints(GOOD) == []
    assert o.check_output(GOOD, picture_count=0) == []


def test_quality_hints_flags_static_flat_and_missing_arc():
    bad = _draft([
        "Exactly two people are visible: @老人 and @女孩. Static Shot. @老人 sits down on the bench.",
        "At 00:04.000, exactly two people are visible: @老人 and @女孩. Static Shot. He looks at the bench.",
        "At 00:08.000, exactly two people are visible: @老人 and @女孩. Static Shot. She sits down.",
        "At 00:12.000, exactly two people are visible: @老人 and @女孩. A slow Push In. She looks at the bench.",
    ], arc=False)
    hints = o.quality_hints(bad)
    assert any("Static Shot 占 3/4" in h for h in hints)
    assert any("没写看得见的表情" in h and "Shot 1" in h and "Shot 4" in h for h in hints)
    assert any("Emotional arc" in h for h in hints)
    assert any("有运镜的镜头只有 1/4" in h for h in hints)
    # 只提醒，不截断不抛错
    assert o.check_output(bad, picture_count=0)[-len(hints):] == hints


def test_quality_hints_skip_short_and_old_formats():
    short = _draft(["Exactly one person is visible: @老人. Static Shot. He sits."], arc=False)
    assert o.quality_hints(short) == []
    assert o.quality_hints("subject_definitions:\nx\ndetailed_description:\n[Shot 1] a\n[Shot 2] b\n[Shot 3] c") == []
    assert o.quality_hints("") == []


def test_countable_object_needs_number_when_visible():
    draft = _draft([
        GOOD.split("[Shot 1] ", 1)[1].split("\n\n", 1)[0],
        "At 00:04.000, exactly one person is visible: @女孩. Static Shot insert: her fingers hesitate over the scarf "
        "where the @橘子 lie.",
        "At 00:08.000, exactly two people are visible: @老人 and @女孩. A slow Push In from a medium two-shot to a "
        "close-up; she smiles shyly while two @橘子 sit in the scarf.",
    ])
    hints = o.quality_hints(draft)
    assert any(h.startswith("@橘子 在 Shot 2 没写数量") for h in hints)
    assert not any("Shot 3 没写数量" in h for h in hints)
    # 提交后 @名称 已换成 <Picture N> 也能查
    bound = draft.replace("@橘子", "<Picture 3>")
    assert any(h.startswith("<Picture 3> 在 Shot 2") for h in o.quality_hints(bound))


def test_abstract_words_and_physical_touching():
    ok = GOOD.replace("as he sits;", "as he sits, his foot touching down;")
    assert not any("抽象情绪词" in h for h in o.quality_hints(ok))
    bad = GOOD.replace("as he sits;", "as he sits in a heartwarming moment;")
    assert any("抽象情绪词" in h for h in o.quality_hints(bad))


def test_long_offscreen_and_repeated_outfit_lock():
    long_off = GOOD.replace(
        "@老人 remains off-screen in place.",
        "@老人 remains off-screen, seated at the entrance-side end of the bench, facing the open floor with both feet "
        "planted and his empty hands resting beside his knees.")
    assert any("画外人物写得太长：Shot 2" in h for h in o.quality_hints(long_off))
    twice = GOOD.replace("Exactly three @橘子 stay", "Both wear the same outfits, no outfit change. Exactly three @橘子 stay")
    twice = twice.replace("Exactly two @橘子 remain", "Same outfits, no outfit change. Exactly two @橘子 remain")
    assert any("服装锁写了 2 次" in h for h in o.quality_hints(twice))


def test_condense_previous_keeps_style_and_last_shot():
    prev = "（片段 01）\n" + GOOD + "\n\n（片段 02）\n" + GOOD.replace("Stop-motion animation.", "Stop-motion v2.")
    out = o.condense_previous(prev)
    assert out.startswith(o.PREVIOUS_NOTE)
    assert "（片段 01 节选）" in out and "（片段 02 节选）" in out
    assert "Style：Stop-motion v2." in out and out.count("[Shot 3]") == 2 and "[Shot 1]" not in out
    assert "Scene Layout" not in out and "overall_soundscape" not in out
    assert len(out) < len(prev)
    assert o.condense_previous("无") == "无" and o.condense_previous("") == ""
    old = "（片段 01）\nsubject_definitions:\nx"
    assert o.condense_previous(old) == old  # 老格式原样


def test_build_user_condenses_previous_by_default():
    args = dict(characters="- 老人：灰呢外套", scenes="- 候车亭：木长凳", props="- 橘子：三个", style="项目风格：定格",
                card=o.card_text([(5, "△老人坐下。")]), previous_end="老人坐在长凳左端",
                previous_prompts="（片段 01）\n" + GOOD, pictures=["老人定妆图"],
                first_frame=True, last_frame=False, duration=15, ratio="16:9")
    user = o.build_user(**args)
    section = user.split("【前面分镜:2】", 1)[1].split("【平台适配（本片段）】", 1)[0]
    assert o.PREVIOUS_NOTE in section and "[Shot 3]" in section and "[Shot 1]" not in section
    raw = o.build_user(**args, condense_previous_prompts=False)
    assert "[Shot 1]" in raw.split("【前面分镜:2】", 1)[1]
