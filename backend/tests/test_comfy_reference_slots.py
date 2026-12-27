"""参考图槽位数量：0 张走纯文本，N 张按图片1…图片N 的顺序映射。"""

from datetime import datetime, timezone
import json
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.models import Asset, ComfyJob, ComfyWorkflow, TaskRun
from app.models.base import Base
from app.services import comfyui as comfy_service
from app.services.tasks.context import HandlerError, TaskContext
from app.services.tasks.handlers import comfyui as comfy_handler
from app.services.tasks.handlers.comfyui import ComfyGenerate

_AUTOGROW_WORKFLOW = {
    "295": {"class_type": "LoadImage", "inputs": {"image": "sample-1.png"}},
    "308": {"class_type": "LoadImage", "inputs": {"image": "sample-2.png"}},
    "316": {
        "class_type": "MiniMaxH3ReferenceToVideo",
        "inputs": {
            "prompt": "old",
            "ref_images": {
                "ref_image_0": ["308", 0],
                "ref_image_1": ["295", 0],
            },
        },
    },
    "400": {
        "class_type": "SaveVideo",
        "inputs": {"video": ["316", 0], "filename_prefix": "video/test"},
    },
}

_AUDIO_WORKFLOW = {
    "500": {"class_type": "LoadAudio", "inputs": {"audio": "sample.mp3"}},
    "316": {
        "class_type": "MiniMaxH3ReferenceToVideo",
        "inputs": {
            "prompt": "old",
            "ref_audios": {"ref_audio_0": ["500", 0]},
        },
    },
    "400": {
        "class_type": "SaveVideo",
        "inputs": {"video": ["316", 0], "filename_prefix": "video/test"},
    },
}

_H3_V2V_WORKFLOW = {
    "10": {
        "class_type": "VHS_LoadVideo",
        "inputs": {
            "video": "sample.mp4",
            "frame_load_cap": 107,
            "skip_first_frames": 6,
        },
    },
    "20": {
        "class_type": "H3V2VGranularFractionalDenoise",
        "inputs": {"video_latent": ["10", 0], "prompt": "old"},
    },
    "30": {
        "class_type": "SaveVideo",
        "inputs": {"video": ["20", 0], "filename_prefix": "v2v/out"},
    },
}


def _openjutsu_workflow():
    path = Path(__file__).parents[1] / "workflows/openjutsu/simple.api.json"
    return json.loads(path.read_text(encoding="utf-8"))


def _slots(prompt: dict) -> list[str]:
    inputs = prompt["316"]["inputs"]
    nested = inputs.get("ref_images")
    keys = list(nested.keys()) if isinstance(nested, dict) else []
    dotted = [key for key in inputs if str(key).startswith("ref_images.")]
    return dotted or keys


def _audio_slots(prompt: dict) -> list[str]:
    inputs = prompt["316"]["inputs"]
    nested = inputs.get("ref_audios")
    keys = list(nested.keys()) if isinstance(nested, dict) else []
    dotted = [key for key in inputs if str(key).startswith("ref_audios.")]
    return dotted or keys


def test_capacity_uses_autogrow_limit_then_fallback():
    autogrow = {"1": {"class_type": "X", "inputs": {"ref_images": {}}}}

    assert comfy_service.reference_slot_capacity(autogrow) == 9
    assert comfy_service.reference_slot_capacity({}, fallback=2) == 2
    assert comfy_service.reference_slot_capacity({}, fallback=None) == 0


def test_h3_audio_slots_can_be_added_even_when_saved_workflow_has_none():
    workflow = {
        "316": {
            "class_type": "MiniMaxH3ReferenceToVideo",
            "inputs": {"prompt": "old"},
        }
    }

    assert comfy_service.audio_reference_slot_capacity(workflow) == 3
    out, paths = comfy_service.rebuild_audio_reference_slots(workflow, 2)

    assert len(paths) == 2
    assert _audio_slots(out) == [
        "ref_audios.ref_audio_0",
        "ref_audios.ref_audio_1",
    ]
    assert out[paths[0].split(".", 1)[0]]["class_type"] == "LoadAudio"


def test_audio_slots_reuse_then_add_load_audio_nodes():
    out, paths = comfy_service.rebuild_audio_reference_slots(_AUDIO_WORKFLOW, 2)

    assert paths[0] == "500.inputs.audio"
    assert paths[1].startswith("501.")
    assert _audio_slots(out) == ["ref_audio_0", "ref_audio_1"]
    assert out["501"]["class_type"] == "LoadAudio"


def test_zero_audio_references_drops_example_audio_slots():
    out, paths = comfy_service.rebuild_audio_reference_slots(_AUDIO_WORKFLOW, 0)

    assert paths == []
    assert _audio_slots(out) == []
    assert out["500"]["inputs"]["audio"] == "sample.mp3"


def test_slots_shrink_then_grow_without_example_images():
    for count in (0, 1, 2, 3, 9):
        out, paths = comfy_service.rebuild_reference_slots(
            _AUTOGROW_WORKFLOW, count
        )
        assert len(_slots(out)) == count, f"count={count}"
        assert len(paths) == count, f"count={count}"


def test_zero_references_drops_every_slot():
    out, paths = comfy_service.rebuild_reference_slots(_AUTOGROW_WORKFLOW, 0)

    assert paths == []
    assert _slots(out) == []
    # 示例图节点还留在工作流里，但没有任何输入连着它
    assert "ref_images" not in out["316"]["inputs"]


def test_extra_reference_images_reuse_then_add_load_image_nodes():
    out, paths = comfy_service.rebuild_reference_slots(_AUTOGROW_WORKFLOW, 3)

    assert paths[:2] == ["308.inputs.image", "295.inputs.image"]
    added = [node_id for node_id in out if node_id not in _AUTOGROW_WORKFLOW]
    assert added == ["401"]
    assert out["401"]["class_type"] == "LoadImage"
    assert paths[2] == "401.inputs.image"
    assert _slots(out) == ["ref_image_0", "ref_image_1", "ref_image_2"]
    assert out["316"]["inputs"]["ref_images"]["ref_image_2"] == ["401", 0]


def test_reference_count_caps_at_autogrow_max():
    out, paths = comfy_service.rebuild_reference_slots(_AUTOGROW_WORKFLOW, 12)

    assert len(paths) == comfy_service.MAX_REFERENCE_IMAGES == 9


def test_dotted_slot_form_is_supported_too():
    dotted = {
        "295": {"class_type": "LoadImage", "inputs": {"image": "sample.png"}},
        "316": {
            "class_type": "MiniMaxH3ReferenceToVideo",
            "inputs": {"ref_images.ref_image_0": ["295", 0]},
        },
    }

    out, paths = comfy_service.rebuild_reference_slots(dotted, 0)
    assert paths == []
    assert "ref_images.ref_image_0" not in out["316"]["inputs"]

    out, paths = comfy_service.rebuild_reference_slots(dotted, 2)
    assert [key for key in out["316"]["inputs"] if "ref_image" in str(key)] == [
        "ref_images.ref_image_0",
        "ref_images.ref_image_1",
    ]
    assert paths[1].startswith("296.") or paths[1].split(".")[0] not in dotted


def test_workflow_without_autogrow_keeps_its_slots():
    plain = {
        "1": {"class_type": "LoadImage", "inputs": {"image": "only.png"}},
        "2": {
            "class_type": "SomeNode",
            "inputs": {"reference_image": ["1", 0]},
        },
    }

    out, paths = comfy_service.rebuild_reference_slots(plain, 3)

    # None = 没有动态槽位，调用方沿用保存下来的字段映射
    assert paths is None
    assert out["2"]["inputs"]["reference_image"] == ["1", 0]


def test_comic_comfy_reference_limit_follows_capacity():
    from app.services.tasks.handlers.comic import ComicRenderEpisode

    autogrow = SimpleNamespace(
        workflow_json=_AUTOGROW_WORKFLOW,
        field_map={"reference_images": {"paths": ["308.inputs.image", "295.inputs.image"]}},
    )
    legacy = SimpleNamespace(
        workflow_json={},
        field_map={"reference_images": {"paths": ["1.inputs.image", "2.inputs.image"]}},
    )
    single = SimpleNamespace(
        workflow_json={},
        field_map={"reference_image": {"path": "1.inputs.image"}},
    )

    assert ComicRenderEpisode._comfy_reference_limit(autogrow) == 9
    assert ComicRenderEpisode._comfy_reference_limit(legacy) == 2
    assert ComicRenderEpisode._comfy_reference_limit(single) == 1


class _Client:
    async def __aenter__(self):
        return self

    async def __aexit__(self, exc_type, exc, traceback):
        return None


def _fake_remote_setup(
    monkeypatch,
    uploaded: list,
    submitted: dict,
    uploaded_audio: list | None = None,
    uploaded_video: list | None = None,
    *,
    scope: str = "remote",
):
    async def fake_upload(_client, _base_url, url, *, filename):
        uploaded.append((url, filename))
        return f"uploaded/{filename}"

    async def fake_submit(self, _client, _base_url, prompt):
        submitted["prompt"] = prompt
        return "prompt-1"

    async def fake_audio_upload(_client, _base_url, urls):
        names = []
        for url in urls:
            filename = comfy_handler._audio_url_filename(url, len(names))
            uploaded_audio.append((url, filename))
            names.append(f"uploaded/{filename}")
        return names

    async def fake_video_upload(
        _client,
        _base_url,
        *,
        filename,
        data,
        mime,
    ):
        if uploaded_video is not None:
            uploaded_video.append((filename, data, mime))
        return f"uploaded/{filename}"

    async def fake_instance(*_args, **_kwargs):
        return SimpleNamespace(
            id="instance-1",
            scope=scope,
            base_url="http://comfy",
            queue_length=0,
        )

    monkeypatch.setattr(comfy_handler, "choose_instance", fake_instance)
    monkeypatch.setattr(comfy_handler, "_upload_remote_image_url", fake_upload)
    monkeypatch.setattr(
        comfy_handler, "_upload_remote_audio_urls", fake_audio_upload
    )
    monkeypatch.setattr(comfy_handler, "_upload_remote_image", fake_video_upload)
    monkeypatch.setattr(ComfyGenerate, "_submit_remote", fake_submit)
    monkeypatch.setattr(
        comfy_handler.httpx, "AsyncClient", lambda *args, **kwargs: _Client()
    )


async def _run_remote_generate(
    reference_urls: list[str],
    saved_field_map: dict | None = None,
    *,
    first_frame_url: str | None = None,
    audio_urls: list[str] | None = None,
    workflow_json: dict | None = None,
    scope: str = "remote",
    captured: dict | None = None,
    source_video_asset_id: str | None = None,
    reference_asset_ids: list[str] | None = None,
    extra_assets: list[Asset] | None = None,
    saved: dict | None = None,
    payload_overrides: dict | None = None,
):
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    async with engine.begin() as connection:
        await connection.run_sync(Base.metadata.create_all)
    session_factory = async_sessionmaker(engine, expire_on_commit=False)

    async with session_factory() as session:
        workflow = ComfyWorkflow(
            id="workflow-1",
            user_id="user-1",
            name="多参视频",
            workflow_json=workflow_json or _AUTOGROW_WORKFLOW,
            field_map=saved_field_map if saved_field_map is not None else {},
            output_type="video",
        )
        task = TaskRun(
            id="task-1",
            user_id="user-1",
            domain="comfyui",
            task_type="generate",
            status="running",
            payload={
                "workflow_id": workflow.id,
                "prompt": "new prompt",
                "first_frame_url": first_frame_url,
                "reference_image_urls": reference_urls,
                "ref_asset_ids": reference_asset_ids or [],
                "ref_audio_urls": audio_urls or [],
                "source_video_asset_id": source_video_asset_id,
                "expected_output_type": "video",
                **(payload_overrides or {}),
            },
        )
        session.add_all([workflow, task, *(extra_assets or [])])
        await session.commit()
    ctx = TaskContext(
        session=session,
        task=task,
        user=SimpleNamespace(id="user-1"),
    )
    try:
        outcome = await ComfyGenerate()._run(ctx)
        if saved is not None and ctx.task.result:
            saved.update(ctx.task.result)
        if captured is not None:
            job_id = (outcome.result or {}).get("job_id") or (
                ctx.task.result or {}
            ).get("job_id")
            job = await session.get(ComfyJob, job_id) if job_id else None
            if job is not None:
                captured["field_values"] = dict(job.field_values or {})
                captured["prompt_json"] = dict(job.prompt_json or {})
        return outcome
    finally:
        await engine.dispose()


def _source_video_asset(
    *,
    asset_id: str = "source-video",
    user_id: str = "user-1",
    asset_type: str = "video",
    deleted_at: datetime | None = None,
) -> Asset:
    return Asset(
        id=asset_id,
        user_id=user_id,
        type=asset_type,
        url="/static/source.mp4",
        cdn_url="",
        title="动作源视频",
        deleted_at=deleted_at,
    )


@pytest.mark.asyncio
async def test_openjutsu_remote_keeps_real_export_graph_and_uploads_source(monkeypatch, tmp_path):
    uploaded, submitted, videos = [], {}, []
    _fake_remote_setup(monkeypatch, uploaded, submitted, uploaded_video=videos)
    source = _source_video_asset()
    normalized = tmp_path / "source.mp4"
    normalized.write_bytes(b"source-video")

    async def normalize(_ctx, _asset):
        return normalized

    def forbid_rebuild(*args):
        raise AssertionError("OpenJutsu must preserve the fixed reference graph")

    monkeypatch.setattr(comfy_handler, "_normalized_source_video", normalize)
    monkeypatch.setattr(comfy_handler, "rebuild_reference_slots", forbid_rebuild)
    monkeypatch.setattr(comfy_handler, "rebuild_audio_reference_slots", forbid_rebuild)
    graph = _openjutsu_workflow()
    outcome = await _run_remote_generate(
        ["https://example.com/character.png"],
        saved_field_map={"positive_prompt": {"path": "4.inputs.prompt"}},
        workflow_json=graph, source_video_asset_id=source.id, extra_assets=[source],
    )
    assert outcome.status == "awaiting_poll"
    prompt = submitted["prompt"]
    assert prompt["2"]["inputs"]["image"] == "uploaded/shotfilm_ref_1.png"
    assert prompt["5"]["inputs"]["video"] == "uploaded/shotfilm_source_video.mp4"
    assert prompt["4"] == graph["4"]
    assert prompt["24"] == graph["24"]
    assert prompt["30"] == graph["30"]
    assert 0 <= prompt["11"]["inputs"]["seed"] <= 0xffffffff
    assert len(videos) == 1
    assert not normalized.exists()


@pytest.mark.asyncio
@pytest.mark.parametrize("references", [[], ["https://example.com/a.png", "https://example.com/b.png"]])
async def test_openjutsu_rejects_missing_or_multiple_characters(monkeypatch, tmp_path, references):
    uploaded, submitted = [], {}
    _fake_remote_setup(monkeypatch, uploaded, submitted)
    source = _source_video_asset()

    async def normalize(_ctx, _asset):
        return tmp_path / "unused.mp4"

    monkeypatch.setattr(comfy_handler, "_normalized_source_video", normalize)
    with pytest.raises(HandlerError, match="恰好一张"):
        await _run_remote_generate(references, workflow_json=_openjutsu_workflow(),
                                  source_video_asset_id=source.id, extra_assets=[source])
    assert not submitted


@pytest.mark.asyncio
async def test_h3_v2v_remote_uploads_normalized_source_video(
    monkeypatch,
    tmp_path,
):
    uploaded: list = []
    submitted: dict = {}
    uploaded_video: list = []
    _fake_remote_setup(
        monkeypatch,
        uploaded,
        submitted,
        uploaded_video=uploaded_video,
    )
    source = _source_video_asset()
    normalized = tmp_path / "normalized.mp4"
    normalized.write_bytes(b"normalized-video")

    async def fake_normalize(_ctx, asset):
        assert asset.id == source.id
        return normalized

    monkeypatch.setattr(
        comfy_handler,
        "_normalized_source_video",
        fake_normalize,
    )

    outcome = await _run_remote_generate(
        [],
        workflow_json=_H3_V2V_WORKFLOW,
        source_video_asset_id=source.id,
        reference_asset_ids=[source.id],
        extra_assets=[source],
    )

    assert outcome.status == "awaiting_poll"
    assert submitted["prompt"]["10"]["inputs"]["video"] == (
        "uploaded/shotfilm_source_video.mp4"
    )
    assert uploaded == []
    assert uploaded_video == [
        (
            "shotfilm_source_video.mp4",
            b"normalized-video",
            "video/mp4",
        )
    ]
    assert normalized.exists() is False


@pytest.mark.asyncio
async def test_h3_v2v_remote_cleans_source_when_submit_fails(
    monkeypatch,
    tmp_path,
):
    uploaded: list = []
    submitted: dict = {}
    _fake_remote_setup(monkeypatch, uploaded, submitted)
    source = _source_video_asset()
    normalized = tmp_path / "normalized.mp4"
    normalized.write_bytes(b"normalized-video")

    async def fake_normalize(_ctx, asset):
        assert asset.id == source.id
        return normalized

    async def fail_submit(_self, _client, _base_url, _prompt):
        raise RuntimeError("submit failed")

    monkeypatch.setattr(
        comfy_handler,
        "_normalized_source_video",
        fake_normalize,
    )
    monkeypatch.setattr(ComfyGenerate, "_submit_remote", fail_submit)

    with pytest.raises(RuntimeError, match="submit failed"):
        await _run_remote_generate(
            [],
            workflow_json=_H3_V2V_WORKFLOW,
            source_video_asset_id=source.id,
            extra_assets=[source],
        )

    assert normalized.exists() is False


@pytest.mark.asyncio
async def test_h3_v2v_desktop_job_includes_source_video_upload(
    monkeypatch,
    tmp_path,
):
    uploaded: list = []
    submitted: dict = {}
    captured: dict = {}
    _fake_remote_setup(
        monkeypatch,
        uploaded,
        submitted,
        scope="local",
    )
    source = _source_video_asset()
    normalized = tmp_path / "normalized.mp4"
    normalized.write_bytes(b"normalized-video")

    async def fake_normalize(_ctx, asset):
        assert asset.id == source.id
        return normalized

    monkeypatch.setattr(
        comfy_handler,
        "_normalized_source_video",
        fake_normalize,
    )
    monkeypatch.setattr(
        comfy_handler.storage,
        "public_url",
        lambda _path: "/static/h3_v2v_source.mp4",
    )
    monkeypatch.setattr(
        comfy_handler.storage,
        "absolute_url",
        lambda value: f"http://shotfilm.test/{value.lstrip('/')}",
    )

    outcome = await _run_remote_generate(
        [],
        workflow_json=_H3_V2V_WORKFLOW,
        scope="local",
        captured=captured,
        source_video_asset_id=source.id,
        reference_asset_ids=[source.id],
        extra_assets=[source],
    )

    assert outcome.status == "awaiting_poll"
    assert [
        item
        for item in captured["field_values"]["reference_uploads"]
        if item.get("kind") == "video"
    ] == [
        {
            "url": "http://shotfilm.test/static/h3_v2v_source.mp4",
            "path": "10.inputs.video",
            "filename": "shotfilm_source_video.mp4",
            "kind": "video",
        }
    ]
    assert normalized.is_file()


@pytest.mark.asyncio
async def test_h3_v2v_requires_a_source_video(monkeypatch):
    uploaded: list = []
    submitted: dict = {}
    _fake_remote_setup(monkeypatch, uploaded, submitted)

    with pytest.raises(HandlerError, match="需要先连接一个源视频"):
        await _run_remote_generate([], workflow_json=_H3_V2V_WORKFLOW)

    assert "prompt" not in submitted


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "case",
    ["missing", "other_user", "wrong_type", "deleted"],
)
async def test_h3_v2v_rejects_unusable_source_assets(monkeypatch, case):
    uploaded: list = []
    submitted: dict = {}
    _fake_remote_setup(monkeypatch, uploaded, submitted)
    assets: list[Asset] = []
    if case == "other_user":
        assets.append(_source_video_asset(user_id="user-2"))
    elif case == "wrong_type":
        assets.append(_source_video_asset(asset_type="image"))
    elif case == "deleted":
        assets.append(
            _source_video_asset(deleted_at=datetime.now(timezone.utc))
        )

    with pytest.raises(HandlerError, match="不存在或已删除"):
        await _run_remote_generate(
            [],
            workflow_json=_H3_V2V_WORKFLOW,
            source_video_asset_id="source-video",
            extra_assets=assets,
        )

    assert "prompt" not in submitted


@pytest.mark.asyncio
async def test_non_v2v_workflow_rejects_source_video(monkeypatch):
    uploaded: list = []
    submitted: dict = {}
    _fake_remote_setup(monkeypatch, uploaded, submitted)
    source = _source_video_asset()

    with pytest.raises(HandlerError, match="不能使用源视频"):
        await _run_remote_generate(
            [],
            source_video_asset_id=source.id,
            extra_assets=[source],
        )

    assert "prompt" not in submitted


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["dialogue", "silent", "singing", "fixed", "other"])
async def test_standard_canvas_video_directs_each_voice_without_touching_other_prompts(monkeypatch, mode):
    submitted = {}
    _fake_remote_setup(monkeypatch, [], submitted)
    graph = {"1": {"class_type": "CLIPTextEncode", "inputs": {"text": "template"}}}
    prompt = "车窗外灯光掠过。"
    if mode in {"dialogue", "silent"}:
        prompt += "\n林逸（内心）：她认识我？\n女孩：你坐这里吗？"
    payload = {"prompt": prompt, "characters": ["林逸", "女孩"], "scene": "火车硬座车厢", "scene_time": "深夜",
               "scene_change": True, "audio_mode": mode, "speaker": "林逸", "dialogue": "旧台词。"}
    if mode != "other":
        payload["canvas_node_id"] = "motion"
    field = {"path": "1.inputs.text"}
    if mode == "fixed":
        field["value"] = "keep fixed"
    await _run_remote_generate([], workflow_json=graph, saved_field_map={"positive_prompt": field},
                               payload_overrides=payload)
    result = submitted["prompt"]["1"]["inputs"]["text"]
    if mode in {"fixed", "other", "singing"}:
        assert result == ("keep fixed" if mode == "fixed" else prompt)
        return
    assert result.count("【本镜角色与连戏】") == 1 and "火车硬座车厢" in result and "换场" in result
    assert result.count("时段：深夜") == 1
    assert "旧台词" not in result
    if mode == "silent":
        assert "嘴唇自然闭合" in result
        assert "车窗外灯光掠过" in result and "她认识我" not in result and "你坐这里吗" not in result
    else:
        assert result.count("她认识我？") == result.count("你坐这里吗？") == 1
        assert "林逸的内心声" in result and "全员闭口" in result and "只有女孩开口" in result
        assert "只有林逸开口" not in result and "不出字幕" in result


@pytest.mark.asyncio
async def test_manual_opening_is_not_described_as_a_frame_from_the_previous_scene(monkeypatch):
    uploaded, submitted, saved = [], {}, {}
    _fake_remote_setup(monkeypatch, uploaded, submitted)
    monkeypatch.setattr(comfy_handler, "resolve_model_entry", AsyncMock(return_value=None))
    compile_prompt = AsyncMock(return_value="compiled")
    monkeypatch.setattr(comfy_handler, "compile_canvas_h3", compile_prompt)
    await _run_remote_generate(
        ["http://shotfilm/person.png"], first_frame_url="http://shotfilm/new-site.png", saved=saved,
        payload_overrides={"canvas_node_id": "shot", "canvas_manual_first_frame": True, "prompt": "换到车厢。"},
    )
    assert compile_prompt.await_args.kwargs["pictures"] == ["actual opening frame", "visual reference"]
    assert saved["picture_submission"][0]["kind"] == "first_frame"


@pytest.mark.asyncio
async def test_canvas_reorders_named_references_after_lookup_in_the_actual_h3_payload(monkeypatch):
    uploaded, submitted, saved = [], {}, {}
    _fake_remote_setup(monkeypatch, [], submitted, uploaded_video=uploaded)
    monkeypatch.setattr(comfy_handler, "_asset_bytes", AsyncMock(side_effect=lambda _, a: a.id.encode()))
    monkeypatch.setattr(comfy_handler, "resolve_model_entry", AsyncMock(return_value=None))
    assets = [Asset(id=key, user_id="user-1", type="image", title="生成结果", url=f"http://shotfilm/{key}.png")
              for key in ("lin", "su")]
    source = (
        "subject_definitions: <Subject 1> is 林一, the person shown in <Picture 1>.\n"
        "<Subject 2> is 苏晚, the person shown in <Picture 2>.\n"
        "summary: Two passengers on a train.\n"
        "retention_analysis: Preserve both identities.\n"
        "detailed_description: [Shot 1] <Subject 2> (苏晚) (S4) says: <d>[Chinese] 到了。</d>\n"
        "overall_soundscape: Train wheels.\nnon_diegetic_music: N/A"
    )
    await _run_remote_generate(
        [], reference_asset_ids=["su", "lin"], extra_assets=assets, saved=saved,
        payload_overrides={"canvas_node_id": "shot", "prompt": source, "duration": 5,
                           "speaker": "苏晚", "dialogue": "到了。", "audio_mode": "dialogue",
                           "canvas_reference_labels": {"lin": "林一", "su": "苏晚"}},
    )
    result = submitted["prompt"]["316"]["inputs"]["prompt"]
    assert [data for _, data, _ in uploaded] == [b"su", b"lin"]
    assert "<Subject 2> is 苏晚, the person shown in <Picture 1>" in result
    assert "<Subject 1> is 林一, the person shown in <Picture 2>" in result
    assert "<Subject 2> (苏晚) (S4) says: <d>[Chinese] 到了。</d>" in result
    assert result == saved["h3_execution_prompt"]


@pytest.mark.asyncio
async def test_h3_two_way_turns_bind_uploaded_pictures_and_are_idempotent(monkeypatch):
    submitted, uploaded, saved = {}, [], {}
    _fake_remote_setup(monkeypatch, [], submitted, uploaded_video=uploaded)
    monkeypatch.setattr(comfy_handler, "_asset_bytes", AsyncMock(side_effect=lambda _, a: a.id.encode()))
    monkeypatch.setattr(comfy_handler, "resolve_model_entry", AsyncMock(return_value=None))
    source = (
        "subject_definitions: <Subject 1> is 林一, the person shown in <Picture 1>.\n"
        "<Subject 2> is 苏晚, the person shown in <Picture 2>.\n"
        "summary: A farewell.\nretention_analysis: Keep the two passengers distinct.\n"
        "detailed_description: [Shot 1] <Subject 1> (林一) (S4) says: <d>[Chinese] 到了。</d> "
        "<Subject 2> (苏晚) (S2) says: <d>[Chinese] 再见。</d>\n"
        "overall_soundscape: Train wheels.\nnon_diegetic_music: N/A"
    )
    for _ in range(2):
        assets = [Asset(id=key, user_id="user-1", type="image", url=f"http://shotfilm/{key}.png")
                  for key in ("lin", "su")]
        await _run_remote_generate(
            [], reference_asset_ids=["su", "lin"], extra_assets=assets, saved=saved,
            payload_overrides={"canvas_node_id": "shot", "prompt": source, "duration": 5,
                               "dialogue": "林一：到了。\n苏晚：再见。", "audio_mode": "dialogue",
                               "characters": ["苏晚", "林一"], "canvas_reference_labels": {"lin": "林一", "su": "苏晚"}},
        )
        source = submitted["prompt"]["316"]["inputs"]["prompt"]
        assert source == saved["h3_execution_prompt"]
        assert source.count("<d>") == source.count("listeners keep their lips closed") == 2
        assert "到了。</d> Only <Picture 2> articulates" in source
        assert "再见。</d> Only <Picture 1> articulates" in source
    assert [data for _, data, _ in uploaded] == [b"su", b"lin"] * 2


@pytest.mark.asyncio
@pytest.mark.parametrize("repaired", [True, False])
async def test_canvas_checks_the_actual_speaking_picture_before_remote_video_submission(monkeypatch, repaired):
    from app.services import production_prompts

    submitted, uploaded, saved = {}, [], {}
    _fake_remote_setup(monkeypatch, [], submitted, uploaded_video=uploaded)
    monkeypatch.setattr(comfy_handler, "_asset_bytes", AsyncMock(side_effect=lambda _, a: a.id.encode()))
    monkeypatch.setattr(comfy_handler, "resolve_model_entry", AsyncMock(
        return_value=SimpleNamespace(provider_key="text", upstream_model="test-model")))
    monkeypatch.setattr(comfy_handler, "get_ark_client", lambda _: SimpleNamespace(enabled=True))
    assets = [Asset(id=key, user_id="user-1", type="image", url=f"http://shotfilm/{key}.png")
              for key in ("lin", "su")]
    wrong = (
        "subject_definitions: <Picture 1> is the first passenger. <Picture 2> is the second passenger.\n"
        "summary: A conversation on a train.\nretention_analysis: Keep both identities.\n"
        "detailed_description: [Shot 1] <Picture 1> (S4) says: <d>[Chinese] 到了。</d>\n"
        "overall_soundscape: Train wheels.\nnon_diegetic_music: N/A"
    )
    corrected = wrong.replace("<Picture 1> (S4)", "<Picture 2> (S4)")
    chat = AsyncMock(side_effect=[SimpleNamespace(text=wrong), SimpleNamespace(text=corrected if repaired else wrong)])
    monkeypatch.setattr(production_prompts, "chat", chat)
    run = _run_remote_generate(
        [], reference_asset_ids=["su", "lin"], extra_assets=assets, saved=saved,
        payload_overrides={"canvas_node_id": "shot", "prompt": "林一：到了。", "duration": 5,
                           "characters": ["林一", "苏晚"], "audio_mode": "dialogue",
                           "canvas_reference_labels": {"lin": "林一", "su": "苏晚"}},
    )
    if repaired:
        await run
        assert submitted["prompt"]["316"]["inputs"]["prompt"] == corrected == saved["h3_execution_prompt"]
        assert [data for _, data, _ in uploaded] == [b"su", b"lin"]
    else:
        with pytest.raises(comfy_handler.HandlerError, match="林一.*<Picture 2>"):
            await run
        assert not uploaded and not submitted
    assert chat.await_count == 2


@pytest.mark.asyncio
async def test_canvas_h3_checks_named_references_before_uploading_or_compiling(monkeypatch):
    uploaded, submitted = [], {}
    _fake_remote_setup(monkeypatch, uploaded, submitted)
    with pytest.raises(comfy_handler.HandlerError, match='参考图.*林一'):
        await _run_remote_generate(
            [], reference_asset_ids=['deleted'],
            payload_overrides={'canvas_node_id': 'video-1', 'prompt': '两人走进车厢。',
                               'canvas_reference_labels': {'deleted': '林一'}},
        )
    assert not uploaded and not submitted


@pytest.mark.asyncio
@pytest.mark.parametrize("heading", ["", "场景：高速公路\n时段：深夜\n"])
async def test_canvas_h3_submits_six_sections_for_the_selected_reference_workflow(monkeypatch, heading):
    from app.services import production_prompts

    uploaded, submitted, saved = [], {}, {}
    _fake_remote_setup(monkeypatch, uploaded, submitted)
    source = "△ 林铮按下刹车。\n林铮：等等，别动！"
    english = (
        "subject_definitions: <Picture 1> is the driver reference.\n"
        "summary: [reference generation] A five-second braking shot.\n"
        "retention_analysis: <Picture 1>: fully_preserved - identity.\n"
        "detailed_description: [Shot 1] The driver brakes. (S1) says <d>[Chinese] 等等，别动！</d>\n"
        "overall_soundscape: Brakes squeak.\n"
        "non_diegetic_music: N/A"
    )

    async def resolve(*args, **kwargs):
        assert kwargs["scene"] == "text_generation"
        return SimpleNamespace(provider_key="text", upstream_model="text-model")

    async def chat(client, *, messages, **kwargs):
        card = messages[-1]["content"]
        assert source in card and card.count("高速公路") == card.count("深夜") == 1
        assert card.count("等等，别动！") == 1
        assert "<Picture 1>: visual reference" in messages[0]["content"]
        assert "5 seconds" in messages[0]["content"]
        return SimpleNamespace(text=english)

    monkeypatch.setattr(comfy_handler, "resolve_model_entry", resolve)
    monkeypatch.setattr(comfy_handler, "get_ark_client", lambda _key: SimpleNamespace(enabled=True))
    monkeypatch.setattr(production_prompts, "chat", chat)
    await _run_remote_generate(
        ["http://shotfilm/driver.png"],
        payload_overrides={"canvas_node_id": "video-1", "prompt": heading + source, "duration": 5,
                           "scene": "高速公路", "scene_time": "深夜"},
        saved=saved,
    )
    assert submitted["prompt"]["316"]["inputs"]["prompt"] == english
    assert saved["h3_execution_prompt"] == english
    assert [url for url, _ in uploaded] == ["http://shotfilm/driver.png"]


@pytest.mark.asyncio
async def test_zero_reference_images_submits_without_any_sample(monkeypatch):
    uploaded: list = []
    submitted: dict = {}
    _fake_remote_setup(monkeypatch, uploaded, submitted)

    outcome = await _run_remote_generate([])

    assert outcome.status == "awaiting_poll"
    assert uploaded == []
    prompt = submitted["prompt"]
    assert _slots(prompt) == []
    # 示例图的 LoadImage 没有接进任何槽位，不会被引用
    assert prompt["295"]["inputs"]["image"] == "sample-1.png"
    assert prompt["308"]["inputs"]["image"] == "sample-2.png"


@pytest.mark.asyncio
async def test_reference_audio_uploads_and_links_to_h3_audio_slot(monkeypatch):
    uploaded: list = []
    uploaded_audio: list = []
    submitted: dict = {}
    _fake_remote_setup(monkeypatch, uploaded, submitted, uploaded_audio)

    outcome = await _run_remote_generate(
        [],
        audio_urls=["http://shotfilm/voice.mp3"],
        workflow_json=_AUDIO_WORKFLOW,
    )

    assert outcome.status == "awaiting_poll"
    prompt = submitted["prompt"]
    slot = prompt["316"]["inputs"]["ref_audios.ref_audio_0"]
    assert prompt[slot[0]]["inputs"]["audio"] == "uploaded/shotfilm_audio_1.mp3"
    assert uploaded_audio == [
        ("http://shotfilm/voice.mp3", "shotfilm_audio_1.mp3")
    ]


@pytest.mark.asyncio
async def test_shared_voice_sample_keeps_separate_speaker_ordinals(monkeypatch):
    uploaded, uploaded_audio, submitted = [], [], {}
    _fake_remote_setup(monkeypatch, uploaded, submitted, uploaded_audio)
    outcome = await _run_remote_generate(
        [], audio_urls=["http://shotfilm/same.mp3", "http://shotfilm/same.mp3", "http://shotfilm/third.mp3"],
        workflow_json=_AUDIO_WORKFLOW,
    )
    assert outcome.status == "awaiting_poll"
    prompt = submitted["prompt"]
    for index in range(3):
        node = prompt["316"]["inputs"][f"ref_audios.ref_audio_{index}"][0]
        assert prompt[node]["inputs"]["audio"] == f"uploaded/shotfilm_audio_{index + 1}.mp3"
    assert len(uploaded_audio) == 3


@pytest.mark.asyncio
async def test_desktop_job_includes_audio_upload_with_its_slot(monkeypatch):
    uploaded: list = []
    submitted: dict = {}
    captured: dict = {}
    _fake_remote_setup(
        monkeypatch,
        uploaded,
        submitted,
        scope="local",
    )

    outcome = await _run_remote_generate(
        [],
        audio_urls=["http://shotfilm/voice.mp3"],
        workflow_json=_AUDIO_WORKFLOW,
        scope="local",
        captured=captured,
    )

    assert outcome.status == "awaiting_poll"
    audio_uploads = [
        item
        for item in captured["field_values"]["reference_uploads"]
        if item.get("kind") == "audio"
    ]
    assert audio_uploads == [
        {
            "url": "http://shotfilm/voice.mp3",
            "path": "500.inputs.audio",
            "filename": "shotfilm_audio_1.mp3",
            "kind": "audio",
        }
    ]
    assert "ref_audios.ref_audio_0" in captured["prompt_json"]["316"]["inputs"]


@pytest.mark.asyncio
async def test_audio_reference_is_not_silently_ignored_by_other_workflows(
    monkeypatch,
):
    uploaded: list = []
    submitted: dict = {}
    _fake_remote_setup(monkeypatch, uploaded, submitted)
    plain_video = {
        "1": {"class_type": "SomeVideoNode", "inputs": {"prompt": "old"}},
        "2": {"class_type": "SaveVideo", "inputs": {"video": ["1", 0]}},
    }

    with pytest.raises(HandlerError, match="没有 H3 参考音频输入"):
        await _run_remote_generate(
            [],
            audio_urls=["http://shotfilm/voice.mp3"],
            workflow_json=plain_video,
        )
    assert "prompt" not in submitted


@pytest.mark.asyncio
async def test_three_reference_images_map_to_picture_1_to_3(monkeypatch):
    uploaded: list = []
    submitted: dict = {}
    _fake_remote_setup(monkeypatch, uploaded, submitted)

    outcome = await _run_remote_generate(
        [
            "http://shotfilm/ref-1.png",
            "http://shotfilm/ref-2.png",
            "http://shotfilm/ref-3.png",
        ]
    )

    assert outcome.status == "awaiting_poll"
    prompt = submitted["prompt"]
    slots = {
        key: value
        for key, value in prompt["316"]["inputs"].items()
        if str(key).startswith("ref_images.")
    }
    assert list(slots.keys()) == [
        "ref_images.ref_image_0",
        "ref_images.ref_image_1",
        "ref_images.ref_image_2",
    ]
    # ref_image_0 -> <Picture 1>，顺序就是图片编号顺序
    first = prompt[slots["ref_images.ref_image_0"][0]]["inputs"]["image"]
    second = prompt[slots["ref_images.ref_image_1"][0]]["inputs"]["image"]
    third = prompt[slots["ref_images.ref_image_2"][0]]["inputs"]["image"]
    assert [first, second, third] == [
        "uploaded/shotfilm_ref_1.png",
        "uploaded/shotfilm_ref_2.png",
        "uploaded/shotfilm_ref_3.png",
    ]


@pytest.mark.asyncio
async def test_picture_submission_keeps_asset_and_source_order(
    monkeypatch, tmp_path,
):
    uploaded: list = []
    submitted: dict = {}
    saved: dict = {}
    _fake_remote_setup(monkeypatch, uploaded, submitted)
    shen_li = tmp_path / "shen-li-sheet.png"
    courtyard = tmp_path / "rainy-courtyard.png"
    shen_li.write_bytes(b"shen-li")
    courtyard.write_bytes(b"courtyard")
    monkeypatch.setattr(
        comfy_handler.storage,
        "local_path",
        lambda url: Path(url) if Path(url).is_file() else None,
    )
    assets = [
        Asset(
            id="asset-shen-li",
            user_id="user-1",
            type="image",
            url=str(shen_li),
            cdn_url="",
            title="沈离",
        ),
        Asset(
            id="asset-courtyard",
            user_id="user-1",
            type="image",
            url=str(courtyard),
            cdn_url="",
            title="雨夜庭院",
        ),
    ]

    outcome = await _run_remote_generate(
        [
            str(shen_li),
            str(courtyard),
        ],
        reference_asset_ids=[asset.id for asset in assets],
        extra_assets=assets,
        saved=saved,
    )

    assert outcome.status == "awaiting_poll"
    pictures = saved["picture_submission"]
    assert [
        (
            item["picture"],
            item["asset_id"],
            item["reference_name"],
            item["source_file_name"],
        )
        for item in pictures
    ] == [
        (1, "asset-shen-li", "沈离", "shen-li-sheet.png"),
        (2, "asset-courtyard", "雨夜庭院", "rainy-courtyard.png"),
    ]
    assert [item["file_name"] for item in pictures] == [
        "shen-li-sheet.png",
        "rainy-courtyard.png",
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize("scope", ["remote", "desktop"])
async def test_canvas_rejects_unsupported_last_frame_before_prompt_or_upload(monkeypatch, scope):
    uploaded, submitted = [], {}
    _fake_remote_setup(monkeypatch, uploaded, submitted, scope=scope)
    compile_prompt = AsyncMock(return_value="compiled")
    monkeypatch.setattr(comfy_handler, "resolve_model_entry", AsyncMock(return_value=None))
    monkeypatch.setattr(comfy_handler, "compile_canvas_h3", compile_prompt)

    with pytest.raises(HandlerError, match="尾帧.*移除.*工作流"):
        await _run_remote_generate(
            [],
            first_frame_url="http://shotfilm/start.png",
            payload_overrides={"canvas_node_id": "video-1", "last_frame_url": "http://shotfilm/end.png"},
        )

    compile_prompt.assert_not_awaited()
    assert not uploaded and not submitted


@pytest.mark.asyncio
async def test_first_frame_without_workflow_slot_becomes_picture_1(monkeypatch):
    uploaded: list = []
    submitted: dict = {}
    _fake_remote_setup(monkeypatch, uploaded, submitted)

    outcome = await _run_remote_generate(
        ["http://shotfilm/character.png"],
        saved_field_map={"character_reference_mode": "sheet"},
        first_frame_url="http://shotfilm/previous-last-frame.jpg",
    )

    assert outcome.status == "awaiting_poll"
    assert uploaded == [
        ("http://shotfilm/previous-last-frame.jpg", "shotfilm_ref_1.png"),
        ("http://shotfilm/character.png", "shotfilm_ref_2.png"),
    ]
    prompt = submitted["prompt"]
    prompt_text = prompt["316"]["inputs"]["prompt"]
    assert "<Picture 1> is the continuity frame" in prompt_text
    assert "referenced subjects start from <Picture 2>" in prompt_text
    assert "<Picture 1> 是 <Subject 1>" not in prompt_text


@pytest.mark.asyncio
@pytest.mark.parametrize("scope", ["remote", "local"])
async def test_continuity_picture_precedes_asset_references(monkeypatch, tmp_path, scope):
    uploaded: list = []
    submitted: dict = {}
    saved: dict = {}
    captured: dict = {}
    _fake_remote_setup(monkeypatch, uploaded, submitted, scope=scope)
    image = tmp_path / "character.png"
    image.write_bytes(b"character")
    monkeypatch.setattr(
        comfy_handler.storage, "local_path",
        lambda url: image if url == str(image) else None,
    )
    asset = Asset(
        id="character", user_id="user-1", type="image",
        url=str(image), title="沈离",
    )
    tail = "http://shotfilm/previous-tail.png"
    outcome = await _run_remote_generate(
        [str(image), tail],
        first_frame_url=tail,
        reference_asset_ids=[asset.id],
        extra_assets=[asset],
        scope=scope,
        captured=captured,
        saved=saved,
    )

    assert outcome.status == "awaiting_poll"
    if scope == "local":
        uploads = captured["field_values"]["reference_uploads"]
        assert [item["filename"] for item in uploads] == ["shotfilm_ref_1.png", "character.png"]
        assert uploads[0]["url"] == tail
    else:
        pictures = saved["picture_submission"]
        assert [(item["picture"], item["kind"], item.get("asset_id")) for item in pictures] == [
            (1, "continuity_frame", None),
            (2, "reference", asset.id),
        ]
        assert [item["uploaded_path"] for item in pictures] == [
            "uploaded/shotfilm_ref_1.png", "uploaded/character.png",
        ]


@pytest.mark.asyncio
async def test_missing_reference_upload_still_fails_loudly(monkeypatch):
    uploaded: list = []
    submitted: dict = {}
    _fake_remote_setup(monkeypatch, uploaded, submitted)

    async def fail_upload(*_args, **_kwargs):
        raise HandlerError("boom")

    monkeypatch.setattr(comfy_handler, "_upload_remote_image_url", fail_upload)

    with pytest.raises(Exception, match="boom"):
        await _run_remote_generate(["http://shotfilm/ref-1.png"])


@pytest.mark.asyncio
async def test_saved_field_map_does_not_strand_new_slots(monkeypatch):
    """工作流保存过 2 个槽位的映射，这次传 3 张：第 3 个槽位不能留空。

    留空时 ComfyUI 会把 input 目录本身当素材解码，报出看不懂的
    Permission denied，所以这里必须保证每个槽位都写上了真实文件名。
    """

    uploaded: list = []
    submitted: dict = {}
    _fake_remote_setup(monkeypatch, uploaded, submitted)

    saved = {
        "reference_images": {"paths": ["308.inputs.image", "295.inputs.image"]},
        "reference_image": {"path": "308.inputs.image"},
    }
    outcome = await _run_remote_generate(
        [
            "http://shotfilm/ref-1.png",
            "http://shotfilm/ref-2.png",
            "http://shotfilm/ref-3.png",
        ],
        saved_field_map=saved,
    )

    assert outcome.status == "awaiting_poll"
    prompt = submitted["prompt"]
    assert len(_slots(prompt)) == 3
    # 三个槽位按顺序拿到三张图，一个都不能是空字符串
    values = [
        prompt[prompt["316"]["inputs"][key][0]]["inputs"]["image"]
        for key in _slots(prompt)
    ]
    assert values == [
        "uploaded/shotfilm_ref_1.png",
        "uploaded/shotfilm_ref_2.png",
        "uploaded/shotfilm_ref_3.png",
    ]
    assert all(value.strip() for value in values)


def test_empty_slot_is_rejected_before_submitting():
    prompt = {
        "308": {"class_type": "LoadImage", "inputs": {"image": "ref_1.png"}},
        "295": {"class_type": "LoadImage", "inputs": {"image": "ref_2.png"}},
        "317": {"class_type": "LoadImage", "inputs": {"image": ""}},
    }

    with pytest.raises(HandlerError, match="第 3 张参考图"):
        comfy_handler._require_slots_written(
            prompt, ["308.inputs.image", "295.inputs.image", "317.inputs.image"]
        )

    prompt["317"]["inputs"]["image"] = "ref_3.png"
    comfy_handler._require_slots_written(
        prompt, ["308.inputs.image", "295.inputs.image", "317.inputs.image"]
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("count", [0, 1, 2, 3])
async def test_saved_field_map_follows_every_slot_count(monkeypatch, count):
    """保存过 2 个槽位映射的工作流，换任何张数都要跟着变，不能漏槽位。"""

    uploaded: list = []
    submitted: dict = {}
    _fake_remote_setup(monkeypatch, uploaded, submitted)

    saved = {
        "reference_images": {"paths": ["308.inputs.image", "295.inputs.image"]},
        "reference_image": {"path": "308.inputs.image"},
    }
    urls = [f"http://shotfilm/ref-{index + 1}.png" for index in range(count)]
    outcome = await _run_remote_generate(urls, saved_field_map=saved)

    assert outcome.status == "awaiting_poll"
    prompt = submitted["prompt"]
    assert len(_slots(prompt)) == count
    values = [
        prompt[prompt["316"]["inputs"][key][0]]["inputs"]["image"]
        for key in _slots(prompt)
    ]
    assert values == [f"uploaded/shotfilm_ref_{index + 1}.png" for index in range(count)]


# ---- U24（T8 条件节点）首尾帧动态注入 + task_type ----

def _u24_like_workflow() -> dict:
    conditioning = {
        "prompt": ["28", 0],
        "length": ["30", 1],
        "task_type": "Ref2VA — 参考生音视频",
        "ref_images.ref_image_0": ["66", 0],
        "ref_images.ref_image_1": ["65", 0],
        "ref_images.ref_image_2": ["58", 0],
        "ref_images.ref_image_3": ["59", 0],
    }
    return {
        "27": {"class_type": "PrimitiveFloat", "inputs": {"value": 15}, "_meta": {"title": "Float (duration)"}},
        "28": {"class_type": "CR Prompt Text", "inputs": {"prompt": "old"}},
        "30": {"class_type": "ComfyMathExpression", "inputs": {"expression": "a", "values.a": ["27", 0]}},
        "58": {"class_type": "LoadImage", "inputs": {"image": "s3.jpg"}},
        "59": {"class_type": "LoadImage", "inputs": {"image": "s4.png"}},
        "65": {"class_type": "LoadImage", "inputs": {"image": "s2.jpg"}},
        "66": {"class_type": "LoadImage", "inputs": {"image": "s1.jpg"}},
        "95": {"class_type": "MiniMaxH3AudioConditioningT8", "inputs": dict(conditioning)},
        "96": {"class_type": "MiniMaxH3AudioConditioningT8", "inputs": dict(conditioning)},
        "106": {"class_type": "VHS_VideoCombine", "inputs": {"images": ["95", 0], "filename_prefix": "comfyui"}},
    }


def test_u24_frames_are_dynamic_without_native_first_frame_key():
    workflow = _u24_like_workflow()
    fields = comfy_service.detect_fields(workflow)

    # 不能出现 first_frame 键：那代表「原生首帧工作流」，会清空多参考图
    assert "first_frame" not in fields and "last_frame" not in fields
    assert fields["frame_slots"]["dynamic"] is True
    assert comfy_service.reference_slot_capacity(workflow, fallback=4) == 9
    assert comfy_service.audio_reference_slot_capacity(workflow) == 3


def test_frame_slots_link_both_t8_nodes_or_are_removed():
    out, first, last = comfy_service.rebuild_frame_slots(
        _u24_like_workflow(), first=True, last=True
    )
    assert out["95"]["inputs"]["first_frame"] == out["96"]["inputs"]["first_frame"] == [first.split(".")[0], 0]
    assert out["95"]["inputs"]["last_frame"] == out["96"]["inputs"]["last_frame"] == [last.split(".")[0], 0]
    assert out[first.split(".")[0]]["class_type"] == "LoadImage"
    assert comfy_service.detect_fields(out)["first_frame"]["path"] == first

    out, first, last = comfy_service.rebuild_frame_slots(
        _u24_like_workflow(), first=False, last=False
    )
    assert first is None and last is None
    assert "first_frame" not in out["95"]["inputs"] and "last_frame" not in out["96"]["inputs"]


@pytest.mark.parametrize(
    ("refs", "first", "last", "mode"),
    [
        (0, False, False, "T2VA"),
        (3, False, False, "Ref2VA"),
        (0, True, False, "I2VA"),
        (0, True, True, "FL2VA"),
        (0, False, True, "L2VA"),
        (9, True, False, "Hybrid"),
        (1, False, True, "Hybrid"),
        (5, True, True, "Hybrid"),
    ],
)
def test_h3_task_type_follows_actual_inputs(refs, first, last, mode):
    assert comfy_service.h3_task_type(refs, first=first, last=last) == mode


def test_task_type_auto_and_native_frame_workflows_are_untouched():
    auto = {"1": {"class_type": "MiniMaxH3AudioConditioningT8", "inputs": {"task_type": "auto"}}}
    assert comfy_service.set_h3_task_type(auto, "Hybrid")["1"]["inputs"]["task_type"] == "auto"

    native = {
        "1": {"class_type": "LoadImage", "inputs": {"image": "first.png"}},
        "2": {"class_type": "MiniMaxH3AudioConditioningT8", "inputs": {"first_frame": ["1", 0]}},
    }
    assert comfy_service.h3_dynamic_frame_slots(native) is False
    assert comfy_service.detect_fields(native)["first_frame"]["path"] == "1.inputs.image"
    assert comfy_service.rebuild_frame_slots(native, first=False, last=False)[0]["2"]["inputs"]["first_frame"] == ["1", 0]


@pytest.mark.asyncio
async def test_canvas_u24_frame_pair_reaches_both_t8_nodes_without_picture_slots(monkeypatch):
    uploaded, submitted = [], {}
    _fake_remote_setup(monkeypatch, uploaded, submitted)
    compile_prompt = AsyncMock(return_value="compiled")
    monkeypatch.setattr(comfy_handler, "resolve_model_entry", AsyncMock(return_value=None))
    monkeypatch.setattr(comfy_handler, "compile_canvas_h3", compile_prompt)

    await _run_remote_generate(
        [],
        first_frame_url="http://shotfilm/start.png",
        workflow_json=_u24_like_workflow(),
        payload_overrides={"canvas_node_id": "video-1", "last_frame_url": "http://shotfilm/end.png"},
    )

    assert compile_prompt.await_args.kwargs["first_frame"]
    assert compile_prompt.await_args.kwargs["last_frame"]
    assert compile_prompt.await_args.kwargs["pictures"] == []
    assert uploaded == [
        ("http://shotfilm/start.png", "shotfilm_first_frame.png"),
        ("http://shotfilm/end.png", "shotfilm_last_frame.png"),
    ]
    prompt = submitted["prompt"]
    for node in ("95", "96"):
        inputs = prompt[node]["inputs"]
        assert inputs["task_type"] == "FL2VA"
        assert not any(key.startswith("ref_images") for key in inputs)
        for role in ("first_frame", "last_frame"):
            assert prompt[inputs[role][0]]["inputs"]["image"] == f"uploaded/shotfilm_{role}.png"


@pytest.mark.asyncio
async def test_u24_hybrid_submits_refs_frames_and_audio_to_both_conditioning_nodes(monkeypatch):
    uploaded, uploaded_audio, submitted, saved = [], [], {}, {}
    _fake_remote_setup(monkeypatch, uploaded, submitted, uploaded_audio)

    outcome = await _run_remote_generate(
        ["http://shotfilm/a.png", "http://shotfilm/b.png"],
        first_frame_url="http://shotfilm/prev-tail.png",
        audio_urls=["http://shotfilm/v1.mp3", "http://shotfilm/v2.mp3"],
        workflow_json=_u24_like_workflow(),
        payload_overrides={"last_frame_url": "http://shotfilm/next-head.png", "duration": 8},
        saved=saved,
    )

    assert outcome.status == "awaiting_poll"
    prompt = submitted["prompt"]
    low, high = prompt["95"]["inputs"], prompt["96"]["inputs"]
    for prefix in ("ref_images.", "ref_audios."):
        assert {k: v for k, v in low.items() if k.startswith(prefix)} == {
            k: v for k, v in high.items() if k.startswith(prefix)
        }
    assert [k for k in low if k.startswith("ref_images.")] == ["ref_images.ref_image_0", "ref_images.ref_image_1"]
    assert [prompt[low[f"ref_images.ref_image_{i}"][0]]["inputs"]["image"] for i in range(2)] == [
        "uploaded/shotfilm_ref_1.png",
        "uploaded/shotfilm_ref_2.png",
    ]
    assert [prompt[low[f"ref_audios.ref_audio_{i}"][0]]["inputs"]["audio"] for i in range(2)] == [
        "uploaded/shotfilm_audio_1.mp3",
        "uploaded/shotfilm_audio_2.mp3",
    ]
    assert low["first_frame"] == high["first_frame"]
    assert low["last_frame"] == high["last_frame"]
    assert prompt[low["first_frame"][0]]["inputs"]["image"] == "uploaded/shotfilm_first_frame.png"
    assert prompt[low["last_frame"][0]]["inputs"]["image"] == "uploaded/shotfilm_last_frame.png"
    assert low["task_type"] == high["task_type"] == "Hybrid"
    assert prompt["27"]["inputs"]["value"] == 8
    # 接戏帧不再作为 <Picture 1> 上传
    assert "http://shotfilm/prev-tail.png" not in [
        url for url, name in uploaded if name.startswith("shotfilm_ref_")
    ]
    assert saved["h3_task_type"] == "Hybrid"


@pytest.mark.asyncio
async def test_u24_without_images_or_frames_runs_t2va(monkeypatch):
    uploaded, submitted = [], {}
    _fake_remote_setup(monkeypatch, uploaded, submitted)

    await _run_remote_generate([], workflow_json=_u24_like_workflow())

    low, high = submitted["prompt"]["95"]["inputs"], submitted["prompt"]["96"]["inputs"]
    assert low["task_type"] == high["task_type"] == "T2VA"
    assert not [k for k in low if k.startswith("ref_images.")]
    assert "first_frame" not in low and "last_frame" not in high
    assert uploaded == []


def test_comic_u24_reference_limit_and_first_last_mode():
    from app.services.tasks.handlers.comic import (
        ComicRenderEpisode,
        _clip_first_frame_mode,
        _clip_wants_last_frame,
    )

    workflow = SimpleNamespace(
        workflow_json=_u24_like_workflow(),
        field_map={"reference_images": {"paths": ["66.inputs.image", "65.inputs.image", "58.inputs.image", "59.inputs.image"]}},
    )
    assert ComicRenderEpisode._comfy_reference_limit(workflow) == 9

    members = [SimpleNamespace(first_frame_origin="first_last", first_frame_url=None)]
    assert _clip_first_frame_mode(members) == "auto"
    assert _clip_wants_last_frame(members) is True
    assert _clip_wants_last_frame([SimpleNamespace(first_frame_origin="auto")]) is False
