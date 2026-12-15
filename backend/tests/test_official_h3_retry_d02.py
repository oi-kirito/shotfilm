"""d02：官方模式文本调用——连不上自动重试 1 次、400 不重试（离线，不调上游）。"""
import asyncio
from types import SimpleNamespace

import httpx

from app.services.ark.client import ArkError
from app.services.tasks.handlers import comic


def _conn_error():
    try:
        raise httpx.ConnectError("All connection attempts failed")
    except httpx.ConnectError as cause:
        try:
            raise ArkError("接收上游文本流失败：All connection attempts failed") from cause
        except ArkError as exc:
            return exc


def test_connect_failure_is_retried():
    assert comic._official_h3_retry_connect(_conn_error()) is True
    assert comic._official_h3_retry_connect(ArkError("上游文本流提前结束，未收到完整结果")) is True


def test_bad_request_not_retried():
    assert comic._official_h3_retry_connect(ArkError("参数错误", status_code=400)) is False
    assert comic._official_h3_retry_connect(ValueError("校验失败")) is False


def test_text_wait_or_null_without_tracker_is_noop():
    async def run():
        async with comic._text_wait_or_null(SimpleNamespace(task=SimpleNamespace(id="x", progress=0)), None):
            return 1
    assert asyncio.run(run()) == 1


def test_signature_accepts_tracker():
    import inspect
    assert "tracker" in inspect.signature(comic._generate_official_h3).parameters
