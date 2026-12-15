"""打磨6（11-25）后端稳健性：上游「请重试」类 400 重试 1 次；分段拆镜失败写清楚、保留已拆好的段。

全部用替身，不调用任何模型 / 云机接口。
"""
import asyncio
import time
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from app.services.ark import client as ark_client
from app.services.ark.client import ArkClient, ArkError, transient_client_error
from app.services.tasks.context import HandlerError
from app.services.tasks.handlers import comic


# ---------------------------------------------------------------- 1. 「请重试」类 400

@pytest.mark.parametrize("text", [
    '{"error":{"message":"openai api error, please try again"}}',
    "Service temporarily busy",
    "model is overloaded",
    "上游繁忙，稍后再试",
    "Please try again later.",
])
def test_transient_400_words(text):
    assert transient_client_error(400, text)


@pytest.mark.parametrize("text", [
    "invalid parameter: max_tokens, please try again",
    "insufficient balance, please try again later",
    "余额不足，请充值后重试",
    "content_policy_violation",
    "Bad Request",
])
def test_real_400_not_retried(text):
    assert not transient_client_error(400, text)


def test_only_400_counts():
    assert not transient_client_error(401, "please try again")
    assert not transient_client_error(0, "please try again")


def _stream(monkeypatch, errors):
    monkeypatch.setattr(ark_client, "_retry_sleep", AsyncMock())
    calls = []

    async def once(self, body, *, read_sec=None):
        calls.append(1)
        if len(calls) <= len(errors):
            raise errors[len(calls) - 1]
        return {"choices": [{"message": {"content": "ok"}}]}

    monkeypatch.setattr(ArkClient, "_stream_chat_once", once)
    return calls


def test_transient_400_retried_only_once(monkeypatch):
    err = lambda: ArkError("400", status_code=400, raw="openai api error, please try again")  # noqa: E731
    calls = _stream(monkeypatch, [err(), err()])
    with pytest.raises(ArkError):
        asyncio.run(ArkClient.stream_chat(object.__new__(ArkClient), {"model": "m"}))
    assert len(calls) == 2  # 第一次 + 重试 1 次，第二次还是这样就报错


def test_stream_error_chunk_with_try_again_retried(monkeypatch):
    # HTTP 200、流里中途出 error 块：没有状态码，但写着 please try again
    chunk = ArkError("上游文本流返回错误", raw='{"error":{"message":"openai api error, please try again"}}')
    calls = _stream(monkeypatch, [chunk])
    out = asyncio.run(ArkClient.stream_chat(object.__new__(ArkClient), {"model": "m"}))
    assert out["choices"][0]["message"]["content"] == "ok" and len(calls) == 2


def test_stream_error_chunk_without_hint_not_retried(monkeypatch):
    chunk = ArkError("上游文本流返回错误", raw='{"error":{"message":"invalid request"}}')
    calls = _stream(monkeypatch, [chunk])
    with pytest.raises(ArkError):
        asyncio.run(ArkClient.stream_chat(object.__new__(ArkClient), {"model": "m"}))
    assert len(calls) == 1


# ---------------------------------------------------------------- 2. 分段拆镜失败

def test_partial_failure_text():
    text = comic._storyboard_partial_failure_text("模型服务返回错误（400）：openai api error。", 8, 12, 8)
    assert text.startswith("拆到第 9/12 段失败：模型服务返回错误（400）：openai api error。")
    assert "已拆好的 8 段已保留" in text and "接着拆" in text
    assert "从头拆" in comic._storyboard_partial_failure_text("x", 0, 3, 0)


def test_mark_partial_failure_keeps_type_and_status():
    exc = ArkError("上游限流：请求过于频繁，请稍后重试", status_code=429, raw="r")
    comic._storyboard_mark_partial_failure(exc, 2, 5, 2)
    assert isinstance(exc, ArkError) and exc.status_code == 429
    assert str(exc).startswith("拆到第 3/5 段失败：上游限流")
    comic._storyboard_mark_partial_failure(exc, 2, 5, 2)  # 不重复叠加
    assert str(exc).count("拆到第") == 1
    herr = HandlerError("拆镜原文覆盖校验未过：漏台词")
    comic._storyboard_mark_partial_failure(herr, 0, 4, 0)
    assert "拆到第 1/4 段失败" in str(herr)
    other = ValueError("内部")
    comic._storyboard_mark_partial_failure(other, 0, 4, 0)  # 内部异常不改（前端显示的是统一内部错误文案）
    assert str(other) == "内部"


def test_ckpt_save_purges_expired_but_keeps_fresh():
    sig = comic._storyboard_ckpt_sig("x")
    project = SimpleNamespace(config_json={"keep": 1, comic._SB_CKPT_KEY: {
        "old": {"sig": sig, "batches": [], "done": {}, "at": time.time() - comic._SB_CKPT_TTL_SEC - 5},
        "bad": {"sig": sig, "at": "坏数据"},
        "ep2": {"sig": sig, "batches": [["a", "b"]], "done": {}, "at": time.time()},
    }})
    session = SimpleNamespace(commit=AsyncMock())
    ck = {"sig": sig, "batches": [["a", "b"]], "done": {"0": [{"body": "a"}]}}
    asyncio.run(comic._storyboard_ckpt_save(session, project, "ep1", ck))
    points = project.config_json[comic._SB_CKPT_KEY]
    assert set(points) == {"ep1", "ep2"} and project.config_json["keep"] == 1


def test_ckpt_fresh_helper():
    now = time.time()
    assert comic._storyboard_ckpt_fresh({"at": now}, now)
    assert not comic._storyboard_ckpt_fresh({"at": now - comic._SB_CKPT_TTL_SEC - 1}, now)
    assert not comic._storyboard_ckpt_fresh({"at": "x"}, now)
    assert not comic._storyboard_ckpt_fresh("x", now)
