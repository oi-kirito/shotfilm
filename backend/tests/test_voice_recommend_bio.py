"""配音推荐要看人物小传判性别（回归守卫）。

起因：苏建军（五十岁、养父、面容沧桑）在详情里被推成「旁白」。
根因是推荐只看「配音文案 + 外貌描述」，而外貌描述里一个性别词都没有
（苏建军、苏阳、周梅都这样），于是统统掉到中性旁白。
人物小传里有「养父 / 亲生母亲 / 之妻」这类亲属词，用它判性别准得多。

纯文本函数，不打上游、不连库。
"""

import pytest

from app.services.model_catalog import recommend_voice

# (角色名, 外貌描述, 人物小传, 期望性别的音色前缀)
CASES = [
    ("许青", "女，30岁上下，齐耳短发，深蓝工装外套。", "维修工，警觉而坚韧。", "female"),
    ("陈默", "男，35岁上下，深灰夹克。", "不善言辞。", "male"),
    (
        "苏念",
        "十八岁少女，身形清瘦，面容清秀。常穿素色布裙，系围裙。",
        "苏家养女，实为南城周家遗孤。被养母周梅当作仆役使唤。",
        "female",
    ),
    (
        "周梅",
        "四十余岁，体态微胖，面容刻薄，眼角有细纹。常穿暗红布衫。",
        "苏家养母，市井妇人，贪财刻薄。",
        "female",
    ),
    (
        "苏建军",
        "五十岁左右，身形瘦削，背微驼。面容沧桑，手指粗糙。",
        "苏念养父，性格懦弱沉默。暗中保存生母照片与铁盒。",
        "male",
    ),
    (
        "苏阳",
        "二十岁左右，身形偏胖，圆脸，头发凌乱。",
        "苏念养弟，游手好闲，啃老啃姐。",
        "male",
    ),
    (
        "陈律师",
        "四十岁左右，身形挺拔，穿深色西装，戴金丝眼镜，鬓角微白。",
        "南城周家委托律师。为人沉稳专业。",
        "male",
    ),
    (
        "周先生（已故）",
        "照片中为四十余岁男子，面容清俊，穿长衫，气质儒雅。",
        "苏念亲生父亲，南城周家主人。一直寻找女儿。",
        "male",
    ),
    (
        "苏念生母",
        "二十岁左右，面容清秀温婉，长发披肩，怀抱婴儿。",
        "苏念亲生母亲，年轻女子。",
        "female",
    ),
    (
        "周夫人",
        "未直接出场，仅通过短信出现。",
        "周先生之妻，苏念生父的遗孀。",
        "female",
    ),
]


@pytest.mark.parametrize("name,appearance,bio,want", CASES)
def test_bio_decides_gender_when_appearance_is_silent(name, appearance, bio, want):
    out = recommend_voice(
        text=f"我是{name}。{appearance}",
        name=name,
        description=appearance,
        bio=bio,
    )
    assert out["voice_key"].startswith(want), f"{name} 配成了 {out['voice_key']}"


def test_bio_position_wins_over_a_later_relation():
    """周先生小传里「亲生父亲」在前、「寻找女儿」在后，不能因为后出现的「女儿」判成女声。"""
    out = recommend_voice(
        text="我是周先生。照片中为四十余岁男子。",
        name="周先生",
        description="照片中为四十余岁男子，气质儒雅。",
        bio="苏念亲生父亲，一直寻找女儿。",
    )
    assert out["voice_key"].startswith("male")


def test_appearance_still_decides_without_bio():
    """没有小传时老逻辑照旧：靠外貌词判性别。"""
    out = recommend_voice(
        text="我是李巨基。二十多岁，皮肤黝黑，笑容憨厚。",
        name="李巨基",
        description="二十多岁，皮肤黝黑，笑容憨厚",
    )
    assert out["voice_key"] == "male_young"


@pytest.mark.parametrize(
    "name,role,appearance,bio,want",
    [
        (
            "沈砚",
            "主角",
            "二十岁上下，身形清瘦，脸型清秀，乌发半散。",
            "现代法医，穿越成侯府嫡女沈砚，凭验毒验尸的本事破局。",
            "female",
        ),
        (
            "裴执",
            "主角（男主角）",
            "二十七八岁，脸轮廓硬，下颌有淡青胡茬。",
            "提刑司主审官，被一封拿妹妹骨灰做要挟的密信逼着结案。",
            "male",
        ),
        (
            "沈庭山",
            "配角（父亲）",
            "六十上下，须发花白稀疏，皱纹深。",
            "沈家侯爷，沈砚之父，被诬毒害宁王。",
            "male",
        ),
        (
            "沈庭槐",
            "反派",
            "五十多岁，圆脸，蓄修剪整齐的短须。",
            "沈家二老爷，真凶。先拿嫂子试毒，再嫁祸兄长。",
            "male",
        ),
        (
            "监斩官",
            "配角",
            "五十多岁，蓄长须，穿绯红官袍。",
            "刑台主审监斩官，只求按期交差。",
            "male",
        ),
        (
            "柳婆",
            "配角",
            "六十上下，矮小干瘦，灰白头挽成小髻。",
            "沈家老仆，受沈庭槐指使给夫人下药。",
            "female",
        ),
        (
            "沈母",
            "配角",
            "四十多岁，鬓发凌乱，面黄肌瘦。",
            "沈砚之母，三个月前被慢性下毒身亡。",
            "female",
        ),
        (
            "沈砚之弟",
            "配角",
            "十二三岁男孩，身材瘦小。",
            "沈家幼子，与母亲一同被押上刑台。",
            "child",
        ),
    ],
)
def test_cast_relationships_and_roles_beat_collateral_words(
    name, role, appearance, bio, want
):
    out = recommend_voice(
        text=f"我是{name}。{appearance}",
        name=name,
        description=appearance,
        bio=bio,
        role=role,
    )
    if want == "child":
        assert out["voice_key"] == "child", f"{name} 配成了 {out['voice_key']}"
    else:
        assert out["voice_key"].startswith(want), f"{name} 配成了 {out['voice_key']}"


def test_adult_age_containing_ten_is_not_misread_as_child():
    out = recommend_voice(
        text="我是顾青。三十二岁，身形高挑，眉眼坚定。",
        name="顾青",
        description="三十二岁，身形高挑，眉眼坚定",
    )
    assert out["voice_key"] != "child"


def test_other_word_does_not_trigger_the_male_pronoun():
    out = recommend_voice(
        text="我是顾青。这个角色经常观察其他人，但描述里没有性别线索。",
        name="顾青",
    )
    assert not out["voice_key"].startswith("male")
