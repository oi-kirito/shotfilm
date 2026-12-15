"""11-27：素材多套形象的纯函数（追加 / 去重 / 上限 / 回填 / 删除 / 改名）。不连库。"""

from types import SimpleNamespace

from app.services.asset_looks import (
    LOOKS_MAX,
    add_look,
    normalize_looks,
    record_new_look,
    remove_look,
    rename_look,
    storable,
)


def _ids():
    n = iter(range(1, 1000))
    return lambda: f"L{next(n)}"


def test_backfill_from_image_url():
    assert normalize_looks(None, None) == []
    out = normalize_looks(None, "/a.png")
    assert [x["url"] for x in out] == ["/a.png"] and out[0]["id"] == "current"
    # 已在里面就不再补
    assert len(normalize_looks([{"id": "x", "url": "/a.png"}], "/a.png")) == 1


def test_add_keeps_old_current_and_dedupes():
    looks, lid = add_look(None, "/b.png", current_url="/a.png", new_id=_ids(), now=1)
    assert [x["url"] for x in looks] == ["/a.png", "/b.png"]
    assert lid == looks[-1]["id"] and all(x["id"] != "current" for x in looks)
    again, same = add_look(looks, "/a.png", current_url="/b.png", new_id=_ids())
    assert len(again) == 2 and same == looks[0]["id"]


def test_cap_drops_oldest():
    looks = None
    for i in range(LOOKS_MAX + 3):
        looks, _ = add_look(looks, f"/{i}.png", new_id=_ids(), now=i)
    assert len(looks) == LOOKS_MAX
    assert looks[0]["url"] == "/3.png" and looks[-1]["url"] == f"/{LOOKS_MAX + 2}.png"


def test_remove_current_switches_to_latest():
    looks = [{"id": "a", "url": "/a"}, {"id": "b", "url": "/b"}, {"id": "c", "url": "/c"}]
    rest, nxt, was = remove_look(looks, "b", "/b")
    assert was and nxt == "/c" and [x["id"] for x in rest] == ["a", "c"]
    rest, nxt, was = remove_look(looks, "a", "/b")
    assert not was and nxt == "/b"
    rest, nxt, was = remove_look([{"id": "a", "url": "/a"}], "a", "/a")
    assert was and nxt is None and rest == []
    rest, nxt, was = remove_look(looks, "zz", "/b")
    assert not was and nxt == "/b" and len(rest) == 3


def test_rename_and_backfilled_id():
    looks, hit = rename_look(None, "current", "雨夜造型", "/a")
    assert hit and looks[0]["label"] == "雨夜造型"
    assert storable(looks)[0]["id"] != "current"
    assert storable([]) is None


def test_record_new_look_on_object():
    asset = SimpleNamespace(image_url="/old.png", looks=None)
    record_new_look(asset, "/new.png", "upload")
    assert [x["url"] for x in asset.looks] == ["/old.png", "/new.png"]
    assert asset.looks[-1]["source"] == "upload"
    assert asset.image_url == "/old.png"  # 只记形象，不替调用方换图
    record_new_look(asset, "", "upload")
    assert len(asset.looks) == 2
