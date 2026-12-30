"""模型列表的「未配置」标注，以及已删除渠道的条目隐藏。

背景：没配任何 Key 时，选择器里「Doubao Seed 2.1 Pro」看起来像能用；
ark 渠道被删后，它名下的模型行还留在库里、还在列表里。
"""

from types import SimpleNamespace

import pytest

from app.api import catalog
from app.services import model_catalog


def _prov(key, *, enabled=True, api_key="sk-x", mock_mode="off"):
    return SimpleNamespace(key=key, name=key, enabled=enabled, api_key_enc=api_key, mock_mode=mock_mode)


def _entry(key, upstream, *, default=False, order=0, tier=None):
    return SimpleNamespace(
        id=f"{key}:{upstream}",
        provider_key=key,
        upstream_model=upstream,
        model_str=f"{key}:{upstream}",
        display_name=upstream,
        scene="text_generation",
        enabled=True,
        is_default=default,
        sort_order=order,
        capabilities={},
        specs={},
        price_multiplier=1.0,
        access={"allowed": True, "required_tier": tier},
    )


# ── 纯函数 ──────────────────────────────────────────────


def test_usable_channel_is_available():
    assert model_catalog.model_availability("grsai", {"grsai": _prov("grsai")}, {"grsai"}, False) == (True, True, None)


def test_channel_without_key_shows_unconfigured():
    rows = {"grsai": _prov("grsai"), "acemusic": _prov("acemusic", api_key=None)}
    assert model_catalog.model_availability("acemusic", rows, {"grsai"}, False) == (True, False, "未配置")


def test_disabled_channel_shows_disabled():
    rows = {"grsai": _prov("grsai"), "x": _prov("x", enabled=False)}
    assert model_catalog.model_availability("x", rows, {"grsai"}, False) == (True, False, "渠道已停用")


def test_deleted_channel_is_hidden():
    rows = {"grsai": _prov("grsai")}
    visible, ok, _ = model_catalog.model_availability("ark", rows, {"grsai"}, False)
    assert (visible, ok) == (False, False)


def test_deleted_channel_hidden_even_when_nothing_configured():
    # 一条可用渠道都没有、.env 也没 Key：已删渠道的行照样不显示
    visible, _, _ = model_catalog.model_availability("ark", {"grsai": _prov("grsai", api_key=None)}, set(), False)
    assert visible is False


def test_env_fallback_keeps_old_behavior():
    # 没有可用渠道、但 .env 配了 ARK_API_KEY：ark 行走 .env，要能用
    assert model_catalog.model_availability("ark", {}, set(), True) == (True, True, None)


def test_entry_without_provider_follows_global_state():
    assert model_catalog.model_availability("", {}, {"grsai"}, False)[1] is True
    assert model_catalog.model_availability(None, {}, set(), False) == (True, False, "未配置")


# ── list_available 整体 ───────────────────────────────────


class _Result:
    def __init__(self, rows):
        self._rows = rows

    def scalars(self):
        return self

    def all(self):
        return self._rows


class _Session:
    """第一次 execute 返回模型行，第二次返回渠道行（与 list_available 的查询顺序一致）。"""

    def __init__(self, entries, provs):
        self._queue = [entries, provs]

    async def execute(self, _stmt):
        return _Result(self._queue.pop(0))


class _User:
    plan = "free"

    def plan_rank(self):
        return 0


def _patch(monkeypatch, usable, env_key=""):
    monkeypatch.setattr(model_catalog.providers, "usable_channel_keys", lambda: set(usable))
    monkeypatch.setattr(model_catalog, "get_settings", lambda: SimpleNamespace(ark_api_key=env_key))


@pytest.mark.asyncio
async def test_local_codex_shows_actual_settings_and_detects_missing_cli(monkeypatch, tmp_path):
    _patch(monkeypatch, {"codex-local"})
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path))
    root = tmp_path / "OpenAI" / "Codex" / "bin"
    binary = root / ("a" * 16) / "codex.exe"
    binary.parent.mkdir(parents=True)
    binary.touch()
    monkeypatch.setattr(model_catalog, "get_settings", lambda: SimpleNamespace(
        ark_api_key="", codex_image_bin=str(binary), codex_image_token="test",
        codex_text_model="gpt-6.3-astra", codex_text_reasoning_effort="low",
    ))

    async def read(upstream):
        entry = _entry("codex-local", upstream, default=True)
        data = await model_catalog.list_available(_Session([entry], [_prov("codex-local")]), _User(), entry.scene)
        assert not entry.capabilities
        return data["models"][0]

    assert (await read("codex-text"))["capabilities"]["runtime_label"] == "gpt-6.3-astra · low"
    local = model_catalog.get_settings()
    local.codex_text_service_tier = "fast"
    monkeypatch.setattr(model_catalog, "get_settings", lambda: local)
    assert (await read("codex-text"))["capabilities"]["runtime_label"] == "gpt-6.3-astra · 轻度 · 加速"
    assert (await read("codex-image"))["capabilities"]["runtime_label"] == "内置生图 · 版本由 Codex 决定"
    binary.unlink()
    assert not (await read("codex-text"))["available"]
    replacement = root / ("b" * 16) / "codex.exe"
    replacement.parent.mkdir()
    replacement.touch()
    assert (await read("codex-text"))["is_winner"]
    assert (await read("codex-image"))["available"]


@pytest.mark.asyncio
async def test_list_available_marks_unconfigured_and_hides_deleted(monkeypatch):
    _patch(monkeypatch, {"grsai"})
    entries = [
        _entry("ark", "doubao-seed-2-1-pro", default=True),  # 渠道已删
        _entry("acemusic", "ace", order=5),  # 渠道在、没 Key
        _entry("grsai", "gpt-6.2-sol", order=10),
    ]
    provs = [_prov("grsai"), _prov("acemusic", api_key=None)]
    out = await model_catalog.list_available(_Session(entries, provs), _User(), "text_generation")

    by = {m["model_str"]: m for m in out["models"]}
    assert "ark:doubao-seed-2-1-pro" not in by
    assert by["acemusic:ace"]["available"] is False
    assert by["acemusic:ace"]["unavailable_reason"] == "未配置"
    assert by["acemusic:ace"]["access"]["allowed"] is False
    assert by["acemusic:ace"]["provider_has_key"] is False
    assert by["grsai:gpt-6.2-sol"]["available"] is True
    assert by["grsai:gpt-6.2-sol"]["access"]["allowed"] is True
    # 兜底只能落在能用的那条上，不能是没 Key 的 acemusic
    assert by["grsai:gpt-6.2-sol"]["is_winner"] is True
    assert by["acemusic:ace"]["is_winner"] is False
    assert out["any_available"] is True


@pytest.mark.asyncio
async def test_list_available_nothing_configured(monkeypatch):
    # cwp 报告的场景：grsai 渠道没 Key、ark 已删
    _patch(monkeypatch, set())
    entries = [_entry("ark", "doubao", default=True), _entry("grsai", "gpt-6.2-sol")]
    out = await model_catalog.list_available(
        _Session(entries, [_prov("grsai", api_key=None)]), _User(), "text_generation"
    )
    assert [m["model_str"] for m in out["models"]] == ["grsai:gpt-6.2-sol"]
    assert out["models"][0]["unavailable_reason"] == "未配置"
    assert out["models"][0]["is_winner"] is False
    assert out["any_available"] is False


# ── 管理端 /models/entries ────────────────────────────────


@pytest.mark.asyncio
async def test_admin_entries_hide_deleted_provider_rows(monkeypatch):
    rows = [
        SimpleNamespace(
            id="1", scene="text_generation", display_name="a", upstream_model="a", provider_key="ark",
            model_str="ark:a", enabled=True, is_default=False, sort_order=0, capabilities={}, specs={},
            price_multiplier=1.0,
        ),
        SimpleNamespace(
            id="2", scene="text_generation", display_name="b", upstream_model="b", provider_key="grsai",
            model_str="grsai:b", enabled=True, is_default=False, sort_order=0, capabilities={}, specs={},
            price_multiplier=1.0,
        ),
    ]

    async def fake_list(session, provider_key=None):
        return rows

    monkeypatch.setattr(catalog, "catalog_list_entries", fake_list)
    # 这里只有一次 execute：查现存渠道的 key
    out = await catalog.list_entries(None, _Session(["grsai"], []), None)
    assert [x["id"] for x in out["items"]] == ["2"]
