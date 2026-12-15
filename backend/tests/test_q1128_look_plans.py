"""11-28：形象规划（look_plans）—— 剧情里的几套形象，片段按集自动选；出图每套一张；剧本分析输出 looks。"""

import inspect
from types import SimpleNamespace as NS

from app.services import clip_looks as cl
from app.services.tasks.handlers import comic

KID = {"id": "k1", "url": "/u/kid.png", "label": "幼年", "source": "generate", "at": 1}
ADULT = {"id": "a1", "url": "/u/adult.png", "label": "成年", "source": "generate", "at": 2}


def _lu(plans=None, **kw):
    base = dict(id="lu", kind="character", name="陆云", image_url="/u/adult.png", looks=[KID, ADULT],
                description="男性，脸型清秀，眉形秀长。；性格：坚毅", look_plans=plans)
    base.update(kw)
    return NS(**base)


PLANS = [
    {"id": "p1", "label": "幼年", "desc": "七八岁，锦缎长衫", "from_episode": 1, "look_id": "k1"},
    {"id": "p2", "label": "成年", "desc": "十八岁，玄青长袍", "from_episode": 3, "look_id": "a1"},
]


def _clip(looks=None):
    return NS(asset_looks=looks, referenced_asset_ids=["lu"])


def test_plan_for_episode_picks_latest_started():
    lu = _lu(PLANS)
    assert cl.plan_for_episode(lu, 1)["label"] == "幼年"
    assert cl.plan_for_episode(lu, 2)["label"] == "幼年"
    assert cl.plan_for_episode(lu, 3)["label"] == "成年"
    assert cl.plan_for_episode(lu, 9)["label"] == "成年"
    assert cl.plan_for_episode(lu, None) is None


def test_effective_image_follows_plan_but_manual_wins():
    lu = _lu(PLANS)
    assert cl.effective_image_url(lu, _clip(), 1) == "/u/kid.png"
    assert cl.effective_image_url(lu, _clip(), 4) == "/u/adult.png"
    manual = _clip({"lu": {"look": "a1", "url": "/u/adult.png"}})
    assert cl.effective_image_url(lu, manual, 1) == "/u/adult.png"
    # 没有规划的老项目：照旧当前形象
    assert cl.effective_image_url(_lu(None), _clip(), 1) == "/u/adult.png"


def test_apply_proxy_carries_plan_label_and_desc():
    lu = _lu(PLANS)
    out = cl.apply_clip_looks([lu], _clip(), 1)[0]
    assert out.image_url == "/u/kid.png" and out.look_label == "幼年" and "七八岁" in out.look_desc
    # 规划选中的恰好是当前形象：图不变，但写稿仍拿到这套的名字和描述
    same = cl.apply_clip_looks([lu], _clip(), 3)[0]
    assert same.image_url == "/u/adult.png" and same.look_label == "成年"


def test_unbound_plan_does_not_auto_pick():
    plans = [dict(PLANS[0], look_id=None), dict(PLANS[1])]
    lu = _lu(plans)
    assert cl.plan_for_episode(lu, 1)["label"] == "成年"  # 只剩有图的那套，最早的先用
    assert cl.pending_plan(lu)["label"] == "幼年"
    assert cl.pending_plan(_lu(PLANS)) is None


def test_merge_plans_keeps_bound_images_by_label():
    fresh = [{"label": "幼年", "appearance": "七八岁", "from_episode": 1},
             {"label": "成年", "appearance": "十八岁", "from_episode": 4}]
    merged = cl.merge_plans(PLANS, fresh)
    assert [p["look_id"] for p in merged] == ["k1", "a1"] and merged[1]["from_episode"] == 4
    assert cl.merge_plans(None, [{"label": "唯一", "appearance": "x"}]) is None


def test_plan_description_puts_own_age_first_and_drops_personality():
    text = cl.plan_description(_lu(PLANS), PLANS[0])
    assert text.startswith("七八岁，锦缎长衫（本套形象「幼年」") and "不变的特征：男性，脸型清秀，眉形秀长" in text
    assert "性格" not in text


def test_age_plans_skip_main_reference():
    assert cl.plan_changes_age(_lu(PLANS), PLANS[0])
    assert not cl.plan_changes_age(_lu(PLANS), {"label": "便装", "desc": "米色外套，牛仔裤"})
    src = __import__("inspect").getsource(comic.ComicExtractAssets._run)
    assert "use_main_ref" in src and "plan_changes_age" in src


def test_codex_local_assets_run_one_at_a_time():
    from app.api import projects as api

    assert api._asset_parallelism("codex-local:codex-image") == 1
    assert api._asset_parallelism("grsai:gpt-image") == api._ASSET_TASK_PARALLELISM
    rows = list(range(6))
    assert len(api._split_asset_rows(rows, 1)) == 1 and len(api._split_asset_rows(rows)) == 4


def test_look_switch_across_episodes_breaks_chain():
    lu = _lu(PLANS)
    assert cl.look_switched(_clip(), _clip(), [lu], 3, 2) == ["陆云"]
    assert cl.look_switched(_clip(), _clip(), [lu], 2, 1) == []


def test_pseudo_character_filter():
    assert comic._PSEUDO_CHARACTER.search("男性，无独立出场定妆，沿用陆云的先天缺魂特征与陆家血脉识别。")
    assert not comic._PSEUDO_CHARACTER.search("七八岁初登场，后成长为十八岁少年")


def test_script_system_asks_for_looks_and_no_pseudo_roles():
    assert '"looks"' in comic._SCRIPT_SYSTEM and "from_episode" in comic._SCRIPT_SYSTEM
    assert "只建真正出场的角色" in comic._SCRIPT_SYSTEM


def test_extract_and_split_wiring():
    src = inspect.getsource(comic.ComicExtractAssets._run)
    assert "pending_plan" in src and "_PlanAsset" in src and "plan_only" in src
    assert "_bind_plan_look" in inspect.getsource(comic.ComicExtractAssets.poll)
    assert comic.ComicSplitLooks.task_type == "split_looks"


def test_bind_plan_look_records_labelled_look():
    lu = _lu([dict(PLANS[0], look_id=None), dict(PLANS[1])], looks=[ADULT])
    look_id = comic._bind_plan_look(lu, lu.look_plans[0], "/u/kid2.png")
    assert any(x["url"] == "/u/kid2.png" and x["label"] == "幼年" for x in lu.looks)
    assert cl.normalize_plans(lu.look_plans)[0]["look_id"] == look_id
    assert lu.image_url == "/u/adult.png"


# ---- 声音跟着形象走（11-28）
VPLANS = [dict(PLANS[0], voice_key="child"), dict(PLANS[1], voice_key="male_young")]


def test_voice_plan_follows_episode_and_manual_choice():
    lu = _lu(VPLANS, voice_key="child")
    assert cl.voice_plan(lu, _clip(), 1)["voice_key"] == "child"
    assert cl.voice_plan(lu, _clip(), 3)["voice_key"] == "male_young"
    # 手动给片段选了成年那套形象：声音也用成年那套
    assert cl.voice_plan(lu, _clip({"lu": {"look": "a1", "url": "/u/adult.png"}}), 1)["voice_key"] == "male_young"
    assert cl.voice_plan(_lu(None), _clip(), 1) is None


def test_voice_asset_proxy_drops_upload_and_swaps_key():
    lu = _lu(VPLANS, voice_key="child", audio_url="/u/my_voice.mp3")
    same = cl.voice_asset(lu, _clip(), 1)
    assert same.voice_key == "child" and same.audio_url is None
    inherited = _lu([dict(VPLANS[0], voice_key=None), VPLANS[1]], voice_key="child", audio_url="/u/my_voice.mp3")
    assert cl.voice_asset(inherited, _clip(), 1) is inherited
    adult = cl.voice_asset(lu, _clip(), 3)
    assert adult.voice_key == "male_young" and adult.audio_url is None and adult.name == "陆云"
    assert lu.voice_key == "child" and lu.audio_url == "/u/my_voice.mp3"


def test_merge_plans_keeps_user_voice():
    fresh = [{"label": "幼年", "appearance": "七八岁"}, {"label": "成年", "appearance": "十八岁"}]
    merged = cl.merge_plans(VPLANS, fresh)
    assert [p["voice_key"] for p in merged] == ["child", "male_young"]


def test_split_recommends_voice_per_look():
    lu = _lu([dict(PLANS[0], voice_key=None), dict(PLANS[1], voice_key=None)], voice_key="child")
    lu.description = "男性，七八岁初登场，十八岁上山。"
    out = comic._with_plan_voices(lu, lu.look_plans)
    assert out[0]["voice_key"] == "child"
    assert out[1]["voice_key"] and out[1]["voice_key"] != "child"


def test_audio_refs_use_voice_asset():
    import inspect

    assert "voice_asset" in inspect.getsource(comic._clip_audio_refs)

