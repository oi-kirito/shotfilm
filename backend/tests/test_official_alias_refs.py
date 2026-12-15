"""11-24：正文用简称「怪人」时，官方英文稿也要引用「苍风岭怪人」。"""
from types import SimpleNamespace

from app.services.tasks.handlers import comic


def _a(aid, name, kind="character"):
    return SimpleNamespace(id=aid, name=name, kind=kind)


ASSETS = [_a("c1", "陆云"), _a("c2", "苍风岭怪人"), _a("c3", "陆文宇"), _a("s1", "苍风岭石窟洞口", "scene")]


def test_tail_alias_found_in_body():
    members = [SimpleNamespace(body="△ 怪人看着陆云，眼中掠过一丝叹息。", frame_prompt="", video_prompt="")]
    assert comic._official_alias_refs(members, ASSETS) == ["c2"]


def test_short_names_and_collisions_skipped():
    aliases = comic._character_tail_aliases(ASSETS)
    assert "怪人" in aliases and aliases["怪人"] == "c2"
    assert "文宇" not in aliases  # 3 个字的名字不取简称
    both = comic._character_tail_aliases([_a("x", "山中怪人"), _a("y", "苍风岭怪人")])
    assert "怪人" not in both
