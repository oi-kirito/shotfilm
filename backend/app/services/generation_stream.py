"""生成过程：边生成边看（流式文本、阶段步骤、逐条出现的结果、ComfyUI 预览帧）。

给「等文本模型 / 等出片」的地方共用，目标是让用户实时看到 AI 正在写什么、进行到哪一步，
而不是转圈等到最后一次性出结果。本模块只放**可复用的零件**，不改任何现有流程；
怎么接进各个 handler / 接口见 docs/交接资料/打磨_生成过程动态.md 的「接入清单」。

零件：
- ThinkFilter：逐段过滤 <think>…</think>。官方 H3 写稿是 disable_thinking 的，但有的渠道仍会吐
  reasoning_content 或把思考写进 <think> 标签；流式显示时一律不露出思考内容，只给「正在构思」信号。
- stream_completion：OpenAI 兼容 / 方舟的流式补全，边收边回调 on_delta（只给正文），
  返回值和 ArkClient.stream_chat 一样（choices[0].message.content + usage），可以直接替换。
- JsonArrayItems / partial_string_value：模型输出 JSON 时，从半截文本里逐条取出已经写完的对象
  （分镜、片段、人物），以及当前正在写的那个字段，用来做「逐条出现的分镜卡片」。
- LiveBoard + open_board / get_board / live_board：每个任务一块内存里的「生成看板」
  （正文、阶段、已出现的条目、状态）。任务和接口在同一个进程（uvicorn 单进程 + TaskRuntime），
  不写库、不和 task.result 抢写；重启后看板没了，前端退回原来的进度条。
- board_events：把看板变成 SSE 事件流，给 GET /tasks/{id}/stream 这类只读接口用。
- parse_comfy_preview / remember_preview / latest_preview：ComfyUI WebSocket 二进制预览帧。
- comfy_segment_label：两段采样时叫「低采样 / 高采样」。

纯函数部分不依赖数据库；ArkError 等在用到时才导入，测试可以单独导入本模块。
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import re
import struct
import time
from collections import OrderedDict
from collections.abc import AsyncGenerator, Callable, Iterable
from typing import Any

logger = logging.getLogger(__name__)

THINK_OPEN = "<think>"
THINK_CLOSE = "</think>"

# 看板里正文最多留多少字（再长只留尾部；官方 H3 英文稿约 7–9 千字符，整集提示词 JSON 可能 3 万）
BOARD_MAX_CHARS = 60000
# 快照里默认只带最后这么多字（前端只显示尾部，避免每次轮询都传整篇）
SNAPSHOT_TAIL = 4000
# 任务结束后看板再留多久（秒）：用户停止后还能看到「停止前写好的部分」
BOARD_KEEP_SEC = 600.0
_BOARD_KEEP_MAX = 64


# ====================================================================== 思考内容过滤


def _partial_suffix(text: str, tag: str) -> int:
    """text 末尾和 tag 开头重合的最长长度（不含整段 tag）：跨段切开的标签先留着，下一段再判断。"""
    for k in range(min(len(tag) - 1, len(text)), 0, -1):
        if text.endswith(tag[:k]):
            return k
    return 0


class ThinkFilter:
    """逐段过滤 <think>…</think>，只放行正文。

    - 标签被切在两段里（「<thi」+「nk>」）也能认出；
    - 没闭合的 <think> 到结束都算思考，不放出；
    - 闭合标签后紧跟的一个换行一起去掉；
    - thinking_chars 记被藏起来的字数，界面只显示「正在构思」，不显示内容。
    """

    def __init__(self) -> None:
        self._buf = ""
        self._inside = False
        self._eat_newline = False
        self.thinking_chars = 0

    @property
    def inside(self) -> bool:
        return self._inside

    def feed(self, text: str) -> str:
        self._buf += text or ""
        out: list[str] = []
        while self._buf:
            if self._inside:
                cut = self._buf.find(THINK_CLOSE)
                if cut < 0:
                    keep = _partial_suffix(self._buf, THINK_CLOSE)
                    self.thinking_chars += len(self._buf) - keep
                    self._buf = self._buf[len(self._buf) - keep:] if keep else ""
                    break
                self.thinking_chars += cut
                self._buf = self._buf[cut + len(THINK_CLOSE):]
                self._inside = False
                self._eat_newline = True
                continue
            if self._eat_newline:
                if self._buf.startswith("\r\n"):
                    self._buf = self._buf[2:]
                elif self._buf.startswith("\n"):
                    self._buf = self._buf[1:]
                self._eat_newline = False
                if not self._buf:
                    break
            cut = self._buf.find(THINK_OPEN)
            if cut < 0:
                keep = _partial_suffix(self._buf, THINK_OPEN)
                out.append(self._buf[: len(self._buf) - keep])
                self._buf = self._buf[len(self._buf) - keep:] if keep else ""
                break
            out.append(self._buf[:cut])
            self._buf = self._buf[cut + len(THINK_OPEN):]
            self._inside = True
        return "".join(out)

    def flush(self) -> str:
        """结束时把留着的半截标签放出来（不是标签的话）；还在思考里就丢掉。"""
        rest, self._buf = self._buf, ""
        if self._inside:
            self.thinking_chars += len(rest)
            return ""
        return rest


def strip_thinking(text: str) -> str:
    """一次性去掉整段文本里的思考内容（完整结果入库前用）。"""
    f = ThinkFilter()
    return f.feed(text or "") + f.flush()


# ====================================================================== 流式补全


DeltaCallback = Callable[[str], Any]
ThinkingCallback = Callable[[int], Any]


def _call(cb: Callable | None, value) -> None:
    if cb is None:
        return
    try:
        cb(value)
    except Exception:  # noqa: BLE001 —— 显示用的回调出错不能打断生成
        logger.exception("生成过程回调出错（已忽略）")


def _delta_reasoning(delta: dict) -> int:
    """思考增量的字数：reasoning_content / reasoning（部分渠道）。只计数，不显示。"""
    total = 0
    for key in ("reasoning_content", "reasoning"):
        value = delta.get(key)
        if isinstance(value, str):
            total += len(value)
    return total


async def desktop_completion(client, url: str, headers: dict, body: dict, on_preview) -> dict:
    """本机桥接用 NDJSON 分开发送预览和最终结果。断流时不能把半稿当成成稿或重复扣费。"""
    import httpx

    from app.services.ark.client import ArkError

    text = ""
    # 本机 API 的 GZip 中间件会攒满压缩块才输出，短剧本会一直等到整轮结束。
    headers = {**headers, "Accept-Encoding": "identity"}
    try:
        async with client.stream("POST", url, headers=headers, json={**body, "preview": True}) as response:
            if response.status_code >= 400:
                await response.aread()
                data = response.json()
                raise ArkError(data.get("detail") or data.get("error") or "本机模型请求失败",
                               status_code=response.status_code)
            async for line in response.aiter_lines():
                if not line:
                    continue
                event = json.loads(line)
                if event.get("error"):
                    raise ArkError(event["error"], status_code=409)
                if "result" in event:
                    return event["result"]
                if "preview" in event or "delta" in event:
                    text = event["preview"] if "preview" in event else text + event["delta"]
                    _call(on_preview, text)
    except (httpx.HTTPError, ValueError) as exc:
        raise ArkError("本机模型连接中断，未自动重发，请检查连接", status_code=409) from exc
    raise ArkError("本机模型未返回完整结果，未自动重发", status_code=409)


async def stream_completion(
    client,
    body: dict,
    *,
    on_delta: DeltaCallback | None = None,
    on_thinking: ThinkingCallback | None = None,
    read_sec: float | None = None,
    transport=None,
) -> dict:
    """流式补全，边收边把**正文**回调给 on_delta；返回值和 ArkClient.stream_chat 相同。

    - 思考（reasoning_content / <think>）不进 on_delta、不进返回的 content，只回调 on_thinking(字数)；
    - 收到 finish_reason 就结束（有的网关收完不断开连接）；
    - 和 _stream_chat_once 同样严格：没收完（length 等）或提前断开就抛 ArkError——
      但已经回调出去的部分留在看板里，用户能看到停在哪、可以复制草稿。
    - 上游不支持流式、直接回 JSON 时照常返回，并把整段一次性回调出去。
    """
    import httpx

    from app.services.ark.client import ArkError, _friendly_error

    think = ThinkFilter()
    content: list[str] = []
    usage = None
    finish_reason = None
    done = False

    def emit(text: str) -> None:
        visible = think.feed(text)
        if think.thinking_chars and think.inside:
            _call(on_thinking, think.thinking_chars)
        if visible:
            content.append(visible)
            _call(on_delta, visible)

    kwargs: dict = {"timeout": client._timeout(read_sec), "trust_env": getattr(client, "_trust_env", True)}
    if transport is not None:
        kwargs["transport"] = transport
    try:
        async with httpx.AsyncClient(**kwargs) as http:
            async with http.stream(
                "POST", client._url("/chat/completions"),
                headers=client._headers(), json={**body, "stream": True},
            ) as response:
                if response.status_code >= 400:
                    await response.aread()
                    raise ArkError(
                        _friendly_error(response.status_code, response.text, body.get("model")),
                        status_code=response.status_code, raw=response.text[:2000],
                    )
                if "application/json" in response.headers.get("content-type", ""):
                    await response.aread()
                    data = response.json()
                    choice = ((data.get("choices") or [{}])[0]) if isinstance(data, dict) else {}
                    if choice.get("finish_reason") not in (None, "stop"):
                        raise ArkError(f"上游未完整生成文本（{choice['finish_reason']}）")
                    text = strip_thinking(((choice.get("message") or {}).get("content") or ""))
                    if text:
                        _call(on_delta, text)
                    return {"choices": [{"message": {"content": text}, "finish_reason": choice.get("finish_reason")}],
                            "usage": (data or {}).get("usage")}
                async for line in response.aiter_lines():
                    if not line.startswith("data:"):
                        continue
                    payload = line[5:].strip()
                    if payload == "[DONE]":
                        done = True
                        break
                    try:
                        chunk = json.loads(payload)
                    except ValueError:
                        continue
                    if chunk.get("error"):
                        raise ArkError("上游文本流返回错误", raw=payload[:2000])
                    usage = chunk.get("usage") or usage
                    for choice in chunk.get("choices") or []:
                        if choice.get("index", 0) != 0:
                            continue
                        finish_reason = choice.get("finish_reason") or finish_reason
                        delta = choice.get("delta") or {}
                        hidden = _delta_reasoning(delta)
                        if hidden:
                            think.thinking_chars += hidden
                            _call(on_thinking, think.thinking_chars)
                        text = delta.get("content")
                        if isinstance(text, str) and text:
                            emit(text)
                    if finish_reason is not None:
                        break
    except httpx.TransportError as exc:
        from app.services.ark.client import _stream_transport_message

        raise ArkError(_stream_transport_message(exc), transient=True) from exc
    tail = think.flush()
    if tail:
        content.append(tail)
        _call(on_delta, tail)
    if finish_reason not in (None, "stop"):
        raise ArkError(f"上游未完整生成文本（{finish_reason}）")
    if not content or (not done and finish_reason != "stop"):
        raise ArkError("上游文本流提前结束，未收到完整结果", transient=True)
    return {"choices": [{"message": {"content": "".join(content)}, "finish_reason": finish_reason}], "usage": usage}


# ====================================================================== 半截 JSON


class JsonArrayItems:
    """从不断变长的 JSON 文本里，逐条取出某个数组里已经写完的对象。

    key=None：取第一个数组（顶层就是数组、或 {"shots": [...]} 里第一个出现的）；
    key="shots"：取 "shots": [ … ] 里的对象。只认对象元素；写坏的那条跳过，不影响后面。
    """

    def __init__(self, key: str | None = None) -> None:
        self.key = key
        self._pattern = re.compile(r'"' + re.escape(key) + r'"\s*:\s*\[') if key else re.compile(r"\[")
        self.buf = ""
        self._seek_from = 0
        self.state = "seek"  # seek / array / closed
        self._pos = 0
        self._depth = 0
        self._in_str = False
        self._esc = False
        self._obj_start = -1
        self.count = 0

    def reset(self) -> None:
        self.__init__(self.key)

    def feed(self, text: str) -> list[dict]:
        self.buf += text or ""
        found: list[dict] = []
        if self.state == "closed":
            return found
        if self.state == "seek":
            match = self._pattern.search(self.buf, self._seek_from)
            if not match:
                self._seek_from = max(0, len(self.buf) - (len(self.key or "") + 16))
                return found
            self.state = "array"
            self._pos = match.end()
        b = self.buf
        i = self._pos
        while i < len(b):
            ch = b[i]
            if self._in_str:
                if self._esc:
                    self._esc = False
                elif ch == "\\":
                    self._esc = True
                elif ch == '"':
                    self._in_str = False
            elif ch == '"':
                self._in_str = True
            elif ch in "{[":
                if self._depth == 0 and ch == "{":
                    self._obj_start = i
                self._depth += 1
            elif ch in "}]":
                if self._depth == 0:
                    if ch == "]":
                        self.state = "closed"
                        i += 1
                        break
                else:
                    self._depth -= 1
                    if self._depth == 0 and ch == "}" and self._obj_start >= 0:
                        try:
                            item = json.loads(b[self._obj_start: i + 1])
                        except ValueError:
                            item = None
                        if isinstance(item, dict):
                            found.append(item)
                            self.count += 1
                        self._obj_start = -1
            i += 1
        self._pos = i
        return found


_JSON_ESCAPES = {'"': '"', "\\": "\\", "/": "/", "b": "\b", "f": "\f", "n": "\n", "r": "\r", "t": "\t"}


def partial_string_value(text: str, key: str) -> str | None:
    """最后一次出现的 "key": "……" 的值（可以还没写完），按 JSON 转义还原。没有返回 None。

    用来显示「正在写第 3 镜：林川推门进来……」。
    """
    if not text or not key:
        return None
    matches = list(re.finditer(r'"' + re.escape(key) + r'"\s*:\s*"', text))
    if not matches:
        return None
    i = matches[-1].end()
    out: list[str] = []
    while i < len(text):
        ch = text[i]
        if ch == '"':
            break
        if ch == "\\":
            if i + 1 >= len(text):
                break
            nxt = text[i + 1]
            if nxt == "u":
                code = text[i + 2: i + 6]
                if len(code) < 4:
                    break
                try:
                    out.append(chr(int(code, 16)))
                except ValueError:
                    pass
                i += 6
                continue
            out.append(_JSON_ESCAPES.get(nxt, nxt))
            i += 2
            continue
        out.append(ch)
        i += 1
    return "".join(out)


# ====================================================================== 生成看板


STEP_STATES = ("todo", "doing", "done", "error", "skipped")


class LiveBoard:
    """一个任务的生成看板：正文（已滤掉思考）、阶段步骤、逐条出现的条目、状态。

    handler 里的用法（示意）::

        async with live_board(ctx.task.id, steps=[("plan", "规划整集切点"), ("split", "拆分镜")],
                              item_key="shots") as board:
            board.step("plan")
            result = await ark_chat(..., on_delta=board.feed, on_thinking=board.note_thinking)
            board.step("split")

    前端订阅：GET /tasks/{id}/stream（board_events），或轮询 GET /tasks/{id}/live（snapshot）。
    """

    def __init__(
        self,
        task_id: str,
        *,
        steps: Iterable[tuple[str, str]] | None = None,
        item_key: str | None = None,
        title: str = "",
        max_chars: int = BOARD_MAX_CHARS,
        clock: Callable[[], float] = time.time,
    ) -> None:
        self.task_id = str(task_id)
        self.title = title
        self._clock = clock
        self.started_at = clock()
        self.updated_at = self.started_at
        self.version = 0
        self.status = "running"  # running / done / stopped / error
        self.error: str | None = None
        self.text = ""
        self.dropped = 0  # 超过 max_chars 被丢掉的开头字数
        self._max = max(1000, int(max_chars))
        self.attempt = 0
        self.attempt_label = ""
        self.thinking = False
        self.thinking_chars = 0
        self._think = ThinkFilter()
        self.steps: list[dict] = [{"key": k, "label": label, "state": "todo"} for k, label in (steps or [])]
        self.items: list[dict] = []
        self._item_key = item_key
        self._items = JsonArrayItems(item_key) if item_key is not None else None
        self._waiters: list[asyncio.Future] = []

    # ---------------------------------------------------------------- 写
    def _touch(self) -> None:
        self.version += 1
        self.updated_at = self._clock()
        waiters, self._waiters = self._waiters, []
        for fut in waiters:
            if not fut.done():
                fut.set_result(self.version)

    def feed(self, delta: str) -> None:
        """收一段模型输出（可以是原始流，<think> 会被滤掉）。"""
        visible = self._think.feed(delta or "")
        if self._think.inside and not visible:
            self.note_thinking(self._think.thinking_chars)
            return
        if not visible:
            return
        self.thinking = False
        self.text += visible
        if len(self.text) > self._max:
            cut = len(self.text) - self._max
            self.text = self.text[cut:]
            self.dropped += cut
        if self._items is not None:
            for item in self._items.feed(visible):
                self.items.append(item)
        self._touch()

    def note_thinking(self, chars: int = 0) -> None:
        """模型在思考（内容不显示）。只在状态变化或每多 400 字时通知一次，避免刷屏。"""
        chars = int(chars or 0)
        changed = not self.thinking or chars - self.thinking_chars >= 400
        self.thinking = True
        self.thinking_chars = max(self.thinking_chars, chars)
        if changed:
            self._touch()

    def new_attempt(self, label: str = "") -> None:
        """重试 / 修正：清空正文和条目重新写（上一版已经没用了），记第几次。"""
        self.attempt += 1
        self.attempt_label = label or f"第 {self.attempt + 1} 次尝试"
        self.text = ""
        self.dropped = 0
        self.thinking = False
        self._think = ThinkFilter()
        self.items = []
        if self._items is not None:
            self._items = JsonArrayItems(self._item_key)
        self._touch()

    def set_steps(self, steps: Iterable[tuple[str, str]]) -> None:
        old = {s["key"]: s for s in self.steps}
        self.steps = [{**old.get(k, {}), "key": k, "label": label, "state": old.get(k, {}).get("state", "todo")}
                      for k, label in steps]
        self._touch()

    def step(self, key: str, state: str = "doing", detail: str | None = None, label: str | None = None) -> None:
        """进入 / 标记某一步。进入新的一步时，前面还在 doing 的自动记为 done。没有这一步就追加。"""
        if state not in STEP_STATES:
            state = "doing"
        index = next((i for i, s in enumerate(self.steps) if s["key"] == key), -1)
        if index < 0:
            self.steps.append({"key": key, "label": label or key, "state": "todo"})
            index = len(self.steps) - 1
        if state == "doing":
            for i, s in enumerate(self.steps):
                if i < index and s["state"] in ("doing", "todo"):
                    s["state"] = "done" if s["state"] == "doing" else "skipped"
        rec = self.steps[index]
        rec["state"] = state
        if label:
            rec["label"] = label
        if detail is not None:
            rec["detail"] = detail
        self._touch()

    def finish(self, status: str = "done", error: str | None = None) -> None:
        tail = self._think.flush()
        if tail:
            self.text += tail
        self.status = status if status in ("done", "stopped", "error") else "done"
        self.error = error
        self.thinking = False
        for s in self.steps:
            if s["state"] == "doing":
                s["state"] = "done" if self.status == "done" else ("error" if self.status == "error" else "todo")
        self._touch()

    # ---------------------------------------------------------------- 读
    def snapshot(self, *, tail: int | None = SNAPSHOT_TAIL) -> dict:
        text = self.text if tail is None or len(self.text) <= tail else self.text[-tail:]
        return {
            "task_id": self.task_id,
            "title": self.title,
            "status": self.status,
            "error": self.error,
            "text": text,
            "text_offset": self.dropped + len(self.text) - len(text),
            "chars": self.dropped + len(self.text),
            "thinking": self.thinking,
            "attempt": self.attempt,
            "attempt_label": self.attempt_label,
            "steps": [dict(s) for s in self.steps],
            "items": list(self.items),
            "started_at": round(self.started_at, 1),
            "updated_at": round(self.updated_at, 1),
            "version": self.version,
        }

    def result_patch(self, tail: int = 600) -> dict:
        """给 ProgressTicker(result_patch=…) 用的小快照：只带尾部 600 字、步骤和条目数（写进 task.result.live）。"""
        snap = self.snapshot(tail=tail)
        return {"live": {k: snap[k] for k in ("text", "chars", "thinking", "steps", "attempt", "status")}
                | {"items": len(self.items)}}

    async def wait_change(self, version: int, timeout: float) -> int:
        """等到 version 变化（或超时），返回当前 version。"""
        if self.version != version:
            return self.version
        fut = asyncio.get_running_loop().create_future()
        self._waiters.append(fut)
        with contextlib.suppress(asyncio.TimeoutError):
            await asyncio.wait_for(asyncio.shield(fut), timeout=timeout)
        return self.version


_BOARDS: dict[str, LiveBoard] = {}
_CLOSED: "OrderedDict[str, tuple[float, LiveBoard]]" = OrderedDict()


def _prune(now: float) -> None:
    while _CLOSED:
        task_id, (closed_at, _board) = next(iter(_CLOSED.items()))
        if now - closed_at <= BOARD_KEEP_SEC and len(_CLOSED) <= _BOARD_KEEP_MAX:
            break
        _CLOSED.pop(task_id, None)


def open_board(task_id: str, **kw) -> LiveBoard:
    """开一块看板（同一任务重开会替换旧的，比如任务重试）。"""
    task_id = str(task_id)
    _CLOSED.pop(task_id, None)
    board = LiveBoard(task_id, **kw)
    _BOARDS[task_id] = board
    return board


def get_board(task_id: str) -> LiveBoard | None:
    task_id = str(task_id or "")
    board = _BOARDS.get(task_id)
    if board is not None:
        return board
    _prune(time.time())
    kept = _CLOSED.get(task_id)
    return kept[1] if kept else None


def close_board(task_id: str, status: str = "done", error: str | None = None) -> None:
    board = _BOARDS.pop(str(task_id), None)
    if board is None:
        return
    if board.status == "running":
        board.finish(status, error)
    now = time.time()
    _CLOSED[str(task_id)] = (now, board)
    _CLOSED.move_to_end(str(task_id))
    _prune(now)


@contextlib.asynccontextmanager
async def live_board(task_id: str, **kw):
    """开看板 → 结束时按结果收尾：正常 done、被取消（用户点停止）stopped、出错 error。

    停止时正文留在看板里 BOARD_KEEP_SEC 秒，前端显示「已停止，以下是停止前写好的部分（未保存）」。
    """
    board = open_board(task_id, **kw)
    try:
        yield board
    except asyncio.CancelledError:
        close_board(task_id, "stopped")
        raise
    except Exception as exc:  # noqa: BLE001
        close_board(task_id, "error", str(exc)[:300] or "生成失败")
        raise
    else:
        close_board(task_id, "done")


# ====================================================================== SSE


def sse(event: dict) -> bytes:
    """和 workspace_assistant._sse 同一格式：data: <json>\\n\\n。"""
    return f"data: {json.dumps(event, ensure_ascii=False)}\n\n".encode("utf-8")


async def board_events(
    task_id: str,
    *,
    snapshot_tail: int | None = SNAPSHOT_TAIL,
    heartbeat: float = 15.0,
    max_sec: float = 3600.0,
    wait_board_sec: float = 5.0,
    poll: float = 0.25,
) -> AsyncGenerator[bytes, None]:
    """把看板变成 SSE：先发一次 snapshot，之后 delta（新增正文）/ steps / item / thinking，结束发 end。

    任务还没开看板（排队中）时最多等 wait_board_sec 秒；一直没有就发 {"type": "absent"} 结束，
    前端退回按 task.progress / stage 显示（现在的样子）。
    """
    started = time.monotonic()
    board = get_board(task_id)
    while board is None and time.monotonic() - started < wait_board_sec:
        await asyncio.sleep(poll)
        board = get_board(task_id)
    if board is None:
        yield sse({"type": "absent", "task_id": str(task_id)})
        return
    snap = board.snapshot(tail=snapshot_tail)
    # yield 期间模型可能已写完，必须先记住这一帧的游标，结束前再发完尾部。
    sent_chars = snap["chars"]
    sent_items = len(board.items)
    sent_steps = json.dumps(board.steps, ensure_ascii=False, sort_keys=True)
    sent_thinking = board.thinking
    sent_attempt = board.attempt
    version = board.version
    yield sse({"type": "snapshot", **snap})
    last_beat = time.monotonic()
    while (board.status == "running" or board.version != version) and time.monotonic() - started < max_sec:
        version = await board.wait_change(version, timeout=heartbeat)
        current = get_board(task_id)
        if current is not None and current is not board:  # 任务重试换了新看板
            board = current
            snap = board.snapshot(tail=snapshot_tail)
            sent_chars, sent_items, sent_attempt = snap["chars"], len(board.items), board.attempt
            sent_steps = json.dumps(board.steps, ensure_ascii=False, sort_keys=True)
            sent_thinking = board.thinking
            version = board.version
            yield sse({"type": "snapshot", **snap})
            continue
        if board.attempt != sent_attempt:
            sent_attempt = board.attempt
            sent_chars, sent_items = 0, 0
            yield sse({"type": "attempt", "attempt": board.attempt, "label": board.attempt_label})
        total = board.dropped + len(board.text)
        if total > sent_chars:
            start = max(0, sent_chars - board.dropped)
            yield sse({"type": "delta", "text": board.text[start:], "offset": sent_chars})
            sent_chars = total
        if len(board.items) > sent_items:
            for item in board.items[sent_items:]:
                yield sse({"type": "item", "index": sent_items, "item": item})
                sent_items += 1
        steps_now = json.dumps(board.steps, ensure_ascii=False, sort_keys=True)
        if steps_now != sent_steps:
            sent_steps = steps_now
            yield sse({"type": "steps", "steps": board.steps})
        if board.thinking != sent_thinking:
            sent_thinking = board.thinking
            yield sse({"type": "thinking", "thinking": board.thinking})
        if time.monotonic() - last_beat >= heartbeat:
            last_beat = time.monotonic()
            yield b": keep-alive\n\n"
    yield sse({"type": "end", "status": board.status, "error": board.error, "chars": board.dropped + len(board.text)})


# ====================================================================== ComfyUI 预览帧

# ComfyUI WebSocket 二进制消息：前 4 字节事件类型（大端）。
COMFY_PREVIEW_IMAGE = 1  # 之后 4 字节图片格式（1=JPEG 2=PNG），再后面是图片
COMFY_PREVIEW_WITH_METADATA = 4  # 之后 4 字节元数据长度 + JSON（node_id / prompt_id / image_type）+ 图片
_COMFY_FORMATS = {1: "image/jpeg", 2: "image/png"}
PREVIEW_MAX_BYTES = 2 * 1024 * 1024


def parse_comfy_preview(message: bytes) -> dict | None:
    """解析一条 ComfyUI 二进制预览消息，返回 {"mime", "data", "meta"}；不是预览图返回 None。

    要云机的 ComfyUI 以 --preview-method auto / latent2rgb / taesd 启动才会发；视频工作流一般只有
    首帧的低清潜空间预览（够看构图和人物走位，看不了画质）。
    """
    if not isinstance(message, (bytes, bytearray)) or len(message) < 8:
        return None
    data = bytes(message)
    (event,) = struct.unpack(">I", data[:4])
    if event == COMFY_PREVIEW_IMAGE:
        (fmt,) = struct.unpack(">I", data[4:8])
        image = data[8:]
        meta: dict = {}
        mime = _COMFY_FORMATS.get(fmt, "image/jpeg")
    elif event == COMFY_PREVIEW_WITH_METADATA:
        (length,) = struct.unpack(">I", data[4:8])
        if length <= 0 or 8 + length > len(data):
            return None
        try:
            meta = json.loads(data[8: 8 + length].decode("utf-8"))
        except (ValueError, UnicodeDecodeError):
            return None
        if not isinstance(meta, dict):
            meta = {}
        image = data[8 + length:]
        mime = str(meta.get("image_type") or "image/jpeg")
    else:
        return None
    if not image or len(image) > PREVIEW_MAX_BYTES:
        return None
    return {"mime": mime, "data": image, "meta": meta}


_PREVIEWS: "OrderedDict[str, dict]" = OrderedDict()
_PREVIEW_KEEP = 32


def remember_preview(key: str, preview: dict | None, *, now: float | None = None) -> None:
    """记下某个 prompt / 任务最新的一张预览图（只留最新的，内存里最多 32 个）。"""
    if not key or not preview:
        return
    rec = {**preview, "at": float(now if now is not None else time.time()),
           "count": int((_PREVIEWS.get(key) or {}).get("count") or 0) + 1}
    _PREVIEWS[key] = rec
    _PREVIEWS.move_to_end(key)
    while len(_PREVIEWS) > _PREVIEW_KEEP:
        _PREVIEWS.popitem(last=False)


def latest_preview(key: str) -> dict | None:
    return _PREVIEWS.get(key or "")


def forget_preview(key: str) -> None:
    _PREVIEWS.pop(key or "", None)


def comfy_segment_label(index: int, count: int) -> str:
    """两段采样叫「低采样 / 高采样」（U24：先低分辨率、放大后再高分辨率），其他按「第 N 段采样」。"""
    if count == 2 and index in (0, 1):
        return ("低采样", "高采样")[index]
    if count <= 1:
        return "采样"
    return f"第 {index + 1} 段采样"


def comfy_steps(phase: dict | None) -> list[dict]:
    """按 progress.comfy_phase 的结果给出四段式步骤：准备 → 各段采样 → 解码合成（→ 保存）。"""
    phase = phase or {}
    kind = str(phase.get("kind") or "")
    count = max(1, int(phase.get("count") or 1))
    index = int(phase.get("index") or 0)
    steps = [{"key": "prep", "label": "准备", "state": "todo"}]
    steps += [{"key": f"seg{i}", "label": comfy_segment_label(i, count), "state": "todo"} for i in range(count)]
    steps.append({"key": "decode", "label": "解码合成", "state": "todo"})
    if kind == "prep":
        current = 0
    elif kind == "sample":
        current = 1 + min(index, count - 1)
        k, n = int(phase.get("k") or 0), int(phase.get("n") or 0)
        if n > 0:
            steps[current]["detail"] = f"{k}/{n} 步"
    elif kind in ("decode", "combine"):
        current = count + 1
    elif kind == "save":
        for s in steps:
            s["state"] = "done"
        return steps
    else:
        return steps
    for i, s in enumerate(steps):
        s["state"] = "done" if i < current else ("doing" if i == current else "todo")
    return steps
