"""Compile each production shot against its actual ordered H3 references."""

import json
import re

from app.services.ark.text import chat
from app.services.canvas_graph import missing_shot_setting
from app.services.dialogue import (
    SpeechLine, is_stage_field, nonverbal_only, shot_speech_lines, speech_direction, without_performance_notes,
)
from app.services.h3_official import VOICEOVER_CLOSURE, direct_voice_groups
from app.services.h3_prompt_template import H3_REF2VA_SYSTEM

SECTIONS = ('subject_definitions', 'summary', 'retention_analysis', 'detailed_description', 'overall_soundscape', 'non_diegetic_music')
BASE_SECTIONS = ('integrated_multimodal_description', 'overall_soundscape', 'non_diegetic_music')
SILENT_PERFORMANCE = 'No human voices or captions. All visible mouths stay naturally closed.'
_VOICE_SAMPLE_RULE = 'Ignore the sample words and background. Use only the scripted lines.'
SILENT_COMPILE = (
    'Silent mode overrides all dialogue and voice instructions. ' + SILENT_PERFORMANCE
    + ' Omit all speaker IDs and <d> tags. Treat any supplied lines as context for silent reactions only. '
    'Preserve actions, cuts, ambient and prop sounds. Do not display the lines as text. '
)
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


def _dialogue_speakers(value: str) -> list[str]:
    return [
        (re.findall(r'\(S\d+(?:,S\d+)*\)', before) or [''])[-1]
        for before in re.split(r'<d>.*?</d>', _shot_description(value), flags=re.DOTALL)[:-1]
    ]


def _subject_slots(text: str) -> dict[str, str]:
    definitions = text.partition('subject_definitions:')[2].partition('\nsummary:')[0]
    return dict(re.findall(r'(<Subject \d+>)\s+is\b[^<>\n.]*?(<Picture \d+>)', definitions))


def _remap_pictures(text: str, remap: dict[str, str]) -> str:
    return re.sub(r'<d>.*?</d>|<Picture \d+>', lambda m: remap.get(m[0], m[0]), text, flags=re.DOTALL)


def _align_named_pictures(text: str, names: dict[int, str] | None) -> str:
    """只交换能由具名素材完整确认的槽位。未知图片、同名多图都不能靠猜测补位。"""
    if not names or 'subject_definitions:' not in text:
        return text
    slots = _subject_slots(text)
    remap = {}
    for subject, name in re.findall(r'(<Subject \d+>) is ([^,\n]+), the ', text.partition('\nsummary:')[0]):
        old = slots.get(subject)
        actual = [f'<Picture {index}>' for index, label in names.items() if label == name]
        if not old or not actual or old in actual:
            continue
        if len(actual) != 1 or (old in remap and remap[old] != actual[0]):
            raise ValueError(f'参考图无法唯一匹配「{name}」，请核对素材名称和连线')
        remap[old] = actual[0]
    if not remap:
        return text
    if set(remap) != set(remap.values()):
        raise ValueError('参考图顺序与提示词冲突，请核对「' + '、'.join(names.values()) + '」的连线和编号')
    return _remap_pictures(text, remap)


def _bind_canvas_frames(text: str, roles: list[str]) -> str:
    """已有完整参考稿只新增帧输入时，按实际上传位置让出编号，不重写原分镜。"""
    frames = {i: role for i, role in enumerate(roles, 1) if role in {
        'previous frame for physical continuity', 'actual opening frame', 'actual ending frame',
    }}
    if not frames or not is_reference_prompt(text, len(roles) - len(frames)):
        return text
    images = [i for i in range(1, len(roles) + 1) if i not in frames]
    text = _remap_pictures(text, {f'<Picture {i}>': f'<Picture {n}>' for i, n in enumerate(images, 1)})
    for index, role in frames.items():
        if role == 'previous frame for physical continuity':
            text = bind_previous_state(text, index)
            continue
        text = text.replace('subject_definitions:', f'subject_definitions:\n<Picture {index}> is the {role}.\n', 1)
        text = text.replace('retention_analysis:', f'retention_analysis:\n<Picture {index}>: fully_preserved - match the {role} exactly.\n', 1)
    return text


def _dialogue_faces(text: str) -> list[str]:
    """只认紧邻发声编号的主体。上一句听者、镜内其他人及画外声不绑定口型。"""
    slots = _subject_slots(text)
    faces = []
    for before in re.split(r'<d>.*?</d>', _shot_description(text), flags=re.DOTALL)[:-1]:
        markers = re.split(r'\(S\d+(?:,S\d+)*\)', before)
        prefix = markers[-2] if len(markers) > 1 else ''
        if (re.search(r'(?:off-screen speaker [^()\n]*|internal voice-over|off-screen voice|narration|PA announcement)\s*$', prefix, re.I)
                or 'says in an off-screen voiceover' in markers[-1].lower()):
            faces.append('offscreen')
            continue
        face = re.search(r'(<(?:Subject|Picture) \d+>)(?:\s*\([^()\n]+\))?\s*$', prefix)
        faces.append(slots.get(face[1], face[1]) if face else '')
    return faces


def _close_offscreen_lips(text: str) -> str:
    detail = _shot_description(text)
    parts = re.split(r'(<d>.*?</d>)', detail, flags=re.DOTALL)
    for i, face in enumerate(_dialogue_faces(text)):
        if face != 'offscreen':
            continue
        before, after = parts[2 * i], parts[2 * i + 2]
        if 'says in an off-screen voiceover' not in before.lower():
            parts[2 * i] = before.rstrip(' :').removesuffix(' says') + ', says in an off-screen voiceover: '
        if not after.startswith(VOICEOVER_CLOSURE):
            parts[2 * i + 2] = VOICEOVER_CLOSURE + after.removeprefix('.')
    return text.replace(detail, ''.join(parts), 1)


def _validate_speech_timing(source: str, text: str) -> None:
    def turns(value: str):
        shot = None
        parts = re.split(r'<d>.*?</d>', _shot_description(value), flags=re.DOTALL)
        for before, after in zip(parts, parts[1:]):
            labels = re.findall(r'\[Shot \d+\]', before)
            if labels:
                shot = labels[-1]
            window = re.search(r'Speak only within (\d+(?:\.\d+)?)\s*[-–]\s*(\d+(?:\.\d+)?) seconds', after)
            yield shot, tuple(map(float, window.groups())) if window else None

    for i, ((shot, window), (current, timing)) in enumerate(zip(turns(source), turns(text)), 1):
        if shot and shot != current:
            raise ValueError(f'H3 第{i}句对白应留在原镜头 {shot}，不能跨镜发声')
        if window and window != timing:
            raise ValueError(f'H3 第{i}句改变了原发声时间窗，请保留 Speak only within 的起止时间')


def _validate_speaker_faces(source: str, text: str, *, keyframes: bool = False) -> None:
    _validate_speech_timing(source, text)
    slots = _subject_slots(text)
    names = dict(re.findall(r'(<Subject \d+>) is ([^,\n]+), the ', text))
    for subject, name in re.findall(r'(<Subject \d+>)\s+\(([^()\n]+)\)\s+\(S\d+\)', _shot_description(text)):
        if subject in names and name in names.values() and names[subject] != name:
            raise ValueError(f'H3 说话人标注冲突，{subject} 对应「{names[subject]}」，请核对「{name}」的台词')
    for subject, name in re.findall(r'(<Subject \d+>) is ([^,\n]+), the ', source):
        if subject in names and names[subject] != name:
            raise ValueError(f'H3 编译将主体 {subject} 的名称从「{name}」改成了「{names[subject]}」')
    for subject, picture in _subject_slots(source).items():
        if subject in slots and slots[subject] != picture:
            raise ValueError(f'H3 编译改变了主体 {subject} 的参考图，应绑定 {picture}')
    for index, (old, new) in enumerate(zip(_dialogue_faces(source), _dialogue_faces(text)), 1):
        if old == new:
            continue
        if old == 'offscreen' or new == 'offscreen':
            raise ValueError(f'H3 第{index}句改变了画内或画外声源，请保留原口型归属')
        # 首尾帧补拍的 Picture 是边界帧，编号不再代表单个角色。
        if old and not keyframes:
            raise ValueError(f'H3 第{index}句说话人绑定错误，请保留 {old}')


def _spoken_words(tags: list[str]) -> list[str]:
    return [re.sub(r'^<d>\[[^\]]+\]\s*', '', tag)[:-4] for tag in tags]


def _direct_canvas_speech(source: str, text: str, cues: list[SpeechLine], refs: list[tuple[str, str]], audio_mode: str,
                          picture_names: dict[int, str] | None = None) -> str:
    if requests_subtitles(re.sub(r'<d>.*?</d>', '', text, flags=re.DOTALL)):
        raise ValueError('H3 提示词要求添加字幕，请移除字幕指令并保留指定的道具文字')
    if audio_mode == 'silent':
        if re.search(r'</?d\b|\(S\d+(?:,S\d+)*\)', text, re.I):
            raise ValueError('H3 无人声镜头不能含对白标签或说话人编号，请改为无声表演或开启本镜声音')
        if SILENT_PERFORMANCE in text:
            return text
        return re.sub(r'(?m)^overall_soundscape:[ \t]*(N/A[ \t]*$)?',
                      lambda m: 'overall_soundscape: ' + SILENT_PERFORMANCE + ('' if m[1] else ' '), text, count=1)
    if not cues:
        if '<d>' in text and '<d>' not in source and audio_mode != 'singing':
            # 台词恰好在原稿出现也可能只是模型照抄的场记。保留明确标注的对白和已有成稿。
            words = set(_spoken_words(re.findall(r'<d>.*?</d>', text, re.DOTALL)))
            for field, value in re.findall(r'(?m)^[ \t]*([一-鿿]{1,5})[ \t]*[：:][ \t]*(.+)$', source):
                if field not in {'台词', '对白', '正文'} and is_stage_field(field) and value.strip() in words:
                    raise ValueError(f'H3 不应将「{field}」的内容朗读为对白，请只保留对应的画面或声音描述')
        return _close_offscreen_lips(text)
    detail = _shot_description(text)
    ids = _dialogue_speakers(detail)
    if len(ids) != len(cues):
        raise ValueError('H3 必须将画外音和对白按原顺序写入镜头描述')
    # 中文原稿没有 S 编号，只核对说话轮次，不强行规定谁必须是 S1。
    turns = [(line.speaker, label) for line, label in zip(cues, ids)
             if line.speaker and line.kind in {'dialogue', 'inner', 'offscreen'}]
    cast_ids = {label for _, label in turns if label}
    if any(label in cast_ids and (line.kind == 'broadcast' or (line.kind == 'narration' and not line.speaker))
           for line, label in zip(cues, ids)):
        raise ValueError('H3 广播和画外旁白不能借用角色的说话人编号，请分配独立的 (S编号)')
    if len({name for name, _ in turns}) > 1 or (len(turns) > 1 and all(label for _, label in turns)):
        bindings = dict(turns)
        if any(not label or bindings[name] != label for name, label in turns) or len(set(bindings.values())) != len(bindings):
            raise ValueError('H3 对白说话人错位，请逐句标明 (S编号)，同一人固定编号，不同人分别编号')
    # 已编译的原稿按原有逐句声源校验，不能让旧的整镜元数据盖过明确的画外音。
    slots = _subject_slots(text)
    named = {name: slots.get(subject, subject) for subject, name in
             re.findall(r'(<Subject \d+>) is ([^,\n]+), the ', text.partition('\nsummary:')[0])}
    faces = []
    pictures = {}
    for index, (line, face) in enumerate(zip(cues, _dialogue_faces(text))):
        if line.kind != 'dialogue' or not line.speaker:
            continue
        # 编译器可能只写 Picture 编号或匿名 Subject，仍须与实际连线中的说话人相符。
        expected = [f'<Picture {slot}>' for slot, name in (picture_names or {}).items() if name == line.speaker]
        if face in expected:
            pictures[index] = face
        if expected and face not in expected and ('<d>' not in source or face.startswith('<Picture ')):
            raise ValueError(f'H3 画内说话人「{line.speaker}」须绑定对应的参考图 {" 或 ".join(expected)}，'
                             '请在 (S编号) 前标明正确主体，听者保持闭口')
        if '<d>' not in source and (face == 'offscreen' or (not face and line.speaker in named)):
            raise ValueError(f'H3 画内对白缺少「{line.speaker}」的口型绑定，请在说话人编号前标明对应主体')
        if face and face != 'offscreen':
            if line.speaker in named and named[line.speaker] != face:
                raise ValueError(f'H3 说话人 {line.speaker} 应绑定 {named[line.speaker]}，请勿让其他角色代说')
            faces.append((line.speaker, face))
    if faces:
        bindings = dict(faces)
        if len(set(faces)) != len(bindings) or len(set(bindings.values())) != len(bindings):
            raise ValueError('H3 角色口型错绑，请逐句核对说话人的 <Subject> 和 <Picture> 编号')
    has_voiceover = any(line.kind != 'dialogue' for line in cues)
    text = (direct_voice_groups(text, [(detail, cues)], refs) if has_voiceover
            else _close_offscreen_lips(text))
    # 心声或广播与对白同镜时，也要在真人答话处明确恢复口型。只使用已核实的角色图号。
    if pictures and (has_voiceover or len(set(pictures.values())) > 1):
        detail = _shot_description(text)
        parts = re.split(r'(<d>.*?</d>)', detail, flags=re.DOTALL)
        for i, face in pictures.items():
            direction = f' Only {face} articulates this line, then closes their mouth. All listeners keep their lips closed.'
            after = 2 * i + 2
            if not parts[after].startswith(direction):
                parts[after] = direction + parts[after].removeprefix('.')
        text = text.replace(detail, ''.join(parts), 1)
    return text


def checked_h3_cues(source: str, cues: list[SpeechLine]) -> list[SpeechLine]:
    """编号稿只复用与原台词逐句、逐字、按序相符的归属，不按出场顺序猜。"""
    if not cues:
        return []
    detail = _shot_description(source)
    tags = re.findall(r'<d>.*?</d>', detail, re.DOTALL)
    if _spoken_words(tags) != [cue.text for cue in cues]:
        return []
    checked = []
    for cue, face, before in zip(cues, _dialogue_faces(source), re.split(r'<d>.*?</d>', detail, flags=re.DOTALL)):
        if face == 'offscreen':
            label = re.search(r'\b(PA announcement|narration|internal voice-over)\s*\(S\d+\)[^()]*$', before, re.I)
            channel = label[1].lower() if label else ''
            if ((channel == 'pa announcement' and cue.kind != 'broadcast')
                    or (channel == 'narration' and cue.kind != 'narration')):
                return []  # 旧角色音色不能覆盖广播或旁白。
            if channel == 'internal voice-over':
                cue = cue._replace(kind='inner')
            elif cue.kind == 'dialogue':
                cue = cue._replace(kind='offscreen')
        checked.append(cue)
    _direct_canvas_speech(source, source, checked, [], '')
    return checked


async def compile_canvas_h3(source: str, duration: float, client, model: str | None,
                            *, pictures: list[str], picture_names: dict[int, str] | None = None, audio_count: int = 0,
                            voice_actors: list[str] | None = None,
                            has_video: bool = False, first_frame: bool = False,
                            last_frame: bool = False, speaker: str = '',
                            dialogue: str = '', audio_mode: str = '', characters: object = None,
                            scene: object = '', scene_time: object = '') -> str:
    """Use the same ordered slots that will be uploaded to the ComfyUI graph."""
    reference_mode = bool(pictures or audio_count or has_video)
    roles = list(pictures)
    if first_frame:
        roles.append('actual opening frame')
    if last_frame:
        roles.append('actual ending frame')
    source = _align_named_pictures(_bind_canvas_frames(source, roles), picture_names)
    inventory = [f'<Picture {i}>: {role}' for i, role in enumerate(roles, 1)]
    if voice_actors:
        if len(voice_actors) != audio_count or len(set(voice_actors)) != audio_count:
            raise ValueError('H3 角色音色与参考音频槽位不一致')
    else:
        inventory.extend(f'<Audio {i}>: supplied voice reference' for i in range(1, audio_count + 1))
    if has_video:
        inventory.append('<Video 1>: supplied source video')
    expected_sections = SECTIONS if reference_mode else BASE_SECTIONS
    silent = audio_mode == 'silent'
    tagged = [] if silent else re.findall(r'<d>.*?</d>', source, re.DOTALL)
    cues = shot_speech_lines(speaker, dialogue, audio_mode, source=source, characters=characters)
    audible = source if tagged else without_performance_notes(source)
    if tagged:
        cues = checked_h3_cues(source, cues)
        # 台词与说话人均已核实。仅撤掉上一次自动附加的音色绑定，按这次连线顺序重建。
        if cues and (voice_actors or not audio_count) and _VOICE_SAMPLE_RULE in source:
            head, _, body = source.partition('\nsummary:')
            definitions = head.removeprefix('subject_definitions:').strip().splitlines()
            kept = [line for line in definitions if not re.fullmatch(
                r'<Audio \d+> supplies the voice timbre of \(S\d+\) only\. ' + re.escape(_VOICE_SAMPLE_RULE), line)]
            if head.startswith('subject_definitions:') and body and kept != definitions:
                source = 'subject_definitions: ' + ('\n'.join(kept) or 'N/A') + '\n\nsummary:' + body
                source = direct_voice_groups(source, [(_shot_description(source), cues)], [])
    elif any(line.text not in audible for line in cues):
        cues = []  # 手动改过提示词，不能把旧台词加回来。
    if not tagged and not cues and audio_mode != 'singing' and nonverbal_only(source):
        audio_mode = 'silent'
        silent = True
    original_speakers = [] if silent else _dialogue_speakers(source)
    spoken = [line.text for line in cues]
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
        if any(original_speakers) and original_speakers != _dialogue_speakers(text):
            raise ValueError('H3 提示词改变了对白的说话人编号')
        _validate_speaker_faces(source, text)
        if not tagged:
            output_lines = _spoken_words(output_tags)
            if (spoken and output_lines != spoken) or any(line not in audible for line in output_lines):
                raise ValueError('H3 提示词遗漏或改动了原对白')
        locks = [r'\[Shot \d+\]', r'\b\d+:\d{2}\.\d{3}\b']
        if not silent:
            locks.append(r'\(S\d+\)')
        for pattern in locks:
            original = list(dict.fromkeys(re.findall(pattern, source)))
            if original and original != list(dict.fromkeys(re.findall(pattern, text))):
                raise ValueError('H3 提示词改变了镜序、切点或说话人编号')
        if any(int(minutes) * 60 + float(seconds) >= duration
               for minutes, seconds in re.findall(r'\bAt (\d+):(\d{2}\.\d{3})\b', text, re.IGNORECASE)):
            raise ValueError('H3 提示词的切镜时间超出视频时长')
        validate_english_h3(source, text, known_names=[line.speaker for line in cues if line.speaker] + list((picture_names or {}).values()))
        refs = [(speaker, '')] if audio_count == 1 and speaker else []
        if voice_actors:
            # 模型自由选择 S 编号。校验完逐句归属，再按真实音频上传顺序写入绑定。
            turns = [(line.speaker if line.kind != 'broadcast' else '', label)
                     for line, label in zip(cues, _dialogue_speakers(text))]
            definitions = [] if sections[2].strip() == 'N/A' else [sections[2].rstrip()]
            for slot, actor in enumerate(voice_actors, 1):
                ids = {label for name, label in turns if name == actor}
                speaker_id = next(iter(ids)) if len(ids) == 1 else ''
                if (not re.fullmatch(r'\(S\d+\)', speaker_id)
                        or any(label == speaker_id and name != actor for name, label in turns)):
                    raise ValueError(f'H3 无法唯一绑定「{actor}」的音色，请逐句使用独立的 (S编号)')
                definitions.append(f'<Audio {slot}> supplies the voice timbre of {speaker_id} only. {_VOICE_SAMPLE_RULE}')
            text = 'subject_definitions: ' + '\n'.join(definitions) + '\n\nsummary:' + text.partition('\nsummary:')[2]
            refs = [(name, '') for name in voice_actors]
        return _direct_canvas_speech(source, text, cues, refs, audio_mode, picture_names)

    try:
        return validate(source)
    except ValueError:
        if not model or not getattr(client, 'enabled', False):
            if is_reference_prompt(source, len(roles)) or (silent and '<d>' in source):
                raise
            raise ValueError('请先配置可用的文本模型，才能解析当前 H3 分镜')

    system = (H3_REF2VA_SYSTEM + '\n\n' if reference_mode else '') + (
        'Compile one supplied storyboard card for MiniMax H3. '
        + SHOT_SOURCE_RULES + ENGLISH_OUTPUT
        + 'Return only these fields in order: ' + ', '.join(expected_sections) + '. '
        'Use [Shot 1] for the opening and timed cuts only where needed. '
        + (SILENT_COMPILE if silent else 'For each line use (S1) <d>[Chinese] 原词</d> (use the source language marker). '
        + ('Give every audible voice, including off-screen thoughts and announcements, a distinct fixed speaker ID. '
           'Omit all audio reference tags. Use N/A for empty subject_definitions. ' if voice_actors else '')
        + 'Keep one fixed speaker ID per character. Put the correct <Subject N> immediately before each visible speaker ID when defined. '
        'Only that speaker articulates, from the first to the last syllable. Close their lips before the next turn. Listeners react with gaze or hands. '
        'Keep each line once in the shot description. Inner thoughts, OS, PA and narration are audible only. '
        'Keep every visible mouth closed during those lines. Resume lip-sync only for the next on-camera speaker. ')
        + 'If no music is specified, use non_diegetic_music: N/A. Do not add subtitles. '
        f'The total duration is {duration:g} seconds. Only the following ordered inputs are available. '
        'Define every supplied reference in subject_definitions when using six fields. '
        'For named pictures use "<Subject N> is NAME, the person (or location or prop) shown in <Picture M>" with the exact supplied name. '
        'Identity pictures constrain appearance. A continuity reference constrains prior physical state. '
        'Only actual boundary frames anchor the exact opening or ending image.\n'
        + ('\n'.join(inventory) if inventory else 'No reference media.')
    )
    setting = missing_shot_setting(source, scene, scene_time)
    storyboard = '\n'.join([*setting, source])
    if spoken and not tagged and audible != source.strip():
        storyboard += '\n\nExact spoken lines in order. Act the stage directions without reading them:\n' + '\n'.join(spoken)
    if cues and not tagged and (len(cues) > 1 or cues[0].kind != 'dialogue'
                                or isinstance(characters, list) and len(characters) > 1):
        storyboard += '\n\nVoice directions by line (never spoken or displayed):\n' + '\n'.join(
            f'{i}. {speech_direction(cue, characters=characters)}' for i, cue in enumerate(cues, 1)
        )
    messages = [{'role': 'system', 'content': system}, {'role': 'user', 'content': storyboard}]
    for attempt in range(2):
        result = await chat(client, model=model, messages=messages, temperature=0.2,
                            max_tokens=4500, disable_thinking=True, timeout_sec=90)
        if (getattr(result, 'raw', None) or {}).get('mock'):
            raise ValueError('H3 提示词解析需要真实文本模型')
        text = (result.text or '').strip()
        try:
            return validate(_align_named_pictures(text, picture_names))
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
    if source_dialogue and _dialogue_speakers(source) != _dialogue_speakers(text):
        raise ValueError('H3 编译改变了对白的说话人编号，未提交视频')
    _validate_speaker_faces(source, text)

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
    return _close_offscreen_lips(text)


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
            'Preserve off-screen voices, inner monologue and PA as audio only. Use "says in an off-screen voiceover" before their tag and "while all visible lips remain completely closed." immediately after it. '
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
    if _dialogue_speakers(source) != _dialogue_speakers(text):
        raise ValueError('首尾帧编译改变了对白的说话人编号，未提交视频')
    _validate_speaker_faces(source, text, keyframes=True)
    text = _close_offscreen_lips(text)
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


def _production_speech(shot: dict, text: str, picture_names: dict[int, str]) -> str:
    source = shot['video_prompt']
    if '<d>' in source and shot.get('audio_mode') != 'silent':
        if (re.findall(r'<d>.*?</d>', source, re.DOTALL) != re.findall(r'<d>.*?</d>', text, re.DOTALL)
                or _dialogue_speakers(source) != _dialogue_speakers(text)):
            raise ValueError(f"分镜「{shot['label']}」的 H3 稿改变了原对白或说话人")
    _validate_speaker_faces(source, text)
    cues = shot_speech_lines(shot.get('speaker') or '', shot.get('dialogue') or '',
                             shot.get('audio_mode') or '', source=source, characters=shot.get('characters'))
    spoken = _spoken_words(re.findall(r'<d>.*?</d>', text, re.DOTALL))
    if cues and spoken != [line.text for line in cues]:
        raise ValueError(f"分镜「{shot['label']}」的 H3 稿未保留原对白")
    if not cues and any(line not in source for line in spoken):
        raise ValueError(f"分镜「{shot['label']}」的 H3 稿添加了原稿没有的对白")
    return _direct_canvas_speech(source, text, cues, [], shot.get('audio_mode') or '', picture_names)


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
            names = {i: item['label'] for i, item in enumerate(pictures, 1) if item.get('label')}
            continuity = shot.get('continuity_reference') is True
            # 画布不再生成单独的构图图。只有实际接入的上一镜尾帧才能多占一个槽位。
            if continuity:
                pictures.append({
                    'picture': f'<Picture {len(pictures) + 1}>',
                    'kind': 'previous_clip_last_frame',
                    'description': shot.get('continuity_notes', ''),
                })
            source = _align_named_pictures(shot['video_prompt'], names)
            shot['video_prompt'] = source
            silent = shot.get('audio_mode') == 'silent'
            if not continuity and not (silent and '<d>' in source) and is_reference_prompt(source, len(pictures)):
                shot['video_prompt'] = _production_speech(shot, source, names)
                continue
            result = await chat(client, model=model, messages=[
                {'role': 'system', 'content': (
                    H3_REF2VA_SYSTEM + '\n\nProduction shot contract (takes precedence for this request):\n'
                    'Rewrite the supplied shot as a MiniMax H3 Ref2VA prompt. Return ONLY six sections, in this exact order: '
                    + ', '.join(SECTIONS) + '. Use each name followed by a colon. '
                    'EVERY section body must be English; retain Chinese only for character names and literal dialogue inside <d>[Chinese] original words</d>. '
                    'Use the provided picture order exactly. Character and scene references lock identity and location. '
                    'Define each named reference as "<Subject N> is NAME, the person (or location or prop) shown in <Picture M>" using its exact label. '
                    + ('The last numbered picture is the actual final frame of the previous clip, to be used as this clip’s opening visual anchor. Define it with that role. Open on its pose, placement, camera side, screen direction, held props and light; then develop the new action. '
                       if continuity else 'Use image_prompt as written direction for camera side, placement and screen direction. It has no picture slot. ')
                    + 'Never dissolve or morph into a reference image, swap camera sides, or show the white background of a character card. '
                    'Define subjects and preserve faces, outfits, props, hands, positions and weather. Preserve the actual action and duration. '
                    'Keep a single [Shot 1] unless the supplied shot explicitly cuts. Describe onset, action, reaction and ending without mechanical equal time slices. '
                    + (SILENT_COMPILE if silent else
                       'Stable speakers (S1)/(S2). For each visible line use the matching <Subject N> before the speaker ID. Close the speaker’s lips before the next turn. Listeners keep lips closed; preserve explicitly requested unison with (S1,S2). Offscreen narration must be identified. '
                       'Inner speech, OS, broadcasts and narration are audio only. All mouths remain closed for those lines. ')
                    + 'No dialogue means no lips moving. No subtitles, invented cast, dialogue, music, splitscreen or reference pictures. '
                    'No requested music means non_diegetic_music: N/A. Do not output JSON or Markdown fences.'
                )},
                {'role': 'user', 'content': json.dumps({'pictures': pictures, 'shot': shot}, ensure_ascii=False)},
            ], temperature=0.3, max_tokens=2400, disable_thinking=True, timeout_sec=60)
            text = result.text.strip()
            if not is_reference_prompt(text, len(pictures)):
                raise ValueError(f"分镜「{shot['label']}」的 H3 稿缺少完整字段或参考图定义")
            shot['video_prompt'] = _production_speech(shot, _align_named_pictures(text, names), names)
