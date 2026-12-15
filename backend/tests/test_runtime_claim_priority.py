"""11-24：人物检查 / 衔接核验运行不到 1 秒，领取时排在最前，不再被长任务占着槽等 15-20 秒。"""
from pathlib import Path


def test_claim_order_puts_light_checks_first():
    src = (Path(__file__).resolve().parents[1] / "app" / "services" / "tasks" / "runtime.py").read_text(encoding="utf-8")
    i = src.index("character_check")
    assert "junction_verify" in src[i:i + 80]
    assert src.index("character_check") < src.index('TaskRun.domain == "comfyui", 1')
