from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.models import Asset
from app.schemas import ProjectCanvasIn
from app.services import canvas_runtime as runtime
from app.services.canvas_graph import graph_signatures, validate_graph


def voice_graph(*names, engine="comfyui", script="林一：等等。\n苏晚（心声）：没想到是他。"):
    nodes = [
        {"id": "sample" + str(i), "type": "project_asset", "data": {"asset_kind": "audio", "asset_id": str(i)}}
        for i in range(len(names))
    ]
    edges = [{"id": "voice" + str(i), "source": node["id"], "target": "shot",
              "role": "voice_reference", "voice_actor": names[i]}
             for i, node in enumerate(nodes)]
    nodes += [
        {"id": "words", "type": "prompt", "data": {"prompt": script}},
        {"id": "shot", "type": "video_generation", "data": {
            "label": "列车", "execution_engine": engine, "workflow_id": "film",
            "params": {"characters": ["林一", "苏晚"], "generate_audio": True},
        }},
    ]
    edges.append({"id": "line", "source": "words", "target": "shot"})
    return {"nodes": nodes, "edges": edges}


def test_voice_edge_persists_and_actor_change_invalidates_only_the_shot():
    graph = ProjectCanvasIn(**voice_graph("苏晚")).model_dump()
    validate_graph(graph)
    assert graph["edges"][0]["voice_actor"] == "苏晚"
    original = graph_signatures(graph)
    graph["edges"][0]["voice_actor"] = "林一"
    changed = graph_signatures(graph)
    assert [key for key in original if original[key] != changed[key]] == ["shot"]
    graph["nodes"][0]["data"]["asset_kind"] = "image"
    with pytest.raises(ValueError, match="音频"):
        validate_graph(graph)


@pytest.mark.asyncio
@pytest.mark.parametrize("names,engine,reason", [
    (("老周",), "comfyui", "老周"),
    (("苏晚", "苏晚"), "comfyui", "重复"),
    (("林一", "苏晚", "老周", "王海"), "comfyui", "3"),
    (("林一",), "api", "单人"),
    (("",), "comfyui", "选择"),
])
async def test_preview_and_review_agree_before_any_generation(monkeypatch, names, engine, reason):
    graph = voice_graph(*names, engine=engine)
    monkeypatch.setattr(runtime, "latest_successful_nodes", AsyncMock(return_value={}))
    assert any(reason in item for item in runtime.review_canvas_shots(graph)[0]["warnings"])
    with pytest.raises(ValueError, match=f"列车.*{reason}"):
        await runtime.preview_run(None, graph=graph, user_id="user", project_id="film",
                                  target_node_id="shot", all_nodes=False)
    # A draft elsewhere in the graph must not block generating an unrelated node.
    graph["nodes"].append({"id": "other", "type": "image_generation", "data": {}})
    preview = await runtime.preview_run(None, graph=graph, user_id="user", project_id="film",
                                        target_node_id="other", all_nodes=False)
    assert preview["target_node_id"] == "other"


@pytest.mark.asyncio
async def test_preview_rejects_missing_or_wrong_user_workflows_before_running_upstream(monkeypatch):
    graph = voice_graph("苏晚", "林一")
    monkeypatch.setattr(runtime, "latest_successful_nodes", AsyncMock(return_value={}))
    workflow = SimpleNamespace(user_id="other", workflow_json={"1": {"class_type": "MiniMaxH3ReferenceToVideo"}})
    samples = [Asset(id=str(i), url=f"https://example.invalid/{i}.wav") for i in range(2)]
    session = SimpleNamespace(get=AsyncMock(return_value=workflow),
                              execute=AsyncMock(return_value=SimpleNamespace(scalars=lambda: SimpleNamespace(all=lambda: samples))))
    args = dict(graph=graph, user_id="user", project_id="film", target_node_id="shot", all_nodes=False)
    with pytest.raises(ValueError, match="参考音频"):
        await runtime.preview_run(session, **args)
    workflow.user_id = "user"
    assert (await runtime.preview_run(session, **args))["target_node_id"] == "shot"
    workflow.workflow_json = {"1": {"class_type": "LoadImage"}}
    with pytest.raises(ValueError, match="参考音频"):
        await runtime.create_run(session, graph=graph, user=SimpleNamespace(id="user"), project=SimpleNamespace(id="film"),
                                 revision=2, target_node_id="shot", all_nodes=False)


@pytest.mark.asyncio
async def test_preview_checks_bound_voice_files_only_for_affected_shots(tmp_path, monkeypatch):
    graph = voice_graph("苏晚", engine="shotfilm", script="苏晚（心声）：他来了。")
    graph["nodes"].append({"id": "other", "type": "video_generation", "data": {"prompt": "空镜。"}})
    monkeypatch.setattr(runtime, "latest_successful_nodes", AsyncMock(return_value={}))
    monkeypatch.setattr(runtime.storage, "static_root", lambda: tmp_path)
    args = dict(graph=graph, user_id="user", project_id="film", all_nodes=False)
    engine = create_async_engine("sqlite+aiosqlite://")
    try:
        async with engine.begin() as db:
            await db.run_sync(Asset.__table__.create)
        async with async_sessionmaker(engine)() as session:
            sample = Asset(id="0", user_id="user", type="audio", url="/static/voice.wav")
            session.add(sample)
            await session.flush()
            assert (await runtime.preview_run(session, **args, target_node_id="other"))["rerun_count"] == 1
            with pytest.raises(ValueError, match="列车.*苏晚.*人声"):
                await runtime.preview_run(session, **args, target_node_ids=["shot", "other"], target_node_id=None)
            (tmp_path / "voice.wav").write_bytes(b"voice")
            assert (await runtime.preview_run(session, **args, target_node_id="shot"))["rerun_count"] == 1
            for key, value in [("source_params", {"instrumental": True}), ("type", "image"), ("user_id", "other")]:
                original = getattr(sample, key)
                setattr(sample, key, value)
                with pytest.raises(ValueError, match="列车.*苏晚"):
                    await runtime.preview_run(session, **args, target_node_id="shot")
                setattr(sample, key, original)
            (tmp_path / "voice.wav").write_bytes(b"")
            with pytest.raises(ValueError, match="列车.*苏晚"):
                await runtime.create_run(session, graph=graph, user=SimpleNamespace(id="user"), project=SimpleNamespace(id="film"),
                                         revision=2, target_node_id="shot", all_nodes=False)
    finally:
        await engine.dispose()


def test_review_exposes_only_checked_voice_bindings_for_comparison():
    graph = voice_graph("苏晚", "林一")
    checked = runtime.review_canvas_shots(graph)[0]
    assert checked["voice_inputs"] == [
        {"source": "sample0", "actor": "苏晚"}, {"source": "sample1", "actor": "林一"},
    ]
    graph["edges"][1]["voice_actor"] = "苏晚"
    invalid = runtime.review_canvas_shots(graph)[0]
    assert not invalid.get("voice_inputs") and invalid["warnings"]


def test_review_offers_explicit_repairs_without_rewriting_inner_voice_or_triggering_a_run():
    graph = voice_graph(engine="shotfilm", script="苏晚（心声）：我还以为这趟车再也不会开到这里了。")
    params = graph["nodes"][-1]["data"]["params"]
    params.update(generate_audio=False, duration=2)
    before = graph_signatures(graph)
    review = runtime.review_canvas_shots(graph)[0]
    assert review["can_enable_audio"] is True
    assert review["min_duration"] >= review["speech_seconds"] > 2.5
    assert review["lines"][0]["speaker"] == "苏晚"
    assert graph_signatures(graph) == before

    params.update(generate_audio=True, duration=review["min_duration"])
    repaired = runtime.review_canvas_shots(graph)[0]
    assert repaired["lines"] == review["lines"]
    assert not repaired["warnings"]
    assert "can_enable_audio" not in repaired and "min_duration" not in repaired


def test_review_does_not_offer_to_unmute_silent_shots_or_replace_connected_audio():
    graph = voice_graph("苏晚", engine="shotfilm")
    params = graph["nodes"][-1]["data"]["params"]
    params.update(generate_audio=False)
    for role in ("voice_reference", "singing"):
        graph["edges"][0]["role"] = role
        assert "can_enable_audio" not in runtime.review_canvas_shots(graph)[0]
    graph["edges"].pop(0)
    params.update(audio_mode="silent")
    assert "can_enable_audio" not in runtime.review_canvas_shots(graph)[0]


def test_cannot_mix_voice_with_singing_muted_shot_or_broadcast():
    graph = voice_graph("苏晚", "林一")
    graph["edges"][1]["role"] = "singing"
    assert "演唱" in runtime.review_canvas_shots(graph)[0]["warnings"][0]
    graph["edges"][1]["role"] = "voice_reference"
    graph["nodes"][-1]["data"]["params"]["generate_audio"] = False
    assert "声音" in runtime.review_canvas_shots(graph)[0]["warnings"][0]
    graph = voice_graph("林一", script="火车广播：到站了。")
    assert "林一" in runtime.review_canvas_shots(graph)[0]["warnings"][0]


@pytest.mark.asyncio
@pytest.mark.parametrize("missing", ["", "row", "file"])
async def test_video_uses_edge_order_for_voice_slots_and_never_mixes_in_the_sample(monkeypatch, tmp_path, missing):
    graph = voice_graph("苏晚", "林一")
    graph["nodes"][-1]["data"]["params"].update(
        song_audio_url="/old.mp3", lyrics="旧歌", music_style="旧风格", canvas_voice_actors=["旧人"],
    )
    assert not runtime.review_canvas_shots(graph)[0]["warnings"]
    run = SimpleNamespace(id="run", user_id="user", project_id="project", graph_json=graph)
    rows = [SimpleNamespace(node_id=n["id"], status="succeeded", asset_ids=[n["id"]] if i < 2 else [])
            for i, n in enumerate(graph["nodes"][:-1])]
    rows.append(SimpleNamespace(node_id="shot", id="r", task_id=None, status="pending"))
    assets = [SimpleNamespace(id=f"sample{i}", url=f"/static/{i}.wav", cdn_url=None, source_params={})
              for i in ([1] if missing == "row" else [1, 0])]
    monkeypatch.setattr(runtime.storage, "static_root", lambda: tmp_path)
    for i in ([1] if missing == "file" else [1, 0]):
        (tmp_path / f"{i}.wav").write_bytes(b"voice")
    session = SimpleNamespace(
        get=AsyncMock(side_effect=lambda model, key: SimpleNamespace(id=key)),
        execute=AsyncMock(return_value=SimpleNamespace(rowcount=1, scalars=lambda: SimpleNamespace(all=lambda: assets))),
    )
    submit = AsyncMock(return_value=SimpleNamespace(id="task"))
    monkeypatch.setattr(runtime.task_svc, "create_task", submit)
    await runtime._start_runnable_nodes(session, run, rows)
    if missing:
        assert rows[-1].status == "failed" and "苏晚" in rows[-1].error
        submit.assert_not_awaited()
        return
    assert rows[-1].status == "running"
    payload = submit.await_args.kwargs["payload"]
    assert payload["ref_audio_urls"] == ["/static/0.wav", "/static/1.wav"]
    assert payload["canvas_voice_actors"] == ["苏晚", "林一"]
    assert payload["audio_mode"] == "dialogue" and payload["generate_audio"]
    assert not ({"song_audio_url", "lyrics", "music_style"} & payload.keys())
    assert payload["ref_asset_ids"] == []
