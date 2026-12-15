"""衔接核验：核验结果怎么变成时间轴颜色、何时作废、排队合并、AI 复核解析（假模型，不打上游）。"""

from pathlib import Path
from types import SimpleNamespace

import pytest
from PIL import Image

from app.services import continuity as cont
from app.services import junction_frames as jf
from app.services import junction_verify as jv

PREV = {"video": "/static/p.mp4", "tail": "http://127.0.0.1:8100/static/p.jpg"}
CUR = {"video": "/static/c.mp4", "status": "ready", "submitted": True,
       "submitted_first_frame": "http://127.0.0.1:8100/static/p.jpg",
       "submitted_state_reference": "http://127.0.0.1:8100/static/p.jpg"}


def _verify(status, kind="cut", **extra):
    return {"status": status, "kind": kind, "video": CUR["video"], "prev_video": PREV["video"],
            "prev_tail": PREV["tail"], "message": extra.pop("message", ""), **extra}


# ---------------------------------------------------------------- continuity.current_verify
def test_current_verify_matches_or_goes_stale():
    ok = _verify("passed")
    assert cont.current_verify(ok, kind="cut", previous_media=PREV, current_media=CUR) is ok
    # 本镜重出
    assert cont.current_verify(ok, kind="cut", previous_media=PREV,
                               current_media={**CUR, "video": "/static/c2.mp4"})["status"] == "unverified"
    # 上一镜重出（尾帧地址没变也能发现）
    assert cont.current_verify(ok, kind="cut", previous_media={**PREV, "video": "/static/p2.mp4"},
                               current_media=CUR)["status"] == "unverified"
    # 用户改了衔接类型
    assert cont.current_verify(ok, kind="continuous", previous_media=PREV, current_media=CUR)["status"] == "unverified"
    # 没有都出片
    assert cont.current_verify(ok, kind="cut", previous_media={"video": ""}, current_media=CUR) is None


@pytest.mark.parametrize("kind", ["scene_change", "time_jump"])
def test_scene_change_with_videos_is_green_without_task(kind):
    out = cont.current_verify(None, kind=kind, previous_media=PREV, current_media=CUR)
    assert out["status"] == "passed" and out["method"] == "rule"


def _shot(transition=""):
    return {"scene_name": "旧书店", "scene_time": "夜", "transition_type": transition,
            "start_state": {"characters": [{"character_name": "林川", "position": "柜台后，坐在木凳上"}], "props": []},
            "end_state": {"characters": [{"character_name": "林川", "position": "柜台后，坐在木凳上"}], "props": []}}


def _report(verify, transition="cut"):
    return cont.boundary_report(prev_shots=[_shot()], cur_shots=[_shot(transition)],
                                previous_media=PREV, current_media=CUR, verify=verify)


def test_colors_follow_verify_result():
    assert _report(None)["status"] == "yellow" and _report(None)["status_text"] == "已出片，衔接画面未核验"
    assert _report(_verify("passed"))["status"] == "green"
    assert "抽帧核验通过" in _report(_verify("passed"))["status_text"]
    warn = _report(_verify("warn", message="光线或色调跳变：亮度差 30%"))
    assert warn["status"] == "yellow" and "光线或色调跳变" in warn["status_text"]
    failed = _report(_verify("failed", kind="continuous", message="首帧没接上上一镜：画面结构差 70%"),
                     transition="continuous")
    assert failed["status"] == "red" and "首帧没接上上一镜" in failed["status_text"]
    missing = _report(_verify("unavailable", message=jf.FFMPEG_MISSING_MESSAGE))
    assert missing["status"] == "yellow" and "没有可用的 ffmpeg" in missing["status_text"]


def test_review_conflicts_change_color():
    review_err = {"status": "conflicts", "conflicts": [{"severity": "error", "field": "持物"}]}
    assert _report(_verify("passed", review=review_err))["status"] == "red"
    review_warn = {"status": "conflicts", "conflicts": [{"severity": "warn", "field": "服装"}]}
    assert _report(_verify("passed", review=review_warn))["status"] == "yellow"
    assert _report(_verify("passed", review={"status": "ok", "conflicts": []}))["status"] == "green"


def test_boundary_kind_shared_with_report():
    verdict = cont.boundary_kind([_shot()], [_shot("continuous")])
    assert verdict["kind"] == "continuous"
    assert cont.boundary_kind([], [], override="time_jump")["source"] == "manual"
    assert cont.boundary_kind([], [], prev_key="3", cur_key="3")["kind"] == "continuous"
    assert cont.boundary_kind([], [])["kind"] == "cut"


# ---------------------------------------------------------------- 代码核验结论
def test_code_verdict_paths(tmp_path: Path):
    assert jv.code_verdict("scene_change")["status"] == "passed"
    assert jv.code_verdict("cut", ffmpeg_error=jf.FFMPEG_MISSING_MESSAGE)["status"] == "unavailable"
    assert jv.code_verdict("cut", frame_error="成片视频文件不存在")["status"] == "error"
    a, b = tmp_path / "a.jpg", tmp_path / "b.jpg"
    Image.new("RGB", (64, 36), (200, 40, 40)).save(a)
    Image.new("RGB", (64, 36), (40, 40, 200)).save(b)
    frames = (SimpleNamespace(path=a), SimpleNamespace(path=b))
    assert jv.code_verdict("continuous", frames)["status"] == "failed"


def test_summary_stage():
    assert jv.summary_stage({}) == "没有需要核验的衔接"
    text = jv.summary_stage({"a": {"status": "passed"}, "b": {"status": "warn"}, "c": {"status": "failed"},
                             "d": {"status": "unavailable"}, "e": {"status": "skipped"}})
    assert text == "衔接核验：1 处通过，1 处提醒，1 处没接上，1 处无法核验"


# ---------------------------------------------------------------- 排队 / 等落库
def test_merge_payload_dedupes_and_keeps_wait():
    first = jv.merge_payload(None, project_id="p", clip_ids=["c2", "c3"], wait={"c2": "/old.mp4"})
    merged = jv.merge_payload(first, project_id="p", clip_ids=["c3", "c5"], wait={"c5": ""})
    assert merged["clip_ids"] == ["c2", "c3", "c5"]
    assert merged["wait"] == {"c2": "/old.mp4", "c5": ""}
    assert merged["models"] == {}


def test_landed_waits_for_new_video():
    rendering = SimpleNamespace(video_status="rendering", video_url="/old.mp4")
    assert not jv.landed(rendering, "/old.mp4", 0)
    same = SimpleNamespace(video_status="ready", video_url="/old.mp4")
    assert not jv.landed(same, "/old.mp4", 0)
    assert jv.landed(same, "/old.mp4", jv.SAME_URL_ROUNDS)
    assert jv.landed(SimpleNamespace(video_status="ready", video_url="/new.mp4"), "/old.mp4", 0)
    assert jv.landed(SimpleNamespace(video_status="failed_hard", video_url=""), "/old.mp4", 0)
    assert jv.landed(None, "", 0)


@pytest.mark.asyncio
async def test_after_render_is_silent_under_pytest():
    ctx = SimpleNamespace(task=SimpleNamespace(payload={"clip_id": "c", "project_id": "p"}, user_id="u"),
                          session=None)
    await jv.after_render(ctx)  # pytest 下直接返回，不起后台任务、不碰数据库
    assert not jv._pending


@pytest.mark.asyncio
async def test_verify_boundary_skips_when_not_both_rendered(monkeypatch):
    async def inputs(_s, _p, clip):
        return {"prev": None, "clip": clip, "kind": "cut", "kind_label": "同场切镜",
                "prev_tail_raw": "", "prev_tail": "", "prev_video": "", "video": "/c.mp4"}

    monkeypatch.setattr(jv, "boundary_inputs", inputs)
    out = await jv.verify_boundary(None, SimpleNamespace(config_json={}), SimpleNamespace(id="c"))
    assert out["status"] == "skipped" and "都出片" in out["message"]


@pytest.mark.asyncio
async def test_verify_boundary_reuses_valid_result_and_keeps_review(monkeypatch):
    async def inputs(_s, _p, clip):
        return {"prev": None, "clip": clip, "kind": "cut", "kind_label": "同场切镜",
                "prev_tail_raw": "/static/p.jpg", "prev_tail": PREV["tail"], "prev_video": PREV["video"],
                "video": CUR["video"]}

    stored = {}

    async def store(_s, _p, clip_id, verify):
        stored[clip_id] = verify

    monkeypatch.setattr(jv, "boundary_inputs", inputs)
    monkeypatch.setattr(jv, "_store", store)
    monkeypatch.setattr(jf, "ffmpeg_message", lambda: jf.FFMPEG_MISSING_MESSAGE)
    existing = _verify("passed", review={"status": "ok", "conflicts": []})
    project = SimpleNamespace(config_json={"clip_junctions": {"c": {"verify": existing}}})
    assert await jv.verify_boundary(None, project, SimpleNamespace(id="c")) is existing and not stored
    out = await jv.verify_boundary(None, project, SimpleNamespace(id="c"), force=True)
    assert out["status"] == "unavailable" and "没有可用的 ffmpeg" in out["message"]
    assert out["review"] == existing["review"] and stored["c"] is out


# ---------------------------------------------------------------- AI 复核（假模型）
def test_parse_review():
    ok = jv.parse_review('{"ok": true, "summary": "一致", "conflicts": []}')
    assert ok["status"] == "ok" and ok["conflicts"] == []
    text = '```json\n{"ok": false, "conflicts": [{"field": "持物", "subject": "林川", "previous": "右手拿日记本",' \
           ' "current": "左手拿日记本", "severity": "error", "suggestion": "改回右手"},' \
           ' {"field": "发色", "severity": "maybe"}]}\n```'
    bad = jv.parse_review(text)
    assert bad["status"] == "conflicts" and len(bad["conflicts"]) == 2
    assert bad["conflicts"][0]["severity"] == "error" and bad["conflicts"][0]["field"] == "持物"
    assert bad["conflicts"][1] == {**bad["conflicts"][1], "field": "其他", "severity": "warn"}
    assert jv.parse_review("模型没按格式回")["status"] == "error"


def test_review_prompt_mentions_checks_and_ledger():
    prompt = jv.review_prompt("cut", "同场切镜", "林川：右手日记本")
    for word in ("服装", "持物", "左右关系", "姿态", "林川：右手日记本", "同场切镜"):
        assert word in prompt


def test_accepts_image():
    assert jv.accepts_image(SimpleNamespace(capabilities={"input_formats": ["text", "image"]}))
    assert not jv.accepts_image(SimpleNamespace(capabilities={"input_formats": ["text"]}))
    assert not jv.accepts_image(SimpleNamespace(capabilities=None))


@pytest.mark.asyncio
async def test_review_boundary_with_fake_model(monkeypatch, tmp_path):
    a, b = tmp_path / "a.jpg", tmp_path / "b.jpg"
    Image.new("RGB", (64, 36), (120, 90, 60)).save(a)
    Image.new("RGB", (64, 36), (120, 90, 60)).save(b)

    async def inputs(_s, _p, clip):
        return {"prev": None, "clip": clip, "kind": "cut", "kind_label": "同场切镜",
                "prev_tail_raw": "", "prev_tail": PREV["tail"], "prev_video": PREV["video"], "video": CUR["video"]}

    async def verify(_s, _p, _c, force=False):
        return _verify("passed", prev_frame_url="/static/a.jpg", cur_frame_url="/static/b.jpg")

    async def brief(_s, _c, _k):
        return "林川：右手日记本"

    stored = {}

    async def store(_s, _p, clip_id, value):
        stored[clip_id] = value

    from app.services import storage

    monkeypatch.setattr(jv, "boundary_inputs", inputs)
    monkeypatch.setattr(jv, "verify_boundary", verify)
    monkeypatch.setattr(jv, "_ledger_brief", brief)
    monkeypatch.setattr(jv, "_store", store)
    monkeypatch.setattr(storage, "local_path", lambda url: a if url.endswith("a.jpg") else b)
    calls = []

    async def fake_chat(client, *, model, messages, **kw):
        calls.append((model, messages))
        return SimpleNamespace(text='{"ok": false, "conflicts": [{"field": "持物", "subject": "林川", '
                                    '"previous": "右手日记本", "current": "左手日记本", "severity": "error"}]}')

    entry = SimpleNamespace(upstream_model="vision-x", model_str="grsai:vision-x", display_name="看图模型",
                            provider_key="grsai")
    out = await jv.review_boundary(None, SimpleNamespace(config_json={}), SimpleNamespace(id="c"),
                                   client=SimpleNamespace(enabled=True), entry=entry, chat=fake_chat)
    assert len(calls) == 1 and calls[0][0] == "vision-x"
    content = calls[0][1][0]["content"]
    assert [part["type"] for part in content] == ["text", "image_url", "image_url"]
    assert content[1]["image_url"]["url"].startswith("data:image/jpeg;base64,")
    assert out["review"]["status"] == "conflicts" and out["review"]["model_label"] == "看图模型"
    assert stored["c"]["review"]["conflicts"][0]["field"] == "持物"
    # 合到时间轴颜色：AI 复核有硬冲突 → 红
    assert _report(out)["status"] == "red"


@pytest.mark.asyncio
async def test_review_refuses_mock_client(monkeypatch):
    async def inputs(_s, _p, clip):
        return {"prev": None, "clip": clip, "kind": "cut", "kind_label": "同场切镜",
                "prev_tail_raw": "", "prev_tail": "", "prev_video": "/p.mp4", "video": "/c.mp4"}

    monkeypatch.setattr(jv, "boundary_inputs", inputs)
    with pytest.raises(jv.ReviewUnavailable) as exc:
        await jv.review_boundary(None, SimpleNamespace(config_json={}), SimpleNamespace(id="c"),
                                 client=SimpleNamespace(enabled=False), entry=SimpleNamespace(upstream_model="m"))
    assert "演示模式" in str(exc.value)
