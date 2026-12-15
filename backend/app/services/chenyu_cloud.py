"""晨羽智云云机：查真实状态、开机、关机（11-25 打磨 7）。

- 只在 ComfyUI 实例地址是 *.chenyu.cn 时用；每个实例单独存一个晨羽智云 API Key（加密，见 encrypt_key）。
- instance/list 返回的 server_map / server_url 里带 SSH 密码、Jupyter token：这里只在内存里拿 url 做匹配，
  对外一律走 safe_view()，只给状态、显卡、计费方式这类安全字段。Key 和这些敏感值都不打日志。
- 报错统一翻成中文（ChenyuError.message），平台 code≠0 时带上平台的 msg。
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import logging
import os
import re
from typing import Any
from urllib.parse import urlparse

import httpx

logger = logging.getLogger(__name__)

BASE_URL = "https://www.chenyu.cn/api/open/v2"
TIMEOUT_SECONDS = 15.0

STATUS_RUNNING = 2
STATUS_STOPPING = 21
STATUS_STOPPED = 22
STATUS_TEXT: dict[int, str] = {
    STATUS_RUNNING: "运行中",
    STATUS_STOPPING: "关机中",
    STATUS_STOPPED: "已关机",
}

_HEX32 = re.compile(r"^[0-9a-f]{32}$")


class ChenyuError(Exception):
    """已经翻成中文、可以直接给用户看的错误。"""

    def __init__(self, message: str, *, kind: str = "platform") -> None:
        super().__init__(message)
        self.message = message
        self.kind = kind  # key / not_found / network / platform / config


# ------------------------------------------------------------------ 地址 → 实例 uuid


def _hostname(url: str) -> str:
    raw = (url or "").strip()
    if not raw:
        return ""
    if "://" not in raw:
        raw = "https://" + raw
    try:
        return (urlparse(raw).hostname or "").lower()
    except ValueError:
        return ""


def is_chenyu_url(url: str) -> bool:
    host = _hostname(url)
    return host == "chenyu.cn" or host.endswith(".chenyu.cn")


def derive_uuid(url: str) -> str | None:
    """主机名第一段 = 32 位实例 uuid + 2 位端口后缀（gz14 / gz15 这段会变，不参与）。推不出返回 None。"""
    if not is_chenyu_url(url):
        return None
    first = _hostname(url).split(".", 1)[0]
    if len(first) == 34 and _HEX32.match(first[:32]) and first[32:].isdigit():
        return first[:32]
    if _HEX32.match(first):
        return first
    return None


def status_text(code: Any) -> str:
    try:
        num = int(code)
    except (TypeError, ValueError):
        return "状态未知"
    return STATUS_TEXT.get(num, f"状态码 {num}")


# ------------------------------------------------------------------ Key 加密


def _keys() -> tuple[bytes, bytes]:
    from app.config import get_settings

    secret = (get_settings().secret_key or "").encode("utf-8")
    enc = hashlib.sha256(b"shotfilm-chenyu-enc|" + secret).digest()
    mac = hashlib.sha256(b"shotfilm-chenyu-mac|" + secret).digest()
    return enc, mac


def _stream(enc_key: bytes, nonce: bytes, length: int) -> bytes:
    out = bytearray()
    counter = 0
    while len(out) < length:
        out += hmac.new(enc_key, nonce + counter.to_bytes(4, "big"), hashlib.sha256).digest()
        counter += 1
    return bytes(out[:length])


def encrypt_key(raw: str) -> str:
    """用服务端 secret_key 派生的密钥加密（HMAC-SHA256 流加密 + 校验码），只用标准库。"""
    data = (raw or "").strip().encode("utf-8")
    enc_key, mac_key = _keys()
    nonce = os.urandom(16)
    cipher = bytes(a ^ b for a, b in zip(data, _stream(enc_key, nonce, len(data))))
    tag = hmac.new(mac_key, nonce + cipher, hashlib.sha256).digest()[:16]
    return "cy1:" + base64.urlsafe_b64encode(nonce + cipher + tag).decode("ascii")


def decrypt_key(token: str | None) -> str:
    if not token:
        return ""
    if not token.startswith("cy1:"):
        raise ChenyuError("保存的晨羽智云 API Key 读不出来，请重新填写", kind="config")
    try:
        blob = base64.urlsafe_b64decode(token[4:].encode("ascii"))
    except (ValueError, TypeError) as exc:
        raise ChenyuError("保存的晨羽智云 API Key 读不出来，请重新填写", kind="config") from exc
    if len(blob) < 32:
        raise ChenyuError("保存的晨羽智云 API Key 读不出来，请重新填写", kind="config")
    nonce, cipher, tag = blob[:16], blob[16:-16], blob[-16:]
    enc_key, mac_key = _keys()
    expect = hmac.new(mac_key, nonce + cipher, hashlib.sha256).digest()[:16]
    if not hmac.compare_digest(tag, expect):
        # 服务端 secret_key 换过就会走到这里
        raise ChenyuError("保存的晨羽智云 API Key 读不出来（服务端密钥变过），请重新填写", kind="config")
    return bytes(a ^ b for a, b in zip(cipher, _stream(enc_key, nonce, len(cipher)))).decode("utf-8")


# ------------------------------------------------------------------ HTTP


_KEY_HINT = re.compile(r"登录|未授权|授权|token|api.?key|密钥|鉴权|认证|unauthori", re.IGNORECASE)


# 打磨 12：查询类（GET）遇到网络慢 / 一时连不上，自动再试一次；开机 / 关机 / 新建这类 POST 绝不重试，免得重复操作。
RETRY_DELAY_SECONDS = 1.0


async def _call(method: str, path: str, api_key: str, body: dict | None = None) -> Any:
    attempts = 2 if method.upper() == "GET" else 1
    for attempt in range(1, attempts + 1):
        try:
            return await _call_once(method, path, api_key, body)
        except ChenyuError as exc:
            if exc.kind != "network" or attempt >= attempts:
                raise
            logger.info("晨羽智云 %s %s 网络慢（%s），%.1f 秒后自动重试一次", method, path, exc.message, RETRY_DELAY_SECONDS)
            await asyncio.sleep(RETRY_DELAY_SECONDS)
    raise ChenyuError("晨羽智云接口超时，稍后再试", kind="network")  # 走不到，给类型检查看的


async def _call_once(method: str, path: str, api_key: str, body: dict | None = None) -> Any:
    if not (api_key or "").strip():
        raise ChenyuError("还没填晨羽智云 API Key", kind="key")
    headers = {"Authorization": f"Bearer {api_key.strip()}"}
    try:
        async with httpx.AsyncClient(timeout=TIMEOUT_SECONDS) as client:
            resp = await client.request(method, BASE_URL + path, headers=headers, json=body)
    except httpx.TimeoutException as exc:
        raise ChenyuError("晨羽智云接口超时，稍后再试", kind="network") from exc
    except httpx.HTTPError as exc:
        raise ChenyuError("连不上晨羽智云（网络不通或平台维护中），稍后再试", kind="network") from exc
    if resp.status_code in (401, 403):
        raise ChenyuError("晨羽智云 API Key 不对或已失效，请重新填写", kind="key")
    if resp.status_code >= 400:
        # 打磨 8：把平台原话记进后端日志，方便查开机失败原因（Key 在请求头里，不会进这里）
        logger.warning(
            "晨羽智云 %s %s 失败：HTTP %s %s", method, path, resp.status_code, _redact((resp.text or "")[:300])
        )
        raise ChenyuError(f"晨羽智云接口出错（HTTP {resp.status_code}），稍后再试", kind="platform")
    try:
        payload = resp.json()
    except ValueError as exc:
        raise ChenyuError("晨羽智云返回的内容看不懂，稍后再试", kind="platform") from exc
    if not isinstance(payload, dict):
        raise ChenyuError("晨羽智云返回的内容看不懂，稍后再试", kind="platform")
    code = payload.get("code")
    if code != 0:
        msg = _redact(str(payload.get("msg") or "").strip()[:200])
        logger.warning("晨羽智云 %s %s 失败：code=%s msg=%s", method, path, code, msg or "（平台没给说明）")
        if code == 2 or (msg and _KEY_HINT.search(msg)):
            raise ChenyuError(
                f"晨羽智云 API Key 不对或已失效（平台返回：{msg or '未登录'}）", kind="key"
            )
        # 给用户看的只留一句人话；平台原话和 code 上面已经记进后端日志
        if msg and _NO_MONEY.search(msg):
            raise ChenyuError("晨羽智云余额不够，去晨羽智云充值后再试", kind="balance")
        if msg and _NO_STOCK.search(msg):
            gpu = _gpu_in(msg)
            raise ChenyuError(f"{gpu or '这款显卡'}现在没货，等几分钟再试", kind="no_stock")
        raise ChenyuError(f"晨羽智云没办成：{msg}" if msg else "晨羽智云没办成，稍后再试", kind="platform")
    return payload.get("data")


_GPU_NAME = re.compile(r"((?:NVIDIA\s+)?(?:GeForce\s+)?(?:RTX|GTX|A|H|L|V)\s?\d{2,4}\w*)", re.IGNORECASE)


def _gpu_in(msg: str) -> str:
    """从平台原话里认出显卡型号（「当前 NVIDIA GeForce RTX 5090 可用数量不足」→「RTX 5090」）。"""
    hit = _GPU_NAME.search(msg or "")
    if not hit:
        return ""
    name = re.sub(r"^(NVIDIA\s+)?(GeForce\s+)?", "", hit.group(1), flags=re.IGNORECASE).strip()
    return name


_SECRETISH = re.compile(r"(token|password|passwd|pwd|secret|key)=([^&\s]+)", re.IGNORECASE)


def _redact(text: str) -> str:
    """日志里万一出现 token=xxx / password=xxx 这类，抹掉值。"""
    return _SECRETISH.sub(lambda m: f"{m.group(1)}=***", text or "")


def _urls(item: dict) -> list[str]:
    urls: list[str] = []
    for field in ("server_map", "server_url"):
        value = item.get(field)
        if isinstance(value, dict):
            value = list(value.values())
        if not isinstance(value, list):
            continue
        for entry in value:
            if isinstance(entry, str):
                urls.append(entry)
            elif isinstance(entry, dict) and isinstance(entry.get("url"), str):
                urls.append(entry["url"])
    return urls


# 打磨 12：同一个 Key 同时有好几个「查列表」（打开设置时每张云机卡片 + 账号那一行各查一次）时只真正发一次，
# 大家等同一个结果。只合并「正在进行中」的请求，不做缓存：前后两次查询照样各查各的，状态不会变旧。
_LIST_INFLIGHT: dict[str, asyncio.Future] = {}


def _list_key(api_key: str) -> str:
    return hashlib.sha256(b"shotfilm-chenyu-list|" + (api_key or "").strip().encode("utf-8")).hexdigest()[:24]


async def _list_instances_once(api_key: str) -> list[dict]:
    data = await _call("GET", "/instance/list", api_key)
    items = data.get("instance_list") if isinstance(data, dict) else None
    return [item for item in (items or []) if isinstance(item, dict)]


async def list_instances(api_key: str) -> list[dict]:
    """原始列表，只在服务端内部用（里面有敏感字段，别直接返回）。"""
    loop = asyncio.get_running_loop()
    kid = _list_key(api_key)
    running = _LIST_INFLIGHT.get(kid)
    if running is not None and not running.done() and running.get_loop() is loop:
        return list(await asyncio.shield(running))
    fut: asyncio.Future = loop.create_future()
    fut.add_done_callback(lambda f: f.cancelled() or f.exception())  # 没人等时也别报「异常没取」
    _LIST_INFLIGHT[kid] = fut
    try:
        items = await _list_instances_once(api_key)
    except asyncio.CancelledError:
        fut.cancel()
        raise
    except BaseException as exc:  # noqa: BLE001 - 原样交给一起等的请求
        fut.set_exception(exc)
        raise
    else:
        fut.set_result(items)
        return list(items)
    finally:
        if _LIST_INFLIGHT.get(kid) is fut:
            del _LIST_INFLIGHT[kid]


def match_instance(items: list[dict], base_url: str) -> dict | None:
    uuid = derive_uuid(base_url)
    if uuid:
        for item in items:
            if str(item.get("instance_uuid") or "").lower() == uuid:
                return item
    host = _hostname(base_url)
    if host:
        for item in items:
            if any(_hostname(u) == host for u in _urls(item)):
                return item
    return None


async def find_instance(api_key: str, base_url: str) -> dict:
    item = match_instance(await list_instances(api_key), base_url)
    if item is None:
        raise ChenyuError(
            "在这个 API Key 名下没找到这台云机：确认 Key 是同一个晨羽智云账号的，或者云机地址填对了",
            kind="not_found",
        )
    return item


def _int(value: Any) -> int | None:
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def safe_view(item: dict) -> dict:
    """只挑安全字段（不含 server_map / server_url 里的密码、token）。"""
    code = _int(item.get("status"))
    regular = item.get("shutdown_regular")
    shutdown_regular = None
    if isinstance(regular, dict):
        shutdown_regular = {
            k: regular.get(k) for k in ("enable", "shutdown_time") if k in regular
        }
    return {
        "instance_uuid": str(item.get("instance_uuid") or ""),
        "status_code": code,
        "status_text": status_text(code),
        "running": code == STATUS_RUNNING,
        "stopped": code == STATUS_STOPPED,
        "title": str(item.get("title") or ""),
        "gpu_name": str(item.get("gpu_name") or ""),
        "gpu_nums": _int(item.get("gpu_nums")),
        "charging_type": _int(item.get("charging_type")),
        "start_time": _int(item.get("start_time")),
        "end_time": _int(item.get("end_time")),
        "shutdown_regular": shutdown_regular,
    }


def startup_body(item: dict) -> dict[str, Any]:
    """开机请求体（打磨 8 核对官方文档后改）：

    文档里 gpu_uuid / gpu_nums 都是可选的，「默认使用创建时的 gpu 型号 / 数量」，官方 curl 示例只带 instance_uuid。
    以前把列表里的 gpu_uuid / gpu_nums 原样带上，万一列表里那个 gpu_uuid 不是开机要的「型号 id」（或那个型号暂时没货），
    平台就会回 code≠0。现在只带 instance_uuid，让平台按创建时的配置开机。
    """
    return {"instance_uuid": str(item.get("instance_uuid") or "")}


async def startup(api_key: str, item: dict) -> None:
    """开机（会开始计费）。"""
    try:
        await _call("POST", "/instance/startup", api_key, startup_body(item))
    except ChenyuError as exc:
        if exc.kind == "platform":
            raise ChenyuError(f"开机没成功：{exc.message}", kind=exc.kind) from exc
        raise


async def shutdown(api_key: str, instance_uuid: str) -> None:
    await _call("POST", "/instance/shutdown", api_key, {"instance_uuid": instance_uuid})


# ------------------------------------------------------------------ ComfyUI 地址（打磨 8）

_COMFY_TITLES = ("webui", "comfyui", "comfy ui", "comfy")
_SKIP_TITLES = re.compile(r"ssh|jupyter|terminal|终端|vnc|ftp", re.IGNORECASE)


def _clean_http(url: Any) -> str:
    """只要 http(s) 地址，并去掉 ? 和 # 后面的部分（Jupyter 的 token 就在那里）。"""
    if not isinstance(url, str):
        return ""
    raw = url.strip()
    if not re.match(r"^https?://", raw, re.IGNORECASE):
        return ""
    raw = raw.split("#", 1)[0].split("?", 1)[0]
    return raw.rstrip("/")


def http_entries(item: dict) -> list[dict]:
    """这台云机对外的网页地址，只给 {title, url}；SSH / Jupyter 这类不给，url 里的参数也去掉。"""
    out: list[dict] = []
    seen: set[str] = set()
    for field in ("server_map", "server_url"):
        value = item.get(field)
        if isinstance(value, dict):
            value = [
                {**v, "title": v.get("title") or k} if isinstance(v, dict) else {"title": k, "url": v}
                for k, v in value.items()
            ]
        if not isinstance(value, list):
            continue
        for entry in value:
            if not isinstance(entry, dict):
                continue
            title = str(entry.get("title") or entry.get("name") or "").strip()[:64]
            if _SKIP_TITLES.search(title):
                continue
            url = _clean_http(entry.get("url"))
            if not url or url in seen:
                continue
            seen.add(url)
            out.append({"title": title, "url": url})
    return out


def comfy_url(item: dict) -> str | None:
    """ComfyUI 地址：server_map 里 title 是 WebUI / ComfyUI 的那个 http 地址；没有返回 None。"""
    entries = http_entries(item)
    for want in _COMFY_TITLES:
        for entry in entries:
            if entry["title"].lower() == want:
                return entry["url"]
    return None


# ------------------------------------------------------------------ 多开云机（打磨 9）：镜像、显卡价格、新建、空闲关机
# 接口路径按官方 OpenAPI（cpn-ai.openapi.json）：个人镜像是 /image/private/list（文档页地址写的是 private-list）。
# 新建会计费：只在用户确认后由 api/comfyui.py 调；测试全部 mock，绝不调真实接口。

IMAGE_READY = 2  # save_image_status：1 上传中 / 2 上传成功 / 3 上传失败
IMAGE_STATUS_TEXT = {1: "还在保存中", 2: "可用", 3: "保存失败"}
IDLE_MINUTES_ALLOWED = (0, 10, 30, 60, 120)
MAX_CREATE = 3

_NO_STOCK = re.compile(r"库存|无可用|没有可用|可用数量不足|数量不足|资源不足|售罄|已售完|暂无|不足.*(gpu|显卡|卡)|(gpu|显卡).*不足|no.*(stock|available)", re.IGNORECASE)
_NO_MONEY = re.compile(r"余额|欠费|充值|balance|insufficient.{0,12}(fund|credit)", re.IGNORECASE)


def _num(value: Any) -> float | None:
    try:
        num = float(value)
    except (TypeError, ValueError):
        return None
    return num if num == num else None  # 去掉 NaN


def _list_field(data: Any, field: str) -> list[dict]:
    items = data.get(field) if isinstance(data, dict) else None
    if isinstance(items, dict):  # 文档里 gpu_list 标成 object，实际可能是数组，两种都接
        items = list(items.values()) if all(isinstance(v, dict) for v in items.values()) else [items]
    return [item for item in (items or []) if isinstance(item, dict)]


async def list_private_images(api_key: str) -> list[dict]:
    data = await _call("GET", "/image/private/list", api_key)
    return _list_field(data, "image_list")


def image_view(item: dict) -> dict:
    """个人镜像：只给名字、说明、大小、能不能用。"""
    code = _int(item.get("save_image_status"))
    return {
        "image_id": str(item.get("uuid") or item.get("image_uuid") or ""),
        "title": str(item.get("title") or "")[:128],
        "remark": str(item.get("remark") or "")[:200],
        "size_gb": _num(item.get("size")),
        "create_time": _int(item.get("create_time")),
        "ready": code == IMAGE_READY,
        "status_text": IMAGE_STATUS_TEXT.get(code, f"状态码 {code}" if code is not None else "状态未知"),
    }


async def list_gpus(api_key: str) -> list[dict]:
    data = await _call("GET", "/gpu/list", api_key)
    return _list_field(data, "gpu_list")


def gpu_view(item: dict) -> dict:
    """显卡型号 + 每小时单价（元）。"""
    price = item.get("price")
    hour = _num(price.get("hour")) if isinstance(price, dict) else _num(price)
    return {
        "gpu_id": str(item.get("gpu_uuid") or ""),
        "gpu_name": str(item.get("gpu_name") or "")[:64],
        "status": _int(item.get("status")),
        "price_hour": hour,
    }


def quote(price_hour: float | None, count: int) -> dict:
    """价格合计：每台每小时 × 台数（四舍五入到分）。单价拿不到就都给 None。"""
    if price_hour is None:
        return {"per_hour": None, "total_per_hour": None, "count": count}
    return {"per_hour": round(price_hour, 2), "total_per_hour": round(price_hour * count, 2), "count": count}


def friendly_create_error(exc: ChenyuError) -> ChenyuError:
    """新建失败翻成一句人话、说清怎么办（平台原话已在 _call 里记进后端日志）。"""
    if exc.kind != "platform":
        return exc
    msg = exc.message
    if _NO_MONEY.search(msg):
        return ChenyuError("余额不够，去晨羽智云充值后再建", kind="balance")
    if _NO_STOCK.search(msg):
        return ChenyuError("这款显卡现在没货，换一款或稍后再试", kind="no_stock")
    return ChenyuError("新建没成功，稍后再试；一直不行就去晨羽智云控制台看看", kind=exc.kind)


async def create_by_image(api_key: str, image_uuid: str, gpu_uuid: str, gpu_nums: int = 1) -> dict:
    """按镜像新建一台（会计费）。返回平台的 data（里面可能有 server_url，调用方别直接往外给）。"""
    body = {"image_uuid": image_uuid, "gpu_uuid": gpu_uuid, "gpu_nums": int(gpu_nums)}
    try:
        data = await _call("POST", "/instance/create_by_image", api_key, body)
    except ChenyuError as exc:
        raise friendly_create_error(exc) from exc
    if not isinstance(data, dict) or not str(data.get("instance_uuid") or "").strip():
        raise ChenyuError("晨羽智云说建好了，但没给实例编号；去控制台看看有没有多出一台，有的话记得关掉", kind="platform")
    return data


def idle_close_body(instance_uuid: str, minutes: int = 30) -> dict[str, Any]:
    """空闲关机：空闲 30 分钟关机，不销毁；GPU 阈值用平台默认（0），不看显存（100）。"""
    if minutes not in IDLE_MINUTES_ALLOWED:
        raise ChenyuError("空闲关机时间只能是 0 / 10 / 30 / 60 / 120 分钟", kind="config")
    return {
        "instance_uuid": instance_uuid,
        "idle_period_minutes": minutes,
        "destroy": False,
        "idle_gpu_threshold": 0,
        "idle_fb_threshold": 100,
    }


async def set_idle_close(api_key: str, instance_uuid: str, minutes: int = 30) -> None:
    try:
        await _call("POST", "/instance/set_idle_close", api_key, idle_close_body(instance_uuid, minutes))
    except ChenyuError as exc:
        if exc.kind == "platform":
            raise ChenyuError("空闲自动关机没设上，用完记得手动关机", kind=exc.kind) from exc
        raise
