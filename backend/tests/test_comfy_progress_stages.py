"""ComfyUI 多段采样的整体进度（11-23 U24 实测：第一段采样走完就 90%，第二段 + 解码停 6–10 分钟）。"""

from app.services.tasks import progress as P

# U24 双采工作流的骨架（节点 id / class_type / 连线和真实工作流一致，省掉无关参数）
U24 = {
    "1": {"class_type": "VAELoader", "inputs": {}},
    "2": {"class_type": "VAELoader", "inputs": {}},
    "4": {"class_type": "UNETLoader", "inputs": {}},
    "48": {"class_type": "LoraLoaderModelOnly", "inputs": {"model": ["4", 0]}},
    "49": {"class_type": "LoraLoaderModelOnly", "inputs": {"model": ["4", 0]}},
    "95": {"class_type": "MiniMaxH3AudioConditioningT8", "inputs": {"video_vae": ["1", 0]}},
    "8": {"class_type": "MiniMaxH3DualClockSamplerT8", "inputs": {"model": ["48", 0], "av_latent": ["95", 1]}},
    "9": {"class_type": "MiniMaxH3LearnedTwoPassParityPlanT8Advanced", "inputs": {"model": ["8", 0]}},
    "10": {"class_type": "BasicGuider", "inputs": {"model": ["8", 0], "conditioning": ["95", 0]}},
    "11": {"class_type": "RandomNoise", "inputs": {}},
    "12": {"class_type": "SamplerCustomAdvanced", "inputs": {
        "noise": ["11", 0], "guider": ["10", 0], "sampler": ["8", 1], "sigmas": ["9", 0], "latent_image": ["95", 1]}},
    "13": {"class_type": "MiniMaxH3LearnedLatentUpscaleT8Advanced", "inputs": {"av_latent": ["12", 1]}},
    "96": {"class_type": "MiniMaxH3AudioConditioningT8", "inputs": {"width": ["13", 1], "video_vae": ["1", 0]}},
    "15": {"class_type": "MiniMaxH3TwoPassLatentReconcileT8Advanced", "inputs": {
        "learned_latent": ["13", 0], "highres_template": ["96", 1], "positive": ["96", 0]}},
    "16": {"class_type": "MiniMaxH3TwoPassDetailMixerT8Advanced", "inputs": {"model": ["49", 0], "av_latent": ["15", 0]}},
    "17": {"class_type": "BasicGuider", "inputs": {"model": ["16", 0], "conditioning": ["15", 1]}},
    "19": {"class_type": "SamplerCustomAdvanced", "inputs": {
        "noise": ["11", 0], "guider": ["17", 0], "sampler": ["16", 1], "sigmas": ["16", 2], "latent_image": ["15", 0]}},
    "20": {"class_type": "MiniMaxH3AVDecodeT8", "inputs": {"av_latent": ["19", 0], "video_vae": ["1", 0]}},
    "106": {"class_type": "VRAMCleanup", "inputs": {"anything": ["20", 0]}},
    "21": {"class_type": "VHS_VideoCombine", "inputs": {"images": ["106", 0], "audio": ["20", 1]}},
}

ONE_PASS = {
    "1": {"class_type": "CheckpointLoaderSimple", "inputs": {}},
    "3": {"class_type": "KSampler", "inputs": {"model": ["1", 0], "positive": ["1", 1], "latent_image": ["5", 0]}},
    "5": {"class_type": "EmptyLatentImage", "inputs": {}},
    "8": {"class_type": "VAEDecode", "inputs": {"samples": ["3", 0], "vae": ["1", 2]}},
    "9": {"class_type": "SaveImage", "inputs": {"images": ["8", 0]}},
}

WF = "test-u24"


def _ev(kind, **data):
    return {"type": kind, "data": {"prompt_id": "p", **data}}


def _run(state, events):
    for t, event in events:
        P.note_comfy_event(state, event, t)
    return state


def _clear():
    for key in [k for k in P._comfy_stats if k.startswith(WF)]:
        P._comfy_stats.pop(key, None)


def test_plan_finds_two_samplers_in_order():
    plan = P.comfy_progress_plan(U24)
    assert plan["samplers"] == ["12", "19"]          # 8 只是 sampler 配置，不算
    assert plan["decoders"] == ["20"]
    assert plan["finishers"] == ["21"]
    assert plan["kind"] == "video"


def test_plan_single_pass_image():
    plan = P.comfy_progress_plan(ONE_PASS, "image")
    assert plan["samplers"] == ["3"]
    assert plan["decoders"] == ["8"] and plan["finishers"] == ["9"]
    assert P.comfy_sample_bands(1) == [(18.0, 85.0)]


def test_bands_two_segments():
    bands = P.comfy_sample_bands(2)
    assert bands[0] == (18.0, 55.0) and bands[1] == (55.0, 85.0)
    three = P.comfy_sample_bands(3)
    assert three[0][0] == 18.0 and three[-1][1] == 85.0


def test_whole_flow_progress_is_monotonic_and_never_stuck_at_90():
    _clear()
    plan = P.comfy_progress_plan(U24)
    state: dict = {}
    t0 = 1000.0
    timeline = [(t0, _ev("executing", node="95"))]
    t = t0 + 20
    timeline.append((t, _ev("executing", node="12")))
    for k in range(1, 5):
        t += 20
        timeline.append((t, _ev("progress", node="12", value=k, max=4)))
    t += 5
    timeline += [(t, _ev("executing", node="13")), (t + 10, _ev("executing", node="96")),
                 (t + 20, _ev("executing", node="19"))]
    t += 20
    for k in range(1, 6):
        t += 30
        timeline.append((t, _ev("progress", node="19", value=k, max=5)))
    timeline += [(t + 2, _ev("executing", node="20")), (t + 40, _ev("executing", node="21")),
                 (t + 50, _ev("executing", node=None))]
    end = t + 50

    seen = []
    current = 15
    clock = t0
    events = iter(sorted(timeline, key=lambda x: x[0]))
    pending = next(events, None)
    while clock <= end + 5:
        while pending and pending[0] <= clock:
            P.note_comfy_event(state, pending[1], pending[0])
            pending = next(events, None)
        progress, stage, info = P.comfy_stage_progress(
            plan, state, clock, workflow_key=WF, current=current, running_since=t0)
        assert progress >= current
        assert progress <= 97
        current = progress
        seen.append((clock, progress, stage, info))
        clock += 3

    stages = [s for _, _, s, _ in seen]
    assert any("第 1 段采样 2/4 步" in s for s in stages)
    assert any("第 2 段采样 3/5 步" in s for s in stages)
    assert any(s.startswith("正在解码视频") for s in stages)
    assert any(s.startswith("正在合成视频") for s in stages)
    # 第一段走完在 55 附近，绝不到 90
    first_done = [p for _, p, s, _ in seen if "第 1 段采样 4/4 步" in s]
    assert first_done and max(first_done) <= 55
    # 第二段期间在 55–85 之间持续上涨
    second = [p for _, p, s, _ in seen if s.startswith("第 2 段采样") and "/" in s]
    assert second[0] >= 55 and max(second) <= 85 and max(second) - second[0] >= 20
    # 解码期间 85–97
    decode = [p for _, p, s, _ in seen if s.startswith("正在解码") or s.startswith("正在合成")]
    assert min(decode) >= 85 and max(decode) <= 97
    # 不会连续很久停在同一个数（解码前）
    run, longest = 0, 0
    for a, b in zip(seen, seen[1:]):
        if b[0] > end - 50:
            break
        run = run + 3 if b[1] == a[1] else 0
        longest = max(longest, run)
    assert longest <= 40
    # 预计剩余时间：第一段期间要算上第二段和解码，整体递减
    eta_first = [i["progress_eta_sec"] for _, _, s, i in seen if s.startswith("第 1 段采样 2/4")]
    eta_second = [i["progress_eta_sec"] for _, _, s, i in seen if s.startswith("第 2 段采样 2/5")]
    assert eta_first and eta_second and min(eta_first) > max(eta_second)
    assert seen[-1][2] == "正在保存结果" and seen[-1][1] == 97


def test_single_segment_text_and_range():
    plan = P.comfy_progress_plan(ONE_PASS, "image")
    state = _run({}, [(0, _ev("executing", node="3")), (1, _ev("progress", node="3", value=10, max=20))])
    progress, stage, info = P.comfy_stage_progress(plan, state, 1.0, workflow_key=WF)
    assert stage == "图片采样 10/20 步"
    assert 18 + (85 - 18) * 0.5 - 1 <= progress <= 18 + (85 - 18) * 0.55
    assert info["progress_phase"]["count"] == 1


def test_decode_overdue_shows_slow_and_crawls_below_cap():
    _clear()
    plan = P.comfy_progress_plan(U24)
    state = _run({}, [
        (0, _ev("executing", node="12")), (10, _ev("progress", node="12", value=4, max=4)),
        (11, _ev("executing", node="19")), (20, _ev("progress", node="19", value=5, max=5)),
        (21, _ev("executing", node="20")),
    ])
    p1, s1, i1 = P.comfy_stage_progress(plan, state, 30.0, workflow_key=WF)
    assert s1 == "正在解码视频" and 85 <= p1 < 97 and not i1["progress_slow"]
    p2, s2, i2 = P.comfy_stage_progress(plan, state, 20 + 45 * 3, workflow_key=WF, current=p1)
    assert "比预计慢，请稍候" in s2 and i2["progress_slow"]
    assert p1 <= p2 < 97


def test_between_segments_is_second_segment_preparing():
    plan = P.comfy_progress_plan(U24)
    state = _run({}, [
        (0, _ev("executing", node="12")), (10, _ev("progress", node="12", value=4, max=4)),
        (11, _ev("executing", node="13")),
    ])
    progress, stage, _ = P.comfy_stage_progress(plan, state, 12.0, workflow_key=WF)
    assert stage == "第 2 段采样准备中" and progress == 55


def test_progress_state_event_is_understood():
    plan = P.comfy_progress_plan(U24)
    state = _run({}, [(0, {"type": "progress_state", "data": {"prompt_id": "p", "nodes": {
        "12": {"state": "finished", "value": 4, "max": 4, "node_id": "12"},
        "19": {"state": "running", "value": 2, "max": 5, "node_id": "19"},
    }}})])
    _, stage, _ = P.comfy_stage_progress(plan, state, 1.0, workflow_key=WF)
    assert stage.startswith("第 2 段采样 2/5 步")


def test_timing_recorded_and_used_for_eta():
    _clear()
    plan = P.comfy_progress_plan(U24)
    state = _run({}, [
        (0, _ev("executing", node="95")), (20, _ev("executing", node="12")),
        (40, _ev("progress", node="12", value=1, max=4)), (60, _ev("progress", node="12", value=2, max=4)),
        (80, _ev("progress", node="12", value=3, max=4)), (100, _ev("progress", node="12", value=4, max=4)),
        (120, _ev("executing", node="19")),
        (150, _ev("progress", node="19", value=1, max=5)), (180, _ev("progress", node="19", value=2, max=5)),
        (210, _ev("progress", node="19", value=3, max=5)), (240, _ev("progress", node="19", value=4, max=5)),
        (270, _ev("progress", node="19", value=5, max=5)),
        (272, _ev("executing", node="20")), (330, _ev("executing", node=None)),
    ])
    timing = P.comfy_timing(plan, state, 331.0, running_since=0.0)
    assert timing["prep"] == 20.0
    assert timing["segments"] == [100.0, 150.0]
    assert timing["steps"] == [20.0, 30.0]
    assert timing["decode"] == 60.0
    P.record_comfy_timing(WF, timing)
    assert P.comfy_stats_known(WF)
    assert P.expected_comfy_seconds(WF, "seg1") == 150.0
    assert P.expected_comfy_seconds(WF, "decode") == 60.0
    # 下一次刚开始准备时，预计剩余 ≈ 准备 + 两段 + 解码 + 保存
    fresh = _run({}, [(0, _ev("executing", node="95"))])
    _, _, info = P.comfy_stage_progress(plan, fresh, 0.0, workflow_key=WF, running_since=0.0)
    assert abs(info["progress_eta_sec"] - (20 + 100 + 150 + 60 + 5)) <= 2
    _clear()


def test_restart_of_step_counter_on_same_node_resets():
    state = _run({}, [(0, _ev("progress", node="12", value=3, max=4)), (5, _ev("progress", node="12", value=1, max=4))])
    assert state["steps"]["12"]["value"] == 1


def test_unknown_plan_falls_back_to_event_order():
    state = _run({}, [(0, _ev("progress", node="a", value=4, max=4)), (5, _ev("progress", node="b", value=1, max=5))])
    progress, stage, info = P.comfy_stage_progress(None, state, 6.0, workflow_key=WF)
    assert stage.startswith("第 2 段采样 1/5 步")
    assert progress >= 55
