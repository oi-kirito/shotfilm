"""11-24：有旁白的 H3 片段要带固定的旁白音色参考，绑定句写 the off-screen narrator。"""
from app.services import h3_official as o

DRAFT = ("Scene：@山路\nCharacters：@怪人\n\nintegrated_multimodal_description:\n"
         "[Shot 1] The narrator says <d>[Chinese]这一带人迹罕至。</d>\n\noverall_soundscape: wind")


def test_narrator_binding_line():
    out = o.bind_voice_references(o.bind_pictures(DRAFT, [("怪人", "character", 1)]), [("旁白", "u")])
    assert "Only the off-screen narrator speaks using <Audio 1>" in out
    assert "<Audio 1> 是画外旁白的音色参考" in out.partition("\n")[0]
    assert "Only 旁白" not in out


def test_voice_label():
    assert o.voice_label("旁白") == "the off-screen narrator"
    assert o.voice_label("陆云") == "陆云"
