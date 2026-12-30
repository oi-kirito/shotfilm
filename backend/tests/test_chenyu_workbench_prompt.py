"""既有中文分镜转晨羽 T8 时不能按字符截断 U24 稿。"""
from types import SimpleNamespace as Row

from app.services.ark import chenyu
from app.services.tasks.handlers import comic


def test_legacy_shots_keep_picture_order_action_and_voice_when_over_budget():
    names = ["如意", "知春", "客厅"] + [f"道具{i}" for i in range(6)]
    assets = [Row(id=str(i), kind="character" if i < 2 else "scene" if i == 2 else "prop",
                  name=name, aliases=[], image_url=f"/{i}.jpg", description="棕色棉袄")
              for i, name in enumerate(names)]
    props = [{"prop_name": name, "state": "一件", "appearance": "棕色带有斑点" * 40} for name in names[3:]]
    shot = dict(start_sec=0, end_sec=5, visual_content="如意背对知春拉开窗帘。",
                start_state={"props": props}, end_state={"props": props},
                camera_movement="缓慢推近窗户", character_states=[{"character_name": name} for name in names[:2]])
    args = dict(shots=[shot], duration=5, assets=assets, base_settings=None,
                project=Row(prod_style="realistic", config_json={}), doc_prompt=None, fallback_prompt="",
                dialogue=[dict(who="如意", text="天亮了。", shot_index=0)],
                voiceover=[dict(who="知春", text="还好赶上了。", kind="inner", shot_index=0)])
    legacy = comic._assemble_h3_prompt(**args)
    assert len(legacy.encode()) > chenyu.MAX_PROMPT_BYTES
    assert comic._assemble_h3_for_target(t8=False, **args) == legacy
    result = comic._assemble_h3_for_target(t8=True, **args)
    assert len(result.encode()) <= chenyu.MAX_PROMPT_BYTES
    for heading in ("subject_definitions", "summary", "retention_analysis", "detailed_description",
                    "overall_soundscape", "non_diegetic_music"):
        assert heading + ":" in result
    for i, name in enumerate(names, 1):
        assert any(name in line and f"<Picture {i}>" in line for line in result.splitlines())
    for part in ("[Shot 1]", "0.00-5.00", "如意背对知春拉开窗帘。", "缓慢推近窗户",
                 "<d>[Chinese] 天亮了。</d>", "<d>[Chinese] 还好赶上了。</d>", "lips closed"):
        assert part in result
    assert props[0]["appearance"] == "棕色带有斑点" * 40

    args.update(assets=assets[:1], shots=[dict(start_sec=0, end_sec=5, visual_content="青年站定。")])
    assert comic._assemble_h3_for_target(t8=True, **args) == comic._assemble_h3_prompt(**args)
