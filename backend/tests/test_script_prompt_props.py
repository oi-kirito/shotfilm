"""剧本分析提示词：道具的 description 必须是「供 AI 绘画用」的外观描述。

回归点：这一字段原来是空的（`"description":""`），模型就把剧情 / 用途填进去，
出图阶段再照着剧情画人 —— 实测「手机」被画成了西装半身像、「遗嘱文件」被画成了
角色设定图。补上要求后，同一段剧本里道具描述变成了「黑色智能手机，屏幕亮起…」。
"""

from app.services.tasks.handlers.comic import _SCRIPT_SYSTEM


def test_prop_description_asks_for_a_drawing_ready_look():
    line = next(l for l in _SCRIPT_SYSTEM.splitlines() if '"props"' in l)
    assert "供AI绘画用" in line
    assert "不要写剧情" in line


def test_scene_and_prop_descriptions_are_visual_only():
    assert "画面里看得见的东西" in _SCRIPT_SYSTEM
