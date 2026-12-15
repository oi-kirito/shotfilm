"""整集导出任务（comic.export_episode）：取片规则、缺段、ffmpeg 缺失、成功结果、进度文案。

假会话照 test_episode_parallel_render.py 的写法；真正的 ffmpeg 调用被替换掉。
"""

from contextlib import asynccontextmanager
from pathlib import Path
from types import SimpleNamespace

import pytest

from app.models import Project, ProjectClip, ProjectEpisode, ProjectFragment
from app.services import episode_export as collector
from app.services import storage
from app.services.tasks.context import TaskContext
from app.services.tasks.handlers import episode_export as handler
from app.services.tasks.registry import get_handler
from app.services.video_concat import FFMPEG_MISSING_MESSAGE, FfmpegMissingError


class Rows:
    def __init__(self, rows):
        self.rows = rows

    def scalars(self):
        return self

    def all(self):
        return self.rows


class Session:
    def __init__(self, clips, fragments):
        self.clips, self.fragments = clips, fragments
        self.project = SimpleNamespace(id="p", user_id="u", title="测试剧", config_json={"aspect_ratio": "9:16"})
        self.episode = SimpleNamespace(id="e", project_id="p", index=2, title="第二集")
        self.added = []

    def add(self, obj):
        self.added.append(obj)

    async def flush(self):
        for obj in self.added:
            if getattr(obj, "id", None) is None:
                obj.id = f"a{len(self.added)}"

    async def execute(self, statement):
        model = statement.column_descriptions[0]["entity"]
        return Rows(self.clips if model is ProjectClip else self.fragments)

    async def get(self, model, _key):
        if model is Project:
            return self.project
        if model is ProjectEpisode:
            return self.episode
        raise AssertionError(model)


def _clip(i, url=None, status="ready", dur=5.0):
    return SimpleNamespace(id=f"c{i}", index=i, title=f"片段{i}", duration_sec=dur, video_url=url, video_status=status)


def _frag(i, clip_id, url=None, status="ready"):
    return SimpleNamespace(id=f"f{i}", index=i, clip_id=clip_id, video_url=url, duration_sec=2.0, status=status)


@pytest.fixture
def media(tmp_path, monkeypatch):
    """/static/x.mp4 → tmp_path/x.mp4；只有真的建了文件才算存在。"""
    monkeypatch.setattr(storage, "local_path", lambda url: tmp_path / url.rsplit("/", 1)[-1])

    def make(name):
        (tmp_path / name).write_bytes(b"x")
        return f"/static/{name}"

    return make


@pytest.mark.asyncio
async def test_collect_segments_follows_current_version_rules(media) -> None:
    clips = [
        _clip(1, media("c1.mp4")),                 # 片段级成片（当前版本）
        _clip(2, None, "pending"),                 # 成员分镜全有片 → 可用
        _clip(3, None, "pending"),                 # 成员只出了一部分 → 不可用
        _clip(4, "/static/lost.mp4", "ready"),     # 地址在、文件没了
        _clip(5, None, "pending"),                 # 完全没出片
        _clip(6, media("c6.mp4"), "stale"),        # 旧稿成片：可用但要提示
    ]
    frags = [
        _frag(1, "c2", media("f1.mp4")), _frag(2, "c2", media("f2.mp4")),
        _frag(3, "c3", media("f3.mp4")), _frag(4, "c3", None, "pending"),
        _frag(5, "c5", None, "pending"),
    ]
    segs = await collector.collect_episode_segments(Session(clips, frags), SimpleNamespace(id="e"))
    assert [s.ready for s in segs] == [True, True, False, False, False, True]
    assert segs[0].source == "clip" and len(segs[0].paths) == 1
    assert segs[1].source == "fragments" and [p.name for p in segs[1].paths] == ["f1.mp4", "f2.mp4"]
    assert [s.reason for s in segs[2:5]] == ["部分分镜未出片", "成片文件丢失", "未出片"]
    assert segs[5].stale is True


def _ctx(session, **payload):
    return TaskContext(
        session=session, user=SimpleNamespace(id="u"),
        task=SimpleNamespace(id="t1", user_id="u", progress=0, result={},
                             payload={"project_id": "p", "episode_id": "e", "ratio": "9:16", **payload}),
    )


def test_handler_registered() -> None:
    assert get_handler("comic", "export_episode") is not None


def test_export_progress_counts_segments() -> None:
    assert handler.export_progress(0, 4) == (5, "已处理 0/4 段")
    assert handler.export_progress(2, 4) == (49, "已处理 2/4 段")
    assert handler.export_progress(4, 4) == (95, "已处理 4/4 段 · 正在合成整集")


@pytest.mark.asyncio
async def test_handler_fails_with_install_hint_when_ffmpeg_missing(media, monkeypatch) -> None:
    def missing():
        raise FfmpegMissingError()

    monkeypatch.setattr(handler, "require_ffmpeg", missing)
    out = await handler.ComicExportEpisode().run(_ctx(Session([_clip(1, media("a.mp4"))], [])))
    assert out.status == "failed"
    assert out.error == FFMPEG_MISSING_MESSAGE and "没有可用的 ffmpeg" in out.error and "安装" not in out.error


@pytest.mark.asyncio
async def test_handler_refuses_missing_segments_without_confirmation(media, monkeypatch) -> None:
    monkeypatch.setattr(handler, "require_ffmpeg", lambda: ("ffmpeg", "ffprobe"))
    session = Session([_clip(1, media("a.mp4")), _clip(2, None, "pending")], [])
    out = await handler.ComicExportEpisode().run(_ctx(session, skip_missing=False))
    assert out.status == "failed" and "有 1 段未出片（第 2 段）" in (out.error or "")


@pytest.mark.asyncio
async def test_handler_skips_missing_and_returns_download(media, monkeypatch, tmp_path: Path) -> None:
    monkeypatch.setattr(handler, "require_ffmpeg", lambda: ("ffmpeg", "ffprobe"))
    monkeypatch.setattr(storage, "user_dir", lambda _uid: tmp_path)
    monkeypatch.setattr(storage, "public_url", lambda p: f"/static/{Path(p).name}")

    @asynccontextmanager
    async def no_ticker(*_a, **_kw):
        yield SimpleNamespace(progress=0)

    monkeypatch.setattr(handler, "ProgressTicker", no_ticker)
    seen = {}

    def fake_concat(groups, dest, **kw):
        seen["groups"] = [[p.name for p in g] for g in groups]
        seen["ratio"] = kw["ratio"]
        for i in range(len(groups)):
            kw["on_progress"](i + 1, len(groups))
        Path(dest).write_bytes(b"mp4")
        return {"width": 736, "height": 1312, "fps": 24.0, "seconds": 13.0, "parts": 2, "segments": 2}

    monkeypatch.setattr(handler, "concat_uniform", fake_concat)
    session = Session(
        [_clip(1, media("a.mp4")), _clip(2, None, "pending"), _clip(3, media("c.mp4"))], [],
    )
    out = await handler.ComicExportEpisode().run(_ctx(session, skip_missing=True))
    assert out.status == "succeeded", out.error
    assert seen == {"groups": [["a.mp4"], ["c.mp4"]], "ratio": "9:16"}
    a = out.result["assembly"]
    assert a["url"].startswith("/static/episode_2_export_2seg_") and a["url"].endswith(".mp4")
    assert a["filename"] == "测试剧_第2集_粗剪.mp4"
    assert a["skipped"] == [2] and a["missing_clips"] == 1 and a["clips"] == 2
    assert a["warning"] == "已跳过 1 段未出片（第 2 段）"
    assert out.result["processed"] == out.result["total"] == 2
    assert out.progress == 100
    # 导出结果进资产库：标题带集数，来源标记 episode_export，时长 / 宽高用 concat 量到的值
    assert len(session.added) == 1
    asset = session.added[0]
    assert asset.type == "video" and asset.title == "第 2 集 · 整集导出"
    assert asset.project_id == "p" and asset.task_id == "t1" and asset.url == a["url"]
    assert asset.source_params["source"] == "episode_export"
    assert asset.source_params["episode_id"] == "e" and asset.source_params["episode_index"] == 2
    assert asset.duration_sec == 13.0 and (asset.width, asset.height) == (736, 1312)
    assert out.asset_ids == [asset.id] and a["asset_id"] == asset.id


@pytest.mark.asyncio
async def test_export_still_succeeds_when_asset_insert_fails(media, monkeypatch, tmp_path: Path) -> None:
    monkeypatch.setattr(handler, "require_ffmpeg", lambda: ("ffmpeg", "ffprobe"))
    monkeypatch.setattr(storage, "user_dir", lambda _uid: tmp_path)
    monkeypatch.setattr(storage, "public_url", lambda p: f"/static/{Path(p).name}")

    @asynccontextmanager
    async def no_ticker(*_a, **_kw):
        yield SimpleNamespace(progress=0)

    async def broken_asset(*_a, **_kw):
        raise RuntimeError("db down")

    def fake_concat(groups, dest, **kw):
        Path(dest).write_bytes(b"mp4")
        return {"seconds": 5.0}

    monkeypatch.setattr(handler, "ProgressTicker", no_ticker)
    monkeypatch.setattr(handler, "concat_uniform", fake_concat)
    monkeypatch.setattr(handler, "make_asset", broken_asset)
    out = await handler.ComicExportEpisode().run(_ctx(Session([_clip(1, media("a.mp4"))], [])))
    assert out.status == "succeeded" and out.asset_ids == []
    assert "asset_id" not in out.result["assembly"]
