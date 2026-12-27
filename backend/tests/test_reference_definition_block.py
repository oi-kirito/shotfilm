"""参考图定义段：把参考图按「主体 / 场景 / 道具」分类编号。

来源是 Toonflow v1.1.8 的 videoPromptCraft：先定义主体/场景/道具再写镜头。
实测（H3 那条链路）不给标签时上游只会自己猜，道具特写被当成人物、场景板被当成
要复刻的房间，结果人物、场景、道具全串味。

这里只测纯拼装：编号顺序必须与 extra_ref_urls 的顺序严格一致，且分类编号各自独立。
"""

import asyncio
from types import SimpleNamespace

from app.services.tasks.handlers.comic import _reference_definition_block


class _FakeSession:
    def __init__(self, rows):
        self._rows = rows

    async def execute(self, *_args, **_kwargs):
        rows = self._rows

        class _Scalars:
            def all(self):
                return rows

        class _Result:
            def scalars(self):
                return _Scalars()

        return _Result()


def _asset(aid, kind, name, desc):
    return SimpleNamespace(
        id=aid, kind=kind, name=name, description=desc, image_url=f"/static/{aid}.png"
    )


def test_refs_are_labelled_by_kind_in_the_same_order_as_the_input_list():
    rows = [
        _asset("a", "character", "沈砚", "二十五六岁，青灰长衫，腰间素布带"),
        _asset("b", "scene", "县衙公堂", "堂上悬明镜高悬匾，案上摆着香炉"),
        _asset("c", "prop", "铜钱", "九枚旧铜钱"),
        _asset("d", "character", "胡德", "四十岁，深青官袍"),
    ]
    clip = SimpleNamespace(referenced_asset_ids=["a", "b", "c", "d"])

    out = asyncio.run(_reference_definition_block(_FakeSession(rows), clip))

    # 顺序一致：第 1 张是沈砚，第 2 张是场景
    assert "参考图第 1 张 = 主体1（沈砚）" in out
    assert "参考图第 2 张 = 场景1（县衙公堂）" in out
    assert "参考图第 3 张 = 道具1（铜钱）" in out
    # 分类各自编号：第 4 张是第二个角色，编号回到 主体2
    assert "参考图第 4 张 = 主体2（胡德）" in out
    # 外观文字要带上，且不出现「性格」尾巴
    assert "青灰长衫" in out
    assert "性格" not in out
    # 口径句必须在，否则模型还是会照搬参考图的构图
    assert "不要照搬参考图的构图" in out


def test_no_refs_means_no_block():
    clip = SimpleNamespace(referenced_asset_ids=[])
    assert asyncio.run(_reference_definition_block(_FakeSession([]), clip)) == ""


def test_reference_limit_matches_the_workflow_image_slots():
    rows = [
        _asset("a", "character", "沈砚", "青灰长衫"),
        _asset("b", "character", "胡德", "深青官袍"),
    ]
    clip = SimpleNamespace(referenced_asset_ids=["a", "b"])

    out = asyncio.run(
        _reference_definition_block(_FakeSession(rows), clip, limit=1)
    )

    assert "参考图第 1 张 = 主体1（沈砚）" in out
    assert "胡德" not in out


def test_missing_session_is_tolerated():
    """纯函数单测（test_agnes_video_prompt）会传 session=None，不能炸。"""
    clip = SimpleNamespace(referenced_asset_ids=["a"])
    assert asyncio.run(_reference_definition_block(None, clip)) == ""


def test_sheet_mode_labels_multiple_views_as_the_same_character():
    rows = [_asset("a", "character", "沈砚", "青灰长衫")]
    clip = SimpleNamespace(referenced_asset_ids=["a"])

    out = asyncio.run(
        _reference_definition_block(
            _FakeSession(rows),
            clip,
            character_reference_mode="sheet",
        )
    )

    assert "【角色多视图】" in out
    assert "都属于同一个角色" in out
    assert "不是要求在本镜中生成多个人" in out
