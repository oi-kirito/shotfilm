"""11-27：素材多套形象（对标 SHUO 角色卡右下角的「1/N」）。

一个素材（角色 / 场景 / 道具）可以有多张图，每张是一套「形象」；`ProjectAsset.image_url`
永远是**当前形象**，出片 / 拆镜 / 提示词只认它，发给模型的内容不变。
looks 存在 `ProjectAsset.looks`（JSON）：[{id, url, label, source, at}]，旧数据没有这一列时
按 image_url 回填成一套。全是纯函数，不连库，测试见 tests/test_q1126_looks.py。
"""

from __future__ import annotations

import time
import uuid
from typing import Any, Callable

LOOKS_MAX = 12
LOOK_SOURCES = ("generate", "upload", "library")
LABEL_MAX = 24


def _new_id() -> str:
    return uuid.uuid4().hex[:12]


def _clean(looks: Any) -> list[dict]:
    out: list[dict] = []
    seen: set[str] = set()
    for item in looks or []:
        if not isinstance(item, dict):
            continue
        url = str(item.get("url") or "").strip()
        if not url or url in seen:
            continue
        seen.add(url)
        source = item.get("source") if item.get("source") in LOOK_SOURCES else "generate"
        out.append({
            "id": str(item.get("id") or _new_id()),
            "url": url,
            "label": str(item.get("label") or "")[:LABEL_MAX],
            "source": source,
            "at": item.get("at"),
        })
    return out


def normalize_looks(looks: Any, image_url: str | None) -> list[dict]:
    """读出用：清掉坏条目、按 url 去重；当前图不在里面就补一套（旧数据回填）。"""
    out = _clean(looks)
    current = str(image_url or "").strip()
    if current and all(item["url"] != current for item in out):
        out.append({"id": "current", "url": current, "label": "", "source": "generate", "at": None})
    return out


def add_look(
    looks: Any,
    url: str,
    *,
    source: str = "generate",
    current_url: str | None = None,
    label: str = "",
    now: float | None = None,
    new_id: Callable[[], str] = _new_id,
) -> tuple[list[dict], str]:
    """新图加成一套（url 已在就不重复加，返回已有那套的 id）。

    `current_url` 是换图之前的当前形象：旧数据 looks 为空时先把它回填进来，旧图不会丢。
    超过 LOOKS_MAX 时丢最老的、且不是这次新加的那一套。返回 (新 looks, 这套的 id)。
    """
    out = _clean(normalize_looks(looks, current_url))
    # 回填出来的那套用了临时 id「current」，落库前换成真 id
    for item in out:
        if item["id"] == "current":
            item["id"] = new_id()
    url = str(url or "").strip()
    if not url:
        return out, ""
    for item in out:
        if item["url"] == url:
            return out, item["id"]
    look = {
        "id": new_id(),
        "url": url,
        "label": str(label or "")[:LABEL_MAX],
        "source": source if source in LOOK_SOURCES else "generate",
        "at": time.time() if now is None else now,
    }
    out.append(look)
    while len(out) > LOOKS_MAX:
        out.pop(0)
    return out, look["id"]


def find_look(looks: Any, look_id: str, image_url: str | None = None) -> dict | None:
    for item in normalize_looks(looks, image_url):
        if item["id"] == look_id:
            return item
    return None


def remove_look(looks: Any, look_id: str, image_url: str | None) -> tuple[list[dict], str | None, bool]:
    """删一套。返回 (新 looks, 删完后的当前图 url, 删的是不是当前那套)。

    删的是当前那套：切到剩下里最新的一套；一套都不剩时当前图为 None（等同「只删这张资产图」）。
    删的不是当前那套：当前图不变。look_id 不存在时原样返回。
    """
    items = normalize_looks(looks, image_url)
    target = next((item for item in items if item["id"] == look_id), None)
    if target is None:
        return items, image_url, False
    rest = [item for item in items if item["id"] != look_id]
    was_current = bool(image_url) and target["url"] == image_url
    if not was_current:
        return rest, image_url, False
    return rest, (rest[-1]["url"] if rest else None), True


def rename_look(looks: Any, look_id: str, label: str, image_url: str | None = None) -> tuple[list[dict], bool]:
    items = normalize_looks(looks, image_url)
    hit = False
    for item in items:
        if item["id"] == look_id:
            item["label"] = str(label or "").strip()[:LABEL_MAX]
            hit = True
    return items, hit


def storable(looks: list[dict]) -> list[dict] | None:
    """落库形式：临时 id「current」换成真 id；空列表存 None。"""
    out = []
    for item in looks or []:
        row = dict(item)
        if row.get("id") == "current":
            row["id"] = _new_id()
        out.append(row)
    return out or None


def record_new_look(asset, url: str | None, source: str = "generate") -> str:
    """换图前调用：把新图记成一套形象（旧的当前图一并回填保留）。返回这套的 id。

    只动 asset.looks，不动 image_url / status（调用方照原样设）。url 为空不做事。
    """
    if not url:
        return ""
    looks, look_id = add_look(
        getattr(asset, "looks", None), url, source=source, current_url=getattr(asset, "image_url", None),
    )
    asset.looks = storable(looks)
    return look_id
