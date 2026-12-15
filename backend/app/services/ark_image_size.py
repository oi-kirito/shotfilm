"""方舟出图的档位 → 像素（B1-B，11-25 打磨 5：用户拍板「档位按长边」）。

只管**方舟这条路**（渠道协议 ark、模型没声明特殊 image_protocol）：后端把像素值直接发给上游
（官方「方式 2：指定宽高像素值」），所以档位名应该和像素对得上：

- 1K / 2K / 4K = 长边 1024 / 2048 / 4096，短边按画幅比例算，取整到 16 的倍数；
- 再按模型的总像素范围夹一下：低于下限的等比放大到刚好够，高于上限的等比缩小到刚好不超。

总像素范围以火山方舟官方「图片生成 API」文档为准（https://www.volcengine.com/docs/82379/1541523 ，
size 参数，2026-11-25 查）：
- Seedream 4.0：[1280x720（921600）, 4096x4096（16777216）]
- Seedream 5.0 pro / 5.0 flash / 5.5：[1280x720（921600）, 2048x2048x1.1025（4624220）]
- 宽高比都在 [1/16, 16]。文档没要求宽高是 8 或 16 的倍数（它的有效示例 1600x600 就不是 16 的倍数），
  这里取 16 的倍数只是更稳妥。

打磨 6（11-25 用户拍板）：
- 档位看「这一代的上限装不装得下长边 × 长边」：Seedream 5.0 / 5.5 装不下 4K（4096×4096 > 4624220），只给 1K / 2K；
  4.0 照旧 1K / 2K / 4K。老项目里存着 4K 的，出图时按 2K 处理，并在任务结果的 size_note 里写一句。
- 用 `ep-` 接入点 id 接的模型认不出代际：设置里模型条目可以选「Seedream 版本」，存在 capabilities 的
  `seedream_generation`（"4.0" / "5.0" / "5.5"，空或 "auto" = 自动识别），识别代际时优先用它，其次按模型 id 认。

grsai / Agnes / 聚合站 / media / muse2api / ComfyUI 都不走这里，口径不变（仍用 `_shared.size_for`）。
本模块不 import 任何 app 模块：`ark/image.py` 和 `image_size_preview.py` 都要用，避免循环导入。
"""

from __future__ import annotations

import math
import re
from typing import Any

ARK_LONG_EDGE: dict[str, int] = {"1K": 1024, "2K": 2048, "4K": 4096}
ARK_SIZE_MULTIPLE = 16

SEEDREAM_MIN_PIXELS = 1280 * 720  # 921600
SEEDREAM_4_MAX_PIXELS = 4096 * 4096  # 16777216
SEEDREAM_5_MAX_PIXELS = 4624220  # 2048x2048x1.1025

# Seedream 各代的官方总像素范围（打磨 6，11-25 用户拍板）。设置里「Seedream 版本」下拉的选项就是这几个键，
# 前端 lib/modelSizePolicy.ts 的 SEEDREAM_GENERATIONS 照抄这一份。
SEEDREAM_GENERATIONS: dict[str, tuple[int, int]] = {
    "4.0": (SEEDREAM_MIN_PIXELS, SEEDREAM_4_MAX_PIXELS),
    "5.0": (SEEDREAM_MIN_PIXELS, SEEDREAM_5_MAX_PIXELS),
    "5.5": (SEEDREAM_MIN_PIXELS, SEEDREAM_5_MAX_PIXELS),
}

# 模型条目 capabilities 里的字段：用户在 设置 → 模型服务 → 方舟渠道的模型条目上选的 Seedream 版本。
# 值是 SEEDREAM_GENERATIONS 的键（"4.0" / "5.0" / "5.5"）；没有、空串或 "auto" = 自动识别（按模型 id 认）。
# 用 `ep-` 开头的接入点 id 接的模型认不出代际，靠这个字段指定。
GENERATION_FIELD = "seedream_generation"

# 按上游模型 id 认 Seedream 代际（条目没选版本时用）。5.5 要排在 5 前面。
_SEEDREAM_ID_PATTERNS: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"seedream[-_]?4", re.IGNORECASE), "4.0"),
    (re.compile(r"seedream[-_]?5[-_.]5", re.IGNORECASE), "5.5"),
    (re.compile(r"seedream[-_]?5", re.IGNORECASE), "5.0"),
)


def _positive_int(value: Any) -> int:
    try:
        number = int(float(value))
    except (TypeError, ValueError):
        return 0
    return number if number > 0 else 0


def parse_ratio(ratio: Any) -> tuple[int, int] | None:
    """"16:9" → (16, 9)；不是正整数比例返回 None。"""
    text = str(ratio or "").strip()
    a, sep, b = text.partition(":")
    if not sep or not a.strip().isdigit() or not b.strip().isdigit():
        return None
    w, h = int(a), int(b)
    if w <= 0 or h <= 0:
        return None
    return w, h


def normalize_generation(value: Any) -> str:
    """"5" / "5.0" / " 5.5 " → "5.0" / "5.5"；"auto"、空、不认识的值 → ""（= 自动识别）。"""
    text = str(value or "").strip().lower().removeprefix("seedream").strip()
    if not text or text == "auto":
        return ""
    if text in SEEDREAM_GENERATIONS:
        return text
    if f"{text}.0" in SEEDREAM_GENERATIONS:
        return f"{text}.0"
    return ""


def generation_from_model_id(model: Any) -> str:
    name = str(model or "")
    for pattern, generation in _SEEDREAM_ID_PATTERNS:
        if pattern.search(name):
            return generation
    return ""


def seedream_generation_of(model: Any = "", capabilities: Any = None) -> tuple[str, str]:
    """(代际, 来源)。来源："setting" = 条目上选的；"model_id" = 按模型 id 认的；认不出是 ("", "")。"""
    caps = capabilities if isinstance(capabilities, dict) else {}
    chosen = normalize_generation(caps.get(GENERATION_FIELD))
    if chosen:
        return chosen, "setting"
    by_id = generation_from_model_id(model)
    if by_id:
        return by_id, "model_id"
    return "", ""


def ark_pixel_limits(model: Any = "", capabilities: Any = None) -> tuple[int, int]:
    """(最小总像素, 最大总像素)，0 表示不限。

    优先级：条目上选了 Seedream 版本 → 那一代的官方范围；
    否则条目 capabilities 写了 min/max_image_pixels 就用写的（只写一半时另一半按模型 id 补）；
    再否则按模型 id 认代际；都认不出就不限。
    """
    caps = capabilities if isinstance(capabilities, dict) else {}
    generation, source = seedream_generation_of(model, caps)
    if source == "setting":
        return SEEDREAM_GENERATIONS[generation]
    lo = _positive_int(caps.get("min_image_pixels"))
    hi = _positive_int(caps.get("max_image_pixels"))
    if lo and hi:
        return lo, hi
    if generation:
        def_lo, def_hi = SEEDREAM_GENERATIONS[generation]
        return lo or def_lo, hi or def_hi
    return lo, hi


def tier_fits(tier: Any, max_pixels: int) -> bool:
    """这一档在这个模型上留不留：上限装得下「长边 × 长边」才留（4K 要 4096×4096 = 16777216）。

    Seedream 4.0 的上限正好是 4096×4096，留 4K；5.0 / 5.5 只有 4624220，装不下 4K，只剩 1K / 2K
    （官方「方式 1」档位里 5.0 本来也只有 1K / 1.5K / 2K）。上限不限（0）的全留；1K/2K/4K 以外的档位不管。
    """
    long_edge = ARK_LONG_EDGE.get(str(tier or "").strip().upper())
    if not long_edge or not max_pixels:
        return True
    return long_edge * long_edge <= max_pixels


def ark_allowed_tiers(tiers: Any, max_pixels: int) -> list[str]:
    """把档位列表里这个模型装不下的 1K/2K/4K 去掉（保持原顺序）。

    全去光时（比如老库里某条只配了 ["4K"]）留「最小那档往下退到的档位」，这样列表里的就是出图时真正用的档。
    """
    raw = [str(t or "").strip() for t in (tiers or [])]
    raw = [t for t in raw if t]
    kept = [t for t in raw if tier_fits(t, max_pixels)]
    if kept or not raw:
        return kept
    smallest = min(raw, key=lambda t: ARK_LONG_EDGE.get(t.upper(), 0))
    return [ark_effective_tier(smallest, max_pixels)]


def ark_effective_tier(tier: Any, max_pixels: int) -> str:
    """装不下的档位往下退到装得下的最大一档（5.x 的 4K → 2K）；装得下或不是 1K/2K/4K 原样返回（大写）。"""
    key = str(tier or "").strip().upper()
    if key not in ARK_LONG_EDGE or tier_fits(key, max_pixels):
        return key
    lower = [t for t, edge in ARK_LONG_EDGE.items() if edge < ARK_LONG_EDGE[key] and tier_fits(t, max_pixels)]
    if lower:
        return max(lower, key=lambda t: ARK_LONG_EDGE[t])
    return min(ARK_LONG_EDGE, key=lambda t: ARK_LONG_EDGE[t])


def _round_to(value: float, multiple: int) -> int:
    return max(multiple, int(math.floor(value / multiple + 0.5)) * multiple)


def _ceil_to(value: float, multiple: int) -> int:
    # 减一点点再向上取整：1024 * 1.25 这类浮点误差不该把 1280 进成 1296
    return max(multiple, int(math.ceil(value / multiple - 1e-9)) * multiple)


def _floor_to(value: float, multiple: int) -> int:
    return max(multiple, int(math.floor(value / multiple + 1e-9)) * multiple)


def long_edge_pixels(tier: Any, ratio: Any) -> tuple[int, int] | None:
    """只按长边换算（不看模型范围）。档位不是 1K/2K/4K 或画幅不认识时返回 None。"""
    long_edge = ARK_LONG_EDGE.get(str(tier or "").strip().upper())
    pair = parse_ratio(ratio)
    if not long_edge or not pair:
        return None
    rw, rh = pair
    m = ARK_SIZE_MULTIPLE
    if rw >= rh:
        return long_edge, _round_to(long_edge * rh / rw, m)
    return _round_to(long_edge * rw / rh, m), long_edge


def fit_pixel_range(width: int, height: int, *, min_pixels: int = 0, max_pixels: int = 0) -> tuple[int, int]:
    """总像素低于下限 → 等比放大到刚好够（向上取 16 的倍数）；高于上限 → 等比缩小到刚好不超（向下取）。"""
    if width <= 0 or height <= 0:
        return width, height
    m = ARK_SIZE_MULTIPLE
    area = width * height
    if min_pixels and area < min_pixels:
        factor = math.sqrt(min_pixels / area)
        return _ceil_to(width * factor, m), _ceil_to(height * factor, m)
    if max_pixels and area > max_pixels:
        factor = math.sqrt(max_pixels / area)
        return _floor_to(width * factor, m), _floor_to(height * factor, m)
    return width, height


def ark_tier_pixels(
    tier: Any, ratio: Any, *, min_pixels: int = 0, max_pixels: int = 0
) -> tuple[tuple[int, int], tuple[int, int]] | None:
    """返回 (实际发给上游的像素, 只按长边算的像素)；两者不同说明被模型范围夹过。换算不了返回 None。"""
    base = long_edge_pixels(tier, ratio)
    if base is None:
        return None
    return fit_pixel_range(base[0], base[1], min_pixels=min_pixels, max_pixels=max_pixels), base


def ark_size_plan(
    size: Any, tier: Any, ratio: Any, *, model: Any = "", capabilities: Any = None
) -> tuple[str, str | None]:
    """方舟出图真正发出去的 size，外加一句说明（没调整时为 None）。

    - 档位是 1K/2K/4K 且有画幅 → 按长边换算 + 夹到模型范围；
    - 这一代装不下的档位（Seedream 5.x 的 4K，老项目设置里可能存着）先退到 2K，并返回说明；
    - 没给画幅、只发档位时，装不下的档位同样退一档；
    - 其余（显式像素如 768x768、未知档位）原样返回 `size`，不改用户指定的值。
    """
    lo, hi = ark_pixel_limits(model, capabilities)
    asked = str(tier or "").strip().upper()
    effective = ark_effective_tier(asked, hi)
    note = None
    if asked in ARK_LONG_EDGE and effective != asked:
        generation, _src = seedream_generation_of(model, capabilities)
        who = f"Seedream {generation} " if generation else "这个模型"
        note = f"{who}没有 {asked} 档，已按 {effective} 出图"
    hit = ark_tier_pixels(effective, ratio, min_pixels=lo, max_pixels=hi)
    if hit is None:
        raw = str(size or "")
        if note and raw.strip().upper() == asked:
            return effective, note
        return raw, (note if note and raw.strip().upper() in ARK_LONG_EDGE else None)
    (w, h), _base = hit
    return f"{w}x{h}", note


def ark_request_size(size: Any, tier: Any, ratio: Any, *, model: Any = "", capabilities: Any = None) -> str:
    """只要 size（见 ark_size_plan）。"""
    return ark_size_plan(size, tier, ratio, model=model, capabilities=capabilities)[0]
