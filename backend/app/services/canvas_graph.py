"""项目画布的图校验、增量签名和运行预览。"""

from __future__ import annotations

import hashlib
import json
import math
import re
from collections import defaultdict, deque
from typing import Any

from app.services.asset_aliases import opposite_scene_light, scene_period, scene_variant
from app.services.dialogue import is_empty_cast

NODE_TYPES = {
    "prompt",
    "project_asset",
    "image_generation",
    "video_generation",
    "audio_generation",
    "comfyui",
    "output",
    "group",
    "note",  # 11-24 注释节点：只放说明文字，不连线、不生成
}

OUTPUT_SUFFIXES = ("-output", ":output", "output")
RUNNABLE_TYPES = {
    "image_generation",
    "video_generation",
    "audio_generation",
    "comfyui",
    "output",
}
PASSIVE_TYPES = {"prompt", "project_asset", "group", "note"}

# 只限制真正会执行的数据流；分组节点独立存在，不参与连线。
COMPATIBLE = {
    "prompt": {"image_generation", "video_generation", "audio_generation", "comfyui"},
    "project_asset": {"image_generation", "video_generation", "audio_generation", "comfyui"},
    "image_generation": {
        "image_generation",
        "video_generation",
        "comfyui",
        "output",
    },
    "video_generation": {
        "image_generation",
        "video_generation",
        "comfyui",
        "output",
    },
    "audio_generation": {"video_generation"},
    "comfyui": {"image_generation", "video_generation", "output"},
    "output": set(),
    "group": set(),
    "note": set(),
}


def shot_cut_reason(previous: dict, current: dict) -> str:
    """仅用明确的分镜资料判断接戏，缺字段的旧画布仍能续拍。"""
    if current.get("scene_change") is True or current.get("transition_type") in ("scene_change", "time_jump"):
        return "scene_change"
    old_key, new_key = (str(item.get("scene_key") or "").strip() for item in (previous, current))
    if old_key and new_key and old_key != new_key:
        return "scene_change"
    # 「内景」「EXT.」表明拍摄环境，不能用它们来判定两处地点相同。
    if not old_key or not new_key or old_key.lower().rstrip(".") in {"内景", "外景", "内", "外", "日", "夜", "int", "ext"}:
        places = [str(item.get("scene_name") or item.get("scene") or "").strip().removeprefix("@").strip().removesuffix("。")
                  for item in (previous, current)]
        if all(places) and scene_variant(places[0])[0] != scene_variant(places[1])[0]:
            return "scene_change"
    times = [scene_period(item.get("scene_time")) for item in (previous, current)]
    if (all(times) and times[0] != times[1]) or opposite_scene_light(previous, current):
        return "scene_change"

    def cast(shot: dict) -> set[str]:
        names = shot.get("characters")
        if not isinstance(names, list):
            return set()
        return {str(name or "").strip().removeprefix("@").strip() for name in names} - {""}

    before, after = cast(previous), cast(current)
    # 允许新人从镜外入画。双人切单人时，上镜尾帧还带着离场的人，不能当作本镜首帧。
    if is_empty_cast(after) and not is_empty_cast(before):
        return "cast_change"
    if before and after and before - after and (before.isdisjoint(after) or not current.get("continuity_reference")):
        return "cast_change"
    return ""


def starter_graph() -> dict:
    return {
        "nodes": [
            {
                "id": "prompt-1",
                "type": "prompt",
                "position": {"x": 40, "y": 170},
                "data": {
                    "label": "提示词",
                    "prompt": "",
                    "params": {},
                    "status": "idle",
                },
            },
            {
                "id": "image-1",
                "type": "image_generation",
                "position": {"x": 420, "y": 170},
                "data": {
                    "label": "图像生成",
                    "params": {"size": "2K", "ratio": "9:16"},
                    "status": "idle",
                },
            },
            {
                "id": "video-1",
                "type": "video_generation",
                "position": {"x": 800, "y": 170},
                "data": {
                    "label": "视频生成",
                    "params": {"duration": 5, "resolution": "720p", "ratio": "9:16"},
                    "status": "idle",
                },
            },
            {
                "id": "output-1",
                "type": "output",
                "position": {"x": 1180, "y": 170},
                "data": {"label": "成片输出", "status": "idle"},
            },
        ],
        "edges": [
            {
                "id": "e-prompt-image",
                "source": "prompt-1",
                "target": "image-1",
                "source_handle": "out",
                "target_handle": "in",
            },
            {
                "id": "e-image-video",
                "source": "image-1",
                "target": "video-1",
                "source_handle": "out",
                "target_handle": "in",
            },
            {
                "id": "e-video-output",
                "source": "video-1",
                "target": "output-1",
                "source_handle": "out",
                "target_handle": "in",
            },
        ],
        "viewport": {"x": 20, "y": 20, "zoom": 0.9},
    }


def blank_graph() -> dict:
    return {
        "nodes": [],
        "edges": [],
        "viewport": {"x": 0, "y": 0, "zoom": 1},
    }


STARTER_NODE_TYPES = {
    "prompt-1": "prompt",
    "image-1": "image_generation",
    "video-1": "video_generation",
    "output-1": "output",
}


def strip_untouched_starter(graph: dict) -> dict:
    """11-26：有剧本的项目不要入门模板（提示词 → 图像生成 → 视频生成 → 成片输出 4 个空节点）。

    只去掉「完全没动过」的那一组：4 个 id 和类型都对、提示词是空的、没出过图 / 视频、没在跑，
    而且没有和别的节点连线。用户动过任何一个（写了字、出过东西、连到别处），整组原样保留。
    """
    nodes = graph.get("nodes") or []
    edges = graph.get("edges") or []
    by_id = {str(n.get("id")): n for n in nodes if isinstance(n, dict)}
    for node_id, node_type in STARTER_NODE_TYPES.items():
        node = by_id.get(node_id)
        if node is None or node.get("type") != node_type:
            return graph
        data = node.get("data") if isinstance(node.get("data"), dict) else {}
        if str(data.get("prompt") or "").strip():
            return graph
        if data.get("asset_id") or data.get("run_state") or data.get("asset_ids"):
            return graph
        if str(data.get("status") or "idle") not in ("idle", "pending"):
            return graph
    ids = set(STARTER_NODE_TYPES)
    for edge in edges:
        if not isinstance(edge, dict):
            continue
        ends = {str(edge.get("source") or ""), str(edge.get("target") or "")}
        if ends & ids and not ends <= ids:
            return graph
    return {
        **graph,
        "nodes": [n for n in nodes if not (isinstance(n, dict) and str(n.get("id")) in ids)],
        "edges": [
            e for e in edges
            if not (isinstance(e, dict) and {str(e.get("source") or ""), str(e.get("target") or "")} <= ids)
        ],
    }


def normalize_graph(raw: object) -> dict:
    graph = raw if isinstance(raw, dict) else {}
    nodes = graph.get("nodes")
    edges = graph.get("edges")
    viewport = graph.get("viewport")
    return {
        "nodes": nodes if isinstance(nodes, list) else [],
        "edges": edges if isinstance(edges, list) else [],
        "viewport": viewport if isinstance(viewport, dict) else {"x": 0, "y": 0, "zoom": 1},
    }


def validate_graph(graph: dict) -> None:
    nodes = graph.get("nodes") or []
    edges = graph.get("edges") or []
    node_by_id: dict[str, dict] = {}
    for node in nodes:
        if not isinstance(node, dict):
            raise ValueError("节点格式不正确")
        node_id = str(node.get("id") or "")
        node_type = str(node.get("type") or "")
        if not node_id or node_id in node_by_id:
            raise ValueError("节点 id 不能为空或重复")
        if node_type not in NODE_TYPES:
            raise ValueError(f"不支持的节点类型：{node_type}")
        if not isinstance(node.get("data", {}), dict):
            raise ValueError("节点参数必须是对象")
        data = node.get("data", {})
        params = data.get("params")
        if params is not None and not isinstance(params, dict):
            raise ValueError(f"「{data.get('label') or node_id}」的节点设置格式不正确")
        node_by_id[node_id] = node

    seen_edges: set[str] = set()
    adjacency: dict[str, list[str]] = defaultdict(list)
    indegree = {node_id: 0 for node_id in node_by_id}
    for edge in edges:
        if not isinstance(edge, dict):
            raise ValueError("连线格式不正确")
        edge_id = str(edge.get("id") or "")
        source = str(edge.get("source") or "")
        target = str(edge.get("target") or "")
        if not edge_id or edge_id in seen_edges:
            raise ValueError("连线 id 不能为空或重复")
        seen_edges.add(edge_id)
        if source not in node_by_id or target not in node_by_id:
            raise ValueError("连线必须指向画布里的节点")
        if source == target:
            raise ValueError("节点不能连接自己")
        source_type = node_by_id[source]["type"]
        target_type = node_by_id[target]["type"]
        if target_type not in COMPATIBLE.get(source_type, set()):
            raise ValueError(f"{source_type} 不能连接到 {target_type}")
        if edge.get("role") == "voice_reference" and (
            target_type != "video_generation" or not is_audio_source(node_by_id[source])
        ):
            raise ValueError("角色音色只能从音频节点连接到视频生成节点")
        adjacency[source].append(target)
        indegree[target] += 1

    queue = deque(node_id for node_id, degree in indegree.items() if degree == 0)
    visited = 0
    while queue:
        source = queue.popleft()
        visited += 1
        for target in adjacency[source]:
            indegree[target] -= 1
            if indegree[target] == 0:
                queue.append(target)
    if visited != len(node_by_id):
        raise ValueError("画布不能包含循环连接")


def topological_order(graph: dict) -> list[str]:
    nodes = {node["id"]: node for node in graph.get("nodes") or []}
    indegree = {node_id: 0 for node_id in nodes}
    children: dict[str, list[str]] = defaultdict(list)
    for edge in graph.get("edges") or []:
        children[edge["source"]].append(edge["target"])
        indegree[edge["target"]] += 1
    queue = deque(node_id for node_id, degree in indegree.items() if degree == 0)
    out: list[str] = []
    while queue:
        node_id = queue.popleft()
        out.append(node_id)
        for child in children[node_id]:
            indegree[child] -= 1
            if indegree[child] == 0:
                queue.append(child)
    return out


def choose_output(graph: dict, requested: str | None = None) -> str:
    nodes = graph.get("nodes") or []
    by_id = {node["id"]: node for node in nodes}
    if requested:
        node = by_id.get(requested)
        if node is None:
            raise ValueError("生成目标不在当前画布里")
        if node.get("type") not in RUNNABLE_TYPES | {"output"}:
            raise ValueError("生成目标必须是图像、视频、音频、ComfyUI 或输出节点")
        return requested
    outputs = [node["id"] for node in nodes if node.get("type") == "output"]
    if not outputs:
        raise ValueError("画布还没有输出节点")
    if len(outputs) > 1:
        raise ValueError("画布有多个输出，请先选择生成目标")
    return outputs[0]


# 一次批量生成最多选多少个目标节点（生成要花钱，避免一下点太多）
MAX_BATCH_TARGETS = 20


def choose_outputs(graph: dict, requested: list[str] | None) -> list[str]:
    """批量生成：逐个校验目标节点，去重并保持顺序。"""
    targets: list[str] = []
    for node_id in requested or []:
        if not node_id or node_id in targets:
            continue
        targets.append(choose_output(graph, node_id))
    if not targets:
        raise ValueError("请先选择要生成的节点")
    if len(targets) > MAX_BATCH_TARGETS:
        raise ValueError(f"一次最多批量生成 {MAX_BATCH_TARGETS} 个节点")
    return targets


def parent_ids(graph: dict) -> dict[str, list[str]]:
    parents: dict[str, list[str]] = defaultdict(list)
    for edge in graph.get("edges") or []:
        parents[edge["target"]].append(edge["source"])
    return parents


def _upstream_ids(parents: dict[str, list[str]], targets: list[str]) -> set[str]:
    out = set(targets)
    stack = list(targets)
    while stack:
        node_id = stack.pop()
        for parent in parents.get(node_id, []):
            if parent not in out:
                out.add(parent)
                stack.append(parent)
    return out


def ancestor_ids(graph: dict, target_id: str) -> set[str]:
    return _upstream_ids(parent_ids(graph), [target_id])


def _canonical(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def _signature_payload(node: dict, *, has_tail_frame: bool = False) -> dict:
    data = dict(node.get("data") or {})
    if node.get("type") == "prompt":
        # Text box dimensions are layout, not generation inputs.
        data.pop("width", None)
        data.pop("height", None)
    for key in (
        "status",
        "run_state",
        "last_run",
        "error",
        "mediaPrompt",
        "previewUrl",
        "preview_url",
        "outputUrl",
        "output_url",
        "audioUrl",
        "audio_url",
    ):
        data.pop(key, None)
    payload = {"type": node.get("type"), "data": data}
    if node.get("type") == "output":
        # 合成算法变化时必须只让输出节点失效，不重跑已完成的生成节点。
        payload["implementation"] = "compose.v2"
    if node.get("type") == "video_generation":
        params = data.get("params") or {}
        singing = params.get("audio_mode") == "singing"
        if singing and has_tail_frame:
            payload["implementation"] = "singing.v3+continuity.v3"
        elif singing:
            payload["implementation"] = "singing.v3"
        elif has_tail_frame:
            # 旧版接戏同时塞首帧参考，模型会重新构图；升级后必须按新链路重跑。
            payload["implementation"] = "continuity.v3"
    return payload


def is_video_source(node: dict) -> bool:
    return node.get("type") == "video_generation" or (node.get("data") or {}).get("asset_kind") == "video"


def is_audio_source(node: dict) -> bool:
    return node.get("type") == "audio_generation" or (
        node.get("type") == "project_asset" and (node.get("data") or {}).get("asset_kind") == "audio"
    )


def _cut_inputs(graph: dict, nodes: dict[str, dict]) -> dict[str, tuple[str, str]]:
    """换场/换人后只保留切镜原因，不把未采用的上镜画面算进本镜缓存。"""
    links: dict[str, list[dict]] = defaultdict(list)
    for edge in graph.get("edges") or []:
        if nodes[edge["target"]]["type"] == "video_generation" and is_video_source(nodes[edge["source"]]):
            links[edge["target"]].append(edge)
    cuts = {}
    for target, edges in links.items():
        if len(edges) != 1 or edges[0].get("role") not in (None, "", "tail_frame"):
            continue
        source = edges[0]["source"]
        if nodes[source]["type"] == "video_generation":
            prior = (nodes[source].get("data") or {}).get("params") or {}
            current = (nodes[target].get("data") or {}).get("params") or {}
            if reason := shot_cut_reason(prior, current):
                cuts[target] = (source, reason)
    return cuts


def graph_signatures(graph: dict) -> dict[str, str]:
    graph = _with_shot_headers(graph)
    nodes = {node["id"]: node for node in graph.get("nodes") or []}
    return _signature_sets(graph, nodes, _cut_inputs(graph, nodes))[0]


def _signature_sets(graph: dict, nodes: dict[str, dict], cuts: dict[str, tuple[str, str]]) -> tuple[dict, dict]:
    parents: dict[str, list[tuple[str, str]]] = defaultdict(list)
    tail_targets: set[str] = set()
    song_targets: set[str] = set()
    for edge in graph.get("edges") or []:
        role = str(edge.get("role") or "")
        source_video = is_video_source(nodes.get(edge["source"], {}))
        target_type = nodes.get(edge["target"], {}).get("type")
        # 旧任务把指定的首尾图混入普通参考图，不能复用那次结果。
        if target_type == "video_generation" and not source_video and role in ("first_frame", "tail_frame"):
            role += ".image.v2"
        if role == "voice_reference":
            role += "." + str(edge.get("voice_actor") or "").strip()
        elif is_audio_source(nodes[edge["source"]]):
            song_targets.add(edge["target"])
        parents[edge["target"]].append((edge["source"], role))
        if (
            source_video
            and target_type == "video_generation"
            and edge.get("role") in (None, "", "tail_frame")
        ):
            tail_targets.add(edge["target"])
    # 合片、跨镜共用的歌曲时间轴、旧版本的缓存仍需完整签名。
    full: dict[str, str] = {}
    signatures: dict[str, str] = {}

    for node_id in topological_order(graph):
        # 视频的参考图编号、上游剧本拼接顺序都由连线顺序决定。
        incoming = parents.get(node_id, [])
        video = nodes[node_id].get("type") == "video_generation"
        upstream = [[full[parent], role] for parent, role in incoming]
        if not video:
            upstream.sort()
        payload = _signature_payload(nodes[node_id], has_tail_frame=node_id in tail_targets)
        full[node_id] = hashlib.sha256(_canonical({"node": payload, "upstream": upstream}).encode()).hexdigest()
        signatures[node_id] = full[node_id]
        if video and cuts and node_id not in song_targets:
            unused, reason = cuts.get(node_id, (None, None))
            used = [[reason if parent == unused else signatures[parent], role] for parent, role in incoming]
            if used != upstream:
                signatures[node_id] = hashlib.sha256(_canonical({"node": payload, "upstream": used}).encode()).hexdigest()
    return signatures, full


def _cached_asset_ids(cached: dict) -> list[str]:
    ids = cached.get("asset_ids") or []
    if not ids:
        result = cached.get("result") or cached.get("result_json") or {}
        ids = result.get("asset_ids") or []
    return [str(asset_id) for asset_id in ids if asset_id]


def ordered_video_nodes(graph: dict, target_id: str) -> list[str]:
    """输出按直连分支顺序拼接。分支内按拓扑序，公共前镜只在第一次出现时加入。"""
    videos = {node["id"] for node in graph["nodes"] if node["type"] == "video_generation"}
    parents = parent_ids(graph)
    branch: dict[str, int] = {}
    for index, direct in enumerate(parents.get(target_id, [])):
        if direct not in videos:
            continue
        stack = [direct]
        while stack:
            current = stack.pop()
            if current in branch:
                continue
            branch[current] = index
            stack.extend(parents.get(current, []))
    return sorted((key for key in topological_order(graph) if key in branch and key in videos), key=branch.__getitem__)


def _ordered_video_source_ids(
    graph: dict, target_id: str, previous: dict[str, dict]
) -> list[str]:
    return list(dict.fromkeys(
        asset_id for source in ordered_video_nodes(graph, target_id)
        for asset_id in _cached_asset_ids(previous.get(source) or {})
    ))


def is_captured_frame(node: dict) -> bool:
    data = node.get("data") or {}
    # 画布保存时会去掉运行状态，截帧的「原帧」尺寸会随素材保留。
    params = data.get("params")
    state = data.get("run_state")
    return (
        node.get("type") == "image_generation"
        and bool(data.get("asset_id"))
        and (
            (isinstance(params, dict) and params.get("size") == "原帧")
            or (isinstance(state, dict) and state.get("stage") == "视频截帧")
        )
    )


_SHOT_FIELD = re.compile(
    r"^[ \t]*(?:[-•*][ \t]+)?(?:"
    r"(?P<scene>场景名称|场景|地点|scene)[ \t]*(?:[（(](?P<key>[^）)\r\n]+)[）)])?|"
    r"(?P<scene_time>场景时间|时段|time(?: of day)?)|"
    r"(?P<characters>在场角色|出镜角色|出场角色|出场人物|人物|角色|characters|cast)|"
    r"(?P<props>本镜道具|道具|objects|props))[ \t]*[：:][ \t]*(?P<value>[^\r\n]+)",
    re.MULTILINE | re.IGNORECASE,
)


def shot_headers(text: str) -> dict:
    """只读取单镜稿中独立标注的栏目，不从叙述或发声人猜测谁在画面中。"""
    result = {}
    if "<d>" in text or len(re.findall(r"(?m)^[ \t#*【]*(?:镜头|分镜|shot)\s*[\d一二三四五六七八九十]+", text, re.I)) > 1:
        return result
    for field in _SHOT_FIELD.finditer(text.replace("**", "")):
        key = next(k for k in ("scene", "scene_time", "characters", "props") if field[k])
        value = field["value"].strip().removesuffix("。").strip()
        if not value or value == "按本镜画面重新建立":
            continue
        if key in result:
            return {}  # 多镜共用的原文没有唯一的出镜名单或场景。
        if key in ("characters", "props"):
            names = [s.strip().removeprefix("@").strip() for s in re.split(r"[、，,]", value)]
            if all(0 < len(s) <= 40 and not re.search(r"[。！？；：:<>]", s) for s in names):
                result[key] = names
        elif len(value) <= 100 and not re.search(r"[。！？；<>]", value):
            result[key] = value.removeprefix("@").strip()
            if field["key"]:
                result["scene_key"] = field["key"].strip()
    return result


def missing_shot_setting(prompt: str, scene: object, period: object, scene_key: object = "") -> list[str]:
    """节点参数补齐单镜稿缺失的栏位，稿件中明确写出的场景和时段优先。"""
    if not (scene or period or scene_key):
        return []
    fields = shot_headers(prompt)
    lines = []
    place = str(scene or "").strip()
    key = str(scene_key or "").strip()
    when = str(period or "").strip()
    if (place or key) and "scene" not in fields:
        label = f"（{key}）" if key else ""
        lines.append(f"场景{label}：{place or '沿用本镜提示词中的场景'}")
    if when and "scene_time" not in fields:
        lines.append(f"时段：{when}")
    return lines


def _with_shot_headers(graph: dict) -> dict:
    texts = {n["id"]: (n.get("data") or {}).get("prompt") for n in graph.get("nodes") or [] if n["type"] == "prompt"}
    direct: dict[str, list[str]] = defaultdict(list)
    for edge in graph.get("edges") or []:
        if texts.get(edge["source"]):
            direct[edge["target"]].append(edge["source"])
    sources = {}
    updated = []
    for node in graph.get("nodes") or []:
        data = node.get("data") or {}
        params = data.get("params") or {}
        if node["type"] == "video_generation" and not data.get("workspace_id") and isinstance(params, dict):
            own = str(data.get("prompt") or "")
            linked = direct.get(node["id"], [])
            fields = shot_headers(own)
            if len(linked) == 1 and "<d>" not in own:
                source = linked[0]
                if source not in sources:
                    sources[source] = shot_headers(str(texts[source]))
                upstream = sources[source]
                location = params.get("scene_name") or params.get("scene") or fields.get("scene")
                if not location or not upstream.get("scene") or upstream["scene"] == location:
                    fields = {**upstream, **fields}
            if params.get("scene_name") or params.get("scene") or params.get("scene_key"):
                fields.pop("scene", None)
                fields.pop("scene_key", None)
            if fields.keys() - params.keys():
                node = {**node, "data": {**data, "params": {**fields, **params}}}
        updated.append(node)
    return {**graph, "nodes": updated}


def graph_for_execution(graph: dict) -> dict:
    graph = _with_shot_headers(graph)
    captured_ids = {node["id"] for node in graph.get("nodes") or [] if is_captured_frame(node)}
    if not captured_ids:
        return graph
    # 已保存的截帧是独立素材，画布上的来路线仅用于显示来源。
    return {
        **graph,
        "edges": [edge for edge in graph.get("edges") or [] if edge["target"] not in captured_ids],
    }


def estimate_node(node: dict) -> tuple[float, int]:
    if is_captured_frame(node):
        return 0.0, 0
    data = node.get("data") or {}
    if (
        node.get("type") in ("image_generation", "video_generation")
        and data.get("execution_engine") == "comfyui"
    ):
        scope = str(data.get("connection_pool") or "local")
        credits = 0.0 if scope in ("local", "lan") else 2.0
        seconds = 50 if node.get("type") == "image_generation" else 90
        return credits, seconds
    if node.get("type") == "image_generation":
        return 1.0, 40
    if node.get("type") == "video_generation":
        duration = max(2, min(30, int((data.get("params") or {}).get("duration", 5) or 5)))
        return 5.0 + duration, 60 + duration * 30
    if node.get("type") == "audio_generation":
        duration = max(5, min(240, int((data.get("params") or {}).get("duration", 30) or 30)))
        return 0.0, 35 + duration
    if node.get("type") == "comfyui":
        scope = str(data.get("scope") or "local")
        credits = 0.0 if scope in ("local", "lan") else 2.0
        return credits, 50
    if node.get("type") == "output":
        return 0.0, 2
    return 0.0, 0


def _estimate_output_seconds(graph: dict, target_id: str) -> int:
    ancestors = ancestor_ids(graph, target_id)
    durations: list[float] = []
    for node in graph.get("nodes") or []:
        if node.get("id") not in ancestors or node.get("type") != "video_generation":
            continue
        params = node.get("data", {}).get("params") or {}
        durations.append(max(0.0, float(params.get("duration") or 0)))
    if not durations:
        return 2
    total_duration = sum(durations)
    return max(4, min(900, math.ceil(total_duration * 0.05 + len(durations) * 1.5)))


def build_preview(
    graph: dict,
    *,
    target_node_id: str | None,
    all_nodes: bool,
    previous: dict[str, dict] | None = None,
    force_target: bool = False,
    target_node_ids: list[str] | None = None,
    sequential: bool = False,
) -> dict:
    validate_graph(graph)
    graph = graph_for_execution(graph)
    if target_node_ids:
        targets = choose_outputs(graph, target_node_ids)
    else:
        targets = [choose_output(graph, target_node_id)]
    target = targets[0]
    target_set = set(targets)
    nodes = {node["id"]: node for node in graph["nodes"]}
    parents = parent_ids(graph)
    # 单独出这一镜时，明确不采用的上镜尾帧不应触发重拍。合片和整链重跑仍按原拓扑执行。
    cuts = _cut_inputs(graph, nodes)
    if not all_nodes and len(targets) == 1 and target in cuts:
        parents[target].remove(cuts[target][0])
    selected = _upstream_ids(parents, targets)
    signatures, full_signatures = _signature_sets(graph, nodes, cuts)
    previous = previous or {}
    entries: list[dict] = []
    reuse = 0
    rerun = 0
    credits = 0.0
    duration = 0
    local = 0
    cloud = 0
    action_by_node: dict[str, str] = {}

    for node_id in topological_order(graph):
        if node_id not in selected:
            continue
        node = nodes[node_id]
        node_type = node["type"]
        runnable = node_type in RUNNABLE_TYPES and not is_captured_frame(node)
        cached = previous.get(node_id) or {}
        upstream_ready = all(
            action_by_node.get(parent) in ("reuse", "pass")
            for parent in parents.get(node_id, [])
            if node_id not in cuts or parent != cuts[node_id][0]
        )
        cached_result = cached.get("result") or cached.get("result_json") or {}
        output_sources_match = True
        if node_type == "output" and cached and upstream_ready:
            expected_sources = _ordered_video_source_ids(graph, node_id, previous)
            cached_sources = [
                str(asset_id)
                for asset_id in cached_result.get("source_asset_ids") or []
                if asset_id
            ]
            output_sources_match = bool(expected_sources) and cached_sources == expected_sources
            if output_sources_match and cuts:
                output_sources_match = all(action_by_node.get(source) != "run" for source in ordered_video_nodes(graph, node_id))
        can_reuse = (
            not all_nodes
            and not (force_target and node_id in target_set)
            and runnable
            and upstream_ready
            and output_sources_match
            and cached.get("status") in ("succeeded", "reused")
            and cached.get("input_signature") in (signatures[node_id], full_signatures[node_id])
            and bool(cached.get("asset_ids") or cached.get("result_json"))
        )
        node_credits, node_seconds = estimate_node(node)
        if node_type == "output":
            node_seconds = _estimate_output_seconds(graph, node_id)
        if can_reuse:
            reuse += 1
            action = "reuse"
        elif runnable:
            rerun += 1
            credits += node_credits
            duration += node_seconds
            action = "run"
            data = node.get("data") or {}
            scope = data.get("scope") if node_type == "comfyui" else data.get("connection_pool")
            workflow = node_type == "comfyui" or (
                node_type in ("image_generation", "video_generation") and data.get("execution_engine") == "comfyui"
            )
            if node_type == "output" or (workflow and (scope or "local") in ("local", "lan")):
                local += 1
            else:
                cloud += 1
        else:
            action = "pass"
        action_by_node[node_id] = action
        entries.append(
            {
                "node_id": node_id,
                "node_type": node_type,
                "signature": signatures[node_id],
                "action": action,
                "credits": 0 if can_reuse else node_credits,
                "estimated_seconds": 0 if can_reuse else node_seconds,
            }
        )

    # 逐镜生成按每一路输入首次需要的镜头排队，同一镜内保持拓扑顺序。
    videos_only = all(nodes[key]["type"] == "video_generation" for key in targets)
    video_batch = len(targets) > 1 and videos_only
    sequence_error = ""
    if video_batch:
        rank: dict[str, int] = {}
        for index, key in enumerate(targets):
            if key in rank:
                earlier = targets[rank[key]]
                sequence_error = (f"「{_node_label(nodes[earlier], earlier)}」依赖后面的「{_node_label(nodes[key], key)}」，"
                                  "请调整镜头顺序或输入连线")
                break
            for branch_id in _upstream_ids(parents, [key]):
                rank.setdefault(branch_id, index)
    if sequential:
        if not videos_only or sequence_error:
            raise ValueError(sequence_error or "逐镜生成只支持视频节点")
        if video_batch:  # 重试最后一镜时只剩一个目标
            entries.sort(key=lambda entry: rank[entry["node_id"]])

    return {
        "target_node_id": target,
        "target_node_ids": targets,
        "sequential_supported": video_batch and not sequence_error,
        "sequence_error": sequence_error,
        "sequential": sequential,
        "entries": entries,
        "reuse_count": reuse,
        "rerun_count": rerun,
        "blocked_count": 0,
        "estimated_seconds": duration,
        "estimated_credits": round(credits, 2),
        "local_tasks": local,
        "cloud_tasks": cloud,
        "signatures": signatures,
    }


def _node_label(node: dict | None, fallback: str) -> str:
    data = (node or {}).get("data")
    text = str(data.get("label") or "").strip() if isinstance(data, dict) else ""
    return (text or fallback)[:60]


def plan_retry_targets(
    graph: dict,
    old_targets: list[str],
    *,
    failed_node_ids: list[str] | tuple[str, ...] = (),
    old_graph: dict | None = None,
) -> dict:
    """C1（11-25）：「重试失败项」按**最新画布**找要重跑的目标。

    以前用运行那一刻的旧快照：失败后改了提示词再点重试，跑的还是旧提示词。
    现在目标节点在最新画布里还在、仍是能生成的类型才重试；被删掉的、改成别的类型的跳过并写明原因。
    上次失败但已经删掉、或不再连到任何目标的节点也列出来，前端提示用户。
    graph 必须先过 validate_graph（这里要走连线找上游）。
    """
    by_id = {
        str(node.get("id") or ""): node
        for node in graph.get("nodes") or []
        if isinstance(node, dict)
    }
    old_by_id = {
        str(node.get("id") or ""): node
        for node in (old_graph or {}).get("nodes") or []
        if isinstance(node, dict)
    }

    def label(node_id: str) -> str:
        return _node_label(by_id.get(node_id) or old_by_id.get(node_id), node_id)

    targets: list[str] = []
    skipped: list[dict] = []
    seen: set[str] = set()
    for raw in old_targets or []:
        node_id = str(raw or "")
        if not node_id or node_id in seen:
            continue
        seen.add(node_id)
        node = by_id.get(node_id)
        if node is None:
            skipped.append({
                "node_id": node_id,
                "label": label(node_id),
                "reason": "这个节点已经从画布上删掉了，跳过",
            })
        elif node.get("type") not in RUNNABLE_TYPES:
            skipped.append({
                "node_id": node_id,
                "label": label(node_id),
                "reason": "这个节点现在不是能生成的类型，跳过",
            })
        else:
            targets.append(node_id)

    covered = _upstream_ids(parent_ids(graph), targets)
    for raw in failed_node_ids or ():
        node_id = str(raw or "")
        if not node_id or node_id in seen:
            continue
        seen.add(node_id)
        if node_id not in by_id:
            skipped.append({
                "node_id": node_id,
                "label": label(node_id),
                "reason": "上次失败的这个节点已经从画布上删掉了，不再重试",
            })
        elif node_id not in covered:
            skipped.append({
                "node_id": node_id,
                "label": label(node_id),
                "reason": "这个节点已经不连到生成目标上，这次不重试；要生成它，请选中它单独点「生成」",
            })
    return {"target_node_ids": targets, "skipped": skipped}
