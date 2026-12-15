"""内置提示词启动同步：官方旧稿更新，自定义稿保留。"""

from types import SimpleNamespace

from app.services import prompt_templates
from app.services.prompt_packs import default_system_prompt


def _row(body: str, **kw):
    values = {
        "body": body,
        "builtin_revision": None,
        "builtin_hash": None,
        "builtin_customized": False,
    }
    values.update(kw)
    return SimpleNamespace(**values)


def test_legacy_official_body_is_refreshed(monkeypatch):
    old = "旧版官方正文"
    monkeypatch.setitem(
        prompt_templates.LEGACY_BUILTIN_HASHES,
        ("shots", "lishi_gudai"),
        {prompt_templates._body_hash(old)},
    )
    row = _row(old)

    updated = prompt_templates.refresh_builtin_row(
        row, project_type="lishi_gudai", stage="shots"
    )

    assert updated is True
    assert row.body == default_system_prompt("lishi_gudai", "shots")
    assert row.builtin_revision == prompt_templates.PROMPT_PACK_REVISION
    assert row.builtin_customized is False


def test_unknown_legacy_body_is_treated_as_custom():
    row = _row("管理员自己改过的正文")

    updated = prompt_templates.refresh_builtin_row(
        row, project_type="lishi_gudai", stage="shots"
    )

    assert updated is False
    assert row.body == "管理员自己改过的正文"
    assert row.builtin_customized is True


def test_current_official_body_only_backfills_metadata():
    current = default_system_prompt("lishi_gudai", "shots")
    row = _row(current)

    updated = prompt_templates.refresh_builtin_row(
        row, project_type="lishi_gudai", stage="shots"
    )

    assert updated is False
    assert row.body == current
    assert row.builtin_hash == prompt_templates._body_hash(current)
    assert row.builtin_revision == prompt_templates.PROMPT_PACK_REVISION


def test_customized_row_is_never_overwritten():
    row = _row("自定义", builtin_customized=True)

    updated = prompt_templates.refresh_builtin_row(
        row, project_type="lishi_gudai", stage="shots"
    )

    assert updated is False
    assert row.body == "自定义"
