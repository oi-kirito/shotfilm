"""生成分镜：拆镜模型给的一条镜头 → ProjectFragment 字段（`shot_fragment_fields`）。

纯函数，不连库、不打上游：
  - 缺提示词的镜头丢掉（返回 None）；
  - 时长夹回 3/4/5；
  - 正文里的台词决定这一镜要不要配音。
"""

from app.services.tasks.handlers.comic import shot_fragment_fields
from app.services.tasks.handlers.comic import _SHOT_SYSTEM, shot_fragment_fields


def test_shot_system_checks_duration_and_continuity():
    assert "## 输出前自检" in _SHOT_SYSTEM
    for item in (
        "先分文戏 / 武戏",
        "文戏时长",
        "武戏时长",
        "整集体量",
        "一镜一连续动作段",
        "正文边界",
        "前后连戏",
        "提示词一致",
        "因果与轴线",
        "叙事忠实",
        "表演不过火",
    ):
        assert item in _SHOT_SYSTEM

def test_maps_a_full_shot():
    f = shot_fragment_fields(
        {
            "index": 2,
            "shot": "镜头2",
            "kind": "对白",
            "body": "阿七（压低声音）：先生，这信没贴邮票。",
            "duration": 4,
            "frame_prompt": "雨夜，阿七站在门口的特写",
            "video_prompt": "阿七推门进屋，镜头缓推",
        },
        1,
    )
    assert f["index"] == 2
    assert f["shot_no"] == "镜头2"
    assert f["kind"] == "对白"
    assert f["duration_sec"] == 4.0
    assert f["frame_prompt"].startswith("雨夜")
    # 视频提示词现在是固定标签结构（景别 / 运镜 / 画面 / 台词 / 音效），画面内容带标签
    assert "【画面】阿七推门进屋" in f["video_prompt"]
    # prompt 与 video_prompt 同步写（老代码路径仍读 prompt）
    assert f["prompt"] == f["video_prompt"]
    # 有台词 → 配这一镜
    assert f["voice_key"]
    assert f["audio_status"] == "pending"


def test_drops_shots_without_any_prompt():
    assert shot_fragment_fields({"kind": "动作", "body": "△ 跑", "duration": 4}, 1) is None
    assert shot_fragment_fields("不是字典", 1) is None


def test_snaps_duration_to_4_5_8_10():
    def dur(v):
        return shot_fragment_fields(
            {"body": "x", "video_prompt": "y", "duration": v}, 1
        )["duration_sec"]

    # 单镜档位是 4/5/8/10（视频模型支持的档）：就取最接近的那个。
    # 2026-10-16 把 4 加进来（H3 最短档就是 4 秒），所以 2 / 4.4 都落到 4。
    assert dur(2) == 4.0
    assert dur(4.4) == 4.0
    assert dur(7) == 8.0
    assert dur(12) == 10.0
    assert dur("瞎写") == 5.0  # 默认 5


def test_index_falls_back_to_position_and_shot_no_is_filled():
    f = shot_fragment_fields({"body": "无台词动作行", "video_prompt": "p"}, 3)
    assert f["index"] == 3
    assert f["shot_no"] == "镜头3"


def test_single_prompt_falls_back_to_both():
    f = shot_fragment_fields({"body": "b", "prompt": "老口径只有一条"}, 1)
    assert f["frame_prompt"] == "老口径只有一条"
    assert "【画面】老口径只有一条" in f["video_prompt"]


def test_blank_video_prompt_keeps_legacy_shot():
    f = shot_fragment_fields({"video_prompt": "  \n", "prompt": "阿七推开门"}, 1)
    assert f["frame_prompt"] == "阿七推开门"
    assert f["video_prompt"] == "【画面】阿七推开门"


def test_frame_only_shot_keeps_visual_alongside_camera_and_dialogue():
    f = shot_fragment_fields(
        {"frame_prompt": "雨夜，阿七站在门口", "camera_movement": "缓推", "body": "阿七：有人吗？"},
        1,
    )
    assert f["prompt"] == f["video_prompt"]
    assert f["video_prompt"].splitlines() == [
        "【运镜】缓推", "【画面】雨夜，阿七站在门口", "【台词】只有阿七开口，其他人闭口倾听，不出字幕：有人吗？",
    ]


def test_single_speaker_is_explicit_even_when_the_listener_appears_first_in_frame():
    f = shot_fragment_fields({
        "body": "苏晚：再见。", "video_prompt": "林一抬起头，苏晚站在对面，画面保留两人。"
    }, 1)
    assert "只有苏晚开口" in f["video_prompt"]
    assert "其他人闭口" in f["video_prompt"]
    assert f["video_prompt"].count("再见。") == 1


def test_no_dialogue_skips_audio():
    f = shot_fragment_fields({"body": "△ 林一推开门。", "video_prompt": "p"}, 1)
    assert f["voice_key"] is None
    assert f["audio_status"] == "skipped"


def test_video_duration_snaps_to_model_specs():
    from app.services.tasks.handlers.comic import _video_duration

    class _Entry:
        pass

    full = _Entry()
    full.specs = {"duration": [4, 5, 8, 10, 12]}
    mini = _Entry()
    mini.specs = {"duration": [4, 5, 8]}
    bare = _Entry()
    bare.specs = {}

    # 老数据 3 秒：直接透传会被上游 400，按模型档位收到 4
    assert _video_duration(3, full) == 4
    assert _video_duration(3, mini) == 4
    # 新分镜的 10 秒在 mini（只支持 4/5/8）上要落到 8
    assert _video_duration(10, mini) == 8
    assert _video_duration(None, full) == 5
    # 模型没配 duration 就退回本地档位 4/5/8/10
    assert _video_duration(3, bare) == 4
