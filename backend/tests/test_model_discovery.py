"""渠道模型拉取：配置期要拉这条渠道自己的模型，不能被全局演示模式顶掉。"""

from types import SimpleNamespace

import pytest

from app.services.model_catalog import (
    MOCK_UPSTREAM_MODELS,
    _availability_note,
    _candidate_paths,
    discover_upstream_models,
)


class FakeArkClient:
    def __init__(self, **kwargs):
        self.kwargs = kwargs

    def _url(self, path: str) -> str:
        return f"{self.kwargs.get('base_url', '').rstrip('/')}/{path}"

    async def request(self, method: str, path: str, **kwargs):
        return {"data": [{"id": "agnes-2.5-pro", "owned_by": "agnes"}]}


@pytest.mark.asyncio
async def test_auto_mode_pulls_real_upstream(monkeypatch):
    monkeypatch.setattr("app.services.ark.ArkClient", FakeArkClient)
    provider = SimpleNamespace(
        key="agnes",
        base_url="https://api.agnes-ai.cn/v1",
        api_key_enc="sk-test",
        mock_mode="auto",
    )
    out = await discover_upstream_models(provider)
    assert out["ok"] is True
    assert out.get("mock") is None
    assert [m["id"] for m in out["items"]] == ["agnes-2.5-pro"]


@pytest.mark.asyncio
async def test_explicit_demo_mode_still_returns_mock_list():
    provider = SimpleNamespace(
        key="agnes",
        base_url="https://api.agnes-ai.cn/v1",
        api_key_enc="sk-test",
        mock_mode="on",
    )
    out = await discover_upstream_models(provider)
    assert out["ok"] is True
    assert out["mock"] is True
    assert out["items"] is MOCK_UPSTREAM_MODELS


class FakeSkillsClient:
    """`/models` 回空列表、`/skills/models` 才有目录的聚合站（yunyun / lk888 实测形态）。"""

    def __init__(self, **kwargs):
        self.kwargs = kwargs
        self.paths: list[str] = []

    def _url(self, path: str) -> str:
        return f"{self.kwargs.get('base_url', '').rstrip('/')}/{path}"

    async def request(self, method: str, path: str, **kwargs):
        self.paths.append(path)
        if path == "skills/models":
            return {
                "models": [
                    {
                        "name": "hk-5-5",
                        "display_name": "HK-5.5",
                        "type": "chat",
                        "available_for_this_key": False,
                    },
                    {
                        "name": "suno-v6",
                        "type": "audio",
                        "available_for_this_key": True,
                    },
                ]
            }
        return {"object": "list", "data": []}


@pytest.mark.asyncio
async def test_skills_models_fallback_for_aggregator_channels(monkeypatch):
    """`/models` 空列表时要接着试 `/skills/models`，否则会误报「没有模型 id」。"""
    monkeypatch.setattr("app.services.ark.ArkClient", FakeSkillsClient)
    provider = SimpleNamespace(
        key="yunyun",
        base_url="https://api.lk888.ai/v1",
        api_key_enc="sk-test",
        mock_mode="off",
    )
    out = await discover_upstream_models(provider)
    assert out["ok"] is True
    assert [m["id"] for m in out["items"]] == ["hk-5-5", "suno-v6"]
    # 可用性要在结果里说清楚，否则用户只会看到「拉到了模型」然后调用全 403
    assert out["note"] == "本 key 可用 1/2"



class FakePartialModelsClient:
    """`/models` 只有少量 OpenAI 条目，完整目录在 `/skills/models`。"""

    def __init__(self, **kwargs):
        self.kwargs = kwargs
        self.paths: list[str] = []

    def _url(self, path: str) -> str:
        return f"{self.kwargs.get('base_url', '').rstrip('/')}/{path}"

    async def request(self, method: str, path: str, **kwargs):
        self.paths.append(path)
        if path == "skills/models":
            return {
                "models": [
                    {"name": "minimax-h3", "available_for_this_key": True},
                    {"name": "seedance-2-5", "available_for_this_key": True},
                    {"name": "seedream-5", "available_for_this_key": False},
                ]
            }
        return {"object": "list", "data": [{"id": "MiniMax-H3"}]}


@pytest.mark.asyncio
async def test_full_skills_catalog_wins_over_partial_models(monkeypatch):
    monkeypatch.setattr("app.services.ark.ArkClient", FakePartialModelsClient)
    provider = SimpleNamespace(
        key="yunyun",
        base_url="https://api.lk888.ai/v1",
        api_key_enc="sk-test",
        mock_mode="off",
    )
    out = await discover_upstream_models(provider)
    assert out["ok"] is True
    assert out["count"] == 3
    assert out["source"] == "skills/models"
    assert [m["id"] for m in out["items"]] == ["minimax-h3", "seedance-2-5", "seedream-5"]

def test_candidate_paths_keep_version_segment_and_add_skills_fallback():
    assert _candidate_paths("https://api.lk888.ai/v1") == ["models", "skills/models"]
    assert _candidate_paths("https://api.agnes-ai.cn") == [
        "models",
        "v1/models",
        "skills/models",
    ]


def test_availability_note_reports_partial_and_unknown():
    rows = [
        {"available_for_this_key": True},
        {"available_for_this_key": False},
    ]
    assert _availability_note({"models": rows}) == "本 key 可用 1/2"
    all_off = [{"available_for_this_key": False}, {"available_for_this_key": False}]
    assert "403" in _availability_note({"models": all_off})
    # 没有这个字段的渠道（方舟 / Agnes）不要多出一句废话
    assert _availability_note({"models": [{"name": "x"}]}) == ""
    assert _availability_note({"data": []}) == ""



@pytest.mark.asyncio
async def test_codex_connection_bypasses_the_system_proxy(monkeypatch):
    import httpx

    original = httpx.AsyncClient
    def local_client(**kwargs):
        assert kwargs.get("trust_env", True) is False
        return original(transport=httpx.MockTransport(lambda req: httpx.Response(
            200, json={"data": [{"id": "codex-text"}, {"id": "codex-image"}]},
        )), **kwargs)

    monkeypatch.setattr(httpx, "AsyncClient", local_client)
    provider = SimpleNamespace(
        key="codex-local", base_url="http://127.0.0.1:8100/api/v1/codex-image", api_key_enc="test", mock_mode="off",
    )
    result = await discover_upstream_models(provider)
    assert result["count"] == 2


@pytest.mark.asyncio
@pytest.mark.parametrize("status, hint", [(422, "CODEX_IMAGE_BIN"), (404, "CODEX_IMAGE_TOKEN")])
async def test_codex_checks_only_its_own_models_route(monkeypatch, status, hint):
    from app.services import model_catalog
    from app.services.ark import ArkError

    async def request(self, method, path, **kwargs):
        raise ArkError("本机检测失败", status_code=status if path == "models" else 404)

    monkeypatch.setattr(FakeArkClient, "request", request)
    monkeypatch.setattr("app.services.ark.ArkClient", FakeArkClient)
    base = "http://127.0.0.1:8100/api/v1/codex-image"
    provider = SimpleNamespace(key="codex-local", base_url=base, api_key_enc="test", mock_mode="off")
    result = await model_catalog.test_provider_connection(provider)
    assert result["status"] == status
    assert result["tried"] == [base + "/models"]
    assert hint in result["hint"]
    assert "suggest_base_url" not in result


@pytest.mark.asyncio
async def test_ark_address_suggestion_is_skipped_for_versioned_bases(monkeypatch):
    """已经填了 /v1 这类版本段的 OpenAI 兼容站，别把火山方舟的地址递给它。"""
    from app.services import model_catalog

    async def fake_discover(_provider, *, ignore_mock=False):
        return {
            "ok": False,
            "error": "没连上",
            "status": 404,
            "items": [],
            "tried": [],
        }

    monkeypatch.setattr(model_catalog, "discover_upstream_models", fake_discover)

    def _prov(base: str):
        return SimpleNamespace(
            key="k",
            base_url=base,
            api_key_enc="sk-test",
            mock_mode="off",
        )

    versioned = await model_catalog.test_provider_connection(_prov("https://api.lk888.ai/v1"))
    assert "suggest_base_url" not in versioned

    bare = await model_catalog.test_provider_connection(_prov("https://example.com"))
    assert "suggest_base_url" in bare
