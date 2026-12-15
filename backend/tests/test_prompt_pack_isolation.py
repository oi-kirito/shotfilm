"""Each genre must use its own prompt block in every built-in stage."""

from app.models.project import PROJECT_TYPES
from app.services.prompt_packs import type_prompt

STAGES = ("script", "shots", "clip")
TYPE_MARKERS = {
    "lishi_gudai": "历史古代剧",
    "chuantong_xuanhuan": "传统玄幻剧",
    "shenmo_xiuxian": "神魔修仙剧",
    "dushi_yanqing": "都市言情剧",
    "nongcun_xiangtu": "农村乡土剧",
    "guzhuang_chuanyue": "古装穿越剧",
    "kehuan_feitu": "科幻废土剧",
}


def test_each_type_uses_only_its_own_prompt_block():
    assert set(TYPE_MARKERS) == set(PROJECT_TYPES)
    for project_type, marker in TYPE_MARKERS.items():
        for stage in STAGES:
            body = type_prompt(project_type, stage)
            assert marker in body
            for other_type, other_marker in TYPE_MARKERS.items():
                if other_type != project_type:
                    assert other_marker not in body
