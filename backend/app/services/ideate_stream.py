"""「帮我写故事」流式输出（11-25 打磨 4：W3 / B6）。

以前 `POST /projects/{id}/ideate` 是同步接口：前端点「停止」只是不再等结果，
模型那边照样写完、照样计费。这里把一次写作包成 SSE 事件流：

- 事件和 AI 创作助手、前端 lib/generationStream.ts 的 streamPost 是同一套：
  meta / delta{text} / thinking{thinking} / attempt{label} / done{content} / error{message}；
- 思考内容（reasoning_content、<think>…</think>）一律不发给前端，只发「正在构思」信号；
- **停止 = 断开连接**：Starlette 发现客户端断开后会取消本生成器，finally 里把正在请求上游的
  子任务一并取消，httpx 的流式连接随之关闭 —— 上游不再继续写；
- 每 PING_SEC 秒发一行 SSE 注释保活（代理不会因为模型长时间思考而掐断，也让断开尽快被发现）；
- 同一个项目同时只跑一次：新的一次开始时，把还没结束的上一次取消掉（避免重复计费）。

- 打磨 5（11-25）：**写了一半的稿留下来**。结束时（写完 / 停止 / 中断 / 出错）调用一次 on_finish(status, text)：
  status 是 done / stopped / error，text 是完整稿（done）或已写出的部分；被新的一次替换掉的那次不回调。
  停止时生成器正被取消，回调放进独立任务、用 asyncio.shield 等它，取消落不到存稿上（等不完也会在后台写完）。

本模块不碰数据库（存稿由调用方在 on_finish 里做），纯 asyncio，测试可以直接喂一个假的 run()。
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import re
import time
from collections.abc import AsyncGenerator, Awaitable, Callable
from typing import Any

logger = logging.getLogger(__name__)

# 保活间隔（秒）
PING_SEC = 10.0
# 取消上游后最多等多久确认它真的停了（秒）；只影响日志，不影响前端
CANCEL_WAIT_SEC = 3.0
# 结束时存稿最多等多久（秒）；超时也不丢，回调在后台照样跑完
FINISH_WAIT_SEC = 5.0

DeltaCb = Callable[[str], Any]
ThinkingCb = Callable[[int], Any]
RetryCb = Callable[[int, str], Any]
Runner = Callable[[DeltaCb, ThinkingCb, RetryCb], Awaitable[str]]
# on_finish(status, text)：status = done / stopped / error
FinishCb = Callable[[str, str], Awaitable[Any]]

# 每个项目正在跑的那一次：key -> (子任务, 开始时间)
_ACTIVE: dict[str, tuple[asyncio.Task, float]] = {}

GENERIC_ERROR = (
    "写故事没有成功（具体原因已记在后端日志里）。可以再点一次「帮我写故事」；"
    "反复失败的话，换一个文本模型试试，或到顶栏「模型服务」检查文本模型的设置"
)
EMPTY_ERROR = "模型这次没写出内容。可以再点一次「帮我写故事」，或换一个文本模型试试"
SUPERSEDED_ERROR = "这一次已经被新的「帮我写故事」替换，停止了"


def sse(event: dict) -> bytes:
    return f"data: {json.dumps(event, ensure_ascii=False)}\n\n".encode("utf-8")


PING = b": ping\n\n"


def _has_cjk(text: str) -> bool:
    return bool(re.search(r"[\u4e00-\u9fff]", text or ""))


def friendly_error(exc: BaseException | str | None) -> str:
    """上游报错 → 给用户看的中文：原因 + 下一步。英文原文只进日志。"""
    msg = str(exc or "").strip()
    if not msg or not _has_cjk(msg):
        if msg:
            logger.warning("帮我写故事：上游报错（非中文）：%s", msg[:500])
        return GENERIC_ERROR
    msg = msg[:300].rstrip("。. ")
    if re.search(r"再试|重试|检查|换一个|设置|填好", msg):
        return msg + "。"
    return msg + "。可以再点一次「帮我写故事」；反复失败请换一个文本模型，或到顶栏「模型服务」检查设置"


def active_count() -> int:
    return sum(1 for task, _ in _ACTIVE.values() if not task.done())


def _strip_thinking(text: str) -> str:
    from app.services.generation_stream import strip_thinking

    return strip_thinking(text or "")


def _is_ark_error(exc: BaseException) -> bool:
    try:
        from app.services.ark.client import ArkError
    except Exception:  # noqa: BLE001 —— 测试环境里没有也不影响
        return type(exc).__name__ == "ArkError"
    return isinstance(exc, ArkError)


def _swallow(task: asyncio.Task) -> None:
    """子任务的异常已经在主循环里处理过；这里只防「Task exception was never retrieved」。"""
    if not task.cancelled():
        with contextlib.suppress(BaseException):
            task.exception()


def _log_finish_error(task: asyncio.Task) -> None:
    if task.cancelled():
        logger.warning("帮我写故事：存「没写完的故事稿」被取消了")
        return
    exc = task.exception()
    if exc is not None:
        logger.warning("帮我写故事：存「没写完的故事稿」失败：%s", exc)


async def _finish_shielded(on_finish: FinishCb, status: str, text: str) -> None:
    """结束回调：放进独立任务 + asyncio.shield。生成器被取消（用户点停止）时取消只落在等待上，不落在存稿上。"""
    try:
        job = asyncio.ensure_future(on_finish(status, text))
    except Exception as exc:  # noqa: BLE001 —— 回调本身建不起来也不影响推流收尾
        logger.warning("帮我写故事：结束回调出错：%s", exc)
        return
    job.add_done_callback(_log_finish_error)
    try:
        import anyio

        with anyio.CancelScope(shield=True):
            await asyncio.wait_for(asyncio.shield(job), timeout=FINISH_WAIT_SEC)
    except BaseException:  # noqa: BLE001 —— 超时 / 又被取消：job 在后台照样跑完，错误由 _log_finish_error 记日志
        pass


async def ideate_events(
    run: Runner,
    *,
    key: str | None = None,
    meta: dict | None = None,
    ping_sec: float = PING_SEC,
    on_finish: FinishCb | None = None,
) -> AsyncGenerator[bytes, None]:
    """把一次写作变成 SSE 字节流。run(on_delta, on_thinking, on_retry) 返回最终正文。

    on_finish(status, text)：结束时调一次（见模块说明），用来存 / 清「没写完的故事稿」。
    """
    queue: asyncio.Queue[tuple[str, Any]] = asyncio.Queue()

    def on_delta(text: str) -> None:
        if text:
            queue.put_nowait(("delta", text))

    def on_thinking(chars: int = 0) -> None:
        queue.put_nowait(("thinking", chars))

    def on_retry(attempt: int = 1, reason: str = "") -> None:
        queue.put_nowait(("attempt", attempt))

    task = asyncio.ensure_future(run(on_delta, on_thinking, on_retry))
    task.add_done_callback(_swallow)
    if key:
        old = _ACTIVE.get(key)
        if old is not None and not old[0].done():
            logger.info("帮我写故事：%s 开始了新的一次，取消上一次", key)
            old[0].cancel()
        _ACTIVE[key] = (task, time.time())

    sent: list[str] = []
    thinking = False
    started = time.time()
    # 结束状态：没走到下面任何一个分支就结束（客户端断开 / 点了停止）= stopped
    final_status = "stopped"
    final_text = ""
    try:
        yield sse({"type": "meta", **(meta or {})})
        while True:
            getter = asyncio.ensure_future(queue.get())
            try:
                done, _ = await asyncio.wait(
                    {getter, task}, timeout=ping_sec, return_when=asyncio.FIRST_COMPLETED
                )
            finally:
                if not getter.done():
                    getter.cancel()
            events: list[tuple[str, Any]] = []
            if getter in done and not getter.cancelled():
                events.append(getter.result())
            if task in done:
                while not queue.empty():
                    events.append(queue.get_nowait())
            for kind, value in events:
                if kind == "delta":
                    thinking = False
                    sent.append(value)
                    yield sse({"type": "delta", "text": value})
                elif kind == "thinking":
                    if not thinking:
                        thinking = True
                        yield sse({"type": "thinking", "thinking": True})
                elif kind == "attempt":
                    # 上游要重发：前端清掉写了一半的正文
                    sent.clear()
                    thinking = False
                    yield sse({"type": "attempt", "label": f"网络不稳，正在重新写（第 {value} 次重试）"})
            if task in done:
                break
            if not done:
                yield PING

        if task.cancelled():
            final_status = "superseded"
            yield sse({"type": "error", "message": SUPERSEDED_ERROR})
            return
        exc = task.exception()
        if exc is not None:
            if _is_ark_error(exc):
                message = friendly_error(exc)
            else:
                logger.error("帮我写故事失败", exc_info=exc)
                message = GENERIC_ERROR
            final_status, final_text = "error", "".join(sent)
            yield sse({"type": "error", "message": message, "partial": final_text})
            return
        text = _strip_thinking(task.result() or "").strip()
        if not text:
            final_status = "error"
            yield sse({"type": "error", "message": EMPTY_ERROR})
            return
        final_status, final_text = "done", text
        if not sent:
            # 渠道不支持流式（演示模式 / Muse 等）：整段一次发出
            yield sse({"type": "delta", "text": text})
        logger.info("帮我写故事：写完 %s 字，用时 %.1fs", len(text), time.time() - started)
        yield sse({"type": "done", "content": text})
    finally:
        if key and _ACTIVE.get(key, (None,))[0] is task:
            _ACTIVE.pop(key, None)
        if not task.done():
            # 用户点了停止 / 网络断了：取消上游请求（httpx 流随之关闭，模型不再继续写）
            task.cancel()
            logger.info(
                "帮我写故事：客户端已断开，已取消上游请求（已写出 %s 字）", len("".join(sent)),
            )
            try:
                import anyio

                with anyio.CancelScope(shield=True):
                    await asyncio.wait({task}, timeout=CANCEL_WAIT_SEC)
            except BaseException:  # noqa: BLE001 —— 收尾等待失败不影响取消本身
                pass
        if on_finish is not None and final_status != "superseded":
            # 被新的一次替换掉的那次不存：新的那次结束时自己会存 / 清
            if final_status == "stopped":
                final_text = "".join(sent)
            if final_status != "done":
                final_text = _strip_thinking(final_text).strip()
            await _finish_shielded(on_finish, final_status, final_text)
