"""打磨12：官方英文稿第二轮——日漫赛璐璐放行、二维运镜、不说话的人不写张嘴、末镜收势、人数锁、提醒去误报。零调用，纯函数。"""

from app.services import h3_official as o
from app.services import style_presets as sp


def _draft(shots, *, cast="Exactly two unique human beings exist in the entire video: @A and @B.",
           characters="@A, @B", arc=True):
    head = (f"Scene：@S\nCharacters：{characters}\nObjects：@橘子, @信\nStyle：x.\nDuration：15 seconds\nH3 Mode：T2VA\n"
            f"Scene Layout：Closed Cast Lock: {cast}\n\nintegrated_multimodal_description:\n16:9."
            + (" Emotional arc: worry → relief." if arc else "") + "\n\n")
    body = "\n\n".join(f"[Shot {i}] {text}" for i, text in enumerate(shots, 1))
    return head + body + "\n\noverall_soundscape:\nRain.\n\nnon_diegetic_music:\nNone."


S1 = "Exactly two people are visible: @A and @B. A slow Truck Left from a wide shot to a medium two-shot; @A's brow knits."
S2 = "At 00:05.000, exactly one person is visible: @A, hands only. Static Shot insert: fingers hesitate, then press the fold."
S3 = ("At 00:10.000, exactly two people are visible: @A and @B. A slow Push In from a medium two-shot to a closer two-shot "
      "settles one second before the end; @B smiles shyly and @A's shoulders drop.")
GOOD = _draft([S1, S2, S3])


def test_rules_second_round_keywords():
    r = o.PLATFORM_RULES
    assert "名单里的数字等于冒号后列出的人数" in r and "hands only" in r
    assert "off-screen dialogue source" in r and "不受短写限制" in r
    assert "两个及以上的同类可数物品" in r and "不必每镜写 exactly one" in r
    assert "as if to speak" in r and "还可能配出人声" in r and "闭嘴微笑可以写" in r
    assert "表情写法跟着媒介走" in r and "定格、黏土写人偶做得出的整块变化" in r
    assert "停稳后的画面就是下一段的开场帧" in r and "不停在单人大特写或只拍手、物件的插入特写上" in r
    assert "multiplane parallax" in r and "二维画面不用 Arc Shot" in r
    assert "每段最后 1 秒的收势见第 19 条" in r
    # 上一轮的关键字都还在
    for key in ("结束前至少 1 秒停稳", "不写手持晃动", "Emotional arc:", "台词本身仍逐字照抄", "20. 【前面分镜】"):
        assert key in r


def test_anime_cel_lock_allows_cel_animation_but_not_cel_shaded():
    plain = o.official_system(False, flat_2d=True)
    anime = o.official_system(False, flat_2d=True, anime_cel=True)
    head = anime.split("\n## ", 1)[0]
    assert anime.startswith(o.FLAT_2D_STYLE_LOCK.split("\n", 1)[0])
    assert "2D cel animation" in head and "`cel-shaded` 是三维卡通渲染的说法" in head and "日漫画法" in head
    assert "2D cel animation" not in plain.split("\n## ", 1)[0]
    assert o.ANIME_CEL_BASE in head
    # 只在二维时生效；写实 / 3D 不受影响；同参数结果相同（前缀缓存）
    assert o.official_system(True, flat_2d=True, anime_cel=True) == o.official_system(True)
    assert o.official_system(False, anime_cel=True) == o.official_system(False)
    assert anime == o.official_system(False, flat_2d=True, anime_cel=True)
    assert anime.endswith(o.PLATFORM_RULES) and "{{" not in anime
    assert "不写环绕、Arc Shot" in plain.split("\n## ", 1)[0]


def test_is_anime_cel_scope():
    for key in ("modern-cel-anime", "warm-hand-drawn-anime", "retro-urban-anime", "stylish-action-anime",
                "chinese-anime", "high-quality-2d-action-anime"):
        assert o.is_anime_cel(key, ""), key
    for key in ("pixel-art", "black-white-ink", "oriental-ink-fantasy", "stop-motion-animation", "cinematic-realism"):
        assert not o.is_anime_cel(key, ""), key
    assert o.is_anime_cel("", "日漫风格，清新") and o.is_anime_cel("", "赛璐璐质感的校园动画")
    assert not o.is_anime_cel("", "不要日漫感，写实三维") and not o.is_anime_cel("", "3D anime render")
    assert not o.is_anime_cel("", "国漫风格，电影感构图") and not o.is_anime_cel("", "")


def test_good_draft_quiet():
    assert o.quality_hints(GOOD) == []
    assert o.check_output(GOOD, picture_count=0) == []


def test_camera_detection_lowercase_and_static_then_move():
    d = _draft([S1.replace("A slow Truck Left", "the camera trucks left"),
                S2, S3.replace("A slow Push In", "Static Shot at first, then a slow Push In")])
    assert not any("Static Shot 占" in h or "有运镜的镜头只有" in h for h in o.quality_hints(d))


def test_tear_beam_warmth_are_not_emotion():
    flat = "At 00:05.000, exactly one person is visible: @A, hands only. Static Shot insert: the tear in the bag opens under a beam of warm light."
    hints = o.quality_hints(_draft([S1, flat, S3]))
    assert any("没写看得见的表情" in h and "Shot 2" in h for h in hints)
    hand = "At 00:05.000, exactly one person is visible: @A, hands only. Static Shot insert: the fingers freeze, then give one defeated tap."
    assert not any("没写看得见的表情" in h for h in o.quality_hints(_draft([S1, hand, S3])))


def test_empty_and_non_human_shots_need_no_face():
    empty = "At 00:05.000, Zero people are visible in this shot. Static Shot insert of the letter on the table."
    insects = "At 00:05.000, exactly one authorized character group is visible: the insect swarm. Static Shot."
    for mid in (empty, insects):
        assert not any("没写看得见的表情" in h for h in o.quality_hints(_draft([S1, mid, S3])))
    all_empty = _draft([empty.replace("At 00:05.000, ", "")] * 3, cast="Exactly zero unique human beings exist.",
                       characters="N/A", arc=False)
    assert not any("Emotional arc" in h for h in o.quality_hints(all_empty))


def test_counted_only_two_or_more_and_not_people():
    single = _draft([S1 + " Exactly one @信 lies on the bench.", S2 + " The @信 stays put.", S3])
    assert not any("@信 在" in h for h in o.quality_hints(single))
    many = _draft([S1 + " Exactly three @橘子 sit on the bench.", S2 + " The @橘子 roll.", S3])
    assert any(h.startswith("@橘子 在 Shot 2 没写数量") for h in o.quality_hints(many))
    people = _draft([S1.replace("Exactly two people are visible", "Exactly two @A") , S2, S3])
    assert not any("@A 在" in h for h in o.quality_hints(people))


def test_cast_lock_contradictions():
    over = _draft([S1.replace("Exactly two people", "Exactly three people"), S2, S3])
    assert any("超过 Closed Cast Lock 总人数：Shot 1" in h for h in o.quality_hints(over))
    crowded = _draft([S1.replace("@A and @B.", "@A, @B and @C."), S2, S3])
    assert any("名字比写的人数多：Shot 1" in h for h in o.quality_hints(crowded))
    fewer = _draft([S1, S2, S3], characters="@A")
    assert any("Characters 只列了 1 个" in h for h in o.quality_hints(fewer))
    # 非人角色（动物、影子）多列在 Characters 里不算错
    assert o.quality_hints(_draft([S1, S2, S3], characters="@A, @B, @小猫")) == []
    # 1 镜短稿也查矛盾，但不查缺名单
    short = _draft([S1.replace("Exactly two people", "Exactly three people")])
    assert any("超过" in h for h in o.quality_hints(short))
    assert o.quality_hints(_draft(["@A sits; his brow knits."])) == []


def test_missing_headcount_and_offscreen_speaker():
    no_count = _draft([S1, "At 00:05.000, Static Shot insert of @A's hands; fingers hesitate.", S3])
    assert any("没写本镜人数名单" in h and "Shot 2" in h for h in o.quality_hints(no_count))
    speaker = ("At 00:05.000, exactly one person is visible: @B. Static Shot. @A (S1) continues as the off-screen "
               "dialogue source and says: <d>[Chinese]回家吧。</d> while @B's eyes soften and she nods slowly.")
    assert not any("画外人物写得太长" in h for h in o.quality_hints(_draft([S1, speaker, S3])))


def test_fake_speech_only_in_silent_shots():
    silent = S3.replace("@B smiles shyly", "@B takes a breath as if to speak, her lips parting and closing")
    assert any("张嘴 / 欲言又止" in h and "Shot 3" in h for h in o.quality_hints(_draft([S1, S2, silent])))
    talking = silent + " @A (S1) says: <d>[Chinese]走吧。</d>"
    assert not any("张嘴" in h for h in o.quality_hints(_draft([S1, S2, talking])))
    assert not any("张嘴" in h for h in o.quality_hints(_draft([S1, S2, S3.replace("smiles shyly", "lips part in surprise")])))


def test_last_shot_insert_and_unsettled_move():
    ins = "At 00:10.000, exactly one person is visible: @A, hands only. Cut to a close-up insert of the letter; fingers tremble."
    assert any("最后一个镜头（Shot 3）是插入特写" in h for h in o.quality_hints(_draft([S1, S3, ins])))
    drift = ("At 00:10.000, exactly two people are visible: @A and @B. A slow Pan Right across the room while @B smiles "
             "shyly and @A's shoulders drop.")
    assert any("没写结束前停稳" in h for h in o.quality_hints(_draft([S1, S2, drift])))
    assert not any("停稳" in h for h in o.quality_hints(_draft([S1, S2, drift.replace("across the room", "across the room and settles")])))


def test_length_warning_names_system_sentences():
    text = GOOD.replace("16:9.", "16:9. " + "word " * 1500 + o.CAST_SHEET_RULE + " " + o.NO_SUBTITLE_TAIL)
    w = [h for h in o.check_output(text, picture_count=0) if "超过 7000" in h]
    assert w and "未截断" in w[0] and "系统补的固定说明约" in w[0]
    assert o._system_added_chars(o.CAST_SHEET_RULE) == len(o.CAST_SHEET_RULE)


def test_is_flat_2d_custom_styles():
    # 预设和 style_presets.is_flat_2d_style 完全一致
    for key, preset in sp.STYLE_PRESETS.items():
        assert o.is_flat_2d(key, preset.prompt) == sp.is_flat_2d_style(key, preset.prompt), key
    for text in ("日漫风格，清新", "水彩插画风", "二次元动画", "赛博朋克动漫"):
        assert o.is_flat_2d("", text), text
    for text in ("动漫风格，三渲二", "国漫风格，电影感构图，干净线条，鲜明色彩，高质量", "厚涂", "真人电影",
                 "皮克斯风格3D动画", "不要二维，三维卡通", ""):
        assert not o.is_flat_2d("", text), text
    # 3D 预设即使提示词写了赛璐璐也不算二维赛璐璐
    assert not any(o.is_anime_cel(k, "") for k in sp.STYLE_PRESETS if sp.preset_medium(k) not in ("2d", "2d_paint"))
