"""生图任务进度：估算 + 节流写库。

为什么需要它：同步出图是「一次 HTTP 请求等结果」，上游在等待期间不报任何进度；
handler 的返回值又要等 run() 结束才由运行时一次性落库。于是整段出图期间
TaskRun.progress 一直是 0，完成时才从 0 跳到 100。

这里做两件事：
1. 纯函数给出**估算**进度（不是上游真实进度）：提交时 SUBMIT_PROGRESS，等待期间按
   「已等待时间 / 该模型预计耗时」平滑推进，封顶 ESTIMATE_CAP，完成才 100。
   批量出图按「已完成张数 + 当前这张的估算」/ 总张数。上游报了真实进度就用真实值。
2. `ProgressTicker` 在 run() 等上游期间，用**独立会话**节流写回 progress / stage
   （至少间隔 WRITE_INTERVAL_SEC，且只有数值或文案变化才写），写库条件保证只进不退。
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import math
import time
from collections.abc import Callable

from app.config import get_settings

logger = logging.getLogger(__name__)

# 提交上游时的起点：让用户一眼看到「已经在跑」而不是 0%
SUBMIT_PROGRESS = 8
# 估算进度的上限：剩下的 10% 留给真实完成（下载、入库），估算永远不会自己走到 100
ESTIMATE_CAP = 90
# 到达「预计耗时」那一刻，估算走完 [start, cap] 区间的这个比例；之后渐近逼近 cap
_KNEE = 0.85
# 超出预计耗时后逼近上限的速度（越大越快）
_TAIL_RATE = 1.2
# 写库节流：同一任务两次写入的最小间隔（秒）
WRITE_INTERVAL_SEC = 1.5

# 预计耗时（秒）。只是估算起点 —— 跑过一次后会用该模型的实测耗时（指数平均）替代。
DEFAULT_IMAGE_SECONDS = 30.0
_MIN_EXPECTED = 3.0
_MAX_EXPECTED = 600.0
# 按模型名关键字匹配（先匹配先用，越具体的放越前面）
_MODEL_SECONDS: tuple[tuple[str, float], ...] = (
    ("seedream-3", 15.0),
    ("seedream", 25.0),
    ("seededit", 20.0),
    ("gpt-image", 60.0),
    ("dall-e", 30.0),
    ("flux", 20.0),
    ("nano-banana", 20.0),
    ("gemini", 20.0),
    ("imagen", 20.0),
    ("midjourney", 60.0),
    ("qwen", 25.0),
    ("kolors", 20.0),
    ("jimeng", 30.0),
)
# 按出图协议（同一模型走不同通道耗时差别很大）
_PROTOCOL_SECONDS = {
    "muse2api": 90.0,
    "media": 45.0,
    "grsai": 60.0,
}
# 实测耗时（进程内，重启后回到默认表）：key = 模型名小写
_observed: dict[str, float] = {}
_EMA_ALPHA = 0.3


def _clamp(value: float, lo: float, hi: float) -> float:
    return max(lo, min(hi, value))


def estimate_progress(
    elapsed_sec: float,
    expected_sec: float,
    *,
    start: int = SUBMIT_PROGRESS,
    cap: int = ESTIMATE_CAP,
) -> int:
    """按已等待时间估算单张图的进度（估算值，不是上游真实进度）。

    - elapsed=0 → start；elapsed=expected → start + 85%·(cap-start)；
    - 之后按指数渐近逼近 cap，永远不超过 cap；
    - 对 elapsed 单调不减（同一 expected 下）。
    """
    if cap < start:
        cap = start
    expected = expected_sec if expected_sec and expected_sec > 0 else DEFAULT_IMAGE_SECONDS
    ratio = max(0.0, float(elapsed_sec or 0.0)) / expected
    span = cap - start
    if ratio <= 1.0:
        value = start + span * _KNEE * ratio
    else:
        value = start + span * (_KNEE + (1 - _KNEE) * (1 - math.exp(-(ratio - 1.0) * _TAIL_RATE)))
    return int(_clamp(math.floor(value + 1e-9), start, cap))


def batch_progress(done: int, total: int, current: float = 0, *, cap: int = 99) -> int:
    """批量出图的整体进度：(已完成张数 + 当前这张的进度/100) / 总张数。

    current 是当前这张的 0-100 进度（估算或真实）。全部完成才返回 100；
    没完成时最多 cap（默认 99），避免「100% 了却还在跑」。
    """
    total = max(1, int(total or 1))
    done = int(_clamp(int(done or 0), 0, total))
    if done >= total:
        return 100
    inner = _clamp(float(current or 0), 0.0, 100.0) / 100.0
    value = (done + inner) / total * 100.0
    return int(_clamp(math.floor(value + 1e-9), 0, cap))


def expected_image_seconds(
    model: str | None,
    protocol: str | None = None,
    *,
    mock: bool = False,
    override: float | None = None,
) -> float:
    """该模型预计出一张图要多少秒（估算）。

    优先级：演示模式 → 模型配置里显式给的 → 本进程实测平均 → 协议默认 → 模型关键字 → 30 秒。
    """
    if mock:
        return _MIN_EXPECTED
    try:
        if override and float(override) > 0:
            return _clamp(float(override), _MIN_EXPECTED, _MAX_EXPECTED)
    except (TypeError, ValueError):
        pass
    key = (model or "").strip().lower()
    if key and key in _observed:
        return _observed[key]
    proto = (protocol or "").strip().lower()
    if proto in _PROTOCOL_SECONDS:
        return _PROTOCOL_SECONDS[proto]
    for needle, seconds in _MODEL_SECONDS:
        if needle in key:
            return seconds
    return DEFAULT_IMAGE_SECONDS


def expected_seconds_override(entry) -> float | None:
    """模型条目 capabilities.expected_seconds（后台可选配置）：显式指定该模型出一张图的预计秒数。"""
    caps = getattr(entry, "capabilities", None)
    if isinstance(caps, dict):
        try:
            value = float(caps.get("expected_seconds") or 0)
        except (TypeError, ValueError):
            return None
        return value if value > 0 else None
    return None


def record_image_seconds(model: str | None, seconds: float) -> None:
    """记录一次成功出图的实测耗时，下一次估算更贴近这个模型的真实速度。"""
    key = (model or "").strip().lower()
    if not key or not seconds or seconds <= 0:
        return
    seconds = _clamp(float(seconds), _MIN_EXPECTED, _MAX_EXPECTED)
    prev = _observed.get(key)
    _observed[key] = seconds if prev is None else prev + _EMA_ALPHA * (seconds - prev)


def image_wait_stage(elapsed_sec: float, expected_sec: float, *, prefix: str = "正在生成") -> str:
    """等待期间的中文文案。文案只在越过预计耗时时变一次，不随秒数跳动 ——
    运行时的「无进展保护」靠 progress/stage 是否变化判断卡死，不能被一直刷新的文案骗过。
    """
    if elapsed_sec <= expected_sec:
        return f"{prefix} · 预计约 {int(round(expected_sec))} 秒"
    return f"{prefix} · 比预计慢，请稍候"


# 等待写库的最长时间：数据库忙（SQLite 写锁 / PG 行锁）时宁可跳过这一跳，也不拖住出图
_WRITE_TIMEOUT_SEC = 5.0

ProgressCompute = Callable[[float, "int | None"], "tuple[int, str]"]


def image_item_progress(
    elapsed: float, real: int | None, expected_sec: float, *, label: str = "正在生成",
) -> tuple[int, str]:
    """单张图的 (进度, 文案)。

    上游报了真实进度（real 0-100）就映射进 [SUBMIT_PROGRESS, ESTIMATE_CAP]；
    没报就按耗时估算（estimate_progress）。
    """
    if real is not None:
        real = int(_clamp(real, 0, 100))
        inner = int(SUBMIT_PROGRESS + (ESTIMATE_CAP - SUBMIT_PROGRESS) * real / 100)
        return inner, f"{label} · 上游进度 {real}%"
    return estimate_progress(elapsed, expected_sec), image_wait_stage(elapsed, expected_sec, prefix=label)


def image_progress_compute(
    expected_sec: float,
    *,
    done: int = 0,
    total: int = 1,
    label: str = "正在生成",
    on_item: Callable[[int], None] | None = None,
) -> ProgressCompute:
    """出图等待期间的「整体进度 + 文案」计算器，给 ProgressTicker 用。

    批量时按已完成张数折算：整体 = batch_progress(done, total, 当前这张的进度)。
    on_item 收到当前这张自己的进度（素材卡显示单张进度用）。
    """

    def compute(elapsed: float, real: int | None) -> tuple[int, str]:
        inner, stage = image_item_progress(elapsed, real, expected_sec, label=label)
        if on_item is not None:
            on_item(inner)
        return batch_progress(done, total, inner), stage

    return compute


GEMINI_WEB_CONCURRENCY = get_settings().gemini_web_concurrency
if not 1 <= GEMINI_WEB_CONCURRENCY <= 4:
    raise ValueError("GEMINI_WEB_CONCURRENCY must be 1..4")
_gemini_image_slot = asyncio.Semaphore(GEMINI_WEB_CONCURRENCY)


@contextlib.asynccontextmanager
async def image_slot(model: str, task_id: str, floor: int, *, provider_key: str | None = None):
    """普通图片和素材共享 Gemini 网页并发上限。领取位置后才启动图片耗时估算。"""
    # 内置渠道的文、图由 desktop_gemini 统一排队，不占外部插件的名额。
    if model != "gemini-web-image" or provider_key in ("gemini-desktop", "gemini-personal"):
        yield
        return
    def queued(elapsed, _real):
        return floor, f"Gemini 网页生图排队中，已等待 {int(elapsed)} 秒"

    async with contextlib.AsyncExitStack() as stack:
        if _gemini_image_slot.locked():
            async with ProgressTicker(task_id, queued, floor=floor):
                await stack.enter_async_context(_gemini_image_slot)
        else:
            await stack.enter_async_context(_gemini_image_slot)
        yield


class ProgressTicker:
    """等上游期间在**独立会话**里节流写回 TaskRun.progress / stage。

    run() 期间运行时持有的那个会话要到 handler 返回才落库，所以中途的进度只能另开会话写。
    - 每 interval 秒算一次，只有进度或文案变了才写，写库频率 ≤ 1 次 / interval；
    - SQL 层 `progress = max(progress, 新值)` 且只写 status=running 的任务：
      只进不退，也不会覆盖用户刚点的「取消」；
    - 写库失败（库忙 / 超时）只记日志跳过这一跳，绝不影响出图本身。

    用法::

        async with ProgressTicker(task.id, compute, floor=task.progress) as ticker:
            result = await generate_image(..., on_progress=ticker.report)
        final = max(ticker.progress, ...)
    """

    def __init__(
        self,
        task_id: str,
        compute: ProgressCompute,
        *,
        floor: int = 0,
        interval: float = WRITE_INTERVAL_SEC,
        result_patch: Callable[[], dict] | None = None,
    ) -> None:
        self.task_id = task_id
        self._compute = compute
        self._interval = max(0.2, float(interval))
        self._result_patch = result_patch
        # 已知的最高进度（本地），handler 收尾时用它保证最终值不低于中途写出的值
        self.progress = int(floor or 0)
        self.stage = ""
        self._real: int | None = None
        self._written: tuple[int, str] | None = None
        self._started = 0.0
        self._stop = asyncio.Event()
        self._task: asyncio.Task | None = None
        self.writes = 0

    @property
    def elapsed(self) -> float:
        return time.monotonic() - self._started if self._started else 0.0

    def report(self, real_progress) -> None:
        """上游轮询拿到了真实进度（0-100）。只取更大的值，避免上游抖动让进度倒退。"""
        try:
            value = int(float(real_progress))
        except (TypeError, ValueError):
            return
        value = int(_clamp(value, 0, 100))
        self._real = value if self._real is None else max(self._real, value)

    async def __aenter__(self) -> "ProgressTicker":
        self._started = time.monotonic()
        self._stop.clear()
        self._task = asyncio.create_task(self._loop(), name=f"sf-progress-{self.task_id[:8]}")
        return self

    async def __aexit__(self, exc_type, exc, tb) -> bool:
        self._stop.set()
        task, self._task = self._task, None
        if task is not None:
            if exc_type is not None and issubclass(exc_type, asyncio.CancelledError):
                task.cancel()
            try:
                await asyncio.wait_for(task, timeout=_WRITE_TIMEOUT_SEC + 1)
            except (asyncio.TimeoutError, asyncio.CancelledError):
                task.cancel()
            except Exception:  # noqa: BLE001
                logger.exception("进度写回协程异常 id=%s", self.task_id)
        return False

    async def _loop(self) -> None:
        # 先写一跳再等：上游秒回（演示模式）时也至少落一次「已提交」，之后按 interval 节流
        while True:
            await self.tick()
            with contextlib.suppress(asyncio.TimeoutError):
                await asyncio.wait_for(self._stop.wait(), timeout=self._interval)
            if self._stop.is_set():
                return

    def snapshot(self) -> tuple[int, str]:
        """当前应显示的 (进度, 文案)，已做「只进不退」。"""
        progress, stage = self._compute(self.elapsed, self._real)
        progress = max(self.progress, int(progress))
        return progress, (stage or "")[:128]

    async def tick(self) -> None:
        try:
            progress, stage = self.snapshot()
        except Exception:  # noqa: BLE001
            logger.exception("进度估算失败 id=%s", self.task_id)
            return
        self.progress, self.stage = progress, stage
        if self._written == (progress, stage):
            return
        try:
            await asyncio.wait_for(self._write(progress, stage), timeout=_WRITE_TIMEOUT_SEC)
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001
            logger.warning("进度写回失败，跳过这一跳 id=%s：%s", self.task_id, exc)
            return
        self._written = (progress, stage)
        self.writes += 1

    async def _write(self, progress: int, stage: str) -> None:
        # 局部 import：纯函数部分不依赖数据库，测试 / 离线校验可以单独导入本模块
        from sqlalchemy import case, select, update

        from app.db import session_scope
        from app.models import TaskRun

        values: dict = {
            "progress": case((TaskRun.progress < progress, progress), else_=TaskRun.progress),
            "stage": stage,
        }
        async with session_scope() as session:
            if self._result_patch is not None:
                current = await session.scalar(select(TaskRun.result).where(TaskRun.id == self.task_id))
                values["result"] = {**(current or {}), **self._result_patch()}
            await session.execute(
                update(TaskRun)
                .where(TaskRun.id == self.task_id, TaskRun.status == "running")
                .values(**values)
                .execution_options(synchronize_session=False)
            )


# ====================================================================== 文本任务
# 剧本分析、拆镜、写片段提示词这类「等文本模型整段返回」的任务，和同步出图一样中途拿不到
# 上游进度。规则沿用生图：开始约 6%，按「已等待 / 预计耗时」平滑上涨，封顶 90%（多段任务
# 封顶到本段区间上沿），只升不降，完成才 100；失败由运行时保留最后的进度。
# 预计耗时 = 任务类型的基础秒数 + 输入长度（字数 / 镜头数）折算，再乘该模型实测的快慢系数。

TEXT_START = 6
DEFAULT_TEXT_SECONDS = 20.0
# kind: (基础秒数, 每千字加的秒数, 每个单位（镜头 / 片段）加的秒数)
_TEXT_KINDS: dict[str, tuple[float, float, float]] = {
    "analyze": (20.0, 3.0, 0.0),          # 剧本分析（大纲 + 人物 + 素材），3 千字约 30 秒
    "condense": (8.0, 2.0, 0.0),          # 长文分块通读，一块
    "episode_script": (10.0, 3.0, 0.0),   # 逐集写剧本，一集
    # p03：按 15 秒拆镜实测，整集切点规划约 4 分钟（3 千字左右剧本），每段拆镜约 1 分钟（一段几百字）
    "storyboard_plan": (90.0, 45.0, 0.0),  # 拆镜前规划整集切点，3 千字约 225 秒
    "storyboard": (50.0, 20.0, 0.0),      # 拆镜（一批或整集），一段 500 字约 60 秒
    "direction": (12.0, 1.0, 0.0),        # 整场机位规划
    "clip_prompt": (12.0, 0.0, 3.0),      # 写一个片段的提示词，按镜头数
    "instruction": (14.0, 0.0, 3.0),      # AI 调整（带补充要求重写）
    "h3_compile": (20.0, 0.0, 2.0),       # U24 英文稿编译
    "official_h3": (80.0, 0.0, 2.0),      # p03：官方模式写英文稿（开思考），实测单段 60–120 秒，5 镜约 90 秒
    "chat": (8.0, 0.5, 0.0),              # 普通对话
}
# 实测快慢系数（实测秒数 / 默认估算），进程内指数平均；key = "类型|模型"，"类型|" 为该类型总体
_text_speed: dict[str, float] = {}
_SPEED_MIN, _SPEED_MAX = 0.2, 5.0


def _text_key(kind: str, model: str | None = None) -> str:
    return f"{(kind or '').strip().lower()}|{(model or '').strip().lower()}"


def default_text_seconds(kind: str, *, chars: int = 0, units: int = 0) -> float:
    """不看实测，只按类型 + 输入长度给出的预计耗时（秒）。"""
    base, per_k, per_unit = _TEXT_KINDS.get((kind or "").strip().lower(), (DEFAULT_TEXT_SECONDS, 0.0, 0.0))
    try:
        chars = max(0, int(chars or 0))
        units = max(0, int(units or 0))
    except (TypeError, ValueError):
        chars, units = 0, 0
    return _clamp(base + per_k * chars / 1000.0 + per_unit * units, _MIN_EXPECTED, _MAX_EXPECTED)


def expected_text_seconds(
    kind: str, *, chars: int = 0, units: int = 0, model: str | None = None, mock: bool = False,
) -> float:
    """预计耗时：默认估算 × 实测快慢系数（先找该模型，再找该类型总体）。演示模式按秒回算。"""
    if mock:
        return _MIN_EXPECTED
    base = default_text_seconds(kind, chars=chars, units=units)
    factor = _text_speed.get(_text_key(kind, model)) if model else None
    if factor is None:
        factor = _text_speed.get(_text_key(kind))
    return _clamp(base * (factor or 1.0), _MIN_EXPECTED, _MAX_EXPECTED)


def record_text_seconds(
    kind: str, seconds: float, *, chars: int = 0, units: int = 0, model: str | None = None,
) -> None:
    """记录一次成功的实测耗时（折成快慢系数做滑动平均）。不到 1 秒的（演示 / 缓存命中）不记。"""
    try:
        seconds = float(seconds or 0)
    except (TypeError, ValueError):
        return
    if seconds < 1.0 or not kind:
        return
    ratio = _clamp(seconds / default_text_seconds(kind, chars=chars, units=units), _SPEED_MIN, _SPEED_MAX)
    keys = [_text_key(kind)]
    if model:
        keys.append(_text_key(kind, model))
    for key in keys:
        prev = _text_speed.get(key)
        _text_speed[key] = ratio if prev is None else prev + _EMA_ALPHA * (ratio - prev)


def _estimate_fraction(elapsed_sec: float, expected_sec: float) -> float:
    """0..1（不含 1）的估算完成度，曲线和 estimate_progress 相同：到预计耗时时 85%，之后渐近。"""
    expected = expected_sec if expected_sec and expected_sec > 0 else DEFAULT_TEXT_SECONDS
    ratio = max(0.0, float(elapsed_sec or 0.0)) / expected
    if ratio <= 1.0:
        return _KNEE * ratio
    return _KNEE + (1 - _KNEE) * (1 - math.exp(-(ratio - 1.0) * _TAIL_RATE))


def phase_progress(
    elapsed_sec: float,
    expected_sec: float,
    *,
    lo: float = TEXT_START,
    hi: float = ESTIMATE_CAP,
    done: int = 0,
    total: int = 1,
) -> int:
    """多段 / 批量文本任务的整体进度。

    本阶段占整体的 [lo, hi]；阶段里有 total 个单位（块 / 集 / 片段），已完成 done 个，
    当前这个按耗时估算。结果落在 [当前单位起点, 当前单位终点) 之间，最高不到 99。
    """
    total = max(1, int(total or 1))
    done = int(_clamp(int(done or 0), 0, total))
    if hi < lo:
        hi = lo
    if done >= total:
        return int(min(hi, 100))
    span = (hi - lo) / total
    item_lo = lo + span * done
    value = item_lo + span * _estimate_fraction(elapsed_sec, expected_sec)
    return int(_clamp(math.floor(value + 1e-9), math.floor(item_lo), min(hi, 99)))


def concurrent_progress(
    done: int, total: int, running_elapsed, expected_sec: float, *, cap: int = 99,
) -> int:
    """并发批量（如英文稿预编译 3 路并发）：已完成数 + 每个在跑单位的估算完成度。"""
    total = max(1, int(total or 1))
    done = int(_clamp(int(done or 0), 0, total))
    if done >= total:
        return 100
    inflight = sum(_estimate_fraction(e, expected_sec) for e in list(running_elapsed or [])[: total - done])
    value = (done + inflight) / total * 100.0
    return int(_clamp(math.floor(value + 1e-9), 0, cap))


def text_wait_stage(elapsed_sec: float, expected_sec: float, label: str) -> str:
    """「正在分析剧本 · 预计约 30 秒」；超过预计耗时后改成「比预计慢，请稍候」。文案不随秒数跳动。

    15 秒以上按 5 秒取整显示（29 → 30），只是文案，判断「比预计慢」仍按真实预计耗时。
    """
    expected = float(expected_sec or DEFAULT_TEXT_SECONDS)
    if elapsed_sec > expected:
        return f"{label} · 比预计慢，请稍候"
    shown = int(round(expected / 5.0) * 5) if expected >= 15 else int(round(expected))
    return f"{label} · 预计约 {max(1, shown)} 秒"


class TextProgress:
    """一个文本任务（可多阶段）的进度状态，给 ProgressTicker 当 compute 用。

    每次 step() 进入新的一步（换阶段 / 换下一块 / 重试）就重新计时并重算预计耗时；
    compute() 用自己的计时（不依赖 ticker 的 elapsed），所以同一个对象可以跨多次 ticker 使用。
    `last` 是本对象给出过的最高进度：handler 返回 TaskOutcome 时用 at_least() 保证不倒退。
    """

    def __init__(
        self,
        *,
        label: str,
        kind: str,
        lo: float = TEXT_START,
        hi: float = ESTIMATE_CAP,
        done: int = 0,
        total: int = 1,
        chars: int = 0,
        units: int = 0,
        model: str | None = None,
        mock: bool = False,
        floor: int = 0,
        band: tuple[float, float] | None = None,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self.label, self.kind = label, kind
        self.lo, self.hi = float(lo), float(hi)
        # band：这个文本步骤只占整个任务的一段（如一键成片里的拆镜占 4–15）。
        # lo / hi / 中途写进 ctx.task.progress 的数仍按「独立任务 0–100」写，value() 再折进 band，
        # 这样 split_episode_shots 在「生成分镜」（整段）和「一键成片 / 整集出片」（一小段）里共用一套写法。
        self.band = (float(band[0]), float(band[1])) if band else None
        self.done, self.total = int(done or 0), max(1, int(total or 1))
        self.chars, self.units = int(chars or 0), int(units or 0)
        self.model, self.mock = model, bool(mock)
        self.last = int(floor or 0)
        self._clock = clock
        self.started = clock()
        self.expected = self._expected()

    def _expected(self) -> float:
        return expected_text_seconds(
            self.kind, chars=self.chars, units=self.units, model=self.model, mock=self.mock,
        )

    def step(self, **changes) -> "TextProgress":
        """进入下一步：可改 label / kind / lo / hi / done / total / chars / units，重新计时。"""
        for key in ("label", "kind", "model"):
            if changes.get(key) is not None:
                setattr(self, key, changes[key])
        for key in ("lo", "hi"):
            if changes.get(key) is not None:
                setattr(self, key, float(changes[key]))
        for key in ("done", "chars", "units"):
            if changes.get(key) is not None:
                setattr(self, key, int(changes[key] or 0))
        if changes.get("total") is not None:
            self.total = max(1, int(changes["total"] or 1))
        self.started = self._clock()
        self.expected = self._expected()
        return self

    @property
    def elapsed(self) -> float:
        return max(0.0, self._clock() - self.started)

    def map(self, value) -> int:
        """把「独立任务 0–100」的进度折进 band（没有 band 时原样返回）。"""
        try:
            value = float(value)
        except (TypeError, ValueError):
            value = 0.0
        value = _clamp(value, 0.0, 100.0)
        if self.band is None:
            return int(value)
        lo, hi = self.band
        return int(math.floor(lo + (hi - lo) * value / 100.0 + 1e-9))

    def value(self) -> int:
        raw = phase_progress(
            self.elapsed, self.expected, lo=self.lo, hi=self.hi, done=self.done, total=self.total,
        )
        return self.map(raw)

    def stage(self) -> str:
        return text_wait_stage(self.elapsed, self.expected, self.label)

    def compute(self, _elapsed: float = 0.0, _real=None) -> tuple[int, str]:
        self.last = max(self.last, self.value())
        return self.last, self.stage()

    def at_least(self, value) -> int:
        """TaskOutcome 的 progress：不低于中途已经显示过的值（运行时会照写，不能倒退）。"""
        try:
            value = int(value)
        except (TypeError, ValueError):
            value = 0
        return int(_clamp(max(self.last, value), 0, 100))

    def record(self) -> None:
        if not self.mock:
            record_text_seconds(
                self.kind, self.elapsed, chars=self.chars, units=self.units, model=self.model,
            )


@contextlib.asynccontextmanager
async def text_wait(task_id: str, tracker: TextProgress, *, floor: int = 0, **step):
    """等文本模型期间节流写进度：进入时 step(**step) 重新计时，成功退出时记实测耗时。

    用法::

        async with text_wait(ctx.task.id, tracker, floor=ctx.task.progress, label="正在分析剧本"):
            result = await ark_chat(...)
    """
    tracker.step(**step)
    tracker.last = max(tracker.last, int(floor or 0))
    if tracker.mock:
        # 演示模式秒回：不另开会话写库（也避免测试里假客户端白等写锁）
        yield None
        return
    async with ProgressTicker(task_id, tracker.compute, floor=tracker.last) as ticker:
        yield ticker
    tracker.last = max(tracker.last, ticker.progress)
    tracker.record()



# ====================================================================== ComfyUI 多段采样
# U24 这类视频工作流是「加载 → 第一段采样（低分辨率）→ 放大 → 第二段采样（高分辨率）→ 解码 → 合成」。
# 以前按「当前采样节点的 k/N」直接映射进 15–90：第一段走完就 90%，第二段和解码 6–10 分钟一直停在 90。
# 现在按整条流程分区间：提交 0–15、准备 15–18、采样 18–85（按段分）、解码合成 85–97、落库 100。
# 段内按 k/N 线性，步与步之间按本段每步耗时平滑推进（最多走到下一步的 90%），只升不降，封顶 97。
# 每段实际耗时做滑动平均（进程内 + 任务结果里存一份，重启后从最近的成功任务补回），
# 用于没有步数回报的解码阶段和预计剩余时间；超过预计后缓慢爬升并显示「比预计慢，请稍候」。

COMFY_SUBMIT_PROGRESS = 15   # 已提交 / 排队中
COMFY_PREP_HI = 18           # 加载模型、编码参考图和音频
COMFY_SAMPLE_HI = 85         # 全部采样段结束
COMFY_DECODE_HI = 97         # 解码 + 合成的封顶；落库才 100
# 采样区间 [COMFY_PREP_HI, COMFY_SAMPLE_HI] 按段分配的权重（两段：18–55、55–85）。没列出的段数平均分
COMFY_SAMPLE_WEIGHTS: dict[int, tuple[float, ...]] = {1: (1.0,), 2: (37.0, 30.0), 3: (25.0, 22.0, 20.0)}
# 步与步之间平滑推进最多走到「下一步」的这个比例，等真实步数回报再补齐
COMFY_STEP_GLIDE = 0.9
# 一段采样开始前（段间放大、条件编码）最多走到本段区间的这个比例
COMFY_SEGMENT_PREP = 0.12

# 没有实测时的预计耗时（秒）。U24 0.4MP 档 5–8 秒片段整条约 4–5 分钟
COMFY_DEFAULT_SECONDS: dict[str, dict[str, float]] = {
    "video": {"prep": 30.0, "step": 25.0, "segment": 110.0, "decode": 45.0, "save": 5.0},
    "image": {"prep": 5.0, "step": 1.5, "segment": 30.0, "decode": 5.0, "save": 2.0},
}
_COMFY_MIN, _COMFY_MAX = 1.0, 1800.0
# 实测耗时：key = "工作流|部位"（部位 prep / seg0 / step0 / decode），进程内指数平均
_comfy_stats: dict[str, float] = {}

_SAMPLER_CLASSES = {"KSampler", "KSamplerAdvanced", "SamplerCustom", "SamplerCustomAdvanced"}
_SAMPLER_INPUT_HINTS = {"latent_image", "noise", "positive", "guider"}
_FINISH_CLASSES = {
    "VHS_VideoCombine", "SaveVideo", "CreateVideo", "SaveImage", "SaveAnimatedWEBP",
    "SaveAnimatedPNG", "PreviewImage", "SaveWEBM",
}


def _node_links(node: dict) -> list[tuple[str, str]]:
    """节点的输入连线 [(输入名, 上游节点 id)]。ComfyUI API 格式里连线是 ["上游id", 输出序号]。"""
    out = []
    for name, value in ((node or {}).get("inputs") or {}).items():
        if isinstance(value, (list, tuple)) and len(value) == 2 and isinstance(value[1], int):
            out.append((str(name), str(value[0])))
    return out


def _is_sampler_node(node: dict) -> bool:
    cls = str((node or {}).get("class_type") or "")
    if cls in _SAMPLER_CLASSES:
        return True
    low = cls.lower()
    if "sampler" not in low or "select" in low:
        return False
    names = {name for name, _ in _node_links(node)} | set(((node or {}).get("inputs") or {}).keys())
    return bool(names & _SAMPLER_INPUT_HINTS)


def comfy_progress_plan(prompt: dict | None, output_type: str = "video") -> dict:
    """从工作流（API 格式）里认出采样段、解码、合成节点，按执行先后排好。

    采样节点：KSampler / SamplerCustom(Advanced) 等真正跑步数的节点；像 U24 的
    MiniMaxH3DualClockSamplerT8 这种只输出 sampler 配置、被别的采样节点从 `sampler` 输入引用的不算。
    先后按上游深度（最长依赖链）排，第二段采样依赖第一段的输出，所以一定排在后面。
    """
    nodes = {str(k): v for k, v in (prompt or {}).items() if isinstance(v, dict)}
    depth: dict[str, int] = {}

    def node_depth(node_id: str, trail: frozenset = frozenset()) -> int:
        if node_id in depth:
            return depth[node_id]
        if node_id in trail or node_id not in nodes:
            return 0
        ups = [node_depth(src, trail | {node_id}) for _, src in _node_links(nodes[node_id])]
        depth[node_id] = 1 + max(ups, default=0)
        return depth[node_id]

    for node_id in nodes:
        node_depth(node_id)
    config_only = {src for node in nodes.values() for name, src in _node_links(node) if name == "sampler"}
    order = lambda ids: sorted(ids, key=lambda i: (depth.get(i, 0), int(i) if i.isdigit() else 0, i))  # noqa: E731
    samplers = order([i for i, n in nodes.items() if _is_sampler_node(n) and i not in config_only])
    last = depth.get(samplers[-1], 0) if samplers else 0
    decoders = order([
        i for i, n in nodes.items()
        if "decode" in str(n.get("class_type") or "").lower() and depth.get(i, 0) > last
    ])
    finishers = order([
        i for i, n in nodes.items()
        if (str(n.get("class_type") or "") in _FINISH_CLASSES
            or "combine" in str(n.get("class_type") or "").lower())
        and depth.get(i, 0) > last
    ])
    return {
        "samplers": samplers,
        "decoders": decoders,
        "finishers": finishers,
        "kind": "image" if str(output_type or "") == "image" else "video",
    }


def comfy_sample_bands(count: int) -> list[tuple[float, float]]:
    """每段采样占的进度区间。两段 → [(18, 55), (55, 85)]。"""
    count = max(1, int(count or 1))
    weights = COMFY_SAMPLE_WEIGHTS.get(count) or tuple(1.0 for _ in range(count))
    total = float(sum(weights)) or 1.0
    span = COMFY_SAMPLE_HI - COMFY_PREP_HI
    bands, lo = [], float(COMFY_PREP_HI)
    for weight in weights:
        hi = lo + span * weight / total
        bands.append((lo, hi))
        lo = hi
    bands[-1] = (bands[-1][0], float(COMFY_SAMPLE_HI))
    return bands


def note_comfy_event(state: dict, event: dict, now: float) -> dict:
    """把 ComfyUI WebSocket 的一条事件记进 state（调用方已按 prompt_id 过滤）。

    记的是：当前在执行哪个节点（executing）、每个节点第一次开始执行的时间、
    每个采样节点的步数和每步耗时（progress / progress_state）、被缓存跳过的节点、结束时间。
    """
    kind = str((event or {}).get("type") or "")
    data = (event or {}).get("data") or {}
    started = state.setdefault("started", {})
    state.setdefault("first_at", now)
    state["at"] = now
    if kind == "executing":
        node = data.get("node")
        if node is None:
            state["finished_at"] = now
            state["node"] = None
        else:
            node = str(node)
            state["node"] = node
            started.setdefault(node, now)
    elif kind == "progress":
        _note_step(state, str(data.get("node") or state.get("node") or ""), data.get("value"), data.get("max"), now)
    elif kind == "progress_state":
        for node_id, info in (data.get("nodes") or {}).items():
            if not isinstance(info, dict):
                continue
            node = str(info.get("node_id") or info.get("display_node_id") or node_id)
            if info.get("state") == "running":
                if state.get("node") != node:
                    state["node"] = node
                started.setdefault(node, now)
                try:
                    if int(info.get("max") or 0) > 1:
                        _note_step(state, node, info.get("value"), info.get("max"), now)
                except (TypeError, ValueError):
                    pass
    elif kind == "execution_cached":
        cached = state.setdefault("cached", [])
        cached.extend(str(n) for n in (data.get("nodes") or []) if str(n) not in cached)
    elif kind in ("execution_success", "execution_error", "execution_interrupted"):
        state["finished_at"] = now
        state["node"] = None
    return state


def _note_step(state: dict, node: str, value, maximum, now: float) -> None:
    try:
        value, maximum = int(float(value or 0)), int(float(maximum or 0))
    except (TypeError, ValueError):
        return
    if not node or maximum <= 0:
        return
    value = max(0, min(value, maximum))
    steps = state.setdefault("steps", {})
    order = state.setdefault("order", [])
    started = state.setdefault("started", {})
    started.setdefault(node, now)
    state["node"] = node
    state["value"], state["max"] = value, maximum  # 兼容旧的「当前步数」读取
    rec = steps.get(node)
    if rec is None or value < int(rec.get("value") or 0) or maximum != int(rec.get("max") or 0):
        durations: list[float] = []
        if value >= 1:
            # 第一次回报时这一步从节点开始执行算起（含很短的准备），总比没有强
            durations.append(max(0.0, (now - float(started.get(node, now))) / value))
        steps[node] = {"value": value, "max": maximum, "at": now, "first_at": now, "durations": durations}
        if node not in order:
            order.append(node)
        return
    prev = int(rec.get("value") or 0)
    if value == prev:
        return
    if prev >= 1 or rec.get("durations") == []:
        span = now - float(rec.get("at") or now)
        rec.setdefault("durations", []).append(max(0.0, span / (value - prev)))
        rec["durations"] = rec["durations"][-8:]
    rec["value"], rec["at"] = value, now


def _comfy_key(workflow_key: str | None, part: str) -> str:
    return f"{(workflow_key or '').strip().lower()}|{part}"


def expected_comfy_seconds(workflow_key: str | None, part: str, kind: str = "video") -> float:
    """某部位（prep / seg0 / step0 / decode / save）的预计秒数：本工作流实测平均 → 默认表。"""
    value = _comfy_stats.get(_comfy_key(workflow_key, part))
    if value:
        return value
    defaults = COMFY_DEFAULT_SECONDS.get(kind) or COMFY_DEFAULT_SECONDS["video"]
    base = part.rstrip("0123456789")
    return float(defaults.get(base) or defaults.get("segment") or 60.0)


def record_comfy_seconds(workflow_key: str | None, part: str, seconds) -> None:
    """记一次实测耗时（滑动平均）。不到 0.5 秒的（缓存命中 / 演示）不记。"""
    try:
        seconds = float(seconds or 0)
    except (TypeError, ValueError):
        return
    if seconds < 0.5 or not workflow_key:
        return
    seconds = _clamp(seconds, _COMFY_MIN, _COMFY_MAX)
    key = _comfy_key(workflow_key, part)
    prev = _comfy_stats.get(key)
    _comfy_stats[key] = seconds if prev is None else prev + _EMA_ALPHA * (seconds - prev)


def comfy_stats_known(workflow_key: str | None) -> bool:
    prefix = _comfy_key(workflow_key, "")
    return any(key.startswith(prefix) for key in _comfy_stats)


def record_comfy_timing(workflow_key: str | None, timing: dict | None) -> None:
    """把一次成片的分段耗时（comfy_timing 的结果）记进滑动平均。"""
    if not isinstance(timing, dict):
        return
    record_comfy_seconds(workflow_key, "prep", timing.get("prep"))
    for index, seconds in enumerate(timing.get("segments") or []):
        record_comfy_seconds(workflow_key, f"seg{index}", seconds)
    for index, seconds in enumerate(timing.get("steps") or []):
        record_comfy_seconds(workflow_key, f"step{index}", seconds)
    record_comfy_seconds(workflow_key, "decode", timing.get("decode"))


def comfy_total_seconds(plan: dict | None, workflow_key: str | None = None) -> float:
    """整条流程的预计总秒数（准备 + 各段采样 + 解码 + 保存）。没有 WebSocket 执行状态时按它估算。"""
    kind = str((plan or {}).get("kind") or "video")
    count = max(1, len((plan or {}).get("samplers") or []) or 1)
    total = expected_comfy_seconds(workflow_key, "prep", kind)
    total += sum(expected_comfy_seconds(workflow_key, f"seg{i}", kind) for i in range(count))
    total += expected_comfy_seconds(workflow_key, "decode", kind) + expected_comfy_seconds(workflow_key, "save", kind)
    return _clamp(total, _MIN_EXPECTED, _COMFY_MAX * 2)


def _plan_samplers(plan: dict | None, state: dict) -> list[str]:
    samplers = [str(s) for s in ((plan or {}).get("samplers") or [])]
    if samplers:
        return samplers
    return [str(s) for s in (state.get("order") or [])]


def comfy_phase(plan: dict | None, state: dict | None) -> dict:
    """现在走到哪一步：prep（准备）/ sample（第 index 段采样 k/n）/ decode / combine / save。"""
    state = state or {}
    samplers = _plan_samplers(plan, state)
    count = max(1, len(samplers))
    decoders = {str(n) for n in ((plan or {}).get("decoders") or [])}
    finishers = {str(n) for n in ((plan or {}).get("finishers") or [])}
    steps = state.get("steps") or {}
    started = state.get("started") or {}
    node = state.get("node")
    node = str(node) if node is not None else None
    base = {"count": count, "k": 0, "n": 0, "index": 0, "since": float(state.get("first_at") or 0)}
    if state.get("finished_at"):
        return {**base, "kind": "save", "index": count - 1, "since": float(state["finished_at"])}

    def sample(index: int) -> dict:
        sid = samplers[index]
        rec = steps.get(sid) or {}
        since = float(started.get(sid) or rec.get("first_at") or base["since"])
        if not rec and index > 0:
            # 本段还没报步数：从上一段最后一步算起（段间的放大 / 条件编码也算本段准备），不随节点切换重新计时
            prev = steps.get(samplers[index - 1]) or {}
            since = float(prev.get("at") or since)
        return {
            **base, "kind": "sample", "index": index, "node": sid,
            "k": int(rec.get("value") or 0), "n": int(rec.get("max") or 0),
            "since": since,
            "step_at": float(rec.get("at") or started.get(sid) or base["since"]),
        }

    if node in samplers:
        return sample(samplers.index(node))
    if node in finishers or node in decoders:
        last = steps.get(samplers[-1]) if samplers else None
        since = float(started.get(node) or 0)
        if last and last.get("at"):
            since = min(since or float(last["at"]), float(last["at"]))
        return {**base, "kind": "combine" if node in finishers else "decode", "index": count - 1,
                "node": node, "since": since or base["since"]}
    reached = [i for i, sid in enumerate(samplers) if sid in steps or sid in started]
    if not reached:
        return {**base, "kind": "prep"}
    i = max(reached)
    rec = steps.get(samplers[i]) or {}
    finished = bool(rec) and int(rec.get("value") or 0) >= int(rec.get("max") or 1)
    if not finished:
        return sample(i)
    done_at = float(rec.get("at") or base["since"])
    if i >= len(samplers) - 1:
        if not (plan or {}).get("samplers") and node is None:
            return sample(i)
        return {**base, "kind": "decode", "index": count - 1, "node": node, "since": done_at}
    # 两段之间（放大、第二段的条件编码）：算第 i+1 段的准备
    return {**base, "kind": "sample", "index": i + 1, "node": samplers[i + 1], "k": 0, "n": 0,
            "since": done_at, "step_at": done_at}


def _avg(values) -> float | None:
    vals = [float(v) for v in values or [] if v and float(v) > 0]
    return sum(vals) / len(vals) if vals else None


def comfy_stage_progress(
    plan: dict | None,
    state: dict | None,
    now: float,
    *,
    workflow_key: str | None = None,
    current: int = 0,
    running_since: float | None = None,
) -> tuple[int, str, dict]:
    """整条流程的 (进度, 阶段文字, 附加信息)。附加信息里有 phase 和预计剩余秒数，写进任务结果给前端。"""
    state = state or {}
    kind = str((plan or {}).get("kind") or "video")
    label = "图片" if kind == "image" else "视频"
    phase = comfy_phase(plan, state)
    count = phase["count"]
    bands = comfy_sample_bands(count)
    steps = state.get("steps") or {}
    samplers = _plan_samplers(plan, state)

    def seg_seconds(index: int) -> float:
        return expected_comfy_seconds(workflow_key, f"seg{index}", kind)

    def step_seconds(index: int) -> float:
        own = _avg((steps.get(samplers[index]) or {}).get("durations")) if index < len(samplers) else None
        return own or expected_comfy_seconds(workflow_key, f"step{index}", kind)

    decode_exp = expected_comfy_seconds(workflow_key, "decode", kind)
    save_exp = expected_comfy_seconds(workflow_key, "save", kind)
    slow = False
    since = float(phase.get("since") or running_since or now)
    elapsed = max(0.0, now - since)
    if phase["kind"] == "prep":
        since = float(running_since or state.get("first_at") or now)
        elapsed = max(0.0, now - since)
        prep_exp = expected_comfy_seconds(workflow_key, "prep", kind)
        value = COMFY_SUBMIT_PROGRESS + (COMFY_PREP_HI - COMFY_SUBMIT_PROGRESS) * _estimate_fraction(elapsed, prep_exp)
        slow = elapsed > prep_exp * 1.5
        stage = "正在加载模型和参考素材"
        eta = max(0.0, prep_exp - elapsed) + sum(seg_seconds(i) for i in range(count)) + decode_exp + save_exp
    elif phase["kind"] == "sample":
        i, k, n = phase["index"], phase["k"], phase["n"]
        lo, hi = bands[min(i, len(bands) - 1)]
        if n > 0:
            per_step = step_seconds(i)
            since_step = max(0.0, now - float(phase.get("step_at") or now))
            glide = 0.0 if k >= n else COMFY_STEP_GLIDE * min(1.0, since_step / per_step)
            pos = 1.0 if k >= n else (k + glide) / n
            left = max(0.0, (n - k - glide) * per_step)
            prefix = f"第 {i + 1} 段采样" if count > 1 else f"{label}采样"
            stage = f"{prefix} {k}/{n} 步"
        else:
            # 本段还没报第一步：在本段区间开头慢慢走（最多走到区间的 COMFY_SEGMENT_PREP），不停在一个数上
            pos = COMFY_SEGMENT_PREP * _estimate_fraction(elapsed, step_seconds(i) * 1.5)
            left = max(0.0, seg_seconds(i) - elapsed)
            stage = f"第 {i + 1} 段采样准备中" if count > 1 else f"{label}采样准备中"
        value = lo + (hi - lo) * pos
        eta = left + sum(seg_seconds(j) for j in range(i + 1, count)) + decode_exp + save_exp
    elif phase["kind"] in ("decode", "combine"):
        value = COMFY_SAMPLE_HI + (COMFY_DECODE_HI - COMFY_SAMPLE_HI) * _estimate_fraction(elapsed, decode_exp)
        slow = elapsed > decode_exp
        stage = f"正在合成{label}" if phase["kind"] == "combine" else f"正在解码{label}"
        eta = max(0.0, decode_exp - elapsed) + save_exp
    else:  # save：ComfyUI 已执行完，等结果文件 / 下载落库
        value = COMFY_DECODE_HI
        stage = "正在保存结果"
        eta = max(0.0, save_exp - elapsed)
    if slow:
        stage += " · 比预计慢，请稍候"
    progress = int(_clamp(max(int(current or 0), math.floor(value + 1e-9)), 0, COMFY_DECODE_HI))
    info = {
        "progress_phase": {k: phase[k] for k in ("kind", "index", "count", "k", "n") if k in phase},
        "progress_eta_sec": int(round(eta)),
        "progress_eta_at": round(float(now), 1),
        "progress_slow": slow,
    }
    return progress, stage[:128], info


def comfy_timing(plan: dict | None, state: dict | None, now: float, *, running_since: float | None = None) -> dict:
    """一次跑完后的分段实测耗时：准备、每段采样（含段间放大 / 条件编码）、每段每步、解码合成。拿不到的段不写。"""
    state = state or {}
    samplers = _plan_samplers(plan, state)
    started = state.get("started") or {}
    steps = state.get("steps") or {}
    out: dict = {}
    begin = running_since if running_since is not None else state.get("first_at")
    starts = [float(started[s]) if s in started else None for s in samplers]
    if begin is not None and starts and starts[0] is not None:
        out["prep"] = round(max(0.0, starts[0] - float(begin)), 1)
    end = float(state.get("finished_at") or now)
    last_step = (steps.get(samplers[-1]) or {}).get("at") if samplers else None
    segments: list[float] = []
    for i, start in enumerate(starts):
        nxt = starts[i + 1] if i + 1 < len(starts) else (float(last_step) if last_step else None)
        if start is None or nxt is None:
            break
        segments.append(round(max(0.0, nxt - start), 1))
    if segments:
        out["segments"] = segments
    per_step = [_avg((steps.get(s) or {}).get("durations")) for s in samplers]
    if any(per_step):
        out["steps"] = [round(v, 2) if v else 0 for v in per_step]
    if last_step:
        out["decode"] = round(max(0.0, end - float(last_step)), 1)
    return out


# ====================================================================== 整集出片（父任务）
# 整集出片 / 一键成片的调度任务（render_episode / auto_episode，result.render_children）每个片段开一个子任务，
# 子任务再交给 ComfyUI（或 Seedance 等上游）。以前父任务只按「已完成镜数」算：55 + 已完成/总数×40，
# 片段在出的那 4–5 分钟父任务一动不动，任务中心里整集那条比片段卡慢一整段。
# 现在：已完成镜数 + 每个在出片段（按镜数加权）× 它自己的完成度，只升不降。
# 只有一个片段在出、范围里也只有它时（单镜重出 / 一集只有一段），直接用那个片段的完成度，
# 和片段卡、ComfyUI 子任务显示同一个数。前端 lib/taskFamily.ts 的 episodeRenderPercent 是同一个算法。

EPISODE_RENDER_LO = 55
EPISODE_RENDER_HI = 95


# p03：片段出片没有任何上游进度可读时（Seedance 等不回报 progress、还在写首帧 / 提交），
# 按片段任务已跑的时间估算，避免整集父任务停在「已完成镜数」那一格（16:45 停在 64%）。
# 实测单段 6–11 分钟，按 8 分钟估；估算最多到 0.9，真实完成才进下一格。
RENDER_CLIP_EXPECTED_SEC = 480.0
RENDER_ELAPSED_CAP = 0.9


def elapsed_render_fraction(elapsed_sec, expected_sec: float = RENDER_CLIP_EXPECTED_SEC) -> float:
    """片段出片按已等待时间估算的完成度 0..0.9（只是估算，不是上游进度）。"""
    try:
        elapsed = max(0.0, float(elapsed_sec or 0.0))
    except (TypeError, ValueError):
        return 0.0
    return _clamp(_estimate_fraction(elapsed, expected_sec) / _KNEE * 0.8, 0.0, RENDER_ELAPSED_CAP)


def child_render_fraction(child_progress=None, comfy_progress=None, comfy_done: bool = False,
                          clip_progress=None) -> float:
    """一个在出片段自己的完成度 0..0.99。

    优先 ComfyUI 子任务的整条流程进度（15→97）；ComfyUI 已完成、片段还在保存时按 0.99；
    其次是上游（Seedance 等）回报的 clip_progress；都没有（还在写首帧、准备提交）按 0。
    子任务自己的 progress 不直接用：它的起点是 55（沿用整集口径），不是这一段的完成度。
    """
    del child_progress  # 保留参数，便于调用方统一传参
    if comfy_done:
        return 0.99
    for value in (comfy_progress, clip_progress):
        try:
            if value is not None:
                return _clamp(float(value) / 100.0, 0.0, 0.99)
        except (TypeError, ValueError):
            continue
    return 0.0


def episode_render_progress(completed: int, total: int, active, *, floor: int = 0) -> int:
    """整集出片父任务的进度。active = [(镜数, 完成度 0..1), ...]（每个在出的片段一项）。只升不降。"""
    total = max(1, int(total or 1))
    completed = int(_clamp(int(completed or 0), 0, total))
    items = [(max(1, int(members or 1)), _clamp(float(frac or 0.0), 0.0, 0.99)) for members, frac in (active or [])]
    floor = int(floor or 0)
    if len(items) == 1 and completed == 0 and items[0][0] >= total:
        value = int(math.floor(items[0][1] * 100 + 1e-9))
        return int(_clamp(max(floor, value), 0, 99))
    inflight = sum(members * frac for members, frac in items)
    share = min(float(total), completed + inflight) / total
    value = EPISODE_RENDER_LO + int(math.floor((EPISODE_RENDER_HI - EPISODE_RENDER_LO) * share + 1e-9))
    if items:
        value = min(value, EPISODE_RENDER_HI)
    return int(_clamp(max(floor, value), 0, 99))
