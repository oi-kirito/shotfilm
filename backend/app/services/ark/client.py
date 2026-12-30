"""火山方舟 HTTP 客户端底座。

三个能力共用同一套鉴权与重试：
    文本  POST /chat/completions
    图像  POST /images/generations
    视频  POST /contents/generations/tasks   （异步，返回 task id 后轮询）

鉴权：`Authorization: Bearer <ARK_API_KEY>`

ARK_MOCK=true 时不发网络请求，返回本地 mock 素材，界面可完整跑通。
"""

import asyncio
import json
import logging
from typing import Any
from urllib.parse import urlsplit

import httpx

from app.config import get_settings
from app.services import desktop_gemini, linked_models
from app.services.providers import get_provider_conf

logger = logging.getLogger(__name__)

# 可重试的上游状态码
RETRYABLE_STATUS = {408, 425, 429, 500, 502, 503, 504}
DEFAULT_RETRIES = 3

# 上游明说「请重试」的 400（实测 grsai 中转：openai api error, please try again）：是对面临时抽风，
# 不是我们参数错了 —— 自动再发 1 次（用户 11-24）。参数 / 审核 / 超长这类 400 仍然不重试。
_TRANSIENT_400_HINTS = (
    "please try again", "try again later", "please retry", "temporarily unavailable",
    # 11-25（打磨6）：补上 temporarily / overloaded / 不带「请」的「稍后再试」
    "temporarily", "overloaded", "请重试", "请稍后再试", "稍后再试", "稍后重试",
)
_REAL_400_HINTS = (
    "invalid", "unsupported", "not supported", "content_policy", "content policy", "moderation",
    "safety", "context length", "context_length", "too long", "maximum", "max_tokens", "违规", "审核",
    # 余额 / 额度不足：再发也一样，不重试（打磨6）
    "insufficient", "balance", "quota", "余额", "额度", "欠费", "参数",
)


def transient_client_error(status_code: int, text: str) -> bool:
    """这个 400 是不是上游临时性错误（值得再发一次）。"""
    if int(status_code or 0) != 400:
        return False
    lower = (text or "").lower()
    if any(word in lower for word in _REAL_400_HINTS):
        return False
    return any(word in lower for word in _TRANSIENT_400_HINTS)


def _stream_error_chunk(exc) -> bool:
    """文本流 HTTP 200、但中途某个数据块带 error（上游中途报错，没有状态码）。

    打磨6：这种报错里写着 please try again 时，和「请重试」类 400 一样再发 1 次。
    """
    raw = (getattr(exc, "raw", "") or "").lstrip()
    return not getattr(exc, "status_code", 0) and raw.startswith("{") and '"error"' in raw


def _retry_after_seconds(resp) -> float | None:
    """上游 Retry-After 里的秒数（只认数字形式；HTTP-date 形式返回 None）。"""
    try:
        sec = float((resp.headers.get("Retry-After") or "").strip())
    except (TypeError, ValueError):
        return None
    return sec if sec > 0 else None


# 文本流式请求（写稿、拆镜）在请求层的重试：这些状态码 / 网络错误再发一次多半就好，
# 而任务层整步重跑要多等 10–90 秒（_episode_step_retry），所以先在这里退避重发。
STREAM_RETRY_STATUS = {429, 500, 502, 503, 504, 524}
STREAM_RETRIES = 2


def stream_retry_wait(exc: Exception, attempt: int) -> float | None:
    """文本流第 attempt 次（从 0 起）失败后等多少秒再发；不该重试返回 None。

    400（除上游明说「请重试」的那种，另行处理）、401、403、404、审核、输出被截断（length）都不重试：
    重发也一样，只会白烧 token。
    """
    status = int(getattr(exc, "status_code", 0) or 0)
    if status == 429:
        return 5.0 * 3 ** attempt
    if status in STREAM_RETRY_STATUS:
        return 3.0 * 3 ** attempt
    if status == 0 and getattr(exc, "transient", False):
        return 3.0 * 3 ** attempt
    return None


async def _retry_sleep(sec: float) -> None:
    """重试前等待（单独一层，测试里可以替换掉，不用真等）。"""
    await asyncio.sleep(sec)


def _stream_transport_message(exc: Exception) -> str:
    """文本流网络层出错的中文说明（以前是「接收上游文本流失败：」后面跟英文或空白）。"""
    name = type(exc).__name__
    if isinstance(exc, httpx.TimeoutException):
        return f"等模型服务返回文字超时（{name}），已自动重试；一直超时请稍后再试或换一个文本模型"
    return (
        f"和模型服务的连接中断（{name}），已自动重试；"
        "一直失败请检查网络、代理和「设置 → 模型服务」里的地址"
    )


def resolve_mock(settings: Any, active: dict[str, Any]) -> bool:
    """这条渠道到底走演示还是真打上游。

    加这一层的原因：`ARK_MOCK=true` 是全局开关，它会把界面上配好的渠道**整个吞掉** ——
    渠道、地址、Key 全填对了，生成出来的还是演示素材，用户只会得出「配置完没生效」。
    所以让渠道自己表态：
        off  → 真实上游（哪怕全局 ARK_MOCK=true）
        on   → 强制演示素材
        auto → 跟随 .env 的 ARK_MOCK（默认，跟加这层之前的行为一致）
    """
    mode = (active.get("mock_mode") or "auto") if active else "auto"
    if mode == "off":
        return False
    if mode == "on":
        return True
    return settings.ark_mock


class ArkError(RuntimeError):
    """上游返回的业务错误，message 已整理成可展示给用户的中文短句。"""

    def __init__(self, message: str, *, status_code: int = 0, raw: str = "", transient: bool = False) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.raw = raw
        # 网络断开 / 读超时 / 网关提前断流这类「再发一次多半就好」的错误（没有 HTTP 状态码可判）。
        # 11-25：文本流式请求据此在请求层退避重试，不用等任务层整步重跑。
        self.transient = transient


def _error_detail(text: str) -> str:
    """上游回包里真正的错误说明：OpenAI / new-api 风格是 {"error": {"message": ...}}。

    以前直接把整段 JSON 截 300 字塞进提示，界面上只剩半截括号，用户看不出原因。
    """
    raw = (text or "").strip()
    if not raw:
        return ""
    try:
        import json

        data = json.loads(raw)
    except ValueError:
        return raw[:200]
    if isinstance(data, dict):
        err = data.get("error")
        if isinstance(err, dict):
            return str(err.get("message") or err.get("code") or "").strip()[:200]
        if isinstance(err, str):
            return err.strip()[:200]
        if isinstance(data.get("detail"), str):
            return data["detail"].strip()[:200]
        return str(data.get("message") or data.get("msg") or "").strip()[:200]
    return raw[:200]


def _quota_message(text: str, detail: str) -> str:
    """余额 / 额度不足：中转站常用 403 返回，单独说清楚，别让人以为是没开通模型。"""
    import re

    raw = text or ""
    lower = raw.lower()
    hit = (
        "insufficient_user_quota" in lower
        or "insufficient_quota" in lower
        or ("quota" in lower and ("insufficient" in lower or "exceeded" in lower))
        or "额度" in raw
        or "余额不足" in raw
    )
    if not hit:
        return ""
    left = re.search(r"剩余额度[:：]\s*([^\s,，]+)", raw)
    need = re.search(r"需要预扣费额度[:：]\s*([^\s,，(（]+)", raw)
    tail = ""
    if left and need:
        tail = f"（剩余 {left.group(1)}，这次需要 {need.group(1)}）"
    elif detail:
        tail = f"（{detail[:80]}）"
    return (
        f"模型服务余额不足{tail}：请到模型服务商充值，"
        "或在「设置 → 模型服务」换一个有余额的渠道后重试"
    )


def _friendly_error(status_code: int, text: str, model: str | None = None) -> str:
    """把上游报错翻成中文短句，不回传堆栈。

    `model` 是这次请求实际用的模型 id —— 404 时带上它，用户才知道该去查哪一个。
    """
    snippet = (text or "")[:300]
    detail = _error_detail(text)
    quota = _quota_message(text, detail)
    if quota:
        return quota
    lower = (text or "").lower()
    if any(
        word in lower
        for word in (
            "excessive system load", "overloaded", "server is busy", "system busy",
            "too many requests", "负载", "繁忙",
        )
    ):
        return "模型服务当前繁忙（上游负载过高），请稍等一两分钟后重试，或在「设置 → 模型服务API」换一个模型"
    if any(
        word in lower
        for word in ("content_policy", "content policy", "safety system", "moderation", "违规", "审核")
    ):
        return "提示词或参考图没有通过上游内容审核，请修改描述后重试"
    if status_code == 400 and ("size" in lower or "resolution" in lower) and (
        "invalid" in lower or "unsupported" in lower or "not supported" in lower
    ):
        return "上游不支持当前尺寸，请换一个画幅或清晰度后重试"
    if status_code == 401 or "invalid_api_key" in lower or "incorrect api key" in lower or "无效的令牌" in (text or ""):
        return "模型服务 API Key 无效或已过期，请到「设置 → 模型服务API」重新填写"
    if status_code == 524:
        return "上游网关等待模型响应超时（524），请稍后重试"
    if status_code == 401:
        return "上游鉴权失败：请检查方舟 API Key 是否有效"
    if status_code == 403:
        # 403 有两种常见原因，混在一起会让人白跑一趟控制台去开权限：
        #   - 欠费（AccountOverdueError）：充钱就行；
        #   - 模型/接口未开通：要去控制台开通。
        if "overdue" in snippet.lower():
            return "上游账号欠费（余额不足），充钱后重试"
        return (
            f"上游拒绝访问：该模型可能未开通或权限不足（{detail[:160]}）"
            if detail
            else "上游拒绝访问：该模型可能未开通或权限不足"
        )
    if status_code == 404:
        # 404 有两种，回包能分开，别混成一句：
        #   - 结构化 JSON（InvalidEndpointOrModel.NotFound）→ 真的是模型/接入点没开通；
        #   - **空 body** → 方舟网关根本没这个路由（打错路径了）。
        # 实测 `/audio/speech` 与 `/audio/随便编` 的回包一模一样都是空 404，
        # 一律说「请检查模型接入点 id」会把「接口不存在」误导成「模型没开通」。
        if "InvalidEndpointOrModel" in snippet or "does not exist" in snippet:
            return (
                f"上游不认这个模型：「{model}」—— 去「账号设置 → 模型 / 渠道」看这一条的接入点 id，或换一条已开通的"
                if model
                else "上游模型不存在：请检查模型接入点 id"
            )
        if not snippet.strip():
            return "上游没有这个接口（404）：请求路径在当前渠道上不存在，不是模型 id 的问题"
        return f"上游 404：{snippet}"
    if status_code == 429:
        return "上游限流：请求过于频繁，请稍后重试"
    if status_code >= 500:
        return f"上游服务异常（{status_code}），请稍后重试"
    if detail:
        return f"模型服务返回错误（{status_code}）：{detail[:160]}"
    return f"模型服务返回错误（{status_code}），请稍后重试"


class ArkClient:
    """一个 provider 一个实例。

    取值顺序：显式参数 → 后台「启用且已配 Key」的渠道 → .env。
    中间那层由 `services.providers` 的缓存提供（同步读，不做 IO）。
    """

    def __init__(
        self,
        *,
        base_url: str | None = None,
        api_key: str | None = None,
        mock: bool | None = None,
        provider_key: str | None = None,
    ) -> None:
        settings = get_settings()
        # 显式传了参数就完全按参数走，不去看后台渠道
        personal = provider_key in linked_models.PROVIDERS
        active = {
            "key": provider_key, "protocol": "openai", "base_url": "shotfilm://personal",
            "api_key": "device-managed", "mock_mode": "off",
        } if personal else (
            None
            if (base_url is not None or api_key is not None)
            else get_provider_conf(provider_key)
        )
        active = active or {}
        self.provider_key: str | None = active.get("key")
        if provider_key == desktop_gemini.KEY and (
            self.provider_key != provider_key or active.get("base_url") != desktop_gemini.BASE
        ):
            raise ArkError("请先在模型服务中登录 Gemini 内置")
        self.protocol: str = active.get("protocol") or "ark"
        resolved_url = base_url or active.get("base_url") or settings.ark_base_url
        resolved_key = api_key if api_key is not None else (active.get("api_key") or settings.ark_api_key)
        self.base_url = (resolved_url or settings.ark_base_url).rstrip("/")
        self.desktop_preview = personal or settings.desktop_mode and (
            (self.provider_key == "codex-local" and self.base_url == f"http://127.0.0.1:{settings.port}/api/v1/codex-image")
            or (self.provider_key == desktop_gemini.KEY and self.base_url == desktop_gemini.BASE)
        )
        # 本机桥接携带专用令牌，检测和生成都直连，避免受系统代理启动顺序影响。
        self._trust_env = not (
            self.base_url.endswith("/codex-image")
            and urlsplit(self.base_url).hostname in {"127.0.0.1", "localhost", "::1"}
        )
        self._api_key = resolved_key or ""
        # 记住「为什么没打上游」—— 界面上的占位文案要说真话。
        # 以前它写死成「未配置方舟 API Key」，Key 明明配了也这么说，等于骗人。
        active_mode = (active.get("mock_mode") or "auto") if active else "auto"
        if mock is None:
            self.mock = resolve_mock(settings, active)
            self.mock_mode = active_mode
            self.mock_source = "channel" if active_mode in ("on", "off") else "global"
        else:
            self.mock = mock
            self.mock_mode = "on" if mock else "off"
            self.mock_source = "explicit"
        self._connect_timeout = settings.ark_timeout_connect
        self._read_timeout = settings.ark_timeout_read

    # ------------------------------------------------------------ 基础

    @property
    def enabled(self) -> bool:
        """有 Key 且未开 mock 才真正打上游。"""
        return bool(self._api_key) and not self.mock

    def offline_reason(self) -> str:
        """为什么这次没打上游。给占位文案用。

        `enabled` 为假有两个完全不同的原因：真没 Key，和 Key 配了但走演示模式。
        以前文案把两者说成同一件事（「未配置方舟 API Key」），配好 Key 的人
        看到只会以为配置丢了。所以这里必须分开说。
        """
        # 渠道选了「真实上游」时，全局 ARK_MOCK 就不再是原因了 —— 这里必须早退，
        # 否则 `describe()` 会在 enabled=true 的响应里也塞一段「被全局压成演示素材」，
        # 前端一旦照着显示就会说谎。
        if self.enabled:
            return ""
        if not self._api_key:
            return "没有可用的 API Key（.env 的 ARK_API_KEY 为空，后台渠道也没配）"
        if self.mock_source == "channel" and self.mock_mode == "on":
            return f"渠道「{self.provider_key}」被设成了演示模式（mock_mode=on）"
        if self.mock_source == "explicit":
            return "调用方显式要求走演示模式"
        return "全局 ARK_MOCK=true 开着（.env 里），所有渠道都被它压成演示素材"

    def offline_fix(self) -> str:
        """怎么改回真实上游。跟原因分开：回复气泡里只讲原因，
        操作步骤留给界面上的提示条，免得每句回复都拖一大段说明。
        """
        if self.enabled:
            return ""
        if not self._api_key:
            return "去「账号设置 → 上游通道」给渠道填上 API Key"
        if self.mock_source == "channel" and self.mock_mode == "on":
            return "把这条渠道的 mock_mode 改成 off 就会打真模型"
        if self.mock_source == "explicit":
            return "调用方要求走演示模式，改调用参数即可"
        return "把后台数据库里这条渠道的 mock_mode 改成 off，或把 .env 里的 ARK_MOCK 改成 false"

    def _headers(self) -> dict[str, str]:
        return {
            "Authorization": f"Bearer {self._api_key}",
            "Content-Type": "application/json",
        }

    def _url(self, path: str) -> str:
        return f"{self.base_url}/{path.lstrip('/')}"

    def _timeout(self, read_sec: float | None = None) -> httpx.Timeout:
        return httpx.Timeout(
            connect=self._connect_timeout,
            read=read_sec or self._read_timeout,
            write=60.0,
            pool=self._connect_timeout,
        )

    async def request(
        self,
        method: str,
        path: str,
        *,
        json_body: dict | None = None,
        read_sec: float | None = None,
        retries: int = DEFAULT_RETRIES,
        retry_on_timeout: bool = True,
        on_preview=None,
    ) -> dict[str, Any]:
        """带重试的 JSON 请求。返回解析后的 dict。"""
        if getattr(self, "provider_key", None) in linked_models.PROVIDERS:
            return await linked_models.request(self.provider_key, method, path, json_body or {}, on_preview)
        if on_preview and self.desktop_preview and method == "POST" and path == "/chat/completions":
            if self.provider_key == desktop_gemini.KEY:
                return await desktop_gemini.generate(path, json_body or {}, on_preview=on_preview)
            from app.services.generation_stream import desktop_completion

            async with httpx.AsyncClient(timeout=self._timeout(read_sec), trust_env=False) as client:
                return await desktop_completion(client, self._url(path), self._headers(), json_body or {}, on_preview)
        if self.provider_key == desktop_gemini.KEY and self.base_url == desktop_gemini.BASE:
            if method != "POST" or path not in ("/chat/completions", "/images/generations"):
                raise ArkError("Gemini 内置只支持文本和文生图")
            return await desktop_gemini.generate(path, json_body or {})
        last_err: Exception | None = None
        retried_400 = False
        for attempt in range(retries):
            try:
                # 发之前先报意图。httpx 只在**收到响应**时才打日志，请求挂住时全程
                # 静默：之前只能靠 netstat 反推是哪一条在飞行，定位花了几轮。
                logger.info(
                    "→ %s %s (read=%.0fs, 第 %s/%s 次)",
                    method, path, read_sec or self._read_timeout, attempt + 1, retries,
                )
                async with httpx.AsyncClient(timeout=self._timeout(read_sec), trust_env=self._trust_env) as client:
                    resp = await client.request(
                        method,
                        self._url(path),
                        headers=self._headers(),
                        json=json_body,
                    )
                if resp.status_code in RETRYABLE_STATUS and attempt < retries - 1:
                    wait = min(2 ** attempt * 2, 20)
                    if resp.status_code == 429:
                        # 限流：短退避听上游；十几小时的 Retry-After 不能把任务挂死。
                        retry_after = _retry_after_seconds(resp)
                        if retry_after and retry_after > 60:
                            minutes = (int(retry_after) + 59) // 60
                            raise ArkError(
                                f"上游限流：预计约 {minutes} 分钟后才能继续，请稍后重试或切换渠道",
                                status_code=429,
                                raw=resp.text[:2000],
                            )
                        wait = max(wait, retry_after or (5 * 3 ** attempt))
                    logger.warning(
                        "ark %s %s -> %s，%ss 后重试 (%s/%s)",
                        method, path, resp.status_code, wait, attempt + 1, retries,
                    )
                    await asyncio.sleep(wait)
                    continue
                if (not retried_400 and attempt < retries - 1
                        and transient_client_error(resp.status_code, resp.text)):
                    retried_400 = True
                    logger.warning("ark %s %s -> 400（上游提示重试：%s），3s 后再发 1 次",
                                   method, path, resp.text[:120])
                    await asyncio.sleep(3)
                    continue
                if resp.status_code >= 400:
                    raise ArkError(
                        _friendly_error(
                            resp.status_code,
                            resp.text,
                            model=(json_body or {}).get("model"),
                        ),
                        status_code=resp.status_code,
                        raw=resp.text[:2000],
                    )
                return resp.json()
            except ArkError:
                raise
            except (httpx.TimeoutException, httpx.TransportError) as exc:
                last_err = exc
                # 同步出图这类「一调就扣费」的 POST，读超时后上游多半已在生成：再发一次就是重复扣费
                if attempt < retries - 1 and (retry_on_timeout or not isinstance(exc, httpx.ReadTimeout)):
                    await asyncio.sleep(min(2 ** attempt * 2, 20))
                    continue
                if isinstance(exc, httpx.TimeoutException):
                    raise ArkError("模型服务响应超时，请稍后重试（为避免重复扣费，本次没有自动重发）" if not retry_on_timeout else "连接模型服务超时，请检查网络或稍后重试") from exc
                raise ArkError(f"无法连接模型服务（网络异常或地址不可达），请检查网络和 Base URL 后重试（{type(exc).__name__}）") from exc

        raise ArkError("模型服务请求失败，请稍后重试")

    async def stream_chat(
        self,
        body: dict,
        *,
        read_sec: float | None = None,
        on_delta=None,
        on_thinking=None,
        on_retry=None,
    ) -> dict:
        """将 OpenAI 兼容的 SSE 补全拼回普通 chat completion。

        重试口径（11-25 用户：429 / 5xx / 超时要按次数退避重试，400 不重试）：
        - 429 / 500 / 502 / 503 / 504 / 524、网络断开、读超时、网关提前断流：最多再发 STREAM_RETRIES 次，
          等待 stream_retry_wait 秒（3 / 9 秒；429 是 5 / 15 秒）；
        - 上游明说「请重试」的 400 再发 1 次（11-24 已定）；其余 400、401、403、404、审核、截断都不重试。
        传了 on_delta / on_thinking 时走 generation_stream.stream_completion，边收边把正文回调出去
        （生成过程动态用）；on_retry(第几次重试, 原因) 在每次重发前调用，看板据此清掉上一次写了一半的正文。
        """
        if getattr(self, "provider_key", None) in linked_models.PROVIDERS:
            return await self.request("POST", "/chat/completions", json_body=body)
        if on_delta is not None or on_thinking is not None:
            from app.services import generation_stream

            async def once(payload, *, read_sec=None):
                return await generation_stream.stream_completion(
                    self, payload, on_delta=on_delta, on_thinking=on_thinking, read_sec=read_sec,
                )
        else:
            once = self._stream_chat_once
        retried_400 = False
        attempt = 0
        while True:
            try:
                return await once(body, read_sec=read_sec)
            except ArkError as exc:
                code = exc.status_code or (400 if _stream_error_chunk(exc) else 0)
                if not retried_400 and transient_client_error(code, exc.raw):
                    retried_400 = True
                    wait = 3.0
                    logger.warning("文本流 -> 400（上游提示重试：%s），3s 后再发 1 次", (exc.raw or "")[:120])
                else:
                    wait = stream_retry_wait(exc, attempt)
                    if wait is None or attempt >= STREAM_RETRIES:
                        raise
                    attempt += 1
                    logger.warning("文本流失败（%s），%.0fs 后重试 %s/%s", exc, wait, attempt, STREAM_RETRIES)
                if on_retry is not None:
                    try:
                        on_retry(attempt or 1, str(exc))
                    except Exception:  # noqa: BLE001 - 看板回调出错不影响生成
                        logger.debug("on_retry 回调出错", exc_info=True)
                await _retry_sleep(wait)

    async def _stream_chat_once(self, body: dict, *, read_sec: float | None = None) -> dict:
        content: list[str] = []
        usage = None
        finish_reason = None
        done = False
        try:
            async with httpx.AsyncClient(timeout=self._timeout(read_sec), trust_env=self._trust_env) as client:
                async with client.stream(
                    "POST", self._url("/chat/completions"),
                    headers=self._headers(), json={**body, "stream": True},
                ) as response:
                    if response.status_code >= 400:
                        await response.aread()
                        raise ArkError(
                            _friendly_error(response.status_code, response.text, body.get("model")),
                            status_code=response.status_code, raw=response.text[:2000],
                        )
                    if "application/json" in response.headers.get("content-type", ""):
                        await response.aread()
                        return response.json()
                    async for line in response.aiter_lines():
                        if not line.startswith("data:"):
                            continue
                        payload = line[5:].strip()
                        if payload == "[DONE]":
                            done = True
                            break
                        chunk = json.loads(payload)
                        if chunk.get("error"):
                            raise ArkError("上游文本流返回错误", raw=payload[:2000])
                        usage = chunk.get("usage") or usage
                        for choice in chunk.get("choices") or []:
                            if choice.get("index", 0) != 0:
                                continue
                            finish_reason = choice.get("finish_reason") or finish_reason
                            delta = (choice.get("delta") or {}).get("content")
                            if isinstance(delta, str):
                                content.append(delta)
                        if finish_reason is not None:
                            break
        except httpx.TransportError as exc:
            raise ArkError(_stream_transport_message(exc), transient=True) from exc
        except ValueError as exc:
            raise ArkError(f"接收上游文本流失败：返回内容无法解析（{str(exc)[:80]}）") from exc
        if finish_reason not in (None, "stop"):
            raise ArkError(f"上游未完整生成文本（{finish_reason}）")
        if not content or (not done and finish_reason != "stop"):
            raise ArkError("上游文本流提前结束，未收到完整结果", transient=True)
        return {"choices": [{"message": {"content": "".join(content)}}], "usage": usage}

    async def request_bytes(
        self,
        method: str,
        path: str,
        *,
        json_body: dict | None = None,
        read_sec: float | None = None,
        retries: int = DEFAULT_RETRIES,
    ) -> bytes:
        """带重试的**二进制**请求（语音合成返回的是音频流，不是 JSON）。"""
        last_err: Exception | None = None
        for attempt in range(retries):
            try:
                # 与 request() 同口径：发之前先留痕，否则挂住时日志里一片空白
                logger.info(
                    "→[bytes] %s %s (read=%.0fs, 第 %s/%s 次)",
                    method, path, read_sec or self._read_timeout, attempt + 1, retries,
                )
                async with httpx.AsyncClient(timeout=self._timeout(read_sec)) as client:
                    resp = await client.request(
                        method,
                        self._url(path),
                        headers=self._headers(),
                        json=json_body,
                    )
                if resp.status_code in RETRYABLE_STATUS and attempt < retries - 1:
                    wait = min(2 ** attempt * 2, 20)
                    logger.warning(
                        "ark %s %s -> %s，%ss 后重试 (%s/%s)",
                        method, path, resp.status_code, wait, attempt + 1, retries,
                    )
                    await asyncio.sleep(wait)
                    continue
                if resp.status_code >= 400:
                    # 出错时上游回的是 JSON 文本，按文本读才拿得到原因
                    raise ArkError(
                        _friendly_error(resp.status_code, resp.text),
                        status_code=resp.status_code,
                        raw=resp.text[:2000],
                    )
                return resp.content
            except ArkError:
                raise
            except (httpx.TimeoutException, httpx.TransportError) as exc:
                last_err = exc
                if attempt < retries - 1:
                    await asyncio.sleep(min(2 ** attempt * 2, 20))
                    continue
                raise ArkError(f"无法连接模型服务（网络异常或地址不可达），请检查网络和 Base URL 后重试（{type(exc).__name__}）") from exc

        raise ArkError("模型服务请求失败，请稍后重试")

    async def download(self, url: str, *, headers: dict | None = None) -> bytes:
        """把上游产物（图/视频）拉回本地。"""
        # 第三条出口：以前这里也是黑的，挂住只能靠 netstat 反推
        logger.info("→[download] %s (read=300s)", url[:120])
        async with httpx.AsyncClient(timeout=self._timeout(300.0), follow_redirects=True) as client:
            resp = await client.get(url, headers=headers or {})
            resp.raise_for_status()
            return resp.content

    # ------------------------------------------------------------ 调试

    def describe(self) -> dict[str, Any]:
        return {
            "base_url": self.base_url,
            "mock": self.mock,
            "has_key": bool(self._api_key),
            "enabled": self.enabled,
            # 生效配置来自后台渠道还是 .env —— 界面上要能说清
            "source": "channel" if self.provider_key else "env",
            "provider_key": self.provider_key,
            "protocol": self.protocol,
            # 走演示的原因要能分开说：是渠道自己选的，还是全局 ARK_MOCK 压着的
            "global_mock": get_settings().ark_mock,
            "mock_source": self.mock_source,
            "offline_reason": self.offline_reason(),
            "offline_fix": self.offline_fix(),
        }


_clients: dict[str, ArkClient] = {}


def get_ark_client(provider_key: str | None = None) -> ArkClient:
    """按渠道取客户端（进程内缓存）。不传 = 当前生效渠道。

    以前这里是个全局单例：模型行上的 provider_key 只在 resolve 查行时用了一下，
    真正发请求永远走「生效渠道」那一条 —— 第二条渠道配了也不会被调用。
    现在按渠道各缓存一个，走哪条由模型行自己的 provider_key 决定。
    后台改渠道配置后调 reset_ark_client() 全部重建。
    """
    slot = provider_key or ""
    client = _clients.get(slot)
    if client is None:
        client = ArkClient(provider_key=provider_key or None)
        _clients[slot] = client
    return client


def reset_ark_client() -> None:
    _clients.clear()


def dumps(obj: Any) -> str:
    return json.dumps(obj, ensure_ascii=False)
