"""12-09：英文稿体检（只读，不调模型、不花钱、不改库）。

把库里每个片段当前的官方 H3 英文稿用写稿自动返修同一套检查（h3_official.repair_issues）跑一遍，
统计哪些片段有「必须修」的硬伤：镜头数和分镜卡对不上、台词没写全、有定妆图的角色写了衣物、画面里写了原文没有的字……
报告写到 _run_logs/prompt_audit.md。

用法（仓库根目录双击 _prompt_audit.cmd，或）：
    backend\\.venv\\Scripts\\python.exe -m scripts.prompt_audit [项目名关键字]
"""
import asyncio
import sys
from collections import Counter
from pathlib import Path

from sqlalchemy import select

from app.db import AsyncSessionLocal, engine
from app.models import Project, ProjectAsset, ProjectClip, ProjectEpisode, ProjectFragment
from app.services import h3_official as official
from app.services.clip_prompt import strip_marks
from app.services.tasks.handlers.comic import _repair_kind_text

REPORT = Path(__file__).resolve().parents[2] / "_run_logs" / "prompt_audit.md"


async def audit(keyword: str = "") -> str:
    lines: list[str] = ["# 英文稿体检（只读）", ""]
    total_clips = total_bad = 0
    overall: Counter[str] = Counter()
    async with AsyncSessionLocal() as session:
        projects = (await session.execute(select(Project).order_by(Project.updated_at.desc()))).scalars().all()
        for project in projects:
            if keyword and keyword not in (project.title or ""):
                continue
            assets = (await session.execute(
                select(ProjectAsset).where(ProjectAsset.project_id == project.id))).scalars().all()
            by_id = {str(a.id): a for a in assets}
            characters = sorted(a.name for a in assets if a.kind == "character" and a.name)
            episodes = {e.id: e.index for e in (await session.execute(
                select(ProjectEpisode).where(ProjectEpisode.project_id == project.id))).scalars().all()}
            clips = (await session.execute(
                select(ProjectClip).where(ProjectClip.project_id == project.id, ProjectClip.is_current.is_(True))
                .order_by(ProjectClip.episode_id, ProjectClip.index))).scalars().all()
            keep_costume = (project.config_json or {}).get("official_keep_costume_text") is True
            rows: list[str] = []
            counts: Counter[str] = Counter()
            checked = 0
            for clip in clips:
                if not official.is_header_format(clip.prompt):
                    continue
                members = (await session.execute(
                    select(ProjectFragment).where(ProjectFragment.clip_id == clip.id)
                    .order_by(ProjectFragment.index))).scalars().all()
                bodies = [strip_marks(m.body or "") for m in members]
                pictured = [] if keep_costume else sorted(
                    a.name for x in (clip.referenced_asset_ids or [])
                    if (a := by_id.get(str(x))) is not None and a.kind == "character" and a.name and a.image_url)
                issues = official.repair_issues(
                    clip.prompt, lines=official.card_dialogue(bodies), card_shots=len(members),
                    duration=round(sum(float(m.duration_sec or 0) for m in members), 2),
                    pictured=pictured, characters=characters, source="\n".join(bodies))
                checked += 1
                if not issues:
                    continue
                kinds = list(dict.fromkeys(kind for kind, _msg in issues))
                counts.update(kinds)
                rendered = "已出片" if clip.video_url else "未出片"
                rows.append(f"- 第 {episodes.get(clip.episode_id, '?')} 集 片段 {int(clip.index or 0):02d}（{rendered}）："
                            f"{_repair_kind_text(kinds)} —— {issues[0][1][:160]}")
            if not checked:
                continue
            total_clips += checked
            total_bad += len(rows)
            overall.update(counts)
            lines += [f"## {project.title}", "",
                      f"查了 {checked} 段官方英文稿，{len(rows)} 段有必须修的问题。"
                      + ("按类：" + "、".join(f"{_repair_kind_text([k])} {n}" for k, n in counts.most_common()) if counts else ""),
                      ""]
            lines += rows[:200] + ([f"- …还有 {len(rows) - 200} 段"] if len(rows) > 200 else []) + [""]
    await engine.dispose()
    summary = (f"共查 {total_clips} 段，{total_bad} 段有必须修的问题"
               + ("；按类：" + "、".join(f"{_repair_kind_text([k])} {n}" for k, n in overall.most_common()) if overall else "")
               + "。\n\n有问题且还没出片的段，重新「生成提示词」会自动返修；已出片的要重写稿再重出才会变。")
    lines.insert(2, summary)
    lines.insert(3, "")
    return "\n".join(lines)


def main() -> None:
    text = asyncio.run(audit(sys.argv[1] if len(sys.argv) > 1 else ""))
    REPORT.parent.mkdir(parents=True, exist_ok=True)
    REPORT.write_text(text, encoding="utf-8")
    print(text.split("\n\n", 2)[1] if "\n\n" in text else text)
    print(f"报告：{REPORT}")


if __name__ == "__main__":
    main()
