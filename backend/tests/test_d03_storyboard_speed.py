from app.services.tasks.handlers.comic import _storyboard_needs_plan, _storyboard_retry_reason


def test_short_two_paragraph_script_skips_plan():
    text = "甲：你好。" * 40 + "\n\n" + "乙：再见。" * 40
    assert len(text) > 240
    assert not _storyboard_needs_plan(text, realistic=True, h3_groups=True)


def test_long_or_many_paragraph_script_keeps_plan():
    many = "\n\n".join(["甲：这是一段比较长的台词。" * 3] * 6)
    assert _storyboard_needs_plan(many, realistic=True, h3_groups=True)
    assert _storyboard_needs_plan("字" * 700, realistic=False, h3_groups=False)


def test_tiny_or_realistic_non_h3_never_plans():
    assert not _storyboard_needs_plan("字" * 100, realistic=False, h3_groups=True)
    assert not _storyboard_needs_plan("\n\n".join(["字" * 100] * 9), realistic=True, h3_groups=False)


def test_retry_reason():
    assert _storyboard_retry_reason([], has_shots=False) == "模型没有拆出镜头"
    assert _storyboard_retry_reason(["a", "b", "c", "d"], has_shots=True) == "a；b；c"


def test_storyboard_batch_budget_scales_with_segment_length():
    from app.services.tasks.handlers.comic import _storyboard_token_budget
    assert _storyboard_token_budget(300, batched=True) == 4096
    assert _storyboard_token_budget(700, batched=True) == 5600
    assert _storyboard_token_budget(3000, batched=True) == 12288
    assert _storyboard_token_budget(3000, batched=False) == 32768
