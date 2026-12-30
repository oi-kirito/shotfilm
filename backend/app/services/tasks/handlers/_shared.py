"""Handler 公共工具：模型解析、尺寸换算、素材落库。"""

import logging
from pathlib import Path

import httpx

from sqlalchemy.ext.asyncio import AsyncSession
from starlette.concurrency import run_in_threadpool

from app.models import Asset, ModelEntry
from app.services import storage
from app.services.ark import ArkClient, ArkError, chenyu, get_ark_client
from app.services.model_catalog import resolve as resolve_model_entry
from app.services.tasks.context import HandlerError, TaskContext
from app.services.tasks.error_text import DB_BUSY_TEXT, internal_error_text, is_db_busy

logger = logging.getLogger(__name__)

# 画幅 → 基准边长（2K 档），再按 size 档位缩放
_RATIO_WH: dict[str, tuple[int, int]] = {
    "1:1": (1024, 1024),
    "4:3": (1152, 864),
    "3:4": (864, 1152),
    "16:9": (1280, 720),
    "9:16": (720, 1280),
    "3:2": (1216, 832),
    "2:3": (832, 1216),
    "21:9": (1344, 576),
}

# 档位缩放系数（相对 2K）
_TIER_SCALE = {"1K": 0.75, "2K": 1.0, "4K": 1.5}


def _explicit_pixel_size(value: str) -> str | None:
    """"768x768" / "768X768" / "768*768" → "768x768"；不是像素尺寸或超出 64–8192 返回 None。"""
    text = (value or "").strip().lower().replace("*", "x").replace("×", "x")
    w, sep, h = text.partition("x")
    if not sep or not w.isdigit() or not h.isdigit():
        return None
    width, height = int(w), int(h)
    if not (64 <= width <= 8192 and 64 <= height <= 8192):
        return None
    return f"{width}x{height}"


def size_for(size: str | None, ratio: str | None) -> str:
    """把「档位 + 画幅」换算成上游要的 size 字符串。

    上游两种都收：`2K` 或 `1024x1024`。给了画幅就换算成具体宽高，
    否则直接用档位（上游按模型默认画幅出图）。
    """
    tier = (size or "2K").strip().upper()
    # 显式像素尺寸（如 768x768）原样透传：以前会被当成未知档位，按 2K 换算成 1024x1024
    # 或直接发 "2K"，请求的尺寸被悄悄改掉（待办「请求 768x768 拿到 1024x1024」的后端那一半）。
    pixel = _explicit_pixel_size(tier)
    if pixel:
        return pixel
    if not ratio:
        return tier if tier in _TIER_SCALE else "2K"
    base = _RATIO_WH.get(ratio)
    if not base:
        return tier if tier in _TIER_SCALE else "2K"
    scale = _TIER_SCALE.get(tier, 1.0)
    w = int(round(base[0] * scale / 8) * 8)
    h = int(round(base[1] * scale / 8) * 8)
    return f"{w}x{h}"


def image_pixel_size(path) -> tuple[int | None, int | None]:
    """读图片实际宽高（不靠 ffprobe：本机没有 ffmpeg 时 make_asset 补不出宽高）。读不了返回 (None, None)。"""
    try:
        from PIL import Image

        with Image.open(path) as image:
            width, height = image.size
        return int(width), int(height)
    except Exception:  # noqa: BLE001
        return None, None


def size_mismatch_note(requested: str | None, width, height) -> str | None:
    """请求的是像素尺寸（如 768x768）而上游实际给的不一样时，返回一句中文说明；一致或判断不了返回 None。

    11-25：待办「请求 768 却拿到 1024」——后端已经原样透传 768x768（size_for），但 grsai gpt-image
    这类模型本身最小只出 1024，照样会给 1024。以前用户只能自己量图才发现，现在写进任务结果和阶段文字。
    """
    pixel = _explicit_pixel_size(str(requested or ""))
    if not pixel or not width or not height:
        return None
    want_w, want_h = (int(part) for part in pixel.split("x"))
    if (int(width), int(height)) == (want_w, want_h):
        return None
    return f"实际出图 {int(width)}x{int(height)}（请求 {pixel}；这个模型不按指定像素出图）"


async def pick_model(ctx: TaskContext, scene: str) -> ModelEntry:
    """挑这一场景要用的模型。

    优先读 payload 里**按场景分好的** `models[scene]`：「生成本集」这类任务一个任务横跨
    三个场景（拆镜头 = 文本、出首帧 = 图像、出片 = 视频），而项目设置里这三个模型是
    分开配的。只认一个 `model_str` 会把视频模型喂给文本和图像两步 —— `resolve()` 按
    provider + upstream 查、不认场景，于是视频模型被发到 chat / 图像接口，上游直接
    404 InvalidEndpointOrModel（实测 2026-10-07 16:15 的 render_episode 就是这么挂的）。

    `model_str` 留作兜底：只涉及一个场景的任务（如剧本分析）还是这么传。
    """
    models = ctx.param("models")
    scene_model = models.get(scene) if isinstance(models, dict) else None
    entry = await resolve_model_entry(
        ctx.session, scene_model or ctx.param("model_str"), scene=scene
    )
    if entry is None:
        if scene == "video_generation" and (scene_model or ctx.param("model_str")):
            raise HandlerError("指定的视频模型不可用，请检查原渠道或重新选择视频模型")
        if str(scene_model or ctx.param("model_str") or "").startswith("gemini-desktop:"):
            raise HandlerError("请在桌面版「模型服务 → Gemini 内置」中登录后重试")
        label = {
            "text_generation": "文本",
            "image_generation": "图像",
            "video_generation": "视频",
            "audio_generation": "配音",
        }.get(scene, scene)
        raise HandlerError(f"没有可用的{label}模型，请在顶栏「模型服务」里配置{label}模型的 API Key 后重试")
    return entry


def check_canvas_model(ctx: TaskContext, entry: ModelEntry, client: ArkClient) -> None:
    """排队期间模型或渠道可能已失效，不能拿别的服务处理节点素材。"""
    if not ctx.param("canvas_node_id"):
        return
    requested = ctx.param("model_str")
    if requested and requested not in (entry.model_str, entry.upstream_model):
        raise HandlerError("画布指定的模型已不可用，请恢复原渠道或在节点上重新选择模型")
    if getattr(client, "enabled", False) and entry.provider_key and client.provider_key != entry.provider_key:
        raise HandlerError("画布模型的原渠道不可用，请在模型服务中恢复连接后重试")


def model_label(entry: ModelEntry) -> str:
    return entry.display_name or entry.upstream_model


def model_ref(entry: ModelEntry) -> str:
    """存进 Asset.source_model 的标识（不带 provider 前缀）。"""
    return entry.upstream_model


def image_protocol_of(entry: ModelEntry) -> str | None:
    """模型条目声明的出图参数方言（capabilities.image_protocol）。

    和出片协议同理：同一条渠道可能既跑 Agnes 那套 `size` / `ratio`，
    也可能跑聚合站的 `resolution` / `aspect_ratio`，所以存在条目上。
    """
    caps = getattr(entry, "capabilities", None)
    if isinstance(caps, dict):
        value = caps.get("image_protocol")
        if value:
            return str(value)
    # 兜底：grsai 渠道的出图接口只认像素尺寸（见 ark/image.py _grsai_size）。
    # 新加的 grsai 模型条目常常漏填 image_protocol，按通用格式发 size="2K"
    # 会被上游 400「Parameter data type error」直接拒掉（11-23 全流程实测）。
    provider = str(getattr(entry, "provider_key", "") or "").strip().lower()
    if provider == "grsai" or provider.startswith("grsai-") or provider.startswith("grsai_"):
        return "grsai"
    return None


def image_version_of(entry: ModelEntry) -> str | None:
    caps = getattr(entry, "capabilities", None)
    if isinstance(caps, dict):
        value = caps.get("image_version")
        if value:
            return str(value)
    return None


async def ref_urls(ctx: TaskContext) -> list[str]:
    """把 payload 里的参考素材 id 换成上游能真正拿到的地址。

    本地 /static 素材就地内联成 base64 —— 上游拉不到 127.0.0.1，直接传绝对
    地址会被 400 拒掉（Agnes: `private URL host is not allowed`）。
    """
    ids = ctx.param("ref_asset_ids") or []
    if not ids:
        return []
    from sqlalchemy import select

    rows = (
        await ctx.session.execute(
            select(Asset).where(Asset.id.in_(ids), Asset.user_id == ctx.task.user_id, Asset.deleted_at.is_(None))
        )
    ).scalars().all()
    by_id = {row.id: row for row in rows}
    out: list[str] = []
    for asset_id in ids:
        asset = by_id.get(asset_id)
        if asset is None or asset.type != "image":
            continue
        out.append(await run_in_threadpool(storage.inline_image, storage.absolute_url(asset.cdn_url or asset.url)))
    return out


async def download_to_local(ctx: TaskContext, url: str, *, ext: str = ".png", prefix: str = "gen"):
    """上游产物 → 本地文件。返回 (绝对路径, 对外 URL)。"""
    result = getattr(ctx.task, "result", None) or {}
    if (result.get("model") == chenyu.MODEL and ctx.task.upstream_task_id
            and url == chenyu.content_url(ctx.task.upstream_task_id)):
        # 仅同一任务的 /content 回退端点需要鉴权。直链和跨域重定向不带 Key。
        client = get_ark_client(result.get("provider_key"))
        chenyu.check_client(client)
        data = await client.download(url, headers=client._headers())
    else:
        data = await get_ark_client().download(url)
    return storage.save_bytes(ctx.task.user_id, data, ext=ext, prefix=prefix)


async def make_asset(
    session: AsyncSession,
    ctx: TaskContext,
    *,
    path: Path,
    url: str,
    asset_type: str,
    prompt: str | None = None,
    model: ModelEntry | None = None,
    title: str | None = None,
    params: dict | None = None,
    conversation_id: str | None = None,
    project_id: str | None = None,
    probe: bool = True,
) -> Asset:
    """落一条素材记录。图片/视频/音频都会用 ffprobe 补宽高时长。"""
    if not probe:
        info: dict = {}
    elif asset_type == "audio":
        # ffprobe 是 subprocess 阻塞调用，handler 跑在主事件循环上 → 丢线程池
        info = await run_in_threadpool(storage.probe_audio, path)
    else:
        info = await run_in_threadpool(storage.probe_media, path)
    asset = Asset(
        user_id=ctx.task.user_id,
        type=asset_type,
        url=url,
        cdn_url=url,
        width=info.get("width"),
        height=info.get("height"),
        duration_sec=info.get("duration_sec"),
        file_size_bytes=info.get("file_size_bytes") or (path.stat().st_size if path.is_file() else None),
        mime_type=storage.mime_of(path),
        source_model=model_ref(model) if model else None,
        source_model_label=model_label(model) if model else None,
        source_prompt=prompt,
        source_params=params or {},
        task_id=ctx.task.id,
        conversation_id=conversation_id or ctx.param("conversation_id"),
        project_id=project_id or ctx.param("project_id"),
        library_visible=False if (project_id or ctx.param("project_id")) else True,
        title=title or storage.human_title(prompt, "未命名"),
    )
    session.add(asset)
    await session.flush()
    return asset


class FriendlyError(str):
    """给用户看的错误文案，顺带记下这次失败值不值得自动重试（TaskOutcome.fail 会读）。"""

    retryable: bool | None = None


def upstream_retryable(exc: BaseException) -> bool | None:
    """上游失败能不能自动重试：网络错误、5xx、429（及 408/425）→ True；其余明确的 HTTP 错误
    （400 参数错误、401/403 鉴权、404 等）→ False；判断不了 → None（按任务原来的重试次数）。

    顺着 __cause__ / __context__ 找：HandlerError 常常是包着 ArkError 抛的。
    """
    seen = 0
    current: BaseException | None = exc
    while current is not None and seen < 5:
        if isinstance(current, ArkError) and current.status_code:
            code = int(current.status_code)
            return code in (408, 425, 429) or code >= 500
        if is_transient_error(current):
            return True
        current = current.__cause__ or current.__context__
        seen += 1
    return None


def friendly_error(exc: Exception) -> str:
    if isinstance(exc, (ArkError, HandlerError)):
        text = FriendlyError(str(exc))
    elif is_transient_error(exc):
        # 连接重置 / 读超时这类网络抖动：以前显示「生成失败：ConnectError: 」（常常连原因都是空的）
        logger.warning("任务网络异常：%s: %s", type(exc).__name__, exc)
        text = FriendlyError(
            f"网络连接失败或超时（{type(exc).__name__}），会按重试次数自动再试；"
            "一直失败请检查网络、模型服务或 ComfyUI 地址是否可用"
        )
    elif is_db_busy(exc):
        logger.warning("任务数据库忙：%s: %s", type(exc).__name__, exc)
        text = FriendlyError(DB_BUSY_TEXT)
        text.retryable = True
        return text
    else:
        logger.exception("任务执行异常")
        text = FriendlyError(internal_error_text(exc))
    text.retryable = upstream_retryable(exc)
    return text


# 失败后「下一步怎么办」（11-25）：按失败文案归类，写进 task.result.failure，前端任务卡 / 片段卡可直接显示。
# 顺序有讲究：先认余额、ffmpeg、没配模型这类具体原因，最后才是泛泛的网络。
_FAILURE_RULES: tuple[tuple[tuple[str, ...], str, str], ...] = (
    (("余额", "额度", "欠费", "充值"), "quota",
     "到模型服务商充值，或在「设置 → 模型服务」换一个有余额的渠道，再点「重试」"),
    (("ffmpeg", "ffprobe"), "no_ffmpeg", "这一步要用 ffmpeg，本机没有；其他步骤不受影响，可以跳过这一步继续"),
    (("没有可用的", "未配置", "还没有添加"), "config", "按提示在顶栏「模型服务」或「设置」里配好后，再点「重试」"),
    (("API Key", "鉴权", "令牌"), "auth", "到「设置 → 模型服务」重新填写 API Key，再点「重试」"),
    (("限流", "繁忙", "负载", "频繁"), "busy", "等 1–2 分钟再点「重试」，或换一个模型"),
    (("审核",), "moderation", "改一下提示词或参考图（去掉可能敏感的内容）后再点「重试」"),
    (("ComfyUI", "云机"), "comfy",
     "确认云机已开机、「设置 → ComfyUI」里的地址正确，再点「重试」或从当前分镜继续"),
    (("数据库正忙",), "db_busy", "点「重试」；一直这样请稍等片刻或重启后端"),
    (("网络", "连接", "超时"), "network", "检查网络和代理后点「重试」；一直失败可以换一个模型或渠道"),
    (("程序内部错误",), "internal", "点「重试」；一直失败请把任务编号发给开发者"),
)
_FAILURE_DEFAULT_NEXT = "按上面的原因处理后点「重试」；看不懂原因可以把任务编号发给开发者"


def failure_info(error) -> dict:
    """失败文案 → {"reason", "kind", "next_step", "retryable"}（纯函数，不碰库）。"""
    reason = str(error or "").strip() or "任务失败"
    kind, next_step = "other", _FAILURE_DEFAULT_NEXT
    for words, rule_kind, rule_next in _FAILURE_RULES:
        if any(word.lower() in reason.lower() for word in words):
            kind, next_step = rule_kind, rule_next
            break
    return {
        "reason": reason[:500],
        "kind": kind,
        "next_step": next_step,
        "retryable": getattr(error, "retryable", None),
    }


def fail_outcome(ctx, error, **kw):
    """TaskOutcome.fail + 把失败原因和下一步写进 task.result.failure（失败时 runtime 不写 outcome.result，
    所以直接改 ctx.task.result）。error 可以是异常（先过 friendly_error）或已经整理好的中文文案。"""
    from app.services.tasks.context import TaskOutcome

    text = friendly_error(error) if isinstance(error, BaseException) else error
    task = getattr(ctx, "task", None)
    if task is not None:
        try:
            result = getattr(task, "result", None)
            task.result = {**(result if isinstance(result, dict) else {}), "failure": failure_info(text)}
        except Exception:  # noqa: BLE001 - 记不上不影响失败本身
            logger.debug("写入失败原因失败", exc_info=True)
    return TaskOutcome.fail(text, **kw)


def is_transient_error(exc: BaseException) -> bool:
    """这个异常是不是「网络抖一下」而不是真失败。

    轮询一条要跑几十分钟的出片任务时，偶尔会遇到连接重置 / 响应读断
    （实测出现过 httpcore.ReadError）。上游任务往往还在正常跑，把这种
    抖动当成永久失败会把整条任务杀掉 —— 应该放回队列下一轮再问。
    只认连接层的网络异常；上游明确返回的 HTTP 错误不算。
    """
    if isinstance(exc, ArkError):
        # ArkClient 会把连接层异常包装为 ArkError，并保留原始 cause。
        if exc.status_code or exc.__cause__ is None:
            return False
        exc = exc.__cause__
    if isinstance(exc, (TimeoutError, ConnectionError)):
        return True
    if httpx is not None and isinstance(
        exc, (httpx.TimeoutException, httpx.TransportError)
    ):
        return True
    # h11 / h2 的协议级读断不是 httpx.TransportError 的子类，按名字兜底
    return type(exc).__name__ in {
        "ReadError",
        "ReadTimeout",
        "ConnectError",
        "ConnectTimeout",
        "RemoteProtocolError",
        "WriteError",
    }


def upstream_render_progress(
    status,
    poll_count: int,
    *,
    base: int = 55,
    step: int = 3,
    cap: int = 95,
    current: int = 0,
) -> tuple[int, str]:
    """轮询中任务的「进度百分比 + 文案」。

    老算法只看轮询次数（base + step·n，封顶 88），出片要跑十几分钟时就钉死在
    同一个数字上 —— 用户分不出「还在跑」和「卡死了」。上游（Agnes / 方舟）
    本来就在响应里带 progress 0-100，直接映射进 [base, cap]，进度条才真的会走。
    上游没给 progress 就退回按轮询次数估。文案是拼在阶段名后面的后缀，
    形如「 45%」；上游没报进度就是空串。
    """
    raw = getattr(status, "raw", None) or {}
    raw_status = str(raw.get("status") or raw.get("internal_status") or "").lower()
    try:
        upstream = int(float(raw.get("progress")))
    except (TypeError, ValueError):
        upstream = None
    if upstream is None:
        return max(current, min(base + poll_count * step, cap - 7)), ""
    upstream = max(0, min(100, upstream))
    if raw_status in {"pending", "queued", "submitted", "waiting"}:
        # 上游还在排队时不能把本地估算推到 95%，否则页面看着快完成，
        # 实际却连渲染都没开始。排队阶段只缓慢走到 35%，真正开始后再按进度推进。
        queued_value = min(base + poll_count * max(1, step // 3), 35)
        return min(max(current, queued_value), 35), f" {upstream}%"
    # 上游可能长时间停在 10%（仍在排队），只看它会让进度条冻住。
    # 同时保留按轮询次数走的慢速估算；两条都只前进，原百分比仍照实显示。
    upstream_value = base + round(upstream * max(1, cap - base) / 100)
    elapsed_value = min(base + poll_count * step, cap)
    value = max(current, upstream_value, elapsed_value)
    return value, f" {upstream}%"
