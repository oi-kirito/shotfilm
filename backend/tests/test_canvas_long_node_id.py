"""11-25：工作台同步来的成片分组 id 超过 64 字，整张画布保存被 422 拒掉。"""
from app.schemas import ProjectCanvasIn


def test_canvas_accepts_workspace_episode_group_id():
    group = "workspace-video:group:episode:bb9b61c6-7029-4ddc-bad5-0e247355b4cb"
    clip = "workspace-video:clip:ae258af2-8f44-4dad-bfa6-62037642c061"
    assert len(group) > 64
    body = ProjectCanvasIn(
        nodes=[{"id": group, "type": "canvasNode", "data": {"nodeType": "group"}},
               {"id": clip, "type": "canvasNode", "data": {"nodeType": "video_generation"}}],
        edges=[{"id": f"workspace-edge:{group}:{clip}"[:128], "source": group, "target": clip}],
        revision=1,
    )
    assert body.nodes[0].id == group and body.edges[0].source == group
