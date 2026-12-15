"""打磨 13 后端收尾：拆镜进度说人话、角色上传的声音做出片参考、防连点 / 日志降噪等纯函数。

全部用替身，不调用任何模型 / 云机接口，不花钱。
"""
import asyncio
import logging
from pathlib import Path
from types import SimpleNamespace

import pytest

from app.api import comfyui as comfy_api
from app.api import projects as projects_api
from app.services import log_quiet, storage, task_recovery, voice_ref
from app.services.project_config import reload_config
from app.services.tasks.context import HandlerError
from app.services.tasks.handlers import comic


INTERNAL = ("原文动作或信息遗漏", "台词遗漏或改写", "production_group", "覆盖校验", "改写：")
ISSUES = [
    "原文动作或信息遗漏、改写：日内北凉王府正厅",
    "原文动作或信息遗漏、改写：出场人物徐凤年袁南霆",
    "徐凤年的台词遗漏或改写：你来了",
]


# ---------------------------------------------------------------- 1. 拆镜重试 / 失败的话

@pytest.mark.parametrize("issues,has_shots,expect", [
    (ISSUES[:2], True, "有 2 处原文没写进分镜"),
    (ISSUES[2:], True, "漏了 1 句台词"),
    (ISSUES, True, "漏了 1 句台词、2 处原文"),
    ([], False, "没拆出镜头"),
    (["每个真人分镜组须含 4–5 镜，镜头时长合计必须为 15 秒"], True, "分组时长"),
])
def test_retry_stage_plain(issues, has_shots, expect):
    text = comic.storyboard_retry_stage(issues, has_shots=has_shots, index=1, total=5)
    assert text.startswith("正在拆镜 1/5：")
    assert expect in text
    assert len(text) <= comic.STORYBOARD_STAGE_MAX
    assert not any(word in text for word in INTERNAL)


def test_retry_stage_length_cap_large_numbers():
    many = ["原文动作或信息遗漏、改写：" + "很长的原文" * 20] * 123 + ["某某的台词遗漏或改写：" + "台词" * 30] * 45
    text = comic.storyboard_retry_stage(many, has_shots=True, index=123, total=456)
    assert len(text) <= comic.STORYBOARD_STAGE_MAX
    assert not any(word in text for word in INTERNAL)


def test_retry_reason_for_log_unchanged():
    # 日志 / 发给模型的原话不变（d03 的测试也锁着）
    assert comic._storyboard_retry_reason(ISSUES, has_shots=True).startswith("原文动作或信息遗漏")


@pytest.mark.parametrize("whole", [False, True])
def test_coverage_message_plain(whole):
    text = comic.storyboard_coverage_message(ISSUES, whole=whole)
    assert "拆短" in text or "短一点" in text
    assert ("生成分镜" in text) == whole  # 分段的「再点一次会怎样」由外层统一补
    assert not any(word in text for word in INTERNAL)
    assert "日内北凉王府正厅" not in text


def test_coverage_error_still_handler_error_and_wrapped():
    exc = comic.StoryboardCoverageError(comic.storyboard_coverage_message(ISSUES))
    assert isinstance(exc, HandlerError)
    comic._storyboard_mark_partial_failure(exc, 0, 5, 0)
    assert str(exc).startswith("拆到第 1/5 段失败：这一段")
    assert "拆分镜" in str(exc) and "原文动作" not in str(exc)


# ---------------------------------------------------------------- 2. 角色上传的声音

def _asset(**kw):
    base = dict(name="徐凤年", audio_url=None, audio_asset_id=None, voice_key="zh_male_x")
    base.update(kw)
    return SimpleNamespace(**base)


def test_uploaded_voice_rules():
    assert voice_ref.uploaded_voice_url(_asset(audio_url="/static/uploads/u/up_1.mp3")) == "/static/uploads/u/up_1.mp3"
    assert voice_ref.uploaded_voice_url(_asset(audio_url="https://cdn.example.com/a.m4a")) == "https://cdn.example.com/a.m4a"
    # TTS 配音结果不算上传
    assert voice_ref.uploaded_voice_url(_asset(audio_url="/static/uploads/u/up_1.mp3", audio_asset_id="a1")) is None
    assert voice_ref.uploaded_voice_url(_asset(audio_url="/static/generated/u/voice_abc.mp3")) is None
    assert voice_ref.uploaded_voice_url(_asset()) is None
    assert voice_ref.voice_ref_source(_asset(audio_url="/static/uploads/u/up_1.mp3")) == "upload"
    assert voice_ref.voice_ref_source(_asset()) == "voice"
    assert voice_ref.voice_ref_source(_asset(voice_key=None)) is None


async def _direct(fn, *args, **kwargs):
    return fn(*args, **kwargs)


def test_uploaded_voice_missing_file(monkeypatch, tmp_path):
    monkeypatch.setattr(storage, "static_root", lambda: tmp_path)
    asset = _asset(audio_url="/static/uploads/u/gone.mp3")
    with pytest.raises(voice_ref.UploadedVoiceError) as err:
        asyncio.run(voice_ref.uploaded_voice_ref(None, asset, public=False, run_in_thread=_direct))
    assert str(err.value) == voice_ref.UPLOADED_VOICE_MISSING


def test_uploaded_voice_inline_and_cut_fail(monkeypatch, tmp_path):
    monkeypatch.setattr(storage, "static_root", lambda: tmp_path)
    f = tmp_path / "uploads" / "u" / "up_1.mp3"
    f.parent.mkdir(parents=True)
    f.write_bytes(b"ID3fake")
    seen = []
    monkeypatch.setattr(storage, "voice_sample_data_url", lambda path, **kw: seen.append(path) or "data:audio/mpeg;base64,QUJD")
    asset = _asset(audio_url="/static/uploads/u/up_1.mp3")
    out = asyncio.run(voice_ref.uploaded_voice_ref(None, asset, public=False, run_in_thread=_direct))
    assert out == "data:audio/mpeg;base64,QUJD" and seen == [f]
    # 截取失败：报人话，不换别的声音
    monkeypatch.setattr(storage, "voice_sample_data_url", lambda path, **kw: None)
    import app.services.video_concat as vc
    monkeypatch.setattr(vc, "ffmpeg_missing_message", lambda *a, **k: None)
    with pytest.raises(voice_ref.UploadedVoiceError) as err:
        asyncio.run(voice_ref.uploaded_voice_ref(None, asset, public=False, run_in_thread=_direct))
    assert "重新上传或改选音色" in str(err.value)


def test_uploaded_voice_public(monkeypatch, tmp_path):
    monkeypatch.setattr(storage, "static_root", lambda: tmp_path)
    f = tmp_path / "uploads" / "u" / "up_1.mp3"
    f.parent.mkdir(parents=True)
    f.write_bytes(b"ID3fake")
    monkeypatch.setattr(storage, "voice_sample_data_url", lambda path, **kw: "data:audio/mpeg;base64,QUJD")
    asset = _asset(audio_url="/static/uploads/u/up_1.mp3")
    settings = SimpleNamespace(public_base_url="http://127.0.0.1:8000")
    monkeypatch.setattr(voice_ref, "get_settings", lambda: settings)
    with pytest.raises(voice_ref.UploadedVoiceError) as err:
        asyncio.run(voice_ref.uploaded_voice_ref(None, asset, public=True, run_in_thread=_direct))
    assert "PUBLIC_BASE_URL" in str(err.value)
    settings.public_base_url = "https://film.example.com"
    monkeypatch.setattr(storage, "absolute_url", lambda p: "https://film.example.com" + p)
    url = asyncio.run(voice_ref.uploaded_voice_ref(None, asset, public=True, run_in_thread=_direct))
    assert url.startswith("https://film.example.com/static/generated/_voice_ref_cache/clip_") and url.endswith(".mp3")
    saved = tmp_path / url.split("/static/", 1)[1]
    assert saved.read_bytes() == b"ABC"


# ---------------------------------------------------------------- 3. 前任留下的纯函数

def test_duplicate_task_reason():
    run = lambda tt, **payload: SimpleNamespace(task_type=tt, payload=payload)
    assert projects_api.duplicate_task_reason("analyze", []) is None
    assert "不用再点" in projects_api.duplicate_task_reason("analyze", [run("analyze_script")])
    assert projects_api.duplicate_task_reason("storyboard", [run("generate_storyboard")])
    assert projects_api.duplicate_task_reason("storyboard", [run("render_episode")]) is None
    assert projects_api.duplicate_task_reason("storyboard", [run("render_episode")], force=True)
    assert projects_api.duplicate_task_reason("asset", [run("extract_assets", asset_ids=["a"])], asset_id="a")
    assert projects_api.duplicate_task_reason("asset", [run("extract_assets", asset_ids=["b"])], asset_id="a") is None
    assert projects_api.duplicate_task_reason("clip_prompt", [run("generate_clip_prompt", clip_ids=["c1"])], clip_ids=["c1", "c2"])
    assert projects_api.duplicate_task_reason("clip_prompt", [run("generate_clip_prompt", clip_ids=["c3"])], clip_ids=["c1"]) is None


def test_startup_recently_sent():
    now = 1000.0
    assert comfy_api.startup_recently_sent(None, {}, now) is None
    assert comfy_api.startup_recently_sent(now - 5, {"stopped": True}, now) == 5
    assert comfy_api.startup_recently_sent(now - 60, {"stopped": False}, now) == 60
    assert comfy_api.startup_recently_sent(now - 60, {"stopped": True}, now) is None
    assert comfy_api.startup_recently_sent(now - 999, {"stopped": False}, now) is None


def test_summary_text():
    assert task_recovery.summary_text({"failed": 1, "requeued": 2, "uncertain": 0}) == "判失败（可点重试）1 条、重新排队 2 条"


def test_storyboard_partial_next_step():
    # q1126p4：没断点时只说「处理后再点生成分镜」，不再写「这一集还没有拆好的段」（已有分镜时会误导）
    assert comic.storyboard_partial_next_step(None) == "按上面的原因处理后再点「拆分镜」"
    text = comic.storyboard_partial_next_step({"available": True, "done": 3, "total": 5})
    assert "3/5" in text and "剩下的 2 段" in text


def test_media_requests_not_logged():
    flt = log_quiet.RepeatGetFilter("access")
    rec = lambda path, code: logging.LogRecord("uvicorn.access", logging.INFO, "", 0,
                                                '%s - "%s %s HTTP/%s" %d', ("1.2.3.4", "GET", path, "1.1", code), None)
    assert flt.filter(rec("/static/generated/a.png", 200)) is False
    assert flt.filter(rec("/static/generated/a.png", 404)) is True
    assert flt.filter(rec("/api/projects", 200)) is True
    assert flt.media_suppressed == 1


def test_reload_config_falls_back_for_fakes():
    project = SimpleNamespace(config_json={"a": 1})
    out = asyncio.run(reload_config(SimpleNamespace(), project))
    assert out == {"a": 1} and out is not project.config_json
    assert asyncio.run(reload_config(None, None)) == {}


def test_script_is_model_reply_q1126():
    # 「维度囚笼」第 1/4/5 集实际存下的正文
    assert comic.script_is_model_reply("请补充第１集对应的小说正文，从陈磊[creative-asset:07fa3f23-48f6-4fb9-bac9-3c3a1c98648a]在城南面馆门口进入第１０９次轮回。当前材料只有剧情梗概和世界观设定，缺少逐段改写所需的动作与对白原句。")
    assert comic.script_is_model_reply("请贴出第4集《我不当麦子》的正文片段。现有材料提供了本集梗概、副线档案和创作规范，缺少本集可逐段改写的原文。")
    assert comic.script_is_model_reply("请补发第5集《全城做同一个梦》的原文片段。")
    # 正常剧本不能误判
    assert not comic.script_is_model_reply("△ 面馆·清晨·内。老板端上一碗面。\n陈磊：请补充一句，你昨晚看见了什么？")
    assert not comic.script_is_model_reply("陈磊：请提供你的证件。\n李雪：给。")
    assert not comic.script_is_model_reply("")
    assert not comic.script_is_model_reply("请补充原文" + "。" * 700)
