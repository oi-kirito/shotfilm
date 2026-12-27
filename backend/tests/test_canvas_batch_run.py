"""画布「批量生成」：一次运行支持多个目标节点（11-24 打磨）。"""

from types import SimpleNamespace

import pytest
from pydantic import ValidationError

from app.schemas import CanvasPreviewIn, CanvasRunIn
from app.services.canvas_graph import (
    MAX_BATCH_TARGETS,
    build_preview,
    choose_outputs,
    graph_signatures,
    starter_graph,
)
from app.services.canvas_runtime import run_target_ids, serialize_run


def _two_branch_graph() -> dict:
    """两条互不相连的分支：prompt-a → image-a，prompt-b → image-b。"""
    return {
        "nodes": [
            {"id": "prompt-a", "type": "prompt", "position": {"x": 0, "y": 0}, "data": {"prompt": "雨夜街头"}},
            {"id": "image-a", "type": "image_generation", "position": {"x": 300, "y": 0}, "data": {"params": {}}},
            {"id": "prompt-b", "type": "prompt", "position": {"x": 0, "y": 300}, "data": {"prompt": "晴天海边"}},
            {"id": "image-b", "type": "image_generation", "position": {"x": 300, "y": 300}, "data": {"params": {}}},
        ],
        "edges": [
            {"id": "e-a", "source": "prompt-a", "target": "image-a"},
            {"id": "e-b", "source": "prompt-b", "target": "image-b"},
        ],
        "viewport": {"x": 0, "y": 0, "zoom": 1},
    }


def _shots():
    # 第 1 镜需要先出图，3、2 镜没有依赖且存储顺序相反。
    return {
        "nodes": [
            {"id": key, "type": "image_generation" if key == "art" else "video_generation",
             "data": {"label": key, "prompt": "车站", "params": {}}, "position": {"x": i * 100, "y": 0}}
            for i, key in enumerate(("three", "two", "art", "one"))
        ],
        "edges": [{"id": "image", "source": "art", "target": "one", "role": "reference"}],
    }


def test_sequence_respects_input_dependencies_and_keeps_concurrent_mode_available():
    graph = _shots()
    options = dict(target_node_id=None, target_node_ids=["one", "two", "three"], all_nodes=False)
    assert build_preview(graph, **options)["sequential_supported"]
    last = build_preview(graph, target_node_id="three", all_nodes=False, sequential=True)
    assert last["sequential"] and [item["node_id"] for item in last["entries"]] == ["three"]
    graph["edges"].append({"id": "link", "source": "two", "target": "one", "role": "tail_frame"})
    assert build_preview(graph, **options)["sequence_error"]
    with pytest.raises(ValueError, match="顺序"):
        build_preview(graph, sequential=True, **options)
    with pytest.raises(ValueError, match="视频"):
        build_preview(graph, target_node_id=None, target_node_ids=["art", "one"], all_nodes=False, sequential=True)


@pytest.mark.asyncio
@pytest.mark.parametrize("outcome", ["failed", "canceled"])
async def test_sequential_batch_submits_one_branch_at_a_time_and_stops_before_the_next_shot(monkeypatch, outcome):
    from app.services import canvas_runtime as runtime

    graph = _shots()
    body = CanvasRunIn(revision=3, confirmed=True, target_node_ids=["one", "two", "three"], sequential=True)
    preview = build_preview(graph, target_node_id=None, target_node_ids=body.target_node_ids, all_nodes=False,
                            sequential=body.sequential)
    assert [e["node_id"] for e in preview["entries"]] == ["art", "one", "two", "three"]
    run = SimpleNamespace(id="run", user_id="user", project_id="film", graph_json=graph, summary_json=preview)
    rows = {n["id"]: SimpleNamespace(id="r" + n["id"], node_id=n["id"], status="pending",
                                      task_id=None, asset_ids=[], result_json={}) for n in graph["nodes"]}
    calls = []

    class Session:
        async def get(self, _model, key):
            return SimpleNamespace(id=key)

        async def execute(self, _statement):
            return SimpleNamespace(rowcount=1, scalars=lambda: SimpleNamespace(all=lambda: []))

    async def create_task(_session, _user, **kwargs):
        calls.append(kwargs["payload"]["canvas_node_id"])
        return SimpleNamespace(id="task-" + calls[-1])

    async def tick():
        await runtime._start_runnable_nodes(Session(), run, list(rows.values()))

    monkeypatch.setattr(runtime.task_svc, "create_task", create_task)
    await tick()
    await tick()
    assert calls == ["art"]
    rows["art"].status = "succeeded"
    await tick()
    assert calls == ["art", "one"]
    rows["one"].status = "succeeded"
    await tick()
    assert calls == ["art", "one", "two"]
    rows["two"].status = outcome
    await tick()
    assert rows["three"].status == "blocked" and "two" in rows["three"].blocking_reason
    assert rows["one"].status == "succeeded"
    assert calls == ["art", "one", "two"]

    # 关闭逐镜生成时仍能同时运行独立分支。
    run.summary_json = build_preview(graph, target_node_id=None, target_node_ids=["two", "three"], all_nodes=False)
    rows = {k: rows[k] for k in ("two", "three")}
    for row in rows.values():
        row.status, row.task_id = "pending", None
    calls.clear()
    await tick()
    assert set(calls) == {"two", "three"}


@pytest.mark.asyncio
async def test_sequence_retry_does_not_charge_for_a_changed_upstream(monkeypatch):
    from app.services import canvas_runtime as runtime

    async def no_cache(*args):
        return {}

    monkeypatch.setattr(runtime, "latest_successful_nodes", no_cache)
    with pytest.raises(ValueError, match="上游"):
        await runtime.create_run(
            None, user=SimpleNamespace(id="u"), project=SimpleNamespace(id="p"),
            revision=6, graph=_shots(), target_node_id="one", target_node_ids=["one", "two"],
            all_nodes=False, sequential=True, retry_node_ids={"one", "two"},
        )

def test_batch_preview_covers_every_target_branch() -> None:
    preview = build_preview(
        _two_branch_graph(),
        target_node_id=None,
        target_node_ids=["image-a", "image-b"],
        all_nodes=False,
    )

    assert preview["target_node_id"] == "image-a"
    assert preview["target_node_ids"] == ["image-a", "image-b"]
    assert {entry["node_id"] for entry in preview["entries"]} == {
        "prompt-a", "image-a", "prompt-b", "image-b",
    }
    assert preview["rerun_count"] == 2


def test_batch_preview_dedupes_and_shares_upstream() -> None:
    preview = build_preview(
        starter_graph(),
        target_node_id=None,
        target_node_ids=["image-1", "video-1", "image-1"],
        all_nodes=False,
    )

    assert preview["target_node_ids"] == ["image-1", "video-1"]
    ids = [entry["node_id"] for entry in preview["entries"]]
    assert ids == ["prompt-1", "image-1", "video-1"]
    assert "output-1" not in ids


def test_batch_force_target_reruns_every_target_but_reuses_others() -> None:
    graph = starter_graph()
    signatures = graph_signatures(graph)
    previous = {
        node_id: {
            "status": "succeeded",
            "input_signature": signatures[node_id],
            "asset_ids": [f"{node_id}-asset"],
        }
        for node_id in ("image-1", "video-1")
    }

    preview = build_preview(
        graph,
        target_node_id=None,
        target_node_ids=["video-1"],
        all_nodes=False,
        previous=previous,
        force_target=True,
    )
    actions = {entry["node_id"]: entry["action"] for entry in preview["entries"]}

    assert actions["image-1"] == "reuse"
    assert actions["video-1"] == "run"


def test_single_target_preview_is_unchanged() -> None:
    preview = build_preview(starter_graph(), target_node_id="image-1", all_nodes=False)

    assert preview["target_node_id"] == "image-1"
    assert preview["target_node_ids"] == ["image-1"]


def test_batch_rejects_non_runnable_and_too_many_targets() -> None:
    graph = starter_graph()
    with pytest.raises(ValueError):
        choose_outputs(graph, ["prompt-1"])
    with pytest.raises(ValueError):
        choose_outputs(graph, ["不存在"])
    with pytest.raises(ValueError):
        choose_outputs(graph, [])

    many = _two_branch_graph()
    for index in range(MAX_BATCH_TARGETS + 1):
        many["nodes"].append(
            {"id": f"img-{index}", "type": "image_generation", "position": {"x": 0, "y": 600 + index * 10}, "data": {}}
        )
    with pytest.raises(ValueError):
        choose_outputs(many, [f"img-{index}" for index in range(MAX_BATCH_TARGETS + 1)])
    assert len(choose_outputs(many, [f"img-{index}" for index in range(MAX_BATCH_TARGETS)])) == MAX_BATCH_TARGETS


def test_run_schema_accepts_target_list_with_limit() -> None:
    body = CanvasRunIn(revision=3, confirmed=True, target_node_ids=["image-a", "image-b"])
    assert body.target_node_ids == ["image-a", "image-b"]
    assert CanvasPreviewIn().target_node_ids is None

    with pytest.raises(ValidationError):
        CanvasRunIn(revision=0, target_node_ids=[f"n{index}" for index in range(21)])
    with pytest.raises(ValidationError):
        CanvasPreviewIn(target_node_ids=["x" * 129])  # p13：上限放宽到 128，和节点 id 一致


def test_run_target_ids_reads_batch_summary_and_falls_back() -> None:
    batch = SimpleNamespace(target_node_id="image-a", summary_json={"target_node_ids": ["image-a", "image-b"]})
    single = SimpleNamespace(target_node_id="image-1", summary_json={})
    legacy = SimpleNamespace(target_node_id="image-1", summary_json=None)

    assert run_target_ids(batch) == ["image-a", "image-b"]
    assert run_target_ids(single) == ["image-1"]
    assert run_target_ids(legacy) == ["image-1"]


def test_serialized_run_exposes_all_targets() -> None:
    run = SimpleNamespace(
        id="run-1",
        project_id="p-1",
        canvas_revision=2,
        target_node_id="image-a",
        mode="incremental",
        status="running",
        summary_json={"target_node_ids": ["image-a", "image-b"]},
        credits_estimated=0,
        credits_spent=0,
        error=None,
        started_at=None,
        finished_at=None,
        created_at=None,
    )

    payload = serialize_run(run, [])

    assert payload["target_node_id"] == "image-a"
    assert payload["target_node_ids"] == ["image-a", "image-b"]
