"""资产模板与实际出图请求必须对得上。只使用内存库和本地替身。"""

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.models import ModelEntry, Project, ProjectAsset, TaskRun
from app.models.base import Base
from app.services.image_prompt import build_asset_image_prompt
from app.services.tasks.context import TaskContext
from app.services.tasks.handlers import comic


@pytest.mark.parametrize("profile", ["", "muse"])
@pytest.mark.parametrize("kind,prefix,detail", [
    ("character", "9:16竖构图，", "黑色短发，右眉有痣"),
    ("scene", "9：16 竖屏画面：", "夜晚的面馆，右侧为蓝色玻璃窗"),
    ("prop", "4比3画幅。", "银色表壳，黑色表盘"),
])
def test_framing_cleanup_preserves_subject_and_details(profile, kind, prefix, detail):
    prompt = build_asset_image_prompt(kind, prefix + detail, prompt_profile=profile)
    assert detail in prompt
    assert prefix not in prompt


def test_framing_cleanup_preserves_times_and_physical_dimensions():
    desc = "钟面显示9:16，外壳长宽比4:3。"
    assert desc in build_asset_image_prompt("prop", desc)


def test_framing_only_uses_legacy_fallback_and_respects_manual_prompt():
    asset = SimpleNamespace(kind="scene", description="9:16竖构图。", name="面馆", prompt="深夜的面馆")
    assert comic.asset_image_params(asset, "")[0] == "深夜的面馆"
    asset.prompt = None
    assert comic.asset_image_params(asset, "手绘")[0] == "手绘。面馆"
    asset.image_prompt_override = "9:16竖构图，深夜的面馆"
    assert comic.asset_image_params(asset, "")[0] == asset.image_prompt_override


@pytest.mark.parametrize("profile", ["", "muse"])
def test_prop_reservation_keeps_the_scene_in_the_same_sentence(profile):
    prompt = build_asset_image_prompt(
        "scene", "雨夜的面馆，左墙挂着蓝色窗帘，桌上是旧收音机，天线弯折。",
        name="面馆", prop_names=("窗帘", "旧收音机"), prompt_profile=profile,
    )
    assert "雨夜的面馆，左墙挂着蓝色窗帘" in prompt
    assert "不画旧收音机" in prompt and "天线弯折" not in prompt


@pytest.mark.parametrize("kind,clash", [("character", "无菌感棚拍光线"), ("scene", "空旷街道")])
def test_muse_avoids_the_same_negative_conflicts_as_the_standard_template(kind, clash):
    prompt = build_asset_image_prompt(kind, "主体描述", negative=clash + "，水印", prompt_profile="muse")
    assert clash not in prompt
    assert "【排除】水印" in prompt


@pytest.mark.parametrize("profile", ["", "muse"])
def test_default_negatives_follow_the_medium_lock_and_drop_empty_clauses(profile):
    prompt = build_asset_image_prompt("character", "主角", style="二维漫画", prompt_profile=profile)
    assert "二维动画剧照" in prompt and "卡通，动漫" not in prompt
    prompt = build_asset_image_prompt("character", "主角", negative="平淡光线", prompt_profile=profile)
    assert "平淡光线" not in prompt and "避免。" not in prompt and "【排除】。" not in prompt


async def _capture_request(monkeypatch, protocol, *, plan_label=None, refs=(), kind="character", model=None, error=None):
    """让真实处理器与协议适配器跑完，仅拦截网络、计时统计与文件写入。"""
    sent = {}

    async def request(method, route, **kwargs):
        if method == "POST":
            sent.update(kwargs["json_body"])
        return {"id": "job", "status": "completed", "data": [{"url": "https://example.invalid/result.png"}]}

    if model is None:
        model = SimpleNamespace(provider_key="test", model_str="test:ep-1", upstream_model="ep-1",
                                capabilities={"image_protocol": protocol, "seedream_generation": "5.0"})
    client = SimpleNamespace(enabled=True, provider_key=model.provider_key, protocol=protocol,
                             request=request, base_url="https://example.invalid")
    save = AsyncMock(return_value=SimpleNamespace(id="new"))
    monkeypatch.setattr(comic, "pick_model", AsyncMock(return_value=model))
    monkeypatch.setattr(comic, "get_ark_client", lambda _: client)
    monkeypatch.setattr(comic, "record_image_seconds", lambda *_: None)
    monkeypatch.setattr(comic, "make_asset", save)
    monkeypatch.setattr(comic.storage, "style_reference_url", lambda _: "/style.webp")
    monkeypatch.setattr(comic.storage, "inline_image", lambda url: url)
    monkeypatch.setattr(comic, "download_to_local", AsyncMock(return_value=(None, "/new.png")))

    project = Project(id="p", user_id="u", title="test", config_json={
        "aspect_ratio": "9:16", "style_key": "korean-urban-soft-light", "style_prompt": "暖色柔光，低饱和度",
    })
    task = TaskRun(id="t", user_id="u", domain="comic", task_type="extract_assets", status="running",
                   payload={"project_id": "p", "asset_ids": ["a"], "size": "4K"})
    asset = ProjectAsset(id="a", project_id="p", name="测试", kind=kind, status="pending",
                         description="黑色长发" if kind == "character" else "雨夜的面馆", ref_urls=list(refs))
    if plan_label:
        asset.status, asset.image_url = "ready", "/main.png"
        asset.looks = [{"id": "look1", "url": asset.image_url, "label": "正装", "source": "generate", "at": 1}]
        asset.look_plans = [
            {"id": "p1", "label": "正装", "look_id": "look1"},
            {"id": "p2", "label": plan_label, "desc": "米色外套"},
        ]
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    try:
        async with engine.begin() as conn:
            await conn.run_sync(Base.metadata.create_all)
        async with async_sessionmaker(engine, expire_on_commit=False, autoflush=False)() as session:
            session.add_all([project, task, asset])
            await session.commit()
            outcome = await comic.ComicExtractAssets().run(TaskContext(session, task, SimpleNamespace(id="u")))
            if error:
                assert outcome.status == "failed" and error in outcome.error
                assert not sent and asset.status == "failed" and asset.ref_urls == list(refs)
                save.assert_not_awaited()
                return
            assert outcome.status == "requeued", outcome.error
            save.assert_awaited_once()
            assert save.call_args.kwargs["prompt"] == sent["prompt"]
            return sent, save.call_args.kwargs["params"]
    finally:
        await engine.dispose()


@pytest.mark.asyncio
@pytest.mark.parametrize("kind,plan", [("character", None), ("scene", None), ("prop", None), ("character", "幼年")])
async def test_desktop_gemini_uses_style_text_without_attaching_a_sample(monkeypatch, kind, plan):
    model = ModelEntry(provider_key="gemini-desktop", upstream_model="gemini-web-image",
                       capabilities={"input_formats": ["text"]})
    sent, _ = await _capture_request(monkeypatch, "openai", model=model, kind=kind, plan_label=plan)
    assert "image" not in sent and "ref_images" not in sent
    assert "【画风锚点】" not in sent["prompt"] and "第 1 张参考图" not in sent["prompt"]
    assert "暖色柔光" in sent["prompt"]
    assert sent["ratio"] == ("9:16" if kind == "scene" else "16:9")


@pytest.mark.asyncio
async def test_desktop_gemini_never_discards_explicit_asset_reference(monkeypatch):
    model = ModelEntry(provider_key="gemini-desktop", upstream_model="gemini-web-image", capabilities={})
    await _capture_request(monkeypatch, "openai", model=model, refs=("/user.png",), error="支持参考图")


@pytest.mark.asyncio
@pytest.mark.parametrize("refs", [(), ("/user.png",)])
async def test_grsai_does_not_mislabel_a_subject_reference_as_style(monkeypatch, refs):
    sent, _ = await _capture_request(monkeypatch, "grsai", refs=refs)
    assert sent.get("image") == (refs[0] if refs else None)
    assert "【画风锚点】" not in sent["prompt"]


@pytest.mark.asyncio
@pytest.mark.parametrize("protocol,images", [("muse2api", "images"), ("ark", "image")])
async def test_alternate_look_binds_the_right_identity_reference(monkeypatch, protocol, images):
    sent, _ = await _capture_request(monkeypatch, protocol, plan_label="便装", refs=("/user.png",))
    assert sent[images] == ["/style.webp", "/user.png", "/main.png"]
    assert "第 3 张参考图" in sent["prompt"]
    assert "不照搬参考图的衣服" in sent["prompt"] and "米色外套" in sent["prompt"]


@pytest.mark.asyncio
async def test_child_look_still_omits_the_adult_main_reference(monkeypatch):
    sent, _ = await _capture_request(monkeypatch, "muse2api", plan_label="幼年")
    assert sent["images"] == ["/style.webp"]
    assert "【同一个角色】" not in sent["prompt"]


@pytest.mark.asyncio
async def test_asset_request_and_metadata_obey_endpoint_generation_limits(monkeypatch):
    sent, params = await _capture_request(monkeypatch, "ark", kind="scene")
    assert sent["size"] == params["size"] == "1152x2048"
    assert "竖构图" in sent["prompt"] and "横构图" not in sent["prompt"]
    assert sent["image"] == "/style.webp" and "【画风锚点】" in sent["prompt"]


@pytest.mark.asyncio
@pytest.mark.parametrize("prev", [None, "/prev.png"])
async def test_first_frame_numbers_only_sent_images_and_keeps_overflow_descriptions(monkeypatch, prev):
    caps = {"seedream_generation": "5.0"}
    model = SimpleNamespace(provider_key="test", upstream_model="ep-1", capabilities=caps)
    generate = AsyncMock(return_value=SimpleNamespace(data=b"test"))
    monkeypatch.setattr(comic, "_upstream_image", lambda url: url)
    monkeypatch.setattr(comic, "get_ark_client", lambda _: None)
    monkeypatch.setattr(comic, "pick_model", AsyncMock(return_value=model))
    monkeypatch.setattr(comic, "generate_image", generate)
    monkeypatch.setattr(comic.storage, "save_bytes", lambda *_a, **_kw: (None, "/result.png"))
    # 匿名图也占一个图位，最后的角色超出 5 张上限，外观信息仍可保留。
    refs = [("/anon.png", "", "")] + [(f"/{i}.png", f"演员{i}", f"服装{i}") for i in range(1, 6)]
    monkeypatch.setattr(comic, "_fragment_ref_images_named", AsyncMock(return_value=refs))
    project = SimpleNamespace(id="p", config_json={})
    ctx = TaskContext(None, SimpleNamespace(user_id="u", payload={"size": "4K"}), None)
    await comic.synth_first_frame(ctx, None, project, prompt="远景", clip_id=None, prev_frame=prev)
    first, restyle = [call.kwargs for call in generate.await_args_list]
    selected = (([prev] if prev else []) + [r[0] for r in refs])[:5]
    assert first["ref_images"] == selected
    assert f"图5=演员{3 if prev else 4}" in first["prompt"]
    assert "图6=" not in first["prompt"] and "图7=" not in first["prompt"]
    assert "演员5（服装5）" in first["prompt"]
    assert first["capabilities"] == restyle["capabilities"] == caps


@pytest.mark.asyncio
async def test_still_without_references_honors_the_same_endpoint_limits(monkeypatch):
    caps = {"seedream_generation": "5.0"}
    model = SimpleNamespace(provider_key="test", upstream_model="ep-1", capabilities=caps)
    generate = AsyncMock(return_value=SimpleNamespace(data=b"test"))
    monkeypatch.setattr(comic, "_hold_for_fragment", AsyncMock(return_value=False))
    monkeypatch.setattr(comic, "synth_first_frame", AsyncMock(return_value=None))
    monkeypatch.setattr(comic, "get_ark_client", lambda _: None)
    monkeypatch.setattr(comic, "pick_model", AsyncMock(return_value=model))
    monkeypatch.setattr(comic, "generate_image", generate)
    monkeypatch.setattr(comic.storage, "save_bytes", lambda *_a, **_kw: (None, "/still.png"))
    monkeypatch.setattr(comic.storage, "local_path", lambda _: None)
    project = SimpleNamespace(id="p", config_json={})
    fragment = SimpleNamespace(first_frame_url=None, clip_id=None, frame_prompt="窗外小雨", ref_image_urls=[])
    ctx = TaskContext(None, SimpleNamespace(user_id="u", payload={"size": "4K"}), None)
    # 不走文件和 ffmpeg，断言请求发出后在本地素材检查处停止。
    with pytest.raises(comic.HandlerError, match="静帧图不在"):
        await comic.render_still_shot(ctx, None, project, fragment)
    assert generate.call_args.kwargs["capabilities"] == caps
