"""12-09：官方 H3 写稿自动返修。

写完稿先查「必须修」的硬伤（h3_official.repair_issues），有就把清单发回写稿模型改 1 次；
总调用最多 2 次（和原来只补台词一样）。这里测检查本身（误报 / 漏报）和接线。
"""

import inspect

from app.services import h3_official as o
from app.services.tasks.handlers import comic

PICTURED = {"林川", "苏晚"}
CHARACTERS = PICTURED | {"店员"}
HEAD = (
    "Scene：@书店, a small bookshop on a rainy night.\n"
    "Characters：@林川、@苏晚\n"
    "Objects：无\n"
    "Style：cinematic.\n"
    "Duration：6 seconds\n"
    "H3 Mode：T2VA\n"
    "Scene Layout：Closed Cast Lock: Exactly two unique human beings exist in the entire video: @林川 and @苏晚.\n\n"
    "integrated_multimodal_description:\nVertical 9:16.\n\n"
)
TAIL = "\n\noverall_soundscape:\nSteady rain.\n\nnon_diegetic_music:\nNone."
TWO = "Exactly two people are visible: @林川 and @苏晚. "


def _draft(*shots: str, head: str = HEAD) -> str:
    return head + "\n\n".join(f"[Shot {i}] {body}" for i, body in enumerate(shots, 1)) + TAIL


def _kinds(text: str, **kw) -> list[str]:
    args = dict(lines=[], card_shots=2, duration=6, pictured=PICTURED, characters=CHARACTERS, source="林川推门进来。")
    args.update(kw)
    return [kind for kind, _msg in o.repair_issues(text, **args)]


def test_clean_draft_has_no_issues():
    text = _draft(TWO + "@林川 is wearing exactly the same outfit as in the character reference, no outfit change. He nods.",
                  TWO + "@苏晚 smiles softly.")
    assert _kinds(text) == []


# ---------------------------------------------------------------- 衣物（第 5 条）
def test_costume_words_for_pictured_character_are_flagged():
    text = _draft(TWO + "@林川 wears a beige trench coat and jeans.", TWO + "She smiles in her white blouse.")
    issues = o.repair_issues(text, card_shots=2, duration=6, pictured=PICTURED, characters=CHARACTERS)
    assert [k for k, _ in issues] == ["costume"]
    assert "trench coat" in issues[0][1] and "blouse" in issues[0][1]


def test_costume_described_without_name_but_only_pictured_cast():
    # 本机旧稿原样：「reveal his face and short cross-collar jacket over full-length trousers」
    text = _draft("Exactly one person is visible: @林川. The door opens to reveal his face and short cross-collar jacket "
                  "over full-length trousers.", TWO + "She smiles.")
    assert _kinds(text) == ["costume"]


def test_costume_not_flagged_for_lock_actions_hats_or_extras():
    text = _draft(
        TWO + "@林川 pulls his coat tighter and frowns. He takes off his hat at the door.",
        "Exactly three people are visible: @林川, @苏晚 and a shopkeeper. A middle-aged shopkeeper in a gray apron, "
        "not a duplicate of @林川, wipes the counter. @苏晚 nods.",
        head=HEAD.replace("Exactly two unique human beings", "Exactly three unique human beings"),
    )
    assert "costume" not in _kinds(text)


def test_costume_check_off_when_no_pictured_character():
    text = _draft(TWO + "@林川 wears a beige trench coat.", TWO + "She smiles.")
    assert "costume" not in _kinds(text, pictured=())


# ---------------------------------------------------------------- 镜头数 / 时长 / 台词 / 编号
def test_merged_shots_are_flagged():
    assert _kinds(_draft(TWO + "They talk."), card_shots=2) == ["shots"]
    assert _kinds(_draft(TWO + "They talk."), card_shots=0) == []


def test_duration_mismatch_flagged():
    text = _draft(TWO + "He nods.", TWO + "She smiles.")
    assert _kinds(text, duration=15) == ["duration"]
    assert _kinds(text, duration=6.4) == []


def test_missing_dialogue_and_picture_tags():
    text = _draft(TWO + "<d>[Chinese]你好</d> he says.", TWO + "<Picture 1> smiles.")
    kinds = _kinds(text, lines=["你好", "再见"])
    assert "dialogue" in kinds and "picture" in kinds


# ---------------------------------------------------------------- 画面文字 / 张嘴（字幕不查）
def test_unsourced_lettering_flagged_but_source_text_kept():
    sign = _draft(TWO + 'Above them, the signboard reads "城南陈磊".', TWO + "She smiles.")
    assert "text" in _kinds(sign)
    diary = _draft(TWO + 'The blank page slowly shows the line "明天九点，你会遇见她。"', TWO + "She smiles.")
    assert "text" not in _kinds(diary, source="空白纸面慢慢浮出字迹：「明天九点，你会遇见她。」")


def test_subtitles_are_not_a_repair_reason():
    # 12-09 用户定：烧字幕是 U24 工作流的问题，暂时不靠改稿处理，不为它多花一次写稿调用
    text = _draft(TWO + "He nods.", TWO + "A caption appears at the bottom of the frame.")
    assert _kinds(text) == []


def test_fake_speech_in_silent_shot():
    text = _draft(TWO + "<d>[Chinese]你好</d> he says.", TWO + "She is about to speak but stays silent.")
    assert _kinds(text, lines=["你好"]) == ["fake_speech"]


# ---------------------------------------------------------------- 格式 / 打分 / 返修说明
def test_structure_issues():
    assert _kinds("") == ["structure"]
    assert _kinds("just some prose") == ["structure"]
    no_lock = _draft(TWO + "He nods.", TWO + "She smiles.").replace("Closed Cast Lock: ", "")
    assert "structure" in _kinds(no_lock)


def test_score_prefers_fewer_heavy_issues():
    assert o.repair_score([("dialogue", "")]) > o.repair_score([("costume", ""), ("text", "")])
    assert o.repair_score([]) == 0


def test_repair_request_lists_issues_and_keeps_everything_else():
    msg = o.repair_request([("shots", "镜头数不对"), ("costume", "删掉衣物")])
    assert msg.startswith(o.REPAIR_PREFIX)
    assert "1. 镜头数不对" in msg and "2. 删掉衣物" in msg
    assert "镜头数和顺序" in msg and "原文台词" in msg and "@名称" in msg


# ---------------------------------------------------------------- 接线
def test_writer_uses_repair_loop():
    src = inspect.getsource(comic._generate_official_h3_impl)
    assert "official.repair_issues(candidate, **repair_kwargs)" in src
    assert "official.repair_request(issues)" in src
    assert "official_auto_repair" in src and "official_keep_costume_text" in src
    assert "repair_score(issues) <= official.repair_score(best_issues)" in src
    assert "for attempt in range(2)" in src  # 总调用仍最多 2 次
    assert '"repaired": repaired_kinds' in src


def test_board_hint_is_plain_chinese():
    assert "成片可能不切镜" in comic._plain_official_hint("分镜卡有 4 个镜头，英文稿写了 3 个 [Shot N]：…")
    assert "定妆图" in comic._plain_official_hint("有定妆图的角色写了具体衣物（Shot 1：jeans）：…")
    assert comic._repair_kind_text(["costume", "shots"]) == "有定妆图的角色写了衣服、镜头数和分镜卡对不上"


# ---------------------------------------------------------------- 分镜卡精简（12-09）
_VIDEO = (
    "场次S1；空间：木门与柜台在店内后部，角落书架贴墙。。轴线：以林川与老周连线为主轴。；机位侧别：A。"
    "同场光线：右上方暖黄光斜照木架。。镜头覆盖：establishing；主体：林川。切镜理由：交代入口与店内关系。。"
    "开场状态：林川（空间位置：门外，身体朝向：朝店内，右手持物：深灰油纸伞，造型：靛蓝粗棉交领短褐、炭灰布裤、黑布鞋，"
    "袖口与鞋尖泛白，伤势：无可见伤势，情绪：沉静）；道具深灰油纸伞（形态与数量：一把，撑开，尺度：约一臂宽，"
    "外观：深灰油纸面，归属：林川，物理位置：林川右手）。林川推门。→林川跨过门槛。→林川在书架边站稳。。"
    "固定机位（三脚架锁死）。。结束状态：林川（空间位置：门内书架边，造型：靛蓝粗棉交领短褐，情绪：留意店内）。"
    "表演落点：交代林川入店。。声音承接：雨声贯穿全镜。。环境与动作声：环境音：雨声。"
)


def test_card_puts_action_first_and_drops_noise():
    out = o.compact_card_field(_VIDEO, kind="video", first=False, last=False, pictured={"林川"})
    assert out.startswith("林川推门。→林川跨过门槛")
    assert "→" in out[:360]  # 以前截前 360 字只剩场次 / 空间 / 轴线，动作链一个都看不到
    for noise in ("造型", "交领短褐", "机位侧别", "场次S1", "轴线", "空间：", "环境与动作声", "无可见伤势", "开场状态", "结束状态"):
        assert noise not in out
    assert "切镜理由：交代入口与店内关系" in out and "声音：雨声贯穿全镜" in out


def test_card_last_shot_keeps_end_state_first_keeps_light():
    out = o.compact_card_field(_VIDEO, kind="video", first=True, last=True, pictured={"林川"})
    assert "结束状态：林川（空间位置：门内书架边，情绪：留意店内）" in out
    assert "光线：右上方暖黄光" in out


def test_card_costume_kept_for_unpictured_and_props_trimmed():
    out = o.compact_card_field(_VIDEO, kind="frame", pictured=())
    assert "造型：靛蓝粗棉交领短褐" in out  # 没定妆图的角色照写服装（第 5、7 条）
    assert "道具深灰油纸伞（形态与数量：一把，撑开，物理位置：林川右手）" in out
    assert "外观" not in out and "尺度" not in out


def test_card_old_format_untouched():
    assert o.compact_card_field("【景别】中景\n【画面】35mm中景：庆缜转身。", kind="video") is None
    assert o.compact_card_field("", kind="frame") is None


def test_writer_uses_compact_card():
    src = inspect.getsource(comic._generate_official_h3_impl)
    assert "official.compact_card_field(" in src and "official_card_compact" in src
    assert "clip_limit=official.CARD_COMPACT_LIMIT if card_compacted else 360" in src


# ---------------------------------------------------------------- 去掉没必要的（12-09）
def test_character_check_not_auto_by_default():
    from app.services import junction_verify as jv

    src = inspect.getsource(jv.after_render)
    assert 'get("character_check_auto") is True' in src
    assert src.index("character_check_auto") < src.index("character_after_render(ctx)")


def test_writer_sends_only_previous_clip_and_compact_end_state():
    src = inspect.getsource(comic._generate_official_h3_impl)
    assert "reversed(earlier[:prev_count])" in src and "official_previous_clips" in src
    assert 'compact_card_field(previous_end, kind="video", first=False, last=True)' in src
