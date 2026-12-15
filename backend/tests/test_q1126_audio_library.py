"""11-27：项目音频库纯函数（加 / 去重 / 移除 / 列表合并角色上传的声音 / 绑定数）。不连库。"""

from app.services.audio_library import add_audio, library_view, normalize_library, remove_audio


class _A:
    def __init__(self, id, name, kind="character", audio_url=None, audio_asset_id=None, audio_seconds=None):
        self.id, self.name, self.kind = id, name, kind
        self.audio_url, self.audio_asset_id, self.audio_seconds = audio_url, audio_asset_id, audio_seconds


def test_add_dedupes_and_remove():
    items, row = add_audio(None, "/a.mp3", "任小粟", 4.0, now=1)
    assert row["name"] == "任小粟" and len(items) == 1
    items, same = add_audio(items, "/a.mp3", "")
    assert len(items) == 1 and same["id"] == row["id"]
    rest, hit = remove_audio(items, row["id"])
    assert hit and rest == []
    assert remove_audio(items, "nope")[1] is False
    assert normalize_library([{"url": ""}, "x", {"url": "/b.mp3"}])[0]["name"] == "未命名音频"


def test_view_merges_character_uploads_and_counts_bindings():
    items, row = add_audio(None, "/lib.mp3", "旁白")
    assets = [
        _A("c1", "陈磊", audio_url="/lib.mp3"),
        _A("c2", "李雪", audio_url="/own.mp3", audio_seconds=3.5),
        _A("c3", "王强", audio_url="/tts.mp3", audio_asset_id="tts-1"),  # 配音结果，不算上传的声音
        _A("s1", "面馆", kind="scene", audio_url="/x.mp3"),
    ]
    view = library_view(items, assets)
    assert [v["url"] for v in view] == ["/lib.mp3", "/own.mp3"]
    assert view[0]["bound"] == [{"id": "c1", "name": "陈磊"}] and not view[0]["from_character"]
    assert view[1]["from_character"] and view[1]["id"] == "asset:c2" and view[1]["seconds"] == 3.5
