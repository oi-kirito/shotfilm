"""ComfyUI 工作流解析、字段注入和实例选择。"""

from __future__ import annotations

import asyncio
import os
import time
from collections import Counter
from contextlib import AsyncExitStack
from datetime import datetime, timedelta, timezone
from urllib.parse import quote, urlsplit

import httpx
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import ComfyInstance
from app.services.krea_sheet import INSTANCE_TAG

INSTANCE_STALE_SECONDS = 15
_remote_submissions: Counter[str] = Counter()
# q1125o：最近「提交完、已释放计数」的时刻（按地址）。别的请求如果在这之前就探测过队列，
# 它拿到的 queue_length 还不含这一单，选机时要把这些补上，否则几段会一起挤到同一台。
_recent_releases: dict[str, list[float]] = {}
_RECENT_RELEASE_KEEP_SEC = 120.0
_READY_COUNT_CACHE: dict[tuple, tuple[float, int]] = {}
_READY_COUNT_TTL_SEC = 15.0
# p12：云机上装了哪些模型（/object_info/<节点类型>）。整集出片每 15 秒问一次「几台能跑」，
# 以前每次都查 4 个节点类型（UNET / VAE / CLIP / LoRA），模型列表其实几乎不变。
# 只缓存查到的内容，5 分钟；判出「缺模型」时一定绕过缓存重查一次再下结论（刚装好的模型不会被旧缓存挡住）。
_OBJECT_INFO_CACHE: dict[tuple[str, str], tuple[float, dict]] = {}
_OBJECT_INFO_TTL_SEC = 300.0
_OBJECT_INFO_CACHE_IN_TESTS = False  # 测试里各用例的假云机不同，默认不跨用例缓存；测缓存本身时打开


def _object_info_ttl() -> float:
    if os.environ.get("PYTEST_CURRENT_TEST") and not _OBJECT_INFO_CACHE_IN_TESTS:
        return 0.0
    return _OBJECT_INFO_TTL_SEC


def forget_object_info(base_url: str | None = None) -> None:
    """清掉模型列表缓存（不给地址就全清）。"""
    if not base_url:
        _OBJECT_INFO_CACHE.clear()
        return
    base = str(base_url).strip().rstrip("/")
    for key in [key for key in _OBJECT_INFO_CACHE if key[0] == base]:
        _OBJECT_INFO_CACHE.pop(key, None)
VIDEO_OUTPUT_NODES = {
    "CreateVideo",
    "SaveVideo",
    "VHS_VideoCombine",
    "VideoCombine",
    "MiniMaxH3ChainAssemble",
}
VIDEO_FILE_EXTENSIONS = (".mp4", ".webm", ".mov", ".mkv", ".avi", ".gif")
REFERENCE_IMAGE_PREFIX = "reference_image"
# MiniMax H3 这类 ref2va 节点把参考图挂在 ref_images.ref_image_N 的
# Autogrow 容器里（min=0 / max=9），所以槽位数量可以是本次实际传了几张。
REFERENCE_IMAGE_CONTAINER = "ref_images"
REFERENCE_IMAGE_SLOT_PREFIX = "ref_image_"
MAX_REFERENCE_IMAGES = 9
# MiniMax H3 的独立参考音频挂在 ref_audios.ref_audio_N，最多 3 段。
REFERENCE_AUDIO_CONTAINER = "ref_audios"
REFERENCE_AUDIO_SLOT_PREFIX = "ref_audio_"
MAX_REFERENCE_AUDIOS = 3
AUDIO_REFERENCE_NODE_TYPES = {"MiniMaxH3ReferenceToVideo", "MiniMaxH3AudioConditioningT8"}
# T8 条件节点自带可选的 first_frame / last_frame（U24 默认没接）。本次带了首帧/尾帧就
# 按需补 LoadImage，并同时接到所有 T8 条件节点（LOW/HIGH 两轮必须拿到同一组图）。
# U30 的 MiniMaxH3ReferenceToVideo 没有这两个输入，不在这里处理。
FRAME_SLOT_NODE_TYPES = {"MiniMaxH3AudioConditioningT8"}
FRAME_SLOT_INPUTS = ("first_frame", "last_frame")
# 有参考图又有首/尾帧 = Hybrid；只有首帧 = I2VA；首尾帧 = FL2VA；只有尾帧 = L2VA；
# 只有参考图 = Ref2VA；什么都没有 = T2VA（与 U24 文档「有图走 Ref2VA，无图走 T2VA」一致）。
H3_TASK_TYPES = ("T2VA", "I2VA", "FL2VA", "L2VA", "Ref2VA", "Hybrid")
H3_V2V_NODE_TYPES = {"H3V2VGranularFractionalDenoise"}
VIDEO_LOADER_NODE_TYPES = {"VHS_LoadVideo", "VHS_LoadVideoFFmpeg"}
UI_SPECIAL_NODE_TYPES = {
    "MarkdownNote",
    "Note",
    "PrimitiveNode",
    "Reroute",
}
UI_WIDGET_TYPES = {
    "BOOLEAN",
    "COMBO",
    "COMBO_DYNAMIC",
    "COMFY_DYNAMICCOMBO_V3",
    "FLOAT",
    "INT",
    "STRING",
}
SAGE_ATTENTION_PATCH = "MiniMaxH3MemoryEfficientSageAttentionPatch"
MODEL_LOADER_INPUTS = {
    "CheckpointLoaderSimple": ("ckpt_name",),
    "CLIPLoader": ("clip_name",),
    "ControlNetLoader": ("control_net_name",),
    "LoraLoader": ("lora_name",),
    "LoraLoaderModelOnly": ("lora_name",),
    "UNETLoader": ("unet_name",),
    "UnetLoaderGGUF": ("unet_name",),
    "UpscaleModelLoader": ("model_name",),
    "VAELoader": ("vae_name",),
}


def is_h3_video_workflow(workflow: dict) -> bool:
    """Return whether a ComfyUI graph uses a MiniMax H3 video node."""
    return any(
        str((node or {}).get("class_type") or "").startswith("MiniMaxH3")
        for node in (workflow or {}).values()
        if isinstance(node, dict)
    )


def is_h3_u30_workflow(workflow: dict) -> bool:
    classes = {node.get("class_type") for node in workflow.values() if isinstance(node, dict)}
    return {"MiniMaxH3ReferenceToVideo", "MinimaxH3LatentUpscaler3D", "ExtendIntermediateSigmas"} <= classes


def is_h3_v2v_workflow(workflow: dict) -> bool:
    """Return whether a ComfyUI graph is the H3 latent motion-transfer workflow."""
    class_types = {
        str((node or {}).get("class_type") or "")
        for node in (workflow or {}).values()
        if isinstance(node, dict)
    }
    return bool(class_types & H3_V2V_NODE_TYPES) and bool(
        class_types & VIDEO_LOADER_NODE_TYPES
    )


def is_openjutsu_workflow(workflow: dict) -> bool:
    """Only the single-character OpenJutsu graph is supported for now."""
    types = {
        str(node.get("class_type") or "")
        for node in workflow.values() if isinstance(node, dict)
    }
    return {"H3OneClickSwapPlan", "VHS_LoadVideo", "MiniMaxH3ChainAssemble"} <= types


def _openjutsu_fields(workflow: dict) -> dict:
    plan_id, plan = next(
        (node_id, node) for node_id, node in workflow.items()
        if node.get("class_type") == "H3OneClickSwapPlan"
    )
    inputs = plan.get("inputs") or {}
    picture = inputs.get("picture_1")
    source = inputs.get("source_frames")
    if not (isinstance(picture, list) and len(picture) == 2
            and isinstance(source, list) and len(source) == 2):
        raise ValueError("OpenJutsu 缺少单角色参考图或源视频连线")
    image_id, video_id = str(picture[0]), str(source[0])
    if (workflow.get(image_id, {}).get("class_type") != "LoadImage"
            or workflow.get(video_id, {}).get("class_type") != "VHS_LoadVideo"):
        raise ValueError("OpenJutsu 需要直接连接 LoadImage 与 VHS_LoadVideo")
    # Keep Qwen descriptions, SAM labels and the reference graph intact.
    return {
        "source_video": {"path": f"{video_id}.inputs.video", "label": "角色替换原视频"},
        "reference_images": {"paths": [f"{image_id}.inputs.image"], "label": "目标角色（1 张）"},
        "reference_image": {"path": f"{image_id}.inputs.image", "label": "目标角色"},
        "seed": {"path": f"{plan_id}.inputs.seed", "label": "随机种子"},
        "swap_resolution": {"path": f"{plan_id}.inputs.resolution", "label": "替换清晰度"},
    }


def _is_scalar(value: object) -> bool:
    return isinstance(value, (str, int, float, bool)) and not isinstance(value, bool)


def _flatten_link_groups(inputs: dict) -> dict:
    """Restore dotted keys for ComfyUI autogrow inputs.

    Older saved workflows stored `values.a` and `ref_images.ref_image_0` as
    nested dicts. The /prompt API expects those dynamic keys to stay dotted.
    """
    flattened: dict[str, object] = {}
    for name, value in inputs.items():
        if (
            isinstance(value, dict)
            and value
            and all(
                isinstance(link, (list, tuple))
                and len(link) >= 2
                and isinstance(link[0], str)
                for link in value.values()
            )
        ):
            flattened.update(
                {f"{name}.{slot}": link for slot, link in value.items()}
            )
        else:
            flattened[name] = value
    return flattened


def _bypass_workflow_node(workflow: dict, node_id: str) -> dict:
    """Remove a passthrough node and reconnect downstream links to its input."""
    node = workflow.get(node_id)
    if not isinstance(node, dict):
        return workflow
    inputs = node.get("inputs") if isinstance(node.get("inputs"), dict) else {}
    source = next(
        (
            value
            for value in inputs.values()
            if isinstance(value, (list, tuple)) and len(value) >= 2
        ),
        None,
    )
    if source is None:
        return workflow

    replacement = [source[0], source[1]]
    result = {
        key: value
        for key, value in workflow.items()
        if key != node_id
    }
    for key, item in list(result.items()):
        if not isinstance(item, dict):
            continue
        item_inputs = item.get("inputs")
        if not isinstance(item_inputs, dict):
            continue
        changed = False
        next_inputs = {}
        for name, value in item_inputs.items():
            if (
                isinstance(value, (list, tuple))
                and len(value) >= 2
                and str(value[0]) == node_id
            ):
                next_inputs[name] = replacement
                changed = True
            else:
                next_inputs[name] = value
        if changed:
            result[key] = {**item, "inputs": next_inputs}
    return result


def _remove_unsupported_attention_patches(workflow: dict) -> dict:
    """Bypass the H3 SageAttention patch when its Windows Triton runtime fails."""
    result = dict(workflow)
    for node_id, node in list(result.items()):
        if (
            isinstance(node, dict)
            and str(node.get("class_type") or "") == SAGE_ATTENTION_PATCH
        ):
            result = _bypass_workflow_node(result, node_id)
    return result


def _linked_reference_paths(workflow: dict) -> list[str]:
    """按 ComfyUI 的参考图槽位顺序找 LoadImage，兼容 ref_images.*。"""
    found: list[tuple[int, int, str]] = []
    seen: set[str] = set()
    for target_id, node in workflow.items():
        if not isinstance(node, dict):
            continue
        inputs = node.get("inputs") if isinstance(node.get("inputs"), dict) else {}
        for input_name, value in inputs.items():
            is_reference = (
                input_name in ("reference_image", "ref_images", "reference_images")
                or str(input_name).startswith("ref_images.")
                or node.get("class_type") == "TextEncodeQwenImage21"
                and (input_name == "images" or str(input_name).startswith("images."))
            )
            if not is_reference:
                continue
            linked = (
                list(value.items())
                if isinstance(value, dict)
                else [(input_name, value)]
            )
            if not linked:
                continue
            for slot_name, link in linked:
                if not isinstance(link, (list, tuple)) or len(link) < 2:
                    continue
                source_id = str(link[0])
                source = workflow.get(source_id)
                if not isinstance(source, dict):
                    continue
                source_inputs = (
                    source.get("inputs")
                    if isinstance(source.get("inputs"), dict)
                    else {}
                )
                image_name = source_inputs.get("image")
                if not isinstance(image_name, str):
                    continue
                suffix = str(slot_name).rsplit(".", 1)[-1]
                digits = "".join(char for char in suffix if char.isdigit())
                slot = int(digits) if digits else len(found)
                path = f"{source_id}.inputs.image"
                if path not in seen:
                    found.append((slot, len(found), path))
                    seen.add(path)
    return [path for _, _, path in sorted(found)]


def _load_image_paths(workflow: dict) -> list[str]:
    return [
        f"{node_id}.inputs.image"
        for node_id, node in workflow.items()
        if isinstance(node, dict)
        and str(node.get("class_type") or "") in ("LoadImage", "LoadImageMask")
        and isinstance((node.get("inputs") or {}).get("image"), str)
    ]


def _slot_index(slot: object) -> int:
    digits = "".join(char for char in str(slot) if char.isdigit())
    return int(digits) if digits else -1


def _reference_container_slots(inputs: dict, container: str) -> tuple[dict[str, object], bool]:
    """取出 ref_images 容器里的槽位；兼容字典和点分两种写法。"""

    nested = inputs.get(container)
    if isinstance(nested, dict):
        return {str(key): value for key, value in nested.items()}, True
    slots: dict[str, object] = {}
    for name, value in inputs.items():
        base, _, suffix = str(name).partition(".")
        if base == container and suffix:
            slots[suffix] = value
    return slots, False


def _reference_containers(workflow: dict) -> dict[str, tuple[dict[str, object], bool, str]]:
    """node_id -> (槽位表, 是否字典容器, 容器名)。

    支持 H3 的 ref_images 与 Qwen 2.1 的 images；空容器也允许按需加图。
    """

    containers: dict[str, tuple[dict[str, object], bool, str]] = {}
    for node_id, node in workflow.items():
        if not isinstance(node, dict):
            continue
        inputs = node.get("inputs") if isinstance(node.get("inputs"), dict) else {}
        qwen = node.get("class_type") == "TextEncodeQwenImage21"
        container = "images" if qwen else REFERENCE_IMAGE_CONTAINER
        if not (
            qwen
            or container in inputs
            or any(
                str(name).startswith(f"{container}.")
                for name in inputs
            )
        ):
            continue
        slots, nested = _reference_container_slots(inputs, container)
        containers[str(node_id)] = slots, nested, container
    return containers


def _trace_load_image_path(
    workflow: dict, node_id: str, seen: set[str] | None = None
) -> str | None:
    """顺着连线回溯到一个能写图片名的 LoadImage 节点。"""

    seen = seen if seen is not None else set()
    if node_id in seen:
        return None
    seen.add(node_id)
    node = workflow.get(node_id)
    if not isinstance(node, dict):
        return None
    inputs = node.get("inputs") if isinstance(node.get("inputs"), dict) else {}
    if (
        str(node.get("class_type") or "") in ("LoadImage", "LoadImageMask")
        and isinstance(inputs.get("image"), str)
    ):
        return f"{node_id}.inputs.image"
    for value in inputs.values():
        if isinstance(value, (list, tuple)) and len(value) >= 2:
            found = _trace_load_image_path(workflow, str(value[0]), seen)
            if found:
                return found
    return None


def _trace_load_audio_path(
    workflow: dict, node_id: str, seen: set[str] | None = None
) -> str | None:
    """顺着连线回溯到一个能写音频文件名的 LoadAudio 节点。"""

    seen = seen if seen is not None else set()
    if node_id in seen:
        return None
    seen.add(node_id)
    node = workflow.get(node_id)
    if not isinstance(node, dict):
        return None
    inputs = node.get("inputs") if isinstance(node.get("inputs"), dict) else {}
    if (
        str(node.get("class_type") or "") == "LoadAudio"
        and isinstance(inputs.get("audio"), str)
    ):
        return f"{node_id}.inputs.audio"
    for value in inputs.values():
        if isinstance(value, (list, tuple)) and len(value) >= 2:
            found = _trace_load_audio_path(workflow, str(value[0]), seen)
            if found:
                return found
    return None


def _next_node_id(workflow: dict) -> int:
    highest = 0
    for node_id in workflow:
        digits = "".join(char for char in str(node_id) if char.isdigit())
        if digits:
            highest = max(highest, int(digits))
    return highest + 1


def reference_slot_capacity(workflow: dict, fallback: int | None = None) -> int:
    """工作流最多能挂几张参考图。

    ref_images 这种 Autogrow 容器按节点上限（0～9）算；普通单槽位或检测出来的
    若干张已经定型，不能超过现有数量，否则要改的就是工作流本身了。
    """

    containers = _reference_containers(workflow)
    if containers:
        return MAX_REFERENCE_IMAGES
    if fallback is not None and fallback > 0:
        return min(int(fallback), MAX_REFERENCE_IMAGES)
    return 0


def rebuild_reference_slots(workflow: dict, count: int) -> tuple[dict, list[str] | None]:
    """把参考图槽位调整到 count 个，返回（工作流, 本次要写的图片路径）。

    - count = 0：清空所有参考图槽位，走纯文本生视频；
    - count 比工作流里少：丢掉多余槽位，绝不留下指向示例图的连线；
    - count 比工作流里多：按需补 LoadImage 节点并按 ref_image_0…N-1 接好。

    槽位顺序就是 <图片1>/<Picture 1> 的编号顺序，所以这里严格按下标升序写。
    路径为 None 表示这个工作流没有动态参考图容器，该沿用原来的字段映射。
    """

    out: dict = {}
    for node_id, node in workflow.items():
        if not isinstance(node, dict):
            out[str(node_id)] = node
            continue
        copied = dict(node)
        inputs = node.get("inputs")
        copied["inputs"] = dict(inputs) if isinstance(inputs, dict) else inputs
        out[str(node_id)] = copied

    containers = _reference_containers(out)
    if not containers:
        return out, None

    wanted = max(0, min(int(count or 0), MAX_REFERENCE_IMAGES))
    existing: dict[int, list] = {}
    for _node_id, (slots, _nested, container) in containers.items():
        for slot, link in slots.items():
            index = _slot_index(slot) - (1 if container == "images" else 0)
            if index < 0 or index >= MAX_REFERENCE_IMAGES:
                continue
            if isinstance(link, (list, tuple)) and len(link) >= 2:
                existing.setdefault(index, [str(link[0]), int(link[1])])

    next_id = _next_node_id(out)
    links: dict[int, list] = {}
    paths: list[str] = []
    for index in range(wanted):
        link = existing.get(index)
        path = _trace_load_image_path(out, str(link[0])) if link else None
        if path is None:
            node_id = str(next_id)
            next_id += 1
            out[node_id] = {
                "class_type": "LoadImage",
                "inputs": {"image": "", "upload": "image"},
                "_meta": {"title": f"参考图 {index + 1}"},
            }
            link = [node_id, 0]
            path = f"{node_id}.inputs.image"
        links[index] = link
        paths.append(path)

    for node_id, (_slots, nested, container) in containers.items():
        inputs = out[node_id].get("inputs")
        if not isinstance(inputs, dict):
            continue
        for key in list(inputs.keys()):
            base, _, suffix = str(key).partition(".")
            if base == container and (
                suffix or str(key) == container
            ):
                inputs.pop(key, None)
        if wanted == 0:
            continue
        ordered = {
            (f"image_{index + 1}" if container == "images"
             else f"{REFERENCE_IMAGE_SLOT_PREFIX}{index}"): links[index]
            for index in range(wanted)
        }
        if nested:
            inputs[container] = ordered
        else:
            for slot, link in ordered.items():
                inputs[f"{container}.{slot}"] = link
    return out, paths


def _audio_reference_container_slots(inputs: dict) -> tuple[dict[str, object], bool]:
    nested = inputs.get(REFERENCE_AUDIO_CONTAINER)
    if isinstance(nested, dict):
        return {str(key): value for key, value in nested.items()}, True
    slots: dict[str, object] = {}
    for name, value in inputs.items():
        base, _, suffix = str(name).partition(".")
        if base == REFERENCE_AUDIO_CONTAINER and suffix:
            slots[suffix] = value
    return slots, False


def _audio_reference_containers(
    workflow: dict,
) -> dict[str, tuple[dict[str, object], bool]]:
    """找 H3 的 ref_audios 容器；未使用的可选容器也按空容器处理。"""

    containers: dict[str, tuple[dict[str, object], bool]] = {}
    for node_id, node in workflow.items():
        if not isinstance(node, dict):
            continue
        inputs = node.get("inputs") if isinstance(node.get("inputs"), dict) else {}
        is_h3 = str(node.get("class_type") or "") in AUDIO_REFERENCE_NODE_TYPES
        if not (
            is_h3
            or REFERENCE_AUDIO_CONTAINER in inputs
            or any(
                str(name).startswith(f"{REFERENCE_AUDIO_CONTAINER}.")
                for name in inputs
            )
        ):
            continue
        containers[str(node_id)] = _audio_reference_container_slots(inputs)
    return containers


def audio_reference_slot_capacity(workflow: dict) -> int:
    return MAX_REFERENCE_AUDIOS if _audio_reference_containers(workflow) else 0


def rebuild_audio_reference_slots(
    workflow: dict, count: int
) -> tuple[dict, list[str] | None]:
    """按本次参考音频数量重建 H3 的 ref_audios 槽位。"""

    out: dict = {}
    for node_id, node in workflow.items():
        if not isinstance(node, dict):
            out[str(node_id)] = node
            continue
        copied = dict(node)
        inputs = node.get("inputs")
        copied["inputs"] = dict(inputs) if isinstance(inputs, dict) else inputs
        out[str(node_id)] = copied

    containers = _audio_reference_containers(out)
    if not containers:
        return out, None

    wanted = max(0, min(int(count or 0), MAX_REFERENCE_AUDIOS))
    existing: dict[int, list] = {}
    for _node_id, (slots, _nested) in containers.items():
        for slot, link in slots.items():
            index = _slot_index(slot)
            if index < 0 or index >= MAX_REFERENCE_AUDIOS:
                continue
            if isinstance(link, (list, tuple)) and len(link) >= 2:
                existing.setdefault(index, [str(link[0]), int(link[1])])

    next_id = _next_node_id(out)
    links: dict[int, list] = {}
    paths: list[str] = []
    for index in range(wanted):
        link = existing.get(index)
        path = _trace_load_audio_path(out, str(link[0])) if link else None
        if path is None:
            node_id = str(next_id)
            next_id += 1
            out[node_id] = {
                "class_type": "LoadAudio",
                "inputs": {"audio": ""},
                "_meta": {"title": f"参考音频 {index + 1}"},
            }
            link = [node_id, 0]
            path = f"{node_id}.inputs.audio"
        links[index] = link
        paths.append(path)

    for node_id, (_slots, nested) in containers.items():
        inputs = out[node_id].get("inputs")
        if not isinstance(inputs, dict):
            continue
        for key in list(inputs.keys()):
            base, _, suffix = str(key).partition(".")
            if base == REFERENCE_AUDIO_CONTAINER and (
                suffix or str(key) == REFERENCE_AUDIO_CONTAINER
            ):
                inputs.pop(key, None)
        if wanted == 0:
            continue
        ordered = {
            f"{REFERENCE_AUDIO_SLOT_PREFIX}{index}": links[index]
            for index in range(wanted)
        }
        if nested:
            inputs[REFERENCE_AUDIO_CONTAINER] = ordered
        else:
            for slot, link in ordered.items():
                inputs[f"{REFERENCE_AUDIO_CONTAINER}.{slot}"] = link
    return out, paths


def _frame_slot_node_ids(workflow: dict) -> list[str]:
    return [
        str(node_id)
        for node_id, node in (workflow or {}).items()
        if isinstance(node, dict)
        and str(node.get("class_type") or "") in FRAME_SLOT_NODE_TYPES
    ]


def h3_dynamic_frame_slots(workflow: dict) -> bool:
    """H3 T8 条件节点的首帧/尾帧能否按本次输入动态接入。

    已经手工把 first_frame / last_frame 接到 LoadImage 的工作流沿用原字段映射；
    U30、V2V、OpenJutsu 保持原有行为。
    """
    workflow = workflow or {}
    node_ids = _frame_slot_node_ids(workflow)
    if (
        not node_ids
        or is_h3_u30_workflow(workflow)
        or is_h3_v2v_workflow(workflow)
        or is_openjutsu_workflow(workflow)
    ):
        return False
    for node_id in node_ids:
        inputs = workflow[node_id].get("inputs")
        inputs = inputs if isinstance(inputs, dict) else {}
        if any(
            isinstance(inputs.get(name), (list, tuple)) for name in FRAME_SLOT_INPUTS
        ):
            return False
    return True


def rebuild_frame_slots(
    workflow: dict, *, first: bool, last: bool
) -> tuple[dict, str | None, str | None]:
    """按本次是否带首帧/尾帧重建 T8 条件节点的 first_frame / last_frame。

    带了就新建一个 LoadImage，同一条连线接到所有 T8 条件节点（95/96 一致）；
    没带就把输入去掉。返回（工作流, 首帧图片路径, 尾帧图片路径）；不支持动态注入时
    原样返回且路径为 None。
    """

    out: dict = {}
    for node_id, node in workflow.items():
        if not isinstance(node, dict):
            out[str(node_id)] = node
            continue
        copied = dict(node)
        inputs = node.get("inputs")
        copied["inputs"] = dict(inputs) if isinstance(inputs, dict) else inputs
        out[str(node_id)] = copied
    if not h3_dynamic_frame_slots(out):
        return out, None, None

    targets = _frame_slot_node_ids(out)
    next_id = _next_node_id(out)
    paths: dict[str, str] = {}
    for name, wanted, title in (
        ("first_frame", first, "首帧"),
        ("last_frame", last, "尾帧"),
    ):
        link = None
        if wanted:
            node_id = str(next_id)
            next_id += 1
            out[node_id] = {
                "class_type": "LoadImage",
                "inputs": {"image": "", "upload": "image"},
                "_meta": {"title": title},
            }
            link = [node_id, 0]
            paths[name] = f"{node_id}.inputs.image"
        for target in targets:
            inputs = out[target].get("inputs")
            if not isinstance(inputs, dict):
                continue
            inputs.pop(name, None)
            if link is not None:
                inputs[name] = list(link)
    return out, paths.get("first_frame"), paths.get("last_frame")


def h3_task_type(reference_count: int, *, first: bool, last: bool) -> str:
    """按本次实际输入选 T8 条件节点的 task_type。"""

    has_refs = int(reference_count or 0) > 0
    if has_refs and (first or last):
        return "Hybrid"
    if first and last:
        return "FL2VA"
    if first:
        return "I2VA"
    if last:
        return "L2VA"
    return "Ref2VA" if has_refs else "T2VA"


def set_h3_task_type(workflow: dict, mode: str) -> dict:
    """把 T8 条件节点的 task_type 改成 mode；工作流里选了 auto 的保持不动。"""

    if mode not in H3_TASK_TYPES:
        return workflow
    out = dict(workflow)
    for node_id in _frame_slot_node_ids(out):
        node = out[node_id]
        inputs = node.get("inputs")
        if not isinstance(inputs, dict):
            continue
        current = inputs.get("task_type")
        if not isinstance(current, str):
            continue
        if current.split(" — ", 1)[0].strip() not in H3_TASK_TYPES:
            continue
        out[node_id] = {**node, "inputs": {**inputs, "task_type": mode}}
    return out


def _linked_input_image_path(workflow: dict, input_name: str) -> str | None:
    """Trace a node input through resize/patch nodes back to its LoadImage."""

    def resolve(node_id: str, seen: set[str]) -> str | None:
        if node_id in seen:
            return None
        seen.add(node_id)
        node = workflow.get(node_id)
        if not isinstance(node, dict):
            return None
        inputs = node.get("inputs") if isinstance(node.get("inputs"), dict) else {}
        if (
            str(node.get("class_type") or "") in ("LoadImage", "LoadImageMask")
            and isinstance(inputs.get("image"), str)
        ):
            return f"{node_id}.inputs.image"
        for value in inputs.values():
            if not isinstance(value, (list, tuple)) or len(value) < 2:
                continue
            path = resolve(str(value[0]), seen)
            if path:
                return path
        return None

    for node_id, node in workflow.items():
        if not isinstance(node, dict):
            continue
        inputs = node.get("inputs") if isinstance(node.get("inputs"), dict) else {}
        value = inputs.get(input_name)
        if not isinstance(value, (list, tuple)) or len(value) < 2:
            continue
        path = resolve(str(value[0]), set())
        if path:
            return path
    return None


def normalize_workflow(raw: object) -> dict:
    """接受 ComfyUI 导出的 API 格式，也接受外层带 prompt 的对象。"""
    if not isinstance(raw, dict):
        raise ValueError("工作流必须是 API 格式 JSON 对象")
    nested = raw.get("prompt")
    workflow = nested if isinstance(nested, dict) else raw
    if not workflow or not all(isinstance(value, dict) for value in workflow.values()):
        raise ValueError("工作流节点格式不正确，请导出 API 格式 JSON")
    return workflow


def _is_ui_workflow(raw: object) -> bool:
    return (
        isinstance(raw, dict)
        and isinstance(raw.get("nodes"), list)
        and isinstance(raw.get("links"), list)
    )


def _is_ui_passthrough_type(node_type: str) -> bool:
    return node_type == "Reroute" or node_type.startswith("Reroute (")


def _schema_inputs(node_info: dict) -> list[tuple[str, object, bool]]:
    """按 ComfyUI 的 input_order 返回 (名称, 定义, 是否必填)。"""
    inputs = node_info.get("input") if isinstance(node_info.get("input"), dict) else {}
    order = (
        node_info.get("input_order")
        if isinstance(node_info.get("input_order"), dict)
        else {}
    )
    result: list[tuple[str, object, bool]] = []
    for section in ("required", "optional"):
        definitions = inputs.get(section)
        definitions = definitions if isinstance(definitions, dict) else {}
        names = order.get(section)
        names = (
            [str(name) for name in names]
            if isinstance(names, list)
            else [str(name) for name in definitions]
        )
        for name in names:
            if name in definitions:
                result.append((name, definitions[name], section == "required"))
    return result


def _definition_options(definition: object) -> dict:
    if (
        isinstance(definition, (list, tuple))
        and len(definition) > 1
        and isinstance(definition[1], dict)
    ):
        return definition[1]
    return {}


def _definition_is_widget(definition: object) -> bool:
    if not isinstance(definition, (list, tuple)) or not definition:
        return False
    options = _definition_options(definition)
    if options.get("forceInput"):
        return False
    input_type = definition[0]
    return isinstance(input_type, list) or str(input_type).upper() in UI_WIDGET_TYPES


def _ui_widget_values(node: dict, node_info: dict) -> dict:
    named = node.get("widgets_values_named")
    if isinstance(named, dict):
        return {str(name): value for name, value in named.items()}
    raw = node.get("widgets_values")
    if isinstance(raw, dict):
        return {str(name): value for name, value in raw.items()}
    if not isinstance(raw, list):
        return {}

    values: dict[str, object] = {}
    position = 0
    for name, definition, _required in _schema_inputs(node_info):
        if not _definition_is_widget(definition):
            continue
        if position < len(raw):
            values[name] = raw[position]
        position += 1
        # seed 后面的 randomize/fixed 是前端控件，不会作为 API 输入发送。
        if _definition_options(definition).get("control_after_generate"):
            position += 1
    return values


def _ui_link_map(raw: dict) -> dict[int, tuple[str, int]]:
    links: dict[int, tuple[str, int]] = {}
    for entry in raw.get("links") or []:
        if isinstance(entry, list) and len(entry) >= 5:
            links[int(entry[0])] = (str(entry[1]), int(entry[2]))
        elif isinstance(entry, dict) and entry.get("id") is not None:
            links[int(entry["id"])] = (
                str(entry.get("origin_id")),
                int(entry.get("origin_slot") or 0),
            )
    return links


def _primitive_value(node: dict) -> object:
    named = node.get("widgets_values_named")
    if isinstance(named, dict) and named:
        outputs = node.get("outputs") if isinstance(node.get("outputs"), list) else []
        widget = outputs[0].get("widget") if outputs and isinstance(outputs[0], dict) else {}
        name = str((widget or {}).get("name") or "")
        if name and name in named:
            return named[name]
        return next(iter(named.values()))
    raw = node.get("widgets_values")
    if isinstance(raw, dict):
        return next(iter(raw.values()), None)
    if isinstance(raw, list):
        return raw[0] if raw else None
    return None


def convert_ui_workflow(raw: dict, object_info: dict) -> dict:
    """把常见的 ComfyUI 前端工作流转换成 /prompt 接口需要的 API 格式。"""
    if not _is_ui_workflow(raw):
        raise ValueError("这不是 ComfyUI UI 工作流")
    if not isinstance(object_info, dict) or not object_info:
        raise ValueError("无法读取 ComfyUI 节点定义，不能转换 UI 工作流")

    definitions = raw.get("definitions")
    subgraphs = (
        definitions.get("subgraphs")
        if isinstance(definitions, dict)
        else None
    )
    if isinstance(subgraphs, list) and subgraphs:
        raise ValueError("该工作流包含子图，请先在 ComfyUI 中展开子图或导出 API 格式")
    extra = raw.get("extra")
    group_nodes = extra.get("groupNodes") if isinstance(extra, dict) else None
    if isinstance(group_nodes, dict) and group_nodes:
        raise ValueError("该工作流包含旧版组节点，请先展开组节点或导出 API 格式")

    nodes: dict[str, dict] = {}
    for node in raw.get("nodes") or []:
        if not isinstance(node, dict) or node.get("id") is None:
            continue
        node_id = str(node["id"])
        node_type = str(node.get("type") or "")
        if node_id.startswith("-") or (
            not node_type
            or (
                node_type not in UI_SPECIAL_NODE_TYPES
                and node_type in {
                    str(item.get("id"))
                    for item in subgraphs or []
                    if isinstance(item, dict)
                }
            )
        ):
            raise ValueError("该工作流包含子图，请先在 ComfyUI 中展开子图或导出 API 格式")
        nodes[node_id] = node
    links = _ui_link_map(raw)

    output_ids = {
        node_id
        for node_id, node in nodes.items()
        if node.get("mode", 0) not in (2, 4)
        and (
            (
                isinstance(object_info.get(str(node.get("type"))), dict)
                and object_info[str(node.get("type"))].get("output_node") is True
            )
            or str(node.get("type") or "")
            in {
                "PreviewImage",
                "PreviewVideo",
                "SaveImage",
                "SaveVideo",
                "VHS_VideoCombine",
            }
        )
    }

    active: set[str] = set()

    def mark_active(node_id: str) -> None:
        if node_id in active or node_id not in nodes:
            return
        active.add(node_id)
        node = nodes[node_id]
        for item in node.get("inputs") or []:
            if not isinstance(item, dict) or item.get("link") is None:
                continue
            source = links.get(int(item["link"]))
            if source:
                mark_active(source[0])

    for node_id in output_ids:
        mark_active(node_id)
    if not output_ids:
        active = set(nodes)

    active_types = {
        str(nodes[node_id].get("type") or "")
        for node_id in active
        if str(nodes[node_id].get("type") or "") not in UI_SPECIAL_NODE_TYPES
        and not _is_ui_passthrough_type(
            str(nodes[node_id].get("type") or "")
        )
    }
    unknown = sorted(
        node_type
        for node_type in active_types
        if not isinstance(object_info.get(node_type), dict)
    )
    if unknown:
        raise ValueError(
            f"工作流含未安装或无法识别的节点：{', '.join(unknown[:4])}"
        )

    class MutedSource(ValueError):
        pass

    def resolve_link(
        link_id: int,
        expected_type: object = None,
        seen: set[tuple[int, str]] | None = None,
    ) -> object:
        seen = set() if seen is None else seen
        marker = (link_id, str(expected_type or ""))
        if marker in seen:
            raise ValueError("工作流连线存在循环，无法转换")
        seen.add(marker)
        source = links.get(link_id)
        if source is None:
            raise ValueError(f"工作流连线 {link_id} 缺少来源节点")
        source_id, source_slot = source
        source_node = nodes.get(source_id)
        if source_node is None:
            raise ValueError("工作流连线指向了不存在的节点")
        source_type = str(source_node.get("type") or "")
        if source_type == "PrimitiveNode":
            return _primitive_value(source_node)
        if _is_ui_passthrough_type(source_type):
            source_inputs = source_node.get("inputs") or []
            if not source_inputs or not isinstance(source_inputs[0], dict):
                raise ValueError("Reroute 节点没有输入连线")
            next_link = source_inputs[0].get("link")
            if next_link is None:
                raise ValueError("Reroute 节点没有输入连线")
            return resolve_link(int(next_link), expected_type, seen)
        if source_node.get("mode", 0) == 2:
            raise MutedSource(f"工作流输入依赖已静音的节点：{source_type}")
        if source_node.get("mode", 0) == 4:
            output_items = (
                source_node.get("outputs")
                if isinstance(source_node.get("outputs"), list)
                else []
            )
            output_type = (
                output_items[source_slot].get("type")
                if source_slot < len(output_items)
                and isinstance(output_items[source_slot], dict)
                else expected_type
            )
            for source_input in source_node.get("inputs") or []:
                if not isinstance(source_input, dict) or source_input.get("link") is None:
                    continue
                if source_input.get("type") in ("*", output_type):
                    return resolve_link(
                        int(source_input["link"]), expected_type, seen
                    )
            raise ValueError(f"bypass 节点 {source_type} 找不到可透传的输入")
        return [source_id, source_slot]

    workflow: dict[str, dict] = {}
    for node_id in sorted(
        active,
        key=lambda value: (0, int(value)) if value.isdigit() else (1, value),
    ):
        node = nodes[node_id]
        node_type = str(node.get("type") or "")
        if (
            node_type in UI_SPECIAL_NODE_TYPES
            or _is_ui_passthrough_type(node_type)
            or node.get("mode", 0) == 2
        ):
            continue
        node_info = object_info.get(node_type)
        if not isinstance(node_info, dict):
            continue
        ui_inputs = {
            str(item.get("name")): item
            for item in node.get("inputs") or []
            if isinstance(item, dict) and item.get("name")
        }
        widget_values = _ui_widget_values(node, node_info)
        inputs: dict[str, object] = {}
        for name, definition, required in _schema_inputs(node_info):
            input_type = (
                str(definition[0]) if isinstance(definition, (list, tuple)) else ""
            )
            if input_type == "COMFY_AUTOGROW_V3":
                prefix = f"{name}."
                grouped_count = 0
                for ui_name, ui_input in ui_inputs.items():
                    if not ui_name.startswith(prefix) or ui_input.get("link") is None:
                        continue
                    try:
                        inputs[ui_name] = resolve_link(int(ui_input["link"]), input_type)
                    except MutedSource:
                        continue
                    grouped_count += 1
                options = _definition_options(definition)
                template = (
                    options.get("template")
                    if isinstance(options.get("template"), dict)
                    else {}
                )
                minimum = int(template.get("min") or 0)
                if grouped_count < minimum:
                    raise ValueError(
                        f"{node_type} 的动态输入 {name} 至少需要 {minimum} 项"
                    )
                continue
            ui_input = ui_inputs.get(name)
            link_id = ui_input.get("link") if isinstance(ui_input, dict) else None
            if link_id is not None:
                inputs[name] = resolve_link(
                    int(link_id),
                    definition[0] if isinstance(definition, (list, tuple)) else None,
                )
                continue
            if _definition_is_widget(definition):
                if name in widget_values:
                    inputs[name] = widget_values[name]
                    continue
                options = _definition_options(definition)
                if "default" in options:
                    inputs[name] = options["default"]
                    continue
            if required and not _definition_is_widget(definition):
                raise ValueError(
                    f"{node_type} 的必填输入 {name} 没有连线，无法转换"
                )
        title = str(node.get("title") or "").strip()
        workflow[node_id] = {
            "class_type": node_type,
            "inputs": inputs,
            "_meta": {"title": title or node_type},
        }

    if not workflow:
        raise ValueError("工作流没有可执行的输出节点")
    return normalize_workflow(workflow)


async def _saved_workflow_meta(
    client: httpx.AsyncClient,
    base_url: str,
    path: str,
    object_info: dict | None = None,
) -> dict:
    item = {
        "path": path,
        "name": path.rsplit("/", 1)[-1].removesuffix(".json"),
        "format": "unknown",
        "output_type": "",
        "importable": False,
    }
    try:
        response = await client.get(
            f"{base_url}/api/userdata/{quote(path, safe='')}"
        )
        response.raise_for_status()
        raw = response.json()
        if _is_ui_workflow(raw):
            item["format"] = "ui"
            if object_info is None:
                info_response = await client.get(f"{base_url}/object_info")
                info_response.raise_for_status()
                object_info = info_response.json()
            workflow = convert_ui_workflow(raw, object_info)
            item["importable"] = True
            item["output_type"] = detect_output_type(workflow)
            return item
        workflow = normalize_workflow(raw)
        item["format"] = "api"
        item["importable"] = True
        item["output_type"] = detect_output_type(workflow)
    except Exception as exc:  # noqa: BLE001
        item["error"] = str(exc)[:200]
    return item


async def discover_saved_workflows(
    base_url: str,
    timeout_seconds: float = 10.0,
) -> list[dict]:
    """列出 ComfyUI 保存过的工作流，并标记可直接导入或可转换的 UI 格式。"""
    base = str(base_url or "").strip().rstrip("/")
    if not base:
        raise ValueError("ComfyUI 地址为空")
    async with httpx.AsyncClient(
        timeout=timeout_seconds, follow_redirects=True
    ) as client:
        response = await client.get(
            f"{base}/api/userdata",
            params={"dir": "workflows", "recurse": "true"},
        )
        response.raise_for_status()
        paths = response.json()
        if not isinstance(paths, list):
            raise ValueError("ComfyUI 返回的工作流目录格式不正确")
        try:
            info_response = await client.get(f"{base}/object_info")
            info_response.raise_for_status()
            object_info = info_response.json()
        except Exception:  # noqa: BLE001
            object_info = None
        files = []
        for path in paths:
            if (
                not isinstance(path, str)
                or not path.lower().endswith(".json")
                or path.lower().endswith(".bak")
            ):
                continue
            relative = path.removeprefix("workflows/").lstrip("/")
            files.append(f"workflows/{relative}")
        items = await asyncio.gather(
            *(
                _saved_workflow_meta(client, base, path, object_info)
                for path in files
            )
        )
    return sorted(items, key=lambda item: str(item.get("path") or "").lower())


async def fetch_saved_workflow(
    base_url: str,
    path: str,
    timeout_seconds: float = 20.0,
) -> tuple[dict, str]:
    """读取一个已保存工作流，并把兼容的 UI 格式转换成 API 格式。"""
    base = str(base_url or "").strip().rstrip("/")
    wanted = str(path or "").strip()
    if not base:
        raise ValueError("ComfyUI 地址为空")
    if not wanted.lower().endswith(".json"):
        raise ValueError("请选择 JSON 工作流文件")
    async with httpx.AsyncClient(
        timeout=timeout_seconds, follow_redirects=True
    ) as client:
        response = await client.get(
            f"{base}/api/userdata/{quote(wanted, safe='')}"
        )
        response.raise_for_status()
        raw = response.json()
        if _is_ui_workflow(raw):
            info_response = await client.get(f"{base}/object_info")
            info_response.raise_for_status()
            raw = convert_ui_workflow(raw, info_response.json())
    workflow = normalize_workflow(raw)
    return workflow, detect_output_type(workflow)


def detect_fields(workflow: dict) -> dict:
    """识别最常用的可编辑输入；识别失败时前端仍允许手动映射。"""
    if is_openjutsu_workflow(workflow):
        return _openjutsu_fields(workflow)
    fields: dict[str, dict] = {}
    text_nodes: list[tuple[str, str, str]] = []
    for node_id, node in workflow.items():
        if not isinstance(node, dict):
            continue
        class_type = str(node.get("class_type") or "")
        inputs = node.get("inputs") if isinstance(node.get("inputs"), dict) else {}
        title = str((node.get("_meta") or {}).get("title") or "")
        text_key = next(
            (
                key
                for key in ("text", "prompt", "positive_prompt", "输入提示词")
                if isinstance(inputs.get(key), str)
            ),
            None,
        )
        if class_type == "PrimitiveStringMultiline" and isinstance(inputs.get("value"), str):
            text_key = "value"
        read_only = any(
            marker in title.lower()
            for marker in ("只读", "readonly", "read-only", "增强后")
        )
        if (
            text_key
            and not read_only
            and (
                class_type in ("CLIPTextEncode", "CLIPTextEncodeSDXL")
                or class_type == "TE_text_display"
                or class_type == "PrimitiveStringMultiline"
                or "prompt" in text_key.lower()
                or "提示词" in title
                or "文本" in title
            )
        ):
            text_nodes.append((node_id, title.lower(), text_key))
        for key in ("seed", "noise_seed"):
            if key in inputs:
                fields.setdefault("seed", {"path": f"{node_id}.inputs.{key}", "label": "随机种子"})
        for key in ("width", "height"):
            if _is_scalar(inputs.get(key)):
                fields.setdefault(key, {"path": f"{node_id}.inputs.{key}", "label": "宽度" if key == "width" else "高度"})
        if class_type == 'WJILatentPreset':
            for key, native in (('width', '自定义宽'), ('height', '自定义高')):
                if _is_scalar(inputs.get(native)):
                    fields.setdefault(key, {'path': f'{node_id}.inputs.{native}', 'label': '宽度' if key == 'width' else '高度'})
        if key := ("megapixels" if "megapixels" in inputs else None):
            if _is_scalar(inputs.get(key)):
                fields.setdefault(
                    "megapixels",
                    {"path": f"{node_id}.inputs.{key}", "label": "清晰度（MP）"},
                )
        if "aspect_ratio" in inputs and isinstance(inputs.get("aspect_ratio"), str):
            fields.setdefault(
                "aspect_ratio",
                {"path": f"{node_id}.inputs.aspect_ratio", "label": "画幅"},
            )
        # 采样/成片参数：ComfyUI 里这些值一旦存进工作流就成了死值，
        # 出问题时无法在 ShotFilm 侧覆盖，所以这里一并识别成可提交字段。
        for key, label in (
            ("frame_rate", "帧率"),
            ("steps", "步数"),
            ("sampler_name", "采样器"),
            ("scheduler", "调度器"),
        ):
            if key in inputs and _is_scalar(inputs.get(key)):
                fields.setdefault(
                    key,
                    {"path": f"{node_id}.inputs.{key}", "label": label},
                )
        if (
            _is_scalar(inputs.get("value"))
            and (
                "duration" in title.lower()
                or "时长" in title
                or class_type in ("PrimitiveFloat", "PrimitiveInt")
                and any(
                    marker in title.lower()
                    for marker in ("duration", "seconds", "length")
                )
            )
        ):
            fields.setdefault(
                "duration",
                {"path": f"{node_id}.inputs.value", "label": "视频时长"},
            )

    negative = next(
        (
            (node_id, title, text_key)
            for node_id, title, text_key in text_nodes
            if "negative" in title or "负向" in title or "反向" in title
        ),
        None,
    )
    positive = next(
        (
            (node_id, title, text_key)
            for node_id, title, text_key in text_nodes
            if (negative is None or (node_id, title) != negative[:2])
            and ("positive" in title or "正向" in title or "提示词" in title)
        ),
        None,
    )
    if positive is None and text_nodes:
        positive = text_nodes[0]
    if negative is None and len(text_nodes) > 1:
        negative = next((item for item in text_nodes if item[:2] != positive[:2]), None)
    if positive:
        fields["positive_prompt"] = {
            "path": f"{positive[0]}.inputs.{positive[2]}",
            "label": "正向提示词",
        }
    if negative:
        fields["negative_prompt"] = {
            "path": f"{negative[0]}.inputs.{negative[2]}",
            "label": "负向提示词",
        }
    if positive and isinstance(workflow[positive[0]].get("inputs", {}).get("negative_prompt"), str):
        fields["negative_prompt"] = {
            "path": f"{positive[0]}.inputs.negative_prompt",
            "label": "负向提示词",
        }
    first_frame = _linked_input_image_path(workflow, "first_frame")
    last_frame = _linked_input_image_path(workflow, "last_frame")
    if first_frame:
        fields["first_frame"] = {
            "path": first_frame,
            "label": "首帧",
        }
    if last_frame:
        fields["last_frame"] = {
            "path": last_frame,
            "label": "尾帧",
        }
    if not first_frame and not last_frame and h3_dynamic_frame_slots(workflow):
        # 不写 first_frame 键：那个键代表「原生首帧工作流」，会清空多参考图。
        # 这里只声明首尾帧可按本次输入接入，真正的 LoadImage 在提交时才建。
        fields["frame_slots"] = {
            "dynamic": True,
            "inputs": list(FRAME_SLOT_INPUTS),
            "label": "首帧 / 尾帧（按本次输入自动接入 H3 条件节点）",
        }
    if is_h3_v2v_workflow(workflow):
        video_path = next(
            (
                f"{node_id}.inputs.video"
                for node_id, node in workflow.items()
                if isinstance(node, dict)
                and str(node.get("class_type") or "") in VIDEO_LOADER_NODE_TYPES
                and isinstance((node.get("inputs") or {}).get("video"), str)
            ),
            None,
        )
        if video_path:
            fields["source_video"] = {
                "path": video_path,
                "label": "源视频（H3 V2V）",
            }
    reference_paths = _linked_reference_paths(workflow) or _load_image_paths(workflow)
    reference_paths = [
        path for path in reference_paths if path not in {first_frame, last_frame}
    ]
    if reference_paths:
        capacity = reference_slot_capacity(workflow, fallback=len(reference_paths))
        label = (
            f"参考图片（最多 {capacity} 张）"
            if capacity > len(reference_paths)
            else f"参考图片（{len(reference_paths)} 张）"
        )
        fields["reference_images"] = {
            "paths": reference_paths,
            "label": label,
        }
        fields["reference_image"] = {
            "path": reference_paths[0],
            "label": "参考图片",
        }
    return fields


def detect_output_type(workflow: dict) -> str:
    class_types = {
        str(node.get("class_type") or "")
        for node in normalize_workflow(workflow).values()
        if isinstance(node, dict)
    }
    if class_types & VIDEO_OUTPUT_NODES:
        return "video"

    # 自定义视频节点通常没有统一 class_type，只能从输出节点名和文件名判断。
    for class_type in class_types:
        lowered = class_type.lower()
        is_output_node = any(
            marker in lowered
            for marker in ("save", "preview", "output", "combine", "export")
        )
        if is_output_node and any(
            marker in lowered for marker in ("video", "webm", "mp4", "movie")
        ):
            return "video"

    for node in normalize_workflow(workflow).values():
        if not isinstance(node, dict):
            continue
        inputs = node.get("inputs") if isinstance(node.get("inputs"), dict) else {}
        filename = str(
            inputs.get("filename_prefix")
            or inputs.get("filename")
            or inputs.get("save_path")
            or ""
        ).lower()
        if filename.endswith(VIDEO_FILE_EXTENSIONS):
            return "video"
    return "image"


def apply_fields(workflow: dict, field_map: dict, values: dict) -> dict:
    out = normalize_workflow(workflow)
    out = _remove_unsupported_attention_patches(out)
    for node in out.values():
        if not str(node.get("class_type", "")).startswith("MiniMaxH3AudioConditioning"):
            continue
        inputs = node.get("inputs") or {}
        task_type = inputs.get("task_type")
        if isinstance(task_type, str) and " — " in task_type:
            mode = task_type.split(" — ", 1)[0]
            if mode in {"T2VA", "I2VA", "FL2VA", "L2VA", "Ref2VA", "Hybrid"}:
                inputs["task_type"] = mode
    for node_id, node in list(out.items()):
        if isinstance(node, dict) and isinstance(node.get("inputs"), dict):
            out[node_id] = {
                **node,
                "inputs": _flatten_link_groups(dict(node["inputs"])),
            }
    for key, value in (values or {}).items():
        raw_map = field_map.get(key)
        if isinstance(raw_map, dict):
            paths = raw_map.get("paths")
            if paths is None:
                paths = [raw_map.get("path")]
        else:
            paths = [raw_map]
        if not isinstance(paths, list) or not paths:
            continue
        values_for_paths = value if isinstance(value, (list, tuple)) else [value]
        for path, next_value in zip(paths, values_for_paths):
            if not isinstance(path, str) or not path:
                continue
            parts = path.split(".")
            if len(parts) < 3 or parts[1] != "inputs":
                continue
            node = out.get(parts[0])
            if not isinstance(node, dict):
                continue
            inputs = dict(node.get("inputs") or {})
            inputs[".".join(parts[2:])] = next_value
            node = {**node, "inputs": inputs}
            out[parts[0]] = node
    return out


async def probe_instance(
    base_url: str, timeout_seconds: float = 4.0
) -> tuple[bool, int, dict]:
    """Check the endpoints used by a real generation before selecting an instance."""
    base = str(base_url or "").strip().rstrip("/")
    if not base:
        return False, 0, {"error": "ComfyUI 地址为空"}
    try:
        async with httpx.AsyncClient(timeout=timeout_seconds, follow_redirects=True) as client:
            try:
                stats_response = await client.get(f"{base}/system_stats")
            except (httpx.ConnectError, httpx.ConnectTimeout):
                # 只重试只读探测；不重投生成任务，避免云端短断连被误判为缺少模型。
                stats_response = await client.get(f"{base}/system_stats")
            stats_response.raise_for_status()
            stats = stats_response.json()
            queue_length = 0
            queue_response = await client.get(f"{base}/queue")
            if queue_response.is_success:
                queue = queue_response.json()
                queue_length = len(queue.get("queue_running") or []) + len(
                    queue.get("queue_pending") or []
                )
        system = stats.get("system") if isinstance(stats, dict) else {}
        return True, queue_length, {
            "version": str((system or {}).get("comfyui_version") or ""),
        }
    except Exception as exc:  # noqa: BLE001
        return False, 0, {"error": str(exc)[:300]}


async def cancel_remote_prompt(
    base_url: str,
    prompt_id: str,
    timeout_seconds: float = 5.0,
) -> None:
    """Remove a queued prompt and interrupt it if ComfyUI is executing it."""
    base = str(base_url or "").strip().rstrip("/")
    wanted = str(prompt_id or "").strip()
    if not base or not wanted:
        return
    async with httpx.AsyncClient(
        timeout=timeout_seconds,
        follow_redirects=True,
    ) as client:
        queue_response = await client.get(f"{base}/queue")
        queue_response.raise_for_status()
        queue = queue_response.json()
        running = queue.get("queue_running") if isinstance(queue, dict) else []
        pending = queue.get("queue_pending") if isinstance(queue, dict) else []

        def contains(entries: object) -> bool:
            return any(
                isinstance(entry, (list, tuple))
                and len(entry) >= 2
                and str(entry[1]) == wanted
                for entry in entries or []
            )

        is_running = contains(running)
        is_pending = contains(pending)
        if is_pending:
            response = await client.post(
                f"{base}/queue",
                json={"delete": [wanted]},
            )
            response.raise_for_status()
        if is_running:
            response = await client.post(f"{base}/interrupt")
            response.raise_for_status()


def instance_is_stale(instance: ComfyInstance, *, now: datetime | None = None) -> bool:
    if instance.scope == "remote":
        return False
    if not instance.last_seen_at:
        return True
    seen = instance.last_seen_at
    if seen.tzinfo is None:
        seen = seen.replace(tzinfo=timezone.utc)
    current = now or datetime.now(timezone.utc)
    return (current - seen).total_seconds() > INSTANCE_STALE_SECONDS


def is_loopback_url(base_url: str) -> bool:
    host = (urlsplit(str(base_url or "")).hostname or "").lower()
    return host in {"localhost", "::1", "[::1]"} or host.startswith("127.")


def workflow_model_requirements(workflow: dict) -> list[tuple[str, str, str]]:
    """工作流里引用的模型文件名；用于避免把云工作流投到本机。"""
    requirements: list[tuple[str, str, str]] = []
    seen: set[tuple[str, str, str]] = set()
    for node in workflow.values():
        if not isinstance(node, dict):
            continue
        class_type = str(node.get("class_type") or "")
        inputs = node.get("inputs") if isinstance(node.get("inputs"), dict) else {}
        for input_name in MODEL_LOADER_INPUTS.get(class_type, ()):
            value = inputs.get(input_name)
            if not isinstance(value, str) or not value.strip():
                continue
            item = (class_type, input_name, value)
            if item not in seen:
                requirements.append(item)
                seen.add(item)
    return requirements


def _model_combo_values(node_info: object, input_name: str) -> list[str]:
    if not isinstance(node_info, dict):
        return []
    inputs = node_info.get("input") if isinstance(node_info.get("input"), dict) else {}
    definitions = inputs.get("required")
    definitions = definitions if isinstance(definitions, dict) else {}
    definition = definitions.get(input_name)
    if not isinstance(definition, (list, tuple)) or not definition:
        return []
    values = definition[0]
    if not isinstance(values, (list, tuple)):
        return []
    return [str(value) for value in values]


async def instance_supports_workflow_models(
    instance: ComfyInstance, workflow: dict
) -> bool | None:
    """True/False 表示模型是否齐全；None 表示实例没给出可判断的信息。"""
    requirements = workflow_model_requirements(workflow)
    if not requirements or not instance.base_url:
        return None
    class_types = list(dict.fromkeys(item[0] for item in requirements))
    base = instance.base_url.rstrip('/')
    ttl = _object_info_ttl()
    try:
        async with httpx.AsyncClient(timeout=20, follow_redirects=True) as client:
            async def fetch(class_type: str, use_cache: bool = True) -> tuple[dict | None, bool]:
                key = (base, class_type)
                if use_cache and ttl > 0:
                    hit = _OBJECT_INFO_CACHE.get(key)
                    if hit is not None and time.monotonic() - hit[0] <= ttl:
                        return hit[1], True
                response = await client.get(
                    f"{base}/object_info/"
                    f"{quote(class_type, safe='')}"
                )
                payload = response.json() if response.status_code == 200 else None
                node = payload.get(class_type) if isinstance(payload, dict) else None
                if isinstance(node, dict) and ttl > 0:
                    _OBJECT_INFO_CACHE[key] = (time.monotonic(), node)
                return node, False

            fetched = await asyncio.gather(*(fetch(item) for item in class_types))
            definitions_by_type = {name: item[0] for name, item in zip(class_types, fetched)}
            from_cache = {name for name, item in zip(class_types, fetched) if item[1]}

            def missing_types() -> set[str]:
                bad: set[str] = set()
                for class_type, input_name, expected in requirements:
                    options = _model_combo_values(definitions_by_type[class_type], input_name)
                    if options and expected not in options:
                        bad.add(class_type)
                return bad

            bad = missing_types()
            stale = [name for name in class_types if name in bad and name in from_cache]
            if stale:
                # 缓存说缺模型：可能是刚装上，绕过缓存再查一次
                fresh = await asyncio.gather(*(fetch(item, use_cache=False) for item in stale))
                definitions_by_type.update({name: item[0] for name, item in zip(stale, fresh)})
                bad = missing_types()
            if bad:
                return False
    except (httpx.HTTPError, ValueError):
        return None
    return True


async def choose_instance(
    session: AsyncSession,
    *,
    user_id: str,
    pool: str | None = None,
    required_tags: list[str] | None = None,
    workflow: dict | None = None,
    submission: AsyncExitStack | None = None,
    exclude_instance_ids: set[str] | list[str] | tuple[str, ...] | None = None,
) -> ComfyInstance:
    excluded = {str(item) for item in (exclude_instance_ids or ()) if item}
    stmt = select(ComfyInstance).where(
        ComfyInstance.user_id == user_id,
        ComfyInstance.enabled.is_(True),
    )
    if pool:
        stmt = stmt.where(ComfyInstance.scope == pool)
    rows = (await session.execute(stmt)).scalars().all()
    if pool == "local":
        direct_rows = (
            await session.execute(
                select(ComfyInstance).where(
                    ComfyInstance.user_id == user_id,
                    ComfyInstance.enabled.is_(True),
                    ComfyInstance.scope == "remote",
                )
            )
        ).scalars().all()
        rows = list(rows) + [
            row for row in direct_rows if is_loopback_url(row.base_url)
        ]
    now = datetime.now(timezone.utc)
    for row in rows:
        if instance_is_stale(row, now=now):
            row.status = "offline"
    if excluded:
        rows = [row for row in rows if str(row.id) not in excluded]
    # 角色板只使用专属回环地址，同时避免其他工作流被分配到这台机器。
    sheet = INSTANCE_TAG in (required_tags or [])
    rows = [row for row in rows if (INSTANCE_TAG in (row.tags or [])) == sheet]
    if sheet:
        rows = [row for row in rows if row.scope == "remote" and row.base_url.rstrip("/") == "http://127.0.0.1:8188"]
    remote_rows = [row for row in rows if row.scope == "remote"]
    probe_started = time.monotonic()
    probes = await asyncio.gather(*(probe_instance(row.base_url) for row in remote_rows))
    for row, (online, queue_length, _detail) in zip(remote_rows, probes):
        row.status = "online" if online else "offline"
        row.queue_length = queue_length
    required = set(required_tags or [])
    compatible = [
        row
        for row in rows
        if row.status == "online" and required.issubset(set(row.tags or []))
    ]
    mismatched: list[ComfyInstance] = []
    if workflow:
        support = await asyncio.gather(
            *(instance_supports_workflow_models(row, workflow) for row in compatible)
        )
        supported: list[ComfyInstance] = []
        for row, matches in zip(compatible, support):
            if matches is False:
                mismatched.append(row)
            else:
                supported.append(row)
        compatible = supported
        if not compatible and pool == "local" and mismatched:
            external = (
                await session.execute(
                    select(ComfyInstance).where(
                        ComfyInstance.user_id == user_id,
                        ComfyInstance.enabled.is_(True),
                        ComfyInstance.scope == "remote",
                    )
                )
            ).scalars().all()
            external = [
                row for row in external
                if not is_loopback_url(row.base_url) and str(row.id) not in excluded
            ]
            probes = await asyncio.gather(
                *(probe_instance(row.base_url) for row in external)
            )
            for row, (online, queue_length, _detail) in zip(external, probes):
                row.status = "online" if online else "offline"
                row.queue_length = queue_length
            external = [
                row
                for row in external
                if row.status == "online"
                and required.issubset(set(row.tags or []))
            ]
            support = await asyncio.gather(
                *(instance_supports_workflow_models(row, workflow) for row in external)
            )
            compatible.extend(
                row for row, matches in zip(external, support) if matches is not False
            )
    if not compatible:
        scope_label = {"local": "本机", "lan": "局域网", "remote": "远程"}.get(pool or "", "")
        suffix = "（在线实例缺少工作流所需模型）" if mismatched else ""
        raise ValueError(f"没有在线且兼容的{scope_label} ComfyUI 实例{suffix}")
    # q1125o：从探测到这里之间可能有别的请求已在某台提交完（计数已释放，但本次探测的队列里还没有），补上。
    chosen = min(compatible, key=lambda row: (
        remote_load(row, probe_started),
        row.name,
    ))
    # 选中和计数之间没有 await：几个出片子任务并发选机时，后来的一定看得到先来的这一单。
    if submission is not None and chosen.scope == "remote":
        address = chosen.base_url.rstrip('/')
        _remote_submissions[address] += 1

        def release() -> None:
            _remote_submissions[address] -= 1
            if not _remote_submissions[address]:
                del _remote_submissions[address]
            _recent_releases.setdefault(address, []).append(time.monotonic())

        submission.callback(release)
    chosen.status = "online"
    chosen.last_seen_at = now
    return chosen


def remote_load(row: ComfyInstance, probe_started: float | None = None) -> int:
    """选机用的负载：探测到的队列 + 本进程正在提交的 + 探测开始后才提交完的（探测里还看不到）。"""
    load = int(row.queue_length or 0)
    if row.scope != "remote":
        return load
    address = str(row.base_url or "").rstrip('/')
    load += _remote_submissions[address] if address in _remote_submissions else 0
    now = time.monotonic()
    marks = [t for t in _recent_releases.get(address, []) if now - t <= _RECENT_RELEASE_KEEP_SEC]
    if marks:
        _recent_releases[address] = marks
    else:
        _recent_releases.pop(address, None)
    if probe_started is not None:
        load += sum(1 for t in marks if t >= probe_started)
    return load


async def ready_remote_count(
    session: AsyncSession,
    user_id: str,
    video_model: str | None = None,
    *,
    use_cache: bool = True,
) -> int | None:
    """q1125o：现在真正能接这个工作流的远程云机有几台（按实时探测，不看库里可能过时的 status）。

    关着的云机不算，刚开起来的算；工作流缺模型的（instance_supports_workflow_models 为 False）不算。
    同一地址只算一台。查不了（库 / 工作流读取出错）返回 None，调用方退回原来的算法。
    结果缓存 15 秒，整集排程每轮都会问，避免反复探测。
    """
    try:
        from app.models import ComfyWorkflow

        workflow_id = ""
        text = str(video_model or "")
        if text.startswith("__comfy_workflow__:"):
            workflow_id = text.split(":", 1)[1].strip()
        key = (str(user_id), workflow_id)
        now = time.monotonic()
        cached = _READY_COUNT_CACHE.get(key)
        if use_cache and cached and now - cached[0] <= _READY_COUNT_TTL_SEC:
            return cached[1]
        rows = (await session.execute(select(ComfyInstance).where(
            ComfyInstance.user_id == user_id,
            ComfyInstance.scope == "remote",
            ComfyInstance.enabled.is_(True),
        ))).scalars().all()
        if any(not isinstance(row, ComfyInstance) for row in rows):
            return None  # 不是实例行（例如只查了地址的替身会话）：交给调用方原来的算法
        rows = [row for row in rows if str(row.base_url or "").strip()]
        workflow_json = None
        if workflow_id:
            workflow = await session.get(ComfyWorkflow, workflow_id)
            if workflow is not None and getattr(workflow, "user_id", user_id) == user_id:
                workflow_json = workflow.workflow_json
        probes = await asyncio.gather(*(probe_instance(row.base_url) for row in rows))
        online = [row for row, probe in zip(rows, probes) if probe and probe[0]]
        if workflow_json and online:
            support = await asyncio.gather(
                *(instance_supports_workflow_models(row, workflow_json) for row in online)
            )
            online = [row for row, ok in zip(online, support) if ok is not False]
        count = len({str(row.base_url).rstrip('/') for row in online})
        _READY_COUNT_CACHE[key] = (now, count)
        return count
    except Exception:  # noqa: BLE001 - 探测不了就让调用方用原来的库内状态
        return None


def lease_deadline(seconds: int = 60) -> datetime:
    return datetime.now(timezone.utc) + timedelta(seconds=seconds)
