from copy import deepcopy

from app.services.canvas_graph import graph_signatures


def test_prompt_resize_preserves_generation_cache_but_text_edits_invalidate_it():
    graph = {
        "nodes": [
            {"id": "text", "type": "prompt", "data": {"prompt": "雨夜庭院"}},
            {"id": "image", "type": "image_generation", "data": {"prompt": ""}},
        ],
        "edges": [{"id": "link", "source": "text", "target": "image"}],
    }
    before = graph_signatures(graph)
    resized = deepcopy(graph)
    resized["nodes"][0]["data"].update(width=460, height=360)
    assert graph_signatures(resized) == before
    resized["nodes"][0]["data"]["prompt"] = "清晨庭院"
    after = graph_signatures(resized)
    assert after["text"] != before["text"]
    assert after["image"] != before["image"]
