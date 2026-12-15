import asyncio
import time
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from app.services.ark import client as ark_client
from app.services.ark.client import ArkClient, ArkError, transient_client_error
from app.services.tasks.handlers import comic


def test_transient_400_only_for_try_again_messages():
    assert transient_client_error(400, '{"error":{"message":"openai api error, please try again"}}')
    assert transient_client_error(400, "上游繁忙，请稍后再试")
    assert not transient_client_error(400, '{"error":{"message":"invalid parameter max_tokens"}}')
    assert not transient_client_error(400, "content_policy_violation, please try again")
    assert not transient_client_error(401, "please try again")
    assert not transient_client_error(400, "")


def test_stream_chat_retries_transient_400_once(monkeypatch):
    monkeypatch.setattr(ark_client.asyncio, "sleep", AsyncMock())
    calls = []

    async def once(self, body, *, read_sec=None):
        calls.append(1)
        if len(calls) == 1:
            raise ArkError("模型服务返回错误（400）", status_code=400, raw="openai api error, please try again")
        return {"choices": [{"message": {"content": "ok"}}]}

    monkeypatch.setattr(ArkClient, "_stream_chat_once", once)
    out = asyncio.run(ArkClient.stream_chat(object.__new__(ArkClient), {"model": "m"}))
    assert out["choices"][0]["message"]["content"] == "ok" and len(calls) == 2


def test_stream_chat_does_not_retry_real_400(monkeypatch):
    monkeypatch.setattr(ark_client.asyncio, "sleep", AsyncMock())
    calls = []

    async def once(self, body, *, read_sec=None):
        calls.append(1)
        raise ArkError("bad", status_code=400, raw="invalid parameter")

    monkeypatch.setattr(ArkClient, "_stream_chat_once", once)
    with pytest.raises(ArkError):
        asyncio.run(ArkClient.stream_chat(object.__new__(ArkClient), {"model": "m"}))
    assert len(calls) == 1


def _session():
    return SimpleNamespace(commit=AsyncMock())


def test_ckpt_roundtrip_and_clear():
    project = SimpleNamespace(config_json={"keep": 1})
    session = _session()
    sig = comic._storyboard_ckpt_sig("剧本", "rules", True, 15, 4, "m")
    ck = {"sig": sig, "batches": [["段1", "调度1"], ["段2", "调度2"]], "done": {"0": [{"body": "a"}]}}
    asyncio.run(comic._storyboard_ckpt_save(session, project, "ep1", ck))
    assert project.config_json["keep"] == 1 and "ep1" in project.config_json[comic._SB_CKPT_KEY]
    got = asyncio.run(comic._storyboard_ckpt_load(session, project, "ep1", sig))
    assert got and got["done"]["0"][0]["body"] == "a"
    # 指纹不同（剧本或规则改了）就不用旧断点
    assert asyncio.run(comic._storyboard_ckpt_load(session, project, "ep1", sig + "x")) is None
    asyncio.run(comic._storyboard_ckpt_save(session, project, "ep1", None))
    assert comic._SB_CKPT_KEY not in project.config_json and project.config_json["keep"] == 1


def test_ckpt_expires_and_skips_without_session():
    project = SimpleNamespace(config_json={})
    sig = comic._storyboard_ckpt_sig("x")
    project.config_json = {comic._SB_CKPT_KEY: {"ep1": {
        "sig": sig, "batches": [["a", "b"]], "done": {}, "at": time.time() - comic._SB_CKPT_TTL_SEC - 5,
    }}}
    assert asyncio.run(comic._storyboard_ckpt_load(_session(), project, "ep1", sig)) is None
    assert asyncio.run(comic._storyboard_ckpt_load(None, project, "ep1", sig)) is None
    asyncio.run(comic._storyboard_ckpt_save(None, project, "ep1", None))  # 无 session 不动数据
    assert "ep1" in project.config_json[comic._SB_CKPT_KEY]
