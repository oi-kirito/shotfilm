from datetime import datetime
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from app.api import projects
from app.services import storage


def test_concat_rejects_missing_sources_instead_of_silently_shortening(tmp_path):
    source = tmp_path / "first.mp4"
    source.write_bytes(b"video")
    dest = tmp_path / "episode.mp4"
    assert not storage.concat_videos([source, tmp_path / "missing.mp4"], dest)
    assert not dest.exists()


@pytest.fixture
def export_setup(monkeypatch, tmp_path):
    clip = SimpleNamespace(id="c", index=1, video_url=None, video_status="ready",
                           quality_review={"status": "passed", "video_url": "/complete.mp4"})
    fragments = [
        SimpleNamespace(video_url="/first.mp4"),
        SimpleNamespace(video_url=None),
        SimpleNamespace(video_url="/last.mp4"),
    ]
    clip.title = "片段一"
    clip.duration_sec = 6
    for index, fragment in enumerate(fragments, 1):
        fragment.clip_id = clip.id
        fragment.index = index
        fragment.duration_sec = 2
        fragment.status = "ready" if fragment.video_url else "pending"
    for name in ("first.mp4", "last.mp4", "complete.mp4"):
        (tmp_path / name).write_bytes(b"video")
    outputs = []

    async def own(*args):
        return SimpleNamespace(id="p", user_id="u")

    async def get(*args):
        return SimpleNamespace(id="e", project_id="p", index=1)

    async def execute(stmt):
        rows = fragments if "project_fragments" in str(stmt) else [clip]
        return SimpleNamespace(scalars=lambda: SimpleNamespace(all=lambda: rows))

    def concat(paths, dest, **kwargs):
        outputs.append((list(paths), dest))
        dest.write_bytes(b"export")
        return True

    monkeypatch.setattr(projects, "_own", own)
    monkeypatch.setattr(storage, "local_path", lambda url: tmp_path / url.lstrip("/"))
    monkeypatch.setattr(storage, "user_dir", lambda _: tmp_path)
    monkeypatch.setattr(storage, "concat_videos", concat)
    # 11-24 打磨：导出前会先查 ffmpeg；这里拼接是假的，跟本机装没装 ffmpeg 无关
    from app.services import video_concat
    monkeypatch.setattr(video_concat, "ffmpeg_missing_message", lambda *a, **k: None)
    monkeypatch.setattr(storage, "probe_media", lambda _: {"duration_sec": 10})
    monkeypatch.setattr(storage, "public_url", lambda path: str(path))
    return SimpleNamespace(
        clip=clip, fragments=fragments, outputs=outputs,
        session=SimpleNamespace(get=get, execute=execute),
    )


@pytest.mark.asyncio
async def test_export_warns_when_only_some_member_shots_are_available(export_setup):
    result = await projects.export_episode(
        "p", "e", None, export_setup.session, projects.EpisodeExportIn(allow_preview=True),
    )
    assert result["clips"] == 2
    assert result["missing_clips"] == 1
    assert result["issues"][0]["included_shots"] == [1, 3]
    assert result["issues"][0]["missing_shots"] == [2]
    assert "缺" in result["warning"]
    assert [path.name for path in export_setup.outputs[0][0]] == ["first.mp4", "last.mp4"]


@pytest.mark.asyncio
async def test_complete_clip_does_not_require_its_old_member_renders(export_setup):
    export_setup.clip.video_url = "/complete.mp4"
    result = await projects.export_episode("p", "e", None, export_setup.session)
    assert result["clips"] == 1
    assert result["missing_clips"] == 0
    assert result["warning"] is None


@pytest.mark.asyncio
async def test_exports_in_the_same_second_never_overwrite_each_other(
    export_setup, monkeypatch,
):
    monkeypatch.setattr(projects, "datetime", SimpleNamespace(
        now=lambda: datetime(2026, 11, 1, 12, 0, 0),
    ))
    export_setup.clip.video_url = "/complete.mp4"
    first = await projects.export_episode("p", "e", None, export_setup.session)
    second = await projects.export_episode("p", "e", None, export_setup.session)
    assert first["url"] != second["url"]


@pytest.mark.asyncio
async def test_unknown_selected_clip_is_not_silently_ignored(export_setup):
    with pytest.raises(HTTPException) as error:
        await projects.export_episode(
            "p", "e", None, export_setup.session,
            projects.EpisodeExportIn(clip_ids=["c", "missing"]),
        )
    assert error.value.status_code == 400
    assert not export_setup.outputs


@pytest.mark.asyncio
async def test_preflight_lists_problems_without_concatenating(export_setup):
    result = await projects.export_episode(
        "p", "e", None, export_setup.session, projects.EpisodeExportIn(preflight=True),
    )
    assert result["requires_confirmation"] is True
    assert result["review_clips"] == 0
    assert result["issues"][0]["index"] == 1
    assert not export_setup.outputs


@pytest.mark.asyncio
async def test_complete_output_exports_without_content_approval(export_setup):
    export_setup.clip.video_url = "/complete.mp4"
    export_setup.clip.quality_review = None
    result = await projects.export_episode("p", "e", None, export_setup.session)
    assert result['requires_confirmation'] is False
    assert result['review_clips'] == 0
    assert export_setup.outputs


@pytest.mark.asyncio
async def test_one_click_refuses_partial_assembly_and_names_missing_shot(export_setup):
    from app.services.episode_assembly import assemble_episode

    with pytest.raises(HTTPException, match="缺第 2 镜"):
        await assemble_episode(export_setup.session, SimpleNamespace(user_id="u"),
                               SimpleNamespace(id="e", index=1),
                               projects.EpisodeExportIn(allow_preview=True), require_complete=True)
    assert not export_setup.outputs


def test_review_cannot_follow_a_new_or_restored_video():
    from app.services.media_quality import media_review

    item = SimpleNamespace(video_url="/new.mp4", video_status="ready",
                           quality_review={"status": "passed", "video_url": "/old.mp4"})
    assert media_review(item)["status"] == "pending_review"
    item.video_url = "/old.mp4"
    assert media_review(item)["status"] == "passed"
    item.video_status = "stale"
    assert media_review(item)["status"] == "pending_review"


def test_new_media_clears_legacy_content_review_state():
    from app.services.media_quality import save_media_review
    ctx = SimpleNamespace(task=SimpleNamespace(result={
        "quality_reviews": {"clip": {"status": "passed"}},
    }))
    item = SimpleNamespace(video_url="/v.mp4", video_status="ready", version=2)
    save_media_review(ctx, item, "clip", "/v.mp4")
    assert item.quality_review is None

@pytest.mark.asyncio
async def test_export_without_ffmpeg_says_why_instead_of_retry(export_setup, monkeypatch):
    """11-24：没有 ffmpeg 时预检就标出来，真导出给 503 + 中文原因，不再报「拼接失败，请稍后重试」。"""
    from app.services import video_concat

    monkeypatch.setattr(video_concat, "ffmpeg_missing_message", lambda action="", **k: video_concat.no_ffmpeg_text(action))
    export_setup.clip.video_url = "/complete.mp4"
    pre = await projects.export_episode("p", "e", None, export_setup.session, projects.EpisodeExportIn(preflight=True))
    assert pre["ffmpeg_ok"] is False and "ffmpeg" in pre["ffmpeg_message"]
    with pytest.raises(HTTPException) as error:
        await projects.export_episode("p", "e", None, export_setup.session)
    assert error.value.status_code == 503
    assert "ffmpeg" in error.value.detail and "稍后重试" not in error.value.detail
    assert "安装" not in error.value.detail
    assert not export_setup.outputs
