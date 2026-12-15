"""把本地音效包导入成「系统音效」：拷进 static/sounds/ 并生成 manifest.json。

源：E:/videos/抖音16种常用全套音效/04）抖音常用全套音效/<分类>/<名称>.mp3
目标：backend/static/sounds/<分类>/<名称>.mp3 + backend/static/sounds/manifest.json

可重复运行：文件大小一致就跳过拷贝，manifest 每次重写。
"""

from __future__ import annotations

import json
import os
import shutil
import urllib.parse
from pathlib import Path

SRC = Path("E:/videos/抖音16种常用全套音效/04）抖音常用全套音效")
DST = Path(__file__).resolve().parent.parent / "static" / "sounds"


def main() -> None:
    if not SRC.is_dir():
        raise SystemExit(f"源目录不存在：{SRC}")

    items: list[dict[str, object]] = []
    copied = skipped = 0

    for cat_dir in sorted(p for p in SRC.iterdir() if p.is_dir()):
        cat = cat_dir.name
        out_dir = DST / cat
        out_dir.mkdir(parents=True, exist_ok=True)

        for src_file in sorted(cat_dir.iterdir()):
            if src_file.suffix.lower() != ".mp3":
                continue
            dst_file = out_dir / src_file.name
            if dst_file.exists() and dst_file.stat().st_size == src_file.stat().st_size:
                skipped += 1
            else:
                shutil.copy2(src_file, dst_file)
                copied += 1

            rel = f"{cat}/{src_file.name}"
            items.append(
                {
                    "category": cat,
                    "name": src_file.stem,
                    "url": "/static/sounds/" + urllib.parse.quote(rel),
                    "bytes": dst_file.stat().st_size,
                }
            )

    manifest = DST / "manifest.json"
    manifest.write_text(
        json.dumps({"count": len(items), "items": items}, ensure_ascii=False, indent=1),
        encoding="utf-8",
    )
    print(f"copied={copied} skipped={skipped} items={len(items)} -> {manifest}")


if __name__ == "__main__":
    main()
