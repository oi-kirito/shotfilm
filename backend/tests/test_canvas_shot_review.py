from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from fastapi import HTTPException

from app.api import project_canvas
from app.schemas import ProjectCanvasIn
from app.services import canvas_runtime as runtime
from app.services.canvas_graph import graph_signatures


def shot(node_id, prompt="", **params):
    return {
        "id": node_id, "type": "video_generation",
        "data": {"label": "镜头 " + node_id, "prompt": prompt, "params": params},
    }


def edge(source, target, role=None):
    return {"id": f"{source}-{target}", "source": source, "target": target, "role": role}


async def review(monkeypatch, nodes, edges=()):
    body = ProjectCanvasIn(nodes=nodes, edges=edges)
    before = body.model_dump()
    own = AsyncMock(return_value=SimpleNamespace(id="film"))
    monkeypatch.setattr(project_canvas, "_own_project", own)
    user, session = object(), object()
    out = await project_canvas.check_canvas_shots("film", body, user, session)
    own.assert_awaited_once_with(session, user, "film")
    assert body.model_dump() == before
    return {item["id"]: item for item in out["items"]}


@pytest.mark.asyncio
async def test_review_attaches_only_complete_cue_ranges_and_keeps_the_silent_gap(monkeypatch):
    source = "[00:01.25 --> 00:02.50] 叶青（OS）：等我。\n△ 林默转头。\n4秒至6秒｜林默：慢点。"
    nodes = [
        {"id": "script", "type": "prompt", "data": {"prompt": source}},
        shot("timed", "场景：月台\n在场角色：林默、叶青", generate_audio=True, duration=8),
        shot("partial", source.replace("4秒至6秒｜", "00:04 "), generate_audio=True, duration=8),
        shot("shared", "0-4s 叶青：等我。林默：慢点。", generate_audio=True, duration=8),
        shot("plain", "叶青：00:15 到站。", generate_audio=True, duration=8),
        shot("srt", "【00:00:04,100 - 00:00:05,850】林默：慢点。", generate_audio=True, duration=8),
    ]
    out = await review(monkeypatch, nodes, [edge("script", "timed")])
    assert out["timed"]["lines"] == [
        {"speaker": "叶青", "text": "等我。", "kind": "inner", "planned": {"start": 1.25, "end": 2.5}},
        {"speaker": "林默", "text": "慢点。", "kind": "dialogue", "planned": {"start": 4, "end": 6}},
    ]
    assert out["srt"]["lines"][0]["planned"] == {"start": 4.1, "end": 5.85}
    for key in ("partial", "shared", "plain"):
        assert all("planned" not in line for line in out[key]["lines"])
    assert all(not row["warnings"] for row in out.values())


@pytest.mark.asyncio
async def test_plan_warns_about_rushed_lines_and_overlaps_even_if_total_speech_fits(monkeypatch):
    rows = [
        shot("rush", "0-1s 叶青：等一下，我的行李还放在车厢里。\n5-7s 林默：好。", generate_audio=True, duration=12),
        shot("overlap", "0-3s 叶青：等等。\n2-4s 林默：好。", generate_audio=True, duration=8),
        shot("reverse", "6-2s 叶青：等等。", generate_audio=True, duration=8),
        shot("short", "6.5s-8.1s 叶青：等等。", generate_audio=True, duration=6),
    ]
    out = await review(monkeypatch, rows)
    rushed = out["rush"]
    assert "第 1 句" in rushed["warnings"][0] and "只留了 1 秒" in rushed["warnings"][0]
    assert "min_duration" not in rushed and rushed["lines"][1]["planned"] == {"start": 5, "end": 7}
    assert "第 2 句" in out["overlap"]["warnings"][0] and "重叠" in out["overlap"]["warnings"][0]
    assert "结束时间" in out["reverse"]["warnings"][0]
    assert "8.1 秒" in out["short"]["warnings"][0] and out["short"]["min_duration"] == 9
    for key in ("overlap", "reverse", "short"):
        assert all("planned" not in line for line in out[key]["lines"])


@pytest.mark.asyncio
async def test_pasted_headers_drive_cut_cast_and_voice_without_writing_back_to_the_canvas(monkeypatch):
    nodes = [
        shot("previous", "场景：@土屋\n时段：日\n在场角色：林默、苏晚。"),
        {"id": "text", "type": "prompt", "data": {"prompt": (
            "**Scene:** @站台\nTime: 夜\nCharacters: @苏晚\nObjects: @背包, @车票\n"
            "林默：你往前走。\n苏晚（心声）：原来是他。\n苏晚：我到了。"
        )}},
        shot("current", "镜头慢慢推近。", generate_audio=True, duration=8),
    ]
    items = await review(monkeypatch, nodes, [edge("previous", "current", "tail_frame"), edge("text", "current")])
    current = items["current"]
    assert current["scene"] == "站台" and current["scene_time"] == "夜"
    assert current["transition"] == "换场，不接尾帧"
    assert current["characters"] == ["苏晚"]
    assert current["props"] == ["背包", "车票"]
    assert [(s["speaker"], s["kind"]) for s in current["lines"]] == [
        ("林默", "offscreen"), ("苏晚", "inner"), ("苏晚", "dialogue"),
    ]


@pytest.mark.asyncio
async def test_explicit_cast_wins_over_shared_notes_and_multiple_headings_do_not_assign_one_room(monkeypatch):
    nodes = [
        {"id": "text", "type": "prompt", "data": {"prompt": "场景：堂屋\n场景：车厢\n出镜角色：林默"}},
        shot("current", "林默：我在外面。", characters=["苏晚"], generate_audio=True),
        shot("blank", "场景（外景）：@站台。\n在场角色：无。\n林默：我在外面。", generate_audio=True),
    ]
    items = await review(monkeypatch, nodes, [edge("text", "current")])
    assert not items["current"]["scene"]
    assert items["current"]["characters"] == ["苏晚"]
    assert items["blank"]["scene"] == "站台"
    assert all(item["lines"][0]["kind"] == "offscreen" for item in items.values())


@pytest.mark.asyncio
async def test_check_separates_mouth_movements_and_skips_old_lines(monkeypatch):
    nodes = [
        shot("previous", "老人：这是前一段。", scene_key="home"),
        {"id": "old", "type": "prompt", "data": {"prompt": "台词（老人）：别念这句。"}},
        {"id": "ref", "type": "image_generation", "data": {"production_role": "character", "label": "角色 · 叶青"}},
        {"id": "now", "type": "prompt", "data": {"prompt": "林默（心声）：好久不见。\n火车广播：列车到站。"}},
        shot("current", "台词（叶青）：嗯\n老周：到了。", scene="车厢", scene_key="train",
             duration=8, generate_audio=True, characters=["林默", "叶青"], audio_mode="dialogue"),
        shot("workspace-video:clip:workbench", "其他剧本"),
    ]
    items = await review(monkeypatch, nodes, [
        edge("previous", "current", "tail_frame"), edge("old", "ref"),
        edge("ref", "current", "reference"), edge("now", "current"),
    ])
    assert list(items) == ["previous", "current"]
    current = items["current"]
    assert current["transition"] == "换场，不接尾帧"
    assert current["scene"] == "车厢"
    assert [(line["kind"], line["speaker"], line["text"]) for line in current["lines"]] == [
        ("inner", "林默", "好久不见。"), ("broadcast", "火车广播", "列车到站。"),
        ("dialogue", "叶青", "嗯"), ("offscreen", "老周", "到了。"),
    ]
    assert current["warnings"] == []


@pytest.mark.asyncio
async def test_scene_lighting_conflict_warns_in_review_and_before_generation_only_for_marked_variants(monkeypatch):
    photo = {"id": "platform", "type": "project_asset", "data": {"asset_kind": "scene", "label": "站台·日景"}}
    graph = {"nodes": [photo, shot("night", "场景：站台\n时段：夜"),
                       shot("day", "场景：站台\n时段：白天"), shot("plain", "场景：站台")],
             "edges": [edge("platform", target, "reference") for target in ("night", "day", "plain")]}
    items = await review(monkeypatch, graph["nodes"], graph["edges"])
    assert not items["day"]["warnings"] and not items["plain"]["warnings"]
    warning, = items["night"]["warnings"]
    assert "站台·日景" in warning and "夜" in warning and "时段" in warning
    assert items["night"]["reference_issues"][0]["edge"] == "platform-night"
    monkeypatch.setattr(runtime, "latest_successful_nodes", AsyncMock(return_value={}))
    preview = await runtime.preview_run(None, user_id="u", project_id="p", graph=graph,
                                        target_node_id="night", all_nodes=False)
    assert preview["reference_warnings"] == ["「镜头 night」" + warning]


@pytest.mark.asyncio
@pytest.mark.asyncio
@pytest.mark.parametrize(("script", "problem"), [
    ("场景：车厢\n时段：夜\n在场角色：林默", "车厢"),
    ("Scene: @站台\nTime of day: 白天", "白天"),
    ("场景：站台\n出镜角色：林默、叶青", "出镜"),
])
async def test_upstream_script_conflicts_show_source_in_review_and_submission_without_removing_text(monkeypatch, script, problem):
    old = {"id": "old", "type": "prompt", "data": {"label": "上场分镜", "prompt": script + "\n林默：再见。"}}
    new = shot("new", "场景：站台\n时段：夜晚\n在场角色：叶青\n叶青（心声）：别回头。", generate_audio=True)
    other = shot("other", "镜头推近。", generate_audio=True)
    graph = {"nodes": [old, new, other], "edges": [edge("old", "new"), edge("old", "other")]}
    items = await review(monkeypatch, graph["nodes"], graph["edges"])
    issue, = items["new"]["reference_issues"]
    warning = items["new"]["warnings"][issue["index"]]
    assert "上场分镜" in warning and problem in warning and issue["edge"] == "old-new"
    assert [v["text"] for v in items["new"]["lines"]] == ["再见。", "别回头。"]
    assert not items["other"].get("reference_issues")
    monkeypatch.setattr(runtime, "latest_successful_nodes", AsyncMock(return_value={}))
    preview = await runtime.preview_run(None, user_id="u", project_id="p", graph=graph,
                                        target_node_id="new", all_nodes=False)
    assert preview["reference_warnings"] == ["「镜头 new」" + warning]


@pytest.mark.asyncio
@pytest.mark.asyncio
@pytest.mark.parametrize("also_direct", [True, False])
async def test_first_frame_script_conflict_is_inspectable_but_cannot_detach_an_image_or_another_path(monkeypatch, also_direct):
    old = {"id": "old", "type": "prompt", "data": {"label": "上一场", "prompt": "场景：土屋\n时段：日"}}
    image = {"id": "img", "type": "image_generation", "data": {"label": "土屋首帧"}}
    current = shot("current", "场景：站台\n她看表。")
    edges = [edge("old", "img"), edge("img", "current", "first_frame")]
    if also_direct:
        edges.append(edge("old", "current"))
    items = await review(monkeypatch, [old, image, current], edges)
    issue, = items["current"]["reference_issues"]
    assert issue["source"] == "old" and not issue["edge"]
    assert "土屋" in items["current"]["warnings"][issue["index"]]
    edges[1]["role"] = "reference"
    assert not (await review(monkeypatch, [old, image, current], edges[:2]))["current"]["warnings"]


@pytest.mark.asyncio
async def test_video_uses_a_pasted_copy_of_the_connected_script_once_and_keeps_intentional_repeats(monkeypatch):
    script = "场景：站台\n时段：夜晚\n出镜角色：叶青、林默\n叶青：等等！\n叶青：等等！"
    old = {"id": "old", "type": "prompt", "data": {"prompt": script.replace("\n", "\r\n")}}
    for text in (script + "\n注：镜头推近。", "注：镜头推近。\n" + script):
        current = shot("a", text, generate_audio=True, duration=10)
        linked = [edge("old", "a")]
        item = (await review(monkeypatch, [old, current], linked))["a"]
        assert [v["text"] for v in item["lines"]] == ["等等！", "等等！"]
        assert item["warnings"] == []
        assert runtime._node_prompt("a", {"old": old, "a": current}, {"a": ["old"]}) == text
    assert runtime._node_prompt("a", {"old": old, "a": {**current, "type": "image_generation"}},
                                {"a": ["old"]}).startswith(old["data"]["prompt"])


@pytest.mark.asyncio
async def test_preview_flags_unassigned_spoken_lines_even_for_an_unlinked_target(monkeypatch):
    prompt = "场景：车厢\n在场角色：叶青、林默\n台词（指定说话人）：下一站见。"
    nodes = [shot("open", prompt, generate_audio=True), shot("silent", prompt, generate_audio=False),
             shot("fixed", prompt.replace("指定说话人", "叶青"), generate_audio=True),
             shot("inner", "心声：不能回头。", generate_audio=True),
             shot("radio", "广播：列车即将到站。", generate_audio=True)]
    items = await review(monkeypatch, nodes)
    assert not items["open"]["lines"][0]["speaker"]
    warning, = items["open"]["warnings"]
    assert "未指定说话人" in warning
    monkeypatch.setattr(runtime, "latest_successful_nodes", AsyncMock(return_value={}))
    for node in nodes:
        preview = await runtime.preview_run(None, user_id="u", project_id="p", graph={"nodes": nodes, "edges": []},
                                            target_node_id=node["id"], all_nodes=False)
        assert preview.get("reference_warnings", []) == (["「镜头 open」" + warning] if node["id"] == "open" else [])
    assert items["fixed"]["lines"] == [{"speaker": "叶青", "text": "下一站见。", "kind": "dialogue"}]


@pytest.mark.asyncio
async def test_run_preview_only_warns_for_conflicting_references_on_shots_being_rendered(monkeypatch):
    graph = {"nodes": [
        {"id": "room", "type": "project_asset", "data": {"asset_kind": "scene", "label": "老宅"}},
        {"id": "actor", "type": "project_asset", "data": {"asset_kind": "character", "label": "叶青"}},
        shot("current", "场景：站台\n在场角色：林默\n他抬头看表。"),
        shot("other", "场景：老宅\n在场角色：叶青"),
    ], "edges": [edge(s, t, "reference") for s in ("room", "actor") for t in ("current", "other")]}
    latest = AsyncMock(return_value={})
    monkeypatch.setattr(runtime, "latest_successful_nodes", latest)

    async def preview(target, force=False):
        return await runtime.preview_run(None, user_id="u", project_id="p", graph=graph,
                                         target_node_id=target, all_nodes=False, force_target=force)

    assert not (await preview("other")).get("reference_warnings")
    alert = (await preview("current"))["reference_warnings"]
    assert len(alert) == 2 and "站台" in alert[0] and "老宅" in alert[0] and "叶青" in alert[1]
    assert all("镜头 current" in line for line in alert)
    latest.return_value = {"current": {"status": "succeeded", "asset_ids": ["take"],
                                       "input_signature": graph_signatures(graph)["current"]}}
    assert not (await preview("current")).get("reference_warnings")
    assert (await preview("current", True))["reference_warnings"] == alert


@pytest.mark.asyncio
async def test_check_detects_wrong_actor_room_and_short_dialogue_window(monkeypatch):
    nodes = [
        {"id": "a", "type": "project_asset", "data": {"asset_kind": "character", "label": "林老头"}},
        {"id": "b", "type": "image_generation", "data": {"production_role": "scene", "label": "场景 · 土屋"}},
        shot("short", "叶青：明天早上八点半请到火车站的出口接我。", duration=2, scene="车厢",
             generate_audio=False, characters=["叶青"]),
    ]
    items = await review(monkeypatch, nodes, [edge("a", "short", "reference"), edge("b", "short", "reference")])
    item = items["short"]
    assert item["speech_seconds"] > item["duration"]
    warnings = "\n".join(item["warnings"])
    for clue in ("林老头", "土屋", "车厢", "时长", "音频"):
        assert clue in warnings
    assert [(r["edge"], r["source"], r["name"]) for r in item["reference_issues"]] == [
        ("a-short", "a", "林老头"), ("b-short", "b", "土屋"),
    ]
    for issue in item["reference_issues"]:
        assert issue["name"] in item["warnings"][issue["index"]]


@pytest.mark.asyncio
async def test_check_flags_wrong_props_only_against_explicit_lists_and_protects_numbered_references(monkeypatch):
    nodes = [
        {"id": "bag", "type": "project_asset", "data": {"asset_kind": "prop", "label": "道具 · 公文包"}},
        shot("other", "本镜道具：@雨伞"),
        shot("same", "本镜道具：@公文包、@雨伞"),
        shot("unknown", "走出车站。"),
        shot("anchor", "本镜道具：@雨伞"),
        shot("numbered", "请使用 <Picture 1> 的道具。", props=["雨伞"]),
    ]
    items = await review(monkeypatch, nodes, [
        edge("bag", n["id"], "first_frame" if n["id"] == "anchor" else "reference") for n in nodes[1:]
    ])
    assert "公文包" in "".join(items["other"]["warnings"])
    assert items["other"]["reference_issues"][0]["edge"] == "bag-other"
    for key in ("same", "unknown", "anchor"):
        assert not items[key]["warnings"] and not items[key].get("reference_issues")
    assert items["numbered"]["warnings"] and not items["numbered"].get("reference_issues")


@pytest.mark.asyncio
async def test_check_does_not_fabricate_cues_for_muted_or_compiled_shots(monkeypatch):
    nodes = [
        shot("silent", "台词（林默）：再见。", audio_mode="silent", duration=5),
        shot("song", "主唱：旧歌。", audio_mode="singing"),
        shot("tagged", "subject_definitions:\n<Subject 1>\n<d>[Chinese]等一下。</d>"),
        shot("view", "推近车窗。", scene="夜班列车", characters=["叶青"]),
    ]
    items = await review(monkeypatch, nodes)
    assert all(not item["lines"] for item in items.values())
    assert "无人声" in "".join(items["silent"]["warnings"])
    assert items["song"]["mode"] == "singing"
    assert items["tagged"]["mode"] == "compiled"
    assert not items["view"]["warnings"]


@pytest.mark.asyncio
async def test_review_matches_compiled_h3_turns_only_when_words_and_bindings_agree(monkeypatch):
    prompt = ("subject_definitions: <Subject 1> is 林默, the person in <Picture 1>. "
              "<Subject 2> is 叶青, the person in <Picture 2>.\nsummary: Two passengers.\n"
              "detailed_description: [Shot 1] Internal voice-over (S1) <d>[Chinese] 他来了。</d> "
              "<Subject 1> (S2) says <d>[Chinese] 你好吗？</d> "
              "<Subject 2> (S1) replies <d>[Chinese] 挺好。</d>\noverall_soundscape: Train.")
    params = dict(dialogue="叶青（心声）：他来了。\n林默：你好吗？\n叶青：挺好。", characters=["叶青", "林默"],
                  duration=10, generate_audio=True)
    items = await review(monkeypatch, [
        shot("ready", prompt, **params),
        shot("changed", prompt.replace("你好吗？", "路上还好吗？"), **params),
        shot("swapped", prompt.replace("<Subject 1> (S2)", "<Subject 2> (S2)"), **params),
        shot("silent", prompt, audio_mode="silent", **params),
    ])
    ready = items["ready"]
    assert ready["mode"] == "compiled" and ready["speech_seconds"] > 0 and not ready["warnings"]
    assert [(line["speaker"], line["kind"]) for line in ready["lines"]] == [
        ("叶青", "inner"), ("林默", "dialogue"), ("叶青", "dialogue"),
    ]
    for key in ("changed", "swapped", "silent"):
        assert not items[key]["lines"] and not items[key].get("can_enable_audio")
        assert items[key]["warnings"]
    assert "无人声" in "".join(items["silent"]["warnings"])


@pytest.mark.asyncio
@pytest.mark.parametrize("prefix", ["PA announcement", "Narration"])
async def test_compiled_public_voice_cannot_use_saved_character_timbre(monkeypatch, prefix):
    prompt = f"[Shot 1] {prefix} (S4) says <d>[Chinese] 请下车。</d>"
    item = (await review(monkeypatch, [shot("train", prompt, speaker="叶青", audio_mode="voiceover",
                                         dialogue="请下车。", generate_audio=True)]))["train"]
    assert not item["lines"] and "跳过旧音色" in "".join(item["warnings"])


@pytest.mark.asyncio
@pytest.mark.parametrize("prefix,kind", [("Off-screen voice", "offscreen"), ("Internal voice-over", "inner")])
async def test_compiled_explicit_offscreen_voice_overrides_visible_role_in_review(monkeypatch, prefix, kind):
    prompt = (f"integrated_multimodal_description: [Shot 1] {prefix} (S1) says "
              "<d>[Chinese] 你先走。</d>\noverall_soundscape: Rain.")
    items = await review(monkeypatch, [shot("voice", prompt, speaker="林默", dialogue="你先走。",
                                            characters=["林默"], generate_audio=True)])
    assert items["voice"]["lines"] == [{"speaker": "林默", "text": "你先走。", "kind": kind}]


@pytest.mark.asyncio
async def test_check_honors_the_runtime_tail_frame_decision(monkeypatch):
    nodes = [
        shot("a", characters=["甲"]),
        shot("b", characters=["乙"]),
        shot("c", characters=["乙"], continuity_reference=True),
        shot("d", characters=["乙"]),
    ]
    items = await review(monkeypatch, nodes, [
        edge("a", "b"), edge("b", "c", "tail_frame"), edge("c", "d", "tail_frame"),
    ])
    assert items["b"]["transition"] == "换人，不接尾帧"
    assert items["c"]["transition"] == "尾帧作参考图"
    assert items["d"]["transition"] == "尾帧接首帧"


@pytest.mark.asyncio
async def test_check_rejects_invalid_settings_on_a_linked_video(monkeypatch):
    broken = {"id": "broken", "type": "project_asset", "data": {"asset_kind": "video", "params": 123}}
    with pytest.raises(HTTPException) as exc:
        await review(monkeypatch, [broken, shot("next")], [edge("broken", "next", "tail_frame")])
    assert exc.value.status_code == 422
    assert "broken" in exc.value.detail


@pytest.mark.asyncio
async def test_check_displays_text_labels_and_bounds_extreme_duration(monkeypatch):
    node = shot("old", duration=10**400, scene_key=7)
    node["data"]["label"] = 4
    result = (await review(monkeypatch, [node]))["old"]
    assert (result["label"], result["scene"], result["duration"]) == ("4", "7", 0)


@pytest.mark.asyncio
async def test_check_rejects_cycles_before_traversal(monkeypatch):
    with pytest.raises(HTTPException) as exc:
        await review(monkeypatch, [shot("v"), shot("w")], [edge("v", "w"), edge("w", "v")])
    assert exc.value.status_code == 422
