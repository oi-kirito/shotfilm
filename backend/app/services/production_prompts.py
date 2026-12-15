"""Compile each production shot against its actual ordered H3 references."""

import json
import re

from app.services.ark.text import chat
from app.services.dialogue import dialogue_lines
from app.services.h3_prompt_template import H3_REF2VA_SYSTEM

SECTIONS = ('subject_definitions', 'summary', 'retention_analysis', 'detailed_description', 'overall_soundscape', 'non_diegetic_music')
BASE_SECTIONS = ('integrated_multimodal_description', 'overall_soundscape', 'non_diegetic_music')
SHOT_SOURCE_RULES = (
    'Treat this storyboard card as the sole source of plot and speech. Preserve its existing cuts, '
    'speaker ownership, dialogue order and punctuation, and the opening and ending physical states. '
    'Do not add a cast member, prop, bridge action, or an event from the next card. '
    'Apply the specified camera, lighting and visual style through observable choices. '
    'Use a film reference only when the source specifies one. '
    'Preserve the selected project rendering style; live-action examples must not overwrite animation or ink styles. '
    'For each shot express its narrative function through start composition, development and end composition. '
    'Carry world-space anchors, seated or standing posture, support surfaces, gaze targets, prop holders and hands '
    'through camera cuts and off-screen intervals. Never reset blocking to suit a new framing. '
    'Keep source-supported preparation, breath, emphasis and the end-of-line reaction within the dialogue timing. '
    'Only the assigned speaker articulates speech; listeners remain silent and voiceover stays audio-only. '
    'Missing reference pictures do not remove source-authorized characters. Exclude unassigned people or voices '
    'from reference backgrounds. Preserve required prop and UI text with sufficient reading time. '
)
ENGLISH_OUTPUT = (
    'Every section must use English prose, including action, camera, lighting, and sound. '
    'Translate the source instead of copying its Chinese sentences or field labels. '
    'Translate isolated cinematography words too; do not mix untranslated Chinese words into English sentences. '
    'Keep only bound reference names, speaker names, original dialogue in <d> tags, '
    'and explicitly required quoted on-screen text in their original language. '
)
EDIT_NOTES_SEPARATOR = '\n\n--- SAVED SHOT EDITS ---\n'
EDIT_PRIORITY = (
    'When SAVED SHOT EDITS are supplied, apply their explicit visual, camera, action and sound changes '
    'to the specified shots, overriding conflicting draft prose. Keep the locked shot count, timing, '
    'reference bindings, and tagged dialogue. Integrate the edits into the English sections without copying the edit notes. '
)

_MOVIE_REFERENCE = re.compile(r'\b(?:Primary cinematic reference|film reference)\s*:', re.IGNORECASE)
_SUBTITLE_VERB = re.compile(r'(?i)\b(?:add|render|generate|include|show|display|burn)\b([^.\n]{0,40}?)\b(?:subtitles?|captions?)\b')
_SUBTITLE_NEGATION = re.compile(r"(?i)\b(?:no|not|never|without|nor|zero|free of)\b|n't")


def requests_subtitles(text: str) -> bool:
    """真的要求加字幕才算：「Render … without subtitles」「do not add captions」这类否定句不算。

    11-23 实测：旧正则把 no subtitles 写法误判成「要求新增字幕」，整稿被拒、白白重写一次。
    """
    for match in _SUBTITLE_VERB.finditer(text or ''):
        before = (text or '')[max(0, match.start() - 24):match.start()]
        if _SUBTITLE_NEGATION.search(match.group(1)) or _SUBTITLE_NEGATION.search(before):
            continue
        return True
    return False


def _shot_description(prompt: str) -> str:
    return re.split(
        r'(?:detailed_description|integrated_multimodal_description):',
        prompt, maxsplit=1,
    )[-1].split('overall_soundscape:', 1)[0]


def _shot_order(prompt: str) -> list[str]:
    detail = re.sub(r'<d>.*?</d>', '', _shot_description(prompt), flags=re.DOTALL)
    return list(dict.fromkeys(re.findall(r'\[Shot \d+\]', detail)))


def validate_english_h3(source: str, text: str, *, known_names: list[str] | None = None) -> None:
    """Allow named bindings and literal script text, but reject untranslated directions."""
    names = list(known_names or []) + re.findall(r'<Subject \d+> is ([^,\n]+), the ', source)
    names += re.findall(r'the (?:off|on)-screen speaker ([^\n(]+?) \(S\d+\)', source)
    names += re.findall(r'(?:^|[；;。\s])([\u3400-\u9fff]{2,12})在画外[，,]', source)
    literals = re.findall(r'关键原文：([^；\n]+)', source)
    prose = re.sub(r'<d>.*?</d>', '', text, flags=re.DOTALL)
    for name in sorted(set(names), key=len, reverse=True):
        prose = prose.replace(name, '')
    for literal in literals:
        # Screen text is a source-authorized literal, independent of how the
        # compiler quotes it. Camera/action prose around it still gets checked.
        prose = prose.replace(literal, '')
    untranslated = re.findall(r'[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]+', prose)
    if untranslated:
        detail = '、'.join(dict.fromkeys(untranslated))[:100]
        raise ValueError('H3 优化稿仍含未翻译的分镜正文，未提交视频：' + detail)


def is_reference_prompt(text: str, picture_count: int) -> bool:
    headers = list(re.finditer(r'^(' + '|'.join(SECTIONS) + r'):[ \t]*', text, re.MULTILINE))
    if tuple(match.group(1) for match in headers) != SECTIONS or text[:headers[0].start()].strip():
        return False
    bodies = [text[match.end():headers[index + 1].start() if index + 1 < len(headers) else len(text)].strip()
              for index, match in enumerate(headers)]
    if not all(bodies):
        return False
    expected = set(range(1, picture_count + 1))
    labels = lambda value: {int(index) for index in re.findall(r'<Picture (\d+)>', value)}
    return labels(bodies[0]) == expected and labels(text) == expected


async def compile_canvas_h3(source: str, duration: float, client, model: str | None,
                            *, pictures: list[str], audio_count: int = 0,
                            has_video: bool = False, first_frame: bool = False,
                            last_frame: bool = False) -> str:
    """Use the same ordered slots that will be uploaded to the ComfyUI graph."""
    reference_mode = bool(pictures or audio_count or has_video)
    inventory = [f'<Picture {i}>: {role}' for i, role in enumerate(pictures, 1)]
    for supplied, role in ((first_frame, 'actual opening frame'), (last_frame, 'actual ending frame')):
        if supplied:
            inventory.append(f'<Picture {len(inventory) + 1}>: {role}')
    picture_count = len(inventory)
    inventory.extend(f'<Audio {i}>: supplied voice reference' for i in range(1, audio_count + 1))
    if has_video:
        inventory.append('<Video 1>: supplied source video')
    expected_sections = SECTIONS if reference_mode else BASE_SECTIONS
    tagged = re.findall(r'<d>.*?</d>', source, re.DOTALL)
    spoken = [line for _, line in dialogue_lines(source)] if not tagged else []
    expected_labels = {line.split(':', 1)[0] for line in inventory}

    def validate(text: str) -> str:
        sections = re.split(r'(?m)^([a-z_]+):[ \t]*', text)
        if sections[0].strip() or tuple(sections[1::2]) != expected_sections or not all(
            section.strip() for section in sections[2::2]
        ):
            raise ValueError('H3 提示词段落不完整')
        labels = lambda value: set(re.findall(r'<(?:Picture|Audio|Video) \d+>', value))
        if labels(text) != expected_labels or (reference_mode and labels(sections[2]) != expected_labels):
            raise ValueError('H3 提示词引用与实际素材槽位不一致')
        output_tags = re.findall(r'<d>.*?</d>', text, re.DOTALL)
        if tagged and tagged != output_tags:
            raise ValueError('H3 提示词改动了原对白')
        if not tagged:
            output_lines = [re.sub(r'^<d>\[[^\]]+\]\s*', '', tag)[:-4] for tag in output_tags]
            if (spoken and output_lines != spoken) or any(line not in source for line in output_lines):
                raise ValueError('H3 提示词遗漏或改动了原对白')
        for pattern in (r'\[Shot \d+\]', r'\(S\d+\)', r'\b\d+:\d{2}\.\d{3}\b'):
            original = list(dict.fromkeys(re.findall(pattern, source)))
            if original and original != list(dict.fromkeys(re.findall(pattern, text))):
                raise ValueError('H3 提示词改变了镜序、切点或说话人编号')
        if any(int(minutes) * 60 + float(seconds) >= duration
               for minutes, seconds in re.findall(r'\bAt (\d+):(\d{2}\.\d{3})\b', text, re.IGNORECASE)):
            raise ValueError('H3 提示词的切镜时间超出视频时长')
        validate_english_h3(source, text, known_names=[name for name, _ in dialogue_lines(source) if name])
        return text

    try:
        return validate(source)
    except ValueError:
        if not model or not client.enabled:
            raise ValueError('请先配置可用的文本模型，才能解析当前 H3 分镜')

    system = (H3_REF2VA_SYSTEM + '\n\n' if reference_mode else '') + (
        'Compile one supplied storyboard card for MiniMax H3. '
        + SHOT_SOURCE_RULES + ENGLISH_OUTPUT
        + 'Return only these fields in order: ' + ', '.join(expected_sections) + '. '
        'Use [Shot 1] for the opening and timed cuts only where needed. '
        'For dialogue use <d>[Chinese] 原词</d> (use the source language marker), with stable speaker IDs. '
        'If no music is specified, use non_diegetic_music: N/A. Do not add subtitles. '
        f'The total duration is {duration:g} seconds. Only the following ordered inputs are available. '
        'Define every supplied reference in subject_definitions when using six fields. '
        'Identity pictures constrain appearance. A continuity reference constrains prior physical state. '
        'Only actual boundary frames anchor the exact opening or ending image.\n'
        + ('\n'.join(inventory) if inventory else 'No reference media.')
    )
    messages = [{'role': 'system', 'content': system}, {'role': 'user', 'content': source}]
    for attempt in range(2):
        result = await chat(client, model=model, messages=messages, temperature=0.2,
                            max_tokens=4500, disable_thinking=True, timeout_sec=90)
        if (getattr(result, 'raw', None) or {}).get('mock'):
            raise ValueError('H3 提示词解析需要真实文本模型')
        text = (result.text or '').strip()
        try:
            return validate(text)
        except ValueError as exc:
            if attempt:
                raise
            messages.extend([{'role': 'assistant', 'content': text},
                             {'role': 'user', 'content': f'{exc}。修正后返回完整提示词。'}])


def picture_subject_bindings(text: str) -> dict[str, set[str]]:
    """Return obvious subject names associated with each Picture label.

    This intentionally checks only explicit bindings in the source/compiled
    definitions. It does not infer which person is in an image.
    """
    definitions = text.split('subject_definitions:', 1)[-1].split('\nsummary:', 1)[0]
    bindings: dict[str, set[str]] = {}
    for line in definitions.splitlines():
        pictures = re.findall(r'<Picture (\d+)>', line)
        if not pictures:
            continue
        # Only identity clauses carry names: "<Picture 1> is Shen Li" or
        # "<Picture 1> 是沈璃". Scanning the whole Chinese sentence treats
        # adjectives and costume notes as people and rejects valid shots.
        names = set()
        names.update(re.findall(
            r'<Picture \d+>\s+(?:is|shows?|depicts?)\s+'
            r'([A-Z][A-Za-z]*(?:\s+[A-Z][A-Za-z]*){0,3})',
            line,
        ))
        names.update(re.findall(
            r'<Picture \d+>\s*(?:是|为)\s*([\u3400-\u9fff]{2,12})',
            line,
        ))
        names.update(re.findall(r'\b(?:is|are)\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)', line))
        for picture in pictures:
            bindings.setdefault(picture, set()).update(names)
    return bindings


def validate_reference_contract(
    source: str,
    text: str,
    *,
    reference_paths: list[str] | None = None,
    allow_film_reference: bool = False,
) -> None:
    """Reject the concrete H3 drift observed in real generation runs."""
    if not allow_film_reference and _MOVIE_REFERENCE.search(text):
        raise ValueError('H3 编译擅自新增了电影参考，未提交视频')

    if reference_paths is not None:
        if len(reference_paths) != len(set(reference_paths)):
            raise ValueError('参考图路径有重复，无法确定 <Picture N> 的真实绑定')
        if any(not str(path).strip() for path in reference_paths):
            raise ValueError('存在空参考图槽，未提交视频')
        count = len(reference_paths)
        if not is_reference_prompt(text, count):
            raise ValueError(f'参考图应为 {count} 张，H3 稿与实际槽位不一致，未提交视频')

    source_bindings = picture_subject_bindings(source)
    target_bindings = picture_subject_bindings(text)
    for picture, source_names in source_bindings.items():
        target_names = target_bindings.get(picture, set())
        # Preserve explicit names. Translation may introduce extra English
        # descriptors, but a named character switching pictures is a hard error.
        lost = {name for name in source_names if name not in target_names}
        if lost:
            raise ValueError(
                f'<Picture {picture}> 的主体绑定在编译中丢失：'
                + '、'.join(sorted(lost))
            )

    source_dialogue = re.findall(r'<d>.*?</d>', source, re.DOTALL)
    target_dialogue = re.findall(r'<d>.*?</d>', text, re.DOTALL)
    if source_dialogue != target_dialogue:
        raise ValueError('H3 编译改变或重复了原对白，未提交视频')

    source_audio = list(dict.fromkeys(re.findall(r'<Audio \d+>', source)))
    target_audio = list(dict.fromkeys(re.findall(r'<Audio \d+>', text)))
    if source_audio != target_audio:
        raise ValueError('H3 编译改变或遗漏了音频绑定，未提交视频')

    source_shots = _shot_order(source)
    if source_shots and source_shots != _shot_order(text):
        raise ValueError('H3 编译改变或遗漏了镜头编号，未提交视频')

    def cut_times(prompt: str) -> list[tuple[str, int]]:
        detail = _shot_description(prompt)
        detail = re.sub(r'<d>.*?</d>', '', detail, flags=re.DOTALL)
        times = []
        for shot, stamp in re.findall(
            r'(\[Shot \d+\])\s+At\s+(\d+:\d{2}(?::\d{2})?(?:\.\d{1,3})?)\b',
            detail,
        ):
            whole, _, fraction = stamp.partition('.')
            seconds = 0
            for part in whole.split(':'):
                seconds = seconds * 60 + int(part)
            times.append((shot, seconds * 1000 + int(fraction.ljust(3, '0'))))
        return times

    source_times = cut_times(source)
    target_times = cut_times(text)
    if source_times and source_times != target_times:
        raise ValueError('H3 编译改变或遗漏了切镜时间点，未提交视频')

    if requests_subtitles(text):
        raise ValueError('H3 编译要求新增字幕，未提交视频')


def bind_previous_state(prompt: str, picture: int) -> str:
    """A cut may inherit physical facts without inheriting the old camera view."""
    from app.services import h3_official

    if h3_official.is_header_format(prompt):  # 官方模式母提示词原样格式（11-24）
        return h3_official.bind_state_reference(prompt, picture)
    if prompt.startswith('integrated_multimodal_description:'):
        prompt = ('subject_definitions:\n\nsummary: [reference generation] Continue the planned scene.\n\n'
                  'retention_analysis:\n\n'
                  + prompt.replace('integrated_multimodal_description:', 'detailed_description:', 1))
    additions = {
        'subject_definitions': f'<Picture {picture}> is the actual final frame of the preceding shot, used only as a physical-state reference.',
        'retention_analysis': f'<Picture {picture}>: partially_preserved - authoritative for the established physical state: prop openness, lids, contents, damage and possession, as well as clothing and spatial relationships. Static asset images supply design only and must not reset these states. The new shot controls framing.',
        'detailed_description': f'At the cut, use <Picture {picture}> for physical continuity only. Carry its confirmed prop state into the explicit shot opening: an already open object stays open, removed lids stay removed, and possession does not reset to the asset picture. Static reference design must not override the current opening state. Begin directly in the new shot composition. Do not replay the preceding action, copy its camera view, morph into it, or add offscreen people to this framing.',
    }
    for section, line in additions.items():
        prompt, count = re.subn(rf'(?m)^({section}:)[ \t]*',
                                lambda match: match[1] + '\n' + line + '\n', prompt, count=1)
        if count != 1:
            raise ValueError('H3 接戏参考缺少完整六段提示词')
    return prompt


def bind_additional_pictures(prompt: str, pictures: range, duration: float) -> str:
    if not pictures:
        return prompt
    if prompt.startswith('integrated_multimodal_description:'):
        prompt = (
            'subject_definitions:\n\n'
            f'summary: [reference generation] A {duration:.2f}-second video.\n\n'
            'retention_analysis:\n\n'
            + prompt.replace('integrated_multimodal_description:', 'detailed_description:', 1)
        )
    additions = {
        'subject_definitions': 'An additional user-provided visual reference for this shot.',
        'retention_analysis': 'weak_reference - use relevant visual details without overriding the planned action, framing or bound identities.',
    }
    for section, role in additions.items():
        header = f'{section}:'
        if header not in prompt:
            raise ValueError('H3 附加参考图缺少可绑定的提示词段落')
        lines = '\n'.join(f'<Picture {picture}>: {role}' for picture in pictures)
        prompt = prompt.replace(header, f'{header}\n{lines}\n', 1)
    return prompt


def _restore_workbench_cuts(source: str, text: str) -> str:
    """Keep cut instructions from the editor and translate only shot prose."""
    header = re.compile(
        r'(\[Shot \d+\])\s+At (\d+:\d{2}\.\d{3}), '
        r'(<scenetrans> the camera cuts to|continue the preceding action in the same camera setup\.)'
    )
    detail = source.split('detailed_description:', 1)[1].split('overall_soundscape:', 1)[0]
    locked = {match[1]: match[0] for match in header.finditer(detail)}
    if not locked:
        return text
    before, sep, rest = text.partition('detailed_description:')
    body, end, after = rest.partition('overall_soundscape:')
    if not sep or not end:
        return text
    marker = re.compile(
        r'<d>[\s\S]*?</d>|(\[Shot \d+\])(?:\s+At\s+\d+:\d{2}(?:\.\d+)?\s*[,，:]\s*'
        r'(?:<scenetrans>\s*)?(?:the camera cuts to|continue the preceding action in the same camera setup\.)?)?[ \t]*'
    )
    body = marker.sub(lambda match: locked.pop(match[1]) + ' ' if match[1] in locked else match[0], body)
    return before + sep + body + end + after


async def compile_workbench_h3(source: str, picture_count: int, client, model: str,
                               *, known_names: list[str] | None = None,
                               system_prompt: str | None = None,
                               reference_paths: list[str] | None = None,
                               allow_film_reference: bool = False) -> str:
    """Translate the workbench plan once against the final, ordered inputs."""
    if not is_reference_prompt(source.split(EDIT_NOTES_SEPARATOR, 1)[0], picture_count):
        raise ValueError('H3 提交稿字段或参考图编号与实际输入不一致')
    messages = [
        {'role': 'system', 'content': (system_prompt or H3_REF2VA_SYSTEM) + '\n\n'
         'Compile the supplied authoritative plan, not a new story. Remove repeated instructions and director commentary. '
         'Preserve every reference label and its role, shot order, duration, dialogue, speaker and speech window exactly. '
         'Start each shot paragraph with its exact [Shot N] label. For cuts after the first shot, '
         'omit the opening “At 00:..” and transition phrase: the application restores them from the original. '
         'Preserve speech timing and all other timing instructions. '
         'Keep every subject-definition sentence that says what to take from each reference picture: a multi-view '
         'character sheet shows ONE person, never one person per view, and only identity, face, hairstyle, body '
         'proportions and outfit are taken from it. Keep the no-watermark and no-reference-frame sentence. '
         'Identity images do not lock pose or camera view. A previous-state reference is NOT an opening frame: '
         'Preserve facial identity and stable traits. Keep every Wardrobe lock and Prop lock sentence: garment type, '
         'colour and length come from the character reference text; shot states only add surface condition such as '
         'wet, torn or bloodstained, and only an explicitly scripted wardrobe change replaces the outfit. '
         'Translate 短褐 as a short cross-collar jacket ending at the hip, never a robe or gown; 长袍 is a long robe. '
         'Facial expression, gaze and '
         'body tension follow the shot performance and emotion progression, not the reference expression. '
         'The project visual direction defines the rendering medium; cinematic realism describes lighting and '
         'material detail within that medium, never a switch from animation to live action. '
         'start directly in the requested new framing, carrying physical facts without replaying actions. '
         'For inserts, describe only visible hands, sleeves and props, not offscreen faces or full bodies. '
         'For each required visual clue, state which surface or moving part faces the camera and remains visible at the required beat. '
         'Reference images define appearance, not viewing angle. Show a specified prop scale against a nearby hand or known object when visible. '
         'Follow explicit opening and ending states. Do not replay a completed action or introduce a later event from background descriptions. '
         'Specific scene lighting takes precedence over general style palette; do not add contradictory light sources. '
         'Write each action once in playback order, rather than repeating visual content as performance steps. '
         'Use concise scene-example prose: one paragraph per shot with framing, an observable action chain, '
         'a physical result and a visible emotional progression. Convey emotion through gaze, breath, posture '
         'and small facial changes timed to the action, rather than stacking abstract emotion labels. '
         'Open each shot with its exact framing, camera position, focus and visible cast from the source. '
         'Keep the exact visible-person count and named off-screen exclusions in each shot. '
         'For silent shots, keep all mouths still; use only the sourced ambient and prop sounds. '
         'Then describe the action in playback order, including which hand moves the prop, what changes, '
         'and where the shot lands. Keep each named person as one individual; never copy a person from a reference background. '
         'Describe production sound once: the room tone, then only the specific audible events tied to their action. '
         'Keep shared restrictions once globally; do not repeat anatomy, identity, clothing and negative '
         'lists inside every shot. Retain specific repair constraints only where they address an observed failure. '
         'Use a brief visual reaction and continuing scene ambience around dialogue within the supplied timing; '
         'do not invent sounds or change dialogue timing to add a buffer. '
         + ENGLISH_OUTPUT + EDIT_PRIORITY +
         'Return only the six sections.'},
        {'role': 'user', 'content': source},
    ]
    for attempt in range(2):
        result = await chat(client, model=model, messages=messages, temperature=0.2,
                            max_tokens=6000, disable_thinking=True, timeout_sec=120, stream=True)
        if (getattr(result, 'raw', None) or {}).get('mock'):
            raise ValueError('H3 编译收到演示素材，请配置真实文本模型')
        try:
            return validate_workbench_h3(
                source, _restore_workbench_cuts(source, result.text.strip()), picture_count, known_names=known_names,
                reference_paths=reference_paths, allow_film_reference=allow_film_reference,
            )
        except ValueError as exc:
            if attempt:
                raise
            messages.extend([
                {'role': 'assistant', 'content': result.text.strip()},
                {'role': 'user', 'content': 'Repair this validation error: ' + str(exc)
                 + '. Return the complete corrected six sections. Preserve all source shots, timings, '
                 'references and dialogue. Translate all direction prose into English; retain only '
                 'bound names and literal dialogue in their original language.'},
            ])


def validate_workbench_h3(source: str, text: str, picture_count: int,
                         *, known_names: list[str] | None = None,
                         reference_paths: list[str] | None = None,
                         allow_film_reference: bool = False) -> str:
    """Both API and local vision rewrites must preserve the same input contract."""
    source = source.split(EDIT_NOTES_SEPARATOR, 1)[0]
    if not is_reference_prompt(text, picture_count):
        raise ValueError('H3 编译结果字段或参考图编号不完整，未提交视频')
    validate_english_h3(source, text, known_names=known_names)
    validate_reference_contract(
        source,
        text,
        reference_paths=reference_paths,
        allow_film_reference=allow_film_reference,
    )
    for pattern, label in ((r'<d>.*?</d>', '原对白'),
                           (r'<(?:Subject|Audio|Video) \d+>', '主体或音频绑定'),
                           (r'\(S\d+\)', '说话人编号')):
        original = re.findall(pattern, source, re.DOTALL)
        compiled = re.findall(pattern, text, re.DOTALL)
        # Subject references may be repeated differently in descriptive prose.
        valid = original == compiled if label == '原对白' else set(original) == set(compiled)
        if not valid:
            raise ValueError(f'H3 编译结果改变了{label}，未提交视频')
    source_summary = source.split('summary:', 1)[1].split('retention_analysis:', 1)[0]
    target_summary = text.split('summary:', 1)[1].split('retention_analysis:', 1)[0]
    durations = lambda value: [float(number) for number in re.findall(r'(\d+(?:\.\d+)?)[- ]seconds?\b', value)]
    if durations(source_summary) != durations(target_summary):
        raise ValueError('H3 编译结果改变或遗漏了时长，未提交视频')
    return text


async def compile_keyframe_h3(source: str, duration: float, client, model: str,
                              *, boundary_images: list[str] | None = None,
                              first_frame_only: bool = False, known_names: list[str] | None = None,
                              system_guidance: str = '') -> str:
    """把同一份工作台稿编译为首尾帧模式，原对白与镜序保持不变。"""
    picture_count = 1 if first_frame_only else 2
    content = source
    if boundary_images is not None:
        if len(boundary_images) != picture_count or not all(boundary_images):
            raise ValueError('首帧编译需要一张有效边界图' if first_frame_only else '首尾帧编译需要两张有效边界图')
        content = [{'type': 'text', 'text': source}]
        for index, url in enumerate(boundary_images, 1):
            content.extend([
                {'type': 'text', 'text': f'Actual boundary Picture {index}: ' + ('opening frame' if index == 1 else 'ending frame')},
                {'type': 'image_url', 'image_url': {'url': url}},
            ])
    result = await chat(client, model=model, messages=[
        {'role': 'system', 'content': (
            (system_guidance + '\n\n' if system_guidance else '')
            + ('Rewrite the authoritative shot plan for MiniMax H3 I2VA. The actual first frame is supplied. '
             if first_frame_only else
             'Rewrite the authoritative shot plan for MiniMax H3 FL2VA. The actual first and last frames are supplied separately. ')
            + 'Their visible identities, '
            'camera axis, hand ownership and prop count are authoritative. '
            'Inspect the supplied images when present: resolve contradictory textual hand assignments '
            'against the visible hands and props, never require one hand to hold a prop and block elsewhere simultaneously. '
            + ('Open in the exact first-frame pose and develop the planned action continuously to its scripted ending; no ending image is provided. '
               if first_frame_only else
               'Open in the exact first-frame pose, develop the action continuously, and settle into the last-frame pose at the supplied duration. ')
            +
            'Describe a plausible causal path between them; keep hand-object contacts explicit and perform each action once. '
            'Do not invent a transfer, extra gesture or extra prop to fill time. '
            'Do not copy character sheets or start/end-state inventories into the output: '
            'the supplied boundary images already establish those facts. Describe each visible change '
            'once in one concise causal timeline per shot, without repeating it as opening state, '
            'ending state and performance steps. '
            'Remove source identity-reference, subject and audio labels; do not request missing reference slots. '
            + ('Only <Picture 1> for the opening boundary is available. '
             if first_frame_only else
             'Only <Picture 1> for the opening boundary and <Picture 2> for the ending boundary are available. ')
            +
            'Preserve all [Shot N] numbers and exact tagged dialogue in order. Preserve all speakers, '
            'Copy every <d>...</d> span byte-for-byte, including its [Chinese] or other language marker. '
            'Keep each original speaker ID such as (S1) immediately before its dialogue; a name or <Subject N> does not replace that ID. '
            'Copy any "Speak only within A-B seconds" constraint directly after the matching dialogue tag, preserving both endpoints. '
            'speech timing, requested camera cuts and music. Do not add or drop dialogue. '
            'Tagged dialogue belongs only in integrated_multimodal_description; overall_soundscape '
            'describes ambience and physical sounds without repeating speech or action instructions. '
            'Return exactly integrated_multimodal_description:, overall_soundscape:, '
            'non_diegetic_music:, with nonempty bodies and no alignment preface. '
            + ENGLISH_OUTPUT + EDIT_PRIORITY
        )},
        {'role': 'user', 'content': content},
    ], temperature=0.2, max_tokens=6000, disable_thinking=True, timeout_sec=120)
    if (getattr(result, 'raw', None) or {}).get('mock'):
        raise ValueError('首尾帧补拍需要真实文本模型，未提交视频')
    text = result.text.strip()
    sections = re.findall(r'^(\w+):', text, re.MULTILINE)
    if sections != ['integrated_multimodal_description', 'overall_soundscape', 'non_diegetic_music']:
        raise ValueError('首尾帧提示词字段不完整，未提交视频')
    for body in re.split(r'(?m)^\w+:', text)[1:]:
        if not body.strip():
            raise ValueError('首尾帧提示词包含空段落，未提交视频')
    tags = lambda value: re.findall(r'<d>.*?</d>', value, re.DOTALL)
    shots = lambda value: list(dict.fromkeys(re.findall(r'\[Shot (\d+)\]', value)))
    if tags(source) != tags(text) or shots(source) != shots(text):
        raise ValueError('首尾帧编译改变了对白或镜序，未提交视频')
    def dialogue_speakers(value):
        return [
            (re.findall(r'\(S\d+(?:,S\d+)*\)', value[:match.start()]) or [''])[-1]
            for match in re.finditer(r'<d>.*?</d>', value, re.DOTALL)
        ]
    if dialogue_speakers(source) != dialogue_speakers(text):
        raise ValueError('首尾帧编译改变了对白的说话人编号，未提交视频')
    def speech_windows(value):
        return [
            tuple(map(float, match.groups())) if match else None
            for tail in re.split(r'<d>.*?</d>', value, flags=re.DOTALL)[1:]
            for match in [re.search(r'Speak only within (\d+(?:\.\d+)?)\s*[-–]\s*(\d+(?:\.\d+)?) seconds', tail)]
        ]
    if any(window is not None for window in speech_windows(source)) and speech_windows(source) != speech_windows(text):
        raise ValueError('首尾帧编译改变了对白发声时间窗，未提交视频')
    # 模型有时保留原稿的主体标签；按原稿已绑定名称还原，不制造新参考槽。
    names = dict(re.findall(r'<Subject (\d+)> is ([^,\n]+),', source))
    text = re.sub(r'<Subject (\d+)>', lambda match: names.get(match[1], match[0]), text)
    invalid = re.findall(r'<(?:Subject|Audio|Video) \d+>', text)
    invalid += [value for value in re.findall(r'<Picture (\d+)>', text) if value not in tuple(str(i) for i in range(1, picture_count + 1))]
    if invalid:
        raise ValueError('首尾帧提示词引用了未提供的素材 ' + ', '.join(invalid) + '，未提交视频')
    validate_english_h3(source, text, known_names=known_names)
    if first_frame_only:
        return ('For the target video, at 0.00 seconds into the target video, '
                '<Picture 1> (from [Shot 1]) is fully referenced.\n\n' + text)
    last_shot = shots(text)[-1] if shots(text) else '1'
    return (
        'How the reference pictures align with the target video — Picture 1 (from Shot 1) '
        'aligns with the 0.00-second mark of the target video; '
        f'Picture 2 (from Shot {last_shot}) aligns with the {duration:.2f}-second mark of the target video.\n\n'
        + text
    )


async def compile_production_h3(actions: list[dict], workflows: list[dict], client, model: str) -> None:
    h3_ids = {item['id'] for item in workflows if item.get('prompt_profile') == 'h3'}
    for action in actions:
        if not action.get('production_assets'):
            continue
        selected = str((action.get('params') or {}).get('video_model') or '').removeprefix('__comfy_workflow__:')
        if selected not in h3_ids:
            continue
        assets = {asset['key']: asset for asset in action['production_assets']}
        for shot in action.get('shots') or []:
            pictures = [{**assets[key], 'picture': f'<Picture {index + 1}>'} for index, key in enumerate(shot['reference_keys'])]
            continuity = shot.get('continuity_reference') is True
            pictures.append({
                'picture': f'<Picture {len(pictures) + 1}>',
                'kind': 'previous_clip_last_frame' if continuity else 'composition',
                'description': shot.get('continuity_notes', '') if continuity else shot['image_prompt'],
            })
            source = shot['video_prompt']
            if not continuity and is_reference_prompt(source, len(pictures)):
                if shot.get('dialogue') and shot['dialogue'] not in source:
                    raise ValueError(f"分镜「{shot['label']}」的 H3 稿未保留原对白")
                continue
            result = await chat(client, model=model, messages=[
                {'role': 'system', 'content': (
                    H3_REF2VA_SYSTEM + '\n\nProduction shot contract (takes precedence for this request):\n'
                    'Rewrite the supplied shot as a MiniMax H3 Ref2VA prompt. Return ONLY six sections, in this exact order: '
                    + ', '.join(SECTIONS) + '. Use each name followed by a colon. '
                    'EVERY section body must be English; retain Chinese only for character names and literal dialogue inside <d>[Chinese] original words</d>. '
                    'Use the provided picture order exactly. Character and scene references lock identity and location. '
                    + ('The last numbered picture is the actual final frame of the previous clip, to be used as this clip’s opening visual anchor. Define it with that role. Open on its pose, placement, camera side, screen direction, held props and light; then develop the new action. '
                       if continuity else 'The final composition image is a shot plan. Use it to establish camera side, placement and screen direction. ')
                    + 'Never dissolve or morph into a reference image, swap camera sides, or show the white background of a character card. '
                    'Define subjects and preserve faces, outfits, props, hands, positions and weather. Preserve the actual action and duration. '
                    'Keep a single [Shot 1] unless the supplied shot explicitly cuts. Describe onset, action, reaction and ending without mechanical equal time slices. '
                    'Stable speakers (S1)/(S2). For sequential dialogue, one speaker at a time and all others keep lips closed; preserve explicitly requested unison with (S1,S2). Offscreen narration must be identified. '
                    'No dialogue means no lips moving. No invented cast, dialogue, music, splitscreen or reference pictures. '
                    'No requested music means non_diegetic_music: N/A. Do not output JSON or Markdown fences.'
                )},
                {'role': 'user', 'content': json.dumps({'pictures': pictures, 'shot': shot}, ensure_ascii=False)},
            ], temperature=0.3, max_tokens=2400, disable_thinking=True, timeout_sec=60)
            text = result.text.strip()
            if not is_reference_prompt(text, len(pictures)):
                raise ValueError(f"分镜「{shot['label']}」的 H3 稿缺少完整字段或参考图定义")
            if shot.get('dialogue') and shot['dialogue'] not in text:
                raise ValueError(f"分镜「{shot['label']}」的 H3 稿未保留原对白")
            shot['video_prompt'] = text
