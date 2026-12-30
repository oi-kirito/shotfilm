"""文本生成：OpenAI 兼容的 /chat/completions。"""

import asyncio
import json
import logging
from contextlib import nullcontext
from typing import Any
from urllib.parse import urlsplit

from app.services.ark.client import ArkClient, ArkError

logger = logging.getLogger(__name__)
_codex_text_queue = asyncio.Lock()


class TextResult:
    def __init__(self, text: str, usage: dict | None = None, raw: dict | None = None) -> None:
        self.text = text
        self.usage = usage or {}
        self.raw = raw or {}

    @property
    def total_tokens(self) -> int:
        return int(self.usage.get("total_tokens") or 0)


async def chat(
    client: ArkClient,
    *,
    model: str,
    messages: list[dict[str, Any]],
    temperature: float = 0.7,
    max_tokens: int | None = None,
    json_mode: bool = False,
    disable_thinking: bool = False,
    timeout_sec: float | None = None,
    stream: bool = False,
    on_delta=None,
    on_thinking=None,
    on_retry=None,
    on_preview=None,
) -> TextResult:
    """一次对话补全。

    messages 形如 [{"role": "user", "content": "..."}]；
    json_mode=True 时要求上游返回严格 JSON（用于拆镜、剧本解析这类结构化输出）。
    disable_thinking=True 时显式关掉推理：「拆镜头」这种机械任务不需要思考，
    实测能省掉一截耗时（默认开着时，连一句「只回一个字」都要烧 25—55 个
    reasoning token；10 个镜头的拆镜实测从 35s 降到 20s 上下）。
    on_delta / on_thinking / on_retry（11-25，生成过程动态）：stream=True 时边收边回调正文、
    「在思考」信号和「要重发了」；不传时行为和以前完全一样。
    """
    if not client.enabled:
        return _mock_result(messages, json_mode=json_mode, reason=client.offline_reason())

    codex_local = model == "codex-text" and getattr(client, "provider_key", None) == "codex-local"
    if codex_local:
        # 11-30：这里原来是 370，比 codex_image.py 服务端 CLI 子进程的
        # _TEXT_TIMEOUT=600 短了 230 秒——几乎没有调用方主动传超过 370 秒
        # 的 timeout_sec（分镜拆解/提示词生成等常见传 60~180），一律被这行
        # 拉到 370 就封顶，于是只要 CLI 真实耗时落在 370~600 秒之间，客户端
        # 必定先判超时失败（retry_on_timeout=False 不会自动重发），和网络/
        # 渠道繁忙无关。改成比服务端 600 秒再多留 30 秒余量，避免卡在边界。
        timeout_sec = max(timeout_sec or 0, 630)

    body: dict[str, Any] = {
        "model": model,
        "messages": messages,
        "temperature": temperature,
    }
    if max_tokens:
        body["max_tokens"] = max_tokens
    muse = getattr(client, "protocol", "") == "muse2api"
    gemini_web = model == "gemini-web"
    if gemini_web or getattr(client, "provider_key", None) == "codex-personal":
        # 网页桥接不支持 OpenAI SSE。桌面内置版通过独立的正文预览回调更新看板。
        stream = False
        timeout_sec = max(timeout_sec or 0, 300)
    web_json = json_mode and (muse or gemini_web)
    if web_json:
        # The web bridge accepts response_format but does not enforce it.
        body["messages"] = [
            *messages,
            {"role": "user", "content": (
                "输出必须是符合上述字段约定的完整 JSON 对象。"
                "不要 Markdown 围栏、解释或前后缀，不得省略数组成员或用省略号代替内容。"
            )},
        ]
    elif json_mode:
        body["response_format"] = {"type": "json_object"}
    if disable_thinking and not (muse or gemini_web):
        # 关思考的字段两家不一样，写错一边等于没关 —— 实测 Agnes 这类 OpenAI 兼容
        # 渠道收到 thinking:{type:disabled} 仍会 reasoning（4096 预算里烧掉 3578，
        # 结构化 JSON 被截断报「不是合法 JSON」）；要发 chat_template_kwargs 才真关。
        # 方舟走 thinking 字段 —— 与 image.py / video.py 的 protocol 判法一致。
        if urlsplit(getattr(client, "base_url", "")).hostname == "api.deepseek.com":
            body["thinking"] = {"type": "disabled"}
        elif getattr(client, "protocol", "ark") == "openai":
            body["chat_template_kwargs"] = {"enable_thinking": False}
        else:
            body["thinking"] = {"type": "disabled"}

    for attempt in range(2 if web_json else 1):
        # Split storyboard requests can arrive concurrently. Queue before starting the HTTP timer.
        async with (_codex_text_queue if codex_local else nullcontext()):
            if stream and getattr(client, "protocol", "") in ("openai", "ark"):
                hooks = {key: value for key, value in (
                    ("on_delta", on_delta), ("on_thinking", on_thinking), ("on_retry", on_retry),
                ) if value is not None}
                data = await client.stream_chat(body, read_sec=timeout_sec, **hooks)
            else:
                request_options = {"retry_on_timeout": False} if codex_local or gemini_web else {}
                if on_preview is not None:
                    request_options["on_preview"] = on_preview
                data = await client.request(
                    "POST", "/chat/completions", json_body=body, read_sec=timeout_sec, **request_options
                )
        choices = data.get("choices") if isinstance(data, dict) else None
        if not choices or not isinstance(choices[0], dict):
            raise ArkError("上游未返回任何内容")
        content = (choices[0].get("message") or {}).get("content") or ""
        if web_json:
            candidate = content.strip()
            if candidate.startswith("```"):
                candidate = "\n".join(candidate.splitlines()[1:]).removesuffix("```").strip()
            try:
                parsed = json.loads(candidate)
                if not isinstance(parsed, (dict, list)):
                    raise ValueError("JSON根节点必须是对象或数组")
            except (ValueError, TypeError):
                if attempt:
                    source = "Gemini" if gemini_web else "Muse"
                    raise ArkError(f"{source} 连续两次未返回完整合法JSON，未写入生成结果，请重试或更换文本模型")
                body["messages"] = [
                    *body["messages"],
                    {"role": "assistant", "content": content},
                    {"role": "user", "content": (
                        "上次内容不是完整合法JSON。请按原字段和全部剧情修复，"
                        "所有键名和字符串使用双引号，正确转义字符串中的引号与换行；"
                        "不能用省略号，不能截断数组。只返回完整JSON。"
                    )},
                ]
                continue
            content = candidate
        return TextResult(content, usage=data.get("usage"), raw=data)


def _mock_result(
    messages: list[dict[str, Any]], *, json_mode: bool = False, reason: str = ""
) -> TextResult:
    """没打上游时的假回复。

    `json_mode=True` 时必须返回**合法 JSON** —— 否则剧本分析、拆镜头这些
    结构化任务在 mock 模式下会直接失败，界面就走不通了。这里按系统提示词
    的意图返回对应结构的假数据。

    非 JSON 的那句以前写死成「未配置方舟 API Key」。可 Key 明明配好、
    只是演示模式开着的时候也这么说，等于告诉用户「你的配置丢了」——
    所以现在把真实原因（`client.offline_reason()`）带进来。
    """
    if json_mode:
        return TextResult(_mock_json(messages), usage={"total_tokens": 0}, raw={"mock": True})

    last = ""
    for m in reversed(messages):
        if m.get("role") == "user":
            last = str(m.get("content") or "")
            break
    why = reason or "当前没有可用的上游配置"
    text = (
        f"【演示模式】没有真的调用模型：{why}。\n"
        "下面是占位回复，不是模型输出。\n"
        f"收到你的输入：{last[:200]}"
    )
    return TextResult(text, usage={"total_tokens": 0}, raw={"mock": True})


def _mock_json(messages: list[dict[str, Any]]) -> str:
    """按提示词意图编一份结构正确的假 JSON。"""
    system = ""
    user = ""
    for m in messages:
        if m.get("role") == "system" and not system:
            system = str(m.get("content") or "")
    for m in reversed(messages):
        if m.get("role") == "user":
            user = str(m.get("content") or "")
            break

    if "分镜" in system or "shot" in system.lower():
        shots = [
            {
                "index": i,
                "shot": f"第 {i} 镜：中景，镜头缓慢推进",
                "prompt": f"cinematic medium shot, slow dolly in, scene {i}, soft light, film grain",
                # 一镜 = 类型 + 正文（正文是剧本原文，说话人写在里面）。
                # 单数镜不给台词，顺便覆盖「没有台词的镜 = 不用配音」这条路径。
                "kind": "场景" if i % 2 else "对白",
                "body": (
                    f"△ （MOCK）第 {i} 镜：中景，镜头缓慢推进。"
                    if i % 2
                    else f"△ （MOCK）第 {i} 镜。\n林一：这是第 {i} 镜的台词。"
                ),
                "duration": 4,
            }
            for i in range(1, 9)
        ]
        return json.dumps({"shots": shots}, ensure_ascii=False)

    # 剧本分析：从用户输入里估一个集数
    episodes = []
    for i in range(1, 4):
        episodes.append(
            {
                "index": i,
                "title": f"第{i}集",
                "synopsis": f"（MOCK）第 {i} 集梗概：主人公遇到新的变故。",
                "script": f"（MOCK）第 {i} 集剧本占位文本。",
            }
        )
    return json.dumps(
        {
            "title": "（MOCK）未命名短剧",
            "logline": "（MOCK）一句话梗概：一个普通人在一夜之间被卷入未知事件。",
            "genre": "悬疑",
            "theme": "选择与代价",
            "characters": [
                {
                    "name": "小林",
                    "role": "主角",
                    "appearance": "二十出头，短发，穿深色针织衫，眼神警觉",
                    "personality": "谨慎、好奇",
                },
                {
                    "name": "店长",
                    "role": "配角",
                    "appearance": "四十岁男性，微胖，戴眼镜，穿便利店制服",
                    "personality": "温和、话少",
                },
                {
                    "name": "陌生人",
                    "role": "反派",
                    "appearance": "身形高瘦，长风衣，面部始终处在阴影里",
                    "personality": "冷静、难以捉摸",
                },
            ],
            "scenes": [
                {"name": "深夜便利店", "description": "白炽灯管照明，货架整齐，玻璃门外是空旷街道"},
                {"name": "停电后的店内", "description": "完全黑暗，只有应急灯微弱绿光，货架影子拉长"},
            ],
            "props": [
                {"name": "无条码牛奶盒", "description": "白色纸盒，没有条形码，表面有淡淡纹路"},
                {"name": "老式收银机", "description": "米黄色外壳，按键磨损，屏幕发黄"},
            ],
            "episodes": episodes,
            "_mock": True,
        },
        ensure_ascii=False,
    )
