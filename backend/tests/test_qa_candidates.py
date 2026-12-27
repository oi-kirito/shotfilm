"""质检候选规则池：归一化去重、采纳文本、撤销回退。"""

from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from app.api import projects
from app.schemas import QaCandidateIn
from app.services import qa_candidates as pool


def test_normalize_ignores_punctuation_and_spacing():
    a = pool.normalize_rule("画面人数不对：背景多出一个人影")
    b = pool.normalize_rule("画面人数不对，背景多出一个人影。 ")
    assert a == b
    assert a  # 非空


def test_different_issues_keep_different_keys():
    a = pool.normalize_rule("人物与首帧参考不一致（脸/发型/服装漂移）")
    b = pool.normalize_rule("画面人数与设定不符")
    assert a != b


def test_normalize_empty_is_empty():
    assert pool.normalize_rule("") == ""
    assert pool.normalize_rule("；，。 ") == ""


def test_adopt_block_carries_rule_and_marker():
    block = pool.adopt_block("背景多出一个模糊人影")
    assert "背景多出一个模糊人影" in block
    assert "已确认规避" in block
    assert block.startswith("\n\n")


def test_adopt_block_strips_trailing_punctuation():
    block = pool.adopt_block("镜头中途推近； ")
    assert "镜头中途推近。" in block
    assert "推近；" not in block


def test_strip_adopted_reverts_only_tail_match():
    base = "原有系统提示词正文"
    block = pool.adopt_block("招牌上出现可读汉字")
    body = base + block

    assert pool.strip_adopted(body, block) == base
    # 采纳之后模板又被改过：尾部对不上，不能自动撤销
    assert pool.strip_adopted(body + "\n\n管理员后来加的一句", block) is None
    # 采纳文本为空：不做任何回退
    assert pool.strip_adopted(body, "") is None


def test_adopt_block_is_stable_for_duplicate_detection():
    # 同一条规则两次生成的块必须一模一样，否则「已在正文里」判不出来
    assert pool.adopt_block("对白轨近乎静音") == pool.adopt_block("对白轨近乎静音")


def test_good_block_uses_positive_marker():
    block = pool.adopt_block("同场景换景别只借陈设与光线", pool.KIND_GOOD)
    assert "同场景换景别只借陈设与光线" in block
    assert "已验证有效做法" in block
    assert "已确认规避" not in block


def test_issue_block_unchanged_without_kind():
    assert "已确认规避" in pool.adopt_block("背景多出人影")
    assert "已验证有效做法" not in pool.adopt_block("背景多出人影")


@pytest.mark.parametrize("kind", [pool.KIND_ISSUE, pool.KIND_GOOD])
def test_shot_feedback_names_the_correct_generation_stage(kind):
    text = "旁白期间人物保持闭口"
    block = pool.adopt_block(text, kind, stage="shots")
    assert "拆分镜头时" in block and "生成片段提示词时" not in block
    assert "生成片段提示词时" in pool.adopt_block(text, kind)
    assert pool.strip_adopted("原文" + block, block) == "原文"


def test_same_text_yields_different_blocks_by_kind():
    text = "镜头保持完全静止"
    assert pool.adopt_block(text, pool.KIND_GOOD) != pool.adopt_block(text, pool.KIND_ISSUE)
    # 未知 kind 退回问题口径，不会拼出半截块
    assert pool.adopt_block(text, "nonsense") == pool.adopt_block(text, pool.KIND_ISSUE)


@pytest.mark.asyncio
async def test_submit_endpoint_records_good_candidate(monkeypatch):
    captured = {}

    async def own(*args, **kw):
        return SimpleNamespace(id="p1", type="dushi_yanqing")

    async def record(session, **kw):
        captured.update(kw)
        return SimpleNamespace(id="c1")

    monkeypatch.setattr(projects, "_own", own)
    monkeypatch.setattr(projects.qa_pool, "record_candidate", record)
    monkeypatch.setattr(
        projects.qa_pool,
        "candidate_out",
        lambda row: {"id": row.id, "kind": captured.get("kind")},
    )
    out = await projects.submit_qa_candidate(
        "p1", QaCandidateIn(note="  同场景换景别只借陈设  "), None, None
    )
    assert captured["kind"] == pool.KIND_GOOD
    assert captured["project_type"] == "dushi_yanqing"
    assert captured["project_id"] == "p1"
    # 前后空白要剥掉再入库
    assert captured["note"] == "同场景换景别只借陈设"
    assert out["candidate"]["kind"] == "good"


@pytest.mark.asyncio
@pytest.mark.parametrize("note", ["   ", "镜" * (pool.RULE_MAX + 1)], ids=["empty", "too-long"])
async def test_submit_endpoint_rejects_empty_or_long_note(monkeypatch, note):
    async def own(*args, **kw):
        return SimpleNamespace(id="p1", type="dushi_yanqing")

    monkeypatch.setattr(projects, "_own", own)
    with pytest.raises(HTTPException) as err:
        await projects.submit_qa_candidate("p1", QaCandidateIn(note=note), None, None)
    assert err.value.status_code == 400
