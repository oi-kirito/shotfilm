"""本批16：出片参考素材（多图参考 / 参考视频 / 参考音频）的上游请求体。

上游「全能参考」用 `content` 里的 type + role 区分素材用途：
    image_url + reference_image / video_url + reference_video / audio_url + reference_audio
这里锁死这个结构，免得以后有人改字段名（上游对 role 是枚举校验，改错了会 400）。
"""

import asyncio

from app.services.ark.video import create_video_task


class _FakeClient:
    """只做一件事：把提交的 body 抓下来，不真发请求。"""

    enabled = True

    def __init__(self) -> None:
        self.body: dict | None = None

    async def request(self, method, path, **kw):  # noqa: ANN001
        self.body = kw.get("json_body")
        return {"id": "task-abc"}


def _run(**kw):
    client = _FakeClient()
    task_id = asyncio.run(create_video_task(client, model="doubao-seedance-2-0-260128", **kw))
    return task_id, client.body


def test_reference_video_and_audio_get_their_own_types_and_roles():
    _, body = _run(
        prompt="参考视频1的运镜",
        extra_ref_urls=["https://cdn/img1.png"],
        ref_video_urls=["https://cdn/v1.mp4"],
        ref_audio_urls=["https://cdn/a1.mp3"],
    )
    content = body["content"]
    assert content[0] == {"type": "text", "text": "参考视频1的运镜"}
    assert content[1] == {
        "type": "image_url",
        "image_url": {"url": "https://cdn/img1.png"},
        "role": "reference_image",
    }
    assert content[2] == {
        "type": "video_url",
        "video_url": {"url": "https://cdn/v1.mp4"},
        "role": "reference_video",
    }
    assert content[3] == {
        "type": "audio_url",
        "audio_url": {"url": "https://cdn/a1.mp3"},
        "role": "reference_audio",
    }


def test_multiple_images_all_use_reference_image_role():
    _, body = _run(prompt="p", extra_ref_urls=["u1", "u2", "u3"])
    roles = [c["role"] for c in body["content"] if c["type"] == "image_url"]
    assert roles == ["reference_image"] * 3


def test_no_refs_keeps_body_image_free():
    task_id, body = _run(prompt="只有文字")
    assert task_id == "task-abc"
    assert body["content"] == [{"type": "text", "text": "只有文字"}]


def test_first_frame_role_still_wins_over_reference_image():
    _, body = _run(prompt="p", image_url="https://cdn/first.png", image_role="first_frame")
    assert body["content"][1]["role"] == "first_frame"
