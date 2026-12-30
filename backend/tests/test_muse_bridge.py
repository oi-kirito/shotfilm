from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
import httpx

from app.api import catalog
from app.api import projects
from app.schemas import ProviderIn, RenderEpisodeIn
from app.services.ark.client import ArkClient, ArkError
from app.services.ark.image import generate_image
from app.services.ark.video import create_video_task, poll_video_task
from app.services.model_catalog import entry_defaults
from app.services.tasks.handlers import comic


class Client:
    enabled = True
    protocol = "muse2api"
    base_url = "http://127.0.0.1:18610/v1"

    def __init__(self, replies):
        self.replies = iter(replies)
        self.calls = []

    async def request(self, method, path, **kwargs):
        self.calls.append((method, path, kwargs))
        value = next(self.replies)
        if isinstance(value, Exception):
            raise value
        return value


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["image", "video"])
async def test_bridge_submits_through_http_client_exactly_once(monkeypatch, kind):
    calls = []

    def respond(request):
        calls.append((request.method, request.url.path))
        if request.method == "POST":
            return httpx.Response(200, json={"id": "task-1"})
        return httpx.Response(200, json={
            "status": "completed", "url": "/v1/media/image.png",
        })

    original = httpx.AsyncClient
    monkeypatch.setattr(
        "app.services.ark.client.httpx.AsyncClient",
        lambda **kwargs: original(transport=httpx.MockTransport(respond), **kwargs),
    )
    client = ArkClient(base_url=Client.base_url, api_key="test", mock=False)
    client.protocol = "muse2api"
    if kind == "image":
        await generate_image(client, model="muse-image", prompt="test")
    else:
        await create_video_task(client, model="muse-video", prompt="test")
    assert len([call for call in calls if call[0] == "POST"]) == 1


@pytest.mark.asyncio
async def test_images_submit_once_and_poll_without_changing_refs_or_prompt(monkeypatch):
    sleeps = []

    async def sleep(seconds):
        sleeps.append(seconds)

    monkeypatch.setattr("app.services.ark.muse.asyncio.sleep", sleep)
    client = Client([
        {"id": "image-1"},
        {"status": "processing"},
        {"status": "completed", "data": [{"url": "/v1/media/image.png"}]},
    ])
    refs = ["data:image/png;base64,first", "data:image/png;base64,second"]
    prompt = "a" * 12000
    result = await generate_image(
        client, model="muse-image", prompt=prompt, ratio="9:16", ref_images=refs,
    )
    assert result.remote_url == "http://127.0.0.1:18610/v1/media/image.png"
    assert client.calls[0] == ("POST", "/images/tasks", {
        "json_body": {"model": "muse-image", "prompt": prompt, "n": 1,
                      "response_format": "url", "aspect_ratio": "9:16", "images": refs},
        "read_sec": 60, "retries": 1,
    })
    assert [call[1] for call in client.calls[1:]] == ["/images/tasks/image-1"] * 2
    assert sleeps == [3]


@pytest.mark.asyncio
@pytest.mark.parametrize("payload", [
    {"status": "failed", "error": "Please login"},
    {"status": "completed"},
])
async def test_image_errors_do_not_return_a_placeholder(payload):
    client = Client([{"id": "image-1"}, payload])
    with pytest.raises(ArkError, match="Muse"):
        await generate_image(client, model="muse-image", prompt="test")


@pytest.mark.asyncio
async def test_video_uses_duration_and_ordered_references_not_agnes_fields():
    client = Client([{"id": "video-1"}])
    task_id = await create_video_task(
        client, model="muse-video", prompt="test", duration=8, ratio="9:16",
        image_url="first", extra_ref_urls=["character", "scene"],
        ref_video_urls=["movement"], ref_audio_urls=["voice"],
    )
    assert task_id == "video-1"
    method, path, kwargs = client.calls[0]
    assert (method, path) == ("POST", "/videos")
    assert kwargs["retries"] == 1
    assert kwargs["json_body"] == {
        "model": "muse-video", "prompt": "test", "duration": 8,
        "aspect_ratio": "9:16", "images": ["first", "character", "scene"],
        "videos": ["movement"], "audios": ["voice"],
    }


@pytest.mark.asyncio
async def test_video_polls_correct_endpoint_and_reads_nested_result():
    client = Client([{"status": "completed", "result": {"url": "/v1/media/video.mp4"}}])
    result = await poll_video_task(client, "video-1")
    assert client.calls[0][:2] == ("GET", "/videos/video-1")
    assert result.status == "succeeded"
    assert result.video_url == "http://127.0.0.1:18610/v1/media/video.mp4"


@pytest.mark.asyncio
async def test_video_missing_result_fails_instead_of_reporting_success():
    result = await poll_video_task(Client([{"status": "completed"}]), "video-1")
    assert result.status == "failed"
    assert result.error


@pytest.mark.asyncio
async def test_unsupported_tail_frame_is_not_silently_used_as_first_frame():
    client = Client([])
    with pytest.raises(ArkError, match="尾帧"):
        await create_video_task(
            client, model="muse-video", prompt="test",
            image_url="tail", image_role="last_frame",
        )
    assert not client.calls


@pytest.mark.asyncio
async def test_reference_limit_is_not_silently_truncated():
    client = Client([])
    with pytest.raises(ArkError, match="10"):
        await generate_image(client, model="muse-image", prompt="test", ref_images=["ref"] * 11)
    assert not client.calls


@pytest.mark.asyncio
@pytest.mark.parametrize("contents", [None, b""])
async def test_muse_missing_local_reference_stops_before_video_submission(
    monkeypatch, tmp_path, contents,
):
    path = tmp_path / "reference.png"
    if contents is not None:
        path.write_bytes(contents)

    async def named(*args, **kwargs):
        return [("/static/reference.png", "夜晚书房", "")]

    monkeypatch.setattr(comic, "_clip_asset_images_named", named)
    monkeypatch.setattr(
        comic.storage, "local_path",
        lambda url: path if url == "/static/reference.png" else None,
    )
    client = Client([])
    with pytest.raises(comic.HandlerError, match="夜晚书房.*本地图片"):
        refs, notes = await comic._muse_video_references(None, None, None)
        await create_video_task(client, model="muse-video", prompt=notes, extra_ref_urls=refs)
    assert not client.calls


@pytest.mark.asyncio
async def test_muse_missing_local_first_frame_is_not_submitted(monkeypatch, tmp_path):
    path = tmp_path / "opening.png"

    async def named(*args, **kwargs):
        return []

    monkeypatch.setattr(comic, "_clip_asset_images_named", named)
    monkeypatch.setattr(comic.storage, "local_path", lambda url: path)
    with pytest.raises(comic.HandlerError, match="首帧.*本地图片"):
        await comic._muse_video_references(None, None, "/static/opening.png")


def test_required_muse_reference_keeps_valid_image_and_public_url(monkeypatch, tmp_path):
    from PIL import Image

    path = tmp_path / "reference.png"
    Image.new("RGB", (256, 256), "gray").save(path)
    monkeypatch.setattr(
        comic.storage, "local_path",
        lambda url: path if url == "/static/reference.png" else None,
    )
    assert comic._upstream_image("/static/reference.png", required="参考图").startswith("data:image/")
    assert comic._upstream_image("https://example.com/ref.png", required="参考图") == "https://example.com/ref.png"
    assert comic._upstream_image("/static/missing.png") == "/static/missing.png"


def test_muse_original_reference_bypasses_shared_resize(monkeypatch, tmp_path):
    import base64
    from io import BytesIO
    from PIL import Image

    path = tmp_path / "character-board.png"
    Image.new("RGB", (2048, 1152), "gray").save(path)
    monkeypatch.setattr(comic.storage, "local_path", lambda url: path)
    image = comic._upstream_image(
        "/static/character-board.png", required="角色", preserve_original=True,
    )
    assert base64.b64decode(image.split(",", 1)[1]) == path.read_bytes()
    regular = comic._upstream_image("/static/character-board.png")
    with Image.open(BytesIO(base64.b64decode(regular.split(",", 1)[1]))) as shrunk:
        assert max(shrunk.size) == 1024


@pytest.mark.asyncio
async def test_workflow_reference_numbers_match_actual_submitted_images(monkeypatch):
    async def named(*args, **kwargs):
        assert kwargs["crop_bust"] is False
        return [("hero", "小林", "青灰长袍，低髻"), ("room", "书房", "")]

    monkeypatch.setattr(comic, "_clip_asset_images_named", named)
    monkeypatch.setattr(comic, "_upstream_image", lambda url, **kwargs: url)
    refs, notes = await comic._muse_video_references(
        None, SimpleNamespace(id="clip-1"), "opening",
        extra_urls=["hero", "detail"],
    )
    client = Client([{"id": "video-1"}])
    await create_video_task(
        client, model="muse-video", prompt=notes,
        image_url="opening", extra_ref_urls=refs,
    )
    assert client.calls[0][2]["json_body"]["images"] == [
        "opening", "hero", "room", "detail",
    ]
    assert "图1：视频开场首帧" in notes
    assert "图2：小林" in notes
    assert "青灰长袍，低髻" in notes
    assert "图3：书房" in notes
    assert "图4：补充视觉参考" in notes


@pytest.mark.asyncio
@pytest.mark.parametrize("source", [None, "board.png"])
async def test_muse_keeps_original_character_board_without_cropping(monkeypatch, source):
    asset = SimpleNamespace(
        id="hero", kind="character", name="林岚", image_url="/static/board.png",
        description="青灰长袍，低髻",
    )
    clip = SimpleNamespace(id="clip", referenced_asset_ids=["hero"], shots=[])

    class Session:
        async def get(self, *args):
            return clip

        async def execute(self, *args):
            return SimpleNamespace(
                scalars=lambda: SimpleNamespace(all=lambda: [asset]),
            )

    async def crop(*args):
        pytest.fail("Muse must not silently crop character boards")

    monkeypatch.setattr(comic.storage, "local_path", lambda url: source)
    monkeypatch.setattr(comic.storage, "absolute_url", lambda url: url)
    monkeypatch.setattr(comic.storage, "is_single_character_reference", lambda src: False)
    monkeypatch.setattr(comic, "_upstream_image", lambda url, **kwargs: url)
    monkeypatch.setattr(comic, "_in_thread", crop)
    refs, notes = await comic._muse_video_references(Session(), clip, None)
    assert refs == [asset.image_url]
    assert "同一角色的不同视角" in notes


@pytest.mark.asyncio
async def test_muse_keeps_existing_single_character_reference(monkeypatch):
    asset = SimpleNamespace(
        id="hero", kind="character", name="林岚",
        image_url="/static/hero_single_ref.png", description="青灰长袍",
    )
    clip = SimpleNamespace(id="clip", referenced_asset_ids=["hero"], shots=[])

    class Session:
        async def get(self, *args):
            return clip

        async def execute(self, *args):
            return SimpleNamespace(
                scalars=lambda: SimpleNamespace(all=lambda: [asset]),
            )

    async def crop(*args):
        pytest.fail("single-character reference must not be cropped again")

    monkeypatch.setattr(comic.storage, "local_path", lambda url: "hero_single_ref.png")
    monkeypatch.setattr(comic.storage, "absolute_url", lambda url: url)
    monkeypatch.setattr(comic, "_upstream_image", lambda url, **kwargs: url)
    monkeypatch.setattr(comic, "_in_thread", crop)
    refs, notes = await comic._muse_video_references(Session(), clip, None)
    assert refs == [asset.image_url]
    assert "图1：林岚" in notes
    assert "青灰长袍" in notes


@pytest.mark.asyncio
@pytest.mark.parametrize("also_bound", [False, True])
@pytest.mark.parametrize("source", ["board.png", None, "hero_single_ref.png"])
async def test_muse_explicit_character_reference_keeps_original_and_deduplicates(
    monkeypatch, source, also_bound,
):
    asset = SimpleNamespace(
        kind="character", name="林岚", description="青灰长袍",
        image_url="/static/board.png",
    )

    class Session:
        async def execute(self, *args):
            return SimpleNamespace(
                scalars=lambda: SimpleNamespace(all=lambda: [asset]),
            )

    async def named(*args, **kwargs):
        if also_bound:
            return [(asset.image_url, asset.name, asset.description)]
        return []

    async def crop(*args):
        pytest.fail("Muse must not silently crop explicit references")

    monkeypatch.setattr(comic, "_clip_asset_images_named", named)
    monkeypatch.setattr(comic.storage, "local_path", lambda url: source)
    monkeypatch.setattr(comic.storage, "absolute_url", lambda url: url)
    monkeypatch.setattr(comic.storage, "public_url", lambda path: f"/static/{path}")
    monkeypatch.setattr(comic, "_upstream_image", lambda url, **kwargs: url)
    monkeypatch.setattr(comic, "_in_thread", crop)
    clip = SimpleNamespace(id="clip", project_id="project-1")
    refs, notes = await comic._muse_video_references(
        Session(), clip, "opening", extra_urls=[asset.image_url],
    )
    assert refs == [asset.image_url]
    assert "图2：林岚" in notes
    assert "图3：" not in notes
    assert "青灰长袍" in notes


@pytest.mark.asyncio
@pytest.mark.parametrize("count,first_frame", [
    (5, None), (9, "opening"), (10, None), (10, "opening"), (11, None),
])
async def test_muse_checks_all_asset_references_before_applying_capacity(
    monkeypatch, count, first_frame,
):
    assets = [
        SimpleNamespace(
            id=f"asset-{i}", kind="prop", name=f"道具{i}",
            description="固定外观", image_url=f"/static/prop-{i}.png",
        )
        for i in range(count)
    ]
    clip = SimpleNamespace(
        id="clip", shots=[], referenced_asset_ids=[asset.id for asset in assets],
    )

    class Session:
        async def get(self, *args):
            return clip

        async def execute(self, *args):
            return SimpleNamespace(
                scalars=lambda: SimpleNamespace(all=lambda: list(reversed(assets))),
            )

    monkeypatch.setattr(comic.storage, "absolute_url", lambda url: url)
    monkeypatch.setattr(comic, "_upstream_image", lambda url, **kwargs: url)
    if count + bool(first_frame) > 10:
        with pytest.raises(comic.HandlerError, match="10张"):
            await comic._muse_video_references(Session(), clip, first_frame)
    else:
        refs, notes = await comic._muse_video_references(Session(), clip, first_frame)
        assert refs == [asset.image_url for asset in assets]
        assert f"图{count + bool(first_frame)}：道具{count - 1}" in notes

    # Muse's capacity must not change the existing default for other paths.
    legacy_refs = await comic._clip_asset_images(Session(), clip.id)
    assert legacy_refs == [asset.image_url for asset in assets[:4]]


@pytest.mark.asyncio
async def test_workflow_without_first_frame_does_not_claim_one(monkeypatch):
    async def named(*args, **kwargs):
        return [("hero", "小林", "")]

    monkeypatch.setattr(comic, "_clip_asset_images_named", named)
    monkeypatch.setattr(comic, "_upstream_image", lambda url, **kwargs: url)
    refs, notes = await comic._muse_video_references(None, None, None)
    assert refs == ["hero"]
    assert "图1：小林" in notes
    assert "图1：视频开场首帧" not in notes


@pytest.mark.asyncio
async def test_workflow_rejects_reference_overflow_before_submission(monkeypatch):
    async def named(*args, **kwargs):
        return []

    monkeypatch.setattr(comic, "_clip_asset_images_named", named)
    monkeypatch.setattr(comic, "_upstream_image", lambda url, **kwargs: url)
    with pytest.raises(comic.HandlerError, match="10张"):
        await comic._muse_video_references(
            None, None, "opening", extra_urls=[f"image-{i}" for i in range(10)],
        )


@pytest.mark.asyncio
async def test_one_click_keeps_text_model_separate_from_muse_image_and_video(monkeypatch):
    captured = []
    project = SimpleNamespace(id="p1", config_json={
        "text_model": "agnes:text-model", "image_model": "muse:muse-image",
        "video_model": "muse:muse-video",
    })

    async def own(*args, **kwargs):
        return project

    async def revive(*args, **kwargs):
        return None

    async def create(*args, **kwargs):
        captured.append(kwargs)
        return SimpleNamespace(id="task-1")

    class Session:
        async def get(self, *args):
            return SimpleNamespace(id="e1", project_id="p1")

    monkeypatch.setattr(projects, "_own", own)
    monkeypatch.setattr(projects, "_ensure_episode_render_idle", AsyncMock())
    monkeypatch.setattr(projects, "resync_ai_character_voices", AsyncMock())
    monkeypatch.setattr(projects, "_revive_failed_renders", revive)
    monkeypatch.setattr(projects.task_svc, "create_task", create)
    monkeypatch.setattr(projects, "task_out", lambda task: {"id": task.id})
    await projects.auto_episode(
        "p1", "e1", RenderEpisodeIn(model_str="muse:muse-video"),
        SimpleNamespace(id="u1"), Session(),
    )
    assert captured[0]["payload"]["models"] == {
        "text_generation": "agnes:text-model",
        "image_generation": "muse:muse-image",
        "video_generation": "muse:muse-video",
    }
    assert captured[0]["task_type"] == "auto_episode"


def test_discovered_models_have_gateway_capabilities():
    for kind in ("image", "video"):
        defaults = entry_defaults(f"{kind}_generation", f"muse-{kind}", "Muse")
        assert defaults["capabilities"][f"{kind}_protocol"] == "muse2api"
        assert defaults["specs"]["ratio"]
        assert "size" not in defaults["specs"]
        assert "resolution" not in defaults["specs"]
    assert entry_defaults("video_generation", "muse-video", "Muse")["capabilities"]["prompt_profile"] == "muse"


@pytest.mark.asyncio
@pytest.mark.parametrize("existing,protocol,count", [
    (False, "muse2api", 3), (True, "muse2api", 0), (False, "openai", 0),
])
async def test_gateway_channel_registers_all_models_only_on_creation(monkeypatch, existing, protocol, count):
    created = []

    async def get_provider(session, key):
        return SimpleNamespace(key=key) if existing else None

    async def upsert(session, **kwargs):
        return SimpleNamespace(**kwargs, api_key_enc=kwargs["api_key"])

    async def create_entry(session, **kwargs):
        created.append(kwargs)

    monkeypatch.setattr(catalog.providers, "get_provider", get_provider)
    monkeypatch.setattr(catalog.providers, "upsert", upsert)
    monkeypatch.setattr(catalog, "create_entry", create_entry)
    await catalog.upsert_provider(
        ProviderIn(key="muse", name="Muse", base_url=Client.base_url,
                   protocol=protocol, api_key="local-test-key"),
        None, object(),
    )
    assert len(created) == count
    assert all(not entry["is_default"] for entry in created)
    if created:
        assert {entry["scene"] for entry in created} == {
            "text_generation", "image_generation", "video_generation",
        }


def test_muse_text_catalog_does_not_inherit_other_models_capabilities():
    defaults = entry_defaults("text_generation", "muse-spark", "Muse Spark")
    assert defaults["capabilities"]["text_protocol"] == "muse2api"
    assert defaults["specs"] == {}


@pytest.mark.asyncio
async def test_muse_structured_text_adds_json_instruction_without_ignored_switches():
    from app.services.ark.text import chat

    client = Client([{"choices": [{"message": {"content": '{"shots":[]}'}}]}])
    messages = [{"role": "user", "content": "拆分镜头"}]
    result = await chat(
        client, model="muse-spark", messages=messages, json_mode=True,
        disable_thinking=True,
    )
    body = client.calls[0][2]["json_body"]
    assert "JSON" in body["messages"][-1]["content"]
    assert "response_format" not in body
    assert "thinking" not in body and "chat_template_kwargs" not in body
    assert len(messages) == 1
    assert result.text == '{"shots":[]}'


@pytest.mark.asyncio
async def test_muse_repairs_invalid_json_once():
    from app.services.ark.text import chat

    reply = lambda text: {"choices": [{"message": {"content": text}}]}
    client = Client([reply('{shots:[]}'), reply('```json\n{"shots":[]}\n```')])
    result = await chat(client, model="muse-spark", messages=[], json_mode=True)
    assert result.text == '{"shots":[]}'
    assert len(client.calls) == 2
    assert "修复" in client.calls[1][2]["json_body"]["messages"][-1]["content"]


@pytest.mark.asyncio
async def test_muse_invalid_json_cannot_escape_as_success():
    from app.services.ark.text import chat

    bad = {"choices": [{"message": {"content": '{"shots":['}}]}
    client = Client([bad, bad])
    with pytest.raises(ArkError, match="未写入"):
        await chat(client, model="muse-spark", messages=[], json_mode=True)
    assert len(client.calls) == 2


@pytest.mark.asyncio
async def test_production_rules_follow_video_not_text_model(monkeypatch):
    async def resolve(session, target, *, scene):
        assert target == "muse:muse-video"
        assert scene == "video_generation"
        return SimpleNamespace(
            provider_key="muse", upstream_model="muse-video",
            capabilities={"video_protocol": "muse2api"},
        )

    monkeypatch.setattr(comic, "resolve_model_entry", resolve)
    monkeypatch.setattr(comic, "get_ark_client", lambda key: Client([]))
    values = {"models": {"text_generation": "agnes:text", "video_generation": "muse:muse-video"}}
    ctx = SimpleNamespace(session=None, param=lambda key: values.get(key))
    project = SimpleNamespace(config_json={"video_model": "other:video"})
    for stage in ("script", "shots", "direction", "clip"):
        rules = await comic._production_rules(ctx, project, stage)
        assert "Muse制作约束" in rules
        assert "保留原作事件" in rules
    assert "10秒" in await comic._production_rules(ctx, project, "shots")


def test_muse_rules_cover_hand_release_and_short_reaction_pacing():
    from app.services.muse_workflow import muse_stage_rules

    for stage in ("shots", "direction", "clip"):
        rules = muse_stage_rules(stage)
        assert "下一镜腾出该手前" in rules
        assert "先放下信封并展开信纸" in rules
    assert "无台词反应优先5秒" in muse_stage_rules("shots")
    assert "不得把不同机位强行合并" in muse_stage_rules("shots")


def test_muse_does_not_silently_shorten_old_twelve_second_clips():
    entry = SimpleNamespace(
        upstream_model="muse-video",
        capabilities={"video_protocol": "muse2api"},
        specs={"duration": [5, 6, 8, 10]},
    )
    with pytest.raises(comic.HandlerError, match="拆分片段"):
        comic._video_duration(12, entry)
    assert comic._video_duration(8, entry) == 8
    assert comic._video_duration(8.5, entry) == 10


@pytest.mark.asyncio
async def test_muse_grouping_does_not_pack_two_six_second_shots(monkeypatch):
    rows = [
        SimpleNamespace(
            clip_index=0, duration_sec=6, continuity_key="1",
            kind="对白", video_prompt="【景别】中景\n【运镜】固定机位", prompt="",
        )
        for _ in range(2)
    ]

    class Session:
        async def execute(self, stmt):
            return SimpleNamespace(scalars=lambda: SimpleNamespace(all=lambda: rows))

        async def flush(self):
            pass

    async def sync(*args):
        pass

    monkeypatch.setattr(projects, "_sync_episode_clips", sync)
    made = await comic.auto_group_episode_clips(
        Session(), SimpleNamespace(id="episode"), max_seconds=10,
    )
    assert made == 2
    assert [row.clip_index for row in rows] == [1, 2]


@pytest.mark.asyncio
async def test_analysis_releases_initial_sqlite_write_before_model_wait(monkeypatch):
    calls = []

    class Session:
        async def execute(self, stmt):
            calls.append("write")

        async def flush(self):
            pass

        async def commit(self):
            calls.append("commit")

    project = SimpleNamespace(id="p", type="lishi_gudai", prod_style="3d", config_json={})

    async def own(ctx):
        return project

    async def progress(*args):
        return {}

    async def pick(*args):
        return SimpleNamespace(provider_key="muse", upstream_model="muse-spark")

    async def system(*args, **kwargs):
        return "analyze"

    async def chat(*args, **kwargs):
        assert calls == ["write", "commit"]
        raise comic.HandlerError("stop before paid text request")

    monkeypatch.setattr(comic, "_get_project", own)
    monkeypatch.setattr(comic, "_load_progress", progress)
    monkeypatch.setattr(comic, "pick_model", pick)
    monkeypatch.setattr(comic, "resolve_system_prompt", system)
    monkeypatch.setattr(comic, "_official_h3_target", AsyncMock(return_value=False))
    monkeypatch.setattr(comic, "get_ark_client", lambda key: object())
    monkeypatch.setattr(comic, "ark_chat", chat)
    values = {"raw_text": "甲：信到了。"}
    ctx = SimpleNamespace(
        session=Session(), param=lambda key, default=None: values.get(key, default),
        task=SimpleNamespace(id="t", result={}),
    )
    with pytest.raises(comic.HandlerError, match="stop before"):
        await comic.ComicAnalyzeScript()._run(ctx)


@pytest.mark.asyncio
@pytest.mark.parametrize("rules,limit", [("", comic.CLIP_MAX_SECONDS), ("Muse制作约束", 10)])
async def test_storyboard_publishes_wait_stage_and_groups_for_workbench(monkeypatch, rules, limit):
    committed = []
    grouped = []
    episode = SimpleNamespace(id="ep", project_id="p")

    class Session:
        async def get(self, *args):
            return episode

        async def execute(self, stmt):
            return SimpleNamespace(scalar=lambda: 0, scalar_one_or_none=lambda: None)

        async def commit(self):
            committed.append(True)

    async def project(ctx):
        return SimpleNamespace(id="p")

    async def split(session, project, episode, ctx, **_kw):
        assert committed
        # 文本任务开始时进度先到 TEXT_START（平滑进度起点），不再是 1
        assert ctx.task.progress == 6
        assert "等待文本模型" in ctx.task.stage
        return 3, []

    async def production(*args):
        return rules

    async def group(session, episode, *, max_seconds):
        grouped.append(max_seconds)
        return 2

    monkeypatch.setattr(comic, "_get_project", project)
    monkeypatch.setattr(comic, "split_episode_shots", split)
    monkeypatch.setattr(comic, "_production_rules", production)
    monkeypatch.setattr(comic, "auto_group_episode_clips", group)
    ctx = SimpleNamespace(
        session=Session(), param=lambda key: None, task=SimpleNamespace(),
    )
    result = await comic.ComicGenerateStoryboard()._run(ctx)
    assert result.result["fragments"] == 3
    assert grouped == [limit]
    assert result.result["clips"] == 2


@pytest.mark.asyncio
async def test_clip_prompt_publishes_direction_wait_before_model_call(monkeypatch):
    committed = []
    clip = SimpleNamespace(id="c", index=1, episode_id="ep")

    class Rows:
        def __init__(self, values):
            self.values = values

        def scalars(self):
            return self

        def all(self):
            return self.values

    class Session:
        def __init__(self):
            self.values = iter([[clip], [SimpleNamespace()], []])

        async def execute(self, stmt):
            return Rows(next(self.values))

        async def get(self, *args):
            return SimpleNamespace(id="ep")

        async def commit(self):
            committed.append(True)

    async def project(ctx):
        return SimpleNamespace(id="p", config_json={"h3_prompt_mode": "fast"})

    async def direction(ctx, *args, **_kw):
        assert committed
        # 文本任务开始时进度先到 TEXT_START（平滑进度起点），不再是 1
        assert ctx.task.progress == 6
        assert "整场机位" in ctx.task.stage
        raise comic.HandlerError("stop before model call")

    monkeypatch.setattr(comic, "_get_project", project)
    monkeypatch.setattr(comic, "_ensure_episode_direction", direction)
    ctx = SimpleNamespace(
        session=Session(), task=SimpleNamespace(result={}),
        param=lambda key, default=None: default,
    )
    with pytest.raises(comic.HandlerError, match="stop before model call"):
        await comic.ComicGenerateClipPrompt()._run(ctx)


