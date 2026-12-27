"""11-25 P7-A 素材别名（零调用）。"""
from pathlib import Path
from types import SimpleNamespace as NS

from app.services import asset_aliases as aa
from app.services import h3_official as official


def _a(aid, name, kind="character", aliases=None):
    return NS(id=aid, name=name, kind=kind, aliases=aliases, description="")


def test_normalize_aliases():
    assert aa.normalize_aliases("店主、周老板，店主; 老周", name="老周") == ["店主", "周老板"]
    assert aa.normalize_aliases(["少年", "「师父」", "x" * 20, "", "周"], name="沈青") == ["师父"]
    assert aa.normalize_aliases(None) == [] and aa.normalize_aliases(3) == []
    assert len(aa.normalize_aliases([f"称呼{i}" for i in range(20)])) == aa.MAX_ALIASES


def test_aliases_from_bio():
    bio = "旧书店店主，街坊都叫他「周老板」，又称老周头；年轻时外号“铁算盘”。"
    got = aa.aliases_from_bio(bio, "老周")
    assert {"周老板", "老周头", "铁算盘"} <= set(got)
    assert aa.aliases_from_bio("人称「沈姑娘」或「阿青」。", "沈青") == ["沈姑娘", "阿青"]
    assert aa.aliases_from_bio("他叫道「快跑」。", "林川") == []      # 台词不算
    assert aa.aliases_from_bio("", "老周") == []


def test_owner_map_drops_conflicts():
    assets = [_a("1", "老周", aliases=["店主", "周老板"]), _a("2", "沈青", aliases=["店主"]),
              _a("3", "旧书店后堂", "scene", aliases=["后间", "沈青"])]
    assert aa.alias_owner_map(assets) == {"周老板": "1", "后间": "3"}  # 店主两人都登记；沈青和素材名撞了
    assert aa.alias_name_map(assets) == {"周老板": "老周", "后间": "旧书店后堂"}
    assert aa.alias_owner_map([NS(id="9", name="林川")]) == {}        # 没有 aliases 属性也行


def test_canonical_mentions():
    assets = [_a("1", "老周", aliases=["周老板"]), _a("2", "周老板娘")]
    assert aa.canonical_mentions("@周老板 looks at @周老板娘.", assets) == "@老周 looks at @周老板娘."
    assert aa.canonical_mentions("no mention", assets) == "no mention"


def test_a_room_name_does_not_cast_the_owner_or_his_namesake():
    from app.api.projects import _assets_in_frag
    from app.services.tasks.handlers import comic

    assets = [_a("lin", "林老头"), _a("zhou", "周春生", aliases=["掌柜"]),
              _a("room", "林老头土屋堂屋", "scene"), _a("shop", "掌柜的茶馆", "scene")]
    member = NS(body="空镜，林老头土屋堂屋。", frame_prompt="", video_prompt="", prompt="")
    assert comic._official_member_refs([member], [], assets, None) == ["room"]
    assert [a.id for a in _assets_in_frag(assets, member)] == ["room"]
    member.body = "林老头走出林老头土屋堂屋，往掌柜的茶馆去。"
    assert comic._official_member_refs([member], [], assets, None) == ["lin", "room", "shop"]
    assert comic._official_alias_refs([member], assets) == []
    member.body += "掌柜递上菜单。"
    assert comic._official_member_refs([member], [], assets, None) == ["lin", "room", "shop", "zhou"]


def test_longer_names_block_shorter_alias_and_tail_but_keep_separate_mentions():
    from app.services.tasks.handlers import comic

    assets = [_a("a", "老周", aliases=["周老板"]), _a("b", "周老板娘"), _a("c", "苍风岭怪人"),
              _a("d", "老石", aliases=["怪人叔叔"])]
    member = NS(body="周老板娘看向怪人叔叔。", frame_prompt="", video_prompt="")
    assert comic._official_alias_refs([member], assets) == ["d"]
    member.body += "周老板和怪人随后走来。"
    assert set(comic._official_alias_refs([member], assets)) == {"a", "c", "d"}


def test_ambiguous_longer_alias_does_not_bind_a_shorter_name_or_change_spoken_words():
    assets = [_a("lin", "林叔"), _a("lu", "陆一", aliases=["林叔叔"]), _a("blue", "小蓝", aliases=["林叔叔", "蓝姐"])]
    private = "<d>[Chinese]记得@蓝姐，发到abc@林叔.cn。</d>"
    source = "@林叔叔停住。@蓝姐侧过身，" + private
    assert aa.canonical_mentions(source, assets) == "@林叔叔停住。@小蓝侧过身，" + private
    assert aa.official_mention_ids(source, assets) == ["blue"]
    assert aa.official_mention_ids(private, assets) == []
    bound = official.bind_pictures(source, [("林叔", "character", 1), ("蓝姐", "character", 2)],
                                   library_names=["林叔叔"])
    assert "林叔叔停住。<Picture 2>侧过身" in bound
    assert private in bound


def test_alias_note_keeps_pictured_detection():
    a = _a("1", "老周", aliases=["店主"])
    out = official.annotate_assets(f"- {a.name}：{aa.alias_note(a)}六十上下", ["老周定妆图"], kind="character")
    assert "剧本里也叫：店主" in out and official._CHAR_NOTE_PICTURED in out
    assert aa.alias_note(_a("2", "林川")) == ""


def test_comic_uses_manual_aliases():
    from app.services.tasks.handlers import comic

    assets = [_a("1", "老周", aliases=["周老板"]), _a("2", "林川")]
    members = [NS(body="周老板抬头看了一眼。", frame_prompt="", video_prompt="")]
    assert comic._official_alias_refs(members, assets) == ["1"]
    assert comic._official_mention_ids("@周老板 nods. @林川 waits.", assets) == ["1", "2"]
    refs = comic._collect_clip_asset_refs(members, [], {}, assets, None)
    assert refs == ["1"]


def test_schema_model_and_patch_column():
    from app.models.project import ProjectAsset
    from app.schemas import ProjectAssetIn, ProjectAssetPatch

    assert "aliases" in ProjectAsset.__table__.columns
    assert ProjectAssetPatch(aliases=["店主"]).aliases == ["店主"]
    assert ProjectAssetIn(name="老周", aliases=["店主"]).aliases == ["店主"]
    main = Path(__file__).resolve().parents[1].joinpath("app/main.py").read_text(encoding="utf-8")
    assert "ADD COLUMN IF NOT EXISTS aliases JSON" in main


def test_extraction_prompt_asks_for_aliases():
    from app.services.production_rules import ASSET_EXTRACTION_RULES
    src = Path(__file__).resolve().parents[1].joinpath("app/services/tasks/handlers/comic.py").read_text(encoding="utf-8")
    assert '"aliases":["剧本里对这个人的其他称呼' in src and "别名写进 aliases" in src
    assert "aliases" in ASSET_EXTRACTION_RULES
