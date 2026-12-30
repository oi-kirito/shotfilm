"""视频生成：Seedance 异步任务。

两段式（对齐方舟实测）：
    创建  POST /contents/generations/tasks   -> {"id": "<task_id>"}
    轮询  GET  /contents/generations/tasks/{id}
          -> {"status": "queued|running|succeeded|failed",
              "content": {"video_url": "..."}}

content 是「文本 + 素材」的有序列表，素材用 type + role 一起区分用途：
    image_url + first_frame      首帧（图生视频最常用）
    image_url + last_frame       尾帧（做首尾帧衔接）
    image_url + reference_image  参考图（多参考全模态，用于角色一致性）
    video_url + reference_video  参考视频（运镜 / 动作复刻，Seedance 2.x「全能参考」）
    audio_url + reference_audio  参考音频（配乐 / 音色，Seedance 2.x「全能参考」）

「全能参考」的素材上限（上游口径）：图 ≤9、视频 ≤3、音频 ≤3，合计 ≤12 个文件。
Seedance 2.0 系列不允许只有音频（至少再给 1 张图或 1 段视频）；2.5 才允许纯音频。
"""

import logging
from typing import Any
from urllib.parse import quote, urlencode, urlsplit

from app.services.ark import chenyu
from app.services.ark.client import ArkClient, ArkError

logger = logging.getLogger(__name__)

# 上游状态 -> 我们内部状态
_STATUS_MAP = {
    "queued": "pending",
    "running": "running",
    "processing": "running",
    "succeeded": "succeeded",
    "success": "succeeded",
    "failed": "failed",
    "error": "failed",
    "canceled": "canceled",
    "cancelled": "canceled",
}

# OpenAI 兼容渠道（Agnes 这类）常见状态词。方舟那条路不会用到，加上不影响原行为。
_STATUS_MAP.update(
    {
        "pending": "pending",
        "waiting": "pending",
        "in_progress": "running",
        "completed": "succeeded",
        "complete": "succeeded",
        "fail": "failed",
    }
)


# --------------------------------------------------------------- 本站媒体协议
# 聚合站（1k888 / lk888 这类）自有的一套异步媒体接口，与 OpenAI Videos / 方舟都不一样：
#   POST /media/generate      建任务，响应是 {code,msg,data:{task_id}} 信封，HTTP 恒 200 ——
#                              错误要读 code，不能只看 HTTP 状态码
#   GET  /media/status        轮询，响应平铺（state=success/failed/running, result_url）
# 参数名也不同：prompt 在顶层，其余放 params；首帧走 mode=shouweizhen + images=[...]（数组！）。
# 由模型条目上的 capabilities.video_protocol == "media" 选中，不动其它渠道的行为。


def _is_media(protocol: str | None) -> bool:
    return (protocol or "").strip().lower() == "media"


def _media_resolution(resolution: str | None) -> str:
    """媒体协议只认 768P / 1080P / 2K / 4K；内部档位往上兑。"""
    value = (resolution or "").strip().upper()
    # 标准档原样透传：云云这条 media 端点只认 480p / 720p / 1080p（2026-10-17
    # 实测报文原话）。以前 720p 会被兑现成 768P，那个口径不是这家端点的，直接
    # 吃参数错：「resolution 只支持 480p / 720p / 1080p」。
    if value in ("480P", "720P"):
        return value
    if value in ("1080P", "1K"):
        return "1080P"
    if value in ("2K", "4K"):
        return value
    # 720P / 480P / 空 → 768P（该协议的最低档，也是最短边的性价比档）
    return "768P"


async def _create_media_video_task(
    client: ArkClient,
    *,
    model: str,
    prompt: str,
    image_url: str | None,
    extra_ref_urls: list[str] | None,
    duration: int,
    resolution: str,
    ratio: str | None,
    video_version: str | None,
    timeout_sec: float | None,
) -> str:
    params: dict[str, Any] = {
        # 该协议时长必填且只接 4~15；我们内部有 3/4/5 秒档，3 秒要抬到 4
        "duration": str(min(15, max(4, int(duration or 4)))),
        "resolution": _media_resolution(resolution),
    }
    if ratio and ratio in _OPENAI_ASPECT_RATIOS:
        params["aspect_ratio"] = ratio
    if video_version:
        params["version"] = video_version
    refs = [u for u in (extra_ref_urls or []) if u]
    if image_url:
        # 接戏帧优先：切换模型时，上一段末帧必须继续作为本段真首帧。
        # `cankaosheng` 只有普通参考语义；一旦为了多带定妆图切过去，首帧锚点
        # 就会被上游忽略，跨模型接续会出现重新构图。两种模式互斥，这里选首尾帧。
        params["mode"] = "shouweizhen"
        params["images"] = [image_url]
    elif refs:
        # 参考生模式（`cankaosheng`）：定妆图当参考图直传，0~9 张。
        # 实测首尾帧模式**锁不住首帧**（给正面机位、出侧面机位），所以有定妆图时
        # 优先走参考生 —— 形象一致性靠参考图，比一张被忽略的首帧靠谱。
        params["mode"] = "cankaosheng"
        params["image_url"] = refs[:9]
    body: dict[str, Any] = {"model": model, "prompt": prompt, "params": params}
    from app.services.tasks.video_submission import video_create_request

    data = await video_create_request(client, "/media/generate", json_body=body, read_sec=timeout_sec)
    if str(data.get("code")) not in ("200", "0"):
        raise ArkError(
            f"媒体协议建任务失败：{data.get('msg') or str(data)[:200]}"
        )
    payload = data.get("data")
    task_id = payload.get("task_id") if isinstance(payload, dict) else None
    if not task_id:
        raise ArkError(f"媒体协议没返回 task_id：{str(data)[:200]}")
    logger.info(
        "media create model=%s duration=%s resolution=%s -> %s",
        model,
        params["duration"],
        params["resolution"],
        task_id,
    )
    return str(task_id)


async def _poll_media_video_task(
    client: ArkClient, task_id: str
) -> "VideoTaskStatus":
    data = await client.request(
        "GET", "/media/status?" + urlencode({"task_id": task_id})
    )
    raw_status = str(data.get("state") or data.get("status") or "").strip().lower()
    status = _STATUS_MAP.get(raw_status, "running")
    error = data.get("error")
    return VideoTaskStatus(
        status,
        video_url=str(data.get("result_url") or "") or None,
        error=str(error) if error else None,
        raw=data,
    )


def _is_openai(client: ArkClient) -> bool:
    """渠道是不是 OpenAI 兼容协议。

    方舟的视频接口是 `/contents/generations/tasks` + `content` 素材数组；Agnes 这类渠道
    是 OpenAI Videos 兼容（建任务 `POST /videos`、查询 `/agnesapi`，字段平铺）。以前
    这里写死方舟路径，挂在这些渠道上的视频模型必然 404（`Invalid URL`）。
    与 image.py 的判法保持一致。
    """
    return getattr(client, "protocol", "ark") == "openai"


def _require_live_client(client: ArkClient) -> None:
    """视频任务不能静默降级成色块；渠道不可用时给出可操作的错误。"""
    if getattr(client, "enabled", False):
        return
    reason = (
        client.offline_reason()
        if hasattr(client, "offline_reason")
        else "视频渠道未启用"
    )
    fix = client.offline_fix() if hasattr(client, "offline_fix") else ""
    message = f"视频生成未执行：{reason}"
    if fix:
        message += f"；{fix}"
    raise ArkError(message)


class VideoTaskStatus:
    def __init__(
        self,
        status: str,
        *,
        video_url: str | None = None,
        last_frame_url: str | None = None,
        error: str | None = None,
        raw: dict | None = None,
    ) -> None:
        self.status = status
        self.video_url = video_url
        self.last_frame_url = last_frame_url
        self.error = error
        self.raw = raw or {}

    @property
    def finished(self) -> bool:
        return self.status in {"succeeded", "failed", "canceled"}


def _extract_video_url(data: dict) -> str | None:
    content = data.get("content")
    if isinstance(content, dict):
        url = content.get("video_url") or content.get("url")
        if url:
            return str(url)
    # 部分版本把产物放在 data 数组里
    for item in data.get("data") or []:
        if isinstance(item, dict) and item.get("url"):
            return str(item["url"])
    return None


def _extract_last_frame_url(data: dict) -> str | None:
    content = data.get("content")
    if isinstance(content, dict):
        url = content.get("last_frame_url")
        if url:
            return str(url)
    return None


def _openai_video_payload(data: dict) -> dict:
    """OpenAI 兼容渠道把结果裹在 `data` 里返回；没裹就直接用根对象。"""
    inner = data.get("data")
    return inner if isinstance(inner, dict) else data


def _openai_task_id(data: dict) -> str | None:
    """建任务响应里找任务 id：根层、`data` 里、或者是裸字符串都行。"""
    payload = _openai_video_payload(data)
    # `video_id` 才是查任务要用的那个 id，不能被另一层的内部 id 抢先。
    video_id = payload.get("video_id") or data.get("video_id")
    if video_id:
        return str(video_id)
    for source in (payload, data):
        for key in ("id", "task_id", "taskId"):
            value = source.get(key)
            if value:
                return str(value)
    inner = data.get("data")
    if isinstance(inner, str) and inner.strip():
        return inner.strip()
    return None


def _openai_video_url(payload: dict) -> str | None:
    """成片地址：Agnes 这类渠道字段名不统一，常见的几种都认。"""
    # 也认 `data` 里直接放数组/对象的写法（data 是 dict 时上面已经拆开了）
    for key in ("video_url", "url", "video", "output", "outputs", "videos", "data"):
        value = payload.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
        if isinstance(value, dict):
            nested = value.get("url") or value.get("video_url")
            if nested:
                return str(nested)
        if isinstance(value, list) and value:
            first = value[0]
            if isinstance(first, str) and first.strip():
                return first.strip()
            if isinstance(first, dict):
                nested = first.get("url") or first.get("video_url")
                if nested:
                    return str(nested)
    return None


# Agnes 这类 OpenAI Videos 兼容渠道的参数口径
_OPENAI_MEDIA_ROLES = ("first_frame", "last_frame")
_OPENAI_ASPECT_RATIOS = {"21:9", "16:9", "4:3", "1:1", "3:4", "9:16"}
_OPENAI_SIZES = {"720P", "1080P", "1K", "2K"}
_OPENAI_FLASH_REF_LIMIT = 5
_OPENAI_REF_LIMIT = 8


def _openai_media(
    image_url: str | None,
    image_role: str,
    extra_ref_urls: list[str] | None,
    ref_audio_urls: list[str] | None = None,
) -> tuple[str, dict[str, Any]]:
    """按素材决定 `mode` 与对应字段。

    `keyframe` 与 `reference` 互斥：只有「单张首/尾帧」才走 keyframe；一旦带了额外
    参考图就只能整组当 reference 图片，否则会被上游按模式校验拒掉。
    """
    extras = [u for u in (extra_ref_urls or []) if u]
    audios = [u for u in (ref_audio_urls or []) if u][:3]
    if audios:
        # audios 只能走 reference；带了首帧时把它也并进 images，不能再发 keyframe。
        images = [u for u in [image_url, *extras] if u]
        media: dict[str, Any] = {"audios": audios}
        if images:
            media["images"] = images
        return "reference", media
    if image_url and image_role in _OPENAI_MEDIA_ROLES and not extras:
        return "keyframe", {image_role: image_url}
    images = [u for u in [image_url, *extras] if u]
    if images:
        return "reference", {"images": images}
    return "text", {}


def _openai_ref_limit(model: str) -> int:
    if model == chenyu.MODEL:
        return chenyu.MAX_IMAGES
    if "flash" in (model or "").lower():
        return _OPENAI_FLASH_REF_LIMIT
    return _OPENAI_REF_LIMIT


def _openai_size(resolution: str, model: str) -> str:
    """分辨率档位：Flash 只吃 `720P`，其余按白名单取，兜底 `720P`。"""
    if "flash" in (model or "").lower():
        return "720P"
    value = (resolution or "").strip().upper()
    return value if value in _OPENAI_SIZES else "720P"


def is_qingyu_h3(client: ArkClient, model: str | None) -> bool:
    return (
        urlsplit(getattr(client, "base_url", "")).hostname == "api.aigcqingyu.cn"
        and "minimax-h3" in (model or "").lower()
    )


def _openai_seconds(duration: int) -> str:
    """时长是字符串字段，且只接受 4-12 秒。"""
    try:
        seconds = int(duration)
    except (TypeError, ValueError):
        seconds = 5
    return str(min(12, max(4, seconds)))


def _openai_poll_path(task_id: str, model: str | None) -> str:
    """Agnes 查任务：`GET /agnesapi?video_id=&model_name=`（建任务同一个 base 下）。"""
    params = {"video_id": task_id}
    if model:
        params["model_name"] = model
    return "/agnesapi?" + urlencode(params)


async def _create_openai_video_task(
    client: ArkClient,
    *,
    model: str,
    prompt: str,
    image_url: str | None,
    image_role: str = "first_frame",
    extra_ref_urls: list[str] | None,
    ref_audio_urls: list[str] | None = None,
    duration: int,
    resolution: str,
    ratio: str | None,
    timeout_sec: float | None,
    h3: bool = False,
) -> str:
    """OpenAI Videos 兼容渠道建任务：`POST /videos`，字段平铺。

    与方舟那套完全不同：没有 `content` 素材数组，也没有 `watermark` /
    `return_last_frame`；时长叫 `seconds`（字符串）、分辨率叫 `size`、画幅叫
    `aspect_ratio`。素材按 `mode` 分流：单张首/尾帧 → `first_frame`/`last_frame`，
    其余图片 → `images`（顺序即 `<Picture N>` 的编号）。
    """
    mode, media = _openai_media(
        image_url, image_role, extra_ref_urls, ref_audio_urls
    )
    if "images" in media:
        media["images"] = media["images"][:_openai_ref_limit(model)]
    body: dict[str, Any] = {
        "model": model,
        "prompt": prompt,
        "mode": mode,
        "seconds": "15" if duration == 15 and (h3 or is_qingyu_h3(client, model)) else _openai_seconds(duration),
        "size": _openai_size(resolution, model),
        "n": 1,
    }
    if ratio and ratio in _OPENAI_ASPECT_RATIOS:
        body["aspect_ratio"] = ratio
    body.update(media)
    from app.services.tasks.video_submission import video_create_request

    data = await video_create_request(client, "/videos", json_body=body, read_sec=timeout_sec)
    task_id = _openai_task_id(data)
    if not task_id:
        raise ArkError(f"视频任务提交成功但未返回任务 id：{str(data)[:200]}")
    logger.info(
        "video create model=%s mode=%s seconds=%s -> %s",
        model,
        mode,
        body["seconds"],
        task_id,
    )
    return task_id


async def create_video_task(
    client: ArkClient,
    *,
    model: str,
    prompt: str,
    image_url: str | None = None,
    image_role: str = "first_frame",
    last_frame_url: str | None = None,
    extra_ref_urls: list[str] | None = None,
    ref_video_urls: list[str] | None = None,
    ref_audio_urls: list[str] | None = None,
    duration: int = 4,
    resolution: str = "720p",
    ratio: str | None = None,
    generate_audio: bool = False,
    speech: str | None = None,
    return_last_frame: bool = True,
    watermark: bool = False,
    timeout_sec: float | None = None,
    protocol: str | None = None,
    video_version: str | None = None,
    h3: bool = False,
) -> str:
    """提交视频任务，返回上游 task id。"""
    # 建任务本该秒回；上游不回时不能跟着全局 read 超时（300s）干等 5 分钟。
    # 实测 2026-10-17：建任务那次请求挂在 TCP 上——数据库会话 idle in transaction、
    # 事件循环空转、日志里连一行 httpx 都没有，任务就那么悬着，UI 上也看不出在
    # 干什么。短超时至少能快速失败、留下记录，而不是默不作声地卡满五分钟。
    # 轮询那一步有自己的超时口径，不受这里影响。
    timeout_sec = timeout_sec or 60.0
    # 面包屑：这行只在流程真正走到「提交上游」时才打。出片卡住时，它有没有出现
    # 直接把范围一分为二 —— 没出现 = 卡在提交之前（选片段 / 拼提示词 / 备参考图）；
    # 出现了 = 卡在提交之后的请求或轮询。
    logger.info(
        "[render] 到达提交上游：model=%s duration=%s res=%s refs=%d 张 audios=%d 段 首帧=%s",
        model,
        duration,
        resolution,
        len(extra_ref_urls or []),
        len(ref_audio_urls or []),
        bool(image_url),
    )
    _require_live_client(client)

    if model == chenyu.MODEL:
        from app.services.tasks.video_submission import video_create_request

        chenyu.check_client(client)
        if ref_video_urls or last_frame_url or image_role == "last_frame":
            raise ArkError("晨羽 T8 仅支持图片和音频参考，请移除参考视频或指定尾帧", status_code=400)
        body = chenyu.request_body(
            prompt=prompt, images=([image_url] if image_url else []) + (extra_ref_urls or []),
            audios=ref_audio_urls or [], duration=duration, ratio=ratio, resolution=resolution,
        )
        data = await video_create_request(client, "/videos", json_body=body, read_sec=timeout_sec)
        task_id = _openai_task_id(data)
        if not task_id:
            raise ArkError("晨羽 T8 未返回任务编号，请在晨羽后台核对后再试")
        return task_id

    if last_frame_url:
        channel = getattr(client, "protocol", "ark")
        if channel not in ("ark", "openai") or (protocol and protocol != channel):
            raise ArkError("当前渠道不支持指定尾帧，请移除尾帧或更换模型", status_code=400)
        if _is_openai(client):
            # 已有 keyframe 协议只保证单张首帧或尾帧，混合素材会被改成普通参考。
            if image_url or extra_ref_urls or ref_audio_urls or ref_video_urls:
                raise ArkError(
                    "当前渠道只能单独使用尾帧，请移除首帧和其他参考素材，或更换模型",
                    status_code=400,
                )
            image_url, image_role = last_frame_url, "last_frame"
        elif image_url and image_role == "last_frame":
            raise ArkError("只能指定一张尾帧，请移除重复的尾帧", status_code=400)

    # Seedance 格式会把对白从正文拆出。非方舟协议没有独立台词字段，需要放回正文。
    inline_prompt = f"{prompt}\n【对白】{speech}" if speech and speech not in prompt else prompt
    if protocol == "muse2api" or getattr(client, "protocol", "") == "muse2api":
        from app.services.ark import muse

        return await muse.create_video(
            client, model=model, prompt=inline_prompt, image_url=image_url,
            image_role=image_role, refs=extra_ref_urls, videos=ref_video_urls,
            audios=ref_audio_urls, duration=duration, ratio=ratio,
            timeout_sec=timeout_sec,
        )

    # 模型条目声明的协议优先（同一条渠道可以既有 OpenAI 文本、又有本站媒体视频）
    if _is_media(protocol):
        return await _create_media_video_task(
            client,
            model=model,
            prompt=inline_prompt,
            image_url=image_url,
            extra_ref_urls=extra_ref_urls,
            duration=duration,
            resolution=resolution,
            ratio=ratio,
            video_version=video_version,
            timeout_sec=timeout_sec,
        )

    if _is_openai(client):
        return await _create_openai_video_task(
            client,
            model=model,
            prompt=inline_prompt,
            image_url=image_url,
            image_role=image_role,
            extra_ref_urls=extra_ref_urls,
            ref_audio_urls=ref_audio_urls,
            duration=duration,
            resolution=resolution,
            ratio=ratio,
            timeout_sec=timeout_sec,
            h3=h3,
        )

    content: list[dict[str, Any]] = [{"type": "text", "text": prompt}]
    if speech:
        # 方舟这条能把台词当**独立一条文本**递进去，配合 generate_audio 让它照着配。
        content.append(
            {"type": "text", "text": f"【对白】{speech}（用中文普通话说出）"}
        )
    if image_url:
        content.append(
            {
                "type": "image_url",
                "image_url": {"url": image_url},
                "role": image_role,
            }
        )
    if last_frame_url:
        content.append(
            {"type": "image_url", "image_url": {"url": last_frame_url}, "role": "last_frame"}
        )
    for ref in extra_ref_urls or []:
        content.append(
            {
                "type": "image_url",
                "image_url": {"url": ref},
                "role": "reference_image",
            }
        )
    for ref in ref_video_urls or []:
        content.append(
            {
                "type": "video_url",
                "video_url": {"url": ref},
                "role": "reference_video",
            }
        )
    for ref in ref_audio_urls or []:
        content.append(
            {
                "type": "audio_url",
                "audio_url": {"url": ref},
                "role": "reference_audio",
            }
        )

    body: dict[str, Any] = {
        "model": model,
        "content": content,
        "duration": duration,
        "resolution": resolution,
        "watermark": watermark,
        "return_last_frame": return_last_frame,
    }
    # 纯首帧模式下传 ratio 会被上游拒绝，只在需要时带
    if ratio and image_role != "first_frame":
        body["ratio"] = ratio
    elif ratio and not image_url:
        body["ratio"] = ratio
    if generate_audio:
        body["generate_audio"] = True

    from app.services.tasks.video_submission import video_create_request

    data = await video_create_request(client, "/contents/generations/tasks", json_body=body, read_sec=timeout_sec)
    task_id = data.get("id") or data.get("task_id")
    if not task_id:
        raise ArkError("视频任务提交成功但未返回任务 id")
    logger.info("seedance create model=%s duration=%s -> %s", model, duration, task_id)
    return str(task_id)


async def poll_video_task(
    client: ArkClient,
    task_id: str,
    *,
    model: str | None = None,
    mock_prompt: str = "",
    mock_seconds: int = 4,
    mock_dest=None,
    protocol: str | None = None,
) -> VideoTaskStatus:
    """查询一次任务状态。poller 会周期性调用它。"""
    _require_live_client(client)
    if model == chenyu.MODEL:
        chenyu.check_client(client)

    if protocol == "muse2api" or getattr(client, "protocol", "") == "muse2api":
        from app.services.ark import muse

        payload = await muse.poll_video(client, task_id)
        state = _STATUS_MAP.get(str(payload.get("status") or "").strip().lower(), "running")
        url = muse.result_url(client, payload)
        error = payload.get("error")
        if state == "succeeded" and not url:
            state, error = "failed", "Muse 视频任务完成但没有视频地址"
        return VideoTaskStatus(state, video_url=url, error=str(error) if error else None, raw=payload)

    if _is_media(protocol):
        return await _poll_media_video_task(client, task_id)

    if _is_openai(client):
        if model == chenyu.MODEL or is_qingyu_h3(client, model):
            data = await client.request("GET", f"/videos/{quote(task_id, safe='')}")
        else:
            data = await client.request("GET", _openai_poll_path(task_id, model))
        # 外层 success 可能只表示查询成功。任务状态优先取内层，进度和地址允许分层返回。
        payload = _openai_video_payload(data)
        raw_status = str(
            payload.get("status") or payload.get("state") or data.get("status") or data.get("state") or ""
        ).strip().lower()
        url = _openai_video_url(payload)
        if payload is not data:
            url = url or _openai_video_url(data)
            data = {**data, **payload, "status": raw_status}
        status = _STATUS_MAP.get(raw_status, "running")
        if model == chenyu.MODEL and status == "succeeded":
            url = url or payload.get("content_url") or chenyu.content_url(task_id)
        error = None
        if status == "failed":
            err = data.get("error")
            if isinstance(err, dict):
                err = err.get("message")
            error = str(err or data.get("message") or "视频生成失败")
        return VideoTaskStatus(
            status,
            video_url=url,
            error=error,
            raw=data,
        )

    data = await client.request("GET", f"/contents/generations/tasks/{task_id}")
    raw_status = str(data.get("status") or "").strip().lower()
    status = _STATUS_MAP.get(raw_status, "running")

    error = None
    if status == "failed":
        err = data.get("error") or {}
        error = (
            err.get("message")
            if isinstance(err, dict)
            else str(err or data.get("message") or "视频生成失败")
        )

    return VideoTaskStatus(
        status,
        video_url=_extract_video_url(data),
        last_frame_url=_extract_last_frame_url(data),
        error=error,
        raw=data,
    )
