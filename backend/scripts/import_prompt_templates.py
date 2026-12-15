"""把「向导视界 AI 漫剧工具包」的模板导入 prompt_templates 表。

用法（在 backend 目录下）：
    .venv\\Scripts\\python.exe scripts\\import_prompt_templates.py --dry-run
    .venv\\Scripts\\python.exe scripts\\import_prompt_templates.py

docx 不装 python-docx：docx 本身就是个 zip，直接读 word/document.xml（纯标准库）。
为一个一次性导入脚本引入依赖不值当。

导入是**覆盖式**：先按 project_type 删掉该题材已有的模板再插入，
所以脚本可以反复跑，不会堆重复行。
"""

from __future__ import annotations

import argparse
import asyncio
import re
import sys
import zipfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from sqlalchemy import delete  # noqa: E402

from app.db import init_db, session_scope  # noqa: E402
from app.models.project import (  # noqa: E402
    PROJECT_TYPE_LABELS,
    PROMPT_STAGE_LABELS,
    PromptTemplate,
)

SRC = Path(r"E:\manju\向导视界AI漫剧工具包\图片和附件")

# 文件名（不含扩展名）→ (project_type, style, stage, duration, scope)
# style="*" = 该阶段工具包只给了一份，两种风格共用。
MAP: dict[str, tuple[str, str, str, int | None, str | None]] = {
    # ── 历史古代剧 ────────────────────────────────────────────
    "历史古代剧小说改剧本通用模板": ("lishi_gudai", "*", "script", None, None),
    "历史古代剧_3D动漫风格元素提取模板_WPS": ("lishi_gudai", "3d", "assets", None, None),
    "历史古代剧仿真人元素提取模板": ("lishi_gudai", "realistic", "assets", None, None),
    "历史古代剧剧本改分镜通用模板10秒": ("lishi_gudai", "*", "storyboard", 10, None),
    "历史古代剧_剧本改分镜通用模板15秒": ("lishi_gudai", "*", "storyboard", 15, None),
    # ── 传统玄幻剧 ────────────────────────────────────────────
    "传统玄幻剧小说改剧本通用模板提示词": ("chuantong_xuanhuan", "*", "script", None, None),
    "传统玄幻剧元素提取模板3D动漫风格": ("chuantong_xuanhuan", "3d", "assets", None, None),
    "传统玄幻剧元素提取模板仿真人": ("chuantong_xuanhuan", "realistic", "assets", None, None),
    "传统玄幻剧_10秒分镜": ("chuantong_xuanhuan", "*", "storyboard", 10, None),
    "传统玄幻剧_剧本改15秒分镜秒通用模板": ("chuantong_xuanhuan", "*", "storyboard", 15, None),
    # ── 神魔修仙剧 ────────────────────────────────────────────
    "修仙剧小说改剧本通用模板提示词": ("shenmo_xiuxian", "*", "script", None, None),
    "神魔修仙剧3D动漫风格元素提取模板": ("shenmo_xiuxian", "3d", "assets", None, None),
    "神魔修仙剧仿真人元素提取模版": ("shenmo_xiuxian", "realistic", "assets", None, None),
    "神魔修仙剧10秒分镜脚本通用模板": ("shenmo_xiuxian", "*", "storyboard", 10, None),
    "神魔修仙剧15秒分镜脚本通用模板": ("shenmo_xiuxian", "*", "storyboard", 15, None),
    # ── 都市言情剧 ────────────────────────────────────────────
    "都市言情剧小说改剧本通用模板提示词": ("dushi_yanqing", "*", "script", None, None),
    "都市言情剧元素提取模板3D动漫风格": ("dushi_yanqing", "3d", "assets", None, None),
    "都市言情剧元素提取模板仿真人": ("dushi_yanqing", "realistic", "assets", None, None),
    "都市言情剧分镜脚本通用模板_10秒": ("dushi_yanqing", "*", "storyboard", 10, None),
    "都市言情剧分镜脚本通用模板15秒": ("dushi_yanqing", "*", "storyboard", 15, None),
    # ── 农村乡土剧（txt）────────────────────────────────────
    "农村题材小说改剧本": ("nongcun_xiangtu", "*", "script", None, None),
    "农村题材仿真人元素提取": ("nongcun_xiangtu", "realistic", "assets", None, None),
    "农村题材剧本改分镜15秒": ("nongcun_xiangtu", "*", "storyboard", 15, None),
    # ── 古装穿越剧（txt）────────────────────────────────────
    "古装穿越小说改剧本模版": ("guzhuang_chuanyue", "*", "script", None, None),
    "古装穿越小说提取元素提示词3D动漫风格": ("guzhuang_chuanyue", "3d", "assets", None, None),
    "古装穿越剧本改分镜模版": ("guzhuang_chuanyue", "*", "storyboard", None, None),
}

STYLE_LABELS = {"3d": "3D 动漫", "realistic": "仿真人", "*": ""}


def _unescape(s: str) -> str:
    return (
        s.replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", '"')
        .replace("&apos;", "'")
    )


def docx_text(path: Path) -> str:
    """从 docx 里抽正文段落。按 <w:p> 分段，段内拼 <w:t>。"""
    with zipfile.ZipFile(path) as z:
        xml = z.read("word/document.xml").decode("utf-8", "ignore")
    lines: list[str] = []
    for para in re.findall(r"<w:p[ >].*?</w:p>", xml, re.S):
        # 必须是 <w:t> 或 <w:t xml:space="preserve"> 本身；
        # 写成 <w:t[^>]*> 会把 <w:tabs>/<w:tbl>/<w:tc> 这些也吃进来
        text = "".join(re.findall(r"<w:t(?:\s[^>]*)?>(.*?)</w:t>", para, re.S))
        lines.append(_unescape(text).strip())
    # 压掉连续空行，docx 里换行往往是拆成多个空段
    out: list[str] = []
    for line in lines:
        if line or (out and out[-1]):
            out.append(line)
    return "\n".join(out).strip()


def txt_text(path: Path) -> str:
    raw = path.read_bytes()
    for enc in ("utf-8-sig", "utf-8", "gbk"):
        try:
            return raw.decode(enc).strip()
        except UnicodeDecodeError:
            continue
    return raw.decode("utf-8", "ignore").strip()


def load(path: Path) -> str:
    return docx_text(path) if path.suffix.lower() == ".docx" else txt_text(path)


async def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true", help="只解析，不写库")
    args = ap.parse_args()

    if not SRC.is_dir():
        print(f"模板目录不存在：{SRC}")
        return 2

    rows = []
    missing = []
    for stem, (ptype, style, stage, duration, scope) in MAP.items():
        hits = list(SRC.glob(f"{stem}.docx")) + list(SRC.glob(f"{stem}.txt"))
        if not hits:
            missing.append(stem)
            continue
        body = load(hits[0])
        if not body:
            missing.append(f"{stem}（内容为空）")
            continue
        label = PROJECT_TYPE_LABELS.get(ptype, ptype)
        stage_label = PROMPT_STAGE_LABELS.get(stage, stage)
        title = f"{label} · {stage_label}"
        if style != "*":
            title += f" · {STYLE_LABELS[style]}"
        if duration:
            title += f" · {duration}秒"
        rows.append(
            PromptTemplate(
                project_type=ptype,
                style=style,
                stage=stage,
                duration=duration,
                scope=scope,
                title=title,
                body=body,
                enabled=True,
                note=f"来源：向导视界AI漫剧工具包 / {hits[0].name}",
            )
        )

    print(f"解析成功 {len(rows)} 条，缺失 {len(missing)} 条")
    for m in missing:
        print(f"  [缺] {m}")
    for r in rows:
        print(f"  {r.project_type:20s} {r.style:10s} {r.stage:11s} "
              f"{str(r.duration or '-'):3s} {len(r.body):6d} 字  {r.title}")

    if args.dry_run:
        print("\n--dry-run，未写库")
        return 0

    await init_db()
    types = sorted({r.project_type for r in rows})
    async with session_scope() as session:
        for t in types:
            await session.execute(
                delete(PromptTemplate).where(PromptTemplate.project_type == t)
            )
        session.add_all(rows)
    print(f"\n已写入 {len(rows)} 条，覆盖题材 {len(types)} 个")
    return 0


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main()))
