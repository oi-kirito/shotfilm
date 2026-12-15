"""「AI 推荐」音色要按人设判性别（回归守卫）。

起因：李巨基（男，二十多岁，皮肤黝黑，穿钓鱼马甲，笑容憨厚）被推成「温柔女声」，
详情面板还标着「AI推荐」。两个原因：

1. 剧本资产提取把所有角色硬编成 `DEFAULT_VOICE_KEY`，根本没走过推荐；
2. 线索表只认台词里的人称词，人设里的外观 / 性格词一个都不认，最后掉默认值 ——
   而默认值恰好是女声。

纯文本函数，不打上游、不连库。跑法：
    cd backend && ./.venv/Scripts/python.exe -m pytest tests/ -q
"""

from app.services.model_catalog import recommend_voice

LIJUJI = (
    "我是李巨基。二十多岁，皮肤黝黑，穿旧T恤和钓鱼马甲，头戴遮阳帽，"
    "背着钓箱，笑容憨厚，眼神诚恳。；性格：诚恳、执着、憨直，有点自来熟。"
)


def test_male_character_description_gets_male_voice():
    out = recommend_voice(
        text=LIJUJI, name="李巨基", description="二十多岁，皮肤黝黑，穿旧T恤和钓鱼马甲"
    )
    assert out["voice_key"] == "male_young"
    assert out["name"] == "青年男声"
    assert out["reason"]


def test_female_character_description_gets_female_voice():
    out = recommend_voice(
        text="我是徐有容。二十五六岁，身材高挑丰满，黑长直发，精致妆容，气场强大。",
        name="徐有容",
    )
    assert out["voice_key"].startswith("female")


def test_explicit_female_word_beats_male_looks():
    """女性那条排在前面：写了「她」的人设不会被「黝黑」这类男性外观词抢走。"""
    out = recommend_voice(text="她皮肤黝黑，扎着马尾，是个女汉子。")
    assert out["voice_key"].startswith("female")


def test_no_signal_falls_back_to_neutral_not_female():
    """判不出性别时给中性音色 —— 掉到默认女声正是这次报障的根源。"""
    out = recommend_voice(text="我是张三。这个设定里没有任何性别线索。", name="张三")
    assert out["voice_key"] == "narrator"
