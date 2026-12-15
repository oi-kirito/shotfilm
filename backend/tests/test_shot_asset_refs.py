"""出片参考图要按**本镜**筛，不能把整个片段的资产图整组发上去。

实测：片段里只要有一个角色有定妆图，那一片段每一镜都会带上它（还有把构图钉死的
场景图）—— 模型就照着参考图摆位，提示词写的走位 / 在场关系全被盖掉（用户报
「生成视频对不上提示词」）。这里的命中口径是 2026-10-10 用户拍板的：
全名命中，或资产名的**最后 2–3 个字**命中（剧本里常写简称）。
"""

from app.services.tasks.handlers.comic import _name_mentioned


def test_full_name_hits():
    assert _name_mentioned("毛利兰端着两杯麦茶停在门口", "毛利兰")


def test_short_name_hits_last_two_chars():
    # 资产叫「江户川柯南」，剧本里写「柯南」
    assert _name_mentioned("柯南捏紧变声领结，压低嗓音说话", "江户川柯南")


def test_short_name_hits_last_three_chars():
    # 资产叫「毛利小五郎」，剧本里写「小五郎」
    assert _name_mentioned("看看小五郎，又看看柯南", "毛利小五郎")


def test_unrelated_character_misses():
    # 这一镜没有田中先生，他的定妆图不该跟着发上去
    assert not _name_mentioned("毛利兰端着两杯麦茶停在门口", "田中先生")


def test_scene_not_mentioned_verbatim_misses():
    # 镜头2 的文本里没有「毛利侦探事务所客厅」，那张场景图不该锁死这一镜的构图
    assert not _name_mentioned("柯南蹲在沙发后，左手捏紧变声领结", "毛利侦探事务所客厅")


def test_empty_inputs_miss():
    assert not _name_mentioned("", "毛利兰")
    assert not _name_mentioned("毛利兰", "")
