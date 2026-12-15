"""11-26：有剧本的项目不放入门模板；没动过的入门 4 节点会被去掉，动过的保留。"""
import copy

from app.services.canvas_graph import starter_graph, strip_untouched_starter


def test_untouched_starter_is_removed():
    graph = starter_graph()
    graph["nodes"].append({"id": "ws", "type": "group", "data": {}})
    out = strip_untouched_starter(graph)
    assert [n["id"] for n in out["nodes"]] == ["ws"]
    assert out["edges"] == []


def test_starter_kept_when_prompt_written():
    graph = starter_graph()
    graph["nodes"][0]["data"]["prompt"] = "雨夜的老街"
    assert len(strip_untouched_starter(graph)["nodes"]) == 4


def test_starter_kept_when_linked_elsewhere():
    graph = starter_graph()
    graph["nodes"].append({"id": "clip-a", "type": "video_generation", "data": {}})
    graph["edges"].append({"id": "x", "source": "video-1", "target": "clip-a"})
    assert len(strip_untouched_starter(graph)["nodes"]) == 5


def test_starter_kept_when_already_ran():
    graph = copy.deepcopy(starter_graph())
    graph["nodes"][2]["data"]["status"] = "succeeded"
    assert len(strip_untouched_starter(graph)["nodes"]) == 4
