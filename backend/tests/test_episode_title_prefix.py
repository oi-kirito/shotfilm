"""11-25：续导入的分集标题去掉重复的「第N集」前缀。"""
from app.api.projects import _strip_episode_title_prefix as strip


def test_strip_prefix():
    assert strip("第4集 师徒辞别") == "师徒辞别"
    assert strip("第十二集：夜雨") == "夜雨"
    assert strip("EP 3 - 重逢") == "重逢"
    assert strip("## 第5话 龙眼遇蛇") == "龙眼遇蛇"


def test_keep_chapter_and_empty():
    assert strip("第二章 家传祖物") == "第二章 家传祖物"
    assert strip("第4集") == "第4集"
    assert strip("山洞定约") == "山洞定约"
