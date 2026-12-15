"""Built-in per-genre prompt packs: six project types x three stages."""

from app.models.project import PROJECT_TYPES
from app.services.prompt_packs import build_system_prompt, type_prompt

STAGES = ("script", "shots", "clip")


def test_every_project_type_has_all_three_stages():
    for project_type in PROJECT_TYPES:
        for stage in STAGES:
            assert type_prompt(project_type, stage).strip()


def test_legacy_and_unknown_types_have_no_block():
    for project_type in ("comic_v3", None, "", "unknown"):
        for stage in STAGES:
            assert type_prompt(project_type, stage) == ""


def test_build_system_prompt_falls_back_to_base_without_block():
    assert build_system_prompt("BASE", project_type="comic_v3", stage="script") == "BASE"
    assert build_system_prompt("BASE", project_type=None, stage="clip") == "BASE"


def test_build_system_prompt_orders_guide_then_base_then_block():
    out = build_system_prompt(
        "BASE", project_type="lishi_gudai", stage="clip", guide="GUIDE"
    )
    assert out.startswith("GUIDE\n\n---\n\nBASE")
    assert out.endswith(type_prompt("lishi_gudai", "clip"))
