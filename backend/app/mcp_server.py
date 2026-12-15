"""ShotFilm MCP bridge.

This is a small stdio MCP server rather than a second data layer. Every tool
calls the normal ShotFilm API, so authentication, ownership checks, billing,
task runtime and canvas revision checks stay in one place.
"""

from __future__ import annotations

import argparse
import json
import mimetypes
import os
import sys
import time
from pathlib import Path
from typing import Any, BinaryIO, TextIO
from urllib.parse import urlsplit

import httpx

SERVER_NAME = "shotfilm"
SERVER_VERSION = "0.1.9"
API_PREFIX = "/api/v1"
ALLOWED_API_ROOTS = {
    "assets",
    "catalog",
    "comfyui",
    "generations",
    "projects",
    "tasks",
    "users",
}
READ_METHODS = {"GET"}
WRITE_METHODS = {"POST", "PUT", "PATCH", "DELETE"}
BLOCKED_WRITE_SUFFIXES = {
    "/comfyui/agent/claim",
    "/comfyui/agent/heartbeat",
    "/users/me/api-keys",
}


def _json_text(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def _default_config_paths() -> list[Path]:
    paths: list[Path] = []
    explicit = os.environ.get("SHOTFILM_MCP_CONFIG", "").strip()
    if explicit:
        paths.append(Path(explicit).expanduser())
    roaming = os.environ.get("APPDATA", "").strip()
    if roaming:
        paths.append(Path(roaming) / "ShotFilm" / "mcp.json")
        paths.append(Path(roaming) / "shotfilm-desktop" / "mcp.json")
    paths.append(Path.home() / ".shotfilm" / "mcp.json")
    return paths


def load_connection_config(path: str | None = None) -> dict[str, str]:
    """Read connection settings from env, then the desktop-generated JSON."""
    file_config: dict[str, Any] = {}
    candidates = [Path(path).expanduser()] if path else _default_config_paths()
    for candidate in candidates:
        try:
            if candidate.is_file():
                loaded = json.loads(candidate.read_text(encoding="utf-8"))
                if isinstance(loaded, dict):
                    file_config = loaded
                    break
        except (OSError, ValueError):
            continue

    def pick(env_name: str, json_name: str, default: str = "") -> str:
        return str(os.environ.get(env_name) or file_config.get(json_name) or default).strip()

    return {
        "base_url": pick("SHOTFILM_BASE_URL", "baseUrl", "http://127.0.0.1:8100"),
        "api_key": pick("SHOTFILM_API_KEY", "apiKey"),
        "username": pick("SHOTFILM_USERNAME", "username", "admin"),
        "password": pick("SHOTFILM_PASSWORD", "password"),
    }


class ShotFilmApi:
    def __init__(self, config: dict[str, str], *, config_path: str | None = None):
        self.config_path = config_path
        self.token = ""
        self._apply_config(config)
        self.client = httpx.Client(timeout=httpx.Timeout(300.0, connect=10.0))

    def _apply_config(self, config: dict[str, str]) -> None:
        base_url = config.get("base_url", "").rstrip("/")
        parsed = urlsplit(base_url)
        if parsed.scheme not in {"http", "https"} or not parsed.netloc:
            raise ValueError("ShotFilm 服务器地址无效")
        self.base_url = base_url
        self.api_key = config.get("api_key", "")
        self.username = config.get("username", "")
        self.password = config.get("password", "")
        self.token = ""

    def close(self) -> None:
        self.client.close()

    def _refresh_connection(self) -> bool:
        fresh = load_connection_config(self.config_path)
        current = {
            "base_url": self.base_url,
            "api_key": self.api_key,
            "username": self.username,
            "password": self.password,
        }
        if fresh == current:
            return False
        self._apply_config(fresh)
        return True

    def _headers(self) -> dict[str, str]:
        if self.api_key:
            return {"X-Api-Key": self.api_key}
        if self.token:
            return {"Authorization": f"Bearer {self.token}"}
        return {}

    def _login(self) -> None:
        if not self.username or not self.password:
            raise RuntimeError("MCP 未配置 API Key 或登录账号")
        response = self.client.post(
            f"{self.base_url}{API_PREFIX}/auth/login",
            json={"email": self.username, "password": self.password},
        )
        if response.status_code >= 400:
            raise RuntimeError(f"ShotFilm 登录失败：{_response_error(response)}")
        payload = response.json()
        token = str(payload.get("access_token") or "")
        if not token:
            raise RuntimeError("ShotFilm 登录响应缺少 access_token")
        self.token = token

    def request(
        self,
        method: str,
        path: str,
        *,
        params: dict[str, Any] | None = None,
        body: Any = None,
        files: dict[str, Any] | None = None,
        data: dict[str, Any] | None = None,
    ) -> Any:
        normalized = _normalize_api_path(path)
        last_connection_error: Exception | None = None
        for attempt in range(3):
            try:
                if not self.api_key and not self.token:
                    self._login()
                response = self._send(
                    method,
                    normalized,
                    params=params,
                    body=body,
                    files=files,
                    data=data,
                )
                break
            except (httpx.ConnectError, httpx.ConnectTimeout) as exc:
                last_connection_error = exc
                self._refresh_connection()
                if attempt < 2:
                    time.sleep(0.4 * (attempt + 1))
        else:
            raise RuntimeError(
                f"无法连接 ShotFilm 后端 {self.base_url}，请确认 ShotFilm 桌面端已启动"
            ) from last_connection_error

        if response.status_code == 401 and not self.api_key:
            self._login()
            response = self._send(
                method,
                normalized,
                params=params,
                body=body,
                files=files,
                data=data,
            )
        if response.status_code >= 400:
            raise RuntimeError(
                f"ShotFilm API {response.status_code}：{_response_error(response)}"
            )
        if not response.content:
            return {"ok": True}
        content_type = response.headers.get("content-type", "")
        if "application/json" in content_type:
            return response.json()
        return {"content": response.text}

    def _send(
        self,
        method: str,
        path: str,
        *,
        params: dict[str, Any] | None,
        body: Any,
        files: dict[str, Any] | None,
        data: dict[str, Any] | None,
    ) -> httpx.Response:
        return self.client.request(
                method.upper(),
                f"{self.base_url}{path}",
                params=params,
                json=body if files is None else None,
                files=files,
                data=data,
                headers=self._headers(),
            )


def _response_error(response: httpx.Response) -> str:
    try:
        payload = response.json()
    except ValueError:
        return response.text[:800] or response.reason_phrase
    if isinstance(payload, dict):
        detail = payload.get("detail") or payload.get("message") or payload
        return _json_text(detail)
    return _json_text(payload)


def _normalize_api_path(path: str) -> str:
    raw = str(path or "").strip()
    parsed = urlsplit(raw)
    if parsed.scheme or parsed.netloc or parsed.query or parsed.fragment:
        raise ValueError("path 只能是 /api/v1/... 路径，不要传完整 URL 或查询串")
    if not raw.startswith("/"):
        raw = f"/{raw}"
    if raw.startswith(f"{API_PREFIX}/"):
        relative = raw[len(API_PREFIX) + 1 :]
    elif raw == API_PREFIX:
        relative = ""
    else:
        relative = raw.lstrip("/")
        raw = f"{API_PREFIX}/{relative}"
    root = relative.split("/", 1)[0]
    if root not in ALLOWED_API_ROOTS:
        raise ValueError(f"不允许通过 MCP 访问 /{root}")
    if any(part in {".", ".."} for part in raw.split("/")):
        raise ValueError("API 路径不能包含 . 或 ..")
    return raw


def _require_text(args: dict[str, Any], name: str) -> str:
    value = str(args.get(name) or "").strip()
    if not value:
        raise ValueError(f"缺少参数 {name}")
    return value


def _canvas_payload(api: ShotFilmApi, project_id: str) -> dict[str, Any]:
    response = api.request("GET", f"/projects/{project_id}/canvas")
    canvas = response.get("canvas") if isinstance(response, dict) else None
    if not isinstance(canvas, dict):
        raise RuntimeError("ShotFilm 返回的画布格式不正确")
    return canvas


def _save_canvas(
    api: ShotFilmApi,
    project_id: str,
    nodes: list[dict[str, Any]],
    edges: list[dict[str, Any]],
    viewport: dict[str, Any],
    revision: int,
) -> dict[str, Any]:
    return api.request(
        "PUT",
        f"/projects/{project_id}/canvas",
        body={
            "nodes": nodes,
            "edges": edges,
            "viewport": viewport,
            "revision": revision,
        },
    )


def _canvas_args(canvas: dict[str, Any]) -> tuple[list, list, dict, int]:
    return (
        list(canvas.get("nodes") or []),
        list(canvas.get("edges") or []),
        dict(canvas.get("viewport") or {"x": 0, "y": 0, "zoom": 1}),
        int(canvas.get("revision") or 0),
    )


def _write_allowed(method: str, path: str) -> None:
    normalized = _normalize_api_path(path)
    if method.upper() not in WRITE_METHODS:
        raise ValueError("写接口只支持 POST / PUT / PATCH / DELETE")
    if any(normalized.endswith(suffix) for suffix in BLOCKED_WRITE_SUFFIXES):
        raise ValueError("该接口属于桌面代理内部接口，不向 MCP 开放")


def _tool_definitions() -> list[dict[str, Any]]:
    project_id = {
        "type": "string",
        "description": "ShotFilm 项目 ID",
    }
    return [
        {
            "name": "shotfilm_list_projects",
            "description": "列出当前账号的 ShotFilm 项目，可按标题搜索。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": {"type": "string", "description": "可选标题关键词"},
                    "limit": {"type": "integer", "minimum": 1, "maximum": 100},
                },
            },
            "annotations": {"readOnlyHint": True},
        },
        {
            "name": "shotfilm_get_project",
            "description": "读取项目详情、阶段、配置和统计信息。",
            "inputSchema": {
                "type": "object",
                "properties": {"project_id": project_id},
                "required": ["project_id"],
            },
            "annotations": {"readOnlyHint": True},
        },
        {
            "name": "shotfilm_create_project",
            "description": "新建短剧项目，并自动创建最小起步画布。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "title": {"type": "string"},
                    "description": {"type": "string"},
                    "type": {"type": "string", "description": "可选题材键"},
                },
                "required": ["title"],
            },
            "annotations": {"readOnlyHint": False},
        },
        {
            "name": "shotfilm_update_project",
            "description": "修改项目标题、简介、阶段或 config_json 中的设置。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "project_id": project_id,
                    "patch": {
                        "type": "object",
                        "description": "传给项目 PATCH 接口的字段对象",
                    },
                },
                "required": ["project_id", "patch"],
            },
            "annotations": {"readOnlyHint": False},
        },
        {
            "name": "shotfilm_get_canvas",
            "description": "读取项目唯一画布的节点、连线、视口和 revision。",
            "inputSchema": {
                "type": "object",
                "properties": {"project_id": project_id},
                "required": ["project_id"],
            },
            "annotations": {"readOnlyHint": True},
        },
        {
            "name": "shotfilm_update_canvas",
            "description": (
                "保存完整项目画布。只适合替换整张图；修改单个节点优先用 "
                "shotfilm_patch_canvas_node。revision 不匹配会返回冲突。"
            ),
            "inputSchema": {
                "type": "object",
                "properties": {
                    "project_id": project_id,
                    "nodes": {"type": "array", "items": {"type": "object"}},
                    "edges": {"type": "array", "items": {"type": "object"}},
                    "viewport": {"type": "object"},
                    "revision": {"type": "integer", "minimum": 0},
                },
                "required": ["project_id", "nodes", "edges", "revision"],
            },
            "annotations": {"readOnlyHint": False},
        },
        {
            "name": "shotfilm_patch_canvas_node",
            "description": (
                "修改画布单个节点的 label、position、params 或 data。"
                "会先读取当前 revision，再按工作台同源规则保存。"
            ),
            "inputSchema": {
                "type": "object",
                "properties": {
                    "project_id": project_id,
                    "node_id": {"type": "string"},
                    "label": {"type": "string"},
                    "position": {"type": "object"},
                    "params": {"type": "object"},
                    "data": {"type": "object"},
                    "revision": {
                        "type": "integer",
                        "description": "可选；调用方已知旧 revision 时传入以防止覆盖",
                    },
                },
                "required": ["project_id", "node_id"],
            },
            "annotations": {"readOnlyHint": False},
        },
        {
            "name": "shotfilm_delete_canvas_node",
            "description": "删除画布节点及与它相连的边，自动重读最新 revision。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "project_id": project_id,
                    "node_id": {"type": "string"},
                    "revision": {"type": "integer"},
                },
                "required": ["project_id", "node_id"],
            },
            "annotations": {"readOnlyHint": False, "destructiveHint": True},
        },
        {
            "name": "shotfilm_api_read",
            "description": (
                "读取任意短剧业务 GET 接口，用于剧本、资产、分集、分镜、"
                "片段、任务和 ComfyUI 信息。path 必须从 /api/v1/ 开始。"
            ),
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": {"type": "string"},
                    "params": {"type": "object"},
                },
                "required": ["path"],
            },
            "annotations": {"readOnlyHint": True},
        },
        {
            "name": "shotfilm_api_write",
            "description": (
                "调用任意短剧业务写接口，可修改项目、剧本、资产、分集、分镜、"
                "片段、画布运行和生成任务。生成类接口可能产生积分费用。"
            ),
            "inputSchema": {
                "type": "object",
                "properties": {
                    "method": {
                        "type": "string",
                        "enum": ["POST", "PUT", "PATCH", "DELETE"],
                    },
                    "path": {"type": "string"},
                    "params": {"type": "object"},
                    "body": {"type": "object"},
                },
                "required": ["method", "path"],
            },
            "annotations": {"readOnlyHint": False, "destructiveHint": True},
        },
        {
            "name": "shotfilm_upload_asset",
            "description": "把本机文件上传为 project_assets 素材。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "file_path": {"type": "string"},
                    "project_id": {"type": "string"},
                    "title": {"type": "string"},
                },
                "required": ["file_path"],
            },
            "annotations": {"readOnlyHint": False},
        },
        {
            "name": "shotfilm_connection_status",
            "description": "检查 MCP 到 ShotFilm 后端的登录状态和当前账号。",
            "inputSchema": {"type": "object", "properties": {}},
            "annotations": {"readOnlyHint": True},
        },
    ]


class McpServer:
    def __init__(self, api: ShotFilmApi):
        self.api = api

    def call_tool(self, name: str, args: dict[str, Any]) -> Any:
        if name == "shotfilm_list_projects":
            query = str(args.get("query") or "").strip()
            limit = max(1, min(int(args.get("limit") or 100), 100))
            params: dict[str, Any] = {"limit": limit}
            if query:
                params["q"] = query
            root = self.api.request("GET", "/projects", params=params)
            if isinstance(root, dict) and isinstance(root.get("items"), list):
                root = {**root, "items": root["items"][:limit]}
            return root

        if name == "shotfilm_get_project":
            project_id = _require_text(args, "project_id")
            return self.api.request("GET", f"/projects/{project_id}")

        if name == "shotfilm_create_project":
            title = _require_text(args, "title")
            body = {"title": title}
            for field in ("description", "type"):
                if args.get(field):
                    body[field] = str(args[field])
            return self.api.request("POST", "/projects", body=body)

        if name == "shotfilm_update_project":
            project_id = _require_text(args, "project_id")
            patch = args.get("patch")
            if not isinstance(patch, dict) or not patch:
                raise ValueError("patch 必须是非空对象")
            return self.api.request(
                "PATCH", f"/projects/{project_id}", body=patch
            )

        if name == "shotfilm_get_canvas":
            project_id = _require_text(args, "project_id")
            return _canvas_payload(self.api, project_id)

        if name == "shotfilm_update_canvas":
            project_id = _require_text(args, "project_id")
            nodes = args.get("nodes")
            edges = args.get("edges")
            if not isinstance(nodes, list) or not isinstance(edges, list):
                raise ValueError("nodes 和 edges 必须是数组")
            viewport = args.get("viewport")
            if not isinstance(viewport, dict):
                viewport = {"x": 0, "y": 0, "zoom": 1}
            return _save_canvas(
                self.api,
                project_id,
                nodes,
                edges,
                viewport,
                int(args.get("revision") or 0),
            )

        if name == "shotfilm_patch_canvas_node":
            project_id = _require_text(args, "project_id")
            node_id = _require_text(args, "node_id")
            canvas = _canvas_payload(self.api, project_id)
            nodes, edges, viewport, current_revision = _canvas_args(canvas)
            expected = current_revision if args.get("revision") is None else int(args["revision"])
            if expected != current_revision:
                raise RuntimeError(
                    f"画布版本冲突：期望 {expected}，当前 {current_revision}；请重新读取"
                )
            target = next(
                (node for node in nodes if str(node.get("id") or "") == node_id),
                None,
            )
            if target is None:
                raise ValueError(f"画布节点不存在：{node_id}")
            if node_id.startswith("workspace-video:"):
                raise ValueError("工作台投影节点只读，请修改工作台片段或分镜")
            if args.get("label") is not None:
                target.setdefault("data", {})["label"] = str(args["label"])
            if isinstance(args.get("position"), dict):
                target["position"] = args["position"]
            if isinstance(args.get("params"), dict):
                target.setdefault("data", {})["params"] = args["params"]
            if isinstance(args.get("data"), dict):
                current = target.get("data")
                target["data"] = (
                    {**current, **args["data"]}
                    if isinstance(current, dict)
                    else dict(args["data"])
                )
            return _save_canvas(
                self.api,
                project_id,
                nodes,
                edges,
                viewport,
                current_revision,
            )

        if name == "shotfilm_delete_canvas_node":
            project_id = _require_text(args, "project_id")
            node_id = _require_text(args, "node_id")
            canvas = _canvas_payload(self.api, project_id)
            nodes, edges, viewport, current_revision = _canvas_args(canvas)
            expected = current_revision if args.get("revision") is None else int(args["revision"])
            if expected != current_revision:
                raise RuntimeError(
                    f"画布版本冲突：期望 {expected}，当前 {current_revision}；请重新读取"
                )
            if node_id.startswith("workspace-video:"):
                raise ValueError("工作台投影节点不能从画布删除")
            next_nodes = [
                node for node in nodes if str(node.get("id") or "") != node_id
            ]
            if len(next_nodes) == len(nodes):
                raise ValueError(f"画布节点不存在：{node_id}")
            next_edges = [
                edge
                for edge in edges
                if str(edge.get("source") or "") != node_id
                and str(edge.get("target") or "") != node_id
            ]
            return _save_canvas(
                self.api,
                project_id,
                next_nodes,
                next_edges,
                viewport,
                current_revision,
            )

        if name == "shotfilm_api_read":
            path = _require_text(args, "path")
            normalized = _normalize_api_path(path)
            params = args.get("params")
            return self.api.request(
                "GET",
                normalized,
                params=params if isinstance(params, dict) else None,
            )

        if name == "shotfilm_api_write":
            method = _require_text(args, "method").upper()
            path = _require_text(args, "path")
            _write_allowed(method, path)
            body = args.get("body")
            params = args.get("params")
            return self.api.request(
                method,
                path,
                params=params if isinstance(params, dict) else None,
                body=body if isinstance(body, dict) else None,
            )

        if name == "shotfilm_upload_asset":
            file_path = Path(_require_text(args, "file_path")).expanduser()
            if not file_path.is_file():
                raise ValueError(f"文件不存在：{file_path}")
            mime = mimetypes.guess_type(file_path.name)[0] or "application/octet-stream"
            data: dict[str, Any] = {}
            if args.get("project_id"):
                data["project_id"] = str(args["project_id"])
            if args.get("title"):
                data["title"] = str(args["title"])
            with file_path.open("rb") as handle:
                return self.api.request(
                    "POST",
                    "/assets/upload",
                    files={"file": (file_path.name, handle, mime)},
                    data=data,
                )

        if name == "shotfilm_connection_status":
            return self.api.request("GET", "/users/me")

        raise ValueError(f"未知 MCP 工具：{name}")

    def handle(self, message: Any) -> Any:
        if not isinstance(message, dict):
            return _jsonrpc_error(None, -32600, "Invalid Request")
        request_id = message.get("id")
        method = str(message.get("method") or "")
        params = message.get("params")
        if not isinstance(params, dict):
            params = {}

        if "id" not in message:
            return None
        if method == "initialize":
            protocol = str(
                params.get("protocolVersion")
                or (message.get("protocolVersion") if isinstance(message, dict) else "")
                or "2025-06-18"
            )
            return {
                "jsonrpc": "2.0",
                "id": request_id,
                "result": {
                    "protocolVersion": protocol,
                    "capabilities": {
                        "tools": {"listChanged": False},
                    },
                    "serverInfo": {
                        "name": SERVER_NAME,
                        "version": os.environ.get("APP_VERSION") or SERVER_VERSION,
                    },
                    "instructions": (
                        "ShotFilm 本地创作 MCP。修改前先 read 获取 project_id、"
                        "revision 或目标 ID；画布修改优先使用节点级工具。"
                    ),
                },
            }
        if method == "ping":
            return {"jsonrpc": "2.0", "id": request_id, "result": {}}
        if method == "tools/list":
            return {
                "jsonrpc": "2.0",
                "id": request_id,
                "result": {"tools": _tool_definitions()},
            }
        if method == "tools/call":
            name = str(params.get("name") or "")
            arguments = params.get("arguments")
            if not isinstance(arguments, dict):
                arguments = {}
            try:
                result = self.call_tool(name, arguments)
                payload = {
                    "content": [{"type": "text", "text": _json_text(result)}],
                    "isError": False,
                }
                if isinstance(result, dict):
                    payload["structuredContent"] = result
                return {
                    "jsonrpc": "2.0",
                    "id": request_id,
                    "result": payload,
                }
            except Exception as exc:  # MCP tool errors must reach the caller.
                return {
                    "jsonrpc": "2.0",
                    "id": request_id,
                    "result": {
                        "content": [{"type": "text", "text": str(exc)}],
                        "isError": True,
                    },
                }
        if method in {"resources/list", "prompts/list"}:
            key = "resources" if method == "resources/list" else "prompts"
            return {"jsonrpc": "2.0", "id": request_id, "result": {key: []}}
        if method in {"resources/templates/list"}:
            return {
                "jsonrpc": "2.0",
                "id": request_id,
                "result": {"resourceTemplates": []},
            }
        if method == "logging/setLevel":
            return {"jsonrpc": "2.0", "id": request_id, "result": {}}
        return _jsonrpc_error(request_id, -32601, f"Method not found: {method}")


def _jsonrpc_error(request_id: Any, code: int, message: str) -> dict[str, Any]:
    return {
        "jsonrpc": "2.0",
        "id": request_id,
        "error": {"code": code, "message": message},
    }


def _read_message(stream: BinaryIO) -> dict[str, Any] | None:
    line = stream.readline()
    if not line:
        return None
    stripped = line.strip()
    if not stripped:
        return {}
    if stripped.lower().startswith(b"content-length:"):
        headers: dict[str, str] = {}
        current = stripped
        while current:
            name, _, value = current.decode("ascii", errors="replace").partition(":")
            headers[name.strip().lower()] = value.strip()
            current = stream.readline().strip()
        length = int(headers.get("content-length", "0"))
        if length <= 0:
            raise ValueError("MCP Content-Length 无效")
        return json.loads(stream.read(length).decode("utf-8"))
    return json.loads(stripped.decode("utf-8"))


def _write_message(stream: TextIO, message: Any) -> None:
    stream.write(_json_text(message) + "\n")
    stream.flush()


def run_stdio(config_path: str | None = None) -> int:
    config = load_connection_config(config_path)
    api = ShotFilmApi(config, config_path=config_path)
    server = McpServer(api)
    stdin = getattr(sys.stdin, "buffer", sys.stdin)
    try:
        while True:
            try:
                message = _read_message(stdin)  # type: ignore[arg-type]
            except Exception as exc:
                _write_message(sys.stdout, _jsonrpc_error(None, -32700, str(exc)))
                continue
            if message is None:
                break
            if message == {}:
                continue
            response = server.handle(message)
            if response is not None:
                _write_message(sys.stdout, response)
    finally:
        api.close()
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="ShotFilm MCP stdio bridge")
    parser.add_argument(
        "--config",
        help="MCP connection JSON; defaults to %%APPDATA%%\\ShotFilm\\mcp.json",
    )
    args = parser.parse_args(argv)
    return run_stdio(args.config)


if __name__ == "__main__":
    raise SystemExit(main())
