from types import SimpleNamespace

import pytest

from app.api import generations
from app.schemas import PromptPolishIn


@pytest.mark.asyncio
async def test_h3_polish_keeps_punctuation_and_repeated_dialogue_exactly(monkeypatch):
    raw = '<Subject 1> (S1) says, <d>[Chinese] 等等，等等，别走！</d>'
    result = 'detailed_description:\n[Shot 1] Static Shot, medium close-up. ' + raw
    calls = []

    async def resolve(*args, **kwargs):
        return SimpleNamespace(provider_key='p', upstream_model='text', model_str='p:text')

    async def chat(*args, **kwargs):
        calls.append(kwargs)
        return SimpleNamespace(text=result)

    monkeypatch.setattr(generations, 'resolve', resolve)
    monkeypatch.setattr(generations, 'get_ark_client', lambda key: SimpleNamespace(enabled=True))
    monkeypatch.setattr(generations, 'ark_chat', chat)
    output = await generations.polish_prompt(
        PromptPolishIn(text=raw, scene='video', target_model='minimax-h3', input_mode='ref2va'),
        SimpleNamespace(id='user'), object(),
    )
    assert calls[0]['messages'][-1]['content'] == raw
    assert output['prompt'] == result


def test_ref2va_polish_uses_adapted_reference_template():
    system = generations._visual_polish_system(
        PromptPolishIn(text='人物对话', scene='video', target_model='minimax-h3', input_mode='ref2va'), {},
    )
    assert 'fully_preserved' in system
    assert 'multi-view character reference sheet' in system
    assert 'Stable (S1)/(S2) IDs' in system
    assert 'sole source of plot and speech' in system
    assert 'JSON 对象' not in system


def test_h3_polish_preserves_long_shot_structure_and_duration():
    system = generations._visual_polish_system(
        PromptPolishIn(text='镜头1 <Picture 1> 说话人1：别走。', scene='video', duration=5),
        {'1': {'class_type': 'MiniMaxH3ReferenceToVideo'}},
    )
    assert 'MiniMax H3' in system
    assert '60–160' not in system
    assert '5 秒' in system
    assert '单镜头时不要扩写为多镜头' in system
    assert '台词原文' in system


def test_qwen_polish_uses_frozen_image_and_edit_constraints():
    system = generations._visual_polish_system(
        PromptPolishIn(text='保留图1人物，把背景换成雨夜'),
        {'1': {'class_type': 'TextEncodeQwenImage21'}},
    )
    assert 'Qwen Image' in system
    assert '冻结瞬间' in system
    assert '保留项与修改项' in system


@pytest.mark.parametrize('mode,expected', [('ref2va', 'subject_definitions'), ('i2va', '0秒实际首帧'), ('fl2va', '<Picture 2> 是实际尾帧'), ('l2va', '只在结束时抵达')])
def test_h3_polish_matches_input_mode(mode, expected):
    system = generations._visual_polish_system(
        PromptPolishIn(text='人物回头', scene='video', target_model='minimax-h3', input_mode=mode), {},
    )
    assert expected in system
    assert '动作、运镜和声音描述使用英文' in system
    assert '<d>[Chinese] 原词</d>' in system


@pytest.mark.asyncio
async def test_polish_rejects_another_users_workflow_before_model_call():
    class Session:
        async def get(self, *args):
            return SimpleNamespace(user_id='other-user', workflow_json={})

    with pytest.raises(generations.HTTPException) as exc:
        await generations.polish_prompt(
            PromptPolishIn(text='test', workflow_id='private-workflow'),
            SimpleNamespace(id='user-1'), Session(),
        )
    assert exc.value.status_code == 404


@pytest.mark.asyncio
async def test_mock_prompt_polish_is_idempotent_with_optional_source(monkeypatch):
    async def no_text_model(*args, **kwargs):
        return None

    monkeypatch.setattr(generations, "resolve", no_text_model)
    session = object()
    user = SimpleNamespace(id="user-1")
    raw = "雨夜老街，女孩撑伞回头，电影感侧逆光"

    first = await generations.polish_prompt(
        PromptPolishIn(text=raw, scene="image"),
        user,
        session,
    )
    second = await generations.polish_prompt(
        PromptPolishIn(
            text=first["prompt"],
            source_prompt=first["source_prompt"],
            scene="image",
        ),
        user,
        session,
    )

    assert first["mock"] is True
    assert first["source_prompt"] == raw
    assert second["source_prompt"] == raw
    assert second["prompt"] == first["prompt"]
    assert second["prompt"].count("主体构图清晰") == 1
    assert second["prompt"].count("主光方向明确") <= 1


@pytest.mark.asyncio
async def test_mock_prompt_polish_deduplicates_existing_tail_without_source(monkeypatch):
    async def no_text_model(*args, **kwargs):
        return None

    monkeypatch.setattr(generations, "resolve", no_text_model)
    raw = "雨夜老街，女孩撑伞回头"
    first = await generations.polish_prompt(
        PromptPolishIn(text=raw),
        SimpleNamespace(id="user-1"),
        object(),
    )

    second = await generations.polish_prompt(
        PromptPolishIn(text=first["prompt"]),
        SimpleNamespace(id="user-1"),
        object(),
    )

    assert second["prompt"] == first["prompt"]


@pytest.mark.asyncio
async def test_mock_prompt_polish_preserves_lines_and_adds_video_motion(monkeypatch):
    async def no_text_model(*args, **kwargs):
        return None

    monkeypatch.setattr(generations, "resolve", no_text_model)
    raw = "第一行：雨夜老街\n第二行：女孩撑伞回头，第二行：女孩撑伞回头"
    out = await generations.polish_prompt(
        PromptPolishIn(text=raw, scene="video"),
        SimpleNamespace(id="user-1"),
        object(),
    )

    assert out["source_prompt"] == raw
    assert "雨夜老街\n第二行" in out["prompt"]
    assert out["prompt"].count("第二行：女孩撑伞回头") == 1
    assert "镜头运动连贯" in out["prompt"]


@pytest.mark.asyncio
async def test_real_model_receives_original_prompt_on_repeated_optimization(monkeypatch):
    calls: list[dict] = []

    async def text_model(*args, **kwargs):
        return SimpleNamespace(
            provider_key="provider-1",
            model_str="text-model",
            upstream_model="upstream-text-model",
        )

    class Client:
        enabled = True

    async def fake_chat(client, **kwargs):
        calls.append(kwargs)
        return SimpleNamespace(text="优化后的专业提示词")

    monkeypatch.setattr(generations, "resolve", text_model)
    monkeypatch.setattr(generations, "get_ark_client", lambda key: Client())
    monkeypatch.setattr(generations, "ark_chat", fake_chat)
    user = SimpleNamespace(id="user-1")
    raw = "女孩撑伞回头"
    first = await generations.polish_prompt(PromptPolishIn(text=raw), user, object())
    second = await generations.polish_prompt(
        PromptPolishIn(text=first["prompt"], source_prompt=raw),
        user,
        object(),
    )

    assert first["source_prompt"] == raw
    assert second["source_prompt"] == raw
    assert calls[0]["messages"][-1]["content"] == raw
    assert calls[1]["messages"][-1]["content"] == raw


@pytest.mark.asyncio
async def test_mock_music_prompt_uses_music_dimensions_and_is_idempotent(monkeypatch):
    async def no_text_model(*args, **kwargs):
        return None

    monkeypatch.setattr(generations, "resolve", no_text_model)
    raw = "原创古风主题曲，热血，古筝和笛子"

    first = await generations.polish_prompt(
        PromptPolishIn(text=raw, scene="music"),
        SimpleNamespace(id="user-1"),
        object(),
    )
    second = await generations.polish_prompt(
        PromptPolishIn(
            text=first["prompt"],
            source_prompt=first["source_prompt"],
            scene="music",
        ),
        SimpleNamespace(id="user-1"),
        object(),
    )

    assert first["mock"] is True
    assert "节奏与段落推进自然" in first["prompt"]
    assert "构图" not in first["prompt"]
    assert "光线" not in first["prompt"]
    assert second["prompt"] == first["prompt"]


@pytest.mark.asyncio
async def test_music_prompt_uses_music_system_prompt(monkeypatch):
    calls: list[dict] = []

    async def text_model(*args, **kwargs):
        return SimpleNamespace(
            provider_key="provider-1",
            model_str="text-model",
            upstream_model="upstream-text-model",
        )

    class Client:
        enabled = True

    async def fake_chat(client, **kwargs):
        calls.append(kwargs)
        return SimpleNamespace(text="古风电影配乐，弦乐与笛声交织，节奏缓慢推进")

    monkeypatch.setattr(generations, "resolve", text_model)
    monkeypatch.setattr(generations, "get_ark_client", lambda key: Client())
    monkeypatch.setattr(generations, "ark_chat", fake_chat)

    await generations.polish_prompt(
        PromptPolishIn(text="悲伤但克制的古风配乐", scene="music"),
        SimpleNamespace(id="user-1"),
        object(),
    )

    system = calls[0]["messages"][0]["content"]
    assert "音乐制作人" in system
    assert "歌词由独立字段处理" in system
