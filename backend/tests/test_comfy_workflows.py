from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.api.comfyui import delete_workflow
from app.models import (
    Asset,
    ComfyWorkflow,
    Project,
    ProjectAsset,
    ProjectClip,
    ProjectEpisode,
    ProjectFragment,
    TaskRun,
)
from app.models.base import Base
from app.services import comfyui as comfy_service
from app.services.tasks.context import HandlerError, TaskContext, TaskOutcome
from app.services.tasks.handlers import comic as comic_handler
from app.services.tasks.handlers import comfyui as comfy_handler
from app.services.tasks.handlers.comic import (
    ComicExtractAssets,
    ComicRenderEpisode,
)
from app.services.tasks.handlers.comfyui import ComfyGenerate


class _FakeResponse:
    def __init__(self, data):
        self._data = data

    def raise_for_status(self):
        return None

    def json(self):
        return self._data


class _FakeClient:
    def __init__(self, data):
        self._data = data
        self.requested_urls = []

    async def __aenter__(self):
        return self

    async def __aexit__(self, exc_type, exc, traceback):
        return None

    async def get(self, url):
        self.requested_urls.append(url)
        return _FakeResponse(self._data)


class _RouteClient:
    def __init__(self, routes):
        self.routes = routes
        self.requested_urls = []

    async def __aenter__(self):
        return self

    async def __aexit__(self, exc_type, exc, traceback):
        return None

    async def get(self, url):
        self.requested_urls.append(url)
        for suffix, data in self.routes.items():
            if suffix in url:
                return _FakeResponse(data)
        raise AssertionError(f"unexpected URL: {url}")


def _ui_object_info():
    return {
        "TextNode": {
            "input": {
                "required": {
                    "text": ["STRING", {}],
                    "seed": ["INT", {"default": 0, "control_after_generate": True}],
                    "steps": ["INT", {"default": 20}],
                    "values": [
                        "COMFY_AUTOGROW_V3",
                        {"template": {"min": 1}},
                    ],
                }
            },
            "input_order": {"required": ["text", "seed", "steps", "values"]},
            "output": ["IMAGE"],
            "output_node": False,
        },
        "SaveNode": {
            "input": {"required": {"images": ["IMAGE", {}]}},
            "input_order": {"required": ["images"]},
            "output": ["IMAGE"],
            "output_node": True,
        },
    }


def _ui_workflow_with_primitive_and_reroute():
    return {
        "nodes": [
            {
                "id": 1,
                "type": "PrimitiveNode",
                "mode": 0,
                "widgets_values": ["hello"],
                "outputs": [{"name": "STRING", "type": "STRING"}],
            },
            {
                "id": 2,
                "type": "Reroute",
                "mode": 0,
                "inputs": [{"name": "", "type": "STRING", "link": 1}],
                "outputs": [{"name": "", "type": "STRING"}],
            },
            {
                "id": 3,
                "type": "TextNode",
                "mode": 0,
                "inputs": [
                    {"name": "text", "type": "STRING", "link": 2},
                    {"name": "values.a", "type": "STRING", "link": 4},
                ],
                "widgets_values": ["stale text", 42, "randomize", 20],
                "outputs": [{"name": "IMAGE", "type": "IMAGE"}],
            },
            {
                "id": 4,
                "type": "SaveNode",
                "mode": 0,
                "inputs": [{"name": "images", "type": "IMAGE", "link": 3}],
                "outputs": [],
            },
        ],
        "links": [
            [1, 1, 0, 2, 0, "STRING"],
            [2, 2, 0, 3, 0, "STRING"],
            [3, 3, 0, 4, 0, "IMAGE"],
            [4, 1, 0, 3, 1, "STRING"],
        ],
    }


@pytest.mark.asyncio
async def test_saved_workflow_metadata_distinguishes_ui_and_api():
    ui_raw = _ui_workflow_with_primitive_and_reroute()
    ui_client = _FakeClient(ui_raw)
    ui = await comfy_service._saved_workflow_meta(
        ui_client,
        "http://comfy",
        "workflows/人物.json",
        _ui_object_info(),
    )
    assert ui["format"] == "ui"
    assert ui["name"] == "人物"
    assert ui["importable"] is True
    assert ui["output_type"] == "image"

    api_raw = {
        "1": {"class_type": "LoadImage", "inputs": {"image": "first.png"}},
        "2": {"class_type": "SaveImage", "inputs": {"images": ["1", 0]}},
    }
    api_client = _FakeClient(api_raw)
    api = await comfy_service._saved_workflow_meta(
        api_client, "http://comfy", "workflows/首帧.json"
    )
    assert api["format"] == "api"
    assert api["output_type"] == "image"
    assert api["importable"] is True


@pytest.mark.asyncio
async def test_fetch_saved_workflow_converts_ui_format(monkeypatch):
    async_client = _RouteClient(
        {
            "/object_info": _ui_object_info(),
            "/api/userdata/": _ui_workflow_with_primitive_and_reroute(),
        }
    )
    monkeypatch.setattr(
        comfy_service.httpx,
        "AsyncClient",
        lambda *args, **kwargs: async_client,
    )

    workflow, output_type = await comfy_service.fetch_saved_workflow(
        "http://comfy", "workflows/人物.json"
    )

    assert output_type == "image"
    assert workflow["3"]["inputs"] == {
        "text": "hello",
        "seed": 42,
        "steps": 20,
        "values.a": "hello",
    }
    assert workflow["4"]["inputs"]["images"] == ["3", 0]


def test_convert_ui_workflow_rejects_subgraphs():
    raw = _ui_workflow_with_primitive_and_reroute()
    raw["definitions"] = {
        "subgraphs": [{"id": "nested-workflow", "name": "子图"}]
    }

    with pytest.raises(ValueError, match="包含子图"):
        comfy_service.convert_ui_workflow(raw, _ui_object_info())


@pytest.mark.asyncio
async def test_comfy_workflow_id_falls_back_to_project_config():
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    async with engine.begin() as connection:
        await connection.run_sync(Base.metadata.create_all)
    session_factory = async_sessionmaker(engine, expire_on_commit=False)

    async with session_factory() as session:
        project = Project(
            id="project-1",
            user_id="user-1",
            title="测试项目",
            config_json={"image_model": "__comfy_workflow__:workflow-1"},
        )
        task = TaskRun(
            id="task-1",
            user_id="user-1",
            domain="comic",
            task_type="extract_assets",
            status="running",
            payload={"project_id": project.id},
        )
        session.add_all([project, task])
        await session.commit()

        workflow_id = await ComicExtractAssets._comfy_workflow_id(
            TaskContext(
                session=session,
                task=task,
                user=SimpleNamespace(id="user-1"),
            )
        )

        assert workflow_id == "workflow-1"

    await engine.dispose()


@pytest.mark.asyncio
async def test_render_episode_prefers_selected_comfy_video_workflow():
    task = TaskRun(
        id="task-1",
        user_id="user-1",
        domain="comic",
        task_type="render_episode",
        status="running",
        payload={
            "episode_id": "episode-1",
            "models": {"video_generation": "__comfy_workflow__:workflow-1"},
        },
    )
    project = SimpleNamespace(
        id="project-1",
        config_json={"video_model": "__comfy_workflow__:old-workflow"},
    )

    workflow_id = await ComicRenderEpisode._comfy_workflow_id(
        TaskContext(
            session=None,
            task=task,
            user=SimpleNamespace(id="user-1"),
        ),
        project,
    )

    assert workflow_id == "workflow-1"


def test_reference_slots_follow_comfy_image_order():
    workflow = {
        "295": {"class_type": "LoadImage", "inputs": {"image": "sample-1.png"}},
        "308": {"class_type": "LoadImage", "inputs": {"image": "sample-2.png"}},
        "316": {
            "class_type": "MiniMaxH3ReferenceToVideo",
            "inputs": {
                "ref_images": {
                    "ref_image_0": ["308", 0],
                    "ref_image_1": ["295", 0],
                }
            },
        },
    }
    saved = {
        "reference_images": {
            "paths": ["295.inputs.image", "308.inputs.image"],
        }
    }

    merged = comfy_handler._merged_field_map(workflow, saved)

    assert comfy_handler._reference_paths(merged) == [
        "308.inputs.image",
        "295.inputs.image",
    ]


def test_missing_workflow_references_are_rejected_instead_of_using_samples():
    with pytest.raises(HandlerError, match="避免误用工作流里的示例图"):
        comfy_handler._require_reference_uploads(
            ["1.inputs.image", "2.inputs.image"],
            1,
        )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("character_reference_mode", "expected_crop", "prev_frame_url", "transition"),
    [
        (None, True, None, "continue"),
        ("sheet", False, None, "continue"),
        # 无独立首帧槽的多参工作流：接戏帧占 Picture 1，
        # 角色参考同时改用单人裁图，避免四视图被拆成多个克隆人。
        ("sheet", True, "http://shotfilm/previous-last-frame.jpg", "continue"),
        ("sheet", False, "http://shotfilm/previous-last-frame.jpg", "cut"),
    ],
)
async def test_render_episode_queues_comfy_child_without_calling_agnes(
    monkeypatch,
    character_reference_mode,
    expected_crop,
    prev_frame_url,
    transition,
    h3=False,
    same_scene=True,
):
    episode = SimpleNamespace(id="episode-1", project_id="project-1")
    clip = SimpleNamespace(
        id="clip-1",
        episode_id=episode.id,
        index=1,
        status="pending",
        video_status="pending",
        video_url=None,
        last_frame_url=None,
        version=1,
        duration_sec=5,
        shots=[{
            "scene_name": "公堂", "shot_size": "中景",
            "character_states": [{"character_name": "沈砚"}],
            "transition_type": transition,
        }],
        referenced_asset_ids=[],
        base_settings=None,
        prompt=None,
    )
    fragment = SimpleNamespace(
        id="fragment-1",
        episode_id=episode.id,
        clip_id=clip.id,
        index=1,
        video_url=None,
        status="framed",
        attempts=0,
        task_id=None,
        first_frame_url=None,
        first_frame_origin="auto",
        ref_image_urls=[],
        duration_sec=5,
        body="人物走入画面。",
        frame_prompt=None,
        video_prompt="人物走入画面。",
        prompt=None,
    )
    project = SimpleNamespace(
        id="project-1",
        config_json={"video_model": "__comfy_workflow__:workflow-1"},
    )
    workflow = SimpleNamespace(
        id="workflow-1",
        user_id="user-1",
        output_type="video",
        workflow_json=({"h3": {"class_type": "MiniMaxH3ReferenceToVideo", "inputs": {}}} if h3 else {}),
        field_map={
            "reference_images": {
                "paths": ["1.inputs.image", "2.inputs.image"],
            },
            **(
                {"character_reference_mode": character_reference_mode}
                if character_reference_mode
                else {}
            ),
        },
    )
    task = TaskRun(
        id="task-1",
        user_id="user-1",
        domain="comic",
        task_type="render_episode",
        status="running",
        payload={"episode_id": episode.id, "render_parent_id": "episode-parent"},
    )

    class _Result:
        def __init__(self, rows):
            self.rows = rows

        def scalars(self):
            return self

        def all(self):
            return self.rows

    class _Session:
        def __init__(self):
            self.results = iter([[fragment], [fragment], [clip]])

        async def get(self, model, _key):
            if _key == "episode-parent":
                return SimpleNamespace(status="awaiting_poll")
            if model is ProjectEpisode:
                return episode
            if model is ComfyWorkflow:
                return workflow
            return None

        async def execute(self, _stmt):
            return _Result(next(self.results))

        async def flush(self):
            return None

    queued = {}
    prompt_limits = []
    prompt_reference_modes = []
    reference_limits = []
    reference_crops = []

    async def fake_get_project(_ctx):
        return project

    async def fake_release(*_args, **_kwargs):
        return None

    async def unexpected_pick_model(*_args, **_kwargs):
        raise AssertionError("ComfyUI workflow must not call Agnes")

    async def fake_clip_prompt(*_args, **kwargs):
        prompt_limits.append(kwargs.get("reference_limit"))
        prompt_reference_modes.append(kwargs.get("character_reference_mode"))
        return "ComfyUI prompt", ""

    async def fake_prev_frame(*_args, **_kwargs):
        return prev_frame_url

    async def fake_prev_row(*_args, **_kwargs):
        previous_shots = clip.shots if same_scene else [{**clip.shots[0], "scene_name": "另一处"}]
        return SimpleNamespace(
            id="previous-clip", shots=previous_shots, video_status="ready",
        ) if prev_frame_url else None

    async def fake_continuity_key(*_args, **_kwargs):
        return "8"

    async def fake_scene_frame(*_args, **_kwargs):
        assert transition != "cut", "hard cuts must not receive the old scene frame"
        return None

    async def fake_asset_images(*_args, **kwargs):
        reference_limits.append(kwargs.get("limit"))
        reference_crops.append(kwargs.get("crop_bust"))
        return ["http://shotfilm/ref-1.png", "http://shotfilm/ref-2.png"]

    async def fake_queue(self, _ctx, **kwargs):
        queued.update(kwargs)
        return TaskOutcome.awaiting(
            "child-task-1",
            poll_after_sec=2,
            progress=55,
            stage="已提交 ComfyUI",
        )

    async def no_first_frame(*_args, **_kwargs):
        raise AssertionError("H3 reference video must not synthesize a first frame")

    monkeypatch.setattr(comic_handler, "_get_project", fake_get_project)
    monkeypatch.setattr(comic_handler, "release_dead_renders", fake_release)
    monkeypatch.setattr(comic_handler, "pick_model", unexpected_pick_model)
    monkeypatch.setattr(comic_handler, "_clip_video_prompt", fake_clip_prompt)
    monkeypatch.setattr(comic_handler, "_prev_clip_last_frame", fake_prev_frame)
    monkeypatch.setattr(comic_handler, "_prev_clip_row", fake_prev_row)
    monkeypatch.setattr(comic_handler, "_clip_edge_continuity_key", fake_continuity_key)
    monkeypatch.setattr(comic_handler, "_prev_clip_scene_frame", fake_scene_frame)
    monkeypatch.setattr(comic_handler, "_clip_asset_images", fake_asset_images)
    monkeypatch.setattr(comic_handler, "_h3_reference_images", fake_asset_images)
    monkeypatch.setattr(ComicRenderEpisode, "_queue_comfy_video", fake_queue)
    if h3:
        monkeypatch.setattr(comic_handler, "_synth_first_frame_gated", no_first_frame)

    outcome = await ComicRenderEpisode()._run(
        TaskContext(
            session=_Session(),
            task=task,
            user=SimpleNamespace(id="user-1"),
        )
    )

    assert outcome.status == "awaiting_poll"
    assert outcome.upstream_task_id == "child-task-1"
    assert queued["workflow"].id == "workflow-1"
    assert queued["reference_image_urls"] == [
        "http://shotfilm/ref-1.png",
        "http://shotfilm/ref-2.png",
    ]
    expected_frame = prev_frame_url if transition != "cut" else None
    expected_limit = 1 if expected_frame else 2
    assert queued["first_frame_url"] == expected_frame
    assert prompt_limits == [expected_limit]
    assert prompt_reference_modes == [
        "bust" if expected_frame else character_reference_mode or "bust"
    ]
    assert reference_limits == [expected_limit]
    assert reference_crops == [True if h3 and transition == "continue" else expected_crop]
    if expected_frame and not h3:
        assert comic_handler.CONTINUITY_HINT in queued["prompt"]
    else:
        assert comic_handler.CONTINUITY_HINT not in queued["prompt"]
    assert queued.get("scene_state_reference") is None


@pytest.mark.asyncio
@pytest.mark.parametrize(("transition", "same_scene"), [("cut", True), ("cut", False), ("continue", True)])
async def test_h3_cut_and_continuation_deliver_distinct_reference_roles(monkeypatch, transition, same_scene):
    await test_render_episode_queues_comfy_child_without_calling_agnes(
        monkeypatch, None, True, "http://shotfilm/previous-last-frame.jpg", transition,
        h3=True, same_scene=same_scene,
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("reference_url", [None, "http://shotfilm/character.png"])
async def test_h3_workbench_mode_submits_dialogue_without_text_provider(monkeypatch, reference_url):
    async def unexpected_text_provider(*_args, **_kwargs):
        raise AssertionError("Direct H3 submission does not call the text provider")

    submitted = {}

    async def create_child(*_args, **kwargs):
        submitted.update(kwargs["payload"])
        return SimpleNamespace(id="comfy-child")

    monkeypatch.setattr(comic_handler, "pick_model", unexpected_text_provider)
    monkeypatch.setattr(comic_handler, "create_task_run", create_child)
    workflow = SimpleNamespace(
        id="h3-local",
        workflow_json={"1": {"class_type": "MiniMaxH3ReferenceToVideo", "inputs": {}}},
        field_map={"prompt_optimizer": "workbench"},
    )
    task = TaskRun(payload={"resolution": "480p"})
    ctx = TaskContext(session=SimpleNamespace(), task=task, user=SimpleNamespace(id="user"))
    sections = (
        "subject_definitions: <Picture 1> is the on-screen speaker Lin.\n"
        "summary: Lin points to the cup.\n"
        "retention_analysis: Continue the action immediately.\n"
        "detailed_description:"
        if reference_url else "integrated_multimodal_description:"
    )
    prompt = sections + (
        " Lin says <d>[Chinese] 杯子在这儿。</d>\n"
        "overall_soundscape: Original spoken dialogue. No dialogue subtitles.\n"
        "non_diegetic_music: None."
    )

    outcome = await ComicRenderEpisode()._queue_comfy_video(
        ctx, project=SimpleNamespace(id="project", config_json={}), workflow=workflow,
        prompt=prompt, first_frame_url=None, last_frame_url=None,
        reference_image_urls=[reference_url] if reference_url else [], duration=5, stage="ComfyUI",
    )

    assert outcome.upstream_task_id == "comfy-child"
    assert submitted["prompt"] == prompt
    assert submitted["expected_output_type"] == "video"


@pytest.mark.asyncio
async def test_comfy_generate_uploads_raw_references_and_last_frame(monkeypatch):
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    async with engine.begin() as connection:
        await connection.run_sync(Base.metadata.create_all)
    session_factory = async_sessionmaker(engine, expire_on_commit=False)

    workflow_json = {
        "1": {"class_type": "LoadImage", "inputs": {"image": "default-1.png"}},
        "2": {"class_type": "LoadImage", "inputs": {"image": "default-2.png"}},
        "3": {"class_type": "LoadImage", "inputs": {"image": "default-first.png"}},
        "4": {"class_type": "LoadImage", "inputs": {"image": "default-last.png"}},
        "5": {
            "class_type": "MiniMaxH3ImageToVideo",
            "inputs": {
                "prompt": "old",
                "first_frame": ["3", 0],
                "last_frame": ["4", 0],
            },
        },
        "6": {
            "class_type": "SaveVideo",
            "inputs": {"video": ["5", 0], "filename_prefix": "video/test"},
        },
    }
    field_map = {
        "positive_prompt": {"path": "5.inputs.prompt"},
        "character_reference_mode": "sheet",
        "reference_images": {
            "paths": ["1.inputs.image", "2.inputs.image"],
        },
        "first_frame": {"path": "3.inputs.image"},
        "last_frame": {"path": "4.inputs.image"},
    }
    uploaded = []
    submitted = {}

    async def fake_upload(_client, _base_url, url, *, filename):
        uploaded.append((url, filename))
        return f"uploaded/{filename}"

    async def fake_submit(self, _client, _base_url, prompt):
        submitted["prompt"] = prompt
        return "prompt-1"

    class _Client:
        async def __aenter__(self):
            return self

        async def __aexit__(self, exc_type, exc, traceback):
            return None

    async def fake_instance(*_args, **_kwargs):
        return SimpleNamespace(
            id="instance-1",
            scope="remote",
            base_url="http://comfy",
        )

    monkeypatch.setattr(comfy_handler, "choose_instance", fake_instance)
    monkeypatch.setattr(comfy_handler, "_upload_remote_image_url", fake_upload)
    monkeypatch.setattr(ComfyGenerate, "_submit_remote", fake_submit)
    monkeypatch.setattr(comfy_handler.httpx, "AsyncClient", lambda *args, **kwargs: _Client())

    async with session_factory() as session:
        workflow = ComfyWorkflow(
            id="workflow-1",
            user_id="user-1",
            name="首尾帧视频",
            workflow_json=workflow_json,
            field_map=field_map,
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
                "reference_image_urls": [
                    "http://shotfilm/ref-1.png",
                    "http://shotfilm/ref-2.jpg",
                ],
                "first_frame_url": "http://shotfilm/first.png",
                "last_frame_url": "http://shotfilm/last.png",
                "expected_output_type": "video",
            },
        )
        session.add_all([workflow, task])
        await session.commit()

        outcome = await ComfyGenerate()._run(
            TaskContext(
                session=session,
                task=task,
                user=SimpleNamespace(id="user-1"),
            )
        )

    await engine.dispose()
    assert outcome.status == "awaiting_poll"
    assert submitted["prompt"]["1"]["inputs"]["image"] == "uploaded/shotfilm_ref_1.png"
    assert submitted["prompt"]["2"]["inputs"]["image"] == "uploaded/shotfilm_ref_2.png"
    assert (
        submitted["prompt"]["3"]["inputs"]["image"]
        == "uploaded/shotfilm_first_frame.png"
    )
    assert (
        submitted["prompt"]["4"]["inputs"]["image"]
        == "uploaded/shotfilm_last_frame.png"
    )
    prompt = submitted["prompt"]["5"]["inputs"]["prompt"]
    assert "<Picture 1>" in prompt
    assert prompt.startswith("For the target video, at 0.00 seconds")
    assert "<Subject 1>" not in prompt
    assert "本镜只出现一个" not in prompt
    assert [row[0] for row in uploaded] == [
        "http://shotfilm/ref-1.png",
        "http://shotfilm/ref-2.jpg",
        "http://shotfilm/first.png",
        "http://shotfilm/last.png",
    ]


@pytest.mark.asyncio
async def test_workflow_delete_checks_owner_then_deletes():
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    async with engine.begin() as connection:
        await connection.run_sync(Base.metadata.create_all)
    session_factory = async_sessionmaker(engine, expire_on_commit=False)

    async with session_factory() as session:
        workflow = ComfyWorkflow(
            id="workflow-1",
            user_id="owner-1",
            name="测试工作流",
            workflow_json={"1": {"class_type": "SaveImage", "inputs": {}}},
        )
        session.add(workflow)
        await session.commit()

        with pytest.raises(HTTPException) as error:
            await delete_workflow(
                workflow.id, SimpleNamespace(id="someone-else"), session
            )
        assert error.value.status_code == 404
        assert await session.get(ComfyWorkflow, workflow.id) is not None

        result = await delete_workflow(
            workflow.id, SimpleNamespace(id="owner-1"), session
        )
        assert result == {"ok": True}
        await session.flush()
        assert await session.get(ComfyWorkflow, workflow.id) is None

    await engine.dispose()


async def _make_poll_session(*, child_status: str, child_error: str | None = None):
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    async with engine.begin() as connection:
        await connection.run_sync(Base.metadata.create_all)
    session_factory = async_sessionmaker(engine, expire_on_commit=False)
    session = session_factory()

    project = Project(id="project-1", user_id="user-1", title="测试项目")
    project_asset = ProjectAsset(
        id="project-asset-1",
        project_id=project.id,
        name="主角",
        status="generating",
        prompt="旧提示词",
    )
    generated = Asset(
        id="asset-1",
        user_id="user-1",
        type="image",
        url="/static/generated/asset-1.png",
        cdn_url="/static/generated/asset-1.png",
    )
    parent = TaskRun(
        id="parent-task-1",
        user_id="user-1",
        domain="comic",
        task_type="extract_assets",
        status="awaiting_poll",
        result={
            "project_id": project.id,
            "project_asset_id": project_asset.id,
            "child_task_id": "child-task-1",
            "prompt": "新的定妆提示词",
        },
    )
    child = TaskRun(
        id="child-task-1",
        user_id="user-1",
        domain="comfyui",
        task_type="generate",
        status=child_status,
        error=child_error,
        result={"assets": [{"id": generated.id}]} if child_status == "succeeded" else None,
    )
    session.add_all([project, project_asset, generated, parent, child])
    await session.commit()
    return engine, session, parent, project, project_asset


@pytest.mark.asyncio
async def test_extract_assets_poll_writes_comfy_result_and_requeues_next_asset():
    engine, session, parent, project, project_asset = await _make_poll_session(
        child_status="succeeded"
    )
    try:
        outcome = await ComicExtractAssets().poll(
            TaskContext(
                session=session,
                task=parent,
                user=SimpleNamespace(id="user-1"),
            )
        )

        assert outcome.status == "requeued"
        assert project_asset.status == "ready"
        assert project_asset.image_url == "/static/generated/asset-1.png"
        assert project_asset.asset_id == "asset-1"
        assert project_asset.prompt == "新的定妆提示词"
        assert project.cover_url == "/static/generated/asset-1.png"
    finally:
        await session.close()
        await engine.dispose()


@pytest.mark.asyncio
async def test_extract_assets_poll_marks_asset_failed_when_comfy_child_fails():
    engine, session, parent, _, project_asset = await _make_poll_session(
        child_status="failed", child_error="显存不足"
    )
    try:
        outcome = await ComicExtractAssets().poll(
            TaskContext(
                session=session,
                task=parent,
                user=SimpleNamespace(id="user-1"),
            )
        )

        assert outcome.status == "failed"
        assert outcome.error == "显存不足"
        assert project_asset.status == "failed"
    finally:
        await session.close()
        await engine.dispose()
