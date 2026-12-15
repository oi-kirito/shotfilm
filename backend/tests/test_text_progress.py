"""文本任务进度：预计耗时（类型 + 输入长度 + 实测滑动平均）、多段区间折算、只升不降、节流写库。

剧本分析 / 拆镜 / 片段提示词在等文本模型整段返回时拿不到上游进度，以前一直停在 1%。
这里只测纯函数和 text_wait 的写库节奏（_write 打桩，不碰数据库）。
"""

import asyncio

import pytest

from app.services.tasks import progress as prog


class FakeClock:
    def __init__(self) -> None:
        self.now = 1000.0

    def __call__(self) -> float:
        return self.now


@pytest.fixture(autouse=True)
def _clean_speed():
    prog._text_speed.clear()
    yield
    prog._text_speed.clear()


# ---------------------------------------------------------------- 预计耗时
def test_default_seconds_grow_with_input_size():
    short = prog.default_text_seconds("analyze", chars=1000)
    long = prog.default_text_seconds("analyze", chars=12000)
    assert 20 <= short < long <= 600
    # 3 千字的剧本分析约 30 秒（12:25 实测约 30 秒）
    assert 25 <= prog.default_text_seconds("analyze", chars=3000) <= 35
    assert prog.default_text_seconds("clip_prompt", units=8) > prog.default_text_seconds("clip_prompt", units=2)
    # 未知类型、非法输入都有兜底
    assert prog.default_text_seconds("whatever") == prog.DEFAULT_TEXT_SECONDS
    assert prog.default_text_seconds("analyze", chars="abc") == prog.default_text_seconds("analyze")


def test_expected_seconds_mock_and_observed_average():
    assert prog.expected_text_seconds("analyze", chars=3000, mock=True) == 3.0
    base = prog.expected_text_seconds("analyze", chars=3000, model="gpt-6.2-sol")
    assert base == prog.default_text_seconds("analyze", chars=3000)
    prog.record_text_seconds("analyze", base * 2, chars=3000, model="gpt-6.2-sol")
    assert prog.expected_text_seconds("analyze", chars=3000, model="gpt-6.2-sol") == pytest.approx(base * 2)
    # 系数按「实测 / 默认估算」记：换个长度也跟着变慢
    assert prog.expected_text_seconds("analyze", chars=6000, model="gpt-6.2-sol") == pytest.approx(
        prog.default_text_seconds("analyze", chars=6000) * 2
    )
    # 再来一次快的：滑动平均，不是直接覆盖
    prog.record_text_seconds("analyze", base, chars=3000, model="gpt-6.2-sol")
    assert base < prog.expected_text_seconds("analyze", chars=3000, model="gpt-6.2-sol") < base * 2
    # 别的模型没测过时用该类型总体系数
    assert prog.expected_text_seconds("analyze", chars=3000, model="other") > base


def test_record_ignores_instant_and_bad_values():
    prog.record_text_seconds("analyze", 0.3, chars=3000)  # 演示 / 缓存命中秒回
    prog.record_text_seconds("analyze", "x")
    prog.record_text_seconds("", 30)
    assert prog._text_speed == {}
    prog.record_text_seconds("analyze", 10_000, chars=3000)  # 极端值被夹住
    assert prog._text_speed["analyze|"] == prog._SPEED_MAX


# ---------------------------------------------------------------- 进度曲线
@pytest.mark.parametrize("expected", [3, 10, 30, 90])
def test_phase_progress_single_task_is_monotonic_and_capped(expected):
    values = [prog.phase_progress(t / 4, expected) for t in range(0, expected * 4 * 6)]
    assert values[0] == prog.TEXT_START
    assert all(b >= a for a, b in zip(values, values[1:]))
    assert max(values) <= prog.ESTIMATE_CAP
    assert prog.phase_progress(expected / 2, expected) >= 35  # 等一半时明显在走
    assert prog.phase_progress(expected * 1000, expected) == prog.ESTIMATE_CAP


def test_phase_progress_batch_units():
    # 8 个片段占 [6, 100]：第 3 段（done=2）从 29 起，永远到不了第 4 段的起点之外
    lo = prog.phase_progress(0, 20, lo=6, hi=100, done=2, total=8)
    hi = prog.phase_progress(9999, 20, lo=6, hi=100, done=2, total=8)
    assert lo == 29
    assert 29 < hi <= 41
    assert prog.phase_progress(5, 20, lo=6, hi=100, done=8, total=8) == 100
    assert prog.phase_progress(5, 20, lo=6, hi=100, done=7, total=8) <= 99
    assert prog.phase_progress(5, 20, lo=50, hi=40) == 50  # hi < lo 按 lo


def test_analyze_phases_never_go_back():
    """分块通读 4 块 → 分析大纲 → 逐集写 3 集，整条进度只升不降，最后 100。"""
    seq: list[int] = []
    for k in range(4):
        for t in range(0, 60):
            seq.append(prog.phase_progress(t, 15, lo=prog.TEXT_START, hi=30, done=k, total=4))
    for t in range(0, 120):
        seq.append(prog.phase_progress(t, 30, lo=30, hi=40))
    for k in range(3):
        for t in range(0, 60):
            seq.append(prog.phase_progress(t, 20, lo=40, hi=100, done=k, total=3))
    seq.append(100)
    assert seq[0] == prog.TEXT_START
    assert all(b >= a for a, b in zip(seq, seq[1:]))


def test_concurrent_progress():
    assert prog.concurrent_progress(0, 4, [], 28) == 0
    assert prog.concurrent_progress(1, 4, [], 28) == 25
    with_running = prog.concurrent_progress(1, 4, [14, 28], 28)
    assert 25 < with_running < 75
    assert prog.concurrent_progress(4, 4, [10], 28) == 100
    assert prog.concurrent_progress(3, 4, [9999, 9999, 9999], 28) <= 99  # 多余的在跑项不计


def test_stage_text_is_chinese_rounded_and_stable():
    assert prog.text_wait_stage(1, 29, "正在分析剧本") == "正在分析剧本 · 预计约 30 秒"
    assert prog.text_wait_stage(1, 12, "正在写第 3/8 段提示词") == "正在写第 3/8 段提示词 · 预计约 12 秒"
    assert prog.text_wait_stage(2, 29, "x") == prog.text_wait_stage(28, 29, "x")  # 不随秒数跳动
    assert prog.text_wait_stage(30, 29, "正在分析剧本") == "正在分析剧本 · 比预计慢，请稍候"


# ---------------------------------------------------------------- TextProgress
def test_text_progress_steps_and_floor():
    clock = FakeClock()
    tp = prog.TextProgress(label="正在分析剧本", kind="analyze", chars=3000, clock=clock, floor=3)
    assert tp.compute()[0] == prog.TEXT_START
    clock.now += tp.expected
    value, stage = tp.compute()
    assert 70 <= value <= prog.ESTIMATE_CAP
    assert stage.startswith("正在分析剧本")
    # 进入下一阶段（区间更低）也不倒退：last 保持住
    tp.step(label="正在写第 1/3 集剧本", kind="episode_script", lo=40, hi=100, done=0, total=3)
    assert tp.compute()[0] == value
    assert tp.at_least(10) == value
    assert tp.at_least(100) == 100
    assert tp.at_least("bad") == value
    # 计时随 step 重置
    assert tp.elapsed == 0


def test_text_progress_record_skips_mock():
    clock = FakeClock()
    tp = prog.TextProgress(label="x", kind="analyze", mock=True, clock=clock)
    clock.now += 30
    tp.record()
    assert prog._text_speed == {}
    live = prog.TextProgress(label="x", kind="analyze", chars=3000, model="m", clock=clock)
    clock.now += 45
    live.record()
    assert prog._text_speed["analyze|m"] == pytest.approx(45 / prog.default_text_seconds("analyze", chars=3000))


# ---------------------------------------------------------------- text_wait 写库节奏
@pytest.mark.asyncio
async def test_text_wait_writes_monotonic_and_records(monkeypatch):
    writes: list[tuple[int, str]] = []

    async def fake_write(self, progress, stage):
        writes.append((progress, stage))

    monkeypatch.setattr(prog.ProgressTicker, "_write", fake_write)
    tp = prog.TextProgress(label="正在写第 1/2 段提示词", kind="clip_prompt", units=2, model="m",
                           lo=6, hi=100, total=2)
    tp.expected = 1.0
    async with prog.text_wait("t1", tp, floor=10, label="正在写第 1/2 段提示词"):
        tp.expected = 1.0  # step() 会按类型重算，这里压短方便测
        await asyncio.sleep(1.2)
    assert writes, "等待期间至少写一次"
    values = [p for p, _ in writes]
    assert values[0] >= 10  # floor：不低于任务已有进度
    assert all(b >= a for a, b in zip(values, values[1:]))
    assert all(v < 100 for v in values)
    assert "提示词" in writes[-1][1]
    assert "clip_prompt|m" in prog._text_speed  # 成功后记了实测耗时


@pytest.mark.asyncio
async def test_text_wait_failure_keeps_progress_and_skips_record(monkeypatch):
    writes = []

    async def fake_write(self, progress, stage):
        writes.append(progress)

    monkeypatch.setattr(prog.ProgressTicker, "_write", fake_write)
    tp = prog.TextProgress(label="正在分析剧本", kind="analyze", model="m")
    with pytest.raises(RuntimeError):
        async with prog.text_wait("t2", tp):
            await asyncio.sleep(1.1)
            raise RuntimeError("upstream 502")
    assert writes and tp.last >= prog.TEXT_START
    assert prog._text_speed == {}


@pytest.mark.asyncio
async def test_text_wait_mock_does_not_touch_database(monkeypatch):
    async def boom(self, progress, stage):  # pragma: no cover - 不应被调用
        raise AssertionError("演示模式不应写库")

    monkeypatch.setattr(prog.ProgressTicker, "_write", boom)
    tp = prog.TextProgress(label="x", kind="chat", mock=True)
    async with prog.text_wait("t3", tp) as ticker:
        assert ticker is None
