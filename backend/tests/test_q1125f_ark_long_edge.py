"""打磨 5（11-25）B1-B：方舟出图档位按长边 1024/2048/4096，并按官方总像素范围夹。

全部离线：假客户端只记下请求体，不调方舟、不花钱。
官方口径：https://www.volcengine.com/docs/82379/1541523（size 参数）
"""

from __future__ import annotations

import pytest

from app.services import ark_image_size as ais
from app.services import image_size_preview as isp
from app.services import model_catalog
from app.services.ark.image import generate_image
from app.services.tasks.handlers import _shared

RATIOS = list(_shared._RATIO_WH)


class FakeClient:
    enabled = True

    def __init__(self, protocol: str = "ark"):
        self.protocol = protocol
        self.body = None

    async def request(self, method, path, *, json_body=None, **kwargs):
        self.body = json_body
        return {"data": [{"url": "https://example.com/x.png"}]}


# ------------------------------------------------------------ 换算本身


@pytest.mark.parametrize(
    "tier, ratio, want",
    [
        ("1K", "1:1", (1024, 1024)),
        ("2K", "16:9", (2048, 1152)),
        ("2K", "9:16", (1152, 2048)),
        ("4K", "4:3", (4096, 3072)),
        ("2K", "3:2", (2048, 1360)),
        ("2K", "21:9", (2048, 880)),
        ("1k", "16:9", (1024, 576)),
    ],
)
def test_long_edge_pixels(tier, ratio, want):
    assert ais.long_edge_pixels(tier, ratio) == want


def test_long_edge_rejects_unknown_inputs():
    assert ais.long_edge_pixels("3K", "1:1") is None
    assert ais.long_edge_pixels("768x768", "1:1") is None
    assert ais.long_edge_pixels("2K", None) is None
    assert ais.long_edge_pixels("2K", "宽屏") is None


@pytest.mark.parametrize("tier", ["1K", "2K", "4K"])
@pytest.mark.parametrize("ratio", RATIOS)
def test_long_edge_matches_tier_and_multiple_of_16(tier, ratio):
    w, h = ais.long_edge_pixels(tier, ratio)
    assert max(w, h) == ais.ARK_LONG_EDGE[tier]
    assert w % 16 == 0 and h % 16 == 0


@pytest.mark.parametrize(
    "model, lo, hi",
    [
        ("doubao-seedream-4-0-20260415", 921600, 16777216),
        ("doubao-seedream-5-0-flash-260915", 921600, 4624220),
        ("doubao-seedream-5-0-pro-260628", 921600, 4624220),
        ("doubao-seedream-5-5-261001", 921600, 4624220),
        ("ep-20000101000000-demo", 0, 0),
        ("seedream-a", 0, 0),
    ],
)
def test_pixel_limits_by_model_id(model, lo, hi):
    assert ais.ark_pixel_limits(model) == (lo, hi)


def test_capabilities_override_model_id():
    caps = {"min_image_pixels": 1000000, "max_image_pixels": 2000000}
    assert ais.ark_pixel_limits("doubao-seedream-4-0", caps) == (1000000, 2000000)
    # 只写一半时另一半按模型 id 补
    assert ais.ark_pixel_limits("doubao-seedream-5-0-flash", {"min_image_pixels": 1}) == (1, 4624220)


@pytest.mark.parametrize("model", ["doubao-seedream-4-0-20260415", "doubao-seedream-5-0-flash-260915"])
@pytest.mark.parametrize("tier", ["1K", "2K", "4K"])
@pytest.mark.parametrize("ratio", RATIOS)
def test_every_cell_is_inside_official_range(model, tier, ratio):
    lo, hi = ais.ark_pixel_limits(model)
    w, h = (int(x) for x in ais.ark_request_size("2K", tier, ratio, model=model).split("x"))
    assert lo <= w * h <= hi
    assert 1 / 16 <= w / h <= 16
    assert w % 16 == 0 and h % 16 == 0


def test_scaling_keeps_ratio_close_and_is_minimal():
    (w, h), base = ais.ark_tier_pixels("1K", "16:9", min_pixels=921600)
    assert (w, h) == (1280, 720) and base == (1024, 576)
    (w, h), base = ais.ark_tier_pixels("4K", "1:1", max_pixels=4624220)
    assert (w, h) == (2144, 2144) and base == (4096, 4096)
    # 刚好不超：再大一格 16 就会超上限
    assert (w + 16) * (h + 16) > 4624220


def test_request_size_keeps_explicit_and_tier_only_values():
    assert ais.ark_request_size("768x768", "768x768", "1:1", model="doubao-seedream-4-0") == "768x768"
    assert ais.ark_request_size("2K", "2K", None, model="doubao-seedream-4-0") == "2K"


# ------------------------------------------------------------ 出图请求（只有方舟变）


@pytest.mark.asyncio
async def test_ark_request_uses_long_edge_and_reports_requested_size():
    client = FakeClient("ark")
    result = await generate_image(
        client, model="doubao-seedream-4-0-20260415", prompt="p",
        size=_shared.size_for("1K", "16:9"), ratio="16:9", tier="1K",
    )
    assert client.body["size"] == "1280x720"  # 1024x576 低于 921600，放大到刚好够
    assert result.requested_size == "1280x720"


@pytest.mark.asyncio
async def test_ark_request_respects_capabilities():
    client = FakeClient("ark")
    await generate_image(
        client, model="custom-ep", prompt="p", size="1280x720", ratio="16:9", tier="2K",
        capabilities={"max_image_pixels": 1280 * 720},
    )
    w, h = (int(x) for x in client.body["size"].split("x"))
    assert w * h <= 1280 * 720 and w > h


@pytest.mark.asyncio
async def test_grsai_and_agnes_and_aggregator_unchanged():
    grsai = FakeClient("openai")
    await generate_image(grsai, model="gpt-image-2", prompt="p", size=_shared.size_for("1K", "1:1"),
                         ratio="1:1", tier="1K", image_protocol="grsai")
    assert grsai.body["size"] == "768x768"

    agnes = FakeClient("openai")
    res = await generate_image(agnes, model="agnes-image", prompt="p", size="1280x720", ratio="16:9", tier="2K")
    assert agnes.body["size"] == "2K" and agnes.body["ratio"] == "16:9"
    assert res.requested_size is None

    # 聚合站走 OpenAI 兼容渠道（和 Agnes 同一个 /images/generations 端点），才发 resolution / aspect_ratio；
    # 方舟渠道上的聚合站条目照旧只发 size（11-25 前就是这样，没改）
    agg = FakeClient("openai")
    await generate_image(agg, model="gemini", prompt="p", size="1280x720", ratio="16:9", tier="2K",
                         image_protocol="aggregator")
    assert agg.body["resolution"] == "2K" and "size" not in agg.body


def test_size_for_itself_unchanged_for_comfy_and_grsai():
    # ComfyUI 工作流和 grsai 仍按老口径（size_for 没改）
    assert _shared.size_for("1K", "1:1") == "768x768"
    assert _shared.size_for("2K", "16:9") == "1280x720"


# ------------------------------------------------------------ 档位旁标的像素 = 实际发的


@pytest.mark.parametrize("model", ["doubao-seedream-4-0-20260415", "doubao-seedream-5-0-flash-260915", "x"])
def test_preview_equals_request(model):
    out = isp.build_size_preview(
        capabilities={}, specs={"size": ["1K", "2K", "4K"]}, provider_key="ark",
        provider_protocol="ark", upstream_model=model,
    )
    # 打磨 6：5.x 没有 4K 档，表里只有留下的档位（out["tiers"]）；4.0 / 认不出的仍是三档
    assert out["tiers"] == (["1K", "2K"] if "seedream-5" in model else ["1K", "2K", "4K"])
    for tier in out["tiers"]:
        for ratio in RATIOS:
            assert out["table"][tier][ratio] == ais.ark_request_size("2K", tier, ratio, model=model)


def test_preview_marks_adjusted_cells_for_seedream_5():
    out = isp.build_size_preview(
        capabilities={}, specs={"size": ["1K", "2K", "4K"]}, provider_key="ark",
        provider_protocol="ark", upstream_model="doubao-seedream-5-0-flash-260915",
    )
    assert out["table"]["2K"]["16:9"] == "2048x1152" and "2K" not in out.get("adjusted", {})
    assert out["adjusted"]["1K"]["16:9"] == "1024x576"
    # 打磨 6：4K 档去掉了（原来缩到 2144x2144），出图时收到 4K 按 2K
    assert "4K" not in out["table"] and "4K" not in out["adjusted"]
    assert out["tier_fallback"] == {"4K": "2K"}
    assert out["pixel_range"] == [921600, 4624220]
    assert "长边" in out["note"]


def test_catalog_seedream_entries_declare_official_range():
    by = {m["upstream_model"]: m for m in model_catalog.DEFAULT_MODELS if m["scene"] == "image_generation"}
    assert by["doubao-seedream-4-0-20260415"]["capabilities"]["min_image_pixels"] == 921600
    assert by["doubao-seedream-4-0-20260415"]["capabilities"]["max_image_pixels"] == 16777216
    for mid in ("doubao-seedream-5-0-flash-260915", "doubao-seedream-5-0-pro-260628"):
        assert by[mid]["capabilities"]["min_image_pixels"] == 921600
        assert by[mid]["capabilities"]["max_image_pixels"] == 4624220
        # 条目写的和按模型 id 认的一致：老库没这两个字段时出图口径也一样
        assert ais.ark_pixel_limits(mid, by[mid]["capabilities"]) == ais.ark_pixel_limits(mid)
