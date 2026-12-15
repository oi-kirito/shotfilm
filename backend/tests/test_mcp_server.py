from __future__ import annotations

import json
from typing import Any

import httpx
import pytest

from app.mcp_server import (
    McpServer,
    ShotFilmApi,
    _default_config_paths,
    _normalize_api_path,
    load_connection_config,
)


class FakeApi:
    def __init__(self) -> None:
        self.calls: list[dict[str, Any]] = []
        self.canvas = {
            "nodes": [
                {
                    "id": "image-1",
                    "type": "image_generation",
                    "position": {"x": 10, "y": 20},
                    "data": {"label": "图像生成", "prompt": "旧提示词"},
                },
                {
                    "id": "video-1",
                    "type": "video_generation",
                    "position": {"x": 320, "y": 20},
                    "data": {"label": "视频生成"},
                },
            ],
            "edges": [
                {
                    "id": "e-1",
                    "source": "image-1",
                    "target": "video-1",
                }
            ],
            "viewport": {"x": 0, "y": 0, "zoom": 1},
            "revision": 7,
        }

    def request(self, method: str, path: str, **kwargs):
        self.calls.append({"method": method, "path": path, **kwargs})
        if method == "GET" and path == "/projects/p1/canvas":
            return {"canvas": self.canvas}
        return {"ok": True, "method": method, "path": path}


def test_mcp_initialize_and_tool_inventory() -> None:
    server = McpServer(FakeApi())  # type: ignore[arg-type]

    initialized = server.handle(
        {
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {"protocolVersion": "2025-06-18"},
        }
    )
    assert initialized["result"]["protocolVersion"] == "2025-06-18"
    assert initialized["result"]["capabilities"]["tools"]["listChanged"] is False

    listed = server.handle({"jsonrpc": "2.0", "id": 2, "method": "tools/list"})
    names = {tool["name"] for tool in listed["result"]["tools"]}
    assert {
        "shotfilm_get_canvas",
        "shotfilm_patch_canvas_node",
        "shotfilm_api_write",
        "shotfilm_upload_asset",
    } <= names


def test_mcp_updates_canvas_node_with_current_revision() -> None:
    api = FakeApi()
    server = McpServer(api)  # type: ignore[arg-type]

    result = server.call_tool(
        "shotfilm_patch_canvas_node",
        {
            "project_id": "p1",
            "node_id": "image-1",
            "data": {"prompt": "雨夜老街，电影感侧逆光"},
            "position": {"x": 40, "y": 60},
        },
    )

    assert result["ok"] is True
    save = api.calls[-1]
    assert save["method"] == "PUT"
    assert save["path"] == "/projects/p1/canvas"
    assert save["body"]["revision"] == 7
    image = next(node for node in save["body"]["nodes"] if node["id"] == "image-1")
    assert image["data"]["prompt"] == "雨夜老街，电影感侧逆光"
    assert image["data"]["label"] == "图像生成"
    assert image["position"] == {"x": 40, "y": 60}


def test_mcp_rejects_stale_canvas_revision() -> None:
    server = McpServer(FakeApi())  # type: ignore[arg-type]

    result = server.handle(
        {
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": {
                "name": "shotfilm_patch_canvas_node",
                "arguments": {
                    "project_id": "p1",
                    "node_id": "image-1",
                    "revision": 6,
                    "data": {"prompt": "不应写入"},
                },
            },
        }
    )

    assert result["result"]["isError"] is True
    assert "版本冲突" in result["result"]["content"][0]["text"]


@pytest.mark.parametrize("tool", ["shotfilm_patch_canvas_node", "shotfilm_delete_canvas_node"])
def test_mcp_rejects_explicit_stale_zero_revision(tool) -> None:
    api = FakeApi()
    server = McpServer(api)  # type: ignore[arg-type]
    result = server.handle({
        "jsonrpc": "2.0", "id": 1, "method": "tools/call",
        "params": {"name": tool, "arguments": {
            "project_id": "p1", "node_id": "image-1", "revision": 0,
            "data": {"prompt": "must not write"},
        }},
    })
    assert result["result"]["isError"] is True
    assert "版本冲突" in result["result"]["content"][0]["text"]
    assert all(call["method"] == "GET" for call in api.calls)


@pytest.mark.parametrize("tool", ["shotfilm_patch_canvas_node", "shotfilm_delete_canvas_node"])
def test_mcp_accepts_zero_when_it_is_the_current_revision(tool) -> None:
    api = FakeApi()
    api.canvas["revision"] = 0
    server = McpServer(api)  # type: ignore[arg-type]
    result = server.call_tool(tool, {
        "project_id": "p1", "node_id": "image-1", "revision": 0,
        "data": {"prompt": "current revision"},
    })
    assert result["ok"] is True
    assert api.calls[-1]["body"]["revision"] == 0


def test_mcp_project_search_uses_api_query_parameter() -> None:
    api = FakeApi()
    server = McpServer(api)  # type: ignore[arg-type]
    server.call_tool("shotfilm_list_projects", {"query": "地牢", "limit": 5})
    assert api.calls[-1]["params"] == {"q": "地牢", "limit": 5}


def test_mcp_project_limit_matches_api_maximum() -> None:
    api = FakeApi()
    server = McpServer(api)  # type: ignore[arg-type]
    server.call_tool("shotfilm_list_projects", {"limit": 200})
    assert api.calls[-1]["params"]["limit"] == 100
    listed = server.handle({"jsonrpc": "2.0", "id": 1, "method": "tools/list"})
    tool = next(tool for tool in listed["result"]["tools"]
                if tool["name"] == "shotfilm_list_projects")
    assert tool["inputSchema"]["properties"]["limit"]["maximum"] == 100


def test_mcp_deletes_node_and_connected_edges() -> None:
    api = FakeApi()
    server = McpServer(api)  # type: ignore[arg-type]

    result = server.call_tool(
        "shotfilm_delete_canvas_node",
        {"project_id": "p1", "node_id": "image-1"},
    )

    assert result["ok"] is True
    save = api.calls[-1]
    assert [node["id"] for node in save["body"]["nodes"]] == ["video-1"]
    assert save["body"]["edges"] == []


def test_mcp_api_path_allowlist_and_internal_write_guard() -> None:
    assert _normalize_api_path("projects/p1/script") == "/api/v1/projects/p1/script"
    assert _normalize_api_path("/api/v1/tasks") == "/api/v1/tasks"
    server = McpServer(FakeApi())  # type: ignore[arg-type]

    blocked = server.handle(
        {
            "jsonrpc": "2.0",
            "id": 4,
            "method": "tools/call",
            "params": {
                "name": "shotfilm_api_write",
                "arguments": {
                    "method": "POST",
                    "path": "/api/v1/comfyui/agent/claim",
                    "body": {},
                },
            },
        }
    )

    assert blocked["result"]["isError"] is True
    assert "内部接口" in blocked["result"]["content"][0]["text"]


def test_mcp_reads_desktop_legacy_user_data_config(tmp_path, monkeypatch) -> None:
    monkeypatch.setenv("APPDATA", str(tmp_path))
    monkeypatch.delenv("SHOTFILM_MCP_CONFIG", raising=False)
    monkeypatch.delenv("SHOTFILM_BASE_URL", raising=False)
    monkeypatch.delenv("SHOTFILM_API_KEY", raising=False)
    monkeypatch.delenv("SHOTFILM_USERNAME", raising=False)
    monkeypatch.delenv("SHOTFILM_PASSWORD", raising=False)

    config_dir = tmp_path / "shotfilm-desktop"
    config_dir.mkdir()
    (config_dir / "mcp.json").write_text(
        '{"baseUrl":"http://127.0.0.1:4567","apiKey":"sf-test"}',
        encoding="utf-8",
    )

    paths = _default_config_paths()
    assert config_dir / "mcp.json" in paths
    config = load_connection_config()
    assert config["base_url"] == "http://127.0.0.1:4567"
    assert config["api_key"] == "sf-test"


def test_mcp_reconnects_after_desktop_port_changes(tmp_path) -> None:
    config_path = tmp_path / "mcp.json"
    config_path.write_text(
        json.dumps({"baseUrl": "http://127.0.0.1:1234", "apiKey": "sf-old"}),
        encoding="utf-8",
    )

    class RotatingClient:
        def __init__(self) -> None:
            self.calls = 0
            self.headers: dict[str, str] = {}

        def request(self, method: str, url: str, **kwargs: Any) -> httpx.Response:
            self.calls += 1
            if self.calls == 1:
                config_path.write_text(
                    json.dumps({"baseUrl": "http://127.0.0.1:5678", "apiKey": "sf-new"}),
                    encoding="utf-8",
                )
                request = httpx.Request(method, url)
                raise httpx.ConnectError("旧端口已关闭", request=request)
            self.headers = dict(kwargs["headers"])
            request = httpx.Request(method, url)
            return httpx.Response(200, json={"ok": True}, request=request)

        def close(self) -> None:
            return None

    api = ShotFilmApi(
        load_connection_config(str(config_path)),
        config_path=str(config_path),
    )
    api.client = RotatingClient()  # type: ignore[assignment]

    assert api.request("GET", "/projects") == {"ok": True}
    assert api.base_url == "http://127.0.0.1:5678"
    assert api.client.headers["X-Api-Key"] == "sf-new"
