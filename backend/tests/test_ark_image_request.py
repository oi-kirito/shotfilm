"""Image request bodies must follow the provider protocol.

Agnes rejected the Ark-only `watermark` field with a 400, while the mock path
hid the problem. These tests pin the protocol split.
"""

import pytest

from app.services.ark.image import generate_image


class FakeClient:
    enabled = True
    protocol = "openai"

    def __init__(self):
        self.body = None
        self.kwargs = {}

    async def request(self, method, path, *, json_body=None, **kwargs):
        self.body = json_body
        self.kwargs = kwargs
        return {"data": [{"url": "https://example.com/image.png"}]}


@pytest.mark.asyncio
async def test_gemini_web_image_waits_five_minutes_without_retry():
    client = FakeClient()
    await generate_image(client, model="gemini-web-image", prompt="test")
    assert client.kwargs["read_sec"] == 300
    assert client.kwargs["retries"] == 1
    assert not client.kwargs["retry_on_timeout"]


class MediaFakeClient(FakeClient):
    def __init__(self):
        super().__init__()
        self.calls = []

    async def request(self, method, path, *, json_body=None, **kwargs):
        self.calls.append((method, path, json_body))
        if path == "/media/generate":
            return {"code": 200, "data": {"task_id": 123}}
        return {"state": "success", "result_url": "https://example.com/media.png"}


@pytest.mark.asyncio
async def test_openai_protocol_omits_ark_watermark_field():
    client = FakeClient()

    result = await generate_image(
        client,
        model="agnes-image-2.5-flash",
        prompt="portrait",
        size="2K",
    )

    assert result.remote_url == "https://example.com/image.png"
    assert client.body["model"] == "agnes-image-2.5-flash"
    assert "watermark" not in client.body


@pytest.mark.asyncio
async def test_ark_protocol_keeps_watermark_field():
    client = FakeClient()
    client.protocol = "ark"

    await generate_image(client, model="doubao-seedream", prompt="portrait", size="2K")

    assert client.body["watermark"] is False


@pytest.mark.asyncio
async def test_image_requests_have_bounded_timeout_and_retries():
    client = FakeClient()

    await generate_image(client, model="tt-image-2.5", prompt="portrait", size="2K")

    assert client.kwargs["read_sec"] == 90.0
    assert client.kwargs["retries"] == 2


@pytest.mark.asyncio
async def test_openai_protocol_trims_oversize_prompt_keeping_the_body():
    """Agnes 图像接口拒收 10000 字以上的 prompt，超限时必须裁前部、留正文。

    实测：admin 配的 1.3 万字元素提取指导模板被前置到资产出图提示词上，
    整条资产提取任务被上游 400 `prompt 超过 10000 个字符` 打挂。
    """
    client = FakeClient()
    body = "【主体】孙悟空。【构图】纯白背景的角色设定板。"
    prompt = "指导层" * 5000 + "\n\n---\n\n" + body

    await generate_image(client, model="agnes-image-2.5-flash", prompt=prompt, size="2K")

    sent = client.body["prompt"]
    assert len(sent) <= 10000
    assert sent.endswith(body)


@pytest.mark.asyncio
async def test_ark_protocol_keeps_long_prompt_untouched():
    """方舟那条路对 prompt 长度宽松，不能跟着一起裁。"""
    client = FakeClient()
    client.protocol = "ark"
    prompt = "指导层" * 5000

    await generate_image(client, model="doubao-seedream", prompt=prompt, size="2K")

    assert client.body["prompt"] == prompt


@pytest.mark.asyncio
async def test_agnes_openai_protocol_sends_size_and_ratio():
    """Agnes 这类 OpenAI 兼容出图靠「档位 + ratio」定画幅（只发像素会被标准化成 1:1）。"""
    client = FakeClient()

    await generate_image(
        client,
        model="agnes-image-2.5-flash",
        prompt="portrait",
        size="2K",
        ratio="9:16",
    )

    assert client.body["size"] == "2K"
    assert client.body["ratio"] == "9:16"
    assert "resolution" not in client.body
    assert "aspect_ratio" not in client.body


@pytest.mark.asyncio
async def test_aggregator_image_protocol_uses_resolution_and_aspect_ratio():
    """聚合站（lk888 / yunyun 这类）把档位和比例叫 resolution / aspect_ratio，
    照 Agnes 的 `size` / `ratio` 传会被 400 拒掉（实测 2026-10-16）。
    """
    client = FakeClient()

    await generate_image(
        client,
        model="gemini-2.5-flash-image",
        prompt="portrait",
        size="2K",
        ratio="9:16",
        image_protocol="aggregator",
    )

    assert client.body["resolution"] == "2K"
    assert client.body["aspect_ratio"] == "9:16"
    assert "size" not in client.body
    assert "ratio" not in client.body


@pytest.mark.asyncio
async def test_aggregator_image_protocol_omits_aspect_ratio_when_unset():
    """项目没配画幅时不能凭空发一个空 aspect_ratio —— 聚合站会按非法值拒掉。"""
    client = FakeClient()

    await generate_image(
        client,
        model="gemini-2.5-flash-image",
        prompt="portrait",
        size="2K",
        image_protocol="aggregator",
    )

    assert client.body["resolution"] == "2K"
    assert "aspect_ratio" not in client.body


@pytest.mark.asyncio
async def test_aggregator_image_protocol_keeps_img2img_reference():
    """聚合站的图生图和 Agnes 一样走 `image` 字段，改 dialect 时别把它漏掉。"""
    client = FakeClient()

    await generate_image(
        client,
        model="gemini-2.5-flash-image",
        prompt="restyle",
        size="2K",
        ratio="16:9",
        ref_images=["https://example.com/ref.png"],
        image_protocol="aggregator",
    )

    assert client.body["image"] == "https://example.com/ref.png"
    assert client.body["resolution"] == "2K"


@pytest.mark.asyncio
async def test_grsai_image_protocol_uses_pixels_without_response_format():
    """grsai returns 400 when sent the Seedream 2K tier or response_format."""
    client = FakeClient()

    await generate_image(
        client,
        model="gpt-image-2.6",
        prompt="portrait",
        size="720x1280",
        ratio="9:16",
        image_protocol="grsai",
    )

    assert client.body == {
        "model": "gpt-image-2.6",
        "prompt": "portrait",
        "n": 1,
        "size": "720x1280",
    }
    assert "image" not in client.body


@pytest.mark.asyncio
async def test_grsai_tier_is_converted_to_a_valid_pixel_size():
    client = FakeClient()

    await generate_image(
        client,
        model="gpt-image-2.6",
        prompt="portrait",
        size="2K",
        ratio="9:16",
        image_protocol="grsai",
    )

    assert client.body["size"] == "1024x1536"
    assert "response_format" not in client.body


@pytest.mark.asyncio
async def test_grsai_img2img_uses_the_supported_image_field():
    client = FakeClient()

    await generate_image(
        client,
        model="gpt-image-2.6",
        prompt="restyle",
        size="1024x1536",
        ratio="9:16",
        ref_images=["data:image/png;base64,abc"],
        image_protocol="grsai",
    )

    assert client.body["image"] == "data:image/png;base64,abc"
    assert client.body["size"] == "1024x1536"


@pytest.mark.asyncio
async def test_media_image_protocol_submits_and_polls():
    client = MediaFakeClient()

    result = await generate_image(
        client,
        model="tt-image-2.5",
        prompt="three characters",
        size="1280x720",
        tier="1K",
        ratio="16:9",
        ref_images=["https://example.com/ref.png"],
        image_protocol="media",
        image_version="flare",
    )

    assert result.remote_url == "https://example.com/media.png"
    method, path, body = client.calls[0]
    assert (method, path) == ("POST", "/media/generate")
    assert body["model"] == "tt-image-2.5"
    assert body["params"]["version"] == "flare"
    assert body["params"]["resolution"] == "1K"
    assert body["params"]["aspect_ratio"] == "16:9"
    assert body["params"]["images"] == ["https://example.com/ref.png"]
    assert client.calls[1][0:2] == ("GET", "/media/status?task_id=123")
