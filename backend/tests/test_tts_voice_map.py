"""语音合成：界面音色 key → 上游音色 id 的映射。

起因：接硅基流动的 CosyVoice2 时，界面传的是我们自己的 key（`narrator`），
上游只认 `FunAudioLLM/CosyVoice2-0.5B:alex` 这种写法，
直接发过去被 400 Invalid voice 拒掉，旁白合成整个失败。

纯函数，不打上游、不连库。
"""

import pytest

from app.services.model_catalog import (
    NEUTRAL_VOICE_KEY,
    SILICONFLOW_TTS_PREFIX,
    upstream_voice,
    voice_info,
)

COSY = "FunAudioLLM/CosyVoice2-0.5B"


def test_siliconflow_voice_keys_are_mapped():
    assert upstream_voice(COSY, NEUTRAL_VOICE_KEY) == f"{COSY}:alex"
    assert upstream_voice(COSY, "female_warm") == f"{COSY}:bella"
    assert upstream_voice(COSY, "male_deep") == f"{COSY}:david"


def test_unknown_key_raises_instead_of_switching_voice():
    # 音色包里的 pack_XXXX 上游不认：原样传会被 400 Invalid voice 拒掉，整段配音
    # 跟着失败（实测：面馆老板配的就是 pack_0194，一句对白都合不进去）。
    with pytest.raises(ValueError, match="未知音色"):
        upstream_voice(COSY, "pack_0001")
    assert upstream_voice(COSY, "") == ""


def test_unknown_voice_info_raises():
    with pytest.raises(ValueError, match="未知音色"):
        voice_info("sao_unknown")


def test_other_providers_keep_their_own_voice_names():
    # 豆包那边用的是上游自己的音色 id，不能被 SiliconFlow 的映射改掉
    assert upstream_voice("doubao-tts-250520", NEUTRAL_VOICE_KEY) == NEUTRAL_VOICE_KEY
    assert upstream_voice("doubao-tts-250520", "zh_female_wanwanxiaohe_moon_bigtts") == (
        "zh_female_wanwanxiaohe_moon_bigtts"
    )


def test_prefix_constant_matches_the_model_id_used_in_config():
    assert SILICONFLOW_TTS_PREFIX == COSY
