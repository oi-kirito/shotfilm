"""B1（11-25 打磨 4）：图片档位旁边标出实际像素。

口径必须和**出图时后端真正发给上游的尺寸**一致，所以这里不自己另算一套：
档位 + 画幅 → 像素 直接调 `handlers._shared.size_for`（出图、漫剧首帧、画布图像节点都走它），
各出图协议怎么用这个尺寸则照 `ark/image.py::generate_image` 的分支：

- 方舟（渠道协议 ark，模型没声明特殊 image_protocol）：B1-B（11-25 打磨 5）起 1K/2K/4K 按长边
  1024/2048/4096 换算，再夹到模型的总像素范围（`services/ark_image_size.py`，出图时 `ark/image.py`
  用的是同一个函数）→ mode=exact，表里就是实际发出去的像素（例：2K + 16:9 = 2048x1152）。
  被范围夹过的格子在 `adjusted` 里写明「只按长边算本来是多少」。其它档位（如显式像素）仍按 `size_for`。
- grsai（gpt-image 这类）：上游不按请求像素出图（请求 768x768 实得 1024x1024，见 `size_mismatch_note`）
  → mode=model_decides，表里给的是**请求**像素，提示「最小约 1024，实际以出图结果为准」。
- media / 聚合站 / OpenAI 兼容（Agnes 等）：只发档位 + 比例，像素由上游定 → mode=tier，不给像素。
- muse2api：只发比例 → mode=ratio_only。

打磨 6（11-25 用户拍板）：方舟这条路上，档位只给这一代装得下的（`ark_allowed_tiers`：上限装得下「长边 × 长边」
才留，Seedream 5.0 / 5.5 没有 4K）。下发的 `specs.size` 同步去掉，`size_pixels.tiers` 是留下的档位，
`tier_fallback` 写着去掉的档位出图时按哪档（{"4K": "2K"}）。认不出 Seedream 代际、条目上也没选版本、
也没写像素范围的，`generation_unknown=True`，前端在档位旁提示「认不出 Seedream 版本，请在设置里选择」。

结果挂在 `/models/available` 下发的 `specs.size_pixels` 上（只在下发时计算，不写库）。
任何异常都返回 None，绝不影响模型列表本身。
"""

from __future__ import annotations

import logging
import math
from collections.abc import Callable, Iterable
from typing import Any

from app.services.ark_image_size import (
    ARK_LONG_EDGE,
    ark_allowed_tiers,
    ark_effective_tier,
    ark_pixel_limits,
    ark_tier_pixels,
    seedream_generation_of,
)

logger = logging.getLogger(__name__)

DEFAULT_TIERS = ("1K", "2K", "4K")
# grsai gpt-image 实测最小出 1024（11-25 size_note 的依据）
GRSAI_MIN_SIDE = 1024

NOTE_GRSAI = "这个模型不按指定像素出图（最小约 1024 像素），只认画幅比例，实际尺寸以出图结果为准"
NOTE_TIER = "按档位出图，具体像素由模型决定"
NOTE_RATIO_ONLY = "这个模型只认画幅比例，像素由模型决定"
NOTE_GENERATION_UNKNOWN = "认不出 Seedream 版本，请在设置里选择"


def image_protocol_for(capabilities: Any, provider_key: Any) -> str:
    """和 `handlers._shared.image_protocol_of` 同一口径（测试里逐条对比）。"""
    caps = capabilities if isinstance(capabilities, dict) else {}
    value = caps.get("image_protocol")
    if value:
        return str(value).strip().lower()
    provider = str(provider_key or "").strip().lower()
    if provider == "grsai" or provider.startswith("grsai-") or provider.startswith("grsai_"):
        return "grsai"
    return ""


def _pixel_pair(text: Any) -> tuple[int, int] | None:
    raw = str(text or "").strip().lower()
    w, sep, h = raw.partition("x")
    if not sep or not w.isdigit() or not h.isdigit():
        return None
    return int(w), int(h)


def _positive_int(value: Any) -> int:
    try:
        number = int(float(value))
    except (TypeError, ValueError):
        return 0
    return number if number > 0 else 0


def scale_up_to_minimum(width: int, height: int, *, min_side: int = 0, min_pixels: int = 0) -> tuple[int, int]:
    """不够模型最小值时等比放大（8 的倍数向上取整）；够了原样返回。"""
    if width <= 0 or height <= 0:
        return width, height
    factor = 1.0
    short = min(width, height)
    if min_side and short < min_side:
        factor = max(factor, min_side / short)
    if min_pixels and width * height < min_pixels:
        factor = max(factor, math.sqrt(min_pixels / (width * height)))
    if factor <= 1.0:
        return width, height
    # 减一点点再向上取整：720 * (1024/720) 这类浮点误差不该把 1024 进成 1032
    def up8(value: float) -> int:
        return int(math.ceil(value / 8 - 1e-9) * 8)

    return up8(width * factor), up8(height * factor)


def _unique(values: Iterable[Any]) -> list[str]:
    out: list[str] = []
    for value in values:
        text = str(value or "").strip()
        if text and text not in out:
            out.append(text)
    return out


def _default_size_fn() -> tuple[Callable[[str | None, str | None], str], Iterable[str]]:
    # 延迟导入：_shared 在模块顶部 import 了 model_catalog，这里反过来顶层导入会循环
    from app.services.tasks.handlers._shared import _RATIO_WH, size_for

    return size_for, list(_RATIO_WH.keys())


def build_size_preview(
    *,
    capabilities: Any,
    specs: Any,
    provider_key: Any,
    provider_protocol: Any,
    size_fn: Callable[[str | None, str | None], str] | None = None,
    known_ratios: Iterable[str] | None = None,
    upstream_model: Any = "",
) -> dict | None:
    """算出一个图像模型的「档位 → 画幅 → 像素」说明。拿不准时宁可不给像素，也不编数字。"""
    try:
        if size_fn is None or known_ratios is None:
            default_fn, default_ratios = _default_size_fn()
            size_fn = size_fn or default_fn
            known_ratios = default_ratios if known_ratios is None else known_ratios
        caps = capabilities if isinstance(capabilities, dict) else {}
        spec = specs if isinstance(specs, dict) else {}
        raw_tiers = spec.get("size") if isinstance(spec.get("size"), list) else None
        tiers = [t.upper() for t in _unique(raw_tiers or DEFAULT_TIERS)]
        raw_ratios = spec.get("ratio") if isinstance(spec.get("ratio"), list) else []
        ratios = _unique([*raw_ratios, *known_ratios])

        protocol = image_protocol_for(caps, provider_key)
        transport = str(provider_protocol or "ark").strip().lower() or "ark"

        if protocol in ("muse2api", "codex_local") or transport == "muse2api":
            return {"mode": "ratio_only", "note": NOTE_RATIO_ONLY, "table": {}}
        if protocol in ("media", "aggregator"):
            # 聚合站在方舟渠道上也只发 resolution + aspect_ratio（ark/image.py），像素由上游定
            return {"mode": "tier", "note": NOTE_TIER, "table": {}}

        def requested(tier: str, ratio: str) -> tuple[int, int] | None:
            return _pixel_pair(size_fn(tier, ratio))

        if protocol == "grsai":
            table: dict[str, dict[str, str]] = {}
            for tier in tiers:
                row = {}
                for ratio in ratios:
                    pair = requested(tier, ratio)
                    if pair:
                        row[ratio] = f"{pair[0]}x{pair[1]}"
                if row:
                    table[tier] = row
            return {"mode": "model_decides", "note": NOTE_GRSAI, "min_side": GRSAI_MIN_SIDE, "table": table}

        if transport != "ark":
            # Agnes / 聚合站 / 其它 OpenAI 兼容：后端只发档位 + 比例
            return {"mode": "tier", "note": NOTE_TIER, "table": {}}

        # B1-B：和出图时 ark/image.py 同一个函数、同一份范围（条目写了 min/max_image_pixels 就用条目的）
        min_pixels, max_pixels = ark_pixel_limits(upstream_model, caps)
        generation, generation_source = seedream_generation_of(upstream_model, caps)
        # 打磨 6：这一代装不下的档位不给（5.x 的 4K）；出图时收到它按 ark_effective_tier 退一档
        all_tiers = tiers
        tiers = [t.upper() for t in ark_allowed_tiers(all_tiers, max_pixels)]
        tier_fallback = {
            t: ark_effective_tier(t, max_pixels) for t in all_tiers if t not in tiers and t in ARK_LONG_EDGE
        }
        table = {}
        adjusted: dict[str, dict[str, str]] = {}
        for tier in tiers:
            row = {}
            for ratio in ratios:
                hit = ark_tier_pixels(tier, ratio, min_pixels=min_pixels, max_pixels=max_pixels)
                if hit is not None:
                    (w, h), base = hit
                    row[ratio] = f"{w}x{h}"
                    if (w, h) != base:
                        adjusted.setdefault(tier, {})[ratio] = f"{base[0]}x{base[1]}"
                    continue
                pair = requested(tier, ratio)  # 1K/2K/4K 以外的档位：出图时原样发 size_for 的值
                if pair:
                    row[ratio] = f"{pair[0]}x{pair[1]}"
            if row:
                table[tier] = row
        out: dict[str, Any] = {"mode": "exact", "table": table, "basis": "long_edge", "tiers": tiers}
        if tier_fallback:
            out["tier_fallback"] = tier_fallback
        out["seedream_generation"] = generation
        out["generation_source"] = generation_source
        if min_pixels or max_pixels:
            out["pixel_range"] = [min_pixels, max_pixels]
        else:
            # 认不出代际、没选版本、也没写像素范围：不夹范围，提示去设置里选
            out["generation_unknown"] = True
            out["note"] = NOTE_GENERATION_UNKNOWN
        if adjusted:
            out["adjusted"] = adjusted
            out["note"] = (
                "档位按长边 1024/2048/4096 换算；部分画幅超出这个模型的像素范围"
                + (f"（{_range_text(min_pixels, max_pixels)}）" if (min_pixels or max_pixels) else "")
                + "，已按比例放大或缩小，表里是实际出图尺寸"
            )
        return out
    except Exception:  # noqa: BLE001 - 标注像素只是锦上添花
        logger.debug("计算图片档位像素失败", exc_info=True)
        return None


def _range_text(min_pixels: int, max_pixels: int) -> str:
    parts = []
    if min_pixels:
        parts.append(f"最少 {min_pixels} 像素")
    if max_pixels:
        parts.append(f"最多 {max_pixels} 像素")
    return "，".join(parts)


def specs_with_size_preview(entry: Any, provider_protocol: Any) -> dict:
    """下发用：图像模型的 specs 副本上挂 `size_pixels`；其它场景原样返回副本。不改库里的值。"""
    specs = dict(getattr(entry, "specs", None) or {})
    if getattr(entry, "scene", "") != "image_generation":
        return specs
    preview = build_size_preview(
        capabilities=getattr(entry, "capabilities", None) or {},
        specs=specs,
        provider_key=getattr(entry, "provider_key", ""),
        provider_protocol=provider_protocol,
        upstream_model=getattr(entry, "upstream_model", ""),
    )
    if preview is not None:
        specs["size_pixels"] = preview
        allowed = preview.get("tiers")
        if isinstance(allowed, list):
            # 打磨 6：下发的档位列表和表一致（去掉这一代装不下的 1K/2K/4K，别的值原样留着）
            keep = {str(t).upper() for t in allowed}
            raw = specs.get("size")
            if isinstance(raw, list):
                kept = [t for t in raw if str(t).strip().upper() in keep or str(t).strip().upper() not in ARK_LONG_EDGE]
                specs["size"] = kept or list(allowed)
            elif preview.get("tier_fallback"):
                specs["size"] = list(allowed)
    return specs
