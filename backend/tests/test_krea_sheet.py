import json
from pathlib import Path

import pytest

from app.services.krea_sheet import build_sheet


@pytest.mark.parametrize("tier,width,height", [("1K", 1536, 864), ("2K", 2048, 1152), ("4K", 2048, 1152)])
def test_sheet(tier, width, height):
    template = json.loads((Path(__file__).parents[1] / "workflows/krea2/character.api.json").read_text("utf8"))
    prompt = "【主体】戴眼镜的白发女性\n【风格】水彩"
    graph = build_sheet(template, prompt, tier, 123)
    params = graph["2"]["inputs"]
    assert (params["宽度"], params["高度"]) == (width, height)
    assert prompt in params["正面提示词"] and "半写实" not in params["正面提示词"]
    assert template["2"]["inputs"]["正面提示词"] == ""
    assert graph["3"]["inputs"]["随机种"] == 123
    assert graph["3"]["inputs"]["步数"] == 10
    assert graph["1"]["inputs"]["LoRA_3_强度"] == 0.45
    assert graph["1"]["inputs"]["LoRA_4_强度"] == 0.32
    if tier != "4K":
        assert len(graph) == 4
        return
    samplers = [n["inputs"] for n in graph.values() if n["class_type"] == "KSampler"]
    assert [(s["steps"], s["denoise"]) for s in samplers] == [(3, 0.17)] * 6 + [(5, 0.22)] * 3
    assert all(prompt in n["inputs"]["text"] for n in graph.values() if n["class_type"] == "CLIPTextEncode")
    assert [i for i, n in graph.items() if n["class_type"] == "SaveImage"] == ["4"]
    reachable = set()

    def visit(i):
        if i in reachable:
            return
        reachable.add(i)
        for v in graph[i]["inputs"].values():
            if isinstance(v, list):
                visit(v[0])

    visit("4")
    assert reachable == set(graph)
    assert any(n["inputs"].get("width") == 3840 and n["inputs"]["height"] == 2160 for n in graph.values())
