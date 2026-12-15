"""11-25 23:45：拆镜原文覆盖校验不再把场次标题 / 出场人物行当成「必须照抄的动作」。

起因：任务 ee05a10f 拆 5 段，每段第一次都因
「原文动作或信息遗漏、改写：日内北凉王府正厅 / 出场人物徐凤年袁南霆」被判不合格重拆，5 段花了约 30 分钟。
"""

import pytest

from app.services.tasks.handlers.comic import (
    _is_scene_heading_line,
    _is_scene_meta_line,
    _starts_new_scene,
    _storyboard_source_issues,
)


@pytest.mark.parametrize("line", [
    "日 内 北凉王府正厅",
    "日/内/北凉王府正厅",
    "【日】【内】北凉王府正厅",
    "日·内·北凉王府正厅",
    "日，外，江南道官道",
    "夜 外 青州驿前院",
    "日内北凉王府正厅",
    "北凉王府正厅 日 内",
    "北凉王府正厅｜日｜内",
    "江南道官道 / 日 / 外",
    "第三场",
    "场景：青州驿前院",
    "1-1 财务室｜日｜内",
])
def test_scene_headings_recognized(line):
    assert _is_scene_heading_line(line)
    assert _is_scene_meta_line(line)


@pytest.mark.parametrize("line", ["出场人物：徐凤年、袁南霆", "【出场人物】徐凤年 姜泥", "人物：徐凤年，赵宣素"])
def test_cast_lines_are_meta(line):
    assert _is_scene_meta_line(line)


@pytest.mark.parametrize("line", [
    "徐凤年抬头看向门外。",
    "夜外出巡的士兵从门口走过",
    "日落时分，徐凤年走进内院。",
    "他走到门口，看了看，外面下着雪",
    "袁南霆迈大步跨入南门，甲叶随步轻响。",
    "日光照在内院的石阶上",
    "夜里，内院一片寂静。",
])
def test_actions_still_checked(line):
    assert not _is_scene_meta_line(line)


def test_heading_and_cast_do_not_trigger_retry():
    source = "日 内 北凉王府正厅\n出场人物：徐凤年、袁南霆\n袁南霆迈大步跨入南门，甲叶随步轻响。"
    bodies = ["三十五毫米固定全景。北凉王府正厅里，徐凤年在案上展开诏书。袁南霆迈大步跨入南门，甲叶随步轻响。"]
    assert _storyboard_source_issues(source, bodies) == []


def test_real_action_omission_still_reported():
    source = "日 内 北凉王府正厅\n袁南霆迈大步跨入南门，甲叶随步轻响。\n徐凤年把诏书卷起收进袖中。"
    bodies = ["袁南霆迈大步跨入南门，甲叶随步轻响。"]
    issues = _storyboard_source_issues(source, bodies)
    assert any("诏书" in issue for issue in issues)


def test_time_first_heading_starts_new_chain():
    assert _starts_new_scene("日 外 江南道官道\n徐凤年牵马走上官道。")
    assert not _starts_new_scene("徐凤年牵马走上官道。")
