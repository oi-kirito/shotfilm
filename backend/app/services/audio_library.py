"""11-27：项目音频库（对标 SHUO 素材设定里单独的「音频」页）。

数据存在 project.config_json["audio_library"] = [{id, url, name, seconds, at}]，不新增资产 kind，
出图 / 提取 / 分析遍历资产表时完全碰不到它。角色已经上传过的声音（audio_url 有值、不是 TTS 配音结果）
列表里自动出现，标「来自角色」，不迁移数据。绑定角色走现有的 PATCH audio_url。
全是纯函数，测试见 tests/test_q1126_audio_library.py。
"""

from __future__ import annotations

import time
import uuid
from typing import Any, Iterable
from app.services.voice_ref import uploaded_voice_url

LIBRARY_KEY = "audio_library"
LIBRARY_MAX = 60
NAME_MAX = 40


def normalize_library(raw: Any) -> list[dict]:
    out: list[dict] = []
    seen: set[str] = set()
    for item in raw or []:
        if not isinstance(item, dict):
            continue
        url = str(item.get("url") or "").strip()
        if not url or url in seen:
            continue
        seen.add(url)
        try:
            seconds = float(item.get("seconds")) if item.get("seconds") is not None else None
        except (TypeError, ValueError):
            seconds = None
        out.append({
            "id": str(item.get("id") or uuid.uuid4().hex[:12]),
            "url": url,
            "name": str(item.get("name") or "")[:NAME_MAX] or "未命名音频",
            "seconds": seconds,
            "at": item.get("at"),
        })
    return out


def add_audio(raw: Any, url: str, name: str = "", seconds: float | None = None, *, now: float | None = None) -> tuple[list[dict], dict]:
    """加一条（同一个 url 已在就返回已有那条，名字有新值时更新）。超上限丢最老的。"""
    items = normalize_library(raw)
    url = str(url or "").strip()
    for item in items:
        if item["url"] == url:
            if name:
                item["name"] = str(name)[:NAME_MAX]
            return items, item
    row = normalize_library([{
        "id": uuid.uuid4().hex[:12], "url": url, "name": name, "seconds": seconds,
        "at": time.time() if now is None else now,
    }])
    if not row:
        return items, {}
    items.append(row[0])
    while len(items) > LIBRARY_MAX:
        items.pop(0)
    return items, row[0]


def remove_audio(raw: Any, item_id: str) -> tuple[list[dict], bool]:
    items = normalize_library(raw)
    rest = [item for item in items if item["id"] != item_id]
    return rest, len(rest) != len(items)


def library_view(raw: Any, assets: Iterable) -> list[dict]:
    """音频页列表：音频库里的 + 角色自己上传、库里还没有的（标 from_character）。
    每条带 bound = 用这条声音做声音参考的角色 [{id, name}]（按 audio_url 相同算）。"""
    chars = [a for a in assets or [] if getattr(a, "kind", "") == "character"]
    by_url: dict[str, list[dict]] = {}
    for a in chars:
        url = uploaded_voice_url(a)
        if url:
            by_url.setdefault(url, []).append({"id": a.id, "name": getattr(a, "name", "") or "角色"})
    out: list[dict] = []
    for item in normalize_library(raw):
        out.append({**item, "from_character": False, "bound": by_url.get(item["url"], [])})
    have = {item["url"] for item in out}
    for a in chars:
        url = uploaded_voice_url(a)
        if not url or url in have:
            continue
        have.add(url)
        out.append({
            "id": f"asset:{a.id}",
            "url": url,
            "name": getattr(a, "name", "") or "角色声音",
            "seconds": getattr(a, "audio_seconds", None),
            "at": None,
            "from_character": True,
            "bound": by_url.get(url, []),
        })
    return out
