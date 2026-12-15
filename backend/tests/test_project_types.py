"""Project type persistence helpers."""

import pytest

from app.models.project import PROJECT_TYPE_LABELS, PROJECT_TYPES
from app.services.project_types import KEY_RE, _builtin_rows, create_project_type


def test_builtin_rows_match_code_constants():
    rows = _builtin_rows()
    assert [r.key for r in rows] == PROJECT_TYPES
    assert [r.label for r in rows] == [PROJECT_TYPE_LABELS[k] for k in PROJECT_TYPES]
    assert all(r.builtin and r.enabled for r in rows)


@pytest.mark.parametrize("key", ["kehuan", "kehuan_xuanyi", "ct_12ab34cd"])
def test_key_rule_accepts_lowercase_underscore(key):
    assert KEY_RE.match(key)


@pytest.mark.parametrize("key", ["Kehuan", "科幻", "1_kehuan", "kehuan-1", "kehuan space"])
def test_key_rule_rejects_bad_keys(key):
    assert KEY_RE.match(key) is None


@pytest.mark.asyncio
async def test_create_rejects_empty_label_and_bad_key_before_db():
    with pytest.raises(ValueError):
        await create_project_type(None, key="kehuan", label="  ")
    with pytest.raises(ValueError):
        await create_project_type(None, key="kehuan-1", label="科幻")
