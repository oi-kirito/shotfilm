"""Self-hosted muse2api gateway; not the Meta Model API."""

import asyncio
from urllib.parse import quote, urljoin

from app.services.ark.client import ArkError


def result_url(client, payload: dict) -> str | None:
    result = payload.get("result") or {}
    items = payload.get("data") or []
    url = payload.get("url")
    if not url and isinstance(result, dict):
        url = result.get("url")
    if not url and isinstance(items, list) and items:
        url = items[0].get("url")
    return urljoin(client.base_url + "/", url) if url else None


async def generate_image(client, *, model, prompt, ratio, refs, timeout_sec, on_progress=None):
    if len(refs or []) > 10:
        raise ArkError("Muse 每次最多接收 10 个参考素材")
    body = {"model": model, "prompt": prompt, "n": 1, "response_format": "url"}
    if ratio:
        body["aspect_ratio"] = ratio
    if refs:
        body["images"] = refs
    # A timed-out submit must not silently create a second paid generation.
    task = await client.request(
        "POST", "/images/tasks", json_body=body, read_sec=60, retries=1,
    )
    task_id = task.get("id")
    if not task_id:
        raise ArkError("Muse 图片桥接未返回任务 ID")
    # Gateway generation can take 600s; each HTTP request remains short.
    deadline = asyncio.get_running_loop().time() + max(timeout_sec or 0, 660)
    while asyncio.get_running_loop().time() < deadline:
        payload = await client.request("GET", f"/images/tasks/{quote(str(task_id), safe='')}")
        status = str(payload.get("status") or "").lower()
        if status in ("completed", "succeeded"):
            url = result_url(client, payload)
            if not url:
                raise ArkError("Muse 图片任务完成但没有图片地址")
            return url, payload
        if status in ("failed", "error", "canceled"):
            raise ArkError(f"Muse 图片生成失败：{payload.get('error') or status}")
        if on_progress is not None:
            from app.services.ark.image import report_upstream_progress

            report_upstream_progress(on_progress, payload)
        await asyncio.sleep(3)
    raise ArkError(f"Muse 图片等待超时，桥接任务 {task_id} 可能仍在运行，请勿重复提交")


async def create_video(client, *, model, prompt, image_url, image_role, refs,
                       videos, audios, duration, ratio, timeout_sec):
    if image_url and image_role == "last_frame":
        raise ArkError("Muse 网页桥接不支持尾帧约束，请改用首帧或参考图")
    images = [url for url in [image_url, *(refs or [])] if url]
    if len(images) + len(videos or []) + len(audios or []) > 10:
        raise ArkError("Muse 每次最多接收 10 个参考素材")
    body = {"model": model, "prompt": prompt, "duration": duration}
    if ratio:
        body["aspect_ratio"] = ratio
    for key, values in (("images", images), ("videos", videos), ("audios", audios)):
        if values:
            body[key] = values
    from app.services.tasks.video_submission import video_create_request

    payload = await video_create_request(client, "/videos", json_body=body, read_sec=timeout_sec)
    if not payload.get("id"):
        raise ArkError("Muse 视频桥接未返回任务 ID")
    return str(payload["id"])


async def poll_video(client, task_id):
    return await client.request("GET", f"/videos/{quote(str(task_id), safe='')}")
