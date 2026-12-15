from app.api import project_canvas as pc


def _clip(cid, ep, x, y):
    return {"id": f"workspace-video:clip:{cid}", "type": "video_generation", "position": {"x": x, "y": y},
            "data": {"label": f"片段 {cid}", "workspace_episode_id": ep, "params": {}}}


def test_projected_clips_get_one_group_per_episode():
    g = {"nodes": [_clip("a", "e1", 100, 200), _clip("b", "e1", 700, 180), _clip("c", "e2", 0, 0)],
         "edges": [], "viewport": {}}
    out = pc.add_workspace_episode_groups(g, "16:9")
    groups = [n for n in out["nodes"] if n["type"] == "group"]
    assert len(groups) == 2 and out["nodes"][0]["type"] == "group"
    e1 = next(n for n in groups if n["data"]["workspace_episode_id"] == "e1")
    assert e1["id"].startswith(pc.WORKSPACE_NODE_PREFIX)
    assert set(e1["data"]["group_member_ids"]) == {"workspace-video:clip:a", "workspace-video:clip:b"}
    assert e1["position"] == {"x": 60.0, "y": 116.0}
    assert e1["data"]["width"] == 700 + 480 + 40 - 60 and e1["data"]["height"] == 200 + 270 + 40 - 116


def test_skip_when_user_group_already_covers():
    user_group = {"id": "group:mine", "type": "group", "position": {"x": 0, "y": 0},
                  "data": {"group_member_ids": ["workspace-video:clip:a"]}}
    g = {"nodes": [user_group, _clip("a", "e1", 0, 0)], "edges": [], "viewport": {}}
    out = pc.add_workspace_episode_groups(g)
    assert [n["id"] for n in out["nodes"]] == ["group:mine", "workspace-video:clip:a"]


def test_projected_group_is_stripped_on_save():
    g = pc.add_workspace_episode_groups({"nodes": [_clip("a", "e1", 0, 0)], "edges": [], "viewport": {}})
    stripped = pc.strip_workspace_media(g)
    assert not stripped["nodes"]
