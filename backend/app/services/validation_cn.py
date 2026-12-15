"""把 FastAPI / pydantic 的 422 校验错误翻成中文（11-25 打磨 3）。

纯函数，不依赖 app 配置，main.py 的 RequestValidationError 处理器调用它。

兼容约定（前端靠这些做判断，不要改）：
- 返回体的 `detail` 仍然是**一个字符串**（以前是「loc: 英文 msg」），现在换成中文说明 + 下一步；
  前端 api.ts / ProjectCanvas / ComicList 都按字符串读 detail，`chineseHttpMessage` 见到中文原样显示。
- 中文说明里带着原始字段路径（例如「邮箱（email）」），Login.tsx 按 /email/i、/password/i
  区分 422 的原因，照样能命中。
- 原始的 pydantic 错误列表原样放在 `errors`，以前的英文 detail 放在 `raw_detail`。
"""

from __future__ import annotations

import re
from typing import Any, Iterable

_CJK = re.compile(r"[\u4e00-\u9fff]")

# 请求里的位置
LOCATION_NAMES: dict[str, str] = {
    "body": "提交的内容",
    "query": "网址参数",
    "path": "网址路径",
    "header": "请求头",
    "cookie": "Cookie",
}

# 常见字段名 → 中文（没收录的照原样显示英文字段名）
FIELD_NAMES: dict[str, str] = {
    "email": "邮箱",
    "password": "密码",
    "old_password": "原密码",
    "new_password": "新密码",
    "nickname": "昵称",
    "display_name": "显示名",
    "name": "名称",
    "title": "标题",
    "subtitle": "副标题",
    "description": "说明",
    "prompt": "提示词",
    "frame_prompt": "首帧提示词",
    "video_prompt": "视频提示词",
    "source_prompt": "原提示词",
    "image_prompt_override": "出图提示词",
    "instruction": "补充要求",
    "content": "内容",
    "text": "文字",
    "message": "消息",
    "body": "正文",
    "note": "备注",
    "idea": "想法",
    "synopsis": "故事梗概",
    "script_text": "剧本",
    "raw_text": "原文",
    "audio_text": "配音文字",
    "model_str": "模型",
    "upstream_model": "上游模型",
    "target_model": "目标模型",
    "provider_key": "模型渠道",
    "api_key": "API Key",
    "base_url": "接口地址",
    "url": "地址",
    "image_url": "图片地址",
    "audio_url": "音频地址",
    "cover_url": "封面地址",
    "avatar_url": "头像地址",
    "ratio": "画面比例",
    "size": "尺寸",
    "resolution": "分辨率",
    "width": "宽度",
    "height": "高度",
    "duration": "时长",
    "duration_sec": "时长（秒）",
    "time_sec": "时间点（秒）",
    "start_sec": "开始时间（秒）",
    "end_sec": "结束时间（秒）",
    "speed": "倍速",
    "count": "数量",
    "episode_count": "集数",
    "temperature": "温度",
    "max_tokens": "最大字数",
    "voice_key": "音色",
    "role": "角色",
    "kind": "类型",
    "type": "类型",
    "op": "操作",
    "mode": "模式",
    "scene": "场景",
    "stage": "步骤",
    "status": "状态",
    "style_key": "风格",
    "prod_style": "制作风格",
    "shot_tier": "分镜档位",
    "first_frame_mode": "参考方式",
    "tags": "标签",
    "required_tags": "需要的标签",
    "aliases": "别名",
    "params": "参数",
    "config": "配置",
    "data": "数据",
    "payload": "参数",
    "nodes": "画布节点",
    "edges": "画布连线",
    "viewport": "画布视口",
    "zoom": "缩放",
    "x": "横坐标",
    "y": "纵坐标",
    "position": "位置",
    "source": "起点",
    "target": "终点",
    "source_handle": "起点端口",
    "target_handle": "终点端口",
    "target_node_id": "目标节点",
    "target_node_ids": "目标节点",
    "selected_node_ids": "选中的节点",
    "revision": "版本号",
    "version": "版本",
    "expected_version": "版本",
    "id": "ID",
    "ids": "ID 列表",
    "project_id": "项目",
    "episode_id": "剧集",
    "last_episode_id": "上一集",
    "clip_id": "片段",
    "clip_ids": "片段",
    "fragment_ids": "片段",
    "asset_id": "素材",
    "asset_ids": "素材",
    "ref_asset_ids": "参考素材",
    "referenced_asset_ids": "引用的素材",
    "ref_image_urls": "参考图",
    "ref_video_urls": "参考视频",
    "ref_audio_urls": "参考音频",
    "ref_urls": "参考文件",
    "workflow_id": "工作流",
    "workflow_json": "工作流内容",
    "field_map": "字段映射",
    "instance_id": "ComfyUI 实例",
    "instance_ids": "ComfyUI 实例",
    "conversation_id": "对话",
    "agent_id": "智能体",
    "filename": "文件名",
    "data_base64": "文件内容",
    "attachments": "附件",
    "episodes": "剧集",
    "shots": "镜头",
    "history": "历史记录",
    "graph": "画布",
    "enabled": "启用",
    "sort_order": "排序",
    "label": "名称",
    "key": "键",
    "domain": "任务大类",
    "task_type": "任务类型",
}

_GENERIC_HINT = "请按提示改好后重新提交；如果是页面自动发出的请求，按 Ctrl+F5 刷新页面后再试，还不行请把这条提示截图发给开发者"
_URL_HINT = "网址里的参数不对，请从页面上重新进入；还不行请把这条提示截图发给开发者"
_JSON_HINT = "请求内容不是完整的 JSON，按 Ctrl+F5 刷新页面后再试；还不行请把这条提示截图发给开发者"


def _num(value: Any) -> str:
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    return str(value)


def _expected(ctx: dict) -> str:
    text = str(ctx.get("expected") or "").strip()
    return text.replace(" or ", " / ").replace("'", "") or "规定的几个值"


def _strip_prefix(msg: str) -> str:
    return re.sub(r"^(Value error|Assertion failed),\s*", "", msg.strip())


def _too_short(ctx: dict) -> str:
    n = ctx.get("min_length")
    return "不能为空" if n in (1, "1") else f"太短，至少 {_num(n)} 个字"


def _list_short(ctx: dict) -> str:
    n = ctx.get("min_length")
    return "不能为空" if n in (1, "1") else f"至少要有 {_num(n)} 项"


def _list_long(ctx: dict) -> str:
    actual = ctx.get("actual_length")
    tail = f"（现在有 {_num(actual)} 项）" if actual is not None else ""
    return f"最多 {_num(ctx.get('max_length'))} 项{tail}"


_TYPE_REASONS: dict[str, Any] = {
    "missing": "必须填写",
    "string_too_short": _too_short,
    "string_too_long": lambda c: f"太长，最多 {_num(c.get('max_length'))} 个字",
    "too_short": _list_short,
    "too_long": _list_long,
    "string_type": "要填文字",
    "string_unicode": "要填文字",
    "string_pattern_mismatch": "格式不对",
    "int_type": "要填整数",
    "int_parsing": "要填整数",
    "int_from_float": "要填整数（不能带小数）",
    "float_type": "要填数字",
    "float_parsing": "要填数字",
    "decimal_type": "要填数字",
    "decimal_parsing": "要填数字",
    "finite_number": "要填正常的数字（不能是 NaN 或无穷大）",
    "bool_type": "要填「是 / 否」（true / false）",
    "bool_parsing": "要填「是 / 否」（true / false）",
    "greater_than": lambda c: f"要大于 {_num(c.get('gt'))}",
    "greater_than_equal": lambda c: f"不能小于 {_num(c.get('ge'))}",
    "less_than": lambda c: f"要小于 {_num(c.get('lt'))}",
    "less_than_equal": lambda c: f"不能大于 {_num(c.get('le'))}",
    "multiple_of": lambda c: f"要是 {_num(c.get('multiple_of'))} 的整数倍",
    "literal_error": lambda c: f"只能是：{_expected(c)}",
    "enum": lambda c: f"只能是：{_expected(c)}",
    "dict_type": "格式不对，应该是一组键值（对象）",
    "model_type": "格式不对，应该是一组键值（对象）",
    "model_attributes_type": "格式不对，应该是一组键值（对象）",
    "list_type": "格式不对，应该是列表",
    "tuple_type": "格式不对，应该是列表",
    "set_type": "格式不对，应该是列表",
    "json_invalid": "不是合法的 JSON",
    "json_type": "不是合法的 JSON",
    "url_type": "网址格式不对",
    "url_parsing": "网址格式不对",
    "url_scheme": "网址格式不对（要以 http:// 或 https:// 开头）",
    "url_syntax_violation": "网址格式不对",
    "url_too_long": "网址太长",
    "uuid_type": "ID 格式不对",
    "uuid_parsing": "ID 格式不对",
    "datetime_type": "日期时间格式不对",
    "datetime_parsing": "日期时间格式不对",
    "datetime_from_date_parsing": "日期时间格式不对",
    "date_type": "日期格式不对",
    "date_parsing": "日期格式不对",
    "date_from_datetime_parsing": "日期格式不对",
    "time_type": "时间格式不对",
    "time_parsing": "时间格式不对",
    "extra_forbidden": "后端不认识这个字段（页面和后端版本可能不一致）",
    "none_required": "这里不该有值",
    "union_tag_invalid": "类型不对",
    "union_tag_not_found": "缺少类型字段",
    "bytes_too_long": lambda c: f"太大，最多 {_num(c.get('max_length'))} 字节",
    "bytes_too_short": lambda c: f"太小，至少 {_num(c.get('min_length'))} 字节",
}


def field_label(loc: Iterable[Any] | None) -> tuple[str, str, str]:
    """返回 (位置, 字段中文名, 原始路径)。

    ("body", "nodes", 2, "position") → ("body", "画布节点第 3 项的位置", "nodes.2.position")
    """
    parts = list(loc or [])
    where = ""
    if parts and isinstance(parts[0], str) and parts[0] in LOCATION_NAMES:
        where = parts.pop(0)
    path = ".".join(str(p) for p in parts)
    label = ""
    for part in parts:
        if isinstance(part, int) or (isinstance(part, str) and part.isdigit()):
            label += f"第 {int(part) + 1} 项"
            continue
        name = FIELD_NAMES.get(str(part), str(part))
        label = f"{label}的{name}" if label else name
    return where, label, path


def error_reason(err: dict) -> str:
    """单条 pydantic 错误 → 中文原因。"""
    kind = str(err.get("type") or "")
    ctx = err.get("ctx") if isinstance(err.get("ctx"), dict) else {}
    msg = str(err.get("msg") or "").strip()
    if kind in ("value_error", "assertion_error") or kind.startswith("value_error"):
        text = _strip_prefix(msg)
        if _CJK.search(text):
            return text  # 模型校验器自己写的中文，原样用
        if "email" in text.lower():
            return "格式不正确，要像 you@example.com 这样"
        return f"内容不符合要求（{text[:120]}）" if text else "内容不符合要求"
    reason = _TYPE_REASONS.get(kind)
    if callable(reason):
        try:
            return reason(ctx)
        except Exception:  # noqa: BLE001 - ctx 结构变了就退回通用说法
            reason = None
    if isinstance(reason, str):
        return reason
    if _CJK.search(msg):
        return msg
    return f"没通过检查（{msg[:120]}）" if msg else "没通过检查"


def describe_error(err: dict) -> dict:
    where, label, path = field_label(err.get("loc"))
    reason = error_reason(err)
    if str(err.get("type") or "") in ("json_invalid", "json_type"):
        field = ""  # loc 里的数字是 JSON 出错的字符位置，不是字段
    elif label and path and label != path:
        field = f"{label}（{path}）"
    else:
        field = label or path
    return {
        "where": where,
        "field": path,
        "field_label": label,
        "reason": reason,
        "text": f"{field}：{reason}" if field else reason,
    }


def next_step(errors: list[dict]) -> str:
    kinds = {str(e.get("type") or "") for e in errors}
    if kinds & {"json_invalid", "json_type"}:
        return _JSON_HINT
    places = {field_label(e.get("loc"))[0] for e in errors}
    if places and places <= {"query", "path"}:
        return _URL_HINT
    return _GENERIC_HINT


def legacy_detail(errors: list[dict]) -> str:
    """以前返回的英文 detail（第一条的「loc: msg」），留在 raw_detail 里方便排查。"""
    first = (errors or [{}])[0]
    loc = ".".join(str(p) for p in first.get("loc", []) if p not in ("body", "query"))
    msg = first.get("msg", "参数不合法")
    return f"{loc}: {msg}" if loc else str(msg)


def chinese_validation_detail(errors: list[dict], *, limit: int = 3) -> tuple[str, list[dict]]:
    """返回 (中文 detail 字符串, 每条错误的中文说明)。errors 要先过 jsonable_encoder。"""
    errors = [e for e in (errors or []) if isinstance(e, dict)]
    items = [describe_error(e) for e in errors]
    hint = next_step(errors)
    if not items:
        return f"提交的内容没通过检查。{hint}", items
    shown = "；".join(item["text"] for item in items[:limit])
    more = f"（另外还有 {len(items) - limit} 处）" if len(items) > limit else ""
    places = {item["where"] for item in items}
    subject = "请求参数" if places and places <= {"query", "path"} else "提交的内容"
    if len(items) == 1:
        head = f"{subject}没通过检查："
    else:
        head = f"{subject}有 {len(items)} 处没通过检查："
    return f"{head}{shown}{more}。{hint}", items
