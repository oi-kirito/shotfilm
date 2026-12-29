"""台词恰好包含动作词时，保留另一人的动作和跨镜的先后顺序。"""

import re
from types import SimpleNamespace

import pytest

from app.services.clip_prompt import drop_spoken_text, strip_spoken_from_visuals
from app.services.tasks.handlers import comic
from app.services.video_prompt_profiles import AGNES, GENERIC, MUSE, SEEDANCE


@pytest.mark.parametrize(("words", "action"), [
    ("打开门！", "林逸打开门，停在门槛内。"),
    ("打开门！", "打开门后，林逸侧身让路。"),
    ("打开门！", "林逸转动把手，打开门，随后停步。"),
    ("打开门！", "林逸说打开门锁需要钥匙。"),
    ("火车站。", "两人穿过火车站北广场。"),
    ("Stop!", "The Stopwatch is still running."),
    ("Wait!", "Waiter takes the cup."),
    ("100", "仪表读出100.50。"),
    ("100", "数字：100,000。"),
    ("打开门！", "动作：打开门。"),
    ("打开门！", "道具文字：打开门。"),
])
def test_exact_substrings_do_not_replace_an_action_or_part_of_a_longer_word(words, action):
    assert drop_spoken_text(action, [words]) == action


def test_duplicate_words_are_removed_only_where_they_are_spoken():
    line = "打开门！"
    text = "叶青喊打开门！林逸打开门，停在门槛内。叶青重复“打开门！”"
    cleaned = drop_spoken_text(text, [line])
    assert cleaned == "叶青喊这句台词！林逸打开门，停在门槛内。叶青重复这句台词"
    assert drop_spoken_text(cleaned, [line]) == cleaned
    assert "打开门" not in drop_spoken_text("打开门！", [line])


@pytest.mark.parametrize("lines", [["别回头！", "别回头看！"], ["别回头看！", "别回头！"]])
def test_overlapping_lines_are_redacted_as_complete_utterances(lines):
    text = "叶青说「别回头看！」林逸说别回头！"
    assert drop_spoken_text(text, lines) == "叶青说这句台词林逸说这句台词！"


@pytest.mark.parametrize(("text", "words"), [
    ("叶青：打开门！", "打开门！"), ("叶青低声说：打开门。", "打开门！"),
    ("Wait.", "Wait!"), ("He says Wait.", "Wait!"), ("She whispers 『Wait!』", "Wait!"),
])
def test_standalone_speech_and_explicit_line_cues_are_still_cleaned(text, words):
    assert drop_spoken_text(text, [words]).count("这句台词") == 1


def _draft():
    rows = [
        ("叶青", "打开门！", "林逸打开门，停在门槛内。"),
        ("林逸", "放下伞！", "叶青放下伞，接过信封。"),
    ]
    members = [SimpleNamespace(index=i, duration_sec=3, body=f"{who}：{line}\n△ {action}",
                               frame_prompt="", video_prompt="", prompt="")
               for i, (who, line, action) in enumerate(rows, 1)]
    clip = SimpleNamespace(index=1, title="交接", referenced_asset_ids=[], shots=[], prompt="", base_settings={})
    shots = [{"visual_content": action, "performance_flow": [f"{who}喊「{line}」", action],
              "speech": [{"speaker": who, "text": line}]} for who, line, action in rows]
    update = comic._prepare_clip_prompt_update(
        SimpleNamespace(description=""), None, clip, members, [], {"shots": shots})
    clip.shots, clip.prompt = update["shots"], update["prompt"]
    return clip, members, rows


@pytest.mark.asyncio
@pytest.mark.parametrize("profile", [GENERIC, MUSE, AGNES, SEEDANCE], ids=lambda p: p.name)
async def test_submitted_video_keeps_the_action_by_the_listener_after_each_line(profile):
    clip, members, rows = _draft()
    prompt, _ = await comic._clip_video_prompt(None, clip, members, profile=profile)
    for shot, (who, line, action) in zip(clip.shots, rows):
        assert shot["visual_content"] == action and shot["performance_flow"] == [f"{who}喊这句台词", action]
        assert clip.prompt.count(line) == 1 and action in prompt
    assert prompt.index(rows[0][2]) < prompt.index(rows[1][2])
    assert strip_spoken_from_visuals(clip.shots) == 0


def test_h3_second_cleanup_keeps_actions_in_their_shots_and_only_one_tag_per_utterance():
    clip, _, rows = _draft()
    lines = [{"who": who, "text": line, "start": i * 3 + .3, "end": i * 3 + 1}
             for i, (who, line, _) in enumerate(rows)]
    prompt = comic._assemble_h3_prompt(
        shots=clip.shots, base_settings={}, project=None, duration=6, dialogue=lines,
        voiceover=[], assets=[], doc_prompt=None, fallback_prompt="",
    )
    first, second = prompt.split("[Shot 1]")[1].split("[Shot 2]")
    for i, shot in enumerate([first, second]):
        who, words, action = rows[i]
        assert action in shot and rows[1 - i][2] not in shot
        assert f"{who}喊这句台词" in shot
        assert re.findall(r"<d>\[Chinese\]\s*([^<]+)</d>", shot) == [words]
