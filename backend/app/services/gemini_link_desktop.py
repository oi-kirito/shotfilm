"""已配对的桌面主动领取任务。各网页账号独立授权，登录与生成槽位留在本机。"""

import asyncio
from dataclasses import dataclass, field
import json
import re
import time

import httpx
from sqlalchemy import delete

from app.config import get_settings
from app.db import session_scope
from app.models import AppSetting
from app.services import desktop_gemini as gem, linked_codex, personal_gemini, providers
from app.services.ark import ArkError
from app.services.chenyu_cloud import ChenyuError, decrypt_key, encrypt_key

BASE = "https://mj.kiritoai.cn/api/v1/models/gemini-link/"
SETTING = "desktop_gemini_link"


class LinkError(Exception):
    pass


async def _post(client, action, body, token=None):
    headers = {"Authorization": f"Bearer {token}"} if token else {}
    response = await client.post(BASE + action, json=body, headers=headers)
    if response.status_code == 401 and token:
        raise PermissionError
    if response.status_code in (400, 404, 409, 410, 422) and action in ("inspect", "pair"):
        raise LinkError("配对码无效或已失效，请在网页版重新获取")
    if response.status_code != 200:
        raise LinkError("网站暂时无法连接，请稍后重试")
    reply = response.json()
    if not isinstance(reply, dict):
        raise LinkError("网站返回异常，请稍后重试")
    return reply


async def _connected(*, check_idle=False):
    if not gem.installed(get_settings()) or gem.KEY not in providers.usable_channel_keys():
        return False
    try:
        info = await gem.call("/status")
        if check_idle and info["state"] == "idle":
            info = await gem.call("/check")
        return info["state"] == "connected"
    except ArkError:
        return False


@dataclass
class Binding:
    account: str
    token: str = field(repr=False)
    enabled: frozenset[str]
    online: bool = False
    detail: str = ""
    worker: asyncio.Task | None = None
    jobs: dict[asyncio.Task, str] = field(default_factory=dict)

    def status(self):
        return {"account": self.account, "paired": True, "online": self.online, "detail": self.detail,
                "gemini_enabled": "gemini" in self.enabled, "codex_enabled": "codex" in self.enabled}


class DesktopLink:
    def __init__(self):
        self.bindings: dict[str, Binding] = {}
        self.detail = ""
        self.pending = None
        self.lock = asyncio.Lock()

    async def status(self, account=""):
        connected = await _connected()
        accounts = [item.status() for item in self.bindings.values()]
        current = self.bindings.get(account) or next(iter(self.bindings.values()), None)
        return {
            "account": current.account if current else "", "paired": bool(accounts),
            "gemini_enabled": bool(current and "gemini" in current.enabled),
            "codex_enabled": bool(current and "codex" in current.enabled),
            "connected": connected, "codex_connected": linked_codex.connected(),
            "online": any(item["online"] for item in accounts), "detail": self.detail, "accounts": accounts,
        }

    async def _save(self):
        saved = [{"account": item.account, "token": item.token, "enabled": sorted(item.enabled)}
                 for item in self.bindings.values()]
        async with session_scope() as session:
            if saved:
                encrypted = encrypt_key(json.dumps(saved))
                await session.merge(AppSetting(key=SETTING, value={"binding": encrypted}))
            else:
                await session.execute(delete(AppSetting).where(AppSetting.key == SETTING))

    async def start(self):
        if not get_settings().desktop_mode or self.bindings:
            return
        async with session_scope() as session:
            row = await session.get(AppSetting, SETTING)
            if row is None:
                return
            try:
                saved = json.loads(decrypt_key(row.value["binding"]))
                self.bindings = {x["account"]: Binding(x["account"], x["token"], frozenset(x["enabled"]))
                                 for x in saved}
            except (ChenyuError, KeyError, ValueError, TypeError):
                self.detail = "本机配对信息已失效，请重新配对"
                return
        for item in self.bindings.values():
            item.worker = asyncio.create_task(self._poll(item))

    async def stop(self):
        async with self.lock:
            workers = [item.worker for item in self.bindings.values() if item.worker]
            self.bindings.clear()
            self.pending, self.detail = None, ""
            for worker in workers:
                worker.cancel()
            await asyncio.gather(*workers, return_exceptions=True)

    async def confirm(self, action, code, enabled):
        async with self.lock:
            if action == "pair":
                if not self.pending or self.pending[0] != code or time.monotonic() >= self.pending[2]:
                    raise LinkError("请先核对要连接的网页账号")
                if not ("codex" in enabled and linked_codex.connected()
                        or "gemini" in enabled and await _connected()):
                    raise LinkError("请在桌面版「模型服务」中登录至少一项要授权的服务并检查连接")
            async with httpx.AsyncClient(timeout=10, trust_env=False, follow_redirects=False) as client:
                reply = await _post(client, action, {"code": code})
            account = reply.get("account")
            if not isinstance(account, str) or not account or len(account) > 255:
                raise LinkError("无法确认网页账号，请重新配对")
            if account in self.bindings:
                raise LinkError("此网页账号已配对，可直接调整授权")
            if action == "inspect":
                self.pending = (code, account, time.monotonic() + 180)
                return {"account": account}
            token = reply.get("token")
            if account != self.pending[1] or not isinstance(token, str) or not re.fullmatch(r"[\w-]{43}", token, re.ASCII):
                raise LinkError("配对信息不匹配，请重新配对")
            self.pending, self.detail = None, ""
            item = Binding(account, token, enabled, online=True)
            self.bindings[account] = item
            try:
                await self._save()
            except BaseException:
                del self.bindings[account]
                raise
            item.worker = asyncio.create_task(self._poll(item))
            return await self.status(account)

    async def permissions(self, account, enabled):
        async with self.lock:
            item = self.bindings.get(account)
            if not item:
                raise LinkError("该账号尚未配对，请先确认账号")
            item.enabled = enabled
            # 已领到、仍在本机排队的任务也必须立即停止，其他账号的任务不受影响。
            for task, provider in item.jobs.items():
                if provider not in enabled:
                    task.cancel()
            await self._save()
            return await self.status(account)

    async def disconnect(self, account):
        async with self.lock:
            item = self.bindings.pop(account, None)
            if not item:
                return await self.status()
            item.worker.cancel()
            await asyncio.gather(item.worker, return_exceptions=True)
            await self._save()
            self.detail = ""
            try:
                async with httpx.AsyncClient(timeout=5, trust_env=False, follow_redirects=False) as client:
                    await _post(client, "unlink", {}, item.token)
            except (httpx.HTTPError, LinkError, ValueError, PermissionError):
                self.detail = "本机已断开，若网页仍显示配对，请在网页端解除"
            return await self.status()

    async def _poll(self, item):
        delay = 2
        check_idle = True
        try:
            async with httpx.AsyncClient(timeout=30, trust_env=False, follow_redirects=False) as client:
                while True:
                    try:
                        ready = "gemini" in item.enabled and await _connected(check_idle=check_idle)
                        check_idle = False
                        codex = "codex" in item.enabled and linked_codex.connected()
                        busy = sum(len(x.jobs) for x in self.bindings.values())
                        capacity = max(0, gem.slots.limit - max(gem.slots.running, busy)) if ready or codex else 0
                        job = await _post(client, "poll", {"connected": ready, "codex_connected": codex,
                                                            "capacity": capacity}, item.token)
                        item.online, item.detail, delay = True, "", 2
                        if capacity and job.get("id"):
                            path, body = job.get("path"), job.get("body")
                            model = body.get("model") if isinstance(body, dict) else None
                            provider = personal_gemini.MODELS.get((path, model)) if isinstance(path, str) and isinstance(model, str) else None
                            task = asyncio.create_task(self._execute(client, item, job, provider))
                            item.jobs[task] = provider
                            task.add_done_callback(item.jobs.pop)
                    except (httpx.HTTPError, ValueError, LinkError):
                        item.online, item.detail = False, "网站连接中断，正在重连"
                        await asyncio.sleep(delay)
                        delay = min(30, delay * 2)
        except PermissionError:
            async with self.lock:
                if self.bindings.get(item.account) is item:
                    del self.bindings[item.account]
                    self.detail = f"{item.account} 已在网页端解除配对"
                    await self._save()
        finally:
            for task in item.jobs:
                task.cancel()
            await asyncio.gather(*item.jobs, return_exceptions=True)

    async def _execute(self, client, item, job, provider):
        job_id, path, body = job["id"], job.get("path"), job.get("body")
        if not isinstance(job_id, str) or len(job_id) > 128:
            return

        async def send(**fields):
            try:
                await _post(client, "result", {"id": job_id, **fields}, item.token)
            except (httpx.HTTPError, ValueError, LinkError):
                # 只补发错误通知，绝不重新提交模型。
                if "data" in fields:
                    await send(error="本机生成已完成，但结果回传失败。未自动重发。")
            except PermissionError:
                return

        preview = None
        last = 0.0

        def stream(text):
            nonlocal preview, last
            now = time.monotonic()
            if (preview is None or preview.done()) and now - last >= 0.6:
                preview = asyncio.create_task(send(preview=text))
                last = now

        if provider not in item.enabled or body.get("preview") or body.get("tools"):
            await send(error="本机未授权该任务，请在桌面版核对已连接的账号和模型。")
            return
        try:
            request = personal_gemini.request_body(path, body)
            generate = linked_codex.generate if provider == "codex" else gem.generate
            output = await generate(path, request, on_preview=stream if job.get("preview") and path == "/chat/completions" else None)
            if path == "/chat/completions":
                data = {"choices": [{"message": {"content": output["choices"][0]["message"]["content"]}}]}
            else:
                data = {"data": [{"b64_json": output["data"][0]["b64_json"]}]}
        except asyncio.CancelledError:
            if provider not in item.enabled and not client.is_closed:
                await send(error="本机已取消该模型授权，请检查桌面版设置。")
            raise
        except (ArkError, KeyError, TypeError, IndexError):
            await send(error="本机生成失败，请在桌面版检查登录状态和账号额度。未自动重发。")
        else:
            await send(data=data)
        finally:
            if preview:
                preview.cancel()
                await asyncio.gather(preview, return_exceptions=True)


device = DesktopLink()
start = device.start
stop = device.stop
