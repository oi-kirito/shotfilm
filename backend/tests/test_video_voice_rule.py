"""视频生成台的语言约束。

视频模型会自己配人声：中文提示词下也可能开口说英文（用户报「视频柯南说的英文」）。
这里锁死：中文提示词末尾补一句「只说中文普通话」，纯英文提示词不动
（免得把用户本来就要的英文配音拧成中文）。
"""

from app.services.tasks.handlers.video import VOICE_RULE, with_voice_rule


def test_chinese_prompt_gets_voice_rule():
    out = with_voice_rule("柯南蹲在沙发后，压低嗓音说话")
    assert out.startswith("柯南蹲在沙发后，压低嗓音说话")
    assert out.endswith(VOICE_RULE)


def test_english_prompt_is_untouched():
    en = "A detective crouches behind the sofa and whispers."
    assert with_voice_rule(en) == en


def test_rule_is_not_applied_twice_by_accident():
    # 调用方只该调一次；这里保证函数本身是幂等之外还看得出是拼接（末尾只有一条规则）
    out = with_voice_rule("柯南说话")
    assert out.count(VOICE_RULE) == 1
