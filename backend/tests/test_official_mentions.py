"""11-24：官方英文稿的 @名称 要补进 referenced_asset_ids，否则界面图片 0、提交时云机收不到参考图。"""
from types import SimpleNamespace

from app.services.tasks.handlers import comic


def _a(aid, name):
    return SimpleNamespace(id=aid, name=name)


ASSETS = [_a("s1", "苍风岭山脚石径"), _a("s2", "苍风岭石窟洞口"), _a("c1", "苍风岭怪人"),
          _a("c0", "苍风岭"), _a("c2", "陆云")]


def test_mentions_in_order_longest_name_wins():
    text = "Scene：@苍风岭山脚石径, @苍风岭石窟洞口\nCharacters：@苍风岭怪人, First Woodcutter"
    assert comic._official_mention_ids(text, ASSETS) == ["s1", "s2", "c1"]


def test_unmentioned_and_plain_names_ignored():
    assert comic._official_mention_ids("<d>[Chinese]陆云：走吧</d>", ASSETS) == []


def test_merge_keeps_existing_and_adds_new():
    clip = SimpleNamespace(referenced_asset_ids=["c2"])
    assert comic._merge_official_mentions(clip, "@苍风岭怪人 waits", ASSETS) is True
    assert clip.referenced_asset_ids == ["c2", "c1"]
    assert comic._merge_official_mentions(clip, "@苍风岭怪人 waits", ASSETS) is False
