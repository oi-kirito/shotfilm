"""晨羽 T8 的 OpenAI Videos 接口，参考图与音色各自从 1 编号。"""

import re
from ipaddress import ip_address
from urllib.parse import quote, urlsplit

from app.services.ark.client import ArkClient, ArkError

MODEL = "minimax-h3-comfyui-max-10021"
BASE_URL = "https://api.chenyu.cn/v1"
RESOLUTIONS = ("480p", "608p", "672p", "768p")
RATIOS = ("16:9", "9:16")
MAX_IMAGES = 9
MAX_AUDIO = 3
MAX_PROMPT_BYTES = 10_000


def fit_prompt(prompt: str) -> str:
    """只在 T8 最终稿超限时缩写系统固定说明，保留分镜正文和逐字对白。"""
    size = len(prompt.encode("utf-8"))
    if not prompt.strip():
        raise ArkError(f"晨羽 T8 提示词为空（UTF-8 {size} 字节，上限 {MAX_PROMPT_BYTES} 字节），请填写提示词",
                       status_code=400)
    if size <= MAX_PROMPT_BYTES:
        return prompt

    from app.services import h3_official as h3
    from app.services.asset_aliases import DIALOGUE_TAG

    if h3.is_h3_text(prompt):
        rules = (
            (h3.SPOKEN_LINE_RULE, "Audio-only speech. Keep the lower third photographic throughout, no text or overlays."),
            (h3.NO_SUBTITLE_TAIL, "Audio-only dialogue. No subtitles or captions anywhere."),
            (h3.VOICE_TIMBRE_ONLY, "Use <Audio N> for timbre only. Follow each line's emotion, intonation, pace and volume."),
            (h3.CAST_SHEET_RULE,
             "Match each face, hair and outfit to its sheet across cuts. Layout sets positions only. "
             "Show listed cast once each, all others off screen. Honor first frames, inserts and OTS. "
             "Otherwise keep the solo speaker's full face with headroom from frame one through the last syllable."),
        )
        parts = DIALOGUE_TAG.split(prompt)
        for i in range(0, len(parts), 2):
            for rule, short in rules:
                parts[i] = parts[i].replace(rule, short)
        compact = "".join(parts)
        if len(compact.encode("utf-8")) <= MAX_PROMPT_BYTES:
            return compact
    raise ArkError(
        f"晨羽 T8 提示词为 UTF-8 {size} 字节，超过上限 {MAX_PROMPT_BYTES} 字节，"
        "请精简重复描述或拆分镜头后再生成，未提交视频",
        status_code=400,
    )


def is_target(target: str | None) -> bool:
    return isinstance(target, str) and target.partition(":")[2] == MODEL


def is_entry(entry) -> bool:
    return getattr(entry, "upstream_model", None) == MODEL


def content_url(task_id: str) -> str:
    return f"{BASE_URL}/videos/{quote(task_id, safe='')}/content"


def check_client(client: ArkClient) -> None:
    if (getattr(client, "base_url", "").rstrip("/") != BASE_URL
            or getattr(client, "protocol", None) != "openai"):
        raise ArkError(f"晨羽 T8 渠道未就绪，请检查模型服务中的 OpenAI 兼容地址 {BASE_URL}", status_code=400)


def _media_size(url: str, kind: str) -> int:
    if url.startswith("data:"):
        header, _, data = url.partition(",")
        if not header.startswith(f"data:{kind}/") or not header.endswith(";base64") or not data:
            raise ArkError("晨羽 T8 参考素材格式错误，请重新上传图片或音频", status_code=400)
        return len(data) * 3 // 4 - data[-2:].count("=")
    parsed = urlsplit(url)
    host = parsed.hostname
    if parsed.scheme in ("http", "https") and host and host != "localhost":
        try:
            if ip_address(host).is_global:
                return 0
        except ValueError:  # 公网域名的大小由晨羽读取后校验。
            return 0
    raise ArkError("晨羽 T8 无法读取本机素材，请检查文件是否存在，或重新上传", status_code=400)


def resolution_for(value: str | None) -> str:
    # 旧分镜和画布默认传 720p，T8 对应的高清档是 768p。
    resolution = (value or "720p").lower()
    if resolution in ("720p", "1080p"):
        return "768p"
    if resolution not in RESOLUTIONS:
        raise ArkError("晨羽 T8 支持 480P、608P、672P、768P，请重新选择清晰度", status_code=400)
    return resolution


def request_body(
    *, prompt: str, images: list[str], audios: list[str], duration: int,
    resolution: str, ratio: str | None,
) -> dict:
    prompt = fit_prompt(prompt)
    if len(images) > MAX_IMAGES or len(audios) > MAX_AUDIO:
        raise ArkError("晨羽 T8 最多支持 9 张参考图和 3 段参考音频，请减少素材", status_code=400)
    if audios and not images:
        raise ArkError("晨羽 T8 使用参考音频时至少需要 1 张参考图", status_code=400)
    if not 3 <= duration <= 15 or int(duration) != duration:
        raise ArkError("晨羽 T8 支持 3–15 秒的整数时长", status_code=400)
    ratio = ratio or "16:9"
    if ratio not in RATIOS:
        raise ArkError("晨羽 T8 仅支持 16:9 或 9:16", status_code=400)
    resolution = resolution_for(resolution)
    for kind, index in re.findall(r"<(Picture|Audio|Video)\s+(\d+)>", prompt, re.I):
        count = {"picture": len(images), "audio": len(audios), "video": 0}[kind.lower()]
        if not 1 <= int(index) <= count:
            raise ArkError(f"晨羽 T8 缺少 <{kind} {index}> 对应的参考素材，请检查编号", status_code=400)
    inputs = []
    for kind, urls, limit in (("image", images, 80), ("audio", audios, 10)):
        total = 0
        for index, url in enumerate(urls, 1):
            size = _media_size(url, kind)
            total += size
            if (kind == "image" and size > 20 * 1024**2) or total > limit * 1024**2:
                raise ArkError("晨羽 T8 素材过大，图片单张限 20 MB、共 80 MB，音频共 10 MB", status_code=400)
            inputs.append({"role": f"reference_{kind}", "index": index, "url": url})
    return {
        "model": MODEL, "prompt": prompt, "inputs": inputs,
        "generation_category": "reference_to_video" if inputs else "text_to_video",
        "prompt_expansion": "disabled", "duration": int(duration), "ratio": ratio,
        "resolution": resolution.upper(),
    }
