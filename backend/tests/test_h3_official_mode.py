"""官方 H3 模式：占位符填充、Picture 对照表、默认模式、只提醒不拦截、不叠加锁定句。"""

import asyncio
from types import SimpleNamespace

from app.services import h3_official as official


def _user(pictures, **kw):
    args = dict(characters="- 林川：靛蓝短褐", scenes="- 旧书店：木架", props="无", style="项目风格：电影级写实",
                card=official.card_text([(4, "林川：打烊了。"), (11, "△林川关门。")]),
                previous_end="无", previous_prompts="无", pictures=pictures,
                first_frame=False, last_frame=False, duration=15, ratio="16:9")
    args.update(kw)
    return official.build_user(**args)


def test_system_keeps_full_mother_prompt_and_fills_placeholders():
    for live in (True, False):
        system = official.official_system(live)
        assert "{{" not in system
        assert official.mother_prompt(live).split("## 输入信息")[0] in system  # 规则原文全量保留
        assert "_::~OUTPUT_START::~_" in system and "ShotFilm 平台适配" in system
    user = _user(["林川定妆图"])
    assert "镜头1（4秒）：林川：打烊了。" in user and "镜头2（11秒）" in user
    for name in ("角色信息", "场景信息", "物品信息", "风格信息", "输入文案", "上一镜结束状态", "前面分镜:2"):
        assert f"【{name}】" in user


def test_user_is_t2va_with_at_names_and_no_picture_table():
    user = _user(["林川定妆图", "旧书店场景图"], first_frame=True)
    assert "- @林川：" in user and "- @旧书店：" in user
    assert "T2VA" in user and "参考图对照表" not in user and "<Picture 1> =" not in user
    assert "接上一段真实尾帧" in user and "16:9" in user and "15 秒" in user
    assert official.h3_mode(0, True, False) == "I2VA" and official.h3_mode(0, False, False) == "T2VA"

def test_manual_opening_frame_is_authoritative_over_previous_framing():
    user = _user([], first_frame=True, manual_first_frame=True, last_frame=True,
                 previous_end="上一段停在林川的脸上", card="信封已拆开，手指按住信纸。")
    assert "按用户指定首帧的取景" in user
    assert "接上一段真实尾帧" not in user
    assert "信封已拆开" in user and "收在下一段的开场画面上" in user


def test_u24_defaults_to_official_and_fast_is_opt_in():
    assert official.prompt_mode(SimpleNamespace(config_json={})) == "official"
    assert official.prompt_mode(SimpleNamespace(config_json={}), u24=False) == "fast"
    fast = SimpleNamespace(config_json={"h3_prompt_mode": "fast"})
    assert official.prompt_mode(fast) == "fast"
    assert not official.is_official_prompt(fast, "subject_definitions:\nx")
    assert official.is_official_prompt(SimpleNamespace(config_json={}), "subject_definitions:\nx")
    assert not official.is_official_prompt(SimpleNamespace(config_json={}), "# 片段 01\n中文稿")


def test_checks_only_warn_and_output_is_cleaned():
    raw = "```\n_::~OUTPUT_START::~_\n项目\n_::~FIELD::~_\nScene：@书店\nCharacters：@林川\n" \
          "Scene Layout：Closed Cast Lock: Exactly one unique human being.\n\nintegrated_multimodal_description:\n" \
          "[Shot 1] @林川 says: <d>[Chinese]你好。</d>\n\noverall_soundscape:\nx\n_::~OUTPUT_END::~_\n```"
    text = official.clean_output(raw)
    assert text.startswith("Scene：@书店") and "_::~" not in text and "项目" not in text and "```" not in text
    assert official.check_output(text, lines=["你好。"], picture_count=0) == []
    warnings = official.check_output(text.replace("Closed Cast Lock", "x"), lines=["打烊了。"], picture_count=0)
    assert any("打烊了" in w for w in warnings) and any("Closed Cast Lock" in w for w in warnings)
    assert any("只应使用 @名称" in w for w in official.check_output(text + "\n<Picture 1>", picture_count=0))
    assert official.check_output("", lines=[], picture_count=0) == ["英文稿为空"]
    assert official.missing_dialogue(text, ["你好。"]) == []

def test_official_prompt_is_submitted_without_lock_sentences():
    from app.services.tasks.handlers import comic
    from app.services.video_prompt_profiles import H3

    english = "subject_definitions:\n<Picture 1> is 林川.\nsummary: x\nretention_analysis: x\n" \
              "detailed_description: x\noverall_soundscape: x\nnon_diegetic_music: N/A"
    clip = SimpleNamespace(id="c1", prompt=english, shots=[], duration_sec=15, base_settings={},
                           referenced_asset_ids=[], prompt_edited=False)
    project = SimpleNamespace(config_json={}, prod_style="realistic")
    prompt, _ = asyncio.run(comic._clip_video_prompt(None, clip, [], profile=H3, project=project))
    assert prompt == english
    for lock in (comic.H3_CLEAN_FRAME_RULE, comic.H3_NO_VISIBLE_TEXT_RULE, "Wardrobe lock", "Prop lock"):
        assert lock not in prompt
