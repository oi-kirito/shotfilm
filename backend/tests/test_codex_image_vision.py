import base64
import json
import subprocess
from io import BytesIO
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from PIL import Image

from app.api import codex_image


def _image_url(fmt="PNG"):
    stream = BytesIO()
    Image.new("RGB", (3, 2), "blue").save(stream, format=fmt)
    return f"data:image/{fmt.lower()};base64," + base64.b64encode(stream.getvalue()).decode()


@pytest.fixture
def describe(monkeypatch, tmp_path):
    app = FastAPI()
    app.include_router(codex_image.router)
    app.dependency_overrides[codex_image._local_cli] = lambda: tmp_path / "codex.exe"
    monkeypatch.setattr(codex_image, "get_settings", lambda: SimpleNamespace(
        codex_text_model="local-text", codex_text_reasoning_effort="low",
    ))
    monkeypatch.setattr("app.services.desktop_codex.getproxies", lambda: {})
    monkeypatch.setattr(codex_image.subprocess, "run", lambda *a, **kw: pytest.fail("Unexpected CLI call"))
    client = TestClient(app)

    def request(*urls):
        content = [{"type": "text", "text": "反推图片提示词"}]
        content.extend({"type": "image_url", "image_url": {"url": url}} for url in urls)
        return client.post("/codex-image/chat/completions", json={
            "model": "codex-text",
            "messages": [{"role": "user", "content": content}],
            "response_format": {"type": "json_object"},
        })

    return request


@pytest.mark.parametrize("fmt", ["PNG", "JPEG", "WEBP"])
def test_describe_image_attaches_validated_file_and_preserves_json(describe, monkeypatch, fmt):
    url = _image_url(fmt)
    attachments = []
    answer = '{"description":"蓝色","prompt":"蓝色背景"}'

    def run(argv, **kwargs):
        assert argv[argv.index("--model") + 1] == "local-text"
        assert argv[argv.index("image_generation") - 1] == "--disable"
        assert "反推图片提示词" in kwargs["input"] and url not in kwargs["input"]
        path = Path(argv[argv.index("-i") + 1])
        assert path.parent == Path(argv[argv.index("--cd") + 1])
        with Image.open(path) as image:
            assert image.size == (3, 2)
        attachments.append(path)
        events = [{"type": "item.completed", "item": {"type": "agent_message", "text": answer}},
                  {"type": "turn.completed"}]
        return subprocess.CompletedProcess(argv, 0, "\n".join(map(json.dumps, events)), "")

    monkeypatch.setattr(codex_image.subprocess, "run", run)
    response = describe(url)
    assert response.status_code == 200
    assert response.json()["choices"][0]["message"]["content"] == answer
    assert not attachments[0].parent.exists()


def test_describe_image_cleanup_on_cli_timeout(describe, monkeypatch):
    attachments = []

    def run(argv, **kwargs):
        attachments.append(Path(argv[argv.index("-i") + 1]))
        raise subprocess.TimeoutExpired(argv, 5)

    monkeypatch.setattr(codex_image.subprocess, "run", run)
    assert describe(_image_url()).status_code == 422
    assert len(attachments) == 1 and not attachments[0].parent.exists()


def test_describe_image_rejects_invalid_or_oversized_input_before_cli(describe, monkeypatch):
    png = _image_url()
    for url in ("/static/file.png", "file:///C:/file.png", "https://example.test/file.png",
                "data:image/png;base64,???", "data:image/png;base64,bm90LXBuw6c=",
                png.replace("image/png", "image/jpeg")):
        assert describe(url).status_code == 422
    assert describe(png, png).status_code == 422
    monkeypatch.setattr(codex_image, "_CHAT_IMAGE_MAX_PIXELS", 5)
    assert describe(png).status_code == 422
    monkeypatch.setattr(codex_image, "_CHAT_IMAGE_MAX_PIXELS", 100)
    monkeypatch.setattr(codex_image, "_CHAT_IMAGE_MAX_BYTES", 16)
    assert describe(png).status_code == 422
