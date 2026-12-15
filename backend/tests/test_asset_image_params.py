"""资产出图的 (prompt, ratio) —— 走服务端拼装的三套模板。

本批 14 的口径是「角色必须三视图（横屏）」；本批 26 换成参考站的做法：
请求体只发**纯描述**（`description`），模板在服务端拼（见 services/image_prompt.py）。
这里锁死入口行为，避免以后有人把模板绕过去。

三视图那条要求现在住在模板的【构图】段里 —— 所以下面的断言改成查【构图】，
而不是查拼装结果里有没有「三视图」三个字。
"""

from types import SimpleNamespace

from app.services.tasks.handlers.comic import asset_image_params


def _asset(**kw) -> SimpleNamespace:
    base = dict(kind="character", name="李巨基", description="中年男人，寸头。神情诚恳。", prompt=None)
    base.update(kw)
    return SimpleNamespace(**base)


def _sections(text: str) -> dict[str, str]:
    out: dict[str, str] = {}
    for line in text.splitlines():
        if line.startswith("【") and "】" in line:
            head, _, body = line.partition("】")
            out[head + "】"] = body
    return out


def test_character_gets_the_three_view_board():
    """角色必须出三视图（头部特写 + 正 / 侧 / 后三个全身），画幅 16:9。"""
    prompt, ratio = asset_image_params(_asset(), "国漫风格")
    assert ratio == "16:9"
    comp = _sections(prompt)["【构图】"]
    assert "正面头部特写" in comp
    assert "正视、严格 90° 左侧视、后视" in comp
    assert "同高、同尺度、同基线" in comp


def test_character_prompt_carries_the_description_and_the_style():
    prompt, _ = asset_image_params(_asset(), "国漫风格")
    sec = _sections(prompt)
    assert sec["【主体】"] == "中年男人，寸头。"
    assert sec["【外观】"] == "神情诚恳"
    assert sec["【风格】"].startswith("国漫风格")


def test_every_kind_is_landscape():
    """三套模板统一 16:9 —— 场景、道具不再是方图（对齐参考站）。"""
    for kind in ("character", "scene", "prop"):
        _, ratio = asset_image_params(_asset(kind=kind, name="老屋"), "国漫风格")
        assert ratio == "16:9", kind


def test_scene_and_prop_do_not_get_the_character_board():
    for kind in ("scene", "prop"):
        prompt, _ = asset_image_params(_asset(kind=kind, name="老屋"), "国漫风格")
        sec = _sections(prompt)
        assert "【构图】" not in sec, kind
        assert "正面头部特写" not in prompt, kind


def test_legacy_prompt_is_used_when_there_is_no_description():
    """老行没有描述（导入数据）→ 退回自由文本 prompt，历史行为不变。"""
    prompt, ratio = asset_image_params(_asset(description=None, prompt="自定义提示词"), "国漫风格")
    assert prompt == "自定义提示词"
    assert ratio == "16:9"


def test_missing_description_and_prompt_falls_back_to_name_and_style():
    prompt, _ = asset_image_params(_asset(description=None, prompt=None), "国漫风格")
    assert prompt.startswith("国漫风格。李巨基：")


def test_prop_subject_includes_the_asset_name():
    """道具的 description 常只写用途 / 剧情，物件类型只在 name 上：“手机”的描述里
    没有一个“手机”，拼出来的【主体】必须带上名字，否则模型没东西可画。"""
    prompt, _ = asset_image_params(
        _asset(kind="prop", name="手机", description="苏念所用，存有苏阳撞人逃逸视频，可外放。"),
        "厚涂三维剧集动画风格",
    )
    assert _sections(prompt)["【主体】"].startswith("手机：")
    # 角色不受影响：描述本身就是主体，不额外加名字
    char, _ = asset_image_params(_asset(), "国漫风格")
    assert _sections(char)["【主体】"] == "中年男人，寸头。"


def test_style_reference_is_wired_into_the_server_template():
    prompt, _ = asset_image_params(
        _asset(),
        "厚涂三维剧集动画风格",
        style_reference=True,
    )
    assert "【画风锚点】" in prompt


def test_muse_character_template_keeps_crop_layout_without_unrelated_age_rules():
    prompt, ratio = asset_image_params(
        _asset(description="六岁男孩，圆脸，穿蓝色校服。"),
        "日漫赛璐璐风格",
        prompt_profile="muse",
    )
    assert ratio == "16:9"
    assert "六岁男孩" in prompt
    assert "左侧约30%" in prompt
    assert "正面、严格90°侧面、背面" in prompt
    assert "头顶位于同一水平线，鞋底位于同一水平线" in prompt
    assert "禁止近大远小" in prompt
    assert "三个全身视图使用相同的正交投影与缩放比例" in prompt
    assert "头像区与全身区之间保留清晰的竖向纯白间隔" in prompt
    assert "写「流浪汉" not in prompt
    assert "中老年" not in prompt
    assert "避免卡通" not in prompt
    assert len(prompt) < 850


def test_muse_scene_and_prop_templates_are_not_character_sheets():
    scene, _ = asset_image_params(
        _asset(kind="scene", description="木屋内有桌椅，男孩站在窗前。"),
        "日漫风格", prompt_profile="muse",
    )
    assert "男孩站" not in scene
    assert "无人" in scene
    assert "三视图" not in scene
    prop, _ = asset_image_params(
        _asset(kind="prop", name="手表", description="银色表壳，黑色表盘。"),
        "日漫风格", prompt_profile="muse",
    )
    assert "手表" in prop
    assert "单件" in prop
    assert "头部特写" not in prop
