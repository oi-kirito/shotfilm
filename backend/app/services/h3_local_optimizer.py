"""Reference-panel U00 vision rewrite, using the actual ordered video inputs."""

import asyncio
import json
import time
import uuid
from pathlib import Path

import httpx

from app.services.h3_prompt_template import H3_REF2VA_SYSTEM
from app.services.production_prompts import (
    EDIT_PRIORITY,
    ENGLISH_OUTPUT,
    SECTIONS,
    validate_workbench_h3,
)


TEMPLATE = Path(__file__).resolve().parents[2] / 'workflows/h3-seetacloud/u00-prompt-optimizer.api.json'


def optimizer_graph(source: str, image_names: list[str], *, system_prompt: str | None = None) -> dict:
    if not 1 <= len(image_names) <= 9:
        raise ValueError('H3 本地看图优化需要1至9张实际参考图')
    graph = json.loads(TEMPLATE.read_text(encoding='utf-8'))
    inputs = graph['15']['inputs']
    inputs['提示词'] = source
    inputs['系统提示词'] = (system_prompt or H3_REF2VA_SYSTEM) + (
        '\nThe supplied images are the actual video references in <Picture N> order. '
        'Inspect their visible appearance, but preserve each supplied reference role. '
        'The shot plan controls who is visible, actions, crop, camera, duration and exact dialogue. '
        'A previous-state reference is not an opening frame; cut directly to the new composition. '
        'Do not copy future entrances from shared geography into this shot. '
        'For inserts show only the specified hands, sleeves and props. '
        'Specific scene lighting overrides a general style palette; do not add contradictory light sources. '
        'Write each action once in playback order, not once as a visual paragraph and again as performance steps. '
        'Only use sounds explicitly requested. Describe visible identity facts accurately, '
        'omit offscreen costume details and repeated director instructions. '
        + ENGLISH_OUTPUT + EDIT_PRIORITY + 'Return the six plain-text sections, not JSON.'
    )
    for number in range(1, 10):
        key = '图片' if number == 1 else f'图片{number}'
        if number <= len(image_names):
            graph[str(number)]['inputs']['image'] = image_names[number - 1]
        else:
            del graph[str(number)]
            inputs.pop(key, None)
    return graph


def optimizer_text(outputs: dict) -> str:
    candidates = [text for node in outputs.values() if isinstance(node, dict)
                  for text in node.get('text', []) if isinstance(text, str) and text.strip()]
    if not candidates:
        raise ValueError('H3 本地看图优化已结束但没有返回文本')
    text = max(candidates, key=len).strip()
    # The panel's original workflow uses the same six fields in a JSON envelope.
    if text.startswith('{'):
        data = json.loads(text)
        if set(data) != set(SECTIONS):
            raise ValueError('H3 本地看图优化返回字段不完整')
        text = '\n\n'.join(key + ':\n' + ('\n'.join(data[key])
                              if isinstance(data[key], list) else str(data[key])) for key in SECTIONS)
    return text


async def compile_local_h3(source: str, pictures: list[str], base_url: str,
                          *, system_prompt: str | None = None) -> str:
    from app.services.tasks.handlers.comfyui import _upload_remote_image_url

    base = base_url.rstrip('/')
    deadline = time.monotonic() + 720
    async with httpx.AsyncClient(timeout=60) as client:
        # U00 and H3 use the same GPU. Follow the panel's no-overlap policy.
        while True:
            response = await client.get(base + '/queue')
            response.raise_for_status()
            queue = response.json()
            if not queue.get('queue_running') and not queue.get('queue_pending'):
                break
            if time.monotonic() >= deadline:
                raise ValueError('H3 本地看图优化等待显卡超时，未提交视频')
            await asyncio.sleep(2)
        run = uuid.uuid4().hex[:12]
        names = [await _upload_remote_image_url(client, base, url,
                  filename=f'shotfilm_prompt_{run}_{index}.png')
                 for index, url in enumerate(pictures, 1)]
        response = await client.post(base + '/prompt', json={
            'prompt': optimizer_graph(source, names, system_prompt=system_prompt), 'client_id': uuid.uuid4().hex,
        })
        response.raise_for_status()
        prompt_id = response.json().get('prompt_id')
        if not prompt_id:
            raise ValueError('H3 本地看图优化未返回任务编号')
        try:
            while time.monotonic() < deadline:
                response = await client.get(base + '/history/' + prompt_id)
                response.raise_for_status()
                item = response.json().get(prompt_id)
                if item:
                    status = item.get('status') or {}
                    if status.get('status_str') == 'error':
                        errors = [message[1].get('exception_message', '')
                                  for message in status.get('messages', [])
                                  if len(message) > 1 and message[0] == 'execution_error']
                        raise ValueError('H3 本地看图优化失败：' + '; '.join(errors)[:500])
                    return validate_workbench_h3(
                        source,
                        optimizer_text(item.get('outputs') or {}),
                        len(pictures),
                        reference_paths=pictures,
                    )
                await asyncio.sleep(2)
        except asyncio.CancelledError:
            from app.services.comfyui import cancel_remote_prompt
            await cancel_remote_prompt(base, prompt_id)
            raise
        from app.services.comfyui import cancel_remote_prompt
        await cancel_remote_prompt(base, prompt_id)
    raise ValueError('H3 本地看图优化超时，未提交视频')
