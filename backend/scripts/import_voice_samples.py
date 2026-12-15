"""把「向导视界 AI 漫剧工具包」的音色包（配音1.zip）导成可试听的本地音色库。

用法（在 backend 目录下）：
    .venv\\Scripts\\python.exe scripts\\import_voice_samples.py --dry-run
    .venv\\Scripts\\python.exe scripts\\import_voice_samples.py

做两件事：
  1. 把压缩包里的音频统一转成小体积 mp3（单声道 / 低码率 / 截断到 N 秒），
     落到 `frontend/public/voice_samples/pack/` —— 前端 `<audio>` 直接播本地文件，
     不走上游合成接口；
  2. 生成清单 `backend/app/data/voice_pack.json`（音色名 / 分类 / 性别 / 样音地址），
     由 `services/model_catalog.py` 在启动时读进来。

导入是**覆盖式**：重跑会重建 sample 目录与清单，不会堆重复文件。
"""

from __future__ import annotations

import argparse
import json
import re
import shutil
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
DEFAULT_ZIP = Path(r"E:\manju\向导视界AI漫剧工具包\图片和附件\配音1.zip")
# 追加素材根目录：这里放的是压缩包里没有、但同一批整理出来的音色
# （英语人物 208 条、新增优质 62 条、voices_export 9 条等）。
DEFAULT_EXTRA_DIR = Path(r"E:\1000+人物音色")
DEFAULT_OUT = ROOT / "frontend" / "public" / "voice_samples" / "pack"
DEFAULT_MANIFEST = ROOT / "backend" / "app" / "data" / "voice_pack.json"

AUDIO_EXT = {".wav", ".mp3", ".m4a", ".aac", ".ogg", ".flac"}

# 素材包是网盘转发来的：文件名带公众号/资源站尾巴（后面才是整段台词），要去掉。
_SPAM_SUFFIX = re.compile(r"[-—_]*(?:由)?(?:微信公众号|公众号|素材资源网)[\s\S]*$")
NAME_MAX = 18

# 压缩包里的二级目录 → 选择器里的页签。没列到的目录归到「其他音色」。
GROUP_BY_DIR: dict[str, str] = {
    "不同年龄人群音色/热门音色": "角色扮演",
    "不同年龄人群音色/中年-男声": "男性角色",
    "不同年龄人群音色/孩童": "儿童少年",
    "不同年龄人群音色/老年": "老年",
    "不同情绪音色": "情绪演绎",
    "克隆参考音色/400个火爆音色": "角色扮演",
    "克隆参考音色/常用配音": "旁白解说",
    "克隆参考音色/王也": "角色扮演",
    "克隆参考音色/音色文件": "角色扮演",
    "逗哥音色整理合集/影视角色": "角色扮演",
    "逗哥音色整理合集/角色扮演": "角色扮演",
    "逗哥音色整理合集/豆哥方言": "方言",
    "逗哥音色整理合集/逗哥热门音色": "角色扮演",
    "马宝国": "角色扮演",
}
GROUP_ORDER = [
    "女性角色",
    "男性角色",
    "儿童少年",
    "老年",
    "情绪演绎",
    "角色扮演",
    "方言",
    "旁白解说",
    "英语外语",
    "其他音色",
]

# 追加素材（`--dir`，如局里的 E:\1000+人物音色）：顶层目录 → 页签。
# 分类按**内容**分，不再拿「热门/火爆/逗哥」这种来源标签当页签（用户反馈十九个页签太乱）。
GROUP_BY_EXTRA_DIR: dict[str, str] = {
    "英语人物音色": "英语外语",
    "新增更多优质音色": "角色扮演",
    "voices_export": "角色扮演",
    "没有想要的人物角色，教你如何自制所需人物角色音色": "角色扮演",
    "63种人物音色": "角色扮演",
    "男女——情绪分类": "情绪演绎",
    "智声整理音色/热门音色": "角色扮演",
    "智声整理音色/中年-男声": "男性角色",
    "智声整理音色/孩童": "儿童少年",
    "智声整理音色/老年": "老年",
}

# 头像：没有真人肖像素材，按性别给一套渐变底 + emoji（与内置 8 条同一套视觉）
_EMOJI_BY_GENDER = {"female": ["🎀", "🌸", "🌷", "🎵"], "male": ["🍃", "🪵", "🗡️", "🎙️"], "neutral": ["🎵", "🎧", "🎙️"]}
_ACCENT_BY_GENDER = {"female": ["#f06292", "#ba68c8", "#8e7cc3"], "male": ["#4db6ac", "#5c7cfa", "#546e7a"], "neutral": ["#78909c", "#90a4ae"]}


def clean_name(raw: str) -> str:
    """文件名 → 能看的音色名。

    素材包里很多文件名是「音色名-整段台词-公众号尾巴」，直接显示会糊一屏。
    """
    stem = Path(raw).stem.strip()
    stem = _SPAM_SUFFIX.sub("", stem).strip(" -—_")
    if len(stem) > NAME_MAX:
        # 长文件名多半是「音色名-整段台词」：取最后一个分隔符之前的部分
        cut = max(stem.rfind("-"), stem.rfind("—"))
        if cut >= 2:
            head = stem[:cut].strip(" -—_")
            if len(head) >= 2:
                stem = head
        if len(stem) > NAME_MAX:
            stem = stem[:NAME_MAX].rstrip(" -—_、,，")
    return re.sub(r"\s+", " ", stem).strip() or Path(raw).stem.strip()


def guess_gender(text: str) -> str:
    if "女" in text:
        return "female"
    if "男" in text:
        return "male"
    return "neutral"


def group_of(rel_parts: list[str], mapping: dict[str, str] | None = None) -> str:
    """相对目录路径 → 页签名；没命中映射的归「其他音色」。"""
    table = GROUP_BY_DIR if mapping is None else mapping
    for depth in (3, 2, 1):
        if len(rel_parts) >= depth:
            key = "/".join(rel_parts[:depth])
            if key in table:
                return table[key]
    return "其他音色"


_CHILD_WORDS = (
    "童", "孩", "正太", "萝莉", "婴儿", "宝宝", "少年", "少女", "幼", "萌",
)
_ELDER_WORDS = (
    "老年", "老人", "老奶", "奶奶", "大爷", "老爷", "老太", "龙婆", "婆婆", "师父", "高僧",
)


def refine_group(group: str, name: str) -> str:
    """把「角色扮演」这个大杂烩再按名字里的年龄 / 性别线索拆一层。

    素材包的目录分类是「来源」（热门 / 火爆 / 逗哥…），不是内容；全塞进一个 900 多条
    的页签跟挤 19 个页签一样难用。名字里已经写明「女声 / 中年男 / 孩童 / 老年」的，
    就按这个线索分到对应页签；实在看不出来（王也 / 钟离 / 太监公公）才留在角色扮演。
    """
    if group != "角色扮演":
        return group
    if any(w in name for w in _CHILD_WORDS):
        return "儿童少年"
    if any(w in name for w in _ELDER_WORDS):
        return "老年"
    if "女" in name:
        return "女性角色"
    if "男" in name:
        return "男性角色"
    return group


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--zip", default=str(DEFAULT_ZIP))
    ap.add_argument("--dir", default=str(DEFAULT_EXTRA_DIR), help="追加音色根目录（只装库里没有的）")
    ap.add_argument("--out-dir", default=str(DEFAULT_OUT))
    ap.add_argument("--manifest", default=str(DEFAULT_MANIFEST))
    ap.add_argument("--bitrate", default="24k", help="mp3 码率（单声道）")
    ap.add_argument("--max-seconds", type=float, default=12.0, help="样音最长截到几秒")
    ap.add_argument("--limit", type=int, default=0, help="只导前 N 条（调试用）")
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()

    zip_path = Path(args.zip)
    if not zip_path.is_file():
        print(f"找不到音色包：{zip_path}")
        return 1
    out_dir = Path(args.out_dir)
    manifest_path = Path(args.manifest)

    # (来源 zip|file, 路径, 相对路径) —— 压缩包条目自带 rel，磁盘文件用绝对路径
    entries: list[tuple[str, str, str]] = []
    with zipfile.ZipFile(zip_path) as z:
        for info in z.infolist():
            if info.is_dir():
                continue
            rel = info.filename
            if Path(rel).suffix.lower() not in AUDIO_EXT:
                continue
            parts = [p for p in rel.split("/") if p]
            # 去掉最外层「配音1/」
            if parts and parts[0] == "配音1":
                parts = parts[1:]
            if len(parts) < 2:
                continue
            entries.append(("zip", rel, "/".join(parts)))
        entries.sort(key=lambda x: x[2])

        # 追加目录里还没入库的（按文件名跟压缩包去重）。一律排在压缩包之后：
        # 已有音色的 pack_NNNN 编号必须保持不变（项目里已经把音色绑到角色上了）。
        extra_root = Path(args.dir) if args.dir else None
        if extra_root and extra_root.is_dir():
            known = {Path(clean).stem.strip().lower() for _k, _p, clean in entries}
            extra: list[tuple[str, str, str]] = []
            for p in extra_root.rglob("*"):
                if not p.is_file() or p.suffix.lower() not in AUDIO_EXT:
                    continue
                if p.stem.strip().lower() in known:
                    continue
                rel = str(p.relative_to(extra_root)).replace("\\", "/")
                extra.append(("file", str(p), rel))
            extra.sort(key=lambda x: x[2])
            print(f"追加目录 {extra_root.name}：未入库 {len(extra)} 条")
            entries.extend(extra)
        if args.limit:
            entries = entries[: args.limit]

        print(f"音色包：{zip_path.name}  待导入 {len(entries)} 条")
        if args.dry_run:
            from collections import Counter

            c = Counter(
                refine_group(
                group_of(
                    clean.split("/")[:-1],
                    GROUP_BY_EXTRA_DIR if kind == "file" else None,
                )
                ,
                clean_name(clean),
                )
                for kind, _rel, clean in entries
            )
            for g in GROUP_ORDER:
                if c.get(g):
                    print(f"  {g:<8} {c[g]}")
            for kind, _rel, clean in entries[:10]:
                print(f"  样例：{clean_name(clean)}   <- [{kind}] {clean}")
            return 0

        if out_dir.exists():
            shutil.rmtree(out_dir)
        out_dir.mkdir(parents=True, exist_ok=True)
        manifest_path.parent.mkdir(parents=True, exist_ok=True)

        voices: list[dict] = []
        used_names: dict[str, int] = {}
        with tempfile.TemporaryDirectory() as tmp:
            tmp_dir = Path(tmp)
            for i, (kind, rel, rel_clean) in enumerate(entries, start=1):
                parts = rel_clean.split("/")
                name = clean_name(parts[-1])
                group = refine_group(
                    group_of(
                        parts[:-1], GROUP_BY_EXTRA_DIR if kind == "file" else None
                    ),
                    name,
                )
                # 重名（素材包里同一音色常有多个版本）挂编号，避免选择器里两条一模一样的
                used_names[name] = used_names.get(name, 0) + 1
                if used_names[name] > 1:
                    name = f"{name}·{used_names[name]}"

                key = f"pack_{i:04d}"
                raw = tmp_dir / f"{key}{Path(rel).suffix.lower()}"
                if kind == "zip":
                    with z.open(rel) as src, open(raw, "wb") as dst:
                        shutil.copyfileobj(src, dst)
                else:
                    shutil.copyfile(Path(rel), raw)
                mp3 = out_dir / f"{key}.mp3"
                cmd = [
                    "ffmpeg", "-y", "-loglevel", "error",
                    "-t", str(args.max_seconds),
                    "-i", str(raw),
                    "-ac", "1", "-ar", "22050", "-b:a", args.bitrate,
                    str(mp3),
                ]
                r = subprocess.run(cmd, capture_output=True)
                if r.returncode != 0 or not mp3.is_file():
                    print(f"  跳过（转码失败）：{rel}")
                    continue

                gender = guess_gender(group + name)
                palette = _EMOJI_BY_GENDER[gender]
                accents = _ACCENT_BY_GENDER[gender]
                probe = subprocess.run(
                    [
                        "ffprobe",
                        "-v",
                        "error",
                        "-show_entries",
                        "format=duration",
                        "-of",
                        "default=noprint_wrappers=1:nokey=1",
                        str(mp3),
                    ],
                    capture_output=True,
                    text=True,
                )
                try:
                    duration_sec = round(float(probe.stdout.strip()), 2)
                except ValueError:
                    duration_sec = None
                voices.append(
                    {
                        "key": key,
                        "name": name,
                        "gender": gender,
                        "desc": group,
                        "sample": "",
                        "sample_url": f"/voice_samples/pack/{key}.mp3",
                        "duration_sec": duration_sec,
                        "tags": [group],
                        "emoji": palette[i % len(palette)],
                        "accent": accents[i % len(accents)],
                    }
                )
                if i % 100 == 0:
                    print(f"  {i}/{len(entries)} …")

    manifest_path.write_text(
        json.dumps({"groups": [g for g in GROUP_ORDER if any(g in v["tags"] for v in voices)], "voices": voices}, ensure_ascii=False, indent=1),
        encoding="utf-8",
    )
    total = sum(f.stat().st_size for f in out_dir.glob("*.mp3"))
    print(f"完成：{len(voices)} 条音色 → {out_dir}")
    print(f"      {total / 1024 / 1024:.1f} MB，清单 {manifest_path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
