"""生成过程零件（services/generation_stream.py）：离线，不调上游、不写库。"""

import asyncio
import json
import struct

import httpx
import pytest

from app.services import generation_stream as gs


# ---------------------------------------------------------------- 思考过滤


def test_think_filter_hides_thinking_even_when_tags_are_split():
    f = gs.ThinkFilter()
    parts = ["<thi", "nk>先想想人物关系", "……</thi", "nk>\n第一镜：", "林川推门<", "进来"]
    out = "".join(f.feed(p) for p in parts) + f.flush()
    assert out == "第一镜：林川推门<进来"
    assert f.thinking_chars >= len("先想想人物关系……")


def test_think_filter_unclosed_thinking_never_leaks():
    f = gs.ThinkFilter()
    assert f.feed("正文开头<think>这段是思考") == "正文开头"
    assert f.flush() == ""
    assert gs.strip_thinking("<think>a</think>\nB") == "B"
    assert gs.strip_thinking("没有标签 <thin") == "没有标签 <thin"


# ---------------------------------------------------------------- 半截 JSON


def test_json_array_items_emits_each_finished_shot_once():
    text = '{"title":"第1集","shots":[{"body":"林川推门，说\\"你来了\\"}"},{"body":"苏晚抬头"},{"body":"半截'
    items = gs.JsonArrayItems("shots")
    got = []
    for i in range(0, len(text), 7):  # 7 个字一段地喂，模拟流式
        got += items.feed(text[i:i + 7])
    assert [x["body"] for x in got] == ['林川推门，说"你来了"}', "苏晚抬头"]
    assert items.feed('"}]}') == [{"body": "半截"}]
    assert items.state == "closed"
    assert items.feed(',{"body":"数组外"}') == []


def test_json_array_items_without_key_and_nested_arrays():
    items = gs.JsonArrayItems()
    got = items.feed('```json\n[{"a":[1,{"b":2}]},"跳过字符串",{"c":"]"}]')
    assert got == [{"a": [1, {"b": 2}]}, {"c": "]"}]


def test_partial_string_value_reads_the_field_being_written():
    text = '{"shots":[{"body":"第一镜"},{"body":"林川\\n推门\\u8fdb'
    assert gs.partial_string_value(text, "body") == "林川\n推门进"
    assert gs.partial_string_value(text, "missing") is None


# ---------------------------------------------------------------- 看板


def test_live_board_steps_text_items_and_tail():
    board = gs.LiveBoard("t1", steps=[("plan", "规划整集切点"), ("split", "拆分镜"), ("check", "校验")],
                         item_key="shots", max_chars=1000)
    board.step("plan")
    board.feed("<think>不显示</think>")
    assert board.thinking is False and board.text == ""
    board.step("split", detail="第 1/3 段")
    board.feed('{"shots":[{"body":"甲"},')
    board.feed('{"body":"乙"}]}')
    assert [s["state"] for s in board.steps] == ["done", "doing", "todo"]
    assert [i["body"] for i in board.items] == ["甲", "乙"]
    board.feed("x" * 2000)
    snap = board.snapshot(tail=100)
    assert len(snap["text"]) == 100 and snap["chars"] == board.dropped + len(board.text)
    assert snap["text_offset"] + len(snap["text"]) == snap["chars"]
    patch = board.result_patch(tail=50)["live"]
    assert len(patch["text"]) == 50 and patch["items"] == 2
    board.new_attempt("修正格式")
    assert board.text == "" and board.items == [] and board.attempt == 1
    board.finish("stopped")
    assert board.status == "stopped" and board.steps[1]["state"] == "todo"


def test_live_board_step_skips_untouched_earlier_steps():
    board = gs.LiveBoard("t2", steps=[("direction", "规划机位"), ("write", "写提示词")])
    board.step("write")
    assert [s["state"] for s in board.steps] == ["skipped", "doing"]
    board.step("extra", label="编译英文稿")
    assert board.steps[-1]["label"] == "编译英文稿"


@pytest.mark.asyncio
async def test_live_board_context_marks_stopped_on_cancel_and_keeps_text():
    async def job():
        async with gs.live_board("t-cancel", steps=[("write", "写故事")]) as board:
            board.step("write")
            board.feed("已经写好的半段")
            await asyncio.sleep(10)

    task = asyncio.create_task(job())
    await asyncio.sleep(0.01)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    kept = gs.get_board("t-cancel")
    assert kept is not None and kept.status == "stopped" and kept.text == "已经写好的半段"


@pytest.mark.asyncio
async def test_board_events_streams_snapshot_deltas_items_and_end():
    board = gs.open_board("t-sse", steps=[("write", "写分镜")], item_key="shots")

    async def producer():
        await asyncio.sleep(0.02)
        board.step("write")
        board.feed('{"shots":[{"body":"甲"}')
        await asyncio.sleep(0.02)
        board.feed("]}")
        gs.close_board("t-sse", "done")

    asyncio.create_task(producer())
    events = []
    async for chunk in gs.board_events("t-sse", heartbeat=1):
        if chunk.startswith(b"data:"):
            events.append(json.loads(chunk[5:].decode("utf-8")))
    kinds = [e["type"] for e in events]
    assert kinds[0] == "snapshot" and kinds[-1] == "end"
    assert "".join(e["text"] for e in events if e["type"] == "delta") == '{"shots":[{"body":"甲"}]}'
    assert [e["item"]["body"] for e in events if e["type"] == "item"] == ["甲"]
    assert events[-1]["status"] == "done"


@pytest.mark.asyncio
async def test_board_events_does_not_lose_the_end_while_sending_a_snapshot():
    board = gs.open_board("analysis-fast")
    board.feed("前半段")
    stream = gs.board_events("analysis-fast")
    assert json.loads((await anext(stream))[5:])["text"] == "前半段"
    board.feed("后半段")
    gs.close_board("analysis-fast")
    rest = [json.loads(chunk[5:]) async for chunk in stream]
    assert [event["type"] for event in rest] == ["delta", "end"]
    assert rest[0]["text"] == "后半段"


@pytest.mark.asyncio
async def test_board_events_absent_when_task_has_no_board():
    chunks = [c async for c in gs.board_events("nope", wait_board_sec=0.01, poll=0.005)]
    assert json.loads(chunks[0][5:]) == {"type": "absent", "task_id": "nope"}


# ---------------------------------------------------------------- 流式补全


class _FakeClient:
    protocol = "openai"
    enabled = True

    def _timeout(self, read_sec=None):
        return httpx.Timeout(5.0)

    def _url(self, path):
        return "https://provider.example/v1" + path

    def _headers(self):
        return {"Authorization": "Bearer test"}


def _transport(events, *, keep_open=False):
    async def upstream(request):
        assert json.loads(request.content)["stream"] is True

        class Stream(httpx.AsyncByteStream):
            async def __aiter__(self):
                for event in events:
                    yield f"data: {json.dumps(event, ensure_ascii=False)}\n\n".encode()
                if keep_open:
                    raise httpx.ReadTimeout("网关收完不断开")

        return httpx.Response(200, stream=Stream(), headers={"Content-Type": "text/event-stream"})

    return httpx.MockTransport(upstream)


@pytest.mark.asyncio
async def test_stream_completion_calls_back_visible_text_only():
    events = [
        {"choices": [{"delta": {"reasoning_content": "思考不显示"}}]},
        {"choices": [{"delta": {"content": "<think>也不显示</think>\n"}}]},
        {"choices": [{"delta": {"content": "Scene: 山洞"}}]},
        {"choices": [{"delta": {"content": "\nShot 1"}, "finish_reason": "stop"}], "usage": {"total_tokens": 9}},
    ]
    seen, thinking = [], []
    data = await gs.stream_completion(_FakeClient(), {"model": "m", "messages": []},
                                      on_delta=seen.append, on_thinking=thinking.append,
                                      transport=_transport(events, keep_open=True))
    assert "".join(seen) == "Scene: 山洞\nShot 1"
    assert data["choices"][0]["message"]["content"] == "Scene: 山洞\nShot 1"
    assert data["usage"] == {"total_tokens": 9}
    assert thinking and "思考" not in "".join(seen)


@pytest.mark.asyncio
async def test_stream_completion_truncated_raises_but_partial_was_shown():
    from app.services.ark.client import ArkError

    events = [{"choices": [{"delta": {"content": "写到一半"}, "finish_reason": "length"}]}]
    seen = []
    with pytest.raises(ArkError, match="未完整生成"):
        await gs.stream_completion(_FakeClient(), {"model": "m", "messages": []},
                                   on_delta=seen.append, transport=_transport(events))
    assert seen == ["写到一半"]


@pytest.mark.asyncio
async def test_stream_rejects_truncated_json_even_when_provider_ignores_stream_flag():
    from app.services.ark.client import ArkError

    def reply(_request):
        return httpx.Response(200, json={
            "choices": [{"message": {"content": '{"summary":{}'}, "finish_reason": "length"}],
        })

    with pytest.raises(ArkError, match="length"):
        await gs.stream_completion(_FakeClient(), {}, transport=httpx.MockTransport(reply))


@pytest.mark.asyncio
async def test_stream_completion_callback_errors_do_not_break_generation():
    events = [{"choices": [{"delta": {"content": "好"}, "finish_reason": "stop"}]}]

    def boom(_text):
        raise RuntimeError("显示出错")

    data = await gs.stream_completion(_FakeClient(), {"model": "m", "messages": []},
                                      on_delta=boom, transport=_transport(events))
    assert data["choices"][0]["message"]["content"] == "好"


# ---------------------------------------------------------------- ComfyUI


def test_parse_comfy_preview_both_formats():
    jpeg = b"\xff\xd8fakejpeg"
    plain = struct.pack(">II", 1, 1) + jpeg
    assert gs.parse_comfy_preview(plain) == {"mime": "image/jpeg", "data": jpeg, "meta": {}}
    meta = json.dumps({"node_id": "9", "prompt_id": "p1", "image_type": "image/png"}).encode()
    with_meta = struct.pack(">II", 4, len(meta)) + meta + b"png"
    parsed = gs.parse_comfy_preview(with_meta)
    assert parsed["mime"] == "image/png" and parsed["meta"]["prompt_id"] == "p1" and parsed["data"] == b"png"
    assert gs.parse_comfy_preview(struct.pack(">II", 3, 0) + b"text") is None
    assert gs.parse_comfy_preview(b"\x00\x00") is None
    assert gs.parse_comfy_preview("文本消息") is None


def test_remember_latest_preview_only():
    gs.remember_preview("p9", {"mime": "image/jpeg", "data": b"1"}, now=1.0)
    gs.remember_preview("p9", {"mime": "image/jpeg", "data": b"2"}, now=2.0)
    latest = gs.latest_preview("p9")
    assert latest["data"] == b"2" and latest["count"] == 2
    gs.forget_preview("p9")
    assert gs.latest_preview("p9") is None


def test_comfy_steps_low_high_sampling():
    assert gs.comfy_segment_label(0, 2) == "低采样" and gs.comfy_segment_label(1, 2) == "高采样"
    assert gs.comfy_segment_label(2, 3) == "第 3 段采样"
    steps = gs.comfy_steps({"kind": "sample", "index": 1, "count": 2, "k": 5, "n": 8})
    assert [s["label"] for s in steps] == ["准备", "低采样", "高采样", "解码合成"]
    assert [s["state"] for s in steps] == ["done", "done", "doing", "todo"]
    assert steps[2]["detail"] == "5/8 步"
    assert all(s["state"] == "done" for s in gs.comfy_steps({"kind": "save", "count": 2}))
    assert gs.comfy_steps({"kind": "estimate"})[0]["state"] == "todo"
