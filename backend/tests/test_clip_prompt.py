"""片段提示词：时间码由代码算，markdown 由代码渲染。

对齐参考站 aimetis（`docs/参考站-aimetis-全量抓取.md` §4）：
一个片段一份文档 = markdown（喂模型）+ shots[]（喂前端），两者同一份内容。
模型只出结构化镜头，时间与排版都归代码 —— 这里锁死这两件事。
"""

from app.services.clip_prompt import (
    CLIP_SYSTEM,
    EXECUTION_CONSTRAINTS,
    FIXED_CAMERA,
    align_scene_time,
    assign_timings,
    collect_asset_refs,
    ensure_asset_references,
    first_scene_label,
    normalize_camera_movement,
    normalize_relationships,
    normalize_shot_size,
    render_clip_markdown,
    sanitize_screen_text,
    strip_asset_refs,
    strip_marks,
    strip_screen_text,
)


# ------------------------------------------------------------------ 时间码
def test_clip_system_requires_an_output_review():
    assert "## 输出前自检" in CLIP_SYSTEM
    for item in (
        "时间安排",
        "动作细节",
        "运镜",
        "连戏",
        "因果连贯",
        "方向与轴线",
        "真实与分寸",
        "情绪连续",
        "叙事忠实",
        "画面合理",
        "资产与台词",
        "完整性",
    ):
        assert item in CLIP_SYSTEM


def test_timings_come_from_the_shot_durations_not_the_model():
    shots = [{"shot_size": "中景"}, {"shot_size": "近景"}]
    out = assign_timings(shots, [3.5, 2.0])
    assert [(s["shot_number"], s["start_sec"], s["end_sec"]) for s in out] == [
        (1, 0.0, 3.5),
        (2, 3.5, 5.5),
    ]


def test_first_line_leaves_room_for_opening_and_reaction():
    shots = [{"speech": [{"speaker": "李巨基", "text": "你好，我可以用我钓的鱼换一顿饭吃吗？"}]}]
    out = assign_timings(shots, [3.5])
    line = out[0]["speech"][0]
    assert line["start_sec"] == 0.3
    assert line["end_sec"] == 3.2


def test_two_lines_share_the_shot_window_by_length():
    shots = [{"speech": [{"speaker": "甲", "text": "短"}, {"speaker": "乙", "text": "很长很长很长很长"}]}]
    out = assign_timings(shots, [5.0])
    a, b = out[0]["speech"]
    assert a["start_sec"] == 0.3
    assert b["start_sec"] == a["end_sec"] + 0.2
    assert b["end_sec"] <= 4.7
    assert (b["end_sec"] - b["start_sec"]) > (a["end_sec"] - a["start_sec"])


def test_shot_without_speech_keeps_its_window():
    out = assign_timings([{"speech": []}], [4.0])
    assert out[0]["speech"] == []
    assert (out[0]["start_sec"], out[0]["end_sec"]) == (0.0, 4.0)


def test_string_speech_items_are_repaired_before_timing():
    out = assign_timings([{"speech": ["夜色渐深。"]}], [3.0])

    assert out[0]["speech"] == [
        {"text": "夜色渐深。", "start_sec": 0.3, "end_sec": 1.41}
    ]


def test_string_speech_items_do_not_break_markdown_render():
    md = render_clip_markdown(
        index=1,
        shots=[
            _shot(
                speech=[
                    {
                        "speaker": "李巨基",
                        "text": "你好。",
                        "start_sec": 0.3,
                        "end_sec": 3.5,
                    },
                    "这一句是模型漏掉对象包装的台词。",
                ]
            )
        ],
    )

    assert "这一句是模型漏掉对象包装的台词。" in md


# ------------------------------------------------------------------ markdown
def _shot(**kw) -> dict:
    base = dict(
        shot_number=1,
        start_sec=0.0,
        end_sec=3.5,
        shot_size="中景",
        composition="9:16竖画幅，李巨基位于画面中央偏下",
        camera_movement="固定镜头，轻微手持呼吸感",
        spatial_blocking="李巨基站在大堂中央",
        scene_name="渔王餐歌大堂",
        scene_time="日",
        scene_continuity="李巨基站在大堂中央偏柜台一侧",
        visual_content="李巨基右手提着钓箱",
        performance_flow=["李巨基站定", "目光望向柜台方向"],
        character_states=[{"character_name": "李巨基", "state": "神情诚恳"}],
        speech=[
            {
                "speaker": "李巨基",
                "text": "你好，我可以用我钓的鱼换一顿饭吃吗？",
                "delivery": "语气诚恳",
                "speech_type": "dialogue",
                "start_sec": 0.3,
                "end_sec": 3.5,
            }
        ],
        sound_environment=["餐厅大堂室内环境底噪"],
    )
    base.update(kw)
    return base


def test_markdown_has_the_three_document_parts():
    md = render_clip_markdown(
        index=1,
        shots=[_shot()],
        episode_index=1,
        episode_title="钓鱼换饭",
        scene_label="渔王餐歌大堂",
    )
    assert md.startswith("# 分镜描述")
    assert "## 分镜1｜总时长：3.50秒｜镜头1至镜头1" in md
    assert "来源：第1集｜钓鱼换饭｜渔王餐歌大堂" in md
    assert "### 【分镜时间轴】" in md
    assert "#### 镜头1｜0.00-3.50秒" in md
    assert "### 【执行约束】" in md
    for line in ("##### 场景", "##### 镜头", "##### 角色状态", "##### 画面", "##### 台词", "##### 声音"):
        assert line in md, line


def test_all_seven_constraints_are_verbatim():
    md = render_clip_markdown(index=1, shots=[_shot()])
    # 7 条原有约束 + 1 条「招牌等物件上不得出现可读文字」（用户报画面里被烧字）
    # 7 条原有约束 + 「招牌等物件上不得出现可读文字」（被烧字）+ 「分镜没写人就不许画人」
    # （背景自己长人影）—— 后两条是我们加的
    assert len(EXECUTION_CONSTRAINTS) == 9
    for c in EXECUTION_CONSTRAINTS:
        assert f"- {c}" in md
    assert "无背景音乐。" in md

def test_base_settings_render_props_with_asset_refs():
    md = render_clip_markdown(
        index=1,
        shots=[_shot()],
        base_settings={
            "props": [
                {"name": "半片青玉", "description": "边角有旧裂纹", "state_and_role": "全剧信物"}
            ]
        },
        asset_refs={"半片青玉": "uuid-prop"},
    )
    assert "### 【基础设定】" in md
    assert "#### 道具" in md
    assert "- 半片青玉[creative-asset:uuid-prop]：边角有旧裂纹｜当前分镜：全剧信物" in md
    assert md.index("### 【基础设定】") < md.index("### 【分镜时间轴】")


def test_speech_line_carries_speaker_window_and_delivery():
    md = render_clip_markdown(index=1, shots=[_shot()])
    assert "- [对白] 李巨基（0.30-3.50）：你好，我可以用我钓的鱼换一顿饭吃吗？｜语气诚恳" in md


def test_voice_over_is_labelled_narration():
    shot = _shot(speech=[{"speaker": "旁白", "text": "夜色渐深。", "speech_type": "voice_over",
                          "start_sec": 0.3, "end_sec": 2.0}])
    md = render_clip_markdown(index=1, shots=[shot])
    # 旁白不能混在「台词」里 —— 模型会把它当成人物台词、让人物开口念
    assert "##### 画外旁白（画外音，画面中人物不要口型）" in md
    assert "- 画外旁白（0.30-2.00）：夜色渐深。" in md
    assert "[旁白]" not in md


def test_asset_names_become_inline_refs():
    """参考站的资产内联引用语法：`名字[creative-asset:UUID]`。"""
    md = render_clip_markdown(
        index=1,
        shots=[_shot()],
        asset_refs={"李巨基": "uuid-1", "渔王餐歌大堂": "uuid-2"},
    )
    assert "[creative-asset:uuid-1]" in md
    assert "[creative-asset:uuid-2]" in md
    assert "李巨基" in md
    assert "渔王餐歌大堂" in md


def test_speech_speaker_gets_an_inline_ref_too():
    """台词行的说话人也要带资产引用 —— 不带的话前端渲染不出「小图 + @名字」胶囊，
    看着就像这镜根本没关联到角色（用户报过）。"""
    md = render_clip_markdown(index=1, shots=[_shot()], asset_refs={"李巨基": "uuid-1"})
    assert "[creative-asset:uuid-1]" in md
    assert "- [对白] 李巨基[creative-asset:uuid-1]（0.30-3.50）：你好" in md


def test_unknown_name_is_left_alone():
    """名字对不上任何资产 → 原样返回，不硬塞假 id。"""
    md = render_clip_markdown(index=1, shots=[_shot()])
    assert "[creative-asset:" not in md


def test_free_text_fields_get_asset_refs():
    """画面内容 / 空间站位这类自由文本里的资产名也要带引用。

    以前只给场景名 / 角色状态 / 台词说话人加引用，自由文本里点名的角色是裸名字，
    前端渲染不出小图胶囊（用户报「生成的内容还是有很多没用 @」）。
    """
    md = render_clip_markdown(
        index=1,
        shots=[_shot(visual_content="李巨基提着钓箱走进大堂。", spatial_blocking="李巨基站在柜台前。")],
        asset_refs={"李巨基": "uuid-1"},
    )
    assert "[creative-asset:uuid-1]" in md
    assert "- 空间站位：李巨基[creative-asset:uuid-1]站在柜台前" in md
    assert "- 画面内容：李巨基[creative-asset:uuid-1]提着钓箱" in md


def test_asset_ref_token_is_kept_for_every_mention():
    md = render_clip_markdown(
        index=1,
        shots=[
            _shot(
                composition="",
                spatial_blocking="",
                character_states=[],
                speech=[],
                visual_content="李巨基提着钓箱。李巨基走进大堂。",
            )
        ],
        asset_refs={"李巨基": "uuid-1"},
    )
    assert "- 画面内容：李巨基[creative-asset:uuid-1]提着钓箱。李巨基[creative-asset:uuid-1]走进大堂。" in md


def test_every_referenced_asset_is_added_when_model_omits_it():
    md = render_clip_markdown(
        index=1,
        shots=[_shot(visual_content="沈砚捏着血字纸。")],
        asset_refs={"沈砚": "uuid-role", "银针": "uuid-prop"},
    )

    md = ensure_asset_references(
        md,
        [
            ("uuid-role", "沈砚", "character"),
            ("uuid-prop", "银针", "prop"),
        ],
        ["uuid-role", "uuid-prop"],
    )

    assert "### 【引用资产】" in md
    assert "- 道具：银针[creative-asset:uuid-prop]" in md
    assert md.count("[creative-asset:uuid-role]") == 1


def test_strip_asset_refs_removes_internal_tokens():
    """喂模型前要剥掉引用 token：分集剧本现在带着它们给前端渲染胶囊。"""
    text = "陈磊[creative-asset:uuid-1]走进面馆[creative-asset:uuid-2]。"
    assert strip_asset_refs(text) == "陈磊走进面馆。"
    assert strip_asset_refs(None) == ""


def test_inline_refs_prefer_the_longer_name_and_never_double_insert():
    md = render_clip_markdown(
        index=1,
        shots=[_shot(visual_content="林一妈妈和林一都在走廊。")],
        asset_refs={"林一": "id-1", "林一妈妈": "id-2"},
    )
    assert "林一妈妈[creative-asset:id-2]" in md
    assert "林一[creative-asset:id-1]都在走廊" in md
    # 不能被「林一」先吃掉「林一妈妈」的半截
    assert "id-1]妈妈" not in md


def test_empty_fields_do_not_leave_empty_headings():
    """模型少给一栏，文档里不该留个空标题。"""
    md = render_clip_markdown(
        index=1,
        shots=[{"shot_number": 1, "start_sec": 0.0, "end_sec": 4.0, "visual_content": "空镜"}],
    )
    assert "##### 镜头" not in md
    assert "##### 场景" not in md
    assert "##### 角色状态" not in md
    assert "##### 台词" not in md
    assert "##### 声音" not in md
    assert "##### 画面" in md


def test_total_duration_defaults_to_the_last_shot_end():
    md = render_clip_markdown(
        index=2, shots=[_shot(shot_number=1, end_sec=2.0), _shot(shot_number=2, start_sec=2.0, end_sec=5.5)]
    )
    assert "总时长：5.50秒｜镜头1至镜头2" in md


# ------------------------------------------------------------------ 资产引用 / 杂项
def test_collect_asset_refs_matches_by_name():
    got = collect_asset_refs(
        ["林一推开门，赵大勇在教室里。"],
        [("a1", "林一"), ("a2", "赵大勇"), ("a3", "保安老刘")],
    )
    assert got == ["a1", "a2"]


def test_first_scene_label_prefers_base_settings():
    assert first_scene_label({"scenes": [{"name": "教室"}]}, [{"scene_name": "走廊"}]) == "教室"
    assert first_scene_label({}, [{"scene_name": "走廊"}]) == "走廊"
    assert first_scene_label({}, []) == ""


def test_strip_marks_removes_script_markup():
    """正文里的 `△`、`**加粗**`、`【…】` 是给人看的编排标记，给模型看要剥掉。"""
    assert strip_marks("△**李巨基**（诚恳）：你好。【人名条：老板】") == "李巨基（诚恳）：你好。"


# ------------------------------------------------------------------ 跨题材事实一致性
def test_fidelity_rules_live_in_the_shared_base_for_every_type():
    """关系/时间/增物/增动作四条纠错规则必须写在共用底稿，不能被题材块绕过。"""
    from app.services.prompt_packs import TYPE_PROMPTS, build_system_prompt
    from app.models.project import PROJECT_TYPES

    assert set(TYPE_PROMPTS) == set(PROJECT_TYPES)
    for project_type in TYPE_PROMPTS:
        body = build_system_prompt(CLIP_SYSTEM, project_type=project_type, stage="clip")
        assert "人物关系、身份必须严格来自" in body
        assert "scene_time` 必须与" in body
        assert "只能写分镜正文和资产清单里出现过的物品" in body
        assert "不得新增正文没有的动作或事件" in body


def test_relationship_terms_are_corrected_from_authoritative_text():
    data = {"base_settings": {"characters": [{"name": "苏念", "relationship": "周梅的继女"}]}}
    fixed = normalize_relationships(data, "项目简介：苏念被养母一家收养，是周梅的养女。")
    assert fixed == 1
    assert data["base_settings"]["characters"][0]["relationship"] == "周梅的养女"


def test_relationship_terms_stay_when_the_script_really_says_step():
    data = {"base_settings": {"characters": [{"name": "甲", "relationship": "乙的继女"}]}}
    fixed = normalize_relationships(data, "甲是乙的继女。")
    assert fixed == 0
    assert data["base_settings"]["characters"][0]["relationship"] == "乙的继女"


def test_scene_time_aligns_with_the_scene_description():
    shots = [{"scene_time": "夜", "scene_description": "傍晚的客厅里电视正开着。"}]
    fixed = align_scene_time(shots, {})
    assert fixed == 1
    assert shots[0]["scene_time"] == "傍晚"


def test_scene_time_stays_when_it_matches_the_description():
    shots = [{"scene_time": "日", "scene_description": "白天，阳光照进客厅。"}]
    assert align_scene_time(shots, {}) == 0
    assert shots[0]["scene_time"] == "日"


# ------------------------------------------------------------------ 运镜收敛
def test_moving_camera_is_kept_and_missing_parameters_are_filled():
    """Keep explicit movement, fill missing amplitude/speed, and drop unstable wording."""
    shots = [
        {"camera_movement": "缓慢推近，幅度小"},
        {"camera_movement": "镜头跟随人物横移"},
        {"camera_movement": "固定镜头，轻微手持呼吸感"},
    ]
    assert normalize_camera_movement(shots) == 2
    assert shots[0]["camera_movement"] == "缓慢推近，幅度小"
    assert shots[1]["camera_movement"] == "镜头跟随人物横移，幅度小，速度平稳"
    assert shots[2]["camera_movement"] == FIXED_CAMERA


def test_empty_camera_movement_gets_the_fixed_default():
    shots = [{}, {"camera_movement": ""}]
    assert normalize_camera_movement(shots) == 2
    assert all(s["camera_movement"] == FIXED_CAMERA for s in shots)


def test_conflicting_camera_directions_keep_one_motion():
    shots = [
        {"camera_movement": "快速推近，缓慢拉远"},
        {"camera_movement": "固定机位，快速推近"},
    ]
    assert normalize_camera_movement(shots) == 2
    assert shots[0]["camera_movement"] == "快速推近，幅度大"
    assert shots[1]["camera_movement"] == "快速推近，幅度大"


def test_complete_moving_camera_is_not_changed_again():
    shots = [{"camera_movement": "快速推近，幅度大，速度快"}]
    assert normalize_camera_movement(shots) == 0
    assert shots[0]["camera_movement"] == "快速推近，幅度大，速度快"


def test_conflicting_speed_clause_is_not_kept():
    shots = [
        {"camera_movement": "快速推近，速度缓慢"},
        {"camera_movement": "固定机位，快速推近，速度缓慢"},
    ]
    assert normalize_camera_movement(shots) == 2
    assert shots[0]["camera_movement"] == "快速推近，幅度大"
    assert shots[1]["camera_movement"] == "快速推近，幅度大"


def test_nonconflicting_speed_clause_is_kept():
    shots = [{"camera_movement": "推近，速度缓慢"}]
    assert normalize_camera_movement(shots) == 1
    assert shots[0]["camera_movement"] == "推近，速度缓慢，幅度小"


def test_fixed_camera_variants_are_canonicalized_once():
    """Fixed-camera wording is normalized to the single canonical instruction."""
    shots = [{"camera_movement": "固定机位"}]
    assert normalize_camera_movement(shots) == 1
    assert shots[0]["camera_movement"] == FIXED_CAMERA


def test_clip_system_allows_motion_but_bans_unstable_wording():
    """放开运镜后，系统提示词得同时做两件事：允许写运镜，且堵死不稳定口径。"""
    assert "可以写运镜" in CLIP_SYSTEM
    assert "类型 + 幅度 + 速度" in CLIP_SYSTEM
    assert "轻微手持呼吸感" not in CLIP_SYSTEM


# ------------------------------------------------------------------ 景别收敛
def test_transition_shot_size_preserves_opening_and_camera_move():
    shots = [
        {"shot_size": "近景转中景"},
        {"shot_size": "特写转到全景"},
        {"shot_size": "从中景缓慢推近至特写", "camera_movement": "缓慢推近至特写"},
        {"shot_size": "中景"},
        {"shot_size": ""},
    ]
    assert normalize_shot_size(shots) == 3
    assert [s["shot_size"] for s in shots] == ["近景", "特写", "中景", "中景", ""]
    assert shots[2]["camera_movement"] == "缓慢推近至特写"
    assert normalize_shot_size(shots) == 0


def test_clip_system_bans_transition_sizes():
    assert "单一景别" in CLIP_SYSTEM
    assert "「近景转中景」「特写转全景」" in CLIP_SYSTEM


# ------------------------------------------------------------------ 屏幕文字
def test_screen_text_clauses_are_removed_and_the_rest_is_kept():
    """正文里「画面打出人名条：……」抄进画面字段后，视频模型会往画面上画乱码汉字
    （产品侧不烧录任何屏幕文字）。清掉涉及屏幕文字的分句，其余画面描述原样保留。"""
    text = "画面中央浮现白色细边人名条「徐有容 渔王餐歌老板」，徐有容站在原地，双手交叠身前。"
    assert strip_screen_text(text) == "徐有容站在原地，双手交叠身前。"
    assert strip_screen_text("人名条「徐有容」在画面上方淡入") == ""
    assert strip_screen_text("她低头看了一眼账本。") == "她低头看了一眼账本。"


def test_sanitize_screen_text_cleans_shots_and_drops_empty_steps():
    shots = [
        {
            "visual_content": "人名条「徐有容 渔王餐歌老板」在画面上方淡入，徐有容停下脚步。",
            "performance_flow": [
                "人名条「徐有容 渔王餐歌老板」在画面上方淡入",
                "她嘴唇快速开合，说出简短的质问",
            ],
        },
        {"visual_content": "李巨基推门进入大堂。"},
    ]
    assert sanitize_screen_text(shots) == 1
    assert shots[0]["visual_content"] == "徐有容停下脚步。"
    assert shots[0]["performance_flow"] == ["她嘴唇快速开合，说出简短的质问"]
    assert shots[1]["visual_content"] == "李巨基推门进入大堂。"


def test_clip_system_bans_screen_text():
    assert "人名条、字幕、标题、弹幕、片名" in CLIP_SYSTEM


def test_camera_example_does_not_override_the_motion_rules():
    from app.services.clip_prompt import CLIP_JSON_SHAPE

    assert "一律写" not in CLIP_JSON_SHAPE


def test_speech_has_a_reaction_tail_and_a_gap_between_turns():
    shot = {
        "speech_timing": {"lead_in_sec": 0.5, "tail_sec": 0.6, "turn_pause_sec": 0.25},
        "speech": [
            {"speaker": "甲", "text": "是你？"},
            {"speaker": "乙", "text": "是我。"},
        ],
    }
    out = assign_timings([shot], [5])[0]["speech"]
    assert out[0]["start_sec"] == 0.5
    assert out[1]["start_sec"] >= out[0]["end_sec"] + 0.25
    assert out[-1]["end_sec"] <= 4.4
    assert [line["text"] for line in out] == ["是你？", "是我。"]


def test_short_speech_is_not_stretched_across_a_long_shot():
    out = assign_timings([{"speech": [{"text": "不。"}]}], [10])[0]
    assert out["speech"][0]["end_sec"] < 2


def test_generated_pauses_yield_to_dialogue_that_fits_the_shot():
    shot = {
        "speech_timing": {"lead_in_sec": 0.5, "tail_sec": 0.6},
        "speech": [{"text": "孙主管说，换物业之前，得把这笔清掉。"}],
    }
    out = assign_timings([shot], [4.9])[0]
    line = out["speech"][0]
    assert line["end_sec"] - line["start_sec"] >= len(line["text"]) / 4.5 - 0.01
    assert line["end_sec"] <= 4.9
    assert "speech_timing_warning" not in out


def test_boundary_states_are_visible_in_the_actual_video_prompt():
    shot = _shot(
        start_state={"characters": [{"character_name": "李巨基", "right_hand": "钓箱"}]},
        end_state={"characters": [{"character_name": "李巨基", "right_hand": "空手"}]},
        transition_type="cut",
        dramatic_purpose="看见对方犹豫后收回手",
        audio_continuity="延续大堂底声，不重新起音",
    )
    md = render_clip_markdown(index=1, shots=[shot])
    assert "开场状态" in md and "结束状态" in md
    assert "右手持物：钓箱" in md and "右手持物：空手" in md
    assert "看见对方犹豫后收回手" in md
    assert "延续大堂底声" in md


def test_hard_cut_keeps_physical_state_but_allows_a_new_framing():
    from app.services.clip_prompt import continuity_issues

    previous = {"end_state": {"characters": [
        {"character_name": "甲", "right_hand": "剑", "screen_position": "左"}
    ]}}
    current = {"transition_type": "cut", "start_state": {"characters": [
        {"character_name": "甲", "right_hand": "剑", "screen_position": "右"}
    ]}}
    assert continuity_issues([current], [previous]) == []
    current["start_state"]["characters"][0]["right_hand"] = "空手"
    assert any("右手持物" in issue for issue in continuity_issues([current], [previous]))


def test_documented_time_jump_does_not_require_identical_prop_states():
    from app.services.clip_prompt import continuity_issues

    previous = {"end_state": {"characters": [{"character_name": "甲", "right_hand": "剑"}]}}
    current = {
        "transition_type": "time_jump",
        "transition_reason": "正文明确三日后",
        "start_state": {"characters": [{"character_name": "甲", "right_hand": "空手"}]},
    }
    assert continuity_issues([current], [previous]) == []
    current["transition_reason"] = ""
    assert continuity_issues([current], [previous])


def test_empty_hand_action_notes_are_not_prop_changes():
    from app.services.clip_prompt import continuity_issues

    previous = {"end_state": {"characters": [{
        "character_name": "沈砚",
        "left_hand": "空手（抓着铁链/栅栏）",
        "right_hand": "空手(伸向草席)",
    }]}}
    current = {"start_state": {"characters": [{
        "character_name": "沈砚", "left_hand": "空手", "right_hand": "空手",
    }]}}
    assert continuity_issues([current], [previous]) == []
    current["start_state"]["characters"][0]["right_hand"] = "乌黑药丸"
    assert any("右手持物" in issue for issue in continuity_issues([current], [previous]))


def test_two_handed_opening_cannot_have_an_empty_hand():
    from app.services.clip_prompt import continuity_issues

    shot = {"performance_flow": ["许青双手托住录音机", "她听见电流声"],
            "start_state": {"characters": [{"character_name": "许青",
                "left_hand": "录音机", "right_hand": "空手"}]}}
    assert any("双手动作" in issue for issue in continuity_issues([shot]))
    shot["start_state"]["characters"][0]["right_hand"] = "录音机"
    assert continuity_issues([shot]) == []
    shot["start_state"]["characters"][0]["right_hand"] = "空手"
    shot["performance_flow"] = ["许青看着录音机", "许青双手托起录音机"]
    assert continuity_issues([shot]) == []
