"""接戏 + 资产形象：Agnes 的 keyframe 与 reference 互斥，所以要先合成一张首帧。

- 只发接戏帧：脸和服装漂（用户报「跟资产对不上：主角脸、老板、场景」）
- 只发定妆图：接戏断（实测 5 段里 3 段首帧跟锚点毫无关系）
- 现在的做法（方案 A）：图模型把「上一段末帧 + 本镜定妆图」合成一张首帧，
  视频那边只收这张 keyframe —— 接戏和资产都保住。
"""

from app.services.ark.video import _openai_media
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from app.services.tasks.handlers import comic as comic_mod
from app.services.tasks.handlers.comic import (
    FIRST_FRAME_HOLD_RULE,
    FIRST_FRAME_RULE,
    _asset_ident_text,
    _can_reuse_existing_first_frame,
    _clip_first_frame_mode,
    _first_frame_mode,
    _opening_state,
    _video_asset_ident_text,
    _video_first_frame_source,
    _restyle_prompt,
    can_auto_continue_previous_frame,
    can_hold_previous_frame,
    can_reuse_previous_frame,
    continuity_keys_allow_previous_frame,
)

ANCHOR = "/static/lastframe_deadbeef.jpg"


def test_first_frame_goes_as_keyframe_when_no_extra_refs():
    mode, media = _openai_media(ANCHOR, "first_frame", None)
    assert mode == "keyframe"
    assert media == {"first_frame": ANCHOR}


def test_extra_refs_would_downgrade_the_keyframe_to_a_reference_image():
    """这是那个坑本身：带上参考图，首帧就降级成「第 1 张参考图」。"""
    mode, media = _openai_media(ANCHOR, "first_frame", ["/static/char.png"])
    assert mode == "reference"
    assert media["images"][0] == ANCHOR


def test_synth_rule_asks_for_continuity_and_identity():
    """合成首帧的说明必须同时交代两件事：接着上一镜 + 跟定妆图一致。"""
    assert "上一镜的末帧" in FIRST_FRAME_RULE
    assert "定妆图" in FIRST_FRAME_RULE
    assert "不得换脸" in FIRST_FRAME_RULE


def test_synth_rule_does_not_override_realistic_projects_with_hand_drawn_style():
    assert "不许保留参考图的摄影照片写实质感" not in FIRST_FRAME_RULE
    assert "质感换成该风格（笔触、手绘纹理）" not in FIRST_FRAME_RULE
    assert "写实项目保留自然肤质与真实衣料" in FIRST_FRAME_RULE
    assert "动画项目才按指定动画风格转换" in FIRST_FRAME_RULE


def test_synth_rule_names_the_small_text_objects():
    """质检会抓「柜台小卡片 / 菜单牌上有可读文字」（2026-10-13 实测卡三次）——
    这些具体物件必须点名，不然合成步只按常规「招牌 / 海报」理解。"""
    assert "小卡片" in FIRST_FRAME_RULE
    assert "立牌" in FIRST_FRAME_RULE
    assert "收银机" in FIRST_FRAME_RULE
    # 二轮实测：背景墙面装饰鱼图案 / 格栅里的刻痕也被判文字 —— 挂饰也要点名
    assert "鱼形挂饰" in FIRST_FRAME_RULE
    assert "格栅" in FIRST_FRAME_RULE


def test_synth_rule_bans_extra_people_and_pins_accessories():
    """实测片段 2（2026-10-13）：合成首帧把餐厅「补」出了店员 / 顾客，定妆图里有的
    斜挎包又漏画 —— 视频模型随后照剧本描述把包补到片中途，质检判跟首帧不一致卡死。
    合成侧钉住：只画点名的人、空位保持空着、定妆图里有的配饰必须保留。"""
    assert "除这些人之外画面里不得有任何人" in FIRST_FRAME_RULE
    assert "不许补人" in FIRST_FRAME_RULE
    assert "随身配饰" in FIRST_FRAME_RULE
    assert "没有的不许添加" in FIRST_FRAME_RULE


def test_synth_rules_ban_broken_bodies_binding_poses_and_modern_devices():
    for rule in (FIRST_FRAME_RULE, FIRST_FRAME_HOLD_RULE):
        assert "一个头" in rule
        assert "无头挂在人物肩颈" in rule
        assert "T-pose" in rule
        assert "禁止电脑" in rule


def test_synth_continuity_rule_drops_leaked_extra_people():
    """实测片段 3（2026-10-13）：上一镜末帧里多画了一个西装男，合成把他也带进了
    本镜首帧（4 人对设计的 3 人），QA 正当地卡死。连续性只锁定机位 / 陈设，
    人物位置以本镜提示词为准，清单外的人不许从上一帧带进来。"""
    assert "人物位置以本镜提示词为准" in FIRST_FRAME_RULE
    assert "不要把他带进画面" in FIRST_FRAME_RULE


def test_asset_ident_text_keeps_outfit_and_drops_personality_tail():
    """参考图点位要带外观文字：分镜 frame_prompt 给配角常常只写「侧背（模糊）/
    虚化处」，模型对着头像裁切认不出侧背是谁就瞎画（实测片段 2：白洁的店员位
    出来黑西装男店员、左后方徐有容出来蓝衣女）。外观取自资产 description，
    只留外形，砍掉性格尾巴。"""
    asset = SimpleNamespace(
        description="三十岁左右，黑色长直发；穿黑色西装外套、白衬衫与黑色短裙，"
        "脚踩黑色尖头高跟鞋，妆容精致。；性格：势利、不耐烦、毒舌。"
    )
    out = _asset_ident_text(asset)
    assert "黑色西装外套" in out
    assert "性格" not in out
    assert out.endswith("妆容精致")
    assert _asset_ident_text(SimpleNamespace(description=None)) == ""


def test_video_asset_ident_drops_weapon_inventory_but_keeps_costume():
    asset = SimpleNamespace(
        description=(
            "十八九岁，稍长的焦茶色头发，齐刘海，蓝色眼睛；"
            "穿灰色轻装铠与绿色拼接骑士服，左腰佩纤细长剑。"
        )
    )

    out = _video_asset_ident_text(asset)

    assert "焦茶色头发" in out
    assert "绿色拼接骑士服" in out
    assert "佩" not in out
    assert "长剑" not in out


def test_opening_state_drops_future_action_results():
    assert (
        _opening_state(
            "位于画面右中，右手高举长剑过肩；长剑脱手后右手僵在半举，随后转头"
        )
        == "位于画面右中，右手高举长剑过肩"
    )
    assert _opening_state("从左侧冲入，停在中前偏左，随即大喝") == "从左侧冲入，停在中前偏左"


@pytest.mark.asyncio
async def test_fragment_ref_images_keep_binding_order_and_asset_identity():
    """镜头级参考图绑定后，首帧合成也要知道每张图对应谁。"""
    known = SimpleNamespace(
        kind="character",
        name="罗妮耶",
        description="焦茶色长发，蓝色眼睛，灰色轻装铠。；性格：认真。",
        image_url="/static/ronie.png",
    )

    class _Session:
        async def execute(self, *_args, **_kwargs):
            rows = [known]

            class _Scalars:
                def all(self):
                    return rows

            class _Result:
                def scalars(self):
                    return _Scalars()

            return _Result()

    picked = await comic_mod._fragment_ref_images_named(
        _Session(),
        "project-1",
        ["/static/ronie.png", "/static/custom.png"],
    )

    assert len(picked) == 2
    assert picked[0][1] == "罗妮耶"
    assert "灰色轻装铠" in picked[0][2]
    assert picked[1][1] == ""
    assert picked[1][0].endswith("/static/custom.png")


@pytest.mark.asyncio
async def test_fragment_ref_crop_allows_an_unregistered_reference():
    class _Session:
        async def execute(self, *_args, **_kwargs):
            class _Scalars:
                def all(self):
                    return []

            class _Result:
                def scalars(self):
                    return _Scalars()

            return _Result()

    picked = await comic_mod._fragment_ref_images_named(
        _Session(),
        "project-1",
        ["/static/custom.png"],
        crop_bust=True,
    )

    assert len(picked) == 1
    assert picked[0][0].endswith("/static/custom.png")


@pytest.mark.asyncio
@pytest.mark.parametrize("hold_frame", [False, True])
async def test_first_frame_uses_full_character_sheets(monkeypatch, hold_frame):
    calls = []

    async def fake_clip_assets(_session, _clip_id, _text, **kwargs):
        calls.append(kwargs)
        return []

    async def fake_fragment_assets(_session, _project_id, _urls, **kwargs):
        calls.append(kwargs)
        return []

    async def fake_prev_row(_session, _clip):
        return None

    async def fake_pick_model(_ctx, _kind):
        return SimpleNamespace()

    class _Session:
        async def get(self, _model, _key):
            return SimpleNamespace(shots=[])

    monkeypatch.setattr(comic_mod, "_assets_named_in_text", AsyncMock(return_value=[]))
    monkeypatch.setattr(comic_mod, "_clip_asset_images_named", fake_clip_assets)
    monkeypatch.setattr(comic_mod, "_fragment_ref_images_named", fake_fragment_assets)
    monkeypatch.setattr(comic_mod, "_prev_clip_row", fake_prev_row)
    monkeypatch.setattr(comic_mod, "pick_model", fake_pick_model)

    result = await comic_mod.synth_first_frame(
        SimpleNamespace(param=lambda _key, default=None: default),
        _Session(),
        SimpleNamespace(id="project-1"),
        prompt="中景，两个人",
        prev_frame=None,
        clip_id="clip-1",
        ref_image_urls=["/static/custom.png"],
        hold_frame=hold_frame,
    )

    assert result is None
    assert calls == [{"crop_bust": False, "override_character_ids": None}, {"crop_bust": False}]


@pytest.mark.asyncio
@pytest.mark.parametrize("remaining", [[], ["another"]])
async def test_first_frame_does_not_restore_manually_removed_refs_from_project(monkeypatch, remaining):
    clip = SimpleNamespace(index=0, prompt_edited=True, referenced_asset_ids=remaining)
    lookup = AsyncMock(return_value=[])
    monkeypatch.setattr(comic_mod, "_clip_asset_images_named", AsyncMock(return_value=[]))
    monkeypatch.setattr(comic_mod, "_assets_named_in_text", lookup)
    monkeypatch.setattr(comic_mod, "pick_model", AsyncMock())
    result = await comic_mod.synth_first_frame(
        SimpleNamespace(param=lambda _key: None),
        SimpleNamespace(get=AsyncMock(return_value=clip)),
        SimpleNamespace(id="project-1"),
        prompt="桐人在驾驶舱", prev_frame=None, clip_id="clip-1",
    )
    assert result is None
    lookup.assert_not_awaited()


@pytest.mark.asyncio
async def test_clip_asset_images_dedupe_and_stop_at_model_limit():
    assets = [
        SimpleNamespace(
            id=f"asset-{index}",
            kind="prop",
            name=f"道具{index}",
            description="外观",
            image_url=f"/static/prop-{index}.png",
        )
        for index in range(1, 7)
    ]
    clip = SimpleNamespace(
        referenced_asset_ids=[
            "asset-1",
            "asset-1",
            "asset-2",
            "asset-3",
            "asset-4",
            "asset-5",
            "asset-6",
        ]
    )

    class _Session:
        async def get(self, *_args, **_kwargs):
            return clip

        async def execute(self, *_args, **_kwargs):
            class _Scalars:
                def all(self):
                    return assets

            class _Result:
                def scalars(self):
                    return _Scalars()

            return _Result()

    picked = await comic_mod._clip_asset_images_named(
        _Session(),
        "clip-1",
        "道具1和道具2以及道具3、道具4、道具5、道具6",
    )

    assert len(picked) == 4
    assert [url.rsplit("/", 1)[-1] for url, _, _ in picked] == [
        "prop-1.png",
        "prop-2.png",
        "prop-3.png",
        "prop-4.png",
    ]


@pytest.mark.asyncio
async def test_clip_asset_images_crops_character_board_for_video(monkeypatch):
    calls = []

    async def fake_named(_session, _clip_id, _text, **kwargs):
        calls.append(kwargs)
        return [("http://shotfilm/character_bust.png", "田中", "")]

    monkeypatch.setattr(comic_mod, "_clip_asset_images_named", fake_named)

    urls = await comic_mod._clip_asset_images(
        None,
        "clip-1",
        crop_bust=True,
    )

    assert urls == ["http://shotfilm/character_bust.png"]
    assert calls[0]["crop_bust"] is True


@pytest.mark.asyncio
async def test_expand_asset_refs_crops_character_board_for_video(monkeypatch):
    character = SimpleNamespace(
        id="tanaka",
        kind="character",
        name="田中",
        description="穿深蓝警服，戴圆顶礼帽。",
        image_url="/static/tanaka-board.png",
    )

    class _Session:
        async def execute(self, *_args, **_kwargs):
            class _Scalars:
                def all(self):
                    return [character]

            class _Result:
                def scalars(self):
                    return _Scalars()

            return _Result()

    async def fake_in_thread(_fn, _src):
        return "/static/tanaka-board_bust.png"

    monkeypatch.setattr(comic_mod, "_in_thread", fake_in_thread)
    monkeypatch.setattr(comic_mod.storage, "local_path", lambda _url: "board.png")
    monkeypatch.setattr(
        comic_mod.storage,
        "is_single_character_reference",
        lambda _src: False,
    )
    monkeypatch.setattr(
        comic_mod.storage,
        "public_url",
        lambda path: str(path),
    )
    monkeypatch.setattr(
        comic_mod.storage,
        "absolute_url",
        lambda url: f"http://shotfilm{url}",
    )

    _text, refs = await comic_mod._expand_asset_refs(
        _Session(),
        "project-1",
        "@田中走进房间",
        crop_bust=True,
    )

    assert refs == ["http://shotfilm/static/tanaka-board_bust.png"]

    # 单镜重出还会读旧分镜正文里的 @，不能把片段中移除的图再塞回去。
    text, refs = await comic_mod._expand_asset_refs(
        _Session(), "project-1", "@田中走进房间", reference_ids=["other"],
    )
    assert "田中走进房间" in text
    assert not refs


def test_restyle_prompt_swaps_style_and_erases_text():
    """重绘提示词干两件事：换画风 + 把原图上的文字擦成空白。

    「不要新增或减少物品」不能写成绝对句 —— 那样小卡片上的字会被当成「物品」
    保护下来，质检照样判可读文字不过。
    """
    out = _restyle_prompt("厚涂三维剧集动画风格", "真人照片写实，文字，水印")
    assert "厚涂三维剧集动画风格" in out
    assert "真人照片写实" in out
    assert "必须擦干净" in out
    assert "完全空白的" in out
    assert "不要新增或减少任何人物与物品" not in out
    # 墙面装饰（鱼形木牌 / 格栅刻痕）单独点名擦：只列招牌 / 卡片时这类刻字会被漏掉
    assert "装饰木牌" in out
    assert "鱼形挂饰" in out
    assert "格栅" in out
    assert "一个头" in out
    assert "T-pose" in out
    assert "禁止电脑" in out


def test_restyle_prompt_without_negative_skips_the_avoid_clause():
    out = _restyle_prompt("水彩动画风格")
    assert "水彩动画风格" in out
    assert "画面避免" not in out


def test_realistic_restyle_does_not_force_animation():
    out = _restyle_prompt("电影写实古装悬疑，自然肤质")
    assert "动画片画面" not in out
    assert "不留照片写实质感" not in out
    assert "手绘纹理" not in out


@pytest.mark.asyncio
async def test_realistic_project_skips_extra_first_frame_repaint(monkeypatch):
    async def unexpected_generation(*args, **kwargs):
        pytest.fail("Realistic first frames must not be repainted automatically")

    monkeypatch.setattr(comic_mod, "generate_image", unexpected_generation)
    result = await comic_mod._restyle_first_frame(
        None, SimpleNamespace(prod_style="realistic"), None,
        "/static/frame.png", style="电影写实古装悬疑", ratio="16:9",
    )
    assert result is None


def _clip(scene: str, cast: list[str], focus: str | None = None, size: str = "中景"):
    return SimpleNamespace(
        shots=[
            {
                "scene_name": scene,
                "shot_size": size,
                "visual_content": f"{focus or (cast[0] if cast else '')}正在行动。",
                "character_states": [{"character_name": c} for c in cast],
            }
        ]
    )


def test_same_scene_identical_cast_can_hold_the_previous_frame():
    """同场景、人物集合完全相同 → 可以直接拿上一镜末帧当底图延续（img2img）。"""
    assert can_hold_previous_frame(
        _clip("面馆", ["陈磊", "老板"]), _clip("面馆", ["陈磊", "老板"])
    )


def test_same_scene_and_cast_reuse_frame_across_shot_size_change():
    """片段2从片段1末帧直接起播；景别变化由本段运镜完成，不再重画首帧。"""
    prev = _clip("老旧公寓厨房", ["林默"], size="特写")
    cur = _clip("老旧公寓厨房", ["林默"], size="中景")

    assert can_reuse_previous_frame(cur, prev)
    assert not can_hold_previous_frame(cur, prev)


def test_only_the_same_continuity_group_can_inherit_previous_frame():
    assert continuity_keys_allow_previous_frame("12", "12")
    assert not continuity_keys_allow_previous_frame("12", "13")
    assert not continuity_keys_allow_previous_frame("", "13")
    assert not continuity_keys_allow_previous_frame("12", "")
    assert not continuity_keys_allow_previous_frame("", "")


@pytest.mark.asyncio
async def test_auto_continue_requires_scene_cast_and_continuity_group():
    cur = _clip("面馆", ["陈磊", "老板"])
    prev = _clip("面馆", ["陈磊", "老板"])
    cur.id = "clip-current"
    prev.id = "clip-previous"

    class _Result:
        def __init__(self, value):
            self.value = value

        def scalar_one_or_none(self):
            return self.value

    class _Session:
        def __init__(self, keys):
            self.keys = iter(keys)

        async def execute(self, _stmt):
            return _Result(next(self.keys))

    assert await can_auto_continue_previous_frame(_Session(["8", "8"]), cur, prev)
    assert not await can_auto_continue_previous_frame(_Session(["8", "9"]), cur, prev)


@pytest.mark.asyncio
@pytest.mark.parametrize("change", ["size", "subject"])
async def test_auto_continue_rejects_reframing_even_in_the_same_group(change):
    prev = _clip("公堂", ["沈砚", "刘阿婆"], focus="沈砚")
    cur = _clip(
        "公堂", ["沈砚", "刘阿婆"],
        focus="刘阿婆" if change == "subject" else "沈砚",
        size="特写" if change == "size" else "中景",
    )
    cur.id, prev.id = "current", "previous"

    class _Session:
        async def execute(self, _stmt):
            return SimpleNamespace(scalar_one_or_none=lambda: "8")

    assert not await can_auto_continue_previous_frame(_Session(), cur, prev)


@pytest.mark.asyncio
async def test_auto_continue_does_not_inherit_an_outdated_render():
    prev = _clip("公堂", ["沈砚"])
    cur = _clip("公堂", ["沈砚"])
    cur.id, prev.id = "current", "previous"
    prev.video_status = "stale"

    class _Session:
        async def execute(self, _stmt):
            return SimpleNamespace(scalar_one_or_none=lambda: "8")

    assert not await can_auto_continue_previous_frame(_Session(), cur, prev)


def test_scene_or_cast_change_cannot_reuse_previous_frame():
    prev = _clip("老旧公寓厨房", ["林默"])

    assert not can_reuse_previous_frame(_clip("街道", ["林默"]), prev)
    assert not can_reuse_previous_frame(_clip("老旧公寓厨房", ["林默", "母亲"]), prev)
    assert not can_reuse_previous_frame(None, prev)


@pytest.mark.asyncio
async def test_previous_frame_rejects_stale_adjacent_clip(monkeypatch):
    prev = SimpleNamespace(
        id="clip-2",
        video_status="stale",
        video_url="/static/clip-2.mp4",
        last_frame_url="/static/clip-2-last.jpg",
    )

    async def fake_prev_row(_session, _clip):
        return prev

    class _Session:
        async def execute(self, *_args, **_kwargs):
            raise AssertionError("must not look past the adjacent clip")

    monkeypatch.setattr(comic_mod, "_prev_clip_row", fake_prev_row)

    result = await comic_mod._prev_clip_last_frame(
        _Session(), SimpleNamespace(index=3, episode_id="episode-1")
    )

    assert result is None


def test_cast_subset_cannot_hold_the_previous_frame():
    """上一镜多出的背景人物会被续进下一镜，所以子集也不能沿用末帧。"""
    assert not can_hold_previous_frame(
        _clip("面馆", ["陈磊"]), _clip("面馆", ["陈磊", "老板"])
    )


def test_same_medium_shot_cannot_hold_when_the_visual_subject_changes():
    """同场景、同演员表、同为「中景」也不代表能沿用上一帧。

    实测从沈砚手部中景切到刘阿婆正脸中景，硬拿旧末帧当首帧，固定机位
    被执行成了强推大特写。
    """
    assert not can_hold_previous_frame(
        _clip("公堂", ["沈砚", "胡德", "刘阿婆"], focus="刘阿婆"),
        _clip("公堂", ["沈砚", "胡德", "刘阿婆"], focus="沈砚"),
    )


def test_scene_change_cannot_hold():
    """换了场景就得重新构图，否则会把上一场的画面硬套过来。

    实测：店内对话镜被上一镜的「街上望天」带成了街景。
    """
    assert not can_hold_previous_frame(_clip("街道", ["陈磊"]), _clip("面馆", ["陈磊"]))


def test_new_character_cannot_hold():
    """本镜新出现一个上一镜没有的人 → 得重新构图（拿定妆图锁新人物）。"""
    assert not can_hold_previous_frame(
        _clip("面馆", ["陈磊", "老板"]), _clip("面馆", ["陈磊"])
    )


def test_missing_scene_info_cannot_hold():
    assert not can_hold_previous_frame(_clip("", ["陈磊"]), _clip("面馆", ["陈磊"]))
    assert not can_hold_previous_frame(None, _clip("面馆", ["陈磊"]))


def test_hold_rule_demands_keeping_the_frame():
    assert "以它为底" in FIRST_FRAME_HOLD_RULE
    assert "不要换机位" in FIRST_FRAME_HOLD_RULE


def test_video_first_frame_source_prefers_manual_then_previous_then_existing():
    assert (
        _video_first_frame_source(
            "/static/manual-first.png",
            "/static/previous-last.png",
            "/static/existing-first.png",
        )
        == "/static/manual-first.png"
    )
    assert (
        _video_first_frame_source(
            "",
            "/static/previous-last.png",
            "/static/existing-first.png",
        )
        == "/static/previous-last.png"
    )
    assert (
        _video_first_frame_source(
            "",
            None,
            "/static/existing-first.png",
        )
        == "/static/existing-first.png"
    )
    assert (
        _video_first_frame_source(
            "/static/manual-first.png",
            "/static/previous-last.png",
            "/static/existing-first.png",
            mode="none",
        )
        == ""
    )


def test_existing_auto_frame_survives_only_without_a_previous_shot_or_with_continuity():
    previous = SimpleNamespace(id="clip-previous")

    assert _can_reuse_existing_first_frame(
        "auto", None, auto_continue=False, force_hold=False
    )
    assert _can_reuse_existing_first_frame(
        "auto", previous, auto_continue=True, force_hold=False
    )
    assert _can_reuse_existing_first_frame(
        "auto", previous, auto_continue=False, force_hold=True
    )
    assert not _can_reuse_existing_first_frame(
        "auto", previous, auto_continue=False, force_hold=False
    )
    assert not _can_reuse_existing_first_frame(
        "none", None, auto_continue=False, force_hold=False
    )


def test_clip_first_frame_mode_prefers_manual_and_honours_none():
    assert _first_frame_mode(SimpleNamespace(first_frame_origin="manual")) == "manual"
    assert _first_frame_mode(SimpleNamespace(first_frame_origin="none")) == "none"
    assert _first_frame_mode(SimpleNamespace(first_frame_origin="auto")) == "auto"
    assert _clip_first_frame_mode(
        [
            SimpleNamespace(first_frame_origin="none"),
            SimpleNamespace(first_frame_origin="manual"),
        ]
    ) == "manual"
    assert _clip_first_frame_mode(
        [
            SimpleNamespace(first_frame_origin="none"),
            SimpleNamespace(first_frame_origin="auto"),
        ]
    ) == "none"


@pytest.mark.asyncio
async def test_episode_reset_keeps_manual_first_frame(monkeypatch, tmp_path):
    manual_path = tmp_path / "manual.png"
    manual_path.write_bytes(b"manual")
    manual = SimpleNamespace(
        video_url="/static/manual.mp4",
        last_frame_url="/static/manual-last.png",
        first_frame_url="/static/manual.png",
        first_frame_origin="manual",
        status="ready",
        attempts=1,
        task_id="task-1",
    )
    automatic = SimpleNamespace(
        video_url="/static/auto.mp4",
        last_frame_url="/static/auto-last.png",
        first_frame_url="/static/auto.png",
        first_frame_origin="auto",
        status="ready",
        attempts=1,
        task_id="task-2",
    )
    no_inherit = SimpleNamespace(
        video_url=None,
        last_frame_url=None,
        first_frame_url="/static/old.png",
        first_frame_origin="none",
        status="framed",
        attempts=0,
        task_id=None,
    )

    class _Result:
        def __init__(self, rows):
            self.rows = rows

        def scalars(self):
            return self

        def all(self):
            return self.rows

    class _Session:
        def __init__(self):
            self.calls = 0

        async def execute(self, _query):
            self.calls += 1
            return _Result([manual, automatic, no_inherit] if self.calls == 1 else [])

        async def flush(self):
            return None

    monkeypatch.setattr(
        comic_mod.storage,
        "local_path",
        lambda url: manual_path if url == "/static/manual.png" else None,
    )

    await comic_mod.reset_episode_renders(
        _Session(), SimpleNamespace(id="episode-1")
    )

    assert manual.first_frame_url == "/static/manual.png"
    assert manual.first_frame_origin == "manual"
    assert automatic.first_frame_url is None
    assert automatic.first_frame_origin == "auto"
    assert no_inherit.first_frame_url is None
    assert no_inherit.first_frame_origin == "none"


@pytest.mark.asyncio
@pytest.mark.parametrize("status", [401, 402, 403, 503])
async def test_first_frame_account_errors_do_not_silently_submit_video(monkeypatch, status):
    from app.services.ark.client import ArkError
    from app.services.tasks.context import HandlerError

    async def fail_image(*_args, **_kwargs):
        raise ArkError("image channel unavailable", status_code=status)

    monkeypatch.setattr(comic_mod, "synth_first_frame", fail_image)
    kwargs = dict(
        prompt="过肩近景", prev_frame=None, clip_id="clip-1",
        hold_frame=False, spec_text="过肩近景", label="片段 1 首帧",
    )
    project = SimpleNamespace(config_json={"clip_qa": False})
    if status in (401, 402, 403):
        with pytest.raises(HandlerError, match="首帧生成失败，已停止出片"):
            await comic_mod._synth_first_frame_gated(None, None, project, **kwargs)
    else:
        assert await comic_mod._synth_first_frame_gated(None, None, project, **kwargs) is None


@pytest.mark.asyncio
async def test_automatic_reuse_does_not_redraw_the_previous_frame(monkeypatch):
    async def unexpected(*_args, **_kwargs):
        raise AssertionError("automatic continuity must not call a model")

    monkeypatch.setattr(comic_mod, "pick_model", unexpected)
    monkeypatch.setattr(comic_mod, "_check_first_frame_image", unexpected)

    result = await comic_mod._synth_first_frame_gated(
        SimpleNamespace(),
        None,
        SimpleNamespace(config_json={}),
        prompt="从上一段末帧起播，再缓慢拉远",
        prev_frame="/static/clip-1-last.jpg",
        clip_id="clip-2",
        hold_frame=True,
        reuse_frame="/static/clip-1-last.jpg",
        qa_reuse_frame=False,
        spec_text="中景",
        label="片段 2 首帧",
    )

    assert result == "/static/clip-1-last.jpg"








@pytest.mark.asyncio
async def test_image_mode_generates_and_persists_the_fragment_first_frame(monkeypatch):
    fragment = SimpleNamespace(
        id="fragment-1",
        clip_id=None,
        index=1,
        first_frame_url=None,
        video_url=None,
        status="pending",
        ref_image_urls=[],
        body="她推门进入房间。",
        frame_prompt="中景，她推门进入房间。",
        video_prompt="",
    )
    flushed = []
    synth_calls = []

    class _Session:
        async def flush(self):
            flushed.append(True)

    async def fake_synth(*_args, **kwargs):
        synth_calls.append(kwargs)
        return "/static/generated-first-frame.png"

    monkeypatch.setattr(comic_mod, "_synth_first_frame_gated", fake_synth)

    result = await comic_mod._generate_first_frame_only(
        SimpleNamespace(),
        _Session(),
        SimpleNamespace(config_json={}),
        fragment,
    )

    assert result == "/static/generated-first-frame.png"
    assert fragment.first_frame_url == result
    assert fragment.first_frame_origin == "manual"
    assert fragment.status == "framed"
    assert len(synth_calls) == 1
    assert synth_calls[0]["label"] == "镜 1 首帧"
    assert flushed


@pytest.mark.asyncio
async def test_auto_first_frame_reuses_an_existing_valid_frame(monkeypatch, tmp_path):
    frame_path = tmp_path / "existing-first-frame.png"
    frame_path.write_bytes(b"confirmed")
    fragment = SimpleNamespace(
        first_frame_url="/static/existing-first-frame.png",
        first_frame_origin="auto",
        clip_id=None,
        index=2,
    )
    class _Session:
        async def flush(self):
            return None

    async def unexpected_synth(*_args, **_kwargs):
        raise AssertionError("auto mode must reuse a valid first frame")

    monkeypatch.setattr(comic_mod.storage, "local_path", lambda _url: frame_path)
    monkeypatch.setattr(comic_mod, "_synth_first_frame_gated", unexpected_synth)

    result = await comic_mod._generate_first_frame_only(
        SimpleNamespace(
            param=lambda key, default=None: (
                "auto" if key == "first_frame_source" else default
            )
        ),
        _Session(),
        SimpleNamespace(config_json={}),
        fragment,
    )

    assert result == "/static/existing-first-frame.png"
    assert fragment.first_frame_origin == "manual"
    assert comic_mod._has_manual_first_frame(fragment)
    assert comic_mod._video_first_frame_source(
        fragment.first_frame_url, "/static/previous-tail.png", "",
        mode=comic_mod._first_frame_mode(fragment),
    ) == result


@pytest.mark.asyncio
async def test_image_mode_can_force_a_new_first_frame_without_previous_frame(
    monkeypatch,
):
    fragment = SimpleNamespace(
        id="fragment-2",
        clip_id="clip-2",
        index=2,
        first_frame_url=None,
        first_frame_origin="auto",
        video_url=None,
        status="pending",
        ref_image_urls=[],
        body="男孩蹲在沙发后。",
        frame_prompt="中景，男孩蹲在沙发后。",
        video_prompt="",
    )
    clip = SimpleNamespace(
        id="clip-2",
        index=2,
        shots=[],
        base_settings=None,
        video_url=None,
    )
    synth_calls = []

    class _Session:
        async def get(self, _model, key):
            assert key == "clip-2"
            return clip

        async def flush(self):
            return None

    async def fake_synth(*_args, **kwargs):
        synth_calls.append(kwargs)
        return "/static/rebuilt-first-frame.png"

    async def unexpected_prev(*_args, **_kwargs):
        raise AssertionError("new mode must ignore the previous clip frame")

    monkeypatch.setattr(comic_mod, "_synth_first_frame_gated", fake_synth)
    monkeypatch.setattr(comic_mod, "_clip_members", AsyncMock(return_value=[fragment]))
    monkeypatch.setattr(comic_mod, "_prev_clip_row", unexpected_prev)
    monkeypatch.setattr(comic_mod, "_prev_clip_last_frame", unexpected_prev)

    result = await comic_mod._generate_first_frame_only(
        SimpleNamespace(
            param=lambda key, default=None: (
                "new" if key == "first_frame_source" else default
            )
        ),
        _Session(),
        SimpleNamespace(config_json={}),
        fragment,
    )

    assert result == "/static/rebuilt-first-frame.png"
    assert fragment.first_frame_url == result
    assert fragment.first_frame_origin == "manual"
    assert synth_calls[0]["prev_frame"] is None
    assert synth_calls[0]["hold_frame"] is False
    assert synth_calls[0]["reuse_frame"] is None


@pytest.mark.asyncio
async def test_image_mode_force_new_does_not_skip_an_existing_first_frame(
    monkeypatch, tmp_path
):
    frame_path = tmp_path / "existing-first-frame.png"
    frame_path.write_bytes(b"existing")
    fragment = SimpleNamespace(
        id="fragment-existing",
        episode_id="episode-1",
        clip_id="clip-1",
        index=1,
        first_frame_url="/static/existing-first-frame.png",
        first_frame_origin="auto",
        status="framed",
        video_url=None,
    )
    episode = SimpleNamespace(id="episode-1", project_id="project-1")
    generated = []

    class _Result:
        def scalars(self):
            return self

        def all(self):
            return [fragment]

    class _Session:
        async def get(self, _model, key):
            assert key == "episode-1"
            return episode

        async def execute(self, _stmt):
            return _Result()

        async def flush(self):
            return None

    async def fake_get_project(_ctx):
        return SimpleNamespace(id="project-1", config_json={})

    async def fake_release_dead_renders(*_args, **_kwargs):
        return None

    async def fake_generate(_ctx, _session, _project, pending):
        generated.append(pending.id)
        return "/static/rebuilt-first-frame.png"

    monkeypatch.setattr(comic_mod, "_get_project", fake_get_project)
    monkeypatch.setattr(comic_mod, "release_dead_renders", fake_release_dead_renders)
    monkeypatch.setattr(comic_mod, "_generate_first_frame_only", fake_generate)
    monkeypatch.setattr(comic_mod.storage, "local_path", lambda _url: frame_path)

    ctx = SimpleNamespace(
        session=_Session(),
        task=SimpleNamespace(id="task-1", progress=0, result={}),
        user=SimpleNamespace(id="user-1"),
        param=lambda key, default=None: (
            "episode-1"
            if key == "episode_id"
            else "image"
            if key == "mode"
            else "new"
            if key == "first_frame_source"
            else default
        ),
    )

    result = await comic_mod.ComicRenderEpisode()._run(ctx)
    await comic_mod.ComicRenderEpisode()._run(ctx)

    assert generated == ["fragment-existing"]
    assert result.stage == "镜 1 首帧已生成"


@pytest.mark.asyncio
@pytest.mark.parametrize("muse,has_frame", [(False, True), (True, True), (False, False)])
async def test_video_generation_submits_existing_or_synthesized_first_frame(
    monkeypatch, tmp_path, muse, has_frame
):
    frame_path = tmp_path / "confirmed-first-frame.png"
    frame_path.write_bytes(b"confirmed")
    fragment = SimpleNamespace(
        id="fragment-1",
        episode_id="episode-1",
        clip_id="clip-1",
        index=1,
        video_url=None,
        status="framed",
        attempts=0,
        task_id=None,
        first_frame_url="/static/confirmed-first-frame.png" if has_frame else None,
        ref_image_urls=["/static/detail.png"],
        duration_sec=5,
        body="她推门进入房间。",
        frame_prompt="中景，她推门进入房间。",
        video_prompt="镜头缓慢推进。",
        prompt="镜头缓慢推进。",
    )
    clip = SimpleNamespace(
        id="clip-1",
        episode_id="episode-1",
        index=1,
        status="pending",
        video_status="pending",
        video_url=None,
        version=1,
        duration_sec=5,
        shots=[
            {
                "scene_name": "房间",
                "shot_size": "中景",
                "character_states": [{"character_name": "林默"}],
            }
        ],
        referenced_asset_ids=[],
        base_settings=None,
    )
    episode = SimpleNamespace(id="episode-1", project_id="project-1", index=1)
    project = SimpleNamespace(id="project-1", config_json={})

    class _Scalars:
        def __init__(self, rows):
            self._rows = rows

        def all(self):
            return self._rows

    class _Result:
        def __init__(self, rows):
            self._rows = rows

        def scalars(self):
            return _Scalars(self._rows)

    class _Session:
        def __init__(self):
            self.execute_count = 0

        async def get(self, _model, key):
            if key == "episode-parent":
                return SimpleNamespace(status="awaiting_poll")
            assert key == "episode-1"
            return episode

        async def execute(self, _stmt):
            self.execute_count += 1
            if self.execute_count == 1:
                return _Result([fragment])
            if self.execute_count == 2:
                return _Result([fragment])
            if self.execute_count == 3:
                return _Result([clip])
            if muse and self.execute_count == 4:
                assert _stmt.column_descriptions[0]["entity"] is comic_mod.ProjectAsset
                return _Result([])
            raise AssertionError(f"unexpected execute call {self.execute_count}")

        async def flush(self):
            pass

    task = SimpleNamespace(
        id="task-1",
        task_type="render_episode",
        result={},
        progress=0,
        upstream_task_id=None,
        poll_count=0,
    )
    ctx = SimpleNamespace(
        session=_Session(),
        task=task,
        user=SimpleNamespace(id="user-1"),
        param=lambda key, default=None: (
            "episode-1" if key == "episode_id"
            else "episode-parent" if key == "render_parent_id" else default
        ),
    )
    entry = SimpleNamespace(provider_key="provider-1", upstream_model="video-model")
    profile = SimpleNamespace(
        name="test",
        add_first_frame_lock=False,
        reference_audio=False,
        uses_native_speech=False,
    )
    if muse:
        profile = comic_mod.MUSE
    video_calls = []

    async def fake_get_project(_ctx):
        return project

    async def fake_release_dead_renders(*_args, **_kwargs):
        return None

    async def fake_pick_model(_ctx, _scene):
        return entry

    def fake_get_ark_client(_provider):
        return SimpleNamespace(protocol="ark")

    def fake_profile(_entry, _protocol):
        return profile

    async def fake_clip_prompt(*_args, **_kwargs):
        return "视频提示词", None

    async def fake_prev_frame(*_args, **_kwargs):
        return None

    async def fake_prev_row(*_args, **_kwargs):
        return None

    async def fake_scene_frame(*_args, **_kwargs):
        return None

    async def fake_asset_images(*_args, **_kwargs):
        return []

    async def fake_named_images(*_args, **_kwargs):
        return []

    async def fake_synth(*_args, **kwargs):
        assert not has_frame, "confirmed first frame must not be redrawn"
        assert kwargs["prev_frame"] is None
        return "/static/new-first-frame.png"

    async def fake_create_video(*_args, **kwargs):
        video_calls.append(kwargs)
        return "upstream-1"

    monkeypatch.setattr(comic_mod, "_get_project", fake_get_project)
    monkeypatch.setattr(comic_mod, "release_dead_renders", fake_release_dead_renders)
    monkeypatch.setattr(comic_mod, "pick_model", fake_pick_model)
    monkeypatch.setattr(comic_mod, "get_ark_client", fake_get_ark_client)
    monkeypatch.setattr(comic_mod, "_video_prompt_profile_of", fake_profile)
    monkeypatch.setattr(comic_mod, "_clip_video_prompt", fake_clip_prompt)
    monkeypatch.setattr(comic_mod, "_prev_clip_last_frame", fake_prev_frame)
    monkeypatch.setattr(comic_mod, "_prev_clip_row", fake_prev_row)
    monkeypatch.setattr(comic_mod, "_prev_clip_scene_frame", fake_scene_frame)
    monkeypatch.setattr(comic_mod, "_clip_asset_images", fake_asset_images)
    monkeypatch.setattr(comic_mod, "_clip_asset_images_named", fake_named_images)
    monkeypatch.setattr(comic_mod, "_synth_first_frame_gated", fake_synth)
    monkeypatch.setattr(comic_mod, "_ref_image_cap", lambda *_args, **_kwargs: 4)
    monkeypatch.setattr(comic_mod, "_upstream_image", lambda url, **kwargs: url)
    monkeypatch.setattr(comic_mod.storage, "local_path", lambda _url: frame_path)
    monkeypatch.setattr(comic_mod.storage, "absolute_url", lambda url: url)
    monkeypatch.setattr("app.services.ark.create_video_task", fake_create_video)

    result = await comic_mod.ComicRenderEpisode()._run(ctx)

    assert result.status == "awaiting_poll"
    assert result.upstream_task_id == "upstream-1"
    expected_frame = "/static/confirmed-first-frame.png" if has_frame else "/static/new-first-frame.png"
    assert video_calls[0]["image_url"] == expected_frame
    assert video_calls[0]["ratio"] == "16:9"
    assert fragment.first_frame_url == expected_frame
    if muse:
        assert video_calls[0]["extra_ref_urls"] == ["/static/detail.png"]
        assert "图2：补充视觉参考" in video_calls[0]["prompt"]


@pytest.mark.asyncio
async def test_missing_local_first_frame_is_not_reused(monkeypatch, tmp_path):
    missing = tmp_path / "missing-first-frame.png"
    fragment = SimpleNamespace(
        id="fragment-1",
        clip_id=None,
        index=2,
        first_frame_url="/static/missing-first-frame.png",
        video_url=None,
        status="framed",
        ref_image_urls=[],
        body="他抬头看向窗外。",
        frame_prompt="近景，他抬头看向窗外。",
        video_prompt="",
    )
    synth_calls = []

    class _Session:
        async def flush(self):
            pass

    async def fake_synth(*_args, **kwargs):
        synth_calls.append(kwargs)
        return "/static/regenerated-first-frame.png"

    monkeypatch.setattr(comic_mod.storage, "local_path", lambda _url: missing)
    monkeypatch.setattr(comic_mod, "_synth_first_frame_gated", fake_synth)

    result = await comic_mod._generate_first_frame_only(
        SimpleNamespace(),
        _Session(),
        SimpleNamespace(config_json={}),
        fragment,
    )

    assert result == "/static/regenerated-first-frame.png"
    assert fragment.first_frame_url == result
    assert len(synth_calls) == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("existing_auto", [False, True])
async def test_image_mode_can_retry_a_failed_hard_fragment(monkeypatch, existing_auto):
    fragment = SimpleNamespace(
        id="fragment-failed",
        episode_id="episode-1",
        clip_id="clip-4",
        index=5,
        first_frame_url="/static/existing.png" if existing_auto else None,
        first_frame_origin="auto",
        video_url=None,
        status="failed_hard",
    )
    episode = SimpleNamespace(id="episode-1", project_id="project-1", index=1)
    project = SimpleNamespace(id="project-1", config_json={})
    generated = []

    class _Result:
        def scalars(self):
            return self

        def all(self):
            return [fragment]

    class _Session:
        async def flush(self):
            return None

        async def get(self, _model, key):
            assert key == "episode-1"
            return episode

        async def execute(self, _stmt):
            return _Result()

    async def fake_generate(_ctx, _session, _project, pending):
        generated.append(pending.id)
        return "/static/retried-first-frame.png"

    async def fake_get_project(_ctx):
        return project

    async def fake_release_dead_renders(*_args, **_kwargs):
        return None

    monkeypatch.setattr(comic_mod, "_get_project", fake_get_project)
    monkeypatch.setattr(comic_mod, "_has_usable_first_frame", lambda _f: existing_auto)
    monkeypatch.setattr(comic_mod, "release_dead_renders", fake_release_dead_renders)
    monkeypatch.setattr(comic_mod, "_generate_first_frame_only", fake_generate)

    ctx = SimpleNamespace(
        session=_Session(),
        task=SimpleNamespace(id="task-1", progress=0, result={}),
        user=SimpleNamespace(id="user-1"),
        param=lambda key, default=None: (
            "episode-1"
            if key == "episode_id"
            else "image"
            if key == "mode"
            else default
        ),
    )

    result = await comic_mod.ComicRenderEpisode()._run(ctx)

    assert generated == ["fragment-failed"]
    assert result.stage == "镜 5 首帧已生成"


def test_first_frame_prompt_pins_cast_and_natural_pose():
    shot = {
        "scene_description": "灵光大回廊",
        "scene_continuity": "三人尚未分开",
        "shot_size": "中景",
        "composition": "三人同框",
        "performance_flow": ["法那提欧抱着婴儿", "罗妮耶走近"],
        "character_states": [
            {"character_name": "法那提欧", "state": "抱着婴儿"},
            {"character_name": "罗妮耶", "state": "走来"},
            {"character_name": "贝尔切", "state": "被抱着"},
        ],
    }
    clip = SimpleNamespace(shots=[shot])

    prompt = comic_mod._first_frame_prompt_for_clip([], clip)

    assert "必须同时出现且只出现 3 人" in prompt
    assert "法那提欧、罗妮耶、贝尔切" in prompt
    assert "禁止 T-pose、A-pose" in prompt
    assert "罗妮耶走近" not in prompt


def test_first_frame_does_not_import_future_entrance_from_shared_scene_layout():
    shot = {'scene_description': '雨夜的空候车亭', 'opening_composition': 'Mara独自坐在长椅上',
        'start_state': {'characters': [{'character_name': 'Mara', 'left_hand': '信封'}]},
        'direction': {'scene_id': 'S1', 'scene_layout': '货车从街尾驶来，Eli冲入亭子',
            'scene_axis': 'Mara与货车之间的轴线', 'scene_lighting': '货车的车头灯',
            'camera_side': 'A', 'coverage': 'single', 'subject': 'Mara', 'gaze_direction': 'down'}}
    prompt = comic_mod._shot_first_frame_prompt(shot)
    assert 'Mara' in prompt and '信封' in prompt
    assert '货车' not in prompt and 'Eli' not in prompt
