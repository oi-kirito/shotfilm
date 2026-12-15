"""U24 快速英文编译 + 缓存 / 预编译（h3_fast_compile、h3_compile_cache、handlers/h3_precompile）。

不调真实模型：chat 与旧整段编译都用假函数替换；缓存目录用 tmp_path。
"""

from __future__ import annotations

import json
import re
import time
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace

import pytest

from app.services import h3_compile_cache as cache
from app.services import h3_fast_compile as fast
from app.services import production_prompts

SAMPLE = (Path(__file__).parent / "fixtures" / "h3_sample_clip_source.txt").read_text(encoding="utf-8")
PICTURES = ["a.png", "b.png", "c.png", "d.png"]


def _english(unit: dict) -> str:
    text = unit["text"]
    tags = " ".join(dict.fromkeys(re.findall(r"<(?:Subject|Picture|Audio|Video) \d+>", text)))
    tokens = " ".join(dict.fromkeys(re.findall(r"⟦T\d+⟧", text)))
    base = "a medium shot of the counter" if unit.get("lead") == "cut_to" else "A calm English sentence"
    return f"{base} {tags} {tokens}".strip() + "."


class FakeChat:
    """按请求里的单元回英文；可指定某些单元第一次回中文，或整体回演示素材。"""

    def __init__(self, *, bad_once: set[str] | None = None, mock: bool = False, always_bad: bool = False):
        self.calls: list[dict] = []
        self.bad_once = set(bad_once or ())
        self.mock = mock
        self.always_bad = always_bad

    async def __call__(self, client, *, model, messages, **kwargs):
        content = messages[1]["content"]
        data = json.loads(content.split("\n\n")[0])
        ids = [unit["id"] for unit in data["units"]]
        self.calls.append({"ids": ids, "repair": "failed validation" in content,
                           "context": "Read-only context" in content})
        if self.mock:
            return SimpleNamespace(text="{}", raw={"mock": True}, usage=None)
        out = {}
        for unit in data["units"]:
            if self.always_bad or unit["id"] in self.bad_once:
                self.bad_once.discard(unit["id"])
                out[unit["id"]] = "还有中文没翻译"
            else:
                out[unit["id"]] = _english(unit)
        return SimpleNamespace(text=json.dumps(out), raw={}, usage={"total_tokens": 1})


@pytest.fixture(autouse=True)
def isolated_cache(tmp_path, monkeypatch):
    monkeypatch.setenv("SHOTFILM_H3_CACHE_DIR", str(tmp_path / "h3"))


def test_plan_splits_units_and_parallel_groups():
    plan = fast.FastPlan(SAMPLE)
    kinds = [unit["type"] for unit in plan.units.values()]
    assert kinds.count("shot") == 3 and kinds.count("sound") == 1 and kinds.count("phrase") == 4
    assert fast.unit_groups(plan, parallel=True) == [["s1"], ["s2"], ["s3"], ["t1", "t2", "t3", "t4", "a1"]]
    assert fast.unit_groups(plan, parallel=False) == [list(plan.units)]


def test_problems_catch_unsafe_units():
    plan = fast.FastPlan(SAMPLE)
    good = {unit_id: _english(unit) for unit_id, unit in plan.units.items()}
    assert plan.problems(good) == {}
    shot = "s1"
    cases = {
        "还有中文": "untranslated Chinese",
        good[shot] + " <Picture 9>": "added a reference tag",
        good[shot] + " <d>hi</d>": "dialogue",
        good[shot] + " At 00:03 she turns.": "MM:SS",
        good[shot] + " Render the scene with subtitles.": "subtitles",
    }
    for value, expected in cases.items():
        issues = plan.problems({**good, shot: value})
        assert expected in issues[shot]
    assert plan.problems({**good, shot: "还有中文"}, unit_ids=["a1"]) == {}


@pytest.mark.asyncio
async def test_parallel_compile_repairs_only_the_failed_shot(monkeypatch):
    fake = FakeChat(bad_once={"s2"})
    monkeypatch.setattr(fast, "chat", fake)
    text, stats = await fast.compile_workbench_fast(SAMPLE, 4, None, "m", h3_system="SYS", parallel=True)
    assert stats["mode"] == "fast-parallel" and stats["requests"] == 4 and stats["calls"] == 5
    assert stats["repaired"] == ["s2"]
    repairs = [call for call in fake.calls if call["repair"]]
    assert [call["ids"] for call in repairs] == [["s2"]]
    assert all(call["context"] for call in fake.calls if len(call["ids"]) == 1)
    for label in ("[Shot 1]", "[Shot 2]", "[Shot 3]"):
        assert label in text
    # 对白整句由代码保留，不经过模型
    for line in re.findall(r"<d>.*?</d>", SAMPLE):
        assert line in text


@pytest.mark.asyncio
async def test_background_compile_uses_one_request(monkeypatch):
    fake = FakeChat()
    monkeypatch.setattr(fast, "chat", fake)
    _text, stats = await fast.compile_workbench_fast(SAMPLE, 4, None, "m", h3_system="SYS", parallel=False)
    assert stats["mode"] == "fast" and len(fake.calls) == 1


def test_compile_key_tracks_every_input_but_not_frames():
    system = fast.fast_system("SYS", live_action=False)
    key = fast.compile_key(SAMPLE, PICTURES, system, ["林川"], False)
    assert key == fast.compile_key(SAMPLE, list(PICTURES), system, ["林川"], False)
    assert key != fast.compile_key(SAMPLE, list(reversed(PICTURES)), system, ["林川"], False)
    assert key != fast.compile_key(SAMPLE, PICTURES[:3], system, ["林川"], False)
    assert key != fast.compile_key(SAMPLE, PICTURES[:3] + ["e.png"], system, ["林川"], False)
    assert key != fast.compile_key(SAMPLE, PICTURES, system + "x", ["林川"], False)
    assert key != fast.compile_key(SAMPLE, PICTURES, fast.fast_system("SYS", live_action=True), ["林川"], True)
    assert key != fast.compile_key(SAMPLE + " ", PICTURES, system, ["林川"], False)
    # 角色名顺序不影响（数据库查询顺序不保证）
    assert fast.compile_key(SAMPLE, PICTURES, system, ["a", "b"], False) == fast.compile_key(
        SAMPLE, PICTURES, system, ["b", "a"], False)


async def _cached(**kwargs):
    defaults = dict(client=None, model="m", h3_system="SYS", known_names=[], live_action=False, clip_id="c1")
    return await cache.compile_workbench_cached(SAMPLE, PICTURES, **{**defaults, **kwargs})


@pytest.mark.asyncio
async def test_cache_hit_skips_model(monkeypatch):
    fake = FakeChat()
    monkeypatch.setattr(fast, "chat", fake)
    first, info = await _cached()
    assert info["mode"] == "fast-parallel"
    assert cache.compile_state(info["key"], "c1") == {"state": "ready"}
    calls = len(fake.calls)
    second, info2 = await _cached()
    assert info2["mode"] == "cache" and second == first and len(fake.calls) == calls


@pytest.mark.asyncio
async def test_stale_cached_prompt_is_recompiled(monkeypatch):
    fake = FakeChat()
    monkeypatch.setattr(fast, "chat", fake)
    _prompt, info = await _cached()
    cache.cache_put(info["key"], "garbage")
    _prompt, info2 = await _cached()
    assert info2["mode"] == "fast-parallel"


@pytest.mark.asyncio
async def test_fast_failure_falls_back_to_legacy(monkeypatch):
    monkeypatch.setattr(fast, "chat", FakeChat(always_bad=True))
    legacy_calls = []

    async def legacy(source, count, client, model, **kwargs):
        legacy_calls.append(kwargs["system_prompt"])
        return "LEGACY"

    monkeypatch.setattr(production_prompts, "compile_workbench_h3", legacy)
    prompt, info = await _cached(legacy_system="LEGACY-SYSTEM", clip_id="c2")
    assert prompt == "LEGACY" and info["mode"] == "legacy" and legacy_calls == ["LEGACY-SYSTEM"]
    assert "fast_error" in info


@pytest.mark.asyncio
async def test_mock_text_model_is_not_retried_with_legacy(monkeypatch):
    monkeypatch.setattr(fast, "chat", FakeChat(mock=True))

    async def legacy(*_args, **_kwargs):
        raise AssertionError("演示素材时不应再跑整段编译")

    monkeypatch.setattr(production_prompts, "compile_workbench_h3", legacy)
    with pytest.raises(ValueError, match="演示素材"):
        await _cached(clip_id="c3")
    key = fast.compile_key(SAMPLE, PICTURES, fast.fast_system("SYS", live_action=False), [], False)
    state = cache.compile_state(key, "c3")
    assert state["state"] == "failed" and "演示素材" in state["error"]


@pytest.mark.asyncio
async def test_old_task_cache_is_still_used(monkeypatch):
    fake = FakeChat()
    monkeypatch.setattr(fast, "chat", fake)
    good, _ = await _cached(h3_system="OTHER", clip_id=None)
    calls = len(fake.calls)

    async def lookup():
        return good

    prompt, info = await _cached(h3_system="OTHER2", legacy_lookup=lookup, clip_id=None)
    assert info["mode"] == "legacy-cache" and prompt == good and len(fake.calls) == calls


@pytest.mark.asyncio
async def test_draft_without_chinese_uses_legacy_compiler(monkeypatch):
    plan = fast.FastPlan(SAMPLE)
    english = plan.fill({unit_id: _english(unit) for unit_id, unit in plan.units.items()})
    with pytest.raises(ValueError, match="没有需要翻译"):
        await fast.compile_workbench_fast(english, 4, None, "m", h3_system="SYS")


def test_precompile_payload_merges_and_debounces():
    merged = cache.merge_precompile_payload(
        {"clip_ids": ["a", "b"]}, project_id="p", episode_id="e", clip_ids=["b", "c"])
    assert merged["clip_ids"] == ["a", "b", "c"]
    now = datetime(2026, 11, 23, tzinfo=timezone.utc)
    assert cache.debounced_run_at(now, 6) > cache.debounced_run_at(now, 0)


def test_compile_state_expires_stale_markers():
    cache.clip_status_put("c9", state="compiling", key="k9")
    assert cache.compile_state("k9", "c9") == {"state": "compiling"}
    assert cache.compile_state("k9", "c9", now=time.time() + 700) == {"state": "missing"}
    assert cache.compile_state("other", "c9") == {"state": "missing"}
    cache.clip_status_put("c10", state="queued", task_id="t")
    assert cache.compile_state("any", "c10")["state"] == "queued"
    assert cache.compile_state("any", "c10", now=time.time() + 3600) == {"state": "missing"}


def test_precompile_only_for_text_compiled_h3_workflows():
    from app.services.tasks.handlers import h3_precompile as pre

    assert pre.needs_text_compile({})
    assert pre.needs_text_compile({"prompt_optimizer": "text_api"})
    assert not pre.needs_text_compile({"first_frame": "9"})
    assert not pre.needs_text_compile({"prompt_optimizer": "workbench"})
    assert not pre.needs_text_compile({"prompt_optimizer": "local_vision"})
    project = SimpleNamespace(config_json={"video_model": "__comfy_workflow__:w1",
                                           "episode_video_models": {"e2": "__comfy_workflow__:w2"}})
    assert pre.video_target(project, "e1") == "__comfy_workflow__:w1"
    assert pre.video_target(project, "e2") == "__comfy_workflow__:w2"
    assert pre.video_target(project, "e2", {"video_generation": "ark:x"}) == "ark:x"


def test_precompile_handler_is_registered():
    from app.services.tasks.registry import get_handler
    import app.services.tasks.handlers  # noqa: F401

    assert get_handler("comic", cache.PRECOMPILE_TASK_TYPE) is not None
