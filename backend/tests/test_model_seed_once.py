"""模型目录只种一次：清空后重启不该再把默认模型塞回来。

用户报的「每次点开又给我一堆默认配置，配好一次后面还被覆盖」根因就是
`seed_defaults()` 每启动一次都按 DEFAULT_MODELS 补缺行。现在用一条 AppSetting
标记锁死「只种一次」，这里守住三个分支的前两个（第三个是真·首次初始化，跑在
真库上，不适合用假 session 断言）。
"""

from types import SimpleNamespace

import pytest

from app.models.model_route import AppSetting
from app.services.model_catalog import SEED_MARKER_KEY, seed_defaults


class FakeResult:
    def __init__(self, value):
        self._value = value

    def scalar_one_or_none(self):
        return self._value


class FakeSession:
    """只实现 seed_defaults 在「已初始化 / 老库」两条路径上会调用的方法。"""

    def __init__(self, *, marker=None, has_entry=False):
        self.marker = marker
        self.has_entry = has_entry
        self.added = []
        self.flushed = 0

    async def get(self, model, key):
        if model is AppSetting and self.marker is not None and key == SEED_MARKER_KEY:
            return self.marker
        return None

    async def execute(self, stmt):
        return FakeResult(SimpleNamespace(id="entry-1") if self.has_entry else None)

    def add(self, obj):
        self.added.append(obj)

    async def flush(self):
        self.flushed += 1


@pytest.mark.asyncio
async def test_seed_is_noop_once_marked():
    session = FakeSession(marker=SimpleNamespace(key=SEED_MARKER_KEY))

    await seed_defaults(session)

    assert session.added == []
    assert session.flushed == 0


@pytest.mark.asyncio
async def test_seed_marks_upgraded_catalog_without_touching_it():
    """老库已经有模型 → 只补标记，不新增任何默认模型。"""

    session = FakeSession(marker=None, has_entry=True)

    await seed_defaults(session)

    assert [type(o) for o in session.added] == [AppSetting]
    assert session.added[0].key == SEED_MARKER_KEY
    assert session.flushed == 1


@pytest.mark.asyncio
async def test_desktop_fresh_catalog_leaves_provider_seed_to_agnes():
    session = FakeSession(marker=None, has_entry=False)

    await seed_defaults(session, include_ark=False)

    assert [type(o) for o in session.added] == [AppSetting]
    assert session.added[0].key == SEED_MARKER_KEY
    assert session.flushed == 1
