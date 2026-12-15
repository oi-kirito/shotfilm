"""纯旁白镜的判定：画面里没人开口的镜头 → 走静帧 + 后期字幕，不占视频模型。

用户 2026-10-11 拍板：「一段只装 1 镜」+「纯旁白镜按建议走静帧」。实测这一集 19 镜里
12 镜是纯旁白 —— 走静帧后出片次数 19 → 7 左右，单镜耗时 5-7 分钟 → 3 秒。
"""

from app.services.tasks.handlers.comic import is_voiceover_only


def test_bare_narration_is_voiceover():
    assert is_voiceover_only("旁白（VO）：即将对抗「春祭·和风」。")


def test_inner_monologue_is_voiceover():
    assert is_voiceover_only("陈磊（内心）：又是这里。")


def test_voiceover_with_speaker_name_still_counts():
    """「少女（VO）：…」说话人写了名字，但标了 VO —— 画面里她不开口。"""
    assert is_voiceover_only("少女（VO）：我的名字是罗妮耶·阿拉贝鲁。")


def test_multiple_voiceover_lines_count():
    assert is_voiceover_only(
        "少女（VO）：只不过……\n少女（VO）：我今后将更加精进。"
    )


def test_onscreen_dialogue_is_not_voiceover():
    """画中人开口的对白必须让视频模型出片（要口型）。"""
    assert not is_voiceover_only("缇洁（喊）：罗妮耶，这边这边！")
    assert not is_voiceover_only("陈磊：老板，今天几号？")


def test_shot_with_action_line_is_not_voiceover():
    assert not is_voiceover_only(
        "△ 人墙后面，火焰般的红发正在不停跳跃。\n缇洁（喊）：罗妮耶，这边这边！"
    )


def test_empty_or_punctuation_only_body_is_not_voiceover():
    assert not is_voiceover_only("")
    assert not is_voiceover_only("。")
