from types import SimpleNamespace

from app.services.tasks.handlers import comic


def _a(i, kind, name):
    return SimpleNamespace(id=i, kind=kind, name=name, description="")


def test_official_scope_lists_only_clip_assets_and_falls_back_per_kind():
    assets = [
        _a("c1", "character", "林川"), _a("c2", "character", "苏晚"), _a("c3", "character", "老周"),
        _a("s1", "scene", "旧书店"), _a("s2", "scene", "咖啡馆"),
        _a("p1", "prop", "深灰伞"), _a("p2", "prop", "红伞"),
    ]
    pick = comic._official_scope_assets(assets, ["c1", "c3", "p1", None])
    assert [a.name for a in pick("character")] == ["林川", "老周"]
    assert [a.name for a in pick("prop")] == ["深灰伞"]
    # 本片段没引用场景：退回全项目场景
    assert [a.name for a in pick("scene")] == ["旧书店", "咖啡馆"]


def test_official_scope_with_no_refs_keeps_characters_but_not_props():
    """11-24 用户定：物品不再退回全项目，没引用道具就写「无」。"""
    assets = [_a("c1", "character", "林川"), _a("p1", "prop", "伞")]
    pick = comic._official_scope_assets(assets, [])
    assert len(pick("character")) == 1 and pick("prop") == []


def test_unseen_caller_is_not_reintroduced_by_the_empty_cast_fallback():
    assets = [_a("c", "character", "林川"), _a("s", "scene", "茶馆")]
    shots = [{"body": "△ 手机在桌面震动。\n林川（电话音）：在茶馆见。"}]
    pick = comic._official_scope_assets(assets, [], shots=shots)
    assert pick("character") == []
    assert pick("scene") == []
