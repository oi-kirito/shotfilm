"""11-28：按片段选角色形象（services/clip_looks.py + 出片 / 衔接 / 写稿接线）。"""

import inspect
from types import SimpleNamespace as NS

from app.services import clip_looks as cl
from app.services.tasks.handlers import comic

UNIFORM = {"id": "a1", "url": "/u/white.png", "label": "白大褂", "source": "generate", "at": 1}
CASUAL = {"id": "b2", "url": "/u/beige.png", "label": "便装", "source": "upload", "at": 2}


def _li(**kw):
    base = dict(id="lx", kind="character", name="李雪", image_url="/u/white.png", looks=[UNIFORM, CASUAL],
                description="女性")
    base.update(kw)
    return NS(**base)


def _clip(looks=None, refs=("lx",), index=1):
    return NS(asset_looks=looks, referenced_asset_ids=list(refs), index=index)


def test_effective_image_url_uses_clip_choice():
    li = _li()
    assert cl.effective_image_url(li, _clip()) == "/u/white.png"
    assert cl.effective_image_url(li, _clip({"lx": {"look": "b2", "url": "/u/beige.png"}})) == "/u/beige.png"


def test_resolve_falls_back_to_url_then_current():
    li = _li()
    # 旧数据存的是临时 id「current」：按 url 找
    assert cl.effective_image_url(li, _clip({"lx": {"look": "current", "url": "/u/beige.png"}})) == "/u/beige.png"
    # 那套被删了：退回当前形象
    assert cl.effective_image_url(li, _clip({"lx": {"look": "zz", "url": "/u/gone.png"}})) == "/u/white.png"
    # 场景 / 道具不吃形象选择
    scene = _li(kind="scene")
    assert cl.effective_image_url(scene, _clip({"lx": {"look": "b2", "url": "/u/beige.png"}})) == "/u/white.png"


def test_apply_clip_looks_is_read_only_proxy():
    li, other = _li(), _li(id="cl", name="陈磊", image_url="/u/chen.png", looks=[])
    out = cl.apply_clip_looks([li, other], _clip({"lx": {"look": "b2", "url": "/u/beige.png"}}))
    assert out[0].image_url == "/u/beige.png" and out[0].name == "李雪" and out[0].look_label == "便装"
    assert out[1] is other
    assert li.image_url == "/u/white.png"  # 原素材没被改
    try:
        out[0].image_url = "x"
        raise AssertionError("proxy should be read-only")
    except AttributeError:
        pass
    assert cl.apply_clip_looks([li], _clip())[0] is li


def test_with_look_set_and_clear():
    clip = _clip({"lx": {"look": "a1", "url": "/u/white.png"}})
    assert cl.with_look(clip, "lx", CASUAL) == {"lx": {"look": "b2", "url": "/u/beige.png"}}
    assert cl.with_look(clip, "lx", None) is None


def test_look_switched_between_clips():
    li = _li()
    prev = _clip(index=1)
    cur = _clip({"lx": {"look": "b2", "url": "/u/beige.png"}}, index=2)
    assert cl.look_switched(cur, prev, [li]) == ["李雪"]
    assert cl.look_switched(_clip({"lx": {"look": "b2", "url": "/u/beige.png"}}), cur, [li]) == []
    # 选的就是当前形象，等于没换
    assert cl.look_switched(_clip({"lx": {"look": "a1", "url": "/u/white.png"}}), prev, [li]) == []
    # 上一段没出场这个角色：不算换装
    assert cl.look_switched(cur, _clip(refs=("cl",)), [li]) == []


def test_wiring_in_render_and_continuity_and_writer():
    for select_refs in (comic._h3_reference_assets, comic._visual_reference_assets):
        assert "_reference_candidates" in inspect.getsource(select_refs)
    assert "_clip_assets_with_images" in inspect.getsource(comic._reference_candidates)
    assert "apply_clip_looks" in inspect.getsource(comic._clip_assets_with_images)
    assert "_clip_look_switched" in inspect.getsource(comic._requires_previous_frame)
    src = inspect.getsource(comic._generate_official_h3_impl)
    assert "look_labels" in src and "look_descs" in src and "服装以本段定妆图为准" in src
    assert "在片段面板的参考图下面给这一段" in src


def test_character_check_uses_clip_looks():
    from app.services import character_check

    assert "apply_clip_looks" in inspect.getsource(character_check.clip_inputs)


def test_clip_out_has_asset_looks():
    from app.api._ser import clip_out

    assert '"asset_looks"' in inspect.getsource(clip_out)
