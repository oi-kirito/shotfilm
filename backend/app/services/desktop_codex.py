"""Use the same local Codex identity for status checks, browser login and generation."""

import asyncio
import json
import os
import subprocess
from contextlib import suppress
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.request import getproxies

_SAFE_ENV = {
    "APPDATA", "CODEX_HOME", "HOME", "LOCALAPPDATA", "PATH", "PROGRAMDATA",
    "SYSTEMDRIVE", "SYSTEMROOT", "TEMP", "TMP", "USERPROFILE", "WINDIR",
}
_login_lock = asyncio.Lock()


def cli_env() -> dict[str, str]:
    env = {k: v for k, v in os.environ.items() if k.upper() in _SAFE_ENV}
    # Windows 桌面代理可能只在系统设置中，CLI 子进程需要显式继承。
    for scheme, value in getproxies().items():
        if scheme in {"https", "no"}:
            env[f"{scheme.upper()}_PROXY"] = value
    return env


async def authorize(binary: Path, *, interactive: bool) -> bool:
    def login(*args: str) -> int:
        return subprocess.run(
            [str(binary), "login", *args], env=cli_env(), timeout=5 if args else 180,
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        ).returncode

    if _login_lock.locked():
        raise ValueError("正在连接 Codex，请在已打开的浏览器中完成登录")
    async with _login_lock:
        try:
            code = await asyncio.to_thread(login, "status")
            if code == 1 and interactive:
                if await asyncio.to_thread(login):
                    raise ValueError("Codex 登录未完成，请检查浏览器和网络后重试")
                code = await asyncio.to_thread(login, "status")
            return code == 0
        except (OSError, subprocess.TimeoutExpired) as exc:
            if interactive:
                raise ValueError("Codex 登录或检查超时，请检查网络后重试") from exc
            return False


async def stream_text(binary: Path, instruction: str, settings):
    """exec --json 只有整条成稿。独立的临时会话只转发最终回答，不继承工具或用户指令。"""
    with TemporaryDirectory(prefix="shotfilm-analysis-") as cwd:
        process = await asyncio.create_subprocess_exec(
            str(binary), "app-server", "--listen", "stdio://", "--disable", "hooks", "--disable", "apps",
            "--disable", "plugins", "-c", "mcp_servers={}", "-c", "project_doc_max_bytes=0",
            "-c", 'web_search="disabled"', cwd=cwd, env=cli_env(),
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
            limit=8 * 1024 * 1024, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )

        async def send(method, params=None, request_id=None):
            packet = {"method": method}
            if request_id:
                packet.update(id=request_id, params=params)
            process.stdin.write(json.dumps(packet, ensure_ascii=False).encode() + b"\n")
            await process.stdin.drain()

        try:
            await send("initialize", {
                "clientInfo": {"name": "shotfilm", "version": "1.0"},
                "capabilities": {"experimentalApi": True},
            }, 1)
            final_id, answer, usage = None, "", {}
            while line := await process.stdout.readline():
                packet = json.loads(line)
                method, params = packet.get("method"), packet.get("params") or {}
                if packet.get("error") or (method == "error" and not params.get("willRetry")):
                    error = str(packet.get("error") or params.get("error")).lower()
                    if "usage limit" in error or "rate_limit" in error or "usage_limit" in error:
                        raise RuntimeError("本机 Codex 当前账号已达到使用额度")
                    raise RuntimeError("本机 Codex 请求未完成，请检查登录状态和网络")
                if packet.get("id") == 1:
                    await send("initialized")
                    await send("thread/start", {
                        "cwd": cwd, "ephemeral": True, "isolatedDynamicTools": True, "dynamicTools": [],
                        "environments": [], "approvalPolicy": "never", "sandbox": "read-only",
                        "baseInstructions": "Answer the supplied conversation only. Never use tools.",
                        "developerInstructions": "Return only the final text in the requested format.",
                        "model": settings.codex_text_model, "modelProvider": "openai",
                        "allowProviderModelFallback": False,
                        "serviceTier": "priority" if settings.codex_text_service_tier == "fast" else "default",
                    }, 2)
                elif packet.get("id") == 2:
                    await send("turn/start", {
                        "threadId": packet["result"]["thread"]["id"],
                        "effort": settings.codex_text_reasoning_effort or None,
                        "input": [{"type": "text", "text": instruction}],
                    }, 3)
                elif packet.get("id") == 3 and packet.get("result", {}).get("turn"):
                    yield {"preview": ""}
                elif method == "item/started":
                    item = params["item"]
                    if item["type"] == "agentMessage" and item.get("phase") == "final_answer":
                        final_id = item["id"]
                elif method == "item/agentMessage/delta" and final_id and params["itemId"] == final_id:
                    yield {"delta": params["delta"]}
                elif method == "item/completed":
                    item = params["item"]
                    if item["type"] == "agentMessage" and item.get("phase") in ("final_answer", None):
                        answer = (item.get("text") or "").strip()
                elif method == "thread/tokenUsage/updated":
                    total = params["tokenUsage"]["total"]
                    usage = {"input_tokens": total["inputTokens"], "output_tokens": total["outputTokens"]}
                elif method == "turn/completed":
                    if params["turn"]["status"] == "completed" and answer:
                        yield {"answer": answer, "usage": usage}
                        return
                    break
            raise RuntimeError("本机 Codex 没有返回完整文本，未自动重发")
        except (asyncio.CancelledError, GeneratorExit):
            # 用户停止分析时不能等正在推理的进程自行处理 stdin EOF。
            if process.returncode is None:
                with suppress(ProcessLookupError):
                    process.kill()
            raise
        finally:
            process.stdin.close()
            try:
                await asyncio.wait_for(process.wait(), 2)
            except TimeoutError:
                process.kill()
                await process.wait()
