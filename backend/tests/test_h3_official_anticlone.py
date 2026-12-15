from app.services import h3_official as o


def test_anti_clone_comes_from_mother_prompt_not_platform_override():
    """11-24：防克隆用母提示词自带的 Closed Cast Lock，平台规则不再删头部、不再禁 @。"""
    r = o.PLATFORM_RULES
    assert "8. 防克隆" not in r and "本平台没有 @ 映射" not in r
    assert "Scene / Characters / Objects / Style / Duration / H3 Mode / Scene Layout" in r and "@名称" in r
    for live in (True, False):
        system = o.official_system(live)
        assert "Closed Cast Lock" in system and "one unique physical instance only" in system
