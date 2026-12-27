"""11-27 系统级打磨：有定妆图不写衣服、本地字幕检测、声源说话人不挡出片。"""

from PIL import Image, ImageDraw

from app.services import burned_subtitles as bs
from app.services import clip_local_checks as lc
from app.services import h3_official as o
from app.services.tasks.handlers import comic


CHEN = (
    "男性，三十岁上下，清瘦。黑色短发，偏左分，鬓角贴耳。常穿深灰色斜纹棉风衣、褪蓝棉质圆领衫、"
    "炭灰直筒牛仔裤和黑灰旧运动鞋，右手无名指戴哑光铁环。；性格：警觉克制，习惯穿梭在人群里观察。"
)


def test_strip_costume_keeps_face_and_ring_drops_clothes():
    out = o.strip_costume(CHEN)
    assert "风衣" not in out and "牛仔裤" not in out and "运动鞋" not in out
    assert "鬓角贴耳。" in out and "右手无名指戴哑光铁环。" in out
    # 性格部分不动（里面的「穿梭」不是衣服）
    assert out.endswith("；性格：警觉克制，习惯穿梭在人群里观察。")


def test_strip_costume_no_clothes_unchanged():
    text = "女性，二十多岁，圆脸，齐肩短发。"
    assert o.strip_costume(text) == text


def test_pictured_rules_say_no_garment_names():
    assert "不写具体衣物名称" in o._CHAR_NOTE_PICTURED
    assert "服装颜色以定妆图为准" in o._CHAR_NOTE_PICTURED and "不写颜色" in o._CHAR_NOTE_PICTURED
    assert "有定妆图的角色服装颜色以定妆图为准" in o.PLATFORM_RULES
    assert "jeans" in o.PLATFORM_RULES


def _frame(with_sub: bool) -> Image.Image:
    im = Image.new("L", (1000, 140), 90)
    d = ImageDraw.Draw(im)
    d.rectangle((0, 0, 1000, 40), fill=235)  # 亮的天空 / 白墙：没有深色描边，不该算字幕
    if with_sub:
        for x in range(300, 700, 22):
            d.rectangle((x - 3, 60, x + 15, 100), fill=10)
            d.rectangle((x, 63, x + 12, 97), fill=250)
    return im


def test_band_score_separates_subtitle_from_bright_area():
    assert bs.band_score(_frame(False)) < 2
    assert bs.band_score(_frame(True)) > bs.THRESHOLD


def test_short_centered_subtitle_with_few_white_pixels():
    def score(left, top):
        band = Image.new("L", (1000, 132), 20)
        draw = ImageDraw.Draw(band)
        # 三字短句，白色笔画只占整条的 6.55‰。
        for x in range(left, left + 120, 40):
            for dx in (0, 14, 28):
                draw.rectangle((x + dx, top, x + dx + 2, top + 31), fill=250)
        return bs.band_score(band)

    short = score(444, 80)
    assert bs.spans_from_scores([short] * 4) == [(0, 1)]
    assert bs.spans_from_scores([short] * 2) == []
    assert score(200, 80) < bs.THRESHOLD
    assert score(444, 10) < bs.THRESHOLD
    bars = Image.new("L", (1000, 132), 20)
    for y in (80, 108):
        ImageDraw.Draw(bars).rectangle((444, y, 555, y + 3), fill=250)
    assert bs.band_score(bars) < bs.THRESHOLD


def test_rail_or_window_edges_stay_below_subtitle_threshold_even_on_a_dark_scene():
    for bars in ([(0, 80, 999, 83)], [(0, 68, 999, 105)], [(250, 72, 750, 76), (250, 95, 750, 99)]):
        band = Image.new("L", (1000, 132), 20)
        draw = ImageDraw.Draw(band)
        for rect in bars:
            draw.rectangle(rect, fill=245)
        assert bs.band_score(band) < bs.THRESHOLD


def test_centered_compact_glyphs_can_trigger_review_but_a_single_short_light_cannot():
    band = Image.new("L", (960, 130), 20)
    pen = ImageDraw.Draw(band)
    for x in range(445, 515, 35):
        pen.rectangle((x, 71, x + 29, 99), outline=250, width=2)
        pen.rectangle((x + 14, 74, x + 15, 96), fill=250)
        pen.rectangle((x + 5, 85, x + 24, 86), fill=250)
    assert bs.band_score(band) >= bs.THRESHOLD
    lamp = Image.new("L", (960, 130), 20)
    ImageDraw.Draw(lamp).rectangle((442, 87, 518, 96), fill=242)
    assert bs.band_score(lamp) < bs.THRESHOLD


def test_compressed_thin_caption_stays_centered_before_counting():
    # 低分辨率压缩后，四字的白色笔画可能只占 2.7‰。
    for left, expected in [(440, True), (390, False)]:
        band = Image.new("L", (960, 130), 20)
        pen = ImageDraw.Draw(band)
        for x in range(left, left + 80, 20):
            pen.rectangle((x, 76, x + 17, 93), outline=240)
            pen.line((x + 6, 77, x + 6, 92), fill=240)
        assert (bs.band_score(band) >= bs.THRESHOLD) == expected


def test_spans_need_three_frames_in_a_row():
    scores = [0, 0, 20, 21, 22, 0, 30, 0, 0, 15, 16, 17, 18]
    assert bs.spans_from_scores(scores, fps=4) == [(0.5, 1.25), (2.25, 3.25)]


def test_review_only_warns():
    assert bs.review("/v.mp4", 2, []) is None
    r = bs.review("/v.mp4", 2, [(2.0, 3.5)])
    assert r["status"] == "pending_review" and "疑似烧进字幕" in r["reason"]
    assert r["video_url"] == "/v.mp4" and r["prompt_version"] == 2


def test_unknown_speaker_no_longer_blocks():
    import inspect

    src = inspect.getsource(comic._clip_voice_plan)
    assert "if not matches:" in src and "continue" in src
    assert "无法唯一对应角色资产" in src  # 名字对上多个角色（歧义）仍然报错


# ---- 第 2 轮（11-28）：场景沿用 / Scene 头部、镜头没切、可写字表面、比喻尺度 ----


def test_ensure_scene_mention_prepends_scene():
    text = "Scene：Open wooden doorway, viewed from the interior desk side\nCharacters：@陈磊"
    out = o.ensure_scene_mention(text, ["城南出租屋六楼内室"])
    assert out.startswith("Scene：@城南出租屋六楼内室 — Open wooden doorway")
    assert "Characters：@陈磊" in out


def test_ensure_scene_mention_keeps_existing():
    text = "Scene：@城南出租屋六楼内室\nCharacters：@陈磊"
    assert o.ensure_scene_mention(text, ["城南出租屋六楼内室"]) == text
    assert o.ensure_scene_mention(text, []) == text
    assert o.ensure_scene_mention("Scene：N/A", ["X"]) == "Scene：@X"


def test_rules_blank_signage_and_metaphor_scale():
    assert "blank / unlettered" in o.PLATFORM_RULES
    assert "horizon to horizon" in o.PLATFORM_RULES


def test_cuts_from_diffs_merges_and_ignores_edges():
    diffs = [1.0] * 359
    for k in (5, 100, 101, 200, 357):
        diffs[k] = 40.0
    # 5 → 0.25 秒（开头 0.3 秒内不算）；100/101 合并；357 → 14.9 秒（结尾 0.3 秒内不算）
    assert lc.cuts_from_diffs(diffs, fps=24, duration=15.0) == [4.21, 8.38]


def test_local_review_flags_missing_cuts_only_when_far_off():
    assert lc.build_review("/v.mp4", 1, subtitles=[], cuts=[3.0, 7.0, 11.0], expected=4) is None
    assert lc.build_review("/v.mp4", 1, subtitles=[], cuts=[5.0, 10.0], expected=4) is None  # 3/4 正常误差
    r = lc.build_review("/v.mp4", 1, subtitles=[], cuts=[4.0], expected=4)
    assert r["label"] == "镜头没切" and "成片只切出 2 个" in r["reason"]
    r = lc.build_review("/v.mp4", 1, subtitles=[(2.0, 3.0)], cuts=[], expected=4)
    assert r["label"] == "疑似字幕·镜头没切" and r["source"] == "local_check"
    assert lc.expected_shots("[Shot 1] a [Shot 2] b [Shot 3] c") == 3


# ---- 第 3 轮（11-28）：场次时间带进卡片、Scene 行地点对不上提醒 ----
def test_scene_heading_formats():
    assert o.scene_heading("△ 城南老街区，陈磊出租屋，夜，内景。老楼六层") == "城南老街区，陈磊出租屋，夜，内景"
    assert o.scene_heading("老街，外景，黄昏。") == "老街，外景，黄昏"
    assert o.scene_heading("2-3 出租屋 夜 内") == "2-3 出租屋 夜 内"


def test_scene_heading_ignores_normal_lines():
    assert o.scene_heading("陈磊站在面馆门口，看了三分钟。") == ""
    assert o.scene_heading("李雪（认真）：今天下午到现在，") == ""
    assert o.scene_heading("日落时分，内心很平静。") == ""


def test_check_output_flags_scene_elsewhere():
    text = ("Scene：@城南面馆后厨储物区 (platform binding). The action takes place in the adjoining dining room\n"
            "Characters：@陈磊\n\nintegrated_multimodal_description:\n[Shot 1] x")
    assert any("场景素材和剧情地点对不上" in h for h in o.check_output(text, lines=[], picture_count=0))
    ok = text.replace(" (platform binding). The action takes place in the adjoining dining room", "")
    assert not any("场景素材和剧情地点对不上" in h for h in o.check_output(ok, lines=[], picture_count=0))


def test_scene_header_excludes_later_events():
    from app.services import qingyu_marked as qm

    assert "后面才发生的事" in qm.script_format_rules("规则")
    assert "后面才发生的事件不写进来" in o.storyboard_rules(False)
    assert "本片段原文没写的事件" in o.CARD_DETAIL_NOTE


def test_costume_change_names():
    body = "△ 门外站着李雪。\n\n△ 李雪换了便装，穿着米色外套，头发还有点湿。"
    assert o.costume_change_names([body], ["李雪", "陈磊"]) == ["李雪"]
    assert o.costume_change_names(["李雪换了个话题。"], ["李雪"]) == []


def test_band_score_ignores_scattered_bright_spots():
    # 白球鞋 / 阳光地砖：亮白带深色边，但散在整个底部条 → 不算字幕
    im = Image.new("L", (1000, 140), 90)
    d = ImageDraw.Draw(im)
    for y in (5, 45, 85, 120):
        for x in range(100, 900, 120):
            d.rectangle((x - 4, y - 4, x + 34, y + 14), fill=10)
            d.rectangle((x, y, x + 30, y + 10), fill=250)
    assert bs.band_score(im) == 0.0
    assert bs.band_score(_frame(True)) > bs.THRESHOLD  # 一行字幕照样命中


def test_outfit_lock_keeps_reference_accessories():
    assert "keeping every accessory shown in the character reference" in o.PLATFORM_RULES
    assert "远景也不能丢" in o.PLATFORM_RULES


def test_rule_adjacent_same_person_shots_change_framing():
    assert "相邻镜头要切得出来" in o.PLATFORM_RULES and "cut to" in o.PLATFORM_RULES


def test_forced_scene_warning_in_writer():
    import inspect

    src = inspect.getsource(comic._generate_official_h3_impl)
    assert "scene_forced" in src and "这一段的地点可能没有场景素材" in src

