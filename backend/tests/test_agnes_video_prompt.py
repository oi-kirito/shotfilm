"""Agnes（OpenAI 兼容渠道）出片提示词的「确定性指令层」。

Agnes 这条渠道没有 generate_audio / speech（台词只能写进 prompt），keyframe 与
reference 互斥（首帧只有一张）。所以四个老大难问题都靠点名式指令层压：

- 人数与身份 → 文档头【人物】点名数量与名单（数字从结构化镜头算，不靠模型数）
- 台词与声音 → 台词 / 旁白从文档中段摘出来，重列到文档**末尾**（贴着结尾模型才听）
- 画风与杂物 → 文档头锚画风 + 尾块禁多出道具（首帧图 / 视频两个口径）
- 接戏与镜头稳定 → 有合成首帧、接不了戏时用 FIRST_FRAME_LOCK 锁开场

这里测纯函数；渲染路径的调用（ComicRenderEpisode / ComicRenderFragment）只是传参。
"""

import asyncio
from types import SimpleNamespace

from app.services.clip_prompt import FIXED_CAMERA, normalize_camera_movement
from app.services.tasks.handlers.comic import (
    FIRST_FRAME_HOLD_RULE,
    FIRST_FRAME_LOCK,
    FIRST_FRAME_RULE,
    NO_NEW_PROP_RULE,
    NO_SPEECH_RULE,
    VIDEO_IDENTITY_RULE,
    VISUAL_RULE,
    _DIALOGUE_REQUIRE,
    _clip_video_prompt,
    _cast_rule,
    _dialogue_block,
    _member_shot,
    _primary_shot_of,
    _shots_cast_names,
    _shots_background_extras,
    _shots_speech,
    _video_doc_prompt,
    _video_head,
)
from app.services.video_prompt_profiles import AGNES, SEEDANCE


def _frag(index, *, fid=None, body="", video_prompt="", prompt=None) -> SimpleNamespace:
    return SimpleNamespace(
        id=fid or f"frag-{index}",
        index=index,
        video_prompt=video_prompt or None,
        prompt=prompt,
        frame_prompt=None,
        body=body or None,
        duration_sec=5.0,
    )


def _shot(**kw) -> dict:
    base = {
        "shot_number": 1,
        "start_sec": 0.0,
        "end_sec": 3.5,
        "shot_size": "中景",
        "character_states": [{"character_name": "李巨基", "state": "神情诚恳"}],
        "speech": [
            {
                "speaker": "李巨基",
                "text": "你好，我可以用我钓的鱼换一顿饭吃吗？",
                "speech_type": "dialogue",
                "start_sec": 0.3,
                "end_sec": 3.5,
            }
        ],
        "visual_content": "李巨基站在大堂中央",
    }
    base.update(kw)
    return base


# ------------------------------------------------------------------ 人数点名
def test_cast_names_come_from_character_states_in_order():
    shots = [
        _shot(),
        _shot(character_states=[{"character_name": "老板"}, {"character_name": "李巨基"}]),
    ]
    assert _shots_cast_names(shots) == ["李巨基", "老板"]


def test_background_extras_are_separate_from_main_cast():
    shot = _shot(background_extras=["列队学员"], visual_content="列队学员在后方挥木剑")

    assert _shots_cast_names([shot]) == ["李巨基"]
    assert _shots_background_extras([shot]) == ["列队学员"]
    rule = _cast_rule([shot])
    assert "主要角色" in rule or "有且只有 1 个角色" in rule
    assert "背景群演" in rule
    assert "列队学员" in rule


def test_declared_characters_join_only_when_the_shots_mention_them():
    """base_settings.characters 是片段级清单：没出场的角色不能算进人数。"""
    base = {"characters": [{"name": "王婶"}, {"name": "老板"}]}
    shots = [_shot(visual_content="老板在擦桌子，李巨基站定。")]
    assert _shots_cast_names(shots, base) == ["李巨基", "老板"]


def test_video_head_names_the_cast_count_and_names():
    head = _video_head([_shot()], None, None)
    assert "【人物】本段画面里有且只有 1 个角色：李巨基" in head
    assert "禁止分身" in head


def test_multi_shot_head_uses_per_shot_cast_not_one_global_cast():
    shots = [
        _shot(character_states=[{"character_name": "甲", "state": "站立"}]),
        _shot(
            shot_number=2,
            character_states=[{"character_name": "乙", "state": "坐着"}],
        ),
    ]
    head = _video_head(shots, None, None)
    assert "【逐镜人物】" in head
    assert "- 镜头1：甲" in head
    assert "- 镜头2：乙" in head
    assert "本段画面里有且只有" not in head


def test_video_head_contains_an_explicit_camera_score():
    head = _video_head(
        [_shot(camera_movement="缓慢推近，幅度小")],
        None,
        None,
    )
    assert "【运镜总谱】" in head
    assert "镜头1：缓慢推近，幅度小" in head
    assert "每个时间段只做写明的这一种运动" in head


def test_camera_normalization_fills_missing_amplitude_and_speed():
    shots = [{"camera_movement": "推近"}]
    assert normalize_camera_movement(shots) == 1
    assert shots[0]["camera_movement"] == "推近，幅度小，速度平稳"


def test_video_head_without_structured_shots_is_empty():
    assert _video_head([], None, None) == ""


def test_primary_shot_cuts_at_a_sentence_boundary():
    """主体只取开头一段，但不能截在句子中间 —— 实测截出「展现穿着黑色。」
    这种半句读着像坏话（完整句是「展现穿着黑色丝袜的修长双腿」）。"""
    long = "徐有容从画面深处缓步走近，身前可见黑色丝袜、修长双腿、粉色职业套裙与黑色高跟鞋，气场强大，灯光落在她脸上。"
    primary = _primary_shot_of([{"shot_size": "中景", "visual_content": long}])
    assert "主体：" in primary
    assert primary.count("｜") == 1
    assert primary.rstrip().endswith("，")
    assert "气场强大" not in primary


def test_primary_shot_keeps_short_subjects_whole():
    primary = _primary_shot_of([{"shot_size": "近景", "visual_content": "李巨基站定。"}])
    assert "主体：李巨基站定。" in primary


def test_off_screen_states_do_not_count_into_the_cast():
    """实测镜4：徐有容只以画外音存在，却被写进 character_states ——
    照单收的话【人物】会点名一个镜头没给的人，模型就真把她画进来。"""
    shots = [
        _shot(character_states=[
            {"character_name": "李巨基", "state": "站立，身体前倾"},
            {"character_name": "白洁", "state": "站立于收银台后，眉头紧皱"},
            {"character_name": "徐有容", "state": "未出现在画面中，仅以画外音形式存在"},
        ])
    ]
    assert _shots_cast_names(shots) == ["李巨基", "白洁"]
    # base_settings.characters 兜底路也不许把她带回来（她的名字还在 shots 里）
    base = {"characters": [{"name": "徐有容"}, {"name": "李巨基"}]}
    assert _shots_cast_names(shots, base) == ["李巨基", "白洁"]


# ------------------------------------------------------------------ 画风锚定
def test_video_head_anchors_style_and_negative():
    project = SimpleNamespace(
        config_json={"style_prompt": "3D 动漫风格", "style_negative": "照片写实"}
    )
    head = _video_head([], None, project)
    assert "【画风】本段画面风格：3D 动漫风格。" in head
    assert "画面避免：照片写实。" in head


def test_style_line_is_skipped_without_project():
    head = _video_head([_shot()], None, None)
    assert "【画风】" not in head
    assert "【本段画面】" in head


# ------------------------------------------------------------------ 台词 / 旁白
def test_shots_speech_splits_dialogue_from_voice_generic():
    shots = [
        _shot(speech=[
            {"speaker": "李巨基", "text": "你好。", "speech_type": "dialogue"},
            {"speaker": "旁白", "text": "夜色渐深。", "speech_type": "voice_over"},
            {"speaker": "内心", "text": "他其实很紧张。", "speech_type": "dialogue"},
            {"speaker": "李巨基", "text": "你好。", "speech_type": "dialogue"},  # 重复
        ])
    ]
    dialogue, voiceover = _shots_speech(shots)
    assert [d["text"] for d in dialogue] == ["你好。"]
    # 「内心」在 NARRATION_NAMES 里：说话人是旁白类的都按画外音处理（与 dialogue.py 同口径）
    assert [v["text"] for v in voiceover] == ["夜色渐深。", "他其实很紧张。"]


def test_dialogue_block_marks_voiceover_as_off_screen():
    block = _dialogue_block(
        [{"who": "李巨基", "text": "你好。", "start": 0.3, "end": 3.5}],
        [{"who": "旁白", "text": "夜色渐深。", "start": 0.0, "end": 0.3}],
    )
    assert "【台词｜必须按原文逐字说出】" in block
    assert "- 李巨基（0.30-3.50）：「你好。」" in block
    assert "画外旁白（0.00-0.30）（画外音，画面里的人物不要做说话口型）：「夜色渐深。」" in block
    assert _DIALOGUE_REQUIRE in block
    assert "不要只做口型不出声" in block


def test_dialogue_block_is_empty_without_lines():
    assert _dialogue_block([], []) == ""


def test_speaker_prefix_inside_speech_text_is_stripped():
    """实测 clip2：text 写成「李巨基（急忙）：只要一碗面就行！」——
    尾块是逐字念的清单，前缀不剥掉就会被真的念出来。"""
    shots = [
        _shot(speech=[
            {"speaker": "李巨基", "text": "李巨基（急忙）：只要一碗面就行！", "speech_type": "dialogue"},
            {"speaker": "旁白", "text": "画外音（清冷悦耳的女声）：等等。", "speech_type": "voice_over"},
            {"speaker": "李巨基", "text": "我说：你好。", "speech_type": "dialogue"},  # 原句自带冒号，不动
        ])
    ]
    dialogue, voiceover = _shots_speech(shots)
    assert [d["text"] for d in dialogue] == ["只要一碗面就行！", "我说：你好。"]
    assert [v["text"] for v in voiceover] == ["等等。"]

    block = _dialogue_block(dialogue, voiceover)
    assert "「只要一碗面就行！」" in block
    assert "李巨基（急忙）：只要一碗面就行" not in block


DOC = """# 片段描述

## 片段1｜总时长：3.50秒｜镜头1至镜头1
来源：第1集｜钓鱼换饭｜大堂

### 【片段时间轴】
#### 镜头1｜0.00-3.50秒
##### 镜头
- 景别：中景
- 运镜手法：固定镜头，轻微手持呼吸感
##### 台词
- [对白] 李巨基（0.30-3.50）：你好，我可以用我钓的鱼换一顿饭吃吗？｜语气诚恳
##### 画外旁白（画外音，画面中人物不要口型）
- 画外旁白（0.00-0.30）：夜色渐深。

### 【执行约束】
- 无背景音乐。
"""


def _clip(members_shots, *, prompt=DOC, base_settings=None):
    return SimpleNamespace(
        prompt=prompt,
        shots=members_shots,
        base_settings=base_settings or {},
    )


def _agnes_prompt(clip, members, *, project=None):
    return asyncio.run(
        _clip_video_prompt(None, clip, members, profile=AGNES, project=project)
    )


def test_agnes_puts_dialogue_in_a_tail_block_not_only_mid_document():
    clip = _clip([_shot()])
    members = [_frag(1, body="李巨基：你好，我可以用我钓的鱼换一顿饭吃吗？")]
    prompt, _speech = _agnes_prompt(clip, members)
    # 文档中段的台词块整块摘掉，只在末尾重列一次（喂两遍模型反而当没看见）
    assert "##### 台词" not in prompt
    assert prompt.count("我可以用我钓的鱼换一顿饭吃吗？") == 1
    assert "【台词｜必须按原文逐字说出】" in prompt
    assert prompt.rstrip().endswith(_DIALOGUE_REQUIRE)


def test_agnes_prompt_allows_motion_but_bans_unstable_wording():
    """2026-10-16 放开运镜：文档头不再要求全程机位锁死，只堵不稳定口径。
    「手持 / 呼吸感 / 抖动」会被模型执行成手持晃动，画面质检判不过
    （2026-10-13 实测连卡三次）。本镜没写运镜时仍然落到固定机位。"""
    clip = _clip([_shot()])
    members = [_frag(1, body="李巨基：你好。")]
    prompt, _speech = _agnes_prompt(clip, members)
    assert "机位、景别与构图必须固定不变" not in prompt
    assert "不许推近" not in prompt
    assert "禁止手持、抖动、呼吸感" in prompt
    assert FIXED_CAMERA in prompt


def test_agnes_reformats_document_narration_as_offscreen_audio():
    shot = _shot(speech=[
        {"speaker": "李巨基", "text": "你好。", "speech_type": "dialogue"},
        {"speaker": "旁白", "text": "夜色渐深。", "speech_type": "voice_over"},
    ])
    clip = _clip([shot])
    members = [_frag(1)]
    prompt, _speech = _agnes_prompt(clip, members)
    assert "##### 画外旁白" not in prompt
    assert prompt.count("【画外声音｜旁白】夜色渐深。") == 1
    assert "不让画内人物对旁白做口型" in prompt


def test_structured_inner_monologue_is_reclassified_from_source_body():
    shot = _shot(
        speech=[
            {
                "speaker": "李巨石",
                "text": "李巨石（内心）：他其实很紧张。",
                "speech_type": "dialogue",
            }
        ]
    )
    doc = "# 片段描述\n\n##### 台词\n- [对白] 李巨石：他其实很紧张。\n"
    clip = _clip([shot], prompt=doc)
    members = [_frag(1, body="李巨石（内心）：他其实很紧张。")]
    prompt, speech = _agnes_prompt(clip, members)
    assert speech == ""
    assert prompt.count("【画外声音｜旁白】他其实很紧张。") == 1
    assert "不让画内人物对旁白做口型" in prompt


def test_same_text_in_narration_and_dialogue_keeps_the_spoken_line():
    shot = _shot(
        speech=[
            {
                "speaker": "李巨基",
                "text": "不可能。",
                "speech_type": "dialogue",
            }
        ]
    )
    doc = (
        "# 片段描述\n\n##### 台词\n"
        "- [对白] 李巨基：不可能。\n"
        "##### 画外旁白（画外音，画面中人物不要口型）\n"
        "- 画外旁白：不可能。\n"
    )
    clip = _clip([shot], prompt=doc)
    members = [_frag(1, body="旁白（VO）：不可能。\n李巨基：不可能。")]
    prompt, speech = _agnes_prompt(clip, members)
    assert speech == "李巨基：不可能。"
    assert "【画外声音｜旁白】不可能。" in prompt
    assert "「不可能。」" in prompt
    assert prompt.count("不可能。") == 2


def test_voice_cues_classify_same_text_per_shot():
    clip = SimpleNamespace(
        shots=[
            {
                "speech": [
                    {
                        "speaker": "李二",
                        "text": "不可能。",
                        "speech_type": "dialogue",
                        "start_sec": 0,
                        "end_sec": 1,
                    }
                ]
            },
            {
                "speech": [
                    {
                        "speaker": "李二",
                        "text": "不可能。",
                        "speech_type": "dialogue",
                        "start_sec": 0,
                        "end_sec": 1,
                    }
                ]
            },
        ]
    )
    members = [
        _frag(1, body="旁白：不可能。"),
        _frag(2, body="李二：不可能。"),
    ]
    from app.services.tasks.handlers.comic import _voice_cues

    cues = _voice_cues(clip, members)
    assert [cue["speaker"] for cue in cues] == ["", "李二"]



def test_agnes_tail_dialogue_falls_back_to_member_body():
    """老片段没有 shots：台词从成员正文抽取，照样进末尾台词块。"""
    clip = _clip([])
    members = [_frag(1, body="林一：第一句。\n旁白（VO）：画外一句。")]
    prompt, _speech = _agnes_prompt(clip, members)
    assert "- 林一：「第一句。」" in prompt
    assert prompt.count("【画外声音｜旁白】画外一句。") == 1


def test_no_dialogue_clip_gets_an_explicit_no_speech_rule():
    """无台词片段只发 SOUND_RULE 时，模型会给人物自配人声（实测成片整段人声不断、
    内容与剧本无关 —— 用户报「声音乱说」）。必须显式声明本段没有任何台词与旁白。"""
    clip = _clip(
        [_shot(speech=[])],
        prompt="# 片段描述\n\n### 【片段时间轴】\n#### 镜头1\n渔具店空镜，无台词。\n",
    )
    members = [_frag(1)]
    prompt, _speech = _agnes_prompt(clip, members)
    assert NO_SPEECH_RULE in prompt
    assert "没有任何台词与旁白" in prompt


def test_dialogue_clip_does_not_get_the_no_speech_rule():
    clip = _clip([_shot()])
    members = [_frag(1, body="李巨基：你好，我可以用我钓的鱼换一顿饭吃吗？")]
    prompt, _speech = _agnes_prompt(clip, members)
    assert NO_SPEECH_RULE not in prompt


def test_agnes_head_carries_style_primary_shot_and_cast():
    clip = _clip(
        [_shot()],
        base_settings={"characters": [{"name": "李巨基"}]},
    )
    members = [_frag(1)]
    project = SimpleNamespace(config_json={"style_prompt": "国漫风格，电影感构图"})
    prompt, _speech = _agnes_prompt(clip, members, project=project)
    assert prompt.startswith("【画风】本段画面风格：国漫风格，电影感构图。")
    assert "【本段画面】全程就拍这个：景别：中景" in prompt
    assert "【人物】本段画面里有且只有 1 个角色：李巨基" in prompt


def test_ark_keeps_the_old_assembly():
    """方舟有独立 speech 素材，台词不进 prompt，也不加 Agnes 尾块。"""
    clip = _clip([_shot()])
    members = [_frag(1, body="李巨基：你好，我可以用我钓的鱼换一顿饭吃吗？")]
    prompt, speech = asyncio.run(
        _clip_video_prompt(None, clip, members, profile=SEEDANCE)
    )
    assert speech == "李巨基：你好，我可以用我钓的鱼换一顿饭吃吗？"
    assert "我可以用我钓的鱼换一顿饭吃吗？" not in prompt
    assert "【台词｜必须按原文逐字说出】" not in prompt
    assert "【人物】" not in prompt  # 人数点名只给 Agnes


# ------------------------------------------------------------------ 首帧锁定 / 杂物
def test_first_frame_lock_pins_the_opening():
    assert "第一个画面必须与它完全一致" in FIRST_FRAME_LOCK
    assert "不要开场再推近 / 拉远 / 重新构图" in FIRST_FRAME_LOCK


def test_no_new_props_rule_is_written_into_video_and_first_frames():
    assert NO_NEW_PROP_RULE in VISUAL_RULE
    assert NO_NEW_PROP_RULE in FIRST_FRAME_RULE
    assert NO_NEW_PROP_RULE in FIRST_FRAME_HOLD_RULE


def test_character_continuity_rule_blocks_teleporting_and_disappearing():
    assert "禁止无理由消失、突然出现、闪现" in VISUAL_RULE
    assert "任何进出画面都必须有完整可见的动作过程" in VISUAL_RULE


def test_sound_rule_preserves_source_language_and_agnes_requires_mandarin():
    from app.services.tasks.handlers.comic import SOUND_RULE

    assert "逐字保留语言、标点与说话人" in SOUND_RULE
    assert "只准中文普通话" in _DIALOGUE_REQUIRE


def test_video_prompt_freezes_identity_to_the_first_frame():
    """实测片段 2（2026-10-13）：视频中途把中分直发改成卷发、给男主「补上」首帧里没有的
    斜挎包，质检拿抽帧对首帧判不一致、连卡三次把整集停死。人物外观必须以首帧为
    唯一基准冻结：首帧没有的不许添、首帧有的不许改。"""
    clip = _clip([_shot()])
    members = [_frag(1, body="李巨基：你好。")]
    prompt, _speech = _agnes_prompt(clip, members)
    assert VIDEO_IDENTITY_RULE in prompt
    assert "以首帧" in VIDEO_IDENTITY_RULE
    assert "不许在片中添上" in VIDEO_IDENTITY_RULE


# ------------------------------------------------------------------ 多镜片段的单镜重出
def test_member_shot_matches_by_index_order():
    members = [_frag(1), _frag(2)]
    shots = [{"visual_content": "第一镜"}, {"visual_content": "第二镜"}]
    assert _member_shot(shots, members, members[1]) == shots[1]
    assert _member_shot([], members, members[0]) is None
    assert _member_shot(shots, members, _frag(9)) is None


# ------------------------------------------------------------------ 文档整理
def test_doc_prompt_strips_voiceover_lines_left_inside_the_dialogue_block():
    """旧文档的旁白行还混在 ##### 台词 块里，摘旁白时也要清掉。"""
    old = "### 【片段时间轴】\n##### 台词\n- [对白] 李巨基：你好。\n- [旁白] 夜色渐深。\n"
    out = _video_doc_prompt(old, keep_dialogue=True, strip_voiceover=True)
    assert "夜色渐深" not in out
    assert "李巨基：你好。" in out
