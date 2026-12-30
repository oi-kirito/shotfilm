"""个人模型在账号、场景和桌面权限之间隔离。"""
import asyncio
from types import SimpleNamespace

import pytest
from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine

from app.models import Base
from app.services import linked_codex, linked_models, model_catalog, personal_gemini
from app.services.ark.client import ArkError, get_ark_client
from app.services.ark.image import generate_image
from app.services.junction_verify import pick_review_model

pytestmark = pytest.mark.asyncio


async def test_catalog_personal_only_after_pairing_and_never_default(monkeypatch):
    monkeypatch.setattr(personal_gemini, "paired", lambda uid: uid == "a")
    monkeypatch.setattr(personal_gemini, "connected", lambda uid, tool: tool == "codex")
    engine = create_async_engine("sqlite+aiosqlite://")
    async with engine.begin() as db:
        await db.run_sync(Base.metadata.create_all)
    async with AsyncSession(engine) as session:
        user = SimpleNamespace(id="a", plan="free", plan_rank=lambda: 0)
        for scene in ("text_generation", "image_generation"):
            data = await model_catalog.list_available(session, user, scene)
            assert len(data["models"]) == 2
            for model in data["models"]:
                assert not model["is_winner"] and not model["is_default"]
                assert model["available"] == (model["provider_key"] == "codex-personal")
                assert model["capabilities"]["input_formats"] == ["text"]
                entry = await model_catalog.resolve(session, model["model_str"], scene=scene)
                assert entry.model_str == model["model_str"]
        user.id = "b"
        assert not (await model_catalog.list_available(session, user, "image_generation"))["models"]
        project = SimpleNamespace(config_json={"text_model": "codex-personal:codex-text"})
        entry, reason = await pick_review_model(session, project)
        assert entry is None and "个人桌面" in reason
        with pytest.raises(ArkError):
            await model_catalog.resolve(session, "codex-personal:codex-text", scene="image_generation")
    await engine.dispose()


async def test_cached_client_resolves_owner_at_call_time(monkeypatch):
    async def generate(uid, path, body, **kwargs):
        await asyncio.sleep(0)
        return {"answer": uid}
    monkeypatch.setattr(personal_gemini, "generate", generate)
    client = get_ark_client("codex-personal")
    assert not client.mock

    async def call(model="codex-text"):
        return await client.request("POST", "/chat/completions", json_body={"model": model})

    async def run(uid):
        with linked_models.as_user(uid):
            return await call()

    assert await asyncio.gather(run("a"), run("b")) == [{"answer": "a"}, {"answer": "b"}]
    with pytest.raises(ArkError):
        await call()
    with linked_models.as_user("a"), pytest.raises(ArkError):
        await call("gemini-web")


async def test_codex_enforces_fixed_loopback_and_text_only(monkeypatch):
    cfg = SimpleNamespace(desktop_mode=True, port=19000, codex_image_token="device-secret", codex_image_bin="bin")
    monkeypatch.setattr(linked_codex, "get_settings", lambda: cfg)
    monkeypatch.setattr(linked_codex, "resolve_codex_binary", lambda _: "bin")
    monkeypatch.setattr(linked_codex.providers, "usable_channel_keys", lambda: {"codex-local"})
    calls = []

    async def post(self, url, *, headers, json):
        import httpx

        assert headers["Authorization"] == "Bearer device-secret"
        calls.append((url, json))
        return httpx.Response(200, json={"data": []}, request=httpx.Request("POST", url))

    monkeypatch.setattr(linked_codex.httpx.AsyncClient, "post", post)
    body = {"model": "codex-image", "prompt": "tree", "ratio": "1:1"}
    assert await linked_codex.generate("/images/generations", body) == {"data": []}
    assert calls == [("http://127.0.0.1:19000/api/v1/codex-image/images/generations", body)]
    for path, unsafe in [("/images/generations", dict(body, image="file:///local")),
                         ("https://invalid.example/", body),
                         ("/chat/completions", {"model": "codex-text", "messages": [{"role": "user", "content": []}]})]:
        with pytest.raises(ArkError):
            await linked_codex.generate(path, unsafe)
    cfg.desktop_mode = False
    assert not linked_codex.connected()
    assert len(calls) == 1


@pytest.mark.parametrize("key,model", [("gemini-personal", "gemini-web-image"), ("codex-personal", "codex-image")])
async def test_personal_images_never_use_shared_upstream(monkeypatch, key, model):
    async def generate(owner, path, body, **kwargs):
        assert owner == "a" and path == "/images/generations"
        assert personal_gemini.request_body(path, body) == {"model": model, "prompt": "tree", "ratio": "16:9"}
        return {"data": [{"b64_json": "cGl4ZWw="}]}

    with linked_models.as_user("a"):
        client = get_ark_client(key)
        with pytest.raises(ArkError, match="未连接"):
            await generate_image(client, model=model, prompt="tree")
        monkeypatch.setattr(personal_gemini, "generate", generate)
        result = await generate_image(client, model=model, prompt="tree", ratio="16:9")
        assert result.data == b"pixel"
