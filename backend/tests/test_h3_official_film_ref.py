"""11-24：官方英文稿不带导演名和片名，摄影特征保留。"""
from app.services import h3_official as o

STYLE = ("Style：3D anime CG animation; oriental-ink-fantasy preset. Primary cinematic reference: Zhao Ji \u2014 New Gods: "
         "Yang Jian (2022); selected for its layered mountain settings and clear figure placement. Use diagonal ridge "
         "silhouettes and cool side light.")


def test_strip_keeps_camera_features():
    out = o.strip_film_reference(STYLE)
    assert "Zhao Ji" not in out and "New Gods" not in out and "2022" not in out
    assert "Cinematic approach: layered mountain settings and clear figure placement." in out
    assert "diagonal ridge silhouettes" in out and out.startswith("Style：3D anime CG animation")


def test_strip_dash_without_year_and_noop():
    out = o.strip_film_reference("Primary cinematic reference: Ang Lee \u2014 Crouching Tiger; apply soft haze.")
    assert "Ang Lee" not in out and out == "Cinematic approach: apply soft haze."
    plain = "Style：photorealistic live-action film footage, natural light."
    assert o.strip_film_reference(plain) == plain


def test_clean_output_and_bind_strip():
    draft = "Scene：@书店\nCharacters：@林川\n" + STYLE + "\n\nintegrated_multimodal_description:\n[Shot 1] @林川 nods."
    assert "Zhao Ji" not in o.clean_output(draft)
    assert "Zhao Ji" not in o.bind_pictures(draft, [("林川", "character", 1)])


def test_platform_rule_15():
    assert "15. 不写导演名和片名" in o.PLATFORM_RULES and "Cinematic approach" in o.PLATFORM_RULES
