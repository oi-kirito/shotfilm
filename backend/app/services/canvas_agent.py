"""画布内置 Agent 的意图解析。

模型只返回结构化动作，真正的节点修改仍由前端通过画布自动保存完成。
"""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

from sqlalchemy.ext.asyncio import AsyncSession

from app.services.ark import get_ark_client
from app.services.ark.text import chat as ark_chat
from app.services.canvas_graph import shot_cut_reason
from app.services.dialogue import shot_speech_lines, single_voice_owner
from app.services.model_catalog import resolve
from app.services.production_prompts import compile_production_h3


_SKILL_DIR = Path(__file__).resolve().parents[1] / "data" / "canvas_skills"
_SKILL_ROUTES = {
    "分镜": r"分镜|镜头表|拆镜|镜头设计",
    "视频提示词": r"视频提示词|图生视频|文生视频|运镜提示词",
    "一键出片": r"一键|全流程|整片|多镜头|完整短片",
    "快捷生成": r"快捷生成",
}


class ProductionPlanError(ValueError):
    pass


def is_production_request(message: str) -> bool:
    if re.search(r"只(?:要|写|做|生成).*剧本", message):
        return False
    if "剧本" in message and not re.search(r"出片|视频|全流程|整片|成片|短片", message):
        return False
    if re.search(r"全流程|整片|多镜头|完整短片", message):
        return True
    return bool(re.search(r"一键", message) and not re.search(r"一段|这一段|单镜|单个镜头|第\s*\d+\s*镜", message))


def _canvas_skills(message: str) -> list[tuple[str, str]]:
    explicit = [name for name in _SKILL_ROUTES if f"${name}" in message]
    names = explicit or [
        name for name, pattern in _SKILL_ROUTES.items() if re.search(pattern, message)
    ]
    names = [name for name in names if name != "一键出片" or is_production_request(message)]
    return [
        (name, (_SKILL_DIR / name / "SKILL.md").read_text(encoding="utf-8").strip())
        for name in names
    ]


_ACTION_TYPES = {
    "create_workflow",
    "write_script",
    "cancel_runs",
    "delete_nodes",
    "layout",
    "connect_sequence",
    "optimize_prompts",
    "update_node",
    "add_node",
    "generate",
    "select_node",
}
_NODE_TYPES = {
    "prompt",
    "image_generation",
    "video_generation",
    "audio_generation",
    "comfyui",
    "output",
}
_WORKFLOW_PARAM_KEYS = {
    "ratio",
    "size",
    "duration",
    "resolution",
    "model_str",
    "generate_audio",
    "image_model",
    "video_model",
    "connection_pool",
}
_KNOWN_THEME_SONGS = {
    "剑来": "动画《剑来》第一季片尾曲《知我》",
}
_ORIGINAL_MUSIC_MARKERS = (
    "原创",
    "自己写",
    "新写",
    "重新创作",
    "同风格",
)
_THEME_MARKERS = ("主题曲", "片头曲", "片尾曲", "插曲", "bgm", "配乐")


def _node_summary(graph: dict, selected_node_ids: list[str] | None = None) -> str:
    nodes = graph.get("nodes") or []
    edges = graph.get("edges") or []
    selected = set(selected_node_ids or [])
    lines = []
    for node in nodes:
        data = node.get("data") or {}
        prompt_limit = 1200 if str(node.get("id")) in selected else 240
        prompt = str(data.get("prompt") or "").strip().replace("\n", " ")[:prompt_limit]
        params = json.dumps(data.get("params") or {}, ensure_ascii=False, separators=(",", ":"))
        run_state = data.get("run_state") or {}
        status = data.get("status") or run_state.get("status") or "idle"
        lines.append(
            f"- id={node.get('id')} type={node.get('type')} "
            f"label={data.get('label') or ''} selected={str(node.get('id')) in selected} "
            f"status={status} asset_kind={data.get('asset_kind') or ''} "
            f"engine={data.get('execution_engine') or 'cloud'} params={params}"
            + (f" prompt={prompt}" if prompt else "")
        )
    edge_lines = [
        f"- {edge.get('source')} -> {edge.get('target')} role={edge.get('role') or 'default'}" for edge in edges
    ]
    return "节点：\n" + "\n".join(lines) + "\n连线：\n" + "\n".join(edge_lines)


def _history_summary(history: list[dict[str, str]] | None) -> str:
    if not history:
        return "无"
    lines = []
    for item in history[-10:]:
        role = "用户" if item.get("role") == "user" else "Agent"
        text = " ".join(str(item.get("content") or "").split())[:600]
        if text:
            lines.append(f"{role}：{text}")
    return "\n".join(lines) or "无"


def _requested_duration_seconds(message: str) -> int | None:
    minute = re.search(r"(\d+)\s*分钟", message)
    if minute:
        return max(1, min(600, int(minute.group(1)) * 60))
    chinese_minute = re.search(r"([一二两三四五六七八九十]+)\s*分钟", message)
    if chinese_minute:
        values = {
            "一": 1,
            "二": 2,
            "两": 2,
            "三": 3,
            "四": 4,
            "五": 5,
            "六": 6,
            "七": 7,
            "八": 8,
            "九": 9,
            "十": 10,
        }
        raw = chinese_minute.group(1)
        value = values.get(raw)
        if value is None and raw.startswith("十"):
            value = 10 + values.get(raw[1:], 0)
        if value is None and raw.endswith("十"):
            value = values.get(raw[:-1], 1) * 10
        if value is not None:
            return min(600, value * 60)
    seconds = re.search(r"(\d+)\s*秒", message)
    if seconds:
        return max(1, min(600, int(seconds.group(1))))
    return None


def _script_action(message: str) -> dict[str, Any] | None:
    """把“写剧本”从镜头生成里分流出来，后续交给工作台同一套分析链路。"""
    text = message.strip()
    if not re.search(
        r"(?:写|创作|生成|改编|做).{0,12}(?:剧本|故事稿|短剧|漫剧)",
        text,
    ):
        return None
    idea = text
    if ":" in idea or "：" in idea:
        idea = re.split(r"[:：]", idea, maxsplit=1)[1].strip() or text
    episode_match = re.search(r"(\d+)\s*集", text)
    episode_count = (
        max(1, min(200, int(episode_match.group(1))))
        if episode_match
        else None
    )
    action: dict[str, Any] = {
        "type": "write_script",
        "idea": idea[:500],
        "generate_assets": True,
    }
    if episode_count is not None:
        action["episode_count"] = episode_count
    return action


def _theme_song_clarification(message: str) -> dict[str, Any] | None:
    """已知作品的主题曲不能默认改写成原创歌词。

    用户只说“剑来主题曲”时，通常是在指已有歌曲；直接生成一首新歌会让
    结果看似完成但内容完全错误。只有明确说“原创 / 同风格 / 自己写”时才
    走原创音乐分支。这里不返回动作，让前端保留原画布并给出两个明确选择。
    """
    text = message.strip().lower()
    if not any(marker in text for marker in _THEME_MARKERS):
        return None
    if any(marker in text for marker in _ORIGINAL_MUSIC_MARKERS):
        return None
    for work, song in _KNOWN_THEME_SONGS.items():
        if work not in message:
            continue
        return {
            "reply": (
                f"你说的“{work}主题曲”如果指现成歌曲，通常是指{song}。"
                "我不会擅自把它改成另一首原创歌。"
                "你可以在素材库上传有使用权的音频后让我接到成片，"
                "或者回复“做原创同风格主题曲”，我再写新歌词和演唱方案。"
            ),
            "actions": [],
            "mock": False,
        }
    return None


def _theme_follow_up_message(
    message: str, history: list[dict[str, str]] | None
) -> str:
    """把“原创同风格”接回上一条提到的作品，避免追问后丢掉题材。"""
    if not any(marker in message for marker in _ORIGINAL_MUSIC_MARKERS):
        return message
    if any(work in message for work in _KNOWN_THEME_SONGS):
        return message
    for item in reversed(history or []):
        if item.get("role") != "user":
            continue
        previous = str(item.get("content") or "").strip()
        if any(marker in previous.lower() for marker in _THEME_MARKERS) and any(
            work in previous for work in _KNOWN_THEME_SONGS
        ):
            return f"{previous}\n{message}"
    return message


def _requested_generation_params(message: str) -> dict[str, Any]:
    text = message.replace("：", ":").lower()
    params: dict[str, Any] = {}
    ratio = re.search(r"(?<!\d)(16:9|9:16|4:3|3:4|1:1)(?!\d)", text)
    if ratio:
        params["ratio"] = ratio.group(1)
    elif "竖屏" in text or "竖版" in text:
        params["ratio"] = "9:16"
    elif "横屏" in text or "横版" in text:
        params["ratio"] = "16:9"
    elif "方形" in text or "正方形" in text:
        params["ratio"] = "1:1"

    resolution = re.search(r"(?<!\d)(480p|720p|1080p)(?!\d)", text)
    if resolution:
        params["resolution"] = resolution.group(1)
    size = re.search(r"(?<![a-z0-9])(1k|2k|4k)(?![a-z0-9])", text)
    if size:
        params["size"] = size.group(1).upper()
    return params


def _clean_generation_params(params: dict[str, Any]) -> dict[str, Any]:
    clean = dict(params)
    ratio = str(clean.get("ratio") or "").strip()
    if ratio and ratio not in {"16:9", "9:16", "4:3", "3:4", "1:1"}:
        clean.pop("ratio", None)
    size = str(clean.get("size") or "").strip().upper()
    if "size" in clean:
        if size in {"1K", "2K", "4K"}:
            clean["size"] = size
        else:
            clean.pop("size", None)
    resolution = str(clean.get("resolution") or "").strip().lower()
    if "resolution" in clean:
        if resolution in {"480p", "720p", "1080p"}:
            clean["resolution"] = resolution
        else:
            clean.pop("resolution", None)
    if "duration" in clean:
        try:
            clean["duration"] = max(1, min(10, int(clean["duration"])))
        except (TypeError, ValueError):
            clean.pop("duration", None)
    return clean


def _original_lyrics(concept: str) -> str:
    if any(word in concept for word in ("剑", "长城", "江湖")):
        return "\n".join(
            (
                "风从长城来，吹亮旧刀锋",
                "我以一身雪，换你眼底灯火红",
                "千里山河远，一步一相逢",
                "剑光照归路，也照少年梦",
                "月落关山外，谁在等回声",
                "此去不问名，只问心中不肯松",
                "若天地无声，我便以剑作歌",
                "唱到春风起，再与故人同",
            )
        )
    if "狗" in concept:
        return "\n".join(
            (
                "尾巴打着节拍，灯光落下来",
                "今天我也要站上自己的舞台",
                "一声高声唱，把烦恼都抛开",
                "耳朵跟着旋律，快乐摇起来",
                "别问我什么品种，别问我什么派",
                "认真唱歌的小狗最可爱",
                "再把麦克风举高一点",
                "让全世界都听见这一拍",
                "追着舞台的星光，脚步轻快",
                "每个音符跳进我的口袋",
                "最后一句话唱给未来",
                "明天还要一起把快乐打开",
            )
        )
    return "\n".join(
        (
            "我听见风从远方来",
            "把没说完的话轻轻打开",
            "沿着光走向更远的地方",
            "让这一刻停在你眼里不散场",
            "哪怕夜色漫长",
            "也要把心中的歌唱得滚烫",
            "等下一次回头",
            "我们都还在最初的方向",
            "街灯一盏一盏亮起来",
            "脚步跟着节拍向前迈",
            "把此刻写进我们的未来",
            "也把这首歌唱到天亮",
        )
    )


_JIANLAI_LYRICS = (
    "风从关山来，吹亮旧剑锋",
    "少年踏雪去，一步一长风",
    "灯照人间路，心藏不灭星",
    "此身虽微末，也敢问苍穹",
    "剑气横云海，霜色落衣襟",
    "回头看旧城，仍有一灯明",
    "山高路未尽，眼底火不冷",
    "人间多少事，都付一剑中",
    "万籁忽无声，天地听我鸣",
    "以心作长夜，以剑作歌声",
    "待到风雪停，春色满归程",
    "仍是那少年，笑向故人行",
)

_JIANLAI_LOOK = (
    "角色固定为拟人金毛寻回犬少年剑客：保留金毛犬头部、金色毛发、立耳和尾巴，"
    "直立行走，穿深青色旧布袍与灰白旧斗篷，腰悬一柄古朴长剑。"
    "角色有少年感与江湖风霜感，场景与服装属于古装东方仙侠世界"
)

_JIANLAI_SCENES = (
    "黎明时分，风雪中的剑气长城远景，烽燧与群山层叠，金毛剑客独自站在城墙尽头，"
    "斗篷被强风吹起，远处云海翻涌",
    "沿长城古石阶向前，金毛剑客踏雪而行，脚边留下清晰脚印，古松与残破旗幡掠过两侧，"
    "剑鞘轻碰石阶发出微响",
    "金毛剑客在城墙垛口停下，侧身拔剑，剑锋映出眼睛与飞雪，近景捕捉手指、剑柄和呼吸，"
    "风雪被剑意推开",
    "剑光划开低垂云层，山河在金色晨曦中显现，金毛剑客站在光与雪的交界处，衣袍猎猎，"
    "脚下石缝中有细草迎风",
    "云海上空浮现万千半透明剑影，金毛剑客提剑向前，身影虽小却步伐坚定，"
    "远处烽火一盏盏亮起",
    "风雪渐停，朝阳越过长城，金毛剑客收剑入鞘，回望来路后向远方微笑，"
    "山河安静，只余衣摆与旗帜轻响",
)


def _jianlai_workflow(action: dict[str, Any]) -> dict[str, Any]:
    """把“剑来”题材从现代舞台纠正为原创东方仙侠风雪剑意。"""
    normalized = dict(action)
    shots = [
        dict(shot)
        for shot in (normalized.get("shots") or [])
        if isinstance(shot, dict)
    ]
    shot_count = max(1, len(shots) or 1)
    for index, shot in enumerate(shots):
        start = index * len(_JIANLAI_LYRICS) // shot_count
        end = (index + 1) * len(_JIANLAI_LYRICS) // shot_count
        shot_lyrics = "\n".join(_JIANLAI_LYRICS[start:end])
        scene = _JIANLAI_SCENES[index % len(_JIANLAI_SCENES)]
        shot["label"] = f"第 {index + 1} 段"
        shot["lyrics"] = shot_lyrics
        shot["video_prompt"] = (
            f"第 {index + 1}/{shot_count} 段，时长 {int(shot.get('duration') or 10)} 秒。"
            f"画面：{scene}；"
            f"主体与造型：{_JIANLAI_LOOK}；"
            "演唱：金毛剑客面向镜头开口演唱，歌词、嘴型、呼吸和眼神严格同步，"
            "唱歌动作保持克制，像在风雪中低声立誓，不做舞台式夸张表演；"
            "运镜：使用电影级古装片镜头语言，景别、方向和主体位置稳定，"
            "以缓慢推进、侧向跟随或轻微环绕表现人物与长城的空间关系；"
            "灯光：冷灰天光与暖金晨曦形成层次，雪粒和衣料有真实体积感，"
            "剑光只在动作节点出现，不遮挡面部；"
            "转场：以风雪、剑光、衣摆方向或烽火亮灭作为剪辑点，动作连续，"
            "下一段接住上一段尾帧的人物姿态和视线；"
            f"本段原创歌词：{shot_lyrics}；"
            "全片保持古装东方仙侠场景，画面中无文字、字幕和水印。"
        )
        shot["scene_key"] = "jianlai-great-wall"
        shot["scene"] = scene
        shot["characters"] = ["金毛剑客"]
        shot["speaker"] = "金毛剑客"
        shot["audio_mode"] = "singing"
        shot["dialogue"] = ""
        shot["props"] = ["古朴长剑", "灰白旧斗篷"]
        shot["scene_change"] = index == 0
        shot["continuity_notes"] = (
            "金毛剑客的犬首、金色毛发、深青旧布袍、古剑和斗篷保持同一造型；"
            "每段只改动站位、动作和风雪强度。"
        )
    normalized["name"] = "金毛剑客·风雪仙侠原创主题曲"
    normalized["image_prompt"] = (
        f"{_JIANLAI_LOOK}。黎明时分的剑气长城，风雪、烽燧、群山与云海层次完整，"
        "金毛剑客站在城墙尽头，深青旧袍和灰白斗篷被风扬起，腰悬古剑，"
        "眼神清澈坚定。9:16 竖屏电影构图，宽景带出长城的尺度，"
        "角色仍是画面第一视觉主体，东方仙侠电影质感，真实毛发、布料和雪粒细节，"
        "冷灰天光与一线暖金晨曦，高级低饱和调色，画面中无文字。"
    )
    normalized["video_prompt"] = (
        f"{_JIANLAI_LOOK}。故事发生在风雪剑气长城，"
        "以原创东方仙侠主题曲的节奏完成演唱与行走、拔剑、远望、收剑的动作，"
        "镜头保持电影感与真实运动，相邻段落以风雪和剑意连续衔接。"
    )
    normalized["lyrics"] = "\n".join(_JIANLAI_LYRICS)
    normalized["music_style"] = (
        "原创东方仙侠燃向主题曲，不使用任何已有歌曲的歌词或旋律；"
        "清澈少年主唱叠加低男声合唱，古筝、竹笛、战鼓与弦乐逐段推进，"
        "前半段克制苍凉，副歌开阔昂扬，风雪声与剑鸣作为节奏点缀。"
    )
    params = dict(normalized.get("params") or {})
    params["generate_audio"] = True
    normalized["params"] = params
    normalized["shots"] = shots
    return normalized


def _edge_pairs(graph: dict) -> tuple[dict[str, set[str]], dict[str, set[str]]]:
    outgoing: dict[str, set[str]] = {}
    incoming: dict[str, set[str]] = {}
    for edge in graph.get("edges") or []:
        source = str(edge.get("source") or "")
        target = str(edge.get("target") or "")
        if not source or not target:
            continue
        outgoing.setdefault(source, set()).add(target)
        incoming.setdefault(target, set()).add(source)
    return outgoing, incoming


def _reachable_output_ids(graph: dict, start_id: str) -> list[str]:
    node_types = {
        str(node.get("id")): str(node.get("type") or "")
        for node in graph.get("nodes") or []
    }
    outgoing, _incoming = _edge_pairs(graph)
    pending = [start_id]
    visited: set[str] = set()
    outputs: list[str] = []
    while pending:
        current = pending.pop()
        if current in visited:
            continue
        visited.add(current)
        if node_types.get(current) == "output":
            outputs.append(current)
            continue
        pending.extend(outgoing.get(current, ()))
    return outputs


def _explicit_segment_request(message: str) -> bool:
    return bool(
        re.search(r"第\s*[一二三四五六七八九十\d]+\s*段|首段|这一段|当前节点", message)
    )


def _ancestor_ids(graph: dict, target_id: str) -> set[str]:
    _outgoing, incoming = _edge_pairs(graph)
    pending = [target_id]
    visited: set[str] = set()
    while pending:
        current = pending.pop()
        if current in visited:
            continue
        visited.add(current)
        pending.extend(incoming.get(current, ()))
    return visited


def _latest_output_id(graph: dict) -> str:
    outputs = [
        node for node in graph.get("nodes") or [] if node.get("type") == "output"
    ]
    if not outputs:
        return ""
    return str(
        max(
            enumerate(outputs),
            key=lambda item: (
                float((item[1].get("position") or {}).get("x") or 0),
                item[0],
            ),
        )[1].get("id")
        or ""
    )


def _latest_branch_node_ids(graph: dict) -> list[str]:
    output_id = _latest_output_id(graph)
    if not output_id:
        return []
    own_ancestors = _ancestor_ids(graph, output_id)
    shared: set[str] = set()
    for node in graph.get("nodes") or []:
        node_id = str(node.get("id") or "")
        if node.get("type") == "output" and node_id != output_id:
            shared.update(_ancestor_ids(graph, node_id))
    node_types = {
        str(node.get("id")): str(node.get("type") or "")
        for node in graph.get("nodes") or []
    }
    return [
        node_id
        for node_id in own_ancestors - shared
        if node_id and node_types.get(node_id) != "project_asset"
    ]


def _active_run_ids(graph: dict) -> list[str]:
    run_ids: list[str] = []
    for node in graph.get("nodes") or []:
        data = node.get("data") or {}
        run_state = data.get("run_state") or {}
        run_id = str(run_state.get("run_id") or "")
        status = str(run_state.get("status") or data.get("status") or "")
        if run_id and status in {"pending", "running", "queued"} and run_id not in run_ids:
            run_ids.append(run_id)
    return run_ids


def _cancel_or_delete_actions(message: str, graph: dict) -> dict[str, Any] | None:
    text = message.strip()
    cancel = (
        text in {"取消", "停止", "终止", "算了", "前面的取消"}
        or (
            any(marker in text for marker in ("取消", "停止", "终止"))
            and any(
                marker in text
                for marker in ("生成", "任务", "运行", "前面", "刚才", "这一轮")
            )
        )
    )
    delete = (
        any(marker in text for marker in ("删除", "删掉", "移除"))
        and any(marker in text for marker in ("分支", "刚才", "前面", "这一轮"))
    )
    if not cancel and not delete:
        return None

    actions: list[dict[str, Any]] = []
    replies: list[str] = []
    run_ids = _active_run_ids(graph)
    if run_ids:
        actions.append({"type": "cancel_runs", "run_ids": run_ids})
        replies.append(f"已取消 {len(run_ids)} 个进行中的生成任务")
    elif cancel and "前面" in text:
        delete = True
    elif cancel:
        replies.append("当前没有进行中的生成任务")

    if delete:
        node_ids = _latest_branch_node_ids(graph)
        if node_ids:
            actions.append({"type": "delete_nodes", "node_ids": node_ids})
            replies.append("已移除刚才创建的分支")
        else:
            replies.append("当前没有可移除的最近分支")
    return {
        "reply": "；".join(replies) + "。",
        "actions": actions,
        "mock": True,
    }


def _prepare_actions(
    actions: list[dict[str, Any]],
    message: str,
    requested_duration: int | None,
    *,
    is_music: bool,
    graph: dict | None = None,
    selected_node_ids: list[str] | None = None,
) -> list[dict[str, Any]]:
    prepared = []
    requested_params = _requested_generation_params(message)
    workflow_duration = requested_duration
    if workflow_duration is None and is_music:
        workflow_duration = 60
    is_jianlai = any(
        marker in message
        for marker in ("剑来", "剑气长城", "骊珠洞天", "落魄山")
    )
    node_by_id = {
        str(node.get("id")): node for node in (graph or {}).get("nodes") or []
    }
    for action in actions:
        current = action
        if current.get("type") == "create_workflow":
            if workflow_duration is not None:
                current = _normalize_workflow_duration(
                    current,
                    workflow_duration,
                    is_music=is_music,
                )
            if is_jianlai:
                current = _jianlai_workflow(current)
            if requested_params:
                current = dict(current)
                current["params"] = {
                    **(current.get("params") or {}),
                    **requested_params,
                }
            current = dict(current)
            current["params"] = _clean_generation_params(
                current.get("params") or {}
            )
        elif current.get("type") == "update_node":
            current = dict(current)
            data = dict(current.get("data") or {})
            params = {**(data.get("params") or {}), **requested_params}
            node = node_by_id.get(str(current.get("node_id")))
            duration = requested_duration
            if duration is None:
                try:
                    duration = int(params.get("duration"))
                except (TypeError, ValueError):
                    duration = None
            if (
                node
                and node.get("type") == "video_generation"
                and duration is not None
                and duration > 10
            ):
                current = _replace_video_action(
                    node,
                    duration,
                    params,
                    prompt=str(data.get("prompt") or (node.get("data") or {}).get("prompt") or ""),
                    is_music=is_music,
                )
            else:
                if requested_duration is not None:
                    params["duration"] = requested_duration
                data["params"] = _clean_generation_params(params)
                current["data"] = data
                if requested_params or requested_duration is not None:
                    prepared.append(current)
                    continue
            if current.get("type") == "replace_video_node":
                prepared.append(current)
                continue
        elif current.get("type") == "replace_video_node":
            node = node_by_id.get(str(current.get("node_id")))
            if node and node.get("type") == "video_generation":
                params = {
                    **((node.get("data") or {}).get("params") or {}),
                    **(current.get("params") or {}),
                    **requested_params,
                }
                current = _replace_video_action(
                    node,
                    requested_duration or sum(
                        int(shot.get("duration") or 0)
                        for shot in current.get("shots") or []
                        if isinstance(shot, dict)
                    ),
                    params,
                    prompt=str((node.get("data") or {}).get("prompt") or ""),
                    is_music=is_music,
                )
                prepared.append(current)
                continue
        elif current.get("type") == "generate":
            target_id = str(current.get("target_node_id") or "")
            target = node_by_id.get(target_id)
            if (
                target
                and target.get("type") != "output"
                and not _explicit_segment_request(message)
            ):
                outputs = _reachable_output_ids(graph or {}, target_id)
                if len(outputs) == 1:
                    current = dict(current)
                    current["target_node_id"] = outputs[0]
        elif not requested_params:
            prepared.append(current)
            continue
        if current.get("type") == "update_node" and requested_params:
            data = dict(current.get("data") or {})
            data["params"] = {
                **(data.get("params") or {}),
                **requested_params,
            }
            current["data"] = data
        if current not in prepared:
            prepared.append(current)

    if any(action.get("type") == "create_workflow" for action in prepared):
        return [
            {**action, "target_node_id": ""} if action.get("type") == "generate" else action
            for action in prepared if action.get("type") != "add_node"
        ]
    if (
        not requested_params
        and requested_duration is None
        or not selected_node_ids
        or not graph
    ):
        return prepared
    updated_ids = {
        str(action.get("node_id"))
        for action in prepared
        if action.get("type") in {"update_node", "replace_video_node"}
    }
    for node_id in selected_node_ids:
        node = node_by_id.get(node_id)
        if (
            node is None
            or node_id in updated_ids
            or node.get("type")
            not in {
                "prompt",
                "image_generation",
                "video_generation",
                "audio_generation",
                "comfyui",
            }
        ):
            continue
        params = {**requested_params}
        if node.get("type") == "video_generation" and requested_duration is not None:
            if requested_duration > 10:
                prepared.append(
                    _replace_video_action(
                        node,
                        requested_duration,
                        params,
                        prompt=str((node.get("data") or {}).get("prompt") or ""),
                        is_music=is_music,
                    )
                )
                continue
            params["duration"] = requested_duration
        if params:
            prepared.append(
                {
                    "type": "update_node",
                    "node_id": node_id,
                    "data": {"params": params},
                }
            )
    replaced_ids = {
        str(action.get("node_id"))
        for action in prepared
        if action.get("type") == "replace_video_node"
    }
    if replaced_ids:
        prepared = [
            action
            for action in prepared
            if action.get("type") != "add_node"
            and not (
                action.get("type") == "update_node"
                and str(action.get("node_id")) in replaced_ids
            )
        ]
    return prepared


def _lyric_lines(lyrics: str) -> list[str]:
    lines = [line.strip() for line in lyrics.splitlines() if line.strip()]
    if len(lines) > 1:
        return lines
    if lines:
        return [
            item.strip()
            for item in re.split(r"(?<=[，。！？；])", lines[0])
            if item.strip()
        ]
    return []


def _meaningful_lyric_lines(lyrics: str) -> list[str]:
    stage_markers = (
        "重复",
        "副歌",
        "渐弱",
        "间奏",
        "尾声",
        "尾奏",
        "前奏",
        "伴奏",
        "旋律",
        "和声",
        "合唱",
        "停顿",
        "留白",
        "镜头",
        "灯光",
        "转场",
        "情感升华",
        "repeat",
        "fade",
        "instrumental",
        "outro",
    )
    lines = []
    for raw_line in str(lyrics or "").splitlines():
        line = raw_line.strip()
        if not line:
            continue
        bracketed = re.fullmatch(r"[（(【\[].*[）)】\]]", line)
        lowered = line.lower()
        if bracketed and any(marker in lowered for marker in stage_markers):
            continue
        if re.fullmatch(
            r"(?:重复|副歌|渐弱|间奏|尾声|尾奏|前奏|"
            r"repeat|fade|instrumental|outro)\s*[：:]?",
            lowered,
        ):
            continue
        lines.append(line)
    return lines


def _lyrics_for_shots(lines: list[str], shot_count: int) -> list[str]:
    """按原顺序分配全部歌词；镜头多于歌词时循环已有句子，不补写新词。"""
    shot_count = max(0, shot_count)
    if shot_count == 0:
        return []
    if not lines:
        return [""] * shot_count
    if len(lines) < shot_count:
        return [lines[index % len(lines)] for index in range(shot_count)]
    groups = []
    for index in range(shot_count):
        start = index * len(lines) // shot_count
        end = (index + 1) * len(lines) // shot_count
        groups.append("\n".join(lines[start:end]))
    return groups


def _enrich_shot_video_prompt(
    video_prompt: str,
    shot_index: int,
    shot_count: int,
) -> str:
    prompt = str(video_prompt or "").strip()
    actions = (
        "主体保持同一造型，以抬手、转身和视线变化完成清晰的演唱动作",
        "主体随节拍做自然重心移动，手势与歌词重音同步",
        "主体先看向观众再转向麦克风，动作由收束逐渐展开",
        "主体小幅摆头并抬起一只手，动作与旋律起伏对应",
        "主体向前一步靠近镜头，表情和肢体同时进入高潮",
        "主体收住动作并回望舞台，以稳定姿态完成情绪落点",
    )
    movements = (
        "镜头从中景平稳推进到近景，保持主体始终位于视觉中心",
        "镜头轻微横移跟随主体动作，速度稳定，不抢表演",
        "镜头低机位缓慢上摇，逐步揭示舞台层次",
        "镜头小幅环绕主体，保持面部和麦克风关系清楚",
        "镜头半环绕推进，在高潮句落到近景",
        "镜头缓慢后拉，保留主体表情并展示舞台空间",
    )
    lights = (
        "暖色舞台主光突出面部，冷色轮廓光分离主体与背景",
        "侧逆光勾勒轮廓，面部补光保持眼神和嘴型清晰",
        "低角度面光逐步增强，背景灯带随节拍轻微呼吸",
        "顶光形成柔和层次，跟随主体移动补亮面部",
        "高亮主光与彩色背景光形成对比，高潮时提高轮廓亮度",
        "主光缓慢收束到主体，背景灯渐暗但保留空间层次",
    )
    transitions = (
        "本段结尾在节拍重音处定格半拍，再自然切入下一段",
        "跟随主体动作方向完成平滑横移转场",
        "利用灯光由亮到暗的过渡衔接下一段",
        "以主体抬手动作作为剪辑点，动作连贯进入下一段",
        "以高潮句最后一个重音切镜，保留声音的连续感",
        "以缓慢后拉和灯光收束完成段落过渡",
    )
    offset = (max(1, shot_index) - 1) % len(actions)
    sections = (
        (
            "画面",
            "沿用上游首帧中的主体、服装、道具、舞台环境和构图，不新增无关角色",
        ),
        ("主体动作", actions[offset]),
        (
            "表演",
            "表情、眼神和呼吸跟随歌词情绪推进，演唱状态自然，不出现僵直或机械重复",
        ),
        ("运镜", movements[offset]),
        ("灯光", lights[offset]),
        ("转场", transitions[offset]),
        (
            "连续性",
            "保持人物造型、道具位置、屏幕方向和景别关系一致，动作与空间不跳变",
        ),
        (
            "音频同步",
            "歌词、嘴型、呼吸、节拍和肢体动作严格对齐，音乐与人声保持同步",
        ),
        (
            "上一段尾帧衔接",
            (
                "以上游首帧作为本段起点"
                if shot_index <= 1
                else f"从第 {shot_index - 1} 段的最后一帧姿态和画面位置继续"
            ),
        ),
    )
    for section, detail in sections:
        if f"{section}：" in prompt:
            continue
        if prompt and not prompt.endswith(("。", "；", "，", ".", ";", ",")):
            prompt += "；"
        prompt += f"{section}：{detail}"
    return prompt


def _timed_shots(
    total_seconds: int,
    lyrics: str,
    video_prompt: str,
    *,
    is_music: bool = False,
) -> list[dict[str, Any]]:
    total_seconds = max(1, total_seconds)
    video_prompt = _without_duration_claims(video_prompt)
    shot_count = max(1, min(12, (total_seconds + 9) // 10))
    effective_seconds = min(total_seconds, shot_count * 10)
    base, remainder = divmod(effective_seconds, shot_count)
    durations = [base + (1 if index < remainder else 0) for index in range(shot_count)]
    shot_lyrics_list = _lyrics_for_shots(_lyric_lines(lyrics), shot_count)
    shots = []
    for index, duration in enumerate(durations):
        shot_lyrics = shot_lyrics_list[index]
        performance = (
            "主体面对镜头自然演唱，嘴型、呼吸和身体节拍同步，动作连续不僵硬"
            if is_music
            else "主体动作、视线和速度连续，前后段姿态与运动方向自然衔接"
        )
        prompt = (
            f"第 {index + 1}/{shot_count} 段，时长 {duration} 秒。"
            f"画面：{video_prompt.strip()}；"
            f"表演：{performance}；"
            "运镜：镜头平稳推进并轻微跟随主体动作，景别变化有明确目的；"
            "灯光：主光突出主体，轮廓光分离主体与背景，明暗随动作轻微变化；"
            "转场：在动作或节拍点自然衔接相邻段落，结尾动作平滑收束；"
            "连续性：保持主体的造型、服装、道具、场景布局和屏幕方向一致，"
            "上一段结尾动作就是下一段开头动作。"
        )
        if is_music and shot_lyrics:
            prompt += f" 本段演唱歌词：{shot_lyrics}"
        shots.append(
            {
                "label": f"第 {index + 1} 段",
                "duration": duration,
                "lyrics": shot_lyrics,
                "video_prompt": prompt,
                **({"audio_mode": "singing"} if is_music else {}),
            }
        )
    return shots


def _without_duration_claims(value: Any) -> str:
    prompt = str(value or "").strip()
    prompt = re.sub(
        r"(?:总时长|单段时长|时长|每段|单段|共计|约)?\s*\d+\s*(?:秒|s)(?:内)?",
        "",
        prompt,
        flags=re.IGNORECASE,
    )
    prompt = re.sub(
        r"\b\d+\s*(?:seconds?|secs?)\b",
        "",
        prompt,
        flags=re.IGNORECASE,
    )
    return re.sub(r"[ \t]{2,}", " ", prompt).strip("；;，, ")


def _story_shots(source: list[dict], seconds: int) -> list[dict]:
    """对白镜头不拼接。延长时只接动作和反应，不把同一句话分发到多个节点。"""
    count = max(len(source), (seconds + 9) // 10)
    durations = [int(shot.get("duration") or 0) for shot in source]
    if sum(durations) != seconds or not all(1 <= d <= 10 for d in durations):
        base, extra = divmod(seconds, count)
        durations = [base + (i < extra) for i in range(count)]
    shots = []
    previous = -1
    for index, duration in enumerate(durations):
        position = index * len(source) // count
        original = source[position]
        if position != previous:
            shot = dict(original)
        else:
            shot = {key: original[key] for key in ("scene", "scene_key", "characters", "props") if key in original}
            shot.update(audio_mode="silent", video_prompt=(
                "从上一段结束的姿态接续，保持人物位置、视线、服装和道具状态。"
                "只呈现动作余韵与自然反应，保留环境声，全员闭口，不重复对白。"
            ))
        shot.setdefault("label", f"第 {index + 1} 段")
        shot.setdefault("lyrics", "")
        shot["duration"] = duration
        shots.append(shot)
        previous = position
    return shots


def _normalize_workflow_duration(
    action: dict[str, Any],
    total_seconds: int,
    *,
    is_music: bool = False,
) -> dict[str, Any]:
    total_seconds = max(1, total_seconds)
    shot_count = max(1, min(12, (total_seconds + 9) // 10))
    exact_seconds = min(total_seconds, shot_count * 10)
    base, remainder = divmod(exact_seconds, shot_count)
    durations = [base + (1 if index < remainder else 0) for index in range(shot_count)]

    source_shots = [
        shot
        for shot in (action.get("shots") or [])
        if isinstance(shot, dict)
    ]
    if action.get("production_assets"):
        if sum(int(shot.get("duration") or 0) for shot in source_shots) != total_seconds:
            raise ProductionPlanError("整片镜头时长之和不符合要求，请重新规划；未提交生成")
        return action

    def joined(group: list[dict[str, Any]], key: str) -> str:
        parts = []
        for shot in group:
            value = str(shot.get(key) or "").strip()
            if value and value not in parts:
                parts.append(value)
        return "\n".join(parts)

    def joined_lyrics(group: list[dict[str, Any]]) -> str:
        return "\n".join(
            value
            for shot in group
            if (value := str(shot.get("lyrics") or "").strip())
        )

    def structured_context(group: list[dict[str, Any]]) -> dict[str, Any]:
        def unique_text(key: str) -> list[str]:
            values: list[str] = []
            for shot in group:
                value = str(shot.get(key) or "").strip()
                if value and value not in values:
                    values.append(value)
            return values

        def unique_list(key: str) -> list[str]:
            values: list[str] = []
            for shot in group:
                for raw in shot.get(key) or []:
                    value = str(raw or "").strip()
                    if value and value not in values:
                        values.append(value)
            return values

        scene_keys = unique_text("scene_key")
        scenes = unique_text("scene")
        speakers = unique_text("speaker")
        audio_modes = unique_text("audio_mode")
        context: dict[str, Any] = {}
        if scene_keys:
            context["scene_key"] = scene_keys[0] if len(scene_keys) == 1 else ""
        if scenes:
            context["scene"] = scenes[0] if len(scenes) == 1 else "\n".join(scenes)
        characters = unique_list("characters")
        if characters:
            context["characters"] = characters
        if speakers:
            context["speaker"] = speakers[0] if len(speakers) == 1 else ""
        if audio_modes:
            context["audio_mode"] = (
                audio_modes[0] if len(audio_modes) == 1 else "dialogue"
            )
        dialogue = joined(group, "dialogue")
        if dialogue:
            context["dialogue"] = dialogue
        props = unique_list("props")
        if props:
            context["props"] = props
        if any("scene_change" in shot for shot in group):
            context["scene_change"] = any(
                bool(shot.get("scene_change")) for shot in group
            )
        continuity_notes = joined(group, "continuity_notes")
        if continuity_notes:
            context["continuity_notes"] = continuity_notes
        return context

    source_lyrics = joined_lyrics(source_shots)
    action_lyric_lines = _meaningful_lyric_lines(
        str(action.get("lyrics") or "")
    )
    source_lyric_lines = _meaningful_lyric_lines(source_lyrics)
    lyric_lines = action_lyric_lines or source_lyric_lines
    lyrics = "\n".join(lyric_lines)
    prompt_parts = []
    for value in [action.get("video_prompt")] + [
        shot.get("video_prompt") for shot in source_shots
    ]:
        prompt = str(value or "").strip()
        if prompt and prompt not in prompt_parts:
            prompt_parts.append(prompt)
    video_prompt = "\n".join(prompt_parts)

    source_text = " ".join(
        str(value or "")
        for value in (
            action.get("name"),
            action.get("image_prompt"),
            action.get("video_prompt"),
            lyrics,
        )
    )
    story = any(s.get("audio_mode") in ("dialogue", "voiceover", "silent") or s.get("dialogue") for s in source_shots)
    music = is_music or (not story and _is_music_request(source_text))
    if not music and not source_shots and shot_speech_lines("", "", source=video_prompt):
        source_shots = [{"video_prompt": video_prompt}]
    if not music and source_shots and len(source_shots) <= exact_seconds:
        shots = _story_shots(source_shots, exact_seconds)
        return {**action, "shots": shots, "params": {
            **(action.get("params") or {}), "duration": max(shot["duration"] for shot in shots),
        }}

    timed_shots = _timed_shots(
        total_seconds,
        lyrics,
        video_prompt,
        is_music=music,
    )
    normalized_shots = []
    if len(source_shots) > shot_count:
        source_count = len(source_shots)
        for index, duration in enumerate(durations):
            start = index * source_count // shot_count
            end = (index + 1) * source_count // shot_count
            group = source_shots[start:end]
            shot_lyrics = joined(group, "lyrics") or timed_shots[index]["lyrics"]
            shot_prompt = _without_duration_claims(
                joined(group, "video_prompt")
            ) or timed_shots[index]["video_prompt"]
            context = structured_context(group)
            normalized_shots.append(
                {
                    "label": f"第 {index + 1} 段",
                    "duration": duration,
                    "lyrics": shot_lyrics,
                    "video_prompt": shot_prompt,
                    **context,
                }
            )
    elif len(source_shots) == shot_count:
        for index, duration in enumerate(durations):
            source = source_shots[index]
            context = structured_context([source])
            normalized_shots.append(
                {
                    "label": str(source.get("label") or f"第 {index + 1} 段").strip(),
                    "duration": duration,
                    "lyrics": str(source.get("lyrics") or "").strip()
                    or timed_shots[index]["lyrics"],
                    "video_prompt": _without_duration_claims(
                        source.get("video_prompt")
                    )
                    or timed_shots[index]["video_prompt"],
                    **context,
                }
            )
    else:
        normalized_shots = timed_shots

    if music:
        assigned_lyrics = _lyrics_for_shots(
            lyric_lines,
            len(normalized_shots),
        )
        for shot, shot_lyrics in zip(normalized_shots, assigned_lyrics):
            shot.setdefault("audio_mode", "singing")
            shot["lyrics"] = shot_lyrics

        for index, shot in enumerate(normalized_shots):
            if shot["audio_mode"] == "singing":
                shot["video_prompt"] = _enrich_shot_video_prompt(
                    shot["video_prompt"], index + 1, shot_count,
                )

    normalized = dict(action)
    normalized["shots"] = normalized_shots
    params = dict(action.get("params") or {})
    params["duration"] = max(durations)
    if music:
        normalized["lyrics"] = lyrics
        normalized["music_style"] = (
            str(action.get("music_style") or "").strip()
            or "原创中文流行主题曲，情绪逐段推进，清晰人声，旋律易记，"
            "配器与画面氛围同步。"
        )
        params["generate_audio"] = True
    normalized["params"] = params
    return normalized


def _replace_video_action(
    node: dict[str, Any],
    total_seconds: int,
    params: dict[str, Any],
    *,
    prompt: str,
    is_music: bool,
) -> dict[str, Any]:
    data = node.get("data") or {}
    existing_params = dict(data.get("params") or {})
    if prompt != str(data.get("prompt") or ""):
        existing_params = {key: value for key, value in existing_params.items() if key in {
            "ratio", "size", "resolution", "generate_audio", "model_str", "seed", "fps", "reference_scope",
        }}
    merged = _clean_generation_params({**existing_params, **params})
    seconds = max(1, min(120, total_seconds))
    context = {key: merged.pop(key) for key in (
        "audio_mode", "scene", "scene_key", "characters", "speaker", "dialogue", "props",
        "scene_change", "continuity_notes", "continuity_reference",
    ) if key in merged}
    lyrics = str(merged.pop("lyrics", "") or "").strip()
    is_music = is_music or context.get("audio_mode") == "singing" or (not context.get("audio_mode") and bool(lyrics))
    if is_music:
        shots = _timed_shots(seconds, lyrics or _original_lyrics(prompt), prompt, is_music=True)
    elif context or shot_speech_lines("", "", source=prompt):
        shots = _story_shots([{**context, "video_prompt": prompt}], seconds)
    else:
        shots = _timed_shots(seconds, "", prompt)
    merged["duration"] = max(int(shot["duration"]) for shot in shots)
    if is_music:
        merged["generate_audio"] = True
    return {
        "type": "replace_video_node",
        "node_id": str(node.get("id")),
        "name": str(data.get("label") or "视频").strip(),
        "shots": shots,
        "params": merged,
    }


def _split_reply(actions: list[dict[str, Any]]) -> str:
    for action in actions:
        if action.get("type") not in {"create_workflow", "replace_video_node"}:
            continue
        shots = [
            shot for shot in action.get("shots") or [] if isinstance(shot, dict)
        ]
        total_seconds = sum(int(shot.get("duration") or 0) for shot in shots)
        if len(shots) < 2 or total_seconds <= 0:
            continue
        params = action.get("params") or {}
        details = [
            str(params.get("ratio") or "").strip(),
            str(params.get("size") or "").strip(),
            str(params.get("resolution") or "").strip(),
        ]
        suffix = "，".join(dict.fromkeys(item for item in details if item))
        prefix = "已创建" if action.get("type") == "create_workflow" else "已将视频拆成"
        return f"{prefix} {len(shots)} 段，共 {total_seconds} 秒" + (
            f"，{suffix}。" if suffix else "。"
        )
    return ""


def _is_music_request(text: str) -> bool:
    text = re.sub(r"(?:不要|禁止|不加|不用|不|无)(?:背景)?(?:演唱|唱歌|唱|音乐|配乐|歌词)", "", text)
    if re.search(r"对白|对话|画外音|内心独白|旁白", text) and not re.search(r"演唱|唱歌|歌曲|歌词|主题曲", text):
        return False
    return any(
        marker in text
        for marker in ("唱", "歌曲", "音乐", "歌词", "写歌", "作歌", "主题曲", "片头曲", "片尾曲", "插曲", "配乐")
    ) or bool(re.search(r"(?<![a-z])mv(?![a-z])", text, re.IGNORECASE))


def _is_gao_yao_scene(text: str) -> bool:
    return (
        "神话" in text
        and any(marker in text for marker in ("做", "生成", "复刻", "拍", "还原"))
        and bool(re.search(r"一步\s*一步.{0,24}(?:爬|最高)", text))
        and not _is_music_request(text)
    )


def _gao_yao_workflow() -> dict[str, Any]:
    scene = "秦宫内室，深夜，灯火微弱"
    image_prompt = (
        "《神话》胡歌版高要独白的改编镜头。高要身穿深色秦宫衣袍，"
        "面部带疲惫和压抑，站在烛光照不到的门边。胸像近景，侧逆光，"
        "人物面部保持可读，秦宫木柱和灯盏虚化，写实古装剧质感。"
    )
    first_prompt = "中近景。高要低头攥紧袖口，忍住颤抖，吸一口气才抬眼。镜头慢推，烛光落在半张脸上。只听呼吸和室内底噪。"
    dialogue = "我要一步一步爬到最高"
    second_prompt = (
        f"接上一段抬眼的姿势，推进到近景。高要压低声音说出‘{dialogue}’，"
        "前半句带停顿，最后几个字咬紧，眼神由隐忍变为决绝。中文对白与嘴型同步，"
        "灯光、衣袍、站位和背景保持一致。说完短暂停留，保留室内底噪。"
    )
    context = {"scene_key": "qin-palace-night", "scene": scene, "characters": ["高要"], "props": ["灯盏"]}
    return {
        "type": "create_workflow",
        "name": "神话（胡歌版）· 高要独白",
        "image_prompt": image_prompt,
        "video_prompt": second_prompt,
        "shots": [
            {**context, "label": "压住情绪", "duration": 5, "video_prompt": first_prompt,
             "audio_mode": "silent", "speaker": "", "dialogue": "", "scene_change": True},
            {**context, "label": "说出野心", "duration": 5, "video_prompt": second_prompt,
             "audio_mode": "dialogue", "speaker": "高要", "dialogue": dialogue, "scene_change": False,
             "continuity_notes": "沿用抬眼姿势、衣袍、灯位和站位，情绪从隐忍转为决绝。"},
        ],
        "params": {"ratio": "16:9", "size": "2K", "duration": 5, "resolution": "720p", "generate_audio": True},
    }


def _local_workflow(message: str) -> dict[str, Any] | None:
    """没有文本模型时也把创作请求落成一条可生成的完整分支。"""
    text = " ".join(message.split())
    if _is_gao_yao_scene(text):
        return _gao_yao_workflow()
    create_markers = ("新建一个", "新建", "做一个", "拍一个", "生成一个", "想一个", "来一个")
    media_markers = (
        "视频",
        "短片",
        "画面",
        "镜头",
        "片段",
        "动画",
        "唱歌",
        "演唱",
        "音乐",
        "主题曲",
        "MV",
    )
    if not (any(item in text for item in create_markers) or re.match(r"^(?:请|帮我)?\s*做", text)) or not any(
        item in text for item in media_markers
    ):
        return None

    concept = re.sub(
        r"^(?:请|帮我|麻烦你|直接)?\s*(?:"
        + "|".join(re.escape(item) for item in (*create_markers, "做"))
        + r")\s*",
        "",
        text,
    )
    concept = re.sub(
        r"(?:，|,)?\s*(?:新建画布|新画布|新建分支|新建项目).*$",
        "",
        concept,
    )
    concept = re.sub(r"(?:，|,)?\s*\d+\s*(?:分钟|秒).*$", "", concept)
    concept = re.sub(r"[。！!]?$", "", concept.strip())
    concept = re.sub(r"(?:的)?(?:视频|短片|画面|镜头|动画)$", "", concept).strip()
    concept = concept or "电影感短镜头"
    name = concept[:28]
    duration = _requested_duration_seconds(text) or 5
    is_song = _is_music_request(text)
    lyrics = _original_lyrics(concept) if is_song else ""
    video_prompt = (
        f"延续上游画面中{concept}的主体、造型与环境，动作自然连贯并带有音乐节奏；"
        "表演真实，镜头缓慢推进，舞台光影随节拍轻微变化，保持角色和空间一致，"
        "无突变，无文字。"
    ) if is_song else (
        f"{concept}。保持人物身份、服装、位置和光向一致，镜头跟随动作，"
        "只让正在说话的人对口型，听者以眼神回应，不添加字幕。"
    )
    action: dict[str, Any] = {
        "type": "create_workflow",
        "name": name,
        "image_prompt": (
            f"{concept}。主体与动作明确，环境细节完整，中近景构图，电影级光影，"
            "真实材质与清晰层次，9:16 竖屏，高级画面质感，画面中无文字。"
        ),
        "video_prompt": video_prompt,
        "params": {
            "ratio": "9:16",
            "size": "2K",
            "duration": min(10, duration),
            "resolution": "720p",
            "generate_audio": is_song,
        },
    }
    if is_song:
        action["lyrics"] = lyrics
        action["music_style"] = (
            "原创中文流行主题曲，情绪逐段推进，清晰人声，旋律易记，"
            "配器与画面氛围同步。"
        )
    if duration > 12:
        action["shots"] = _timed_shots(
            duration,
            lyrics,
            video_prompt,
            is_music=is_song,
        )
    return action


def _action_node_ids(message: str, graph: dict, selected: list[str]) -> list[str]:
    nodes = graph.get("nodes") or []
    if any(token in message for token in ("所有", "全部", "全画布")):
        return [
            str(node["id"])
            for node in nodes
            if node.get("type")
            in {"prompt", "image_generation", "video_generation", "audio_generation", "comfyui"}
        ]
    existing = {str(node["id"]) for node in nodes}
    selected = [node_id for node_id in selected if node_id in existing]
    if selected:
        return selected
    prompt_nodes = [
        str(node["id"]) for node in nodes if node.get("type") == "prompt"
    ]
    return prompt_nodes if len(prompt_nodes) == 1 else []


def _local_connection_sequence(graph: dict, selected: list[str]) -> list[str]:
    nodes = graph.get("nodes") or []
    if selected:
        outgoing, incoming = _edge_pairs(graph)
        pending = list(selected)
        branch: set[str] = set()
        while pending:
            current = pending.pop()
            if current in branch:
                continue
            branch.add(current)
            pending.extend(outgoing.get(current, ()))
            pending.extend(incoming.get(current, ()))
        if len(branch) > 1:
            nodes = [node for node in nodes if str(node["id"]) in branch]
    # Only infer missing connections for an unambiguous four-stage branch.
    stages = ("prompt", "image_generation", "video_generation", "output")
    groups = [[str(node["id"]) for node in nodes if node.get("type") == stage] for stage in stages]
    if any(len(group) != 1 for group in groups):
        return []
    return [group[0] for group in groups]


def _local_agent(
    message: str,
    graph: dict,
    selected_node_ids: list[str],
) -> dict[str, Any]:
    text = message.strip()
    nodes = graph.get("nodes") or []
    by_id = {str(node.get("id")): node for node in nodes}
    selected = _action_node_ids(text, graph, selected_node_ids)
    actions: list[dict[str, Any]] = []
    replies: list[str] = []

    workflow = _local_workflow(text)
    if workflow:
        return {
            "reply": (
                f"已搭好「{workflow['name']}」分支：画面提示词、首帧、视频和输出已连接。"
                "继续告诉我角色、场景、镜头或情绪，我会直接改这条分支。"
            ),
            "actions": [workflow],
            "mock": True,
        }

    if any(word in text for word in ("整理", "布局", "排版", "排一下", "做横向")):
        actions.append({"type": "layout", "mode": "compact"})
        replies.append("已按依赖顺序整理画布布局")
    if any(word in text for word in ("连线", "连好线", "连接", "串联", "排成流程")):
        ordered = _local_connection_sequence(graph, selected_node_ids)
        if ordered:
            actions.append({"type": "connect_sequence", "node_ids": ordered})
            replies.append("已按提示词、首帧、视频、输出的依赖关系检查连线")
        else:
            replies.append("当前连线顺序不明确，请选中要整理的分支节点，并说明哪些镜头需要接续")
    if (
        "提示词" in text
        and any(word in text for word in ("优化", "润色", "改写"))
        and selected
    ):
        actions.append({"type": "optimize_prompts", "node_ids": selected})
        replies.append(f"已优化 {len(selected)} 个节点的提示词")

    prompt_match = re.search(
        r"(?:提示词|画面描述|描述|文案)\s*(?:改为|改成|设为|写成)\s*[：:]?\s*(.+)$",
        text,
        flags=re.DOTALL,
    )
    if prompt_match:
        prompt = prompt_match.group(1).strip()
        prompt_nodes = [
            node_id
            for node_id in selected
            if node_id in by_id
            and by_id[node_id].get("type")
            in {"prompt", "project_asset", "image_generation", "video_generation", "audio_generation"}
        ]
        if prompt and prompt_nodes:
            for node_id in prompt_nodes:
                actions.append(
                    {"type": "update_node", "node_id": node_id, "data": {"prompt": prompt}}
                )
            replies.append(f"已改写 {len(prompt_nodes)} 个节点的提示词")

    if any(word in text for word in ("生成", "出图", "出片", "跑一下")):
        outputs = [str(node["id"]) for node in nodes if node.get("type") == "output"]
        target = outputs[0] if len(outputs) == 1 else (
            selected[0] if selected and selected[0] in by_id else ""
        )
        if target:
            actions.append({"type": "generate", "target_node_id": target})
            replies.append("已准备当前画布的增量生成摘要")
        else:
            replies.append("有多个输出时需要先明确生成目标")

    ratio = re.search(r"(16:9|9:16|1:1|4:3|3:4)", text)
    size = re.search(r"\b(1K|2K|4K)\b", text, re.IGNORECASE)
    duration = re.search(r"(\d+)\s*秒", text)
    patch: dict[str, Any] = {}
    params: dict[str, Any] = {}
    if ratio:
        params["ratio"] = ratio.group(1)
    if size:
        params["size"] = size.group(1).upper()
    if duration:
        params["duration"] = int(duration.group(1))
    if params:
        patch["params"] = params
    if patch and selected:
        for node_id in selected:
            actions.append({"type": "update_node", "node_id": node_id, "data": patch})
        replies.append("已更新所选节点的生成参数")

    return {
        "reply": "；".join(replies) + "。" if replies else (
            "我可以直接整理布局、按顺序连线、优化提示词、调整画幅/清晰度/时长，"
            "也可以准备生成。告诉我具体要改哪个节点即可。"
        ),
        "actions": actions,
        "mock": True,
    }


def _parse_json(text: str) -> dict[str, Any]:
    raw = text.strip()
    if raw.startswith("```"):
        raw = re.sub(r"^```(?:json)?\s*", "", raw, flags=re.IGNORECASE)
        raw = re.sub(r"\s*```$", "", raw)
    match = re.search(r"\{.*\}", raw, re.DOTALL)
    if not match:
        raise ValueError("模型没有返回 JSON")
    value = json.loads(match.group(0))
    if not isinstance(value, dict):
        raise ValueError("模型返回格式不正确")
    return value


def _auto_generate_target(
    message: str,
    graph: dict,
    actions: list[dict[str, Any]],
    selected_node_ids: list[str],
) -> str | None:
    """Resolve explicit run intent without turning canvas edits into paid runs."""
    text = " ".join(message.split())
    if any(
        marker in text
        for marker in (
            "不要生成",
            "先别生成",
            "不用生成",
            "不需要生成",
            "不要执行",
            "先别执行",
            "只设计",
            "仅设计",
            "先设计",
            "只搭画布",
            "只建画布",
        )
    ):
        return None
    if not re.search(
        r"(?:一键)?(?:生成|出片|出图|执行|跑一下|做一段|做出来|直接做|马上做)",
        text,
        flags=re.IGNORECASE,
    ):
        return None
    if any(action.get("type") == "generate" for action in actions):
        return None

    if any(action.get("type") == "create_workflow" for action in actions):
        # Empty target means the output created in this same action batch.
        return ""
    nodes = graph.get("nodes") or []
    outputs = [str(node.get("id")) for node in nodes if node.get("type") == "output"]
    if len(outputs) == 1:
        return outputs[0]
    if outputs:
        selected = set(selected_node_ids)
        for node_id in reversed(outputs):
            if node_id in selected:
                return node_id
    for node_id in selected_node_ids:
        node = next((item for item in nodes if str(item.get("id")) == node_id), None)
        if node and node.get("type") in {
            "image_generation",
            "video_generation",
            "audio_generation",
            "comfyui",
            "output",
        }:
            return node_id
    return None


def _append_explicit_generation(
    message: str,
    graph: dict,
    actions: list[dict[str, Any]],
    selected_node_ids: list[str],
) -> list[dict[str, Any]]:
    target = _auto_generate_target(message, graph, actions, selected_node_ids)
    if target is None:
        return actions
    return [*actions, {"type": "generate", "target_node_id": target}]


def _sanitize_actions(
    raw_actions: Any, graph: dict
) -> list[dict[str, Any]]:
    if not isinstance(raw_actions, list):
        return []
    node_ids = {str(node.get("id")) for node in graph.get("nodes") or []}
    node_by_id = {
        str(node.get("id")): node for node in graph.get("nodes") or []
    }

    def string_list(value: Any, *, item_limit: int = 20) -> list[str]:
        raw_items = value if isinstance(value, list) else re.split(
            r"[,，、]", value
        ) if isinstance(value, str) else []
        if not raw_items:
            return []
        return [
            str(item or "").strip()[:80]
            for item in raw_items
            if str(item or "").strip()
        ][:item_limit]

    clean: list[dict[str, Any]] = []
    for item in raw_actions[:20]:
        if not isinstance(item, dict):
            continue
        action_type = str(item.get("type") or "")
        if action_type not in _ACTION_TYPES:
            continue
        if action_type == "write_script":
            idea = str(item.get("idea") or "").strip()[:500]
            if not idea:
                continue
            clean_script: dict[str, Any] = {
                "type": "write_script",
                "idea": idea,
                "generate_assets": bool(item.get("generate_assets", True)),
            }
            try:
                episode_count = int(item.get("episode_count"))
            except (TypeError, ValueError):
                episode_count = None
            if episode_count is not None:
                clean_script["episode_count"] = max(1, min(200, episode_count))
            clean.append(clean_script)
        elif action_type == "create_workflow":
            image_prompt = str(
                item.get("image_prompt") or item.get("prompt") or ""
            ).strip()[:4000]
            video_prompt = str(item.get("video_prompt") or "").strip()[:4000]
            if not image_prompt and not video_prompt:
                continue
            name = str(item.get("name") or "新分支").strip()[:60] or "新分支"
            raw_params = item.get("params")
            params = (
                {
                    key: value
                    for key, value in raw_params.items()
                    if key in _WORKFLOW_PARAM_KEYS
                }
                if isinstance(raw_params, dict)
                else {}
            )
            audio_text = f"{name} {video_prompt}"
            if _is_music_request(audio_text) or any(
                marker in audio_text for marker in ("对白", "声音", "音频")
            ):
                params["generate_audio"] = True
            if "duration" in params:
                try:
                    params["duration"] = max(1, min(10, int(params["duration"])))
                except (TypeError, ValueError):
                    params.pop("duration", None)
            clean_workflow: dict[str, Any] = {
                "type": "create_workflow",
                "name": name,
                "image_prompt": image_prompt,
                "video_prompt": video_prompt,
                "params": params,
            }
            raw_assets = item.get("production_assets")
            if raw_assets:
                if not isinstance(raw_assets, list) or len(raw_assets) > 12:
                    raise ProductionPlanError("一键出片资产清单无效")
                assets = []
                keys: set[str] = set()
                for asset in raw_assets:
                    if not isinstance(asset, dict):
                        raise ProductionPlanError("一键出片资产格式无效")
                    key = str(asset.get("key") or "").strip()
                    prompt = str(asset.get("image_prompt") or "").strip()[:4000]
                    if not re.fullmatch(r"[a-zA-Z0-9_-]{1,48}", key) or key in keys or not prompt or asset.get("kind") not in {"character", "scene", "prop"}:
                        raise ProductionPlanError("一键出片资产缺少有效编号、类型或提示词")
                    keys.add(key)
                    assets.append({"key": key, "label": str(asset.get("label") or key)[:80], "kind": asset["kind"], "image_prompt": prompt})
                clean_workflow["production_assets"] = assets
            lyrics = str(item.get("lyrics") or "").strip()[:4000]
            music_style = str(item.get("music_style") or "").strip()[:1000]
            if lyrics:
                clean_workflow["lyrics"] = lyrics
            if music_style:
                clean_workflow["music_style"] = music_style
            raw_shots = item.get("shots")
            if isinstance(raw_shots, list):
                shots = []
                for raw_index, raw_shot in enumerate(raw_shots):
                    if not isinstance(raw_shot, dict):
                        continue
                    shot_lyrics = str(raw_shot.get("lyrics") or "").strip()[:4000]
                    shot_prompt = str(raw_shot.get("video_prompt") or "").strip()[:4000]
                    if not shot_lyrics and not shot_prompt:
                        continue
                    shot: dict[str, Any] = {
                        "label": (
                            str(raw_shot.get("label") or "").strip()[:60]
                            or f"第 {raw_index + 1} 段"
                        ),
                        "lyrics": shot_lyrics,
                        "video_prompt": shot_prompt,
                    }
                    if raw_assets:
                        refs = list(dict.fromkeys(string_list(raw_shot.get("reference_keys"))))
                        image_prompt = str(raw_shot.get("image_prompt") or "").strip()[:4000]
                        if not image_prompt or not refs or len(refs) > 8 or any(key not in keys for key in refs):
                            raise ProductionPlanError("分镜缺少构图提示词或引用了不存在的资产；未提交生成")
                        shot.update(image_prompt=image_prompt, reference_keys=refs)
                    try:
                        duration = max(
                            1, min(10, int(raw_shot.get("duration") or 5))
                        )
                    except (TypeError, ValueError):
                        duration = 5
                    shot["duration"] = duration
                    scene_key = str(raw_shot.get("scene_key") or "").strip()[:80]
                    if scene_key:
                        shot["scene_key"] = scene_key
                    scene = str(raw_shot.get("scene") or "").strip()[:2000]
                    if scene:
                        shot["scene"] = scene
                    characters = string_list(raw_shot.get("characters"))
                    if characters:
                        shot["characters"] = characters
                    speaker = str(raw_shot.get("speaker") or "").strip()[:80]
                    audio_mode = str(raw_shot.get("audio_mode") or "").strip().lower()
                    if audio_mode in {
                        "singing",
                        "dialogue",
                        "voiceover",
                        "silent",
                    }:
                        shot["audio_mode"] = audio_mode
                    dialogue = str(raw_shot.get("dialogue") or "").strip()[:2000]
                    cues = shot_speech_lines(speaker, dialogue, audio_mode, source=shot["video_prompt"], characters=characters)
                    if cues:
                        params["generate_audio"] = True
                        speaker = single_voice_owner(cues)
                        if all(line.kind != "dialogue" for line in cues):
                            shot["audio_mode"] = "voiceover"
                        elif audio_mode == "voiceover":
                            shot["audio_mode"] = "dialogue"
                        if not dialogue or (dialogue not in shot_prompt and all(cue.text in shot_prompt for cue in cues)):
                            dialogue = cues[0].text if len(cues) == 1 else ""
                    if speaker:
                        shot["speaker"] = speaker
                    if dialogue:
                        shot["dialogue"] = dialogue
                    props = string_list(raw_shot.get("props"))
                    if props:
                        shot["props"] = props
                    if isinstance(raw_shot.get("scene_change"), bool):
                        shot["scene_change"] = raw_shot["scene_change"]
                    continuity_notes = str(
                        raw_shot.get("continuity_notes") or ""
                    ).strip()[:2000]
                    if continuity_notes:
                        shot["continuity_notes"] = continuity_notes
                    shots.append(shot)
                    if len(shots) == 12:
                        break
                if shots:
                    clean_workflow["shots"] = shots
                    if any(
                        shot.get("speaker")
                        or shot.get("dialogue")
                        or shot.get("lyrics")
                        for shot in shots
                    ):
                        params["generate_audio"] = True
                        clean_workflow["params"] = params
            if raw_assets and not clean_workflow.get("shots"):
                raise ProductionPlanError("一键出片缺少有效分镜；未提交生成")
            clean.append(clean_workflow)
        elif action_type == "layout":
            mode = str(item.get("mode") or "compact")
            clean.append(
                {"type": "layout", "mode": mode if mode in {"compact", "wide"} else "compact"}
            )
        elif action_type == "connect_sequence":
            ids = [
                str(node_id)
                for node_id in item.get("node_ids") or []
                if str(node_id) in node_ids
            ]
            if len(ids) >= 2:
                clean.append({"type": "connect_sequence", "node_ids": ids})
        elif action_type == "optimize_prompts":
            ids = [
                str(node_id)
                for node_id in item.get("node_ids") or []
                if str(node_id) in node_ids
                and node_by_id[str(node_id)].get("type")
                in {"prompt", "project_asset", "image_generation", "video_generation", "audio_generation"}
            ]
            if ids:
                clean.append({"type": "optimize_prompts", "node_ids": ids[:20]})
        elif action_type == "update_node":
            node_id = str(item.get("node_id") or "")
            data = item.get("data")
            if node_id in node_ids and isinstance(data, dict):
                allowed = {
                    key: value
                    for key, value in data.items()
                    if key in {"prompt", "label", "model_str", "params"}
                }
                if allowed:
                    clean.append(
                        {"type": "update_node", "node_id": node_id, "data": allowed}
                    )
        elif action_type == "add_node":
            node_type = str(item.get("node_type") or "")
            if node_type in _NODE_TYPES:
                raw_data = item.get("data")
                data = (
                    {
                        key: value
                        for key, value in raw_data.items()
                        if key
                        in {
                            "prompt",
                            "label",
                            "model_str",
                            "params",
                            "connection_pool",
                        }
                    }
                    if isinstance(raw_data, dict)
                    else {}
                )
                clean.append(
                    {"type": "add_node", "node_type": node_type, "data": data}
                )
        elif action_type == "generate":
            target = str(item.get("target_node_id") or "")
            if target in node_ids and node_by_id[target].get("type") in {
                "image_generation",
                "video_generation",
                "audio_generation",
                "comfyui",
                "output",
            }:
                clean.append({"type": "generate", "target_node_id": target})
        elif action_type == "select_node":
            node_id = str(item.get("node_id") or "")
            if node_id in node_ids:
                clean.append({"type": "select_node", "node_id": node_id})
    return clean


async def canvas_agent_reply(
    session: AsyncSession,
    *,
    graph: dict,
    message: str,
    selected_node_ids: list[str],
    model_str: str | None,
    history: list[dict[str, str]] | None = None,
    project_title: str = "",
    available_workflows: list[dict] | None = None,
) -> dict[str, Any]:
    music_clarification = _theme_song_clarification(message)
    if music_clarification is not None:
        return music_clarification
    message = _theme_follow_up_message(message, history)
    quality_u30 = is_production_request(message) and bool(re.search(r"(?<![a-z0-9])U30(?![a-z0-9])", message, re.IGNORECASE))
    u30 = next((item for item in available_workflows or [] if item.get("quality_u30")), None) if quality_u30 else None
    if quality_u30 and u30 is None:
        return {"reply": "当前账号还没有 H3 U30 质量工作流，请在 ComfyUI 设置中导入后再生成。", "actions": [], "mock": False}
    script_action = _script_action(message)
    if script_action is not None and not is_production_request(message):
        return {
            "reply": (
                "我会先把这段想法写成可拍剧本，再同步分析角色、场景和道具；"
                "资产图完成后会直接出现在画布上。"
            ),
            "actions": [script_action],
            "mock": False,
        }
    fallback = _local_agent(message, graph, selected_node_ids)
    operation = _cancel_or_delete_actions(message, graph)
    if operation is not None:
        return operation
    requested_duration = _requested_duration_seconds(message)
    is_music_request = _is_music_request(message)
    entry = await resolve(session, model_str, scene="text_generation")
    client = get_ark_client(entry.provider_key if entry else None)
    if entry is None or not client.enabled:
        if is_production_request(message):
            return {"reply": "一键整片需要可用的文本模型来规划资产与分镜；当前未连接，未提交生成。", "actions": [], "mock": True}
        fallback_actions = _prepare_actions(
            list(fallback.get("actions") or []),
            message,
            requested_duration,
            is_music=is_music_request,
            graph=graph,
            selected_node_ids=selected_node_ids,
        )
        fallback_actions = _append_explicit_generation(
            message,
            graph,
            fallback_actions,
            selected_node_ids,
        )
        return {
            **fallback,
            "reply": _split_reply(fallback_actions) or fallback.get("reply"),
            "actions": fallback_actions,
        }

    system = """你是 ShotFilm 的项目画布导演 Agent。你既负责规划镜头，也负责把计划真正落到画布。
只返回严格 JSON，不要 markdown。
返回格式：
{"reply":"给用户的一句中文说明","actions":[...]}

允许的动作：
{"type":"write_script","idea":"用户要写的剧本想法","episode_count":1,"generate_assets":true}
{"type":"create_workflow","name":"分支名","image_prompt":"完整画面提示词","video_prompt":"完整视频提示词","lyrics":"音乐类必填的原创中文歌词","music_style":"音乐类必填的明确风格","shots":[{"label":"第 1 段","duration":10,"lyrics":"本段歌词","audio_mode":"singing|dialogue|voiceover|silent","video_prompt":"含画面、表演、运镜、灯光、转场、连续性的完整提示词","scene_key":"scene-1","scene":"当前场景与时间地点","characters":["在场角色"],"speaker":"本镜唯一主说话人，无对白则为空","dialogue":"本镜台词，无对白则为空","props":["本镜关键道具"],"scene_change":true,"continuity_notes":"人物、服装或道具相对上一镜发生了什么变化"}],"params":{"ratio":"9:16","size":"2K","duration":5,"resolution":"720p","generate_audio":true}}
{"type":"layout","mode":"compact|wide"}
{"type":"connect_sequence","node_ids":["..."]}
{"type":"optimize_prompts","node_ids":["..."]}
{"type":"update_node","node_id":"...","data":{"prompt":"...","label":"...","model_str":"...","params":{}}}
{"type":"add_node","node_type":"prompt|image_generation|video_generation|audio_generation|comfyui|output","data":{}}
{"type":"generate","target_node_id":"..."}
{"type":"select_node","node_id":"..."}

创作规则：
- 用户要求“写剧本 / 创作故事 / 改编成短剧”时，返回且只返回一个 write_script 动作；它会把剧本写入工作台，并继续提取角色、场景、道具和资产图。不要把写剧本误做成镜头生成。
- 用户说“新建画布 / 做一个 / 拍一个 / 想一个 …视频”，或要求一条当前画布没有的新镜头时，优先用一个 create_workflow 原子动作完成整条分支，不要拆成多次 add_node。
- 对“做某部作品的经典片段”，先根据作品名、版本、角色或台词线索识别具体情节，把表演节拍、说话人、镜头和接戏关系写进 shots。演员姓名中的字不代表音乐指令。地点或机位缺少可靠依据时，可安排改编调度，不要声称还原原剧镜头。
- “神话（胡歌版）”配合“一步一步爬到最高”指高要的独白。以高要的隐忍与决绝为主轴，按对白场景处理；用户提供的这句台词写入实际开口镜头。
- 用户没有指定时长时，音乐、唱歌和 MV 类工作流默认按 60 秒规划，普通视频沿用简洁合理的短时长，不要自行放大到 120 秒等未要求的长度。
- 不要只返回节点类型。image_prompt 必须是可直接生图的完整提示：主体、外观、动作、环境、构图、光线、镜头与风格；video_prompt 必须写清连续动作、表演、镜头运动、节奏和需要保持的一致性。
- 对“狗唱歌”这类简短想法，主动补足合理细节，例如品种与造型、舞台环境、麦克风、灯光、景别和动作；不要先追问显而易见的信息。
- 当题材是“剑来”或明确提到剑气长城、骊珠洞天、落魄山时，要理解成东方仙侠与少年剑修语境：优先使用风雪长城、青衫旧袍、古剑、烽火、云海和克制坚定的演唱表演；不要自作主张放回现代舞台。可以捕捉题材气质，但不得照搬原作品台词或歌词。
- 用户要声音时设置 generate_audio=true，并在 video_prompt 写清声源和时机。仅画内对白、演唱要求对应人物口型同步，画外声不驱动画面人物的嘴型。
- 当用户只提出某部已有作品的“主题曲 / 片头曲 / 片尾曲 / 插曲 / BGM”时，不要擅自创作或替换原歌；返回空 actions，说明可上传有授权的音频，或让用户明确选择“原创同风格”。只有用户明确要求原创、自己写或同风格原创时才提供新歌词和 music_style；不得复用现成歌曲的歌词或旋律。
- 原创音乐、唱歌和 MV 类请求必须提供中文歌词和明确的 music_style；每段 shots[].lyrics 必须非空。
- 用户指定总时长超过 10 秒时，必须自动拆成多个视频节点，禁止把 12 秒或 60 秒写进单个节点；params.duration 始终为 1..10 秒，用 shots 按每段最多 10 秒拆分，最多 12 段，并保证各段时长之和等于用户要求的总时长。
- 用户明确提到 9:16、16:9、1:1、1K、2K、4K、720p 或 1080p 时，必须写入 create_workflow 或 update_node 的 params；提示词里的时长必须使用拆分后的真实单段时长，不能与 params.duration 冲突。
- shots 中的每一项必须包含 label、duration、lyrics、audio_mode、video_prompt、scene_key、scene、characters、speaker、dialogue、props、scene_change、continuity_notes；video_prompt 要分别写清画面、表演、运镜、灯光、转场和连续性，不能只写“唱歌”或“继续”。
- 歌曲、主题曲、MV 和演唱镜头必须设置 audio_mode=singing，并在 video_prompt 明确“角色必须按旋律唱出歌词，不是朗读、念白、朗诵或普通说话”，同时写出伴奏、节拍和演唱情绪；普通对白设置 audio_mode=dialogue；画外旁白设置 voiceover；无人声镜头设置 silent。
- 画内对白每镜只允许一个主说话人。多人轮流对话要按发言顺序拆镜，speaker 写本镜唯一开口的人，dialogue 写本镜实际台词，其他人物闭口倾听。
- 内心独白、心声、OS、旁白和广播保留原声和原词，audio_mode=voiceover。speaker 仅表示音色归属，video_prompt 用眼神或动作表现，全员闭口、不对口型、不出字幕。画内对白和画外音分别拆镜。
- 同一场景沿用相同 scene_key；只有 scene_key 相同且 scene_change=false 的相邻镜头才允许接上一镜尾帧。换地点、换时间或换空间时 scene_change=true，并填写新的 scene、characters 和 props。
- 角色增减、服装变化、道具出现/消失/损坏或位置变化时，必须在 continuity_notes 明确写“从什么状态变为什么状态”；props 只列本镜真实可见的道具，不得延续已经消失的道具。
- 无对白或纯音乐镜头把 speaker、dialogue 设为空字符串，但仍要填写 characters、scene_key、scene、props 和 scene_change。
- 如果当前画布已有空白起步链，create_workflow 会自动填入那条链；如果已有其他内容，则新建独立分支并连接。
- 用户说“细节完善 / 继续优化 / 连好线”时，先根据当前画布和最近对话判断刚创建或选中的分支，直接修改这条分支的真实节点；不要重复创建一整条新分支。
- 普通“生成 / 出片 / 执行”动作必须指向这条分支最终的 output 节点，让整条视频链完整执行；只有用户明确说“第 N 段 / 首段 / 这一段”时才指向单个视频节点。
- 修改提示词时必须给出完整的新文本，不要只说“优化了”。
- 只有在确实需要补充关键事实、且不同选择会明显改变成片时才追问；否则自行做专业决定。

画布规则：
- 只能引用下方真实节点 id，不能编造 id。
- 只连接与请求有关、顺序明确的节点。不要把整个画布或不同分支的节点按列表顺序串起来。
- 用户要求布局、连线、调整参数、触发生成时，使用对应动作。
- 不确定时 actions 返回空数组，并在 reply 中说明需要用户补充什么。
- reply 只写用户需要知道的结果或下一步，不逐个复述动作，不解释内部 JSON 协议。
- 用户明确要求取消、删除或移除刚才的分支时可以执行；不要自行删除与请求无关的节点。
"""
    try:
        skills = _canvas_skills(message)
        if u30:
            system += "\nU30 质量档：用 create_workflow 创建新的整片分支。连续同场的镜头使用相同 scene_key，scene_change=false；明确写前镜结束状态和本镜从该状态开始。每镜的 video_prompt 给出具体动作、机位和声音，最终六段格式由执行前编译器生成。"
        skill_context = ""
        if skills:
            skill_context = (
                "\n\n本轮创作 Skill。仅补充创作方法，仍须遵循上方画布动作、输出格式和用户要求。\n"
                + "\n\n".join(content for _, content in skills)
            )
        result = await ark_chat(
            client,
            model=entry.upstream_model,
            messages=[
                {
                    "role": "system",
                    "content": (
                        system
                        + skill_context
                        + ("\n\n本账号可选择的 ComfyUI 工作流（仅使用这些真实编号）：\n" + json.dumps(available_workflows, ensure_ascii=False) if available_workflows else "")
                        + f"\n\n项目：{project_title or '未命名项目'}"
                        + "\n\n最近对话：\n"
                        + _history_summary(history)
                        + "\n\n当前画布：\n"
                        + _node_summary(graph, selected_node_ids)
                    ),
                },
                {
                    "role": "user",
                    "content": (
                        f"当前选中节点：{selected_node_ids}\n"
                        f"用户要求：{message}"
                    ),
                },
            ],
            temperature=0.45,
            max_tokens=9000 if any(name == "一键出片" for name, _ in skills) else 3200,
            json_mode=True,
            disable_thinking=True,
            timeout_sec=60,
        )
        parsed = _parse_json(result.text or "")
        reply = str(parsed.get("reply") or "").strip()
        actions = _sanitize_actions(parsed.get("actions"), graph)
        if any(name == "一键出片" for name, _ in skills) and any(
            action.get("type") == "create_workflow" and not action.get("production_assets")
            for action in actions
        ):
            raise ProductionPlanError("整片规划缺少角色、场景资产清单，请重新规划；未提交简化流程")
        used_fallback = False
        if _is_gao_yao_scene(message) and not any(
            action.get("type") == "create_workflow"
            and any(
                shot.get("audio_mode") == "dialogue"
                and shot.get("speaker") == "高要"
                and "一步" in str(shot.get("dialogue") or "")
                for shot in action.get("shots") or []
            )
            for action in actions
        ):
            actions = list(fallback.get("actions") or [])
            reply = str(fallback.get("reply") or "")
            used_fallback = True
        actions = _prepare_actions(
            actions,
            message,
            requested_duration,
            is_music=is_music_request,
            graph=graph,
            selected_node_ids=selected_node_ids,
        )
        if u30:
            plans = [action for action in actions if action.get("type") == "create_workflow"]
            if not plans and actions:
                raise ProductionPlanError("U30 一键整片需要新的分镜分支，请提供本次故事与时长。")
            for action in plans:
                action["params"].update(video_model=f"__comfy_workflow__:{u30['id']}", connection_pool="remote")
                previous = None
                for shot in action["shots"]:
                    scene = shot.get("scene_key")
                    # U30 把上镜当参考图，不强制用作首帧。
                    if (previous and scene and scene == previous.get("scene_key")
                            and not shot_cut_reason(previous, {**shot, "continuity_reference": True})):
                        shot["continuity_reference"] = True
                    previous = shot
        try:
            await compile_production_h3(actions, available_workflows or [], client, entry.upstream_model)
        except ValueError as exc:
            raise ProductionPlanError(str(exc)) from exc
        actions = _append_explicit_generation(
            message,
            graph,
            actions,
            selected_node_ids,
        )
        if not reply and not actions:
            return fallback
        return {
            "reply": _split_reply(actions) or reply or "已处理画布请求。",
            "actions": actions,
            "mock": used_fallback,
            "skills_used": [name for name, _ in skills] if not used_fallback else [],
        }
    except ProductionPlanError as exc:
        return {"reply": str(exc), "actions": [], "mock": False, "skills_used": ["一键出片"]}
    except Exception:  # noqa: BLE001 - 画布聊天失败时仍保留本地动作能力
        if is_production_request(message):
            return {"reply": "整片规划未完成，请重试；未创建简化替代流程，也未提交生成。", "actions": [], "mock": True}
        fallback_actions = _prepare_actions(
            list(fallback.get("actions") or []),
            message,
            requested_duration,
            is_music=is_music_request,
            graph=graph,
            selected_node_ids=selected_node_ids,
        )
        fallback_actions = _append_explicit_generation(
            message,
            graph,
            fallback_actions,
            selected_node_ids,
        )
        return {
            **fallback,
            "reply": _split_reply(fallback_actions) or fallback.get("reply"),
            "actions": fallback_actions,
        }
