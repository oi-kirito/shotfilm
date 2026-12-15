"""grsai 渠道的模型条目漏填 capabilities.image_protocol 时，出图参数方言兜底为 grsai。

11-23 全流程实测：默认生图模型 grsai:gpt-image-2.5 的条目没有 image_protocol，
后端按通用格式发 size="2K"，上游 400「Parameter data type error」。
"""

from types import SimpleNamespace

from app.services.tasks.handlers._shared import image_protocol_of


def _entry(provider_key, capabilities):
    return SimpleNamespace(provider_key=provider_key, capabilities=capabilities)


def test_grsai_without_protocol_falls_back_to_grsai():
    assert image_protocol_of(_entry("grsai", {})) == "grsai"
    assert image_protocol_of(_entry("GrSai", None)) == "grsai"
    assert image_protocol_of(_entry("grsai-backup", {"model_alias": "gpt-image-2.5"})) == "grsai"


def test_declared_protocol_wins():
    assert image_protocol_of(_entry("grsai", {"image_protocol": "media"})) == "media"
    assert image_protocol_of(_entry("agnes", {"image_protocol": "aggregator"})) == "aggregator"


def test_other_providers_unchanged():
    assert image_protocol_of(_entry("ark", {})) is None
    assert image_protocol_of(_entry("grsai2", {})) is None
    assert image_protocol_of(_entry("", None)) is None
