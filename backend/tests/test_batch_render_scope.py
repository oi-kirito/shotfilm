import pytest

from test_p11_chain_rules import _ctx, _episode, _scope, _wire


@pytest.mark.asyncio
@pytest.mark.parametrize("stale", [False, True])
async def test_batch_render_expansion_skips_clips_without_prompt(monkeypatch, stale):
    """旧客户端批量出片也不能替缺稿或稿件过期的中间段和后续段花钱。"""
    session = _episode(5)
    for clip in (session.clips[1], session.clips[3]):
        if stale:
            clip.prompt_stale = True
        else:
            clip.prompt = "  "
    _wire(monkeypatch, session, depends={"c2", "c3", "c4", "c5"})
    ctx = _ctx(session, fragment_ids=["f1", "f3"])
    assert await _scope(ctx) == ["f1", "f3"]
