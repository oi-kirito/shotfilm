import asyncio
import json
import subprocess
from pathlib import Path
from types import SimpleNamespace

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest

from app.api import codex_image
from app.services.model_catalog import entry_defaults
from app.services.ark.text import chat


def test_bridge_requires_loopback_and_its_own_token(monkeypatch, tmp_path):
    binary = tmp_path / "codex.exe"
    binary.touch()
    monkeypatch.setattr(codex_image, "get_settings", lambda: SimpleNamespace(
        codex_image_bin=str(binary), codex_image_token="bridge-token",
    ))
    app = FastAPI()
    app.include_router(codex_image.router)
    headers = {"Authorization": "Bearer bridge-token"}
    local = TestClient(app, client=("127.0.0.1", 10000))
    remote = TestClient(app, client=("192.0.2.1", 10000))

    assert remote.get("/codex-image/models", headers=headers).status_code == 404
    assert local.get("/codex-image/models").status_code == 404
    models = local.get("/codex-image/models", headers=headers).json()["data"]
    assert {model["id"] for model in models} == {"codex-image", "codex-text"}
    assert local.post("/codex-image/images/generations", headers=headers, json={
        "model": "codex-image", "prompt": "test", "image": ["reference.png"],
    }).status_code == 422


def test_bridge_tracks_desktop_cli_updates_without_using_path(monkeypatch, tmp_path):
    monkeypatch.setenv("LOCALAPPDATA", str(tmp_path))
    root = tmp_path / "OpenAI" / "Codex" / "bin"
    old = root / ("a" * 16) / "codex.exe"
    current = root / ("b" * 16) / "codex.exe"
    current.parent.mkdir(parents=True)
    current.touch()
    monkeypatch.setenv("PATH", str(current.parent))
    settings = SimpleNamespace(codex_image_bin=str(old), codex_image_token="test")
    monkeypatch.setattr(codex_image, "get_settings", lambda: settings)
    request = SimpleNamespace(client=SimpleNamespace(host="127.0.0.1"), headers={"authorization": "Bearer test"})
    assert codex_image._local_cli(request) == current
    old.parent.mkdir()
    old.touch()
    assert codex_image._local_cli(request) == old
    settings.codex_image_bin = str(tmp_path / "custom" / "codex.exe")
    with pytest.raises(codex_image.HTTPException) as exc:
        codex_image._local_cli(request)
    assert exc.value.status_code == 422


def test_local_text_selects_the_configured_model_and_effort_only_for_text(monkeypatch, tmp_path):
    monkeypatch.setattr(codex_image, "get_settings", lambda: SimpleNamespace(
        codex_text_model="gpt-6.3-astra", codex_text_reasoning_effort="low",
    ))
    calls = []
    monkeypatch.setattr(codex_image, "getproxies", lambda: {
        "https": "http://127.0.0.1:1234", "no": "localhost,127.0.0.1", "private": "ignored",
    })

    def run(argv, **kwargs):
        assert kwargs["env"]["HTTPS_PROXY"] == "http://127.0.0.1:1234"
        assert kwargs["env"]["NO_PROXY"] == "localhost,127.0.0.1"
        assert "PRIVATE_PROXY" not in kwargs["env"]
        calls.append(argv)
        return subprocess.CompletedProcess(argv, 0, "", "")

    monkeypatch.setattr(codex_image.subprocess, "run", run)
    for image in (False, True):
        codex_image._run_cli(tmp_path / "codex.exe", "probe", image=image)
    text_args, image_args = calls
    assert text_args[text_args.index("--model") + 1] == "gpt-6.3-astra"
    assert 'model_reasoning_effort="low"' in text_args
    assert "--model" not in image_args and 'model_reasoning_effort="low"' not in image_args
    assert image_args[image_args.index("--enable") + 1] == "image_generation"


def test_reads_png_from_cli_thread_and_ignores_agent_paths(monkeypatch, tmp_path):
    thread_id = "22222222-1111-2222-3333-444444444444"
    generated = tmp_path / "generated_images" / thread_id
    generated.mkdir(parents=True)
    png = b"\x89PNG\r\n\x1a\nprobe"
    (generated / "exec-image.png").write_bytes(png)
    monkeypatch.setenv("CODEX_HOME", str(tmp_path))
    monkeypatch.setenv("CODEX_IMAGE_TOKEN", "private-bridge-token")

    def run(argv, **kwargs):
        assert argv[-1] == "-"
        assert "read-only" in argv
        assert "红色杯子" in kwargs["input"]
        assert "CODEX_IMAGE_TOKEN" not in kwargs["env"]
        attachment = Path(argv[argv.index("-i") + 1])
        assert attachment.name == "reference-0.jpg"
        assert attachment.read_bytes() == b"reference"
        events = [
            {"type": "thread.started", "thread_id": thread_id},
            {"type": "item.completed", "item": {"text": "C:/other-image.png"}},
        ]
        return subprocess.CompletedProcess(argv, 0, "\n".join(map(json.dumps, events)), "")

    monkeypatch.setattr(codex_image.subprocess, "run", run)
    request = codex_image.ImageIn(
        model="codex-image", prompt="红色杯子", image="data:image/jpeg;base64,cmVmZXJlbmNl",
    )
    assert codex_image._run_image(tmp_path / "codex.exe", request) == png


def test_catalog_entry_advertises_text_and_ratio_only():
    defaults = entry_defaults("image_generation", "codex-image", "Codex 文生图")
    assert defaults["capabilities"]["input_formats"] == ["text", "image"]
    assert defaults["capabilities"]["image_protocol"] == "codex_local"
    assert "size" not in defaults["specs"]


def test_chat_keeps_final_answer_and_requires_valid_json(monkeypatch, tmp_path):
    binary = tmp_path / "codex.exe"
    binary.touch()
    monkeypatch.setattr(codex_image, "get_settings", lambda: SimpleNamespace(
        codex_image_bin=str(binary), codex_image_token="bridge-token",
    ))
    app = FastAPI()
    app.include_router(codex_image.router)
    client = TestClient(app, client=("127.0.0.1", 10000))
    route = "/codex-image/chat/completions"
    headers = {"Authorization": "Bearer bridge-token"}
    body = {
        "model": "codex-text",
        "messages": [{"role": "system", "content": "返回指定字段"}, {"role": "user", "content": "夜景"}],
        "response_format": {"type": "json_object"},
        "stream": True,
    }
    answer = '{"scene":"夜景"}'

    def cli(executable, instruction, *, image):
        assert executable == binary
        assert not image
        assert "返回指定字段" in instruction and "夜景" in instruction
        return [
            {"type": "item.completed", "item": {"type": "agent_message", "text": "先说明计划"}},
            {"type": "item.completed", "item": {"type": "agent_message", "text": answer}},
            {"type": "turn.completed", "usage": {"input_tokens": 20, "output_tokens": 5}},
        ]

    monkeypatch.setattr(codex_image, "_run_cli", cli)
    assert client.post(route, json=body).status_code == 404
    response = client.post(route, headers=headers, json=body)
    assert response.status_code == 200
    result = response.json()
    assert json.loads(result["choices"][0]["message"]["content"]) == {"scene": "夜景"}
    assert result["usage"]["total_tokens"] == 25

    answer = '{"scene":'
    assert client.post(route, headers=headers, json=body).status_code == 422


@pytest.mark.asyncio
async def test_codex_text_queues_parallel_calls_before_http():
    entered = asyncio.Event()
    release = asyncio.Event()
    calls = []

    class Client:
        enabled = True
        provider_key = "codex-local"
        protocol = "openai"

        async def stream_chat(self, body, **kwargs):
            calls.append("stream")
            entered.set()
            await release.wait()
            return {"choices": [{"message": {"content": "first"}}]}

        async def request(self, *args, **kwargs):
            calls.append("request")
            return {"choices": [{"message": {"content": "second"}}]}

    client = Client()
    args = {"model": "codex-text", "messages": [{"role": "user", "content": "test"}]}
    first = asyncio.create_task(chat(client, stream=True, **args))
    await entered.wait()
    second = asyncio.create_task(chat(client, **args))
    await asyncio.sleep(0)
    assert calls == ["stream"]
    release.set()
    await asyncio.gather(first, second)
    assert calls == ["stream", "request"]
