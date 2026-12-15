import subprocess
from types import SimpleNamespace

import httpx
import pytest

from app.config import get_settings
from app.models import Asset, ComfyJob, ComfyWorkflow
from app.services import storage
from app.services.tasks.context import HandlerError
from app.services.tasks.handlers import comfyui as handler


@pytest.fixture
def original_video(tmp_path):
    path = tmp_path / 'original.mp4'
    subprocess.run([get_settings().ffmpeg_bin, '-y', '-v', 'error',
        '-f', 'lavfi', '-i', 'testsrc2=size=64x32:rate=24:duration=5.166667',
        '-f', 'lavfi', '-i', 'sine=frequency=500:duration=5.166667',
        '-frames:v', '124', '-c:v', 'libx264', '-c:a', 'aac', str(path)], check=True)
    return path


class Session:
    def __init__(self, graph, asset=None):
        self.workflow = SimpleNamespace(workflow_json=graph)
        self.asset = asset

    async def get(self, model, key):
        if model is ComfyWorkflow:
            return self.workflow
        if model is ComfyJob:
            return SimpleNamespace(status='succeeded', asset_id='asset')
        if model is Asset:
            return self.asset
        raise AssertionError(model)

    def add(self, asset):
        asset.id = 'asset'
        self.asset = asset

    async def flush(self):
        pass


@pytest.mark.asyncio
@pytest.mark.parametrize('mode', ['remote', 'desktop'])
async def test_comfy_completion_aligns_before_exposing_asset(mode, original_video, monkeypatch):
    original = original_video.read_bytes()
    root = original_video.parent
    monkeypatch.setattr(storage, 'public_url', lambda path: '/test/' + path.name)
    monkeypatch.setattr(storage, 'local_path', lambda url: root / url.rsplit('/', 1)[-1])
    monkeypatch.setattr(storage, 'save_bytes', lambda *args, **kwargs: (original_video, '/test/original.mp4'))
    asset = Asset(id='asset', type='video', url='/test/original.mp4',
                  cdn_url='/test/original.mp4', thumbnail_url='/old-thumbnail.jpg')
    session = Session({'1': {'class_type': 'MiniMaxH3FirstLastFrameToVideo'}}, asset)
    task = SimpleNamespace(id='task', user_id='user', upstream_task_id='job', result={
        'mode': mode, 'base_url': 'https://comfy.example', 'prompt_id': 'prompt',
        'output_type': 'video', 'output_node_id': '1',
    })
    params = {'duration': 5, 'workflow_id': 'workflow'}
    ctx = SimpleNamespace(task=task, session=session, param=lambda key, default=None: params.get(key, default))
    client_class = httpx.AsyncClient

    def respond(request):
        if request.url.path == '/history/prompt':
            return httpx.Response(200, json={'prompt': {'outputs': {'1': {'videos': [{'filename': 'result.mp4'}]}}}})
        assert request.url.path == '/view'
        return httpx.Response(200, content=original)

    monkeypatch.setattr(handler.httpx, 'AsyncClient', lambda **kwargs: client_class(
        transport=httpx.MockTransport(respond), **kwargs))
    outcome = await handler.ComfyGenerate().poll(ctx)
    assert outcome.status == 'succeeded', outcome.error
    assert outcome.result['assets'][0]['url'] == session.asset.cdn_url
    assert session.asset.cdn_url != '/test/original.mp4'
    assert session.asset.source_params['original_video_url'] == '/test/original.mp4'
    assert abs(session.asset.duration_sec - 5) < 0.04
    assert session.asset.file_size_bytes == storage.local_path(session.asset.url).stat().st_size
    assert original_video.read_bytes() == original
    if mode == 'desktop':
        assert session.asset.thumbnail_url is None


@pytest.mark.asyncio
async def test_alignment_failure_preserves_original(original_video):
    session = Session({'1': {'class_type': 'MiniMaxH3FirstLastFrameToVideo'}})
    params = {'duration': 2, 'workflow_id': 'workflow'}
    ctx = SimpleNamespace(session=session, param=lambda key, default=None: params.get(key, default))
    with pytest.raises(HandlerError, match='原片已保留'):
        await handler.ComfyGenerate()._align_h3_video(ctx, original_video, '/original.mp4')
    assert original_video.is_file()
    assert not list(original_video.parent.glob('aligned_*.mp4'))


@pytest.mark.asyncio
@pytest.mark.parametrize('graph,duration', [
    ({'1': {'class_type': 'OtherVideoModel'}}, 5),
    ({'1': {'class_type': 'MiniMaxH3FirstLastFrameToVideo'}}, None),
    ({'1': {'class_type': 'MiniMaxH3ChainAssemble'}, '2': {'class_type': 'VHS_LoadVideo'},
      '3': {'class_type': 'H3V2VGranularFractionalDenoise'}}, 5),
])
async def test_other_models_and_source_duration_are_unchanged(graph, duration, tmp_path, monkeypatch):
    def unexpected(*args):
        raise AssertionError('must not align')
    monkeypatch.setattr(storage, 'align_h3_duration', unexpected)
    params = {'duration': duration, 'workflow_id': 'workflow'}
    ctx = SimpleNamespace(session=Session(graph), param=lambda key, default=None: params.get(key, default))
    path = tmp_path / 'source.mp4'
    assert await handler.ComfyGenerate()._align_h3_video(ctx, path, '/source.mp4') == (path, '/source.mp4')
