"""云平台适配（打磨 8）：ComfyUI 跑在云机上时，统一用这几个函数查实例、开机、关机、取 ComfyUI 地址。

目前只有晨羽智云（provider = "chenyu"，实现在 chenyu_cloud.py）。要加一家：
  1. 新建 services/<家>_cloud.py，写好它的 HTTP 调用；
  2. 在这里写一个类，实现 CloudProvider 的方法，并加进 PROVIDERS；
  3. 前端 CloudAccountBar 的 PROVIDERS 列表加一行（名字 + Key 提示）。
数据库不用改：ComfyInstance.cloud_provider / cloud_instance_id 和 cloud_account_keys 表都是通用的。
手填地址的机器（任何平台）不受影响：没有 provider 的机器照常出片，只是不能在这里开关机。

对外的数据一律走 safe_view / list_view：不含密码、token、SSH 这类字段。
"""

from __future__ import annotations

from app.services import chenyu_cloud


class CloudError(Exception):
    """已经翻成中文、可以直接给用户看的错误。kind: key / not_found / network / platform / config"""

    def __init__(self, message: str, *, kind: str = "platform") -> None:
        super().__init__(message)
        self.message = message
        self.kind = kind


class CloudProvider:
    key = ""
    label = ""
    key_hint = ""

    def matches_url(self, url: str) -> bool:  # 地址是不是这家的
        raise NotImplementedError

    def derive_instance_id(self, url: str) -> str | None:  # 能从地址推出实例 id 就推
        return None

    def encrypt_key(self, raw: str) -> str:
        return chenyu_cloud.encrypt_key(raw)

    def decrypt_key(self, token: str | None) -> str:
        try:
            return chenyu_cloud.decrypt_key(token)
        except chenyu_cloud.ChenyuError as exc:
            raise CloudError(exc.message, kind=exc.kind) from exc

    async def list_instances(self, api_key: str) -> list[dict]:  # 原始数据，只在服务端用
        raise NotImplementedError

    def instance_id(self, item: dict) -> str:
        raise NotImplementedError

    def match(self, items: list[dict], instance_id: str | None, base_url: str) -> dict | None:
        raise NotImplementedError

    def safe_view(self, item: dict) -> dict:  # 状态卡片用
        raise NotImplementedError

    def comfy_url(self, item: dict) -> str | None:  # 平台明确标成 ComfyUI / WebUI 的地址
        return None

    def http_entries(self, item: dict) -> list[dict]:  # 所有网页地址 [{title, url}]
        return []

    def is_stopping(self, view: dict) -> bool:  # 正在关机（这时不能开机）
        return False

    async def startup(self, api_key: str, item: dict) -> None:
        raise NotImplementedError

    async def shutdown(self, api_key: str, item: dict) -> None:
        raise NotImplementedError

    # ---- 多开云机（打磨 9）：不支持的平台默认报错
    async def list_images(self, api_key: str) -> list[dict]:
        raise CloudError(f"{self.label}暂不支持在这里新建云机", kind="config")

    def image_view(self, item: dict) -> dict:
        raise NotImplementedError

    async def list_gpus(self, api_key: str) -> list[dict]:
        raise CloudError(f"{self.label}暂不支持在这里新建云机", kind="config")

    def gpu_view(self, item: dict) -> dict:
        raise NotImplementedError

    async def create_instance(self, api_key: str, image_id: str, gpu_id: str) -> dict:
        raise CloudError(f"{self.label}暂不支持在这里新建云机", kind="config")

    async def set_idle_close(self, api_key: str, instance_id: str, minutes: int = 30) -> None:
        raise CloudError(f"{self.label}暂不支持设空闲关机", kind="config")

    def list_view(self, item: dict) -> dict:
        """「从云平台添加」列表里的一项：只有安全字段。"""
        view = self.safe_view(item)
        picked = self.comfy_url(item)
        entries = [] if picked else self.http_entries(item)
        if picked:
            note = ""
        elif entries:
            note = "没找到标成 WebUI / ComfyUI 的地址，从下面选一个 ComfyUI 的网页地址"
        else:
            note = "这台没有网页服务，不能当 ComfyUI 用（创建云机时要选带 ComfyUI 的镜像）"
        gpu = view.get("gpu_name") or ""
        if gpu and (view.get("gpu_nums") or 0) > 1:
            gpu = f"{gpu} × {view['gpu_nums']}"
        return {
            "instance_id": self.instance_id(item),
            "title": view.get("title") or "",
            "gpu": gpu,
            "status_code": view.get("status_code"),
            "status_text": view.get("status_text") or "",
            "running": bool(view.get("running")),
            "stopped": bool(view.get("stopped")),
            "comfy_url": picked or "",
            "http_urls": entries,
            "usable": bool(picked or entries),
            "note": note,
        }


class ChenyuProvider(CloudProvider):
    key = "chenyu"
    label = "晨羽智云"
    key_hint = "控制台 → API Key 页面创建"
    STATUS_RUNNING = chenyu_cloud.STATUS_RUNNING
    STATUS_STOPPING = chenyu_cloud.STATUS_STOPPING
    STATUS_STOPPED = chenyu_cloud.STATUS_STOPPED

    def matches_url(self, url: str) -> bool:
        return chenyu_cloud.is_chenyu_url(url)

    def derive_instance_id(self, url: str) -> str | None:
        return chenyu_cloud.derive_uuid(url)

    def is_stopping(self, view: dict) -> bool:
        return view.get("status_code") == chenyu_cloud.STATUS_STOPPING

    async def list_instances(self, api_key: str) -> list[dict]:
        try:
            return await chenyu_cloud.list_instances(api_key)
        except chenyu_cloud.ChenyuError as exc:
            raise CloudError(exc.message, kind=exc.kind) from exc

    def instance_id(self, item: dict) -> str:
        return str(item.get("instance_uuid") or "").lower()

    def match(self, items: list[dict], instance_id: str | None, base_url: str) -> dict | None:
        if instance_id:
            for item in items:
                if self.instance_id(item) == instance_id.lower():
                    return item
        return chenyu_cloud.match_instance(items, base_url)

    def safe_view(self, item: dict) -> dict:
        return chenyu_cloud.safe_view(item)

    def comfy_url(self, item: dict) -> str | None:
        return chenyu_cloud.comfy_url(item)

    def http_entries(self, item: dict) -> list[dict]:
        return chenyu_cloud.http_entries(item)

    async def startup(self, api_key: str, item: dict) -> None:
        try:
            await chenyu_cloud.startup(api_key, item)
        except chenyu_cloud.ChenyuError as exc:
            raise CloudError(exc.message, kind=exc.kind) from exc

    async def shutdown(self, api_key: str, item: dict) -> None:
        try:
            await chenyu_cloud.shutdown(api_key, self.instance_id(item))
        except chenyu_cloud.ChenyuError as exc:
            raise CloudError(exc.message, kind=exc.kind) from exc

    # ---- 多开云机（打磨 9）
    async def list_images(self, api_key: str) -> list[dict]:
        try:
            return await chenyu_cloud.list_private_images(api_key)
        except chenyu_cloud.ChenyuError as exc:
            raise CloudError(exc.message, kind=exc.kind) from exc

    def image_view(self, item: dict) -> dict:
        return chenyu_cloud.image_view(item)

    async def list_gpus(self, api_key: str) -> list[dict]:
        try:
            return await chenyu_cloud.list_gpus(api_key)
        except chenyu_cloud.ChenyuError as exc:
            raise CloudError(exc.message, kind=exc.kind) from exc

    def gpu_view(self, item: dict) -> dict:
        return chenyu_cloud.gpu_view(item)

    async def create_instance(self, api_key: str, image_id: str, gpu_id: str) -> dict:
        """新建一台（会计费，1 张卡）。只回安全字段。"""
        try:
            data = await chenyu_cloud.create_by_image(api_key, image_id, gpu_id, 1)
        except chenyu_cloud.ChenyuError as exc:
            raise CloudError(exc.message, kind=exc.kind) from exc
        view = chenyu_cloud.safe_view(data)
        view["instance_uuid"] = view["instance_uuid"].lower()
        return view

    async def set_idle_close(self, api_key: str, instance_id: str, minutes: int = 30) -> None:
        try:
            await chenyu_cloud.set_idle_close(api_key, instance_id, minutes)
        except chenyu_cloud.ChenyuError as exc:
            raise CloudError(exc.message, kind=exc.kind) from exc


PROVIDERS: dict[str, CloudProvider] = {p.key: p for p in (ChenyuProvider(),)}


def get_provider(name: str | None) -> CloudProvider | None:
    return PROVIDERS.get((name or "").strip().lower())


def provider_for_url(url: str) -> CloudProvider | None:
    for provider in PROVIDERS.values():
        if provider.matches_url(url):
            return provider
    return None

