"""人物一致性检查：服装签名、比对结论、结论作废、AI 复核解析（合成图片 + 假抽帧 / 假模型，不起 ffmpeg、不打上游）。"""

import asyncio
from types import SimpleNamespace

from PIL import Image, ImageDraw

from app.services import character_check as cc
from app.services import character_frames as cf
from app.services import junction_frames as jf

INDIGO = (46, 58, 92)      # 靛蓝上衣
CHARCOAL = (58, 58, 60)    # 炭灰裤
RED = (170, 40, 40)
GRAY_ROBE = (70, 70, 72)
SKIN = (214, 176, 150)


def ref_sheet(top=INDIGO, bottom=CHARCOAL) -> Image.Image:
    """白底定妆图：左边大头像 + 右边三张全身（头 / 上身 / 下身）。"""
    im = Image.new("RGB", (840, 470), (255, 255, 255))
    d = ImageDraw.Draw(im)
    d.ellipse((60, 60, 260, 300), fill=SKIN)
    d.rectangle((40, 300, 300, 460), fill=top)
    for x in (380, 540, 700):
        d.ellipse((x + 15, 10, x + 55, 60), fill=SKIN)
        d.rectangle((x, 62, x + 70, 230), fill=top)
        d.rectangle((x + 5, 232, x + 65, 440), fill=bottom)
        d.rectangle((x + 5, 440, x + 65, 460), fill=(20, 20, 20))
    return im


def scene(color=(60, 45, 35)) -> Image.Image:
    im = Image.new("RGB", (480, 270), color)
    ImageDraw.Draw(im).rectangle((0, 200, 480, 270), fill=(40, 40, 44))
    return im


def frame(top=INDIGO, bottom=CHARCOAL, bg=(60, 45, 35)) -> Image.Image:
    """竖屏画面：暖褐背景 + 一个人（上衣 / 下装两种颜色）。"""
    im = Image.new("RGB", (270, 480), bg)
    d = ImageDraw.Draw(im)
    d.rectangle((0, 380, 270, 480), fill=(40, 40, 44))
    d.ellipse((115, 90, 155, 140), fill=SKIN)
    d.rectangle((100, 142, 170, 250), fill=top)
    d.rectangle((105, 252, 165, 400), fill=bottom)
    return im


def _check(frames, scenes=None, top=INDIGO, bottom=CHARCOAL):
    return cf.check_images([{"asset_id": "a1", "name": "林川", "image": ref_sheet(top, bottom)}], frames,
                           [scene()] if scenes is None else scenes)


# ---------------------------------------------------------------- 纯算法
def test_signature_finds_figures_and_colors():
    sig = cf.garment_signature(ref_sheet())
    assert sig.figures == 3 and not sig.fallback
    upper = next(b for b in sig.bands if b["band"] == "upper")
    lower = next(b for b in sig.bands if b["band"] == "lower")
    assert 235 <= upper["hue"] <= 300 and upper["chroma"] >= cf.CHROMA_MIN
    assert lower["chroma"] < cf.CHROMA_MIN          # 炭灰裤：没有区分度
    assert upper["name"].endswith("蓝色")


def test_same_outfit_passes():
    out = _check([frame() for _ in range(5)])
    assert out["status"] == "passed", out["message"]
    assert out["characters"][0]["status"] == "passed"


def test_changed_color_is_warn_not_red():
    out = _check([frame(top=RED, bottom=RED) for _ in range(5)])
    assert out["status"] == "warn"
    assert "林川" in out["message"] and "看不到" in out["message"]


def test_gray_robe_instead_of_indigo_jacket_is_warn():
    out = _check([frame(top=GRAY_ROBE, bottom=GRAY_ROBE) for _ in range(5)])
    assert out["status"] == "warn"


def test_color_common_in_scene_is_unknown():
    brown = (110, 80, 55)
    out = cf.check_images([{"asset_id": "a2", "name": "老周", "image": ref_sheet(brown, brown)}],
                          [frame(top=brown, bottom=brown, bg=brown) for _ in range(5)], [scene(brown)])
    assert out["status"] == "unknown"
    assert "场景" in out["characters"][0]["message"]


def test_dark_and_leaked_frames_are_skipped():
    dark = Image.new("RGB", (270, 480), (6, 6, 8))
    leak = ref_sheet().resize((270, 150))
    out = _check([dark, leak, frame(), frame(), frame()])
    reasons = [f["reason"] for f in out["frames"]]
    assert "画面太暗" in reasons[0] and "定妆图" in reasons[1]
    assert out["frames"][1].get("leak") is True
    assert out["status"] == "passed"
    assert "1 帧疑似混入定妆图" in out["message"]


def test_all_frames_dark_is_unknown():
    dark = Image.new("RGB", (270, 480), (6, 6, 8))
    assert _check([dark] * 5)["status"] == "unknown"


def test_present_in_two_frames_is_enough():
    empty = scene().resize((270, 480))
    assert _check([frame(), empty, frame(), empty, empty])["status"] == "passed"
    assert _check([frame(), empty, empty, empty, empty])["status"] == "warn"


def test_no_scene_needs_stronger_color():
    out = _check([frame() for _ in range(5)], scenes=[])
    upper = out["characters"][0]["bands"][0]
    assert upper["scene_ratio"] is None
    assert out["status"] in ("passed", "unknown")    # 靛蓝彩度不到 8 时判断不了，但绝不报存疑


def test_no_characters_is_skipped():
    assert cf.check_images([], [frame()], [])["status"] == "skipped"


def test_sample_times_are_stable():
    a = cf.sample_times(8.0, "/static/x.mp4")
    assert a == cf.sample_times(8.0, "/static/x.mp4")
    assert a[0] == ("head", 0.0) and a[-1][0] == "tail" and len(a) == 5
    assert all(0 < t < 8 for k, t in a[1:-1])
    assert cf.sample_times(0.3, "/static/x.mp4") == [("head", 0.0), ("tail", 0.3)]
    cmd = cf.build_seek_cmd("ffmpeg", "in.mp4", "out.jpg", 2.5)
    assert cmd[cmd.index("-ss") + 1] == "2.500" and cmd.index("-ss") < cmd.index("-i")


def test_lab_roundtrip_and_names():
    lab = cf.rgb_to_lab(*INDIGO)
    assert cf.lab_to_hex(lab) == "#2e3a5c"
    assert cf.color_name(cf.rgb_to_lab(20, 20, 20)) == "黑色"
    assert cf.color_name(cf.rgb_to_lab(*RED)).endswith("红色")


# ---------------------------------------------------------------- 数据库层（不连库）
INPUTS = {"characters": [{"asset_id": "a1", "name": "林川", "image_url": "/static/ref.png"}],
          "scenes": [{"asset_id": "s1", "name": "旧书店", "image_url": "/static/scene.png"}],
          "video": "/static/v.mp4", "duration": 5.0}


def _opener(url):
    return {"/static/ref.png": ref_sheet(), "/static/scene.png": scene()}.get(url) or frame()


def _grabber(video, duration):
    return [cf.Grabbed(kind=k, at=t, url=f"/static/f{i}.jpg", path=None)
            for i, (k, t) in enumerate(cf.sample_times(duration, video))]


def test_run_code_check_with_fakes():
    out = cc.run_code_check(INPUTS, grabber=_grabber, opener=_opener)
    assert out["status"] == "passed"
    assert [f["url"] for f in out["frames"]][0] == "/static/f0.jpg"
    assert out["characters"][0]["image_url"] == "/static/ref.png"


def test_run_code_check_frame_error():
    def broken(video, duration):
        raise jf.FrameError("成片视频文件不存在")
    assert cc.run_code_check(INPUTS, grabber=broken, opener=_opener)["status"] == "error"


def test_effective_goes_stale_and_merges_review():
    target = cc.target_of(INPUTS)
    check = {**target, "status": "warn", "message": "林川：上身的深蓝色看不到"}
    assert cc.effective(check, target)["status"] == "warn"
    # 成片变了 / 定妆图变了 → 未检查
    assert cc.effective(check, cc.target_of({**INPUTS, "video": "/static/v2.mp4"}))["status"] == "unchecked"
    new_ref = {**INPUTS, "characters": [{**INPUTS["characters"][0], "image_url": "/static/ref2.png"}]}
    assert cc.effective(check, cc.target_of(new_ref))["status"] == "unchecked"
    # AI 复核说没问题 → 通过；说有问题 → 存疑
    ok = cc.effective({**check, "review": {"status": "ok", "summary": "一致"}}, target)
    assert ok["status"] == "passed" and ok["code_status"] == "warn"
    bad = cc.effective({**check, "status": "passed", "review": {"status": "conflicts", "summary": "林川穿成了长袍"}}, target)
    assert bad["status"] == "warn" and "长袍" in bad["message"]
    # 忽略只对同一个签名有效
    sig = cc.signature_of(target)
    assert cc.effective({**check, "ignored": sig}, target)["status"] == "ignored"
    assert cc.effective({**check, "ignored": "old"}, target)["status"] == "warn"
    # 没有成片 / 没有角色
    assert cc.effective(None, cc.target_of({**INPUTS, "video": ""}))["status"] == "skipped"
    assert cc.effective(None, cc.target_of({**INPUTS, "characters": []}))["status"] == "skipped"


def test_check_clip_stores_and_reuses(monkeypatch):
    project = SimpleNamespace(id="p1", config_json={})
    clip = SimpleNamespace(id="c1", video_url="/static/v.mp4", duration_sec=5.0)

    async def inputs(session, project, clip):
        return dict(INPUTS)

    class Session:
        async def flush(self):
            pass

    calls = []

    def grabber(video, duration):
        calls.append(video)
        return _grabber(video, duration)

    monkeypatch.setattr(cc, "clip_inputs", inputs)
    view = asyncio.run(cc.check_clip(Session(), project, clip, grabber=grabber, opener=_opener))
    assert view["status"] == "passed" and view["valid"]
    assert project.config_json[cc.CONFIG_KEY]["c1"]["method"] == "code"
    asyncio.run(cc.check_clip(Session(), project, clip, grabber=grabber, opener=_opener))
    assert len(calls) == 1      # 结论还算数：不重复抽帧
    asyncio.run(cc.check_clip(Session(), project, clip, force=True, grabber=grabber, opener=_opener))
    assert len(calls) == 2


def test_parse_review():
    text = ('好的 {"ok": false, "summary": "林川服装不一致", "characters": [{"name": "林川", "present": true, '
            '"issues": [{"field": "服装", "expected": "靛蓝短褐", "actual": "深灰长袍", "severity": "error"}]}, '
            '{"name": "老周", "present": false, "issues": []}]}')
    out = cc.parse_review(text)
    assert out["status"] == "conflicts" and out["conflicts"][0]["actual"] == "深灰长袍"
    assert out["absent"] == ["老周"]
    assert cc.parse_review('{"ok": true, "characters": []}')["status"] == "ok"
    assert cc.parse_review("not json")["status"] == "error"


def test_review_calls_model_once_with_fakes(monkeypatch):
    project = SimpleNamespace(id="p1", config_json={})
    clip = SimpleNamespace(id="c1", video_url="/static/v.mp4", duration_sec=5.0)

    async def inputs(session, project, clip):
        return dict(INPUTS)

    class Session:
        async def flush(self):
            pass

    monkeypatch.setattr(cc, "clip_inputs", inputs)
    monkeypatch.setattr(cc.cf, "grab_frames", _grabber)
    monkeypatch.setattr(cc.jf, "ffmpeg_message", lambda: None)
    sent = []

    async def chat(client, *, model, messages, **kw):
        sent.append(messages)
        return SimpleNamespace(text='{"ok": false, "summary": "林川穿成了长袍", "characters": [{"name": "林川", '
                                    '"present": true, "issues": [{"field": "服装", "expected": "短褐", '
                                    '"actual": "长袍", "severity": "error"}]}]}')

    entry = SimpleNamespace(upstream_model="m", model_str="grsai:m", display_name="看图模型", provider_key="x")
    view = asyncio.run(cc.review_clip(Session(), project, clip, client=SimpleNamespace(enabled=True), entry=entry,
                                      chat=chat, opener=_opener))
    assert len(sent) == 1
    images = [p for p in sent[0][0]["content"] if p["type"] == "image_url"]
    assert len(images) == 1 + 4      # 1 张定妆图 + 最多 4 帧
    assert view["status"] == "warn" and view["review"]["status"] == "conflicts"


def test_review_refuses_mock_channel():
    project = SimpleNamespace(id="p1", config_json={})
    clip = SimpleNamespace(id="c1", video_url="/static/v.mp4", duration_sec=5.0)

    async def run():
        orig = cc.clip_inputs

        async def inputs(session, project, clip):
            return dict(INPUTS)

        cc.clip_inputs = inputs
        try:
            await cc.review_clip(None, project, clip, client=SimpleNamespace(enabled=False),
                                 entry=SimpleNamespace(provider_key="x"))
        except cc.ReviewUnavailable as exc:
            return str(exc)
        finally:
            cc.clip_inputs = orig
        return ""

    assert "演示模式" in asyncio.run(run())


def test_merge_payload_and_landed():
    p = cc.merge_payload({"clip_ids": ["a"], "wait": {"a": "/old.mp4"}}, project_id="p", clip_ids=["b", "a"],
                         wait={"b": "/old2.mp4"})
    assert p["clip_ids"] == ["a", "b"] and p["wait"] == {"a": "/old.mp4", "b": "/old2.mp4"}
    clip = SimpleNamespace(video_status="ready", video_url="/new.mp4")
    assert cc.landed(clip, "/old.mp4", 0) and not cc.landed(clip, "/new.mp4", 0) and cc.landed(clip, "/new.mp4", 3)
    assert cc.summary_stage({"a": {"status": "passed"}, "b": {"status": "warn"}}) == "人物一致性：1 段一致，1 段存疑"
