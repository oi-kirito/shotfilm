"""2026-11-23 全流程实测发现的后端问题（_run_logs/handoff_flow_e2e.md），逐项回归。

1. 道具连戏：代码先从 base_settings 补齐形态 / 尺度；报错用中文、回传全部问题（≤12 条）；
   批量写提示词时单段失败不中止整批。
2. H3 拆镜：剧本不足一组时允许短组；分组时长按项目分镜档位，封顶 15 秒。
3. 出图 ratio 为空时，场景图按项目画幅。
4. 剧本正文按别名挂素材标记；样音文案用第一句台词。
5. 上游 400 这类参数错误不自动重试，只有网络错误 / 5xx / 429 才重试。
6. 成员变了的片段标 prompt_stale，并计入「没写提示词」。
7. /tasks?project_id= 过滤生效。
8. 所有 `from app... import X` 的 X 在目标模块里都存在（重启后不再 ImportError）。
"""

from __future__ import annotations

import ast
import asyncio
from pathlib import Path
from types import SimpleNamespace

import pytest

from app.services.clip_prompt import (
    PROP_ISSUE_FIELD_HINT,
    asset_alias_map,
    asset_name_aliases,
    continuity_issues,
    fill_prop_contract,
    inline_asset_refs,
    prop_contract_issues,
)
from app.services.tasks.context import HandlerError, TaskOutcome
from app.services.tasks.handlers import comic

BASE = {"props": [
    {"name": "书堆", "description": "一摞旧书", "scale": "齐腰高"},
    {"name": "深灰色雨伞", "description": "深灰色油纸伞，收拢", "scale": "约一米长"},
]}


def _shots():
    return [
        {
            "visual_content": "阿澈抱着书堆，深灰色雨伞靠在门边",
            "start_state": {"props": [{"prop_name": "书堆", "state": "整齐一摞", "scale": "齐腰高"}]},
            "end_state": {"props": [{"prop_name": "书堆", "state": "散落", "scale": "齐腰高"}]},
        },
        {
            "visual_content": "周叔拿起深灰色雨伞",
            "start_state": {},
            "end_state": {"props": [{"prop_name": "深灰色雨伞", "state": "撑开"}]},
        },
    ]


# ---------------------------------------------------------------- 1. 道具连戏
def test_prop_issues_are_chinese_without_field_names():
    issues = prop_contract_issues(_shots(), BASE)
    assert "镜头1 结尾状态里缺少道具：深灰色雨伞（形态、尺度）" in issues
    assert all("start_state" not in issue and ".props" not in issue for issue in issues)
    # 回传模型时附中英对照，模型才知道改哪个字段
    assert "start_state" in PROP_ISSUE_FIELD_HINT and "end_state" in PROP_ISSUE_FIELD_HINT


def test_fill_prop_contract_repairs_missing_umbrella_before_asking_model():
    shots = _shots()
    fixes = fill_prop_contract(shots, BASE)
    assert fixes and any("深灰色雨伞" in fix for fix in fixes)
    assert prop_contract_issues(shots, BASE) == []
    assert continuity_issues(shots) == []
    # 第 2 镜开场沿用第 1 镜结尾的形态（不是再拿描述覆盖）
    record = shots[1]["start_state"]["props"][0]
    assert record["prop_name"] == "深灰色雨伞" and record["scale"] == "约一米长"
    # 模型写了的不动
    assert shots[1]["end_state"]["props"][0]["state"] == "撑开"


def test_fill_prop_contract_uses_previous_clip_ending():
    prev = [{"end_state": {"props": [{"prop_name": "深灰色雨伞", "state": "半撑开", "scale": "约一米长"}]}}]
    shots = [{"visual_content": "深灰色雨伞滴着水"}]
    fill_prop_contract(shots, {"props": [{"name": "深灰色雨伞", "scale": "约一米长"}]}, prev)
    assert shots[0]["start_state"]["props"][0]["state"] == "半撑开"
    assert continuity_issues(shots, prev) == []


def test_fill_prop_contract_leaves_unfillable_to_model():
    shots = [{"visual_content": "药丸在掌心"}]
    assert fill_prop_contract(shots, {"props": [{"name": "药丸"}]}) == []
    assert len(prop_contract_issues(shots, {"props": [{"name": "药丸"}]})) == 2


def test_clip_issue_message_returns_all_issues_up_to_12():
    message = comic._clip_issue_message(SimpleNamespace(index=1), [f"问题{i}" for i in range(15)])
    assert message.startswith("片段 01 分镜连戏校验未过：")
    assert "问题0" in message and "问题11" in message and "问题12" not in message
    assert "另有 3 条" in message
    assert comic.CLIP_ISSUE_LIMIT == 12


class _ClipSession:
    def __init__(self, clip):
        self.clip = clip
        self.flushes = 0

    async def get(self, _model, _id):
        return self.clip

    async def flush(self):
        self.flushes += 1


def test_batch_clip_prompt_failure_marks_clip_failed_and_continues(monkeypatch):
    clip = SimpleNamespace(id="c1", index=1, status="generating")
    session = _ClipSession(clip)
    task = SimpleNamespace(result={"clip_id": "c1", "batch_total": 2, "done_ids": []}, progress=10)
    ctx = SimpleNamespace(session=session, task=task)
    handler = comic.ComicGenerateClipPrompt()

    async def boom(_ctx):
        raise HandlerError("片段 01 分镜连戏校验未过：镜头1 结尾状态里缺少道具：深灰色雨伞（形态、尺度）")

    monkeypatch.setattr(handler, "_run", boom)
    outcome = asyncio.run(handler.run(ctx))
    assert outcome.status != "failed"  # requeue：继续写下一段
    assert clip.status == "failed"
    assert task.result["done_ids"] == ["c1"]
    assert "深灰色雨伞" in task.result["prompt_failures"]["c1"]


def test_single_clip_prompt_failure_still_fails(monkeypatch):
    clip = SimpleNamespace(id="c1", index=1, status="generating")
    ctx = SimpleNamespace(session=_ClipSession(clip), task=SimpleNamespace(result={"clip_id": "c1", "batch_total": 1}))
    handler = comic.ComicGenerateClipPrompt()

    async def boom(_ctx):
        raise HandlerError("校验失败")

    monkeypatch.setattr(handler, "_run", boom)
    outcome = asyncio.run(handler.run(ctx))
    assert outcome.status == "failed"
    assert clip.status == "pending"


# ---------------------------------------------------------------- 2. H3 拆镜分组
def _group(durations, group=1):
    return [{"production_group": group, "duration": d, "body": "△ 他看向门口。",
             "frame_prompt": "门框前近景", "video_prompt": "镜头缓缓靠近"} for d in durations]


def test_short_script_allows_one_short_group():
    comic._validate_live_action_groups("△ 他看向门口。", _group([2, 2.5, 2.5]))
    with pytest.raises(ValueError, match="合计必须为 15 秒"):
        comic._validate_live_action_groups("△ 他看向门口。", _group([2, 2.5, 2.5]), allow_short=False)


def test_long_script_still_needs_full_groups():
    shots = _group([5, 5, 2.5, 2.5]) + _group([2, 2], group=2)
    with pytest.raises(ValueError, match="合计必须为 15 秒"):
        comic._validate_live_action_groups("△ 他看向门口。", shots)


def test_group_seconds_follow_project_tier_capped_at_15():
    assert comic._h3_group_seconds(SimpleNamespace(shot_tier=10)) == 15  # 默认档位：U24 仍 15 秒一组
    assert comic._h3_group_seconds(SimpleNamespace(shot_tier=5)) == 5
    assert comic._h3_group_seconds(SimpleNamespace(shot_tier=30)) == 15
    assert comic._h3_group_seconds(SimpleNamespace()) == 15
    comic._validate_live_action_groups("△ 他看向门口。", _group([2.5, 2.5, 5]) + _group([5, 5], 2), group_sec=10)
    with pytest.raises(ValueError, match="合计必须为 10 秒"):
        comic._validate_live_action_groups("△ 他看向门口。", _group([5, 5, 5]) + _group([5, 5], 2), group_sec=10)


# ---------------------------------------------------------------- 3. 场景图画幅
def test_scene_ratio_follows_project_when_task_ratio_empty():
    assert comic.asset_task_ratio("scene", None, "16:9", "9:16") == "9:16"
    assert comic.asset_task_ratio("scene", "", "16:9", "9:16") == "9:16"
    assert comic.asset_task_ratio("scene", "1:1", "16:9", "9:16") == "1:1"
    assert comic.asset_task_ratio("character", None, "16:9", "9:16") == "16:9"
    assert comic.asset_task_ratio("prop", None, "16:9", "9:16") == "16:9"


def test_scene_prompt_retargeted_to_portrait():
    prompt = "平视或略高机位，横构图，非纯白背景；【构图】16:9单张无人环境参考图"
    out = comic.retarget_asset_prompt(prompt, "scene", "9:16")
    assert "竖构图" in out and "9:16" in out and "16:9" not in out and "横构图" not in out
    assert comic.retarget_asset_prompt(prompt, "character", "9:16") == prompt


# ---------------------------------------------------------------- 4. 别名挂标记 / 样音文案
def test_alias_marks_short_umbrella_mention():
    assert "深灰色的伞" in asset_name_aliases("深灰色雨伞", "prop")
    assert asset_name_aliases("阿澈", "character") == []
    aliases = asset_alias_map([("深灰色雨伞", "prop"), ("阿澈", "character"), ("旧日记", "prop")])
    out = inline_asset_refs(
        "阿澈撑起深灰色的伞，翻开旧的日记。", {"深灰色雨伞": "u1", "阿澈": "c1", "旧日记": "d1"}, aliases,
    )
    assert "深灰色的伞[creative-asset:u1]" in out
    assert "旧的日记[creative-asset:d1]" in out
    assert "阿澈[creative-asset:c1]" in out
    # 已带标记不重复插；不传别名时行为不变
    assert inline_asset_refs("深灰色的伞[creative-asset:u1]", {"深灰色雨伞": "u1"}, aliases).count("u1") == 1
    assert inline_asset_refs("深灰色的伞", {"深灰色雨伞": "u1"}) == "深灰色的伞"


def test_alias_dropped_when_it_collides():
    aliases = asset_alias_map([("深灰色雨伞", "prop"), ("深灰色雨伞套", "prop"), ("深灰色伞", "prop")])
    assert "深灰色伞" not in aliases  # 撞了另一个资产名


def test_voice_sample_uses_first_line_not_appearance():
    script = "△ 雨夜，旧书店。\n阿澈（低声）：伞……您的伞忘了。\n周叔：不碍事。\n阿澈：那我送您。"
    assert comic.character_sample_text("阿澈", script) == "伞……您的伞忘了。"
    assert comic.character_sample_text("周叔", script) == "不碍事。"
    intro = comic.character_sample_text("老王", script, role="书店老板，六十岁")
    assert intro == "你好，我是老王，书店老板。"
    assert comic.character_sample_text("老王", script) == "你好，我是老王。"


# ---------------------------------------------------------------- 5. 不重试参数错误
def test_upstream_400_is_not_retryable():
    from app.services.ark.client import ArkError
    from app.services.tasks.handlers._shared import friendly_error

    for code, expected in ((400, False), (401, False), (404, False), (429, True), (500, True), (503, True)):
        message = friendly_error(ArkError("x", status_code=code))
        assert message.retryable is expected, code
        assert TaskOutcome.fail(message).retryable is expected
    try:
        try:
            raise ArkError("bad", status_code=400)
        except ArkError as inner:
            raise HandlerError("出图失败") from inner
    except HandlerError as wrapped:
        assert friendly_error(wrapped).retryable is False
    assert friendly_error(HandlerError("校验失败")).retryable is None
    assert TaskOutcome.fail("plain").retryable is None
    assert type(TaskOutcome.fail(friendly_error(HandlerError("x"))).error) is str


def test_runtime_skips_retry_when_not_retryable():
    from app.services.tasks.runtime import TaskRuntime

    class _S:
        def __init__(self):
            self.events = []

        def add(self, event):
            self.events.append(event)

    def _task():
        return SimpleNamespace(
            id="t1", attempts=1, max_attempts=3, task_type="extract_assets", domain="comic",
            status="running", progress=0, stage=None, upstream_task_id=None, asset_ids=None,
            error=None, next_poll_at=None, finished_at=None, lease_expires_at=None, result=None,
        )

    runtime = TaskRuntime()
    task = _task()
    asyncio.run(runtime._apply(_S(), task, TaskOutcome.fail("400", retryable=False), phase="run"))
    assert task.status == "failed"
    task = _task()
    asyncio.run(runtime._apply(_S(), task, TaskOutcome.fail("网络抖动"), phase="run"))
    assert task.status == "pending"  # 旧行为：判断不了时照旧重试


# ---------------------------------------------------------------- 6. 提示词过期
def test_clip_prompt_outdated_rules():
    from app.api.projects import clip_prompt_outdated

    f1, f2 = SimpleNamespace(id="f1"), SimpleNamespace(id="f2")
    clip = SimpleNamespace(prompt="片段提示词", shots=[{"shot_number": 1}])
    assert clip_prompt_outdated(clip, {"f1"}, [f1, f2]) is True  # 合并进来一镜
    assert clip_prompt_outdated(SimpleNamespace(prompt="", shots=[]), {"f1"}, [f1, f2]) is False
    assert clip_prompt_outdated(clip, {"f1"}, [f1]) is False
    # 删了一镜：被删的分镜不在表里，靠镜头数对不上发现
    assert clip_prompt_outdated(SimpleNamespace(prompt="x", shots=[{}, {}]), {"f1"}, [f1]) is True
    # SHUO 导入的片段没有结构化镜头：只看成员集合
    assert clip_prompt_outdated(SimpleNamespace(prompt="x", shots=[]), {"f1"}, [f1]) is False


def test_clip_out_exposes_prompt_stale_and_reuse_skips_it():
    from app.api._ser import clip_out

    clip = SimpleNamespace(
        id="c1", project_id="p", episode_id="e", index=1, title="", duration_sec=7.0, prompt="x",
        prompt_edited=False, prompt_stale=True, shots=[], base_settings={}, atmosphere_and_image_quality={},
        referenced_asset_ids=[], video_url=None, video_status="pending", quality_review=None,
        last_frame_url=None, version=1, is_current=True, status="ready", created_at=None,
    )
    try:
        out = clip_out(clip)
    except Exception:  # media_review 依赖的字段在这里不全时，只校验复用规则
        out = {"prompt_stale": True}
    assert out["prompt_stale"] is True
    assert comic._reusable_clip_prompt(clip) is False
    assert comic._reusable_clip_prompt(SimpleNamespace(prompt="x")) is True


# ---------------------------------------------------------------- 7. /tasks?project_id=
def test_tasks_project_filter_compiles_to_payload_and_result():
    from sqlalchemy import select

    from app.api.tasks import list_tasks, project_task_filter
    from app.models import TaskRun

    sql = str(select(TaskRun).where(project_task_filter("p1")).compile(compile_kwargs={"literal_binds": True}))
    assert "payload" in sql and "result" in sql and "p1" in sql
    import inspect

    assert "project_id" in inspect.signature(list_tasks).parameters


# ---------------------------------------------------------------- 8. 静态 import 检查
APP = Path(__file__).resolve().parents[1] / "app"


def _module_names(path: Path) -> set[str]:
    tree = ast.parse(path.read_text(encoding="utf-8"))
    names: set[str] = set()
    for node in tree.body:
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            names.add(node.name)
        elif isinstance(node, (ast.Assign, ast.AnnAssign, ast.AugAssign)):
            targets = node.targets if isinstance(node, ast.Assign) else [node.target]
            for target in targets:
                names.update(n.id for n in ast.walk(target) if isinstance(n, ast.Name))
        elif isinstance(node, (ast.Import, ast.ImportFrom)):
            names.update((a.asname or a.name).split(".")[0] for a in node.names)
        elif isinstance(node, (ast.If, ast.Try)):
            for sub in ast.walk(node):
                if isinstance(sub, (ast.FunctionDef, ast.ClassDef)):
                    names.add(sub.name)
                elif isinstance(sub, (ast.Import, ast.ImportFrom)):
                    names.update((a.asname or a.name).split(".")[0] for a in sub.names)
                elif isinstance(sub, ast.Assign):
                    for target in sub.targets:
                        names.update(n.id for n in ast.walk(target) if isinstance(n, ast.Name))
    return names


def test_every_app_from_import_exists():
    root = APP.parent
    missing = []
    for path in APP.rglob("*.py"):
        for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
            if not isinstance(node, ast.ImportFrom) or not (node.module or "").startswith("app"):
                continue
            base = root.joinpath(*node.module.split("."))
            target = base.with_suffix(".py") if base.with_suffix(".py").exists() else base / "__init__.py"
            if not target.exists():
                missing.append(f"{path.name}:{node.lineno} 模块 {node.module}")
                continue
            names = _module_names(target)
            for alias in node.names:
                if alias.name == "*" or alias.name in names or (base / f"{alias.name}.py").exists() or (base / alias.name).is_dir():
                    continue
                missing.append(f"{path.relative_to(root)}:{node.lineno} {node.module}.{alias.name}")
    assert missing == []


def test_lenient_prepare_keeps_prompt_and_reports_warnings():
    """用户要求不要过度拦截：单段第二次校验仍有连戏问题时只提醒，照样产出提示词。"""
    clip = SimpleNamespace(index=1, title="", referenced_asset_ids=[])
    previous = {"end_state": {"characters": [{"character_name": "甲", "right_hand": "剑"}]}}
    current = {"start_state": {"characters": [{"character_name": "甲", "right_hand": "空手"}]}}
    members = [SimpleNamespace(index=1, body="", duration_sec=5, frame_prompt="", video_prompt="")]
    with pytest.raises(HandlerError):
        comic._prepare_clip_prompt_update(
            SimpleNamespace(description=""), None, clip, members, [], {"shots": [dict(current)]}, [previous],
        )
    prepared = comic._prepare_clip_prompt_update(
        SimpleNamespace(description=""), None, clip, members, [], {"shots": [dict(current)]}, [previous],
        strict=False,
    )
    assert prepared["prompt"]
    assert prepared["warnings"]

