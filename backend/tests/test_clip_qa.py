"""出片画面质检：判定解析、问题清单、以及「无法判定」的兜底。

质检规则见 `app/services/clip_qa.py`：五项布尔全 true 才算过；任何一项 false 或缺失
都算不过，交给调用方（comic.py 的 `_clip_qa_gate`）决定重出还是卡住整集。
"""

import json
from types import SimpleNamespace
from pathlib import Path

import pytest

from app.services import clip_qa
from app.services.tasks.handlers import comic
from app.services.ark.text import TextResult


class FakeClient:
    """只用来过 `enabled` 这道门：演示模式下质检必须跳过。"""

    enabled = True


def _verdict(**overrides) -> dict:
    base = {key: True for key in clip_qa._KEYS}
    base["issues"] = []
    base.update(overrides)
    return base


def test_parse_verdict_reads_plain_and_fenced_json():
    payload = _verdict()
    assert clip_qa._parse_verdict(json.dumps(payload)) == payload
    fenced = "```json\n" + json.dumps(payload) + "\n```"
    assert clip_qa._parse_verdict(fenced)["person_count_ok"] is True


def test_parse_verdict_rejects_garbage():
    assert clip_qa._parse_verdict("") is None
    assert clip_qa._parse_verdict("no json here") is None
    assert clip_qa._parse_verdict("{not json}") is None


def test_issues_of_maps_false_and_missing_flags():
    verdict = {
        "person_count_ok": True,
        "camera_locked": False,
        "issues": ["招牌上出现可辨认汉字"],
    }

    issues = clip_qa._issues_of(verdict)

    assert "机位运动不连贯（抖动、无理由换机位或景别漂移）" in issues
    # 缺失项按不过处理：identity / text / ghost 三项都没给
    assert "人物与首帧参考不一致（脸/发型/服装漂移）" in issues
    assert "画面出现可读文字/字幕/水印" in issues
    assert "画面出现叠影/重影/分屏" in issues
    assert "画面新增了未声明的道具或配饰" in issues
    assert "人物或动物结构不完整（无头、断肢、身体挂接或融合）" in issues
    assert "出现 T-pose / A-pose 或僵硬绑定姿势" in issues
    assert "非人物种的形态发生漂移" in issues
    assert "招牌上出现可辨认汉字" in issues


def test_issues_of_empty_for_full_pass():
    assert clip_qa._issues_of(_verdict()) == []


def test_all_true_flags_ignore_informational_model_notes():
    """布尔项全 true 时，模型补充的观察说明不能把合格片判死。"""
    assert (
        clip_qa._issues_of(
            _verdict(issues=["固定机位正确", "人物身份和服装保持一致"])
        )
        == []
    )


def test_low_motion_requires_both_full_and_center_to_be_static():
    stats = {
        "full": {"samples": 20, "avg": 1.8, "p75": 1.7},
        "center": {"samples": 20, "avg": 3.1, "p75": 2.9},
    }
    assert clip_qa._is_low_motion(stats) is True
    stats["center"]["p75"] = 6.0
    assert clip_qa._is_low_motion(stats) is False


@pytest.mark.asyncio
async def test_check_clip_returns_none_when_probe_fails(monkeypatch):
    monkeypatch.setattr(clip_qa.storage, "probe_media", lambda _path: {})

    result = await clip_qa.check_clip(
        client=FakeClient(),
        model="agnes-3.0-flash",
        video_path=Path("missing.mp4"),
        out_dir=Path("out"),
    )

    assert result is None


@pytest.mark.asyncio
async def test_check_clip_reports_failed_items(monkeypatch, tmp_path):
    frame = tmp_path / "frame.jpg"
    frame.write_bytes(b"\xff\xd8\xff\xd9")

    async def fake_extract(_video, _out):
        return [frame, frame, frame]

    async def fake_chat(*_args, **_kwargs):
        return TextResult(
            json.dumps(
                _verdict(
                    camera_locked=False,
                    issues=["三帧景别从全景推到近景"],
                )
            )
        )

    monkeypatch.setattr(clip_qa.storage, "probe_media", lambda _path: {"duration_sec": 4.0})
    monkeypatch.setattr(clip_qa, "_extract_frames", fake_extract)
    monkeypatch.setattr(clip_qa, "ark_chat", fake_chat)

    result = await clip_qa.check_clip(
        client=FakeClient(),
        model="agnes-3.0-flash",
        video_path=tmp_path / "clip.mp4",
        spec_text="中景，固定镜头，画面里只有一个人。",
        out_dir=tmp_path,
    )

    assert result is not None
    assert result.ok is False
    assert "机位运动不连贯（抖动、无理由换机位或景别漂移）" in result.issues
    assert "三帧景别从全景推到近景" in result.issues


@pytest.mark.asyncio
async def test_check_clip_passes_when_all_flags_true(monkeypatch, tmp_path):
    frame = tmp_path / "frame.jpg"
    frame.write_bytes(b"\xff\xd8\xff\xd9")

    async def fake_extract(_video, _out):
        return [frame, frame, frame]

    async def fake_chat(*_args, **_kwargs):
        return TextResult(json.dumps(_verdict()))

    monkeypatch.setattr(clip_qa.storage, "probe_media", lambda _path: {"duration_sec": 4.0})
    monkeypatch.setattr(clip_qa, "_extract_frames", fake_extract)
    monkeypatch.setattr(clip_qa, "ark_chat", fake_chat)

    result = await clip_qa.check_clip(
        client=FakeClient(),
        model="agnes-3.0-flash",
        video_path=tmp_path / "clip.mp4",
        out_dir=tmp_path,
    )

    assert result is not None
    assert result.ok is True
    assert result.issues == []


@pytest.mark.asyncio
async def test_check_clip_rejects_a_nearly_static_video(monkeypatch, tmp_path):
    frame = tmp_path / "frame.jpg"
    frame.write_bytes(b"\xff\xd8\xff\xd9")

    async def fake_extract(_video, _out):
        return [frame, frame, frame]

    async def fake_chat(*_args, **_kwargs):
        return TextResult(json.dumps(_verdict(performance_ok=False)))

    monkeypatch.setattr(
        clip_qa.storage, "probe_media", lambda _path: {"duration_sec": 12.0}
    )
    monkeypatch.setattr(
        clip_qa.storage,
        "motion_stats",
        lambda _path: {
            "full": {"samples": 20, "avg": 1.78, "p75": 1.76},
            "center": {"samples": 20, "avg": 3.13, "p75": 2.92},
        },
    )
    monkeypatch.setattr(clip_qa, "_extract_frames", fake_extract)
    monkeypatch.setattr(clip_qa, "ark_chat", fake_chat)

    result = await clip_qa.check_clip(
        client=FakeClient(),
        model="agnes-3.0-flash",
        video_path=tmp_path / "clip.mp4",
        spec_text="中景，固定镜头，两个人交接婴儿。",
        out_dir=tmp_path,
    )

    assert result is not None
    assert result.ok is False
    assert result.issues[0] == clip_qa._STATIC_CLIP_ISSUE
    assert result.verdict["motion_ok"] is False


def _image_verdict(**overrides) -> dict:
    base = {key: True for key in clip_qa._IMAGE_KEYS}
    base["issues"] = []
    base.update(overrides)
    return base


@pytest.mark.asyncio
async def test_check_image_reports_failed_items_and_ignores_video_only_keys(
    monkeypatch, tmp_path
):
    """静帧质检会判重复主体，但仍忽略只属于视频的机位。"""
    image = tmp_path / "frame.jpg"
    image.write_bytes(b"\xff\xd8\xff\xd9")

    async def fake_chat(*_args, **_kwargs):
        verdict = _image_verdict(
            person_count_ok=False,
            camera_locked=False,  # 视频项：必须被忽略
            no_ghost_or_split=False,
            issues=["柜台后多出一名黑西装男子"],
        )
        return TextResult(json.dumps(verdict))

    monkeypatch.setattr(clip_qa, "ark_chat", fake_chat)

    result = await clip_qa.check_image(
        client=FakeClient(),
        model="agnes-3.0-flash",
        image_path=image,
        spec_text="本镜 3 人：李巨基、白洁、徐有容。",
    )

    assert result is not None
    assert result.ok is False
    assert "画面人数与设定不符" in result.issues
    assert "柜台后多出一名黑西装男子" in result.issues
    assert not any("机位" in issue for issue in result.issues)
    assert "画面出现叠影/重影/分屏" in result.issues


@pytest.mark.asyncio
async def test_check_image_rejects_broken_anatomy_binding_pose_and_modern_devices(
    monkeypatch, tmp_path
):
    image = tmp_path / "frame.jpg"
    image.write_bytes(b"\xff\xd8\xff\xd9")

    async def fake_chat(*_args, **_kwargs):
        return TextResult(
            json.dumps(
                _image_verdict(
                    anatomy_ok=False,
                    pose_ok=False,
                    species_ok=False,
                    no_extra_props=False,
                    issues=["幼龙无头挂在人物肩上，背景桌上有电脑显示器"],
                )
            )
        )

    monkeypatch.setattr(clip_qa, "ark_chat", fake_chat)

    result = await clip_qa.check_image(
        client=FakeClient(),
        model="agnes-3.0-flash",
        image_path=image,
        spec_text="幼龙完整地趴在角色肩上。",
    )

    assert result is not None
    assert result.ok is False
    assert "人物或动物结构不完整（无头、断肢、身体挂接或融合）" in result.issues
    assert "出现 T-pose / A-pose 或僵硬绑定姿势" in result.issues
    assert "非人物种的形态发生漂移" in result.issues
    assert "画面新增了未声明的道具或配饰" in result.issues
    assert "背景桌上有电脑显示器" in result.issues[-1]


@pytest.mark.asyncio
async def test_check_image_passes_when_all_flags_true(monkeypatch, tmp_path):
    image = tmp_path / "frame.jpg"
    image.write_bytes(b"\xff\xd8\xff\xd9")

    async def fake_chat(*_args, **_kwargs):
        return TextResult(json.dumps(_image_verdict()))

    monkeypatch.setattr(clip_qa, "ark_chat", fake_chat)

    result = await clip_qa.check_image(
        client=FakeClient(),
        model="agnes-3.0-flash",
        image_path=image,
    )

    assert result is not None
    assert result.ok is True
    assert result.issues == []


@pytest.mark.asyncio
async def test_check_image_returns_none_when_missing_or_disabled(monkeypatch, tmp_path):
    class DisabledClient:
        enabled = False

    assert (
        await clip_qa.check_image(
            client=DisabledClient(),
            model="m",
            image_path=tmp_path / "missing.jpg",
        )
        is None
    )
    assert (
        await clip_qa.check_image(
            client=FakeClient(),
            model="m",
            image_path=tmp_path / "missing.jpg",
        )
        is None
    )


class _FakeSession:
    def __init__(self):
        self.flushed = 0
        self.added: list = []

    async def flush(self):
        self.flushed += 1

    def add(self, row):
        self.added.append(row)


class _FakeFragment:
    def __init__(self, *, attempts=0, video_url="old.mp4"):
        self.id = "f1"
        self.index = 3
        self.status = "rendering"
        self.attempts = attempts
        # 重出场景：旧成片还在（重出不能把旧片清掉，见 ComicRenderFragment）
        self.video_url = video_url
        self.first_frame_url = "first.jpg"
        self.last_frame_url = None
        self.body = "中景，固定镜头，画面里只有一个人。"


class _FakeClip:
    def __init__(self):
        self.quality_review = None
        self.version = 1
        self.id = "c1"
        self.index = 2
        self.video_status = "rendering"
        self.video_url = "old-clip.mp4"


class _FakeCtx:
    def __init__(self):
        self.session = _FakeSession()
        self.task = SimpleNamespace(user_id="u1", progress=60, result=None)


def _patch_gate(monkeypatch, qa):
    """把质检门的外部依赖都挡掉，只留下「判定结果 → 状态怎么写」这段。

    `_clip_qa_gate` 里的 `check_clip` 是函数内 import 的，所以补在 clip_qa 上。
    """

    async def fake_pick_model(_ctx, _scene):
        return SimpleNamespace(provider_key="ark", upstream_model="m")

    async def fake_check_clip(**_kwargs):
        return qa

    monkeypatch.setattr(comic, "pick_model", fake_pick_model)
    monkeypatch.setattr(comic, "get_ark_client", lambda *_a, **_k: object())
    monkeypatch.setattr(comic, "snapshot_fragment", lambda *_a, **_k: None)
    monkeypatch.setattr(comic.storage, "user_dir", lambda *_a, **_k: Path("qa"))
    monkeypatch.setattr(clip_qa, "check_clip", fake_check_clip)


async def _run_gate(monkeypatch, qa, *, fragment, clip):
    _patch_gate(monkeypatch, qa)
    ctx = _FakeCtx()
    outcome = await comic._clip_qa_gate(
        ctx,
        path=Path("clip.mp4"),
        spec_text="中景，固定镜头。",
        ref_url="",
        targets=[fragment],
        clip=clip,
        label="片段 2",
    )
    return ctx, outcome










# ------------------------------------------------------------------ 质检反馈喂回重出

_QFB = comic._qa_feedback_block
_QGET = comic._qa_feedback_get
_QPUT = comic._qa_feedback_put
_QSPEC = comic._qa_spec


def test_qa_spec_includes_declared_accessories_and_prioritizes_shot_state():
    clip = SimpleNamespace(base_settings={'characters': [{'name': 'Mara', 'appearance': '左手腕戴旧电子表'}]})
    spec = comic._qa_spec('坐在长椅上', [{'start_state': {}, 'end_state': {}}], clip)
    assert '左手腕戴旧电子表' in spec
    assert '动态状态以本镜起止状态为准' in spec


@pytest.mark.asyncio
async def test_qa_gate_does_not_store_ephemeral_retry_feedback(monkeypatch):
    """质检不过不再 requeue，任务级重试反馈没有消费者。"""
    qa = clip_qa.ClipQAResult(ok=False, issues=["背景中有一名虚焦的坐桌顾客"])
    fragment = _FakeFragment(attempts=1)
    clip = _FakeClip()

    ctx, outcome = await _run_gate(monkeypatch, qa, fragment=fragment, clip=clip)

    assert outcome is not None and outcome.status == "failed"
    assert _QGET(ctx, "c1") == []


@pytest.mark.asyncio
async def test_qa_gate_skips_feedback_when_stopping(monkeypatch):
    qa = clip_qa.ClipQAResult(ok=False, issues=["画面出现可读文字/字幕/水印"])
    fragment = _FakeFragment(attempts=3)
    clip = _FakeClip()

    ctx, outcome = await _run_gate(monkeypatch, qa, fragment=fragment, clip=clip)

    assert outcome is not None and outcome.status == "failed"
    assert _QGET(ctx, "c1") == []




def test_qa_feedback_put_dedups_caps_and_sanitizes():
    ctx = _FakeCtx()
    for i in range(5):
        _QPUT(ctx, "k", f"问题{i}\n带换行")
    _QPUT(ctx, "k", "问题4 带换行")  # 换行折叠后与问题4去重

    notes = _QGET(ctx, "k")
    assert len(notes) == 3  # 只留最近 3 条
    assert notes[-1] == "问题4 带换行"
    assert all("\n" not in n for n in notes)


def test_qa_feedback_block_joins_and_caps():
    assert _QFB([]) == ""
    block = _QFB(["甲", "乙"])
    assert "【上轮问题｜本轮必须修正】" in block
    assert "甲；乙" in block
    assert "除修正它以外，其余画面要求与上一份提示词完全一致" in block
    long_block = _QFB(["长" * 400])
    # 正文被截到 _QA_FEEDBACK_BLOCK_MAX（200）+ 省略号，外壳固定
    assert len(long_block) < 280


def test_qa_spec_prepends_cast_line_from_structured_shot():
    shot = {
        "shot_number": 1,
        "character_states": [
            {"character_name": "李巨基", "state": "站立"},
            {"character_name": "白洁", "state": "在柜台后"},
        ],
    }
    spec = _QSPEC("李巨基：你好。", [shot], None)
    assert spec.startswith("【人物】本段画面里有且只有 2 个角色：李巨基、白洁")
    assert "李巨基：你好。" in spec


def test_qa_spec_allows_declared_background_extras():
    shot = {
        "shot_number": 1,
        "character_states": [{"character_name": "迪索尔巴德", "state": "发令"}],
        "background_extras": ["列队学员"],
        "visual_content": "后方列队学员挥动木剑",
    }

    spec = _QSPEC("迪索尔巴德：继续。", [shot], None)

    assert "迪索尔巴德" in spec
    assert "【背景群演】" in spec
    assert "列队学员" in spec
    # 没有结构化镜头就退回纯正文
    assert _QSPEC("李巨基：你好。", [], None) == "李巨基：你好。"


_CQSPEC = comic.clip_qa_spec


def test_clip_qa_spec_feeds_body_and_both_prompts():
    """质检设定必须给全三条：正文 + 首帧 / 视频提示词。

    只喂正文会两头出错 —— 实测片段 2：正文只点名李巨基，柜台后把白洁画成男人
    也没判出来；实测片段 3：正文只有白洁和「叫花子」，把 frame_prompt 里合法
    存在的虚化徐有容判成「多余的围观女性」，连卡三次停死整集。
    """
    frag = SimpleNamespace(
        body="白洁：不换不换，赶紧出去！",
        frame_prompt="中景，白洁在收银台后，徐有容在左后方虚化处。",
        video_prompt="白洁右手向李巨基方向挥动。",
    )

    spec = _CQSPEC(frag)

    assert "不换不换" in spec
    assert "徐有容在左后方虚化处" in spec
    assert "白洁右手向李巨基方向挥动" in spec


def test_clip_qa_spec_merges_members_and_skips_empty_fields():
    a = SimpleNamespace(body="甲：一。", frame_prompt="", video_prompt=None)
    b = SimpleNamespace(body="", frame_prompt="乙在画面右侧。", video_prompt=None)

    assert _CQSPEC(a, b) == "甲：一。\n乙在画面右侧。"


@pytest.mark.asyncio
async def test_fragment_clip_and_shot_rebuilds_in_poll_style_scope(monkeypatch):
    """提交与轮询各建一次「片段 + 成员 + 本镜结构化镜头」。

    缺陷原样复现：轮询阶段曾经直接引用提交阶段的局部名 `shot` / `pending_clip`，
    把在飞任务打成 `NameError: name 'shot' is not defined`（片子都出好了才死在
    质检门口）。这个助手是两个阶段共用的唯一重建入口。
    """
    clip = SimpleNamespace(id="c9", shots=[{"shot_number": 1}, {"shot_number": 2}])
    members = [SimpleNamespace(id="f1", index=1), SimpleNamespace(id="f2", index=2)]

    class _Session:
        def __init__(self):
            self.gets = []

        async def get(self, model, pk):
            self.gets.append(pk)
            return clip if pk == "c9" else None

    async def fake_members(_session, clip_id):
        return members

    monkeypatch.setattr(comic, "_clip_members", fake_members)

    fragment = SimpleNamespace(id="f2", clip_id="c9")
    got_clip, got_members, shot = await comic._fragment_clip_and_shot(_Session(), fragment)

    assert got_clip is clip
    assert got_members is members
    assert shot == {"shot_number": 2}
    # 单成员片段直接用第一条 shot；没有片段行则全空
    single = SimpleNamespace(id="f1", clip_id="c9")
    _, _, only_shot = await comic._fragment_clip_and_shot(_Session(), single)
    assert only_shot == {"shot_number": 1}
    orphan = SimpleNamespace(id="f3", clip_id=None)
    assert await comic._fragment_clip_and_shot(_Session(), orphan) == (None, [], None)


# ---------------------------------------------------------------- 项目级质检教训（qa_lessons）
_QLBLOCK = comic._qa_lessons_block
_QLOF = comic._qa_lessons_of


class _LessonsProject:
    def __init__(self, config_json=None):
        self.config_json = config_json


class _LessonsCtx:
    def __init__(self, project):
        self._project = project

    def param(self, _name):
        return "p1"

    class _Session:
        def __init__(self, outer):
            self._outer = outer

        async def get(self, _model, _pk):
            return self._outer._project

    @property
    def session(self):
        return self._Session(self)


def test_qa_lessons_of_parses_and_dedups():
    proj = _LessonsProject(
        {"qa_lessons": [{"note": "甲"}, {"note": "乙"}, {"note": "甲"}, "丙", 42, None]}
    )
    assert _QLOF(proj) == ["甲", "乙", "丙"]
    assert _QLOF(_LessonsProject({})) == []
    assert _QLOF(_LessonsProject(None)) == []
    assert _QLOF(None) == []


def test_qa_lessons_block_joins_and_caps():
    assert _QLBLOCK([]) == ""
    block = _QLBLOCK(["甲", "乙"])
    assert "【历史质检问题｜长期规避】" in block
    assert "甲；乙" in block
    long_block = _QLBLOCK(["长" * 400])
    assert len(long_block) < 280


@pytest.mark.asyncio
async def test_qa_lessons_record_appends_dedups_and_caps():
    proj = _LessonsProject(None)
    ctx = _LessonsCtx(proj)

    await comic._qa_lessons_record(ctx, "机位没锁死")
    await comic._qa_lessons_record(ctx, "机位没锁死")  # 去重
    await comic._qa_lessons_record(ctx, "背景多了路人")
    assert proj.config_json["qa_lessons"] == ["机位没锁死", "背景多了路人"]

    for i in range(12):
        await comic._qa_lessons_record(ctx, f"问题{i}")
    notes = list(proj.config_json["qa_lessons"])
    assert len(notes) == 10  # 封顶
    assert notes[-1] == "问题11"

    # 空白 / 无 project_id 都是 no-op（后者换一个有 param 返回 None 的 ctx）
    before = list(proj.config_json["qa_lessons"])
    await comic._qa_lessons_record(ctx, "   ")
    assert proj.config_json["qa_lessons"] == before

    class _NoPidCtx(_LessonsCtx):
        def param(self, _name):
            return None

    await comic._qa_lessons_record(_NoPidCtx(proj), "新问题")
    assert proj.config_json["qa_lessons"] == before


def test_compact_issues_maps_dedupes_and_caps():
    """质检问题压成去重后的紧凑指令；认不出类别的短句保留前 40 字。"""
    issues = [
        "画面人数与设定不符，背景多出一个路人",
        "背景路人数量太多，人数对不上",
        "人物与首帧参考不一致（发型漂移）",
        "三帧机位从全景推到近景",
        "这里是一段完全没规则的模型长分析，要截断到四十字以内。",
        "这里是一段完全没规则的模型长分析，要截断到四十字以内。",
    ]
    out = clip_qa.compact_issues(issues)
    assert len(out) == 2  # 最多两条
    assert "画面人数必须与分镜设定完全一致：除设定角色外，背景严禁出现任何人影、虚焦人形、剪影或路人" in out
    # 去重：机位 / 身份 / 长句都只留一条（长句被 max_items 截掉了）
    assert sum("机位必须完全静止" in item for item in out) <= 1
    assert all(len(item) <= 200 for item in out)


def test_compact_issues_fallback_truncates_unknown_text():
    out = clip_qa.compact_issues(["  无边无际的长句：" + "字" * 60])
    assert len(out) == 1
    assert out[0].startswith("无边无际的长句：")
    assert len(out[0]) <= 40


@pytest.mark.asyncio
async def test_check_image_reports_shot_size_failure(monkeypatch, tmp_path):
    """首帧质检新增景别判定：设定中景却全身入画 / 取景过宽 → false。"""
    image = tmp_path / "frame.jpg"
    image.write_bytes(b"\xff\xd8\xff\xd9")

    async def fake_chat(*_args, **_kwargs):
        return TextResult(
            json.dumps(_image_verdict(shot_size_ok=False, issues=["取景过宽，天花板入画"]))
        )

    monkeypatch.setattr(clip_qa, "ark_chat", fake_chat)

    result = await clip_qa.check_image(
        client=FakeClient(),
        model="agnes-3.0-flash",
        image_path=image,
        spec_text="中景，李巨基位于画面正中偏左。",
    )

    assert result is not None
    assert result.ok is False
    assert "画面取景与设定景别不符（人物全身入画或比例明显偏大偏小）" in result.issues
    assert "取景过宽，天花板入画" in result.issues


# ------------------------------------------------- 闸门的两个跳过条件
def _patch_gate_recording(monkeypatch, calls: list) -> None:
    """把闸门的外部依赖挡掉，并记下 check_clip 到底有没有被调用。"""

    async def fake_pick_model(_ctx, _scene):
        return SimpleNamespace(provider_key="ark", upstream_model="m")

    async def fake_check_clip(**_kwargs):
        calls.append(1)
        return clip_qa.ClipQAResult(ok=True, issues=[])

    monkeypatch.setattr(comic, "pick_model", fake_pick_model)
    monkeypatch.setattr(comic, "get_ark_client", lambda *_a, **_k: object())
    monkeypatch.setattr(comic.storage, "user_dir", lambda *_a, **_k: Path("qa"))
    monkeypatch.setattr(clip_qa, "check_clip", fake_check_clip)


async def _gate_once(monkeypatch, calls: list, *, task_type: str, project):
    _patch_gate_recording(monkeypatch, calls)
    ctx = _FakeCtx()
    ctx.task.task_type = task_type
    return await comic._clip_qa_gate(
        ctx,
        path=Path("clip.mp4"),
        spec_text="中景，固定镜头。",
        ref_url="",
        targets=[_FakeFragment()],
        label="片段 1",
        project=project,
    )






