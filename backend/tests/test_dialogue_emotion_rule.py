"""11-25：官方英文稿的对白要带情绪；音色参考只管音色。"""
from app.services import h3_official as o


def test_rule_16_present():
    r = o.PLATFORM_RULES
    assert "16. 对白要有情绪" in r and "moderate volume" in r and "括号" in r


def test_voice_binding_says_timbre_only():
    draft = ("Scene：@山洞\nCharacters：@陆云\n\nintegrated_multimodal_description:\n"
             "[Shot 1] @陆云 asks: <d>[Chinese]你是谁？</d>\n\noverall_soundscape: wind")
    out = o.bind_voice_references(o.bind_pictures(draft, [("陆云", "character", 1)]), [("陆云", "u")])
    assert o.VOICE_TIMBRE_ONLY in out
