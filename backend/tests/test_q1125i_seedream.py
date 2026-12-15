"""打磨 6（11-25 用户拍板）：Seedream 5.x 去掉 4K 档 + 模型条目上可选「Seedream 版本」。

全部离线：假客户端只记下请求体，不调方舟、不花钱。
- 档位按「这一代的上限装不装得下长边 × 长边」决定：4.0（上限 4096×4096）有 1K/2K/4K，5.0 / 5.5（上限 4624220）只有 1K/2K。
- 5.x 收到 4K（老项目设置里存的）→ 按 2K 出图，任务结果 size_note 记一句。
- capabilities.seedream_generation（"4.0" / "5.0" / "5.5"）优先于模型 id；ep- 接入点靠它。
"""

from __future__ import annotations

from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from app.services import ark_image_size as ais
from app.services import image_size_preview as isp
from app.services import model_catalog
from app.services.ark.image import generate_image
from app.services.tasks.handlers import _shared

RATIOS = list(_shared._RATIO_WH)
S4 = "doubao-seedream-4-0-20260415"
S5 = "doubao-seedream-5-0-flash-260915"
S55 = "doubao-seedream-5-5-261001"


class FakeClient:
    enabled = True

    def __init__(self, protocol: str = "ark"):
        self.protocol = protocol
        self.body = None

    async def request(self, method, path, *, json_body=None, **kwargs):
        self.body = json_body
        return {"data": [{"url": "https://example.com/x.png"}]}


# ------------------------------------------------------------ 代际识别


@pytest.mark.parametrize(
    "model, caps, want",
    [
        (S4, {}, ("4.0", "model_id")),
        (S5, {}, ("5.0", "model_id")),
        ("doubao-seedream-5-0-pro-260628", {}, ("5.0", "model_id")),
        (S55, {}, ("5.5", "model_id")),
        ("ep-20000101000000-demo", {}, ("", "")),
        ("ep-20000101000000-demo", {"seedream_generation": "4.0"}, ("4.0", "setting")),
        ("ep-20000101000000-demo", {"seedream_generation": "5"}, ("5.0", "setting")),
        ("ep-20000101000000-demo", {"seedream_generation": "auto"}, ("", "")),
        ("ep-20000101000000-demo", {"seedream_generation": "9.9"}, ("", "")),
        # 选的版本优先于模型 id
        (S5, {"seedream_generation": "4.0"}, ("4.0", "setting")),
    ],
)
def test_generation_detection(model, caps, want):
    assert ais.seedream_generation_of(model, caps) == want


def test_normalize_generation():
    assert ais.normalize_generation("5") == "5.0"
    assert ais.normalize_generation(" 5.5 ") == "5.5"
    assert ais.normalize_generation("Seedream 4.0") == "4.0"
    for v in ("", None, "auto", "AUTO", "6.0", "x"):
        assert ais.normalize_generation(v) == ""


def test_setting_beats_pixel_caps_and_model_id():
    # 条目上选了版本 → 那一代的官方范围（哪怕 capabilities 里还留着别的像素数）
    caps = {"seedream_generation": "4.0", "min_image_pixels": 921600, "max_image_pixels": 4624220}
    assert ais.ark_pixel_limits(S5, caps) == (921600, 16777216)
    assert ais.ark_pixel_limits("ep-1", {"seedream_generation": "5.5"}) == (921600, 4624220)
    # 没选版本时老口径不变：写了像素范围就用写的
    assert ais.ark_pixel_limits(S4, {"min_image_pixels": 1, "max_image_pixels": 2}) == (1, 2)
    assert ais.ark_pixel_limits("ep-1") == (0, 0)


# ------------------------------------------------------------ 档位列表


@pytest.mark.parametrize(
    "model, caps, want",
    [
        (S4, {}, ["1K", "2K", "4K"]),
        (S5, {}, ["1K", "2K"]),
        (S55, {}, ["1K", "2K"]),
        ("ep-1", {}, ["1K", "2K", "4K"]),  # 认不出就不限（档位旁会提示去设置里选）
        ("ep-1", {"seedream_generation": "5.0"}, ["1K", "2K"]),
        ("ep-1", {"seedream_generation": "4.0"}, ["1K", "2K", "4K"]),
    ],
)
def test_allowed_tiers_follow_generation_limit(model, caps, want):
    _lo, hi = ais.ark_pixel_limits(model, caps)
    assert ais.ark_allowed_tiers(["1K", "2K", "4K"], hi) == want


def test_tier_rule_is_long_edge_squared_not_model_name():
    # 规则只看上限装不装得下长边 × 长边，不认模型名
    assert ais.tier_fits("4K", 4096 * 4096) and not ais.tier_fits("4K", 4096 * 4096 - 1)
    assert ais.tier_fits("2K", 2048 * 2048) and not ais.tier_fits("2K", 2048 * 2048 - 1)
    assert ais.tier_fits("4K", 0)  # 0 = 不限
    assert ais.tier_fits("768x768", 1)  # 1K/2K/4K 以外不管


def test_allowed_tiers_never_empty():
    assert ais.ark_allowed_tiers(["4K"], 4624220) == ["2K"]
    assert ais.ark_allowed_tiers(["2K", "4K"], 4624220) == ["2K"]
    assert ais.ark_allowed_tiers([], 4624220) == []


def test_effective_tier():
    assert ais.ark_effective_tier("4K", 4624220) == "2K"
    assert ais.ark_effective_tier("4k", 4624220) == "2K"
    assert ais.ark_effective_tier("4K", 16777216) == "4K"
    assert ais.ark_effective_tier("2K", 4624220) == "2K"
    assert ais.ark_effective_tier("768x768", 4624220) == "768X768"


# ------------------------------------------------------------ 出图请求：5.x 的 4K 按 2K


@pytest.mark.parametrize("ratio", RATIOS)
def test_4k_on_seedream5_is_sent_as_2k(ratio):
    size, note = ais.ark_size_plan("x", "4K", ratio, model=S5)
    assert size == ais.ark_request_size("x", "2K", ratio, model=S5)
    assert note and "4K" in note and "2K" in note and "5.0" in note


def test_4k_on_seedream4_unchanged():
    assert ais.ark_size_plan("x", "4K", "16:9", model=S4) == ("4096x2304", None)


def test_tier_only_request_downgrades_too():
    # 没给画幅时只发档位：5.x 发 "2K"（官方方式 1 的 5.0 没有 4K）
    size, note = ais.ark_size_plan("4K", "4K", None, model=S5)
    assert size == "2K" and note
    assert ais.ark_size_plan("4K", "4K", None, model=S4) == ("4K", None)
    assert ais.ark_size_plan("768x768", "768x768", "1:1", model=S5) == ("768x768", None)


@pytest.mark.asyncio
async def test_generate_image_reports_size_note_for_downgrade():
    client = FakeClient("ark")
    result = await generate_image(
        client, model=S5, prompt="p", size=_shared.size_for("4K", "16:9"), ratio="16:9", tier="4K",
    )
    assert client.body["size"] == "2048x1152"
    assert result.requested_size == "2048x1152"
    assert result.size_note and "按 2K 出图" in result.size_note


@pytest.mark.asyncio
async def test_generate_image_uses_chosen_generation_for_endpoint_id():
    client = FakeClient("ark")
    result = await generate_image(
        client, model="ep-20000101000000-demo", prompt="p", size="x", ratio="16:9", tier="1K",
        capabilities={"seedream_generation": "5.0"},
    )
    assert client.body["size"] == "1280x720"  # 按 5.0 的下限放大
    assert result.size_note is None

    client = FakeClient("ark")
    await generate_image(client, model="ep-20000101000000-demo", prompt="p", size="x", ratio="16:9", tier="1K")
    assert client.body["size"] == "1024x576"  # 认不出也没选：不夹范围（老口径）


@pytest.mark.asyncio
async def test_non_ark_paths_have_no_size_note():
    grsai = FakeClient("openai")
    res = await generate_image(grsai, model="gpt-image-2", prompt="p", size="1536x1536", ratio="1:1",
                               tier="4K", image_protocol="grsai")
    assert res.size_note is None
    agnes = FakeClient("openai")
    res = await generate_image(agnes, model="agnes-image", prompt="p", size="4K", ratio="16:9", tier="4K")
    assert agnes.body["size"] == "4K" and res.size_note is None


# ------------------------------------------------------------ 档位标注 / 下发的 specs 和出图一致


@pytest.mark.parametrize(
    "model, caps",
    [(S4, {}), (S5, {}), (S55, {}), ("ep-1", {}), ("ep-1", {"seedream_generation": "5.5"})],
)
def test_preview_tiers_match_request(model, caps):
    out = isp.build_size_preview(
        capabilities=caps, specs={"size": ["1K", "2K", "4K"]}, provider_key="ark",
        provider_protocol="ark", upstream_model=model,
    )
    _lo, hi = ais.ark_pixel_limits(model, caps)
    assert out["tiers"] == ais.ark_allowed_tiers(["1K", "2K", "4K"], hi)
    assert list(out["table"]) == out["tiers"]
    for tier in out["tiers"]:
        for ratio in RATIOS:
            assert out["table"][tier][ratio] == ais.ark_request_size("x", tier, ratio, model=model, capabilities=caps)
    for gone, to in (out.get("tier_fallback") or {}).items():
        assert gone not in out["tiers"] and to in out["tiers"]


def test_preview_flags_unknown_generation():
    out = isp.build_size_preview(
        capabilities={}, specs={}, provider_key="ark", provider_protocol="ark", upstream_model="ep-1",
    )
    assert out["generation_unknown"] is True
    assert out["note"] == "认不出 Seedream 版本，请在设置里选择"
    out = isp.build_size_preview(
        capabilities={"seedream_generation": "5.0"}, specs={}, provider_key="ark",
        provider_protocol="ark", upstream_model="ep-1",
    )
    assert "generation_unknown" not in out
    assert out["seedream_generation"] == "5.0" and out["generation_source"] == "setting"
    assert out["tier_fallback"] == {"4K": "2K"}


def test_preview_aggregator_on_ark_channel_gives_no_pixels():
    out = isp.build_size_preview(
        capabilities={"image_protocol": "aggregator"}, specs={}, provider_key="ark",
        provider_protocol="ark", upstream_model="gemini",
    )
    assert out["mode"] == "tier"


def test_specs_size_sent_to_frontend_is_filtered():
    def entry(model, size, caps=None):
        return SimpleNamespace(
            scene="image_generation", specs={"size": size} if size is not None else {},
            capabilities=caps or {}, provider_key="ark", upstream_model=model,
        )

    raw = ["1K", "2K", "4K"]
    e = entry(S5, raw)
    assert isp.specs_with_size_preview(e, "ark")["size"] == ["1K", "2K"]
    assert e.specs["size"] == raw  # 不改库里的值
    assert isp.specs_with_size_preview(entry(S4, raw), "ark")["size"] == raw
    # 老库里的 5.0 Pro 是 ["2K", "4K"] → 只剩 2K
    assert isp.specs_with_size_preview(entry("doubao-seedream-5-0-pro-260628", ["2K", "4K"]), "ark")["size"] == ["2K"]
    # 没配档位列表、选了 5.x → 下发留下的档位
    assert isp.specs_with_size_preview(entry("ep-1", None, {"seedream_generation": "5.0"}), "ark")["size"] == ["1K", "2K"]
    # 非方舟渠道不动
    assert isp.specs_with_size_preview(entry(S5, raw), "openai")["size"] == raw


# ------------------------------------------------------------ 目录种子 / 新加条目


def test_catalog_seedream_tiers():
    by = {m["upstream_model"]: m for m in model_catalog.DEFAULT_MODELS if m["scene"] == "image_generation"}
    assert by["doubao-seedream-5-0-flash-260915"]["specs"]["size"] == ["1K", "2K"]
    assert by["doubao-seedream-5-0-pro-260628"]["specs"]["size"] == ["1K", "2K"]
    assert by["doubao-seedream-4-0-20260415"]["specs"]["size"] == ["1K", "2K"]  # 4.0 目录本来就是两档，没动
    for mid, m in by.items():
        _lo, hi = ais.ark_pixel_limits(mid, m["capabilities"])
        assert ais.ark_allowed_tiers(m["specs"]["size"], hi) == m["specs"]["size"]


def test_entry_defaults_do_not_copy_template_pixel_range():
    out = model_catalog.entry_defaults("image_generation", "ep-20000101000000-demo", "我的接入点")
    caps = out["capabilities"]
    for key in ("min_image_pixels", "max_image_pixels", "seedream_generation"):
        assert key not in caps
    assert ais.ark_pixel_limits("ep-20000101000000-demo", caps) == (0, 0)
    assert out["specs"]["size"] == ["1K", "2K", "4K"]
    # 新加的 4.0 按模型 id 认回 4.0 的范围，不会被当成 5.0
    caps4 = model_catalog.entry_defaults("image_generation", S4, "4.0")["capabilities"]
    assert ais.ark_pixel_limits(S4, caps4) == (921600, 16777216)


# ------------------------------------------------------------ 保存：PATCH /models/entries/{id}


@pytest.mark.asyncio
async def test_patch_entry_normalizes_generation(monkeypatch):
    from app.api import catalog as api
    from app.schemas import ModelEntryPatch

    seen = {}

    async def fake_patch(session, entry_id, data):
        seen.update(data)
        return SimpleNamespace(
            id=entry_id, scene="image_generation", display_name="x", upstream_model="ep-1", provider_key="ark",
            model_str="ark:ep-1", enabled=True, is_default=False, sort_order=1,
            capabilities=data.get("capabilities"), specs={}, price_multiplier=1.0,
        )

    monkeypatch.setattr(api, "catalog_patch_entry", fake_patch)
    await api.patch_entry("e1", ModelEntryPatch(capabilities={"a": 1, "seedream_generation": "5"}), None, None)
    assert seen["capabilities"] == {"a": 1, "seedream_generation": "5.0"}

    seen.clear()
    await api.patch_entry("e1", ModelEntryPatch(capabilities={"a": 1, "seedream_generation": "auto"}), None, None)
    assert seen["capabilities"] == {"a": 1}

    with pytest.raises(HTTPException) as exc:
        await api.patch_entry("e1", ModelEntryPatch(capabilities={"seedream_generation": "9.9"}), None, None)
    assert exc.value.status_code == 400
