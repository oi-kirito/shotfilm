"""系统音效库。

音效是**随应用分发**的固定素材（不是用户上传），所以清单直接读
`static/sounds/manifest.json`（由 `scripts/import_sounds.py` 生成），
文件走 `/static/sounds/...` 访问 —— 与音色库（`VOICE_LIBRARY`）同一思路。
"""

from __future__ import annotations

import json
from pathlib import Path

from fastapi import APIRouter

from app.config import get_settings
from app.deps import CurrentUser

router = APIRouter(prefix="/sounds", tags=["音效"])


def _manifest_path() -> Path:
    return Path(get_settings().static_dir) / "sounds" / "manifest.json"


def load_manifest() -> dict:
    """读音效清单；还没导入过就返回空清单，不报错。"""
    path = _manifest_path()
    if not path.is_file():
        return {"count": 0, "items": []}
    return json.loads(path.read_text(encoding="utf-8"))


@router.get("", summary="系统音效清单")
async def list_sounds(user: CurrentUser, category: str | None = None) -> dict:
    data = load_manifest()
    all_items = data.get("items") or []
    items = [i for i in all_items if i.get("category") == category] if category else all_items
    return {
        "items": items,
        "total": len(all_items),
        "categories": sorted({str(i.get("category")) for i in all_items}),
    }


@router.get("/categories", summary="系统音效分类")
async def list_categories(user: CurrentUser) -> dict:
    data = load_manifest()
    counts: dict[str, int] = {}
    for i in data.get("items") or []:
        key = str(i.get("category"))
        counts[key] = counts.get(key, 0) + 1
    return {
        "items": [{"key": k, "label": k, "count": counts[k]} for k in sorted(counts)],
        "total": len(data.get("items") or []),
    }
