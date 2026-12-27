from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.models import ProjectAsset, ProjectClip
from app.models.base import Base
from app.services import h3_official, storage
from app.services.tasks.handlers.comic import (
    _assemble_h3_prompt,
    _h3_asset_limit,
    _h3_reference_assets,
    _h3_reference_images,
    _official_submit_text,
    _visual_clip_asset_ids,
)


def _shot():
    return {
        "shot_number": 1,
        "start_sec": 0,
        "end_sec": 5,
        "composition": "罗妮耶与月驱位于回廊中，蒂洁在画外。",
        "spatial_blocking": "蒂洁在远处，未入画，仅以声音存在。",
        "character_states": [
            {"character_name": "罗妮耶", "state": "停步回望"},
            {"character_name": "月驱", "state": "停在罗妮耶右侧"},
        ],
        "speech": [
            {
                "speaker": "蒂洁",
                "text": "罗妮耶，这边这边！",
                "speech_type": "dialogue",
                "start_sec": 0.3,
                "end_sec": 5,
            }
        ],
    }


def _train_clip():
    names = ["林逸", "听歌女孩", "麻子脸", "小平头", "眼镜男", "可乐拉环", "土屋堂屋", "火车硬座车厢"]
    rows = [
        ProjectAsset(id=str(i), project_id="p", name=name, image_url=f"/{i}.png",
                     kind="character" if i < 5 else "prop" if i == 5 else "scene")
        for i, name in enumerate(names)
    ]
    result = Mock()
    result.scalars.return_value.all.return_value = rows[::-1]
    session = SimpleNamespace(execute=AsyncMock(return_value=result))
    clip = ProjectClip(referenced_asset_ids=[a.id for a in rows], shots=[
        {"body": "麻子脸扔下可乐拉环。", "scene_name": "火车硬座车厢"},
        {"body": "小平头（惊讶）：你看！\n眼镜男：让我瞧瞧！"},
    ])
    return session, clip, {a.name: a for a in rows}


@pytest.mark.asyncio
async def test_h3_excludes_voice_only_people_even_when_the_whole_clip_has_no_visible_cast():
    session, clip, _ = _train_clip()
    clip.referenced_asset_ids = ["0", "7"]
    clip.shots = [{"scene_name": "火车硬座车厢", "character_states": [{"character_name": "林逸", "state": "仅画外音"}]}]
    assert [a.name for a in await _h3_reference_assets(session, clip)] == ["火车硬座车厢"]
    # 轻量分镜没有在场表，仍然按原有素材走。
    clip.shots = [{"scene_name": "火车硬座车厢", "body": "林逸望向窗外。"}]
    assert [a.name for a in await _h3_reference_assets(session, clip)] == ["林逸", "火车硬座车厢"]


@pytest.mark.asyncio
@pytest.mark.parametrize("limit", [2, 4, 9])
async def test_small_cast_follows_the_actual_scene_even_with_unused_picture_slots(limit):
    session, clip, _ = _train_clip()
    clip.referenced_asset_ids = ["0", "6", "7"]
    clip.shots = [{"scene_name": "火车硬座车厢", "body": "林逸：我想起了土屋堂屋。"}]
    assert [a.name for a in await _h3_reference_assets(session, clip, limit=limit)] == ["林逸", "火车硬座车厢"]
    assert await _h3_reference_images(session, clip, limit=limit) == [
        storage.absolute_url("/0.png"), storage.absolute_url("/7.png"),
    ]
    # 不擅自更换用户在手写稿中明确指向的场景。
    clip.prompt_edited = True
    for clip.prompt in ["Scene: @土屋堂屋", "Scene: 土屋堂屋[creative-asset:6]"]:
        assert "土屋堂屋" in [a.name for a in await _h3_reference_assets(session, clip, limit=9)]
    clip.prompt_edited = False
    clip.shots = [{"scene_name": "山间小站"}]
    assert [a.name for a in await _h3_reference_assets(session, clip, limit=limit)] == ["林逸"]
    clip.shots = [{"scene_name": "火车车厢内"}]
    assert [a.name for a in await _h3_reference_assets(session, clip, limit=limit)] == ["林逸", "火车硬座车厢"]
    clip.shots.append({"scene_name": "土屋堂屋"})
    assert {a.name for a in await _h3_reference_assets(session, clip, limit=9)} == {"林逸", "火车硬座车厢", "土屋堂屋"}


@pytest.mark.asyncio
@pytest.mark.parametrize("remote", ["林逸（画外音）", "电话里的小林", "林逸（电话音）", "林逸（旁白）"])
async def test_lightweight_remote_voice_keeps_its_audio_but_not_an_unseen_face(remote):
    from app.services.tasks.handlers import comic

    session, clip, people = _train_clip()
    caller = people["林逸"]
    caller.aliases, caller.voice_key = ["小林"], "male_steady"
    listener, train = people["小平头"], people["火车硬座车厢"]
    assets = list(people.values())
    member = SimpleNamespace(index=1, frame_prompt="场景：火车硬座车厢", video_prompt="",
                             body=f"△ 小平头侧耳听。{remote}：我到了。")
    clip.shots = comic._official_member_shots([member], assets)
    expected = [listener.id, train.id]
    clip.referenced_asset_ids = comic._official_member_refs([member], clip.shots, assets, [])
    assert clip.referenced_asset_ids == expected
    plan = await comic._clip_voice_plan(session, clip, [member], characters=assets[:5], include_narrator=True)
    assert [(voice.asset.id, voice.voice_key) for voice in plan] == [(caller.id, "male_steady")]
    clip.prompt = ("Scene: @火车硬座车厢\nCharacters: @小平头，@小林\nH3 Mode: T2VA\n"
                   "integrated_multimodal_description:\n[Shot 1] Exactly one person is visible: @小平头. "
                   "@小林 (S1), offscreen: <d>[Chinese]我到了。</d>\n\noverall_soundscape:\nAir.")
    comic._merge_official_mentions(clip, clip.prompt, assets)
    assert clip.referenced_asset_ids == expected
    # 旧稿的引用可能已经混入了发声人的图，预览、上传仍需遵守同一个选择。
    clip.referenced_asset_ids = [caller.id, *expected]
    assert [a.id for a in await _h3_reference_assets(session, clip)] == expected
    assert await _h3_reference_images(session, clip) == [storage.absolute_url(people[name].image_url)
                                                          for name in ("小平头", "火车硬座车厢")]
    clip.project_id = "p"

    async def submit(**kwargs):
        return await _official_submit_text(session, clip, clip.prompt, project=SimpleNamespace(id="p"),
                                           limit=9, offset=0, members=[member], audio_refs=[("林逸", "voice")], **kwargs)

    sent = await submit()
    assert "Characters: <Picture 1>\n" in sent and "<Picture 3>" not in sent
    assert "audio only using <Audio 1>" in sent and "No lip-sync" in sent
    assert sent.count("<d>[Chinese]我到了。</d>") == 1
    clip.prompt_edited = True
    assert caller.id in [a.id for a in await _h3_reference_assets(session, clip)]
    assert "Characters: <Picture 2>，<Picture 1>" in await submit()
    clip.prompt_edited = False
    picked = await _h3_reference_assets(session, clip, override_character_ids=[caller.id])
    assert [a.id for a in picked] == [caller.id, train.id]
    assert "Characters: 小平头，<Picture 1>" in await submit(override_character_ids=[caller.id])


@pytest.mark.asyncio
@pytest.mark.parametrize("body", [
    "△ 林逸举起听筒。林逸（电话音）：我到了。", "林逸（心声）：我到了。",
    "林逸（画外音）：我到了。\n林逸：有人吗？", "△ 林逸从门外走进来。\n林逸（旁白）：我到了。",
])
async def test_a_character_seen_elsewhere_still_has_a_picture_during_offscreen_dialogue(body):
    from app.services.tasks.handlers import comic

    session, clip, people = _train_clip()
    member = SimpleNamespace(index=1, frame_prompt="", video_prompt="", body=body)
    clip.shots = comic._official_member_shots([member], list(people.values()))
    clip.referenced_asset_ids = ["0"]
    assert [a.name for a in await _h3_reference_assets(session, clip)] == ["林逸"]


@pytest.mark.asyncio
async def test_wrong_light_in_automatic_mentions_does_not_add_an_old_set_or_change_a_line():
    session, clip, people = _train_clip()
    people["土屋堂屋"].name = "候车亭·日"
    people["火车硬座车厢"].name = "候车亭·夜"
    clip.project_id = "p"
    clip.referenced_asset_ids = ["7"]
    clip.shots = [{"scene_name": "候车亭·夜", "scene_asset_ids": ["7"], "scene_time": "晚上"}]
    clip.prompt = "Scene: @候车亭·日\n[Shot 1] Rain at @候车亭·日. <d>[Chinese]看，@候车亭·日。</d>"

    async def submit():
        return await _official_submit_text(session, clip, clip.prompt, project=SimpleNamespace(id="p"), limit=4, offset=0)

    sent = await submit()
    assert "Scene: <Picture 1>\n" in sent and "Rain at <Picture 1>" in sent
    assert "<d>[Chinese]看，@候车亭·日。</d>" in sent
    assert clip.referenced_asset_ids == ["7"]
    assert clip.prompt.startswith("Scene: @候车亭·日")
    clip.prompt_edited = True
    assert "Scene: <Picture 2>" in await submit()
    clip.prompt_edited = False
    clip.shots += [{"scene_name": "候车亭·日", "scene_asset_ids": ["6"], "scene_time": "日"}]
    assert "Scene: <Picture 2>" in await submit()


def test_identical_scene_suffixes_never_choose_another_room_or_the_wrong_time_of_day():
    rows = [SimpleNamespace(id=str(i), name=name, kind="scene") for i, name in enumerate(
        ["火车软座车厢", "火车硬座车厢", "候车亭·日", "候车亭·夜"],
    )]
    ids = [a.id for a in rows]
    assert _visual_clip_asset_ids([{"scene_name": "火车硬座车厢"}], ids, rows) == ["1"]
    assert _visual_clip_asset_ids([{"scene_name": "火车车厢"}], ids, rows) == []
    assert _visual_clip_asset_ids([{"scene_name": "候车亭", "scene_time": "夜"}], ids, rows) == ["3"]
    assert _visual_clip_asset_ids([{"scene_asset_ids": ["2"]}], ids, rows) == ["2"]


@pytest.mark.asyncio
async def test_h3_crowded_clip_selects_speakers_and_current_scene_before_other_cast():
    session, clip, _ = _train_clip()
    assets = await _h3_reference_assets(session, clip)
    assert [a.name for a in assets] == ["小平头", "眼镜男", "火车硬座车厢", "麻子脸"]
    # 首帧占用 Picture 1 后，实际上传数组、图片编号、音色编号仍需指向同一个人。
    urls = await _h3_reference_images(session, clip, limit=3)
    assert urls == [storage.absolute_url(f"/{n}.png") for n in (3, 4, 7)]
    draft = "Scene: @火车硬座车厢\nCharacters: @小平头, @眼镜男\nintegrated_multimodal_description:\n"
    prompt = await _official_submit_text(session, clip, draft, project=SimpleNamespace(id="p"), limit=3, offset=1)
    prompt = h3_official.bind_voice_references(prompt, [("小平头", "a"), ("眼镜男", "b")])
    assert "Scene: <Picture 4>" in prompt
    assert "Only <Picture 2> speaks using <Audio 1>" in prompt
    assert "Only <Picture 3> speaks using <Audio 2>" in prompt


@pytest.mark.asyncio
async def test_h3_large_workflow_keeps_the_whole_cast_and_current_scene_in_upload_order():
    session, clip, _ = _train_clip()
    clip.prompt = "Scene: @火车硬座车厢\nCharacters: @眼镜男, @林逸, @麻子脸, @听歌女孩, @小平头"
    assets = await _h3_reference_assets(session, clip, limit=9)
    assert {a.name for a in assets} == {"林逸", "听歌女孩", "麻子脸", "小平头", "眼镜男", "火车硬座车厢", "可乐拉环"}
    submitted = await _official_submit_text(session, clip, clip.prompt, project=SimpleNamespace(id="p"), limit=9, offset=0)
    urls = await _h3_reference_images(session, clip, limit=9)
    for i, asset in enumerate(assets, 1):
        assert urls[i - 1] == storage.absolute_url(asset.image_url)
        if asset.kind == "character":
            assert f"<Picture {i}> 是角色{asset.name}的定妆图" in submitted
    assert "土屋堂屋" not in submitted
    assert len(await _h3_reference_images(session, clip)) == 4
    assert len(await _h3_reference_images(session, clip, limit=3)) == 3


def test_h3_reserves_room_for_distinct_user_images():
    members = [SimpleNamespace(ref_image_urls=["/a.png", "/a.png"]), SimpleNamespace(ref_image_urls=["/b.png"])]
    assert _h3_asset_limit(9, members) == 7
    assert _h3_asset_limit(8, []) == 8
    assert _h3_asset_limit(None, members) is None


@pytest.mark.asyncio
async def test_unlinked_prop_in_plain_text_stays_out_of_h3_uploads():
    session, clip, _ = _train_clip()
    clip.prompt_edited = True
    clip.referenced_asset_ids = ["3", "7"]
    clip.prompt = "Scene: @火车硬座车厢\nCharacters: @小平头\nObjects: 可乐拉环\n@小平头捡起可乐拉环。"
    submitted = await _official_submit_text(
        session, clip, clip.prompt, project=SimpleNamespace(id="p"), limit=4, offset=0,
    )
    assert "Objects: 可乐拉环" in submitted
    assert "Scene: <Picture 2>" in submitted
    assert clip.referenced_asset_ids == ["3", "7"]
    assert await _h3_reference_images(session, clip) == [storage.absolute_url(f"/{n}.png") for n in (3, 7)]


@pytest.mark.asyncio
async def test_h3_structured_speech_ignores_voiceover_and_respects_manual_references():
    session, clip, _ = _train_clip()
    clip.shots = [{
        "speech": [{"speaker": "林逸", "speech_type": "voice_over", "text": "我想起来了。"},
                   {"speaker": "眼镜男", "text": "让我瞧瞧！"}],
        "scene_name": "火车硬座车厢",
    }]
    assets = await _h3_reference_assets(session, clip, limit=2)
    assert [a.name for a in assets] == ["眼镜男", "火车硬座车厢"]
    clip.prompt_edited = True
    clip.prompt = "Objects: @可乐拉环"
    assets = await _h3_reference_assets(session, clip, limit=3)
    assert [a.name for a in assets] == ["眼镜男", "火车硬座车厢", "可乐拉环"]
    clip.prompt = "<Picture 1> 是角色林逸的定妆图\nScene: <Picture 2>"
    assert [a.name for a in await _h3_reference_assets(session, clip, limit=1)] == ["林逸"]
    clip.prompt = ""
    clip.referenced_asset_ids = ["1", "0"]
    assert [a.name for a in await _h3_reference_assets(session, clip)] == ["听歌女孩", "林逸"]


@pytest.mark.asyncio
async def test_h3_reference_slots_ignore_empty_and_duplicate_urls_before_truncation():
    session, clip, by_name = _train_clip()
    by_name["麻子脸"].image_url = storage.absolute_url("/3.png")
    by_name["林逸"].image_url = " "
    assets = await _h3_reference_assets(session, clip)
    assert [a.name for a in assets] == ["小平头", "眼镜男", "火车硬座车厢", "可乐拉环"]
    assert await _h3_reference_images(session, clip, limit=0) == []


@pytest.mark.asyncio
async def test_h3_reference_assets_keep_visible_cast_and_drop_offscreen_speaker():
    engine = create_async_engine("sqlite+aiosqlite:///:memory:")
    async with engine.begin() as connection:
        await connection.run_sync(Base.metadata.create_all)
    session_factory = async_sessionmaker(engine, expire_on_commit=False)

    ids = ["ronie", "tiese", "corridor", "sword", "moon-dragon"]
    async with session_factory() as session:
        session.add_all(
            [
                ProjectAsset(
                    id="ronie",
                    project_id="project-1",
                    kind="character",
                    name="罗妮耶",
                    image_url="/ronie.png",
                ),
                ProjectAsset(
                    id="tiese",
                    project_id="project-1",
                    kind="character",
                    name="蒂洁",
                    image_url="/tiese.png",
                ),
                ProjectAsset(
                    id="corridor",
                    project_id="project-1",
                    kind="scene",
                    name="灵光大回廊",
                    image_url="/corridor.png",
                ),
                ProjectAsset(
                    id="sword",
                    project_id="project-1",
                    kind="prop",
                    name="月影之剑",
                    image_url="/sword.png",
                ),
                ProjectAsset(
                    id="moon-dragon",
                    project_id="project-1",
                    kind="character",
                    name="月驱",
                    image_url="/moon-dragon.png",
                ),
                ProjectClip(
                    id="clip-1",
                    project_id="project-1",
                    episode_id="episode-1",
                    index=1,
                    title="回廊一声唤",
                    duration_sec=5,
                    shots=[_shot()],
                    referenced_asset_ids=ids,
                ),
            ]
        )
        await session.commit()
        clip = await session.get(ProjectClip, "clip-1")

        assets = await _h3_reference_assets(session, clip, limit=4)

        assert [asset.name for asset in assets] == [
            "罗妮耶",
            "月驱",
            "灵光大回廊",
            "月影之剑",
        ]

    await engine.dispose()


def test_h3_prompt_marks_non_visible_speaker_as_offscreen():
    prompt = _assemble_h3_prompt(
        shots=[_shot()],
        base_settings={},
        project=None,
        duration=5,
        dialogue=[
            {
                "who": "蒂洁",
                "text": "罗妮耶，这边这边！",
                "start": 0.3,
            }
        ],
        voiceover=[],
        assets=[],
        doc_prompt="",
        fallback_prompt="",
    )

    assert "the off-screen speaker 蒂洁" in prompt
    assert "strictly off-screen and voice-only" in prompt
    assert "the on-screen speaker 蒂洁" not in prompt


def test_h3_reference_preserves_identity_without_copying_reference_framing():
    shot = _shot()
    shot["dramatic_purpose"] = "DIRECTOR_ONLY_EXPLANATION"
    prompt = _assemble_h3_prompt(
        shots=[shot], base_settings={}, project=None, duration=5,
        dialogue=[], voiceover=[],
        assets=[ProjectAsset(id="ronie", project_id="p", kind="character",
                             name="罗妮耶", image_url="/ronie.png")],
        doc_prompt="", fallback_prompt="",
    )
    assert "DIRECTOR_ONLY_EXPLANATION" not in prompt
    assert "do not copy the reference pose, framing or background" in prompt
    # 11-23：人物按 SHUO 口径 fully_preserved（身份 / 五官 / 发型 / 体型 / 服装），姿势构图不继承
    assert "fully_preserved - identity, facial features, hairstyle, body proportions" in prompt
    assert "[Shot 1] 0.00-5.00 seconds" in prompt


def test_h3_current_shot_does_not_leak_future_events_from_scene_plan():
    shot = _shot()
    shot['direction'] = {
        'scene_id': 'S1', 'scene_layout': '面包车从街尾驶来，停在亭外。',
        'scene_axis': '以面包车为锚点', 'scene_lighting': '面包车车灯射向候车亭',
        'coverage': 'single', 'subject': '罗妮耶', 'camera_side': 'A',
        'gaze_direction': 'down', 'cut_reason': '给下一镜作铺垫',
    }
    shot['scene_description'] = '冷白灯管照亮长椅。'
    prompt = _assemble_h3_prompt(
        shots=[shot], base_settings={}, project=None, duration=5,
        dialogue=[], voiceover=[], assets=[], doc_prompt='', fallback_prompt='',
    )
    assert '面包车' not in prompt
    assert '给下一镜作铺垫' not in prompt
    assert '冷白灯管' in prompt
