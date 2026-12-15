"""11-24：云端 ComfyUI 没开机时整集出片先不提交、等开机，不再每段 1 秒失败。"""
import asyncio
from types import SimpleNamespace

from app.services.tasks.handlers import comic


class _Result:
    def __init__(self, rows):
        self._rows = rows

    def scalars(self):
        return self

    def all(self):
        return self._rows


class _Session:
    def __init__(self, rows):
        self.rows = rows

    async def execute(self, _stmt):
        return _Result(self.rows)


def _remote(url="https://cloud.example"):
    return SimpleNamespace(scope="remote", base_url=url, status="offline")


def test_offline_reason_when_cloud_probe_fails(monkeypatch):
    async def probe(_url):
        return (False, 0, "404")

    monkeypatch.setattr(comic.comfy_service, "probe_instance", probe)
    reason = asyncio.run(comic._comfy_offline_reason(_Session([_remote()]), "u"))
    assert "连不上" in reason


def test_no_reason_when_any_cloud_instance_online(monkeypatch):
    async def probe(url):
        return (url.endswith("b"), 0, "")

    monkeypatch.setattr(comic.comfy_service, "probe_instance", probe)
    rows = [_remote("https://a"), _remote("https://b")]
    assert asyncio.run(comic._comfy_offline_reason(_Session(rows), "u")) == ""


def test_local_online_instance_counts(monkeypatch):
    monkeypatch.setattr(comic.comfy_service, "instance_is_stale", lambda _row, **_kw: False)
    row = SimpleNamespace(scope="local", base_url="http://127.0.0.1:8188", status="online")
    assert asyncio.run(comic._comfy_offline_reason(_Session([row]), "u")) == ""


def test_no_instances_and_probe_errors():
    assert "还没有添加" in asyncio.run(comic._comfy_offline_reason(_Session([]), "u"))

    class Broken:
        async def execute(self, _stmt):
            raise RuntimeError("db down")

    # 探测本身出错时不拦，按以前的行为提交
    assert asyncio.run(comic._comfy_offline_reason(Broken(), "u")) == ""
