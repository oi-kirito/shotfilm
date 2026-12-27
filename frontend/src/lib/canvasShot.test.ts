import { describe, expect, it } from 'vitest'
import { reviewVoiceEdits, batchVideoOrder, canvasReadingOrder, editedShotParams, parseShotScript, shotActionPreview, shotSpeechPreview, shotVoiceActors, videoDraftSummary } from './canvasShot'

it.each([
  '0-3s ', '0-3秒：', '0.0s~3.5s ', '0s–3s｜', '【0–3秒】', '[0-3s] ', '[00:00–00:03] ',
  '00:00-00:03 ', '00:00.25 — 00:02.75 | ', '[00:01] ', '00:01 ', '第1秒：', '(0-2s) ',
  '0~2秒 ', '0秒至3秒 ', '0s-3s：', '【镜头1｜0-3s】', '镜头1：0-3秒：', '00:01:30.250 --> 00:01:32.500 ',
])('keeps the original timing but identifies only the two voices after %s', stamp => {
  const people = ['叶青', '林默']
  const text = stamp + '@叶青（心声）：别走。林默：还有3秒！'
  expect(shotSpeechPreview(text, people)).toEqual(shotSpeechPreview(text.slice(stamp.length), people))
  expect(shotVoiceActors({ prompt: text, params: { characters: people } }, [])).toEqual(people)
  expect(shotActionPreview(text, people)).toBe('')
})

it('leaves a time reference in the words and does not count a time heading as a speaker', () => {
  const words = '00:10-00:12 到站。'
  const text = '叶青：' + words + '\n第3秒：△ 林默抬头。'
  expect(shotVoiceActors({ prompt: text }, [])).toEqual(['叶青'])
  expect(shotSpeechPreview(text, ['叶青'])).toEqual(shotSpeechPreview('叶青：' + words, ['叶青']))
  expect(shotVoiceActors({ prompt: '1—3 叶青：没有时间单位。' }, [])).toEqual([])
})

it.each(['[00:01.250 --> 00:04.800] ', '  第1秒：', ' 1-4秒｜', '镜头2：0s~4s ', '【1-4秒】'])('edits the actor or voice mark without changing the authored time prefix %s', prefix => {
  const prompt = prefix + '@叶青（心声）：别走。\r\n林默：等一下。'
  const edit = reviewVoiceEdits(prompt, [{ speaker: '叶青', text: '别走。', kind: 'inner' }], ['叶青', '林默']).get(0)
  expect(edit?.assign('林默')).toBe(prompt.replace('@叶青', '@林默'))
  expect(edit?.toggle()).toBe(prompt.replace('（心声）', ''))
})

it('corrects only the name of a single local cue without rewriting its words or its performance', () => {
  const cast = ['叶青', '林默']
  const talk = { kind: 'dialogue', speaker: '叶青', text: '叶青，别走。' } as const
  const inner = { ...talk, kind: 'inner' } as const
  const prompt = '在场角色：叶青、林默\r\n台词（叶青）：叶青，别走。\r\n  @叶青（OS）：我忘了什么？'
  const edits = reviewVoiceEdits(prompt, [talk, { ...inner, text: '我忘了什么？' }], cast)
  expect(edits.get(0)?.assign('林默')).toBe(prompt.replace('台词（叶青）', '台词（林默）'))
  expect(edits.get(1)?.assign('林默')).toBe(prompt.replace('@叶青（OS）', '@林默（OS）'))
  expect(reviewVoiceEdits('叶青：【心声】叶青，别走。', [inner], cast).get(0)?.assign('林默'))
    .toBe('林默：【心声】叶青，别走。')
})

it('switches an exact local line between speaking and inner voice without rewriting other text or duplicate lines', () => {
  const talk = { kind: 'dialogue', speaker: '叶青', text: '别走。' } as const
  const inner = { ...talk, kind: 'inner' } as const
  const cast = ['叶青', '林默']
  const prompt = '场景：车站\r\n\t台词（叶青）: 别走。  \r\n林默：嗯。'
  const toggle = (p: string, lines: (typeof talk | typeof inner)[], actors = cast) =>
    reviewVoiceEdits(p, lines, actors).get(0)?.toggle()
  const next = toggle(prompt, [talk])
  expect(next).toBe(prompt.replace('别走。', '【心声】别走。'))
  expect(toggle(next!, [inner])).toBe(prompt)
  expect(toggle('@叶青（OS）：别走。', [inner])).toBe('@叶青：别走。')
  expect(toggle('@叶青：别走。', [talk])).toBe('@叶青：【心声】别走。')
  expect(toggle('叶青：别走。', [talk], ['林默'])).toBeUndefined()
  expect(toggle('叶青：别走。', [talk, talk])).toBeUndefined()
  for (const local of ['叶青：别走。\n叶青：别走。', '叶青（低声）：别走。', '林默：别走。', '叶青：别走。林默：嗯。', '叶青（电话里）：别走。', '叶青：别走。\n<d>别走。</d>']) {
    expect(toggle(local, [talk])).toBeUndefined()
  }
})

it.each(["内心吐槽","心中吐槽","心里吐槽","心中暗骂","内心暗道","OS惊讶","O.S.迟疑","内心独白OS","心里默念","心中想着"])('keeps the internal voice in %s while preparing turns', tag => {
  for (const source of ['林逸（' + tag + '）：她怎么来了？', '林逸：【' + tag + '】她怎么来了？']) {
    expect(parseShotScript(source, ['林逸']).lines).toMatchObject([{ speaker: '林逸', words: '她怎么来了？', off: true }])
  }
})

it.each(["嘴唇紧闭，没说话","摇头示意，不说话","默默点头，没有开口","闭着嘴","一声不吭","抿了抿唇，轻轻摇头","双唇紧闭","没有开口，只是点头","林老头轻轻摇头，一言不发","一言不发，转头看向窗外"])('excludes quiet reactions in %s without hiding a later answer', note => {
  const beat = '（' + note + '）'
  expect(shotSpeechPreview('林老头：' + beat, ['林老头']).voiceLabel).toBe('')
  expect(parseShotScript('林逸：拿好。' + beat + '林老头：知道了。', ['林逸', '林老头']).lines.map(s => s.words)).toEqual(['拿好。', '知道了。'])
})

it.each(["林逸：（内心独白：一米六五左右。）","林逸：【心声：一米六五左右。】","林逸( O.S.: 一米六五左右。 )","【林逸·心声：一米六五左右。】","【林逸心声：一米六五左右。】","林逸（内心吐槽：一米六五左右。）","林逸：[OS: 一米六五左右。]"])('can keep the internal words and offsets inside %s', line => {
  const text = line + '叶青：你说什么？'
  const script = parseShotScript(text, ['林逸', '叶青'])
  expect(script.error).toBe('')
  expect(script.lines.map(c => [c.speaker, c.off, c.words, text.slice(c.start, c.end)])).toEqual([
    ['林逸', true, '一米六五左右。', line], ['叶青', false, '你说什么？', '叶青：你说什么？'],
  ])
})

it.each(['林逸心想', '林逸的心声', '林逸心中暗道', '林逸内心独白'])('understands %s before a cast list exists', label => {
  expect(parseShotScript(label + '：来晚了。').lines).toMatchObject([{ speaker: '林逸', off: true }])
  expect(parseShotScript('林心声：来晚了。').lines).toMatchObject([{ speaker: '林心声', off: false }])
})

it.each(["（心声：难道是她？）","【内心独白：难道是她？】","[O.S.: 难道是她？]"])('keeps a same-line thought with its owner and never inherits across a PA or line break %s', aside => {
  const text = '林逸：“等等。”' + aside + '叶青：怎么了？'
  const script = parseShotScript(text, ['林逸', '叶青'])
  expect(script.error).toBe('')
  expect(script.lines.map(c => [c.speaker, c.off, c.words])).toEqual([
    ['林逸', false, '“等等。”'], ['林逸', true, '难道是她？'], ['叶青', false, '怎么了？'],
  ])
  expect(script.lines[1].line).toContain('林逸')
  expect(text.slice(script.lines[1].start, script.lines[1].end)).toBe(aside)
  expect(parseShotScript('林逸：等等。\n' + aside).lines.at(-1)?.speaker).toBe('')
  expect(parseShotScript('车站广播：下一站。' + aside).lines.at(-1)?.speaker).toBe('')
})

it('uses unique shot numbers for batch videos and falls back to canvas order for duplicate or unnumbered titles', () => {
  const order = (labels: string[]) => batchVideoOrder(labels.map((label, i) =>
    ({ data: { label }, position: { x: [480, 0, 0][i], y: [0, 250, 0][i] } }),
  )).map(n => n.data.label)
  expect(order(['镜头 10', '镜头 01 · 站台', '镜头 2'])).toEqual(['镜头 01 · 站台', '镜头 2', '镜头 10'])
  expect(order(['镜头 07-02', '镜头 10', '镜头 07-01'])).toEqual(['镜头 07-01', '镜头 07-02', '镜头 10'])
  expect(order(['镜头 07-03', '镜头 07-3', '镜头 10'])).toEqual(['镜头 10', '镜头 07-3', '镜头 07-03'])
  expect(order(['片段 03', '片段 1', '片段 01'])).toEqual(['片段 01', '片段 1', '片段 03'])
  expect(order(['镜头 1', '镜头 3', '第 2 次相遇'])).toEqual(['第 2 次相遇', '镜头 3', '镜头 1'])
})

it('finds a visual action below location, lighting and actor lists instead of showing setup labels', () => {
  for (const heading of [
    '场景名称：候车亭\n时段：深夜\n出镜角色：林默\n道具：蓝围巾\n镜头时长：6秒',
    '**Scene:** @候车亭\n- **Time of day:** 夜\nCast: @林默\nProps: @蓝围巾\nDuration: 6s',
  ]) {
    expect(shotActionPreview(heading + '\n**动作：** 车灯掠过站牌。', ['林默'])).toBe('车灯掠过站牌。')
    expect(shotActionPreview(heading + '\n林默（心声）：她来了。', ['林默'])).toBe('')
  }
})

it('keeps action visible when the first row is a line or the camera cue shares a line with dialogue', () => {
  const actors = ['林默', '叶青']
  expect(shotActionPreview('场景：站台\n叶青：OS：他来了。\n备注：列车缓缓进站。\n林默：快走。', actors)).toBe('列车缓缓进站。')
  expect(shotActionPreview('镜头 12（6秒）：△ 林默转身。林默：是你？叶青：嗯。', actors)).toBe('林默转身。')
  expect(shotActionPreview('叶青：等等。动作：她提起行李。', actors)).toBe('她提起行李。')
  expect(shotActionPreview('台词（叶青）：早。\n音频模式：角色对白，不唱歌。\n在场角色：叶青', actors)).toBe('')
})

it('shows a readable H3 summary instead of technical slots in the video draft and rehearsal', () => {
  const prompt = 'subject_definitions:\n<Subject 1> is 叶青, the person in <Picture 1>.\nsummary: [reference generation] A train arrives.\n'
    + 'detailed_description: [Shot 1] <Subject 1> (S1) says <d>[Chinese] 你好。</d>\noverall_soundscape: Rain.'
  expect(videoDraftSummary({ prompt }).body).toBe('A train arrives.')
  expect(shotActionPreview(prompt, ['叶青'])).toBe('A train arrives.')
  const compact = 'integrated_multimodal_description: [Shot 1] (S1) <d>[Chinese] 你好。</d>\noverall_soundscape: N/A'
  expect(shotActionPreview(compact, ['叶青'])).toBe('')
  expect(videoDraftSummary({ prompt: compact }).body).toBe('已编译 · 1 句台词')
})

it.each([
  '叶青：OS：', '叶青：O.S.: ', '叶青：【内心】：', '叶青：内心独白：', '叶青：心里想：', '叶青心里想：',
  '叶青心想：', '叶青的内心旁白：', '叶青（内心独白）', '叶青（心声）',
])('treats %s as voice only and leaves the spoken reply on camera', prefix => {
  const script = parseShotScript(prefix + '我们错过了。叶青：还有一趟。', ['叶青', '林默'])
  expect(script.error).toBe('')
  expect(script.lines.map(c => [c.speaker, c.off, c.words])).toEqual([
    ['叶青', true, '我们错过了。'], ['叶青', false, '还有一趟。'],
  ])
})

it('separates explicit voice tags from quoted examples, directions and real character names', () => {
  const text = '叶青：OS 版本有更新。\n叶青：她写了“心声：藏好。”\n林心声：是我。'
  const script = parseShotScript(text, ['林心声', '林', '叶青'])
  expect(script.lines.map(c => [c.speaker, c.off, c.words])).toEqual([
    ['叶青', false, 'OS 版本有更新。'], ['叶青', false, '她写了“心声：藏好。”'], ['林心声', false, '是我。'],
  ])
  expect(shotSpeechPreview('叶青（心声）动作：转身。\n叶青（平静）看向车窗。', ['叶青']).speechSeconds).toBe(0)
  for (const channel of ['车站广播声', '列车广播声', '车内广播声', '列车女声广播']) {
    const line = parseShotScript(channel + '：请下车。', ['林默'])
    expect(line.lines[0], channel).toMatchObject({ off: true, speaker: '', words: '请下车。' })
  }
})

it('keeps production notes out of speech timing and preserves a reply on the same line', () => {
  const labels = [
    '标题', '备注', '背景', '简介', '剧情简介', '镜头编号', '分镜编号', '梗概', '人物外貌', '视频时长', '时间轴',
    '转场', '换场', '场景切换',
    '听者反应', '背景音', '氛围', '关键原文', '口型要求', '旁白要求', '配音要求', '录音说明', '场景说明', '角色描述', '镜头说明',
  ]
  const notes = labels.map(field => field + '：不要朗读。').join('\n')
  expect(shotSpeechPreview(notes, ['林默']).speechSeconds).toBe(0)
  for (const field of ['转场', '换场', '场景切换']) {
    expect(editedShotParams({ nodeType: 'video_generation' }, '林默：再见。' + field + '：候车亭。', true))
      .toMatchObject({ speaker: '林默', dialogue: '再见。' })
  }
  const source = notes + '\n在场角色：林默\n林默：看到了。备注：短暂停顿。林默：再见。'
  expect(editedShotParams({ nodeType: 'video_generation' }, source, true)).toMatchObject({
    dialogue: '林默：看到了。\n林默：再见。', speaker: '林默', audio_mode: 'dialogue',
  })
  expect(shotVoiceActors({ prompt: source }, [])).toEqual(['林默'])
})

it('preserves the written stage notes while previewing only audible words', () => {
  const cast = ['林逸', '叶青']
  const texts = [
    ['（停顿）其实我……（深吸一口气）我知道了。', '其实我……我知道了。'],
    ['你说什么？【动作：猛地抬头】怎么可能！', '你说什么？怎么可能！'],
    ['你（放下包）等一下。【转身】', '你等一下。'],
    ['（压低声音）【心声】走不掉了。', '走不掉了。'],
    ['我明白了。[SFX: 鸣笛]等等！', '我明白了。等等！'],
    ['他说“收到（停顿）”了。', '他说“收到（停顿）”了。'],
    ['你去找他（林老头），把《列车（上）》带来。', '你去找他（林老头），把《列车（上）》带来。'],
  ]
  for (const [text, words] of texts) {
    const first = '林逸：' + text
    const { lines, error } = parseShotScript(first + '叶青：好。', cast)
    expect(error, text).toBe('')
    expect(lines.map(c => c.line).join('')).toBe(first + '叶青：好。')
    expect(lines[0]).toMatchObject({ words, off: first.includes('心声') })
    expect(lines[1]).toMatchObject({ speaker: '叶青', words: '好。' })
    expect(editedShotParams({ nodeType: 'video_generation' }, first, true)?.dialogue).toBe(words)
  }
  expect(shotSpeechPreview('林逸：（停顿2秒）', cast).speechSeconds).toBe(0)
  expect(parseShotScript('林逸：等等。（抬头）叶青：好。', cast).lines.map(c => c.speaker)).toEqual(cast)
})

it('splits explicit voice changes even without punctuation while keeping original offsets and names', () => {
  const actors = ['林默', '叶青']
  for (const turn of ['（开口）：', '（开口）', '【对白】', '(出声):', '（说出口）']) {
    const parts = ['叶青（心声）：糟了', turn + '别过来', '【OS】得赶紧走。']
    const source = parts.join('')
    const { error, lines } = parseShotScript(source, actors)
    expect(error).toBe('')
    expect(lines.map(c => [c.speaker, c.off, c.words])).toEqual([
      ['叶青', true, '糟了'], ['叶青', false, '别过来'], ['叶青', true, '得赶紧走。'],
    ])
    expect(lines.map(c => source.slice(c.start, c.end))).toEqual(parts)
  }
  expect(parseShotScript('叶青（心声）：糟了（开口）林默：别过来。', actors).lines[1]).toMatchObject({
    speaker: '林默', off: false, words: '别过来。',
  })
  expect(parseShotScript('叶青：他说“马上（开口）：说话”。', actors).lines.map(c => c.words)).toEqual(['他说“马上（开口）：说话”。'])
  expect(parseShotScript('林默：我说的（心声）是这本书的名字。', actors).lines.map(c => c.words)).toEqual(['我说的（心声）是这本书的名字。'])
  expect(parseShotScript('林默：下车，（心声）总算安全了。', actors).lines.map(c => c.off)).toEqual([false, true])
  expect(parseShotScript('叶青：（停顿）【心声】快走。', actors).lines[0]).toMatchObject({ speaker: '叶青', off: true, words: '快走。' })
})

it('keeps listener reactions out of spoken words and does not offer silent turns for voice assignment', () => {
  const actors = ['林默', '叶青']
  for (const aside of ['（听者反应：林默点头）', '（林默默默点头）', '【林默摇头】', '（林默一言不发）']) {
    const script = '叶青：别动！' + aside + '林默：等等。'
    expect(parseShotScript(script, actors).lines.map(c => c.words)).toEqual(['别动！', '等等。'])
    expect(shotSpeechPreview(script, actors)).toEqual(shotSpeechPreview('叶青：别动！林默：等等。', actors))
  }
  for (const dialogue of ['（停顿）', '……', '【林默摇头】', '林默：（没有说话）']) {
    const prompt = dialogue.includes('：') ? dialogue : '林默：' + dialogue
    expect(shotVoiceActors({ prompt, params: { speaker: '林默', dialogue } }, [])).toEqual([])
  }
  expect(shotVoiceActors({ prompt: '快上车。', params: { speaker: '林默', dialogue: '快上车。' } }, [])).toEqual(['林默'])
})

it('restores lip sync only at an explicit spoken turn and keeps editor selections on the original words', () => {
  const cast = ['林逸', '叶青']
  const raw = ['林逸（心声）：来迟了。', '（开口）还来得及吗？', '【OS】别开走。', '叶青：等你呢。']
  const source = raw.join(' ')
  const { lines, error } = parseShotScript(source, cast)
  expect(error).toBe('')
  expect(lines.map(c => [c.speaker, c.off, c.words])).toEqual([
    ['林逸', true, '来迟了。'], ['林逸', false, '还来得及吗？'],
    ['林逸', true, '别开走。'], ['叶青', false, '等你呢。'],
  ])
  expect(lines.map(c => source.slice(c.start, c.end))).toEqual(raw)
  expect(shotActionPreview(source, cast)).toBe('')
  expect(editedShotParams({ nodeType: 'video_generation' }, source, true)?.dialogue).toBe(
    '林逸（心声）：来迟了。\n林逸（开口）：还来得及吗？\n林逸（OS）：别开走。\n叶青：等你呢。')
  expect(parseShotScript('林逸：再见。【心声】叶青：别走。', cast).lines[1].speaker).toBe('叶青')
  expect(parseShotScript('林逸（心声）：再见。（开口）叶青：别走。', cast).lines[1]).toMatchObject({
    speaker: '叶青', words: '别走。', off: false,
  })
  expect(shotSpeechPreview('林逸：别走。（开口）动作：转身。', cast)).toEqual(shotSpeechPreview('林逸：别走。', cast))
  expect(parseShotScript('林逸：再见。\n【心声】别走。', cast).lines[1].speaker).toBe('')
})

it('keeps inline stage directions out of the dialogue preview and time budget', () => {
  const cast = ['林逸', '小兰']
  const spoken = '林逸：慢走！小兰：等等我！'
  for (const action of ['动作描述：放下背包。', '镜头：俯拍列车。', '【镜头切换】车厢。', '语气：低声。', '[SFX]鸣笛。', 'Scene: 雨夜站台。']) {
    const source = '林逸：慢走！' + action + '小兰：等等我！'
    expect(shotSpeechPreview(source, cast), action).toEqual(shotSpeechPreview(spoken, cast))
    expect(shotActionPreview(source, cast), action).toContain(action.slice(-3))
  }
  const quoted = '“看这里！镜头：俯拍列车。”时间：10:30。'
  expect(parseShotScript('林逸：' + quoted, cast).lines[0].words).toBe(quoted)
})

it.each([
  ['林默：Please call me back at 13900009765.', 5.2],
  ['叶青（心声）：１２０１，1429，7357。', 3.5],
  ["Mary Jane: I'll stay.\n林默：我也去。", 2.3],
  ['镜头动作：她离开 306。\n林默：……', 0],
] as const)('estimates spoken words and digits only in %s', (text, seconds) => {
  expect(shotSpeechPreview(text, ['林默', '叶青', 'Mary Jane']).speechSeconds).toBe(seconds)
})

it('keeps explicit voice marks in script order and reports incomplete or unseen speaking roles', () => {
  const actors = ['林默', '叶青']
  const script = '叶青（心声）：会是他吗？林默：是我。\n\n火车广播：请下车。\n@叶青：好。'
  const { lines, error } = parseShotScript(script, actors)
  expect(error).toBe('')
  expect(lines.map(c => [c.speaker, c.off, c.words])).toEqual([
    ['叶青', true, '会是他吗？'], ['林默', false, '是我。'], ['', true, '请下车。'], ['叶青', false, '好。'],
  ])
  expect(parseShotScript('林默：你好。\n\n没有标人名', actors).error).toContain('第 3 行')
  expect(parseShotScript('林默转身。叶青：是我。', actors).error).toContain('第 1 行')
  expect(parseShotScript('叶青：好', ['林默']).error).toContain('叶青')
  expect(parseShotScript('叶青（画外音）：好', []).error).toBe('')
  expect(parseShotScript('旁白：雨下得更大了。', []).error).toBe('')
})

it.each(['林逸（心里想）：', '林逸（心中默念）：', '【林逸】（心声）：', '[林逸][OS]:',
  '林逸（心中暗道）：', '林逸（腹诽）：', '林逸（心里嘀咕，苦笑）：', '林逸心理活动：',
  '【心声·林逸】', '【林逸】（内心独白）', '【林逸】[OS]', '心声（林逸）：', '（林逸OS）',
  '【林逸·心声】', '【林逸·O.S.】', '[林逸OS]', '林逸的心声：', '林逸内心独白：', '林逸 心声：',
  '林逸（电话另一端）：'])('keeps the named voice closed for %s followed by a spoken turn', prefix => {
  const text = prefix + '她在等谁？【林逸】：是我。'
  const parsed = parseShotScript(text, ['林逸'])
  expect(parsed.error).toBe('')
  expect(parsed.lines.map(c => [c.speaker, c.off, c.words])).toEqual([
    ['林逸', true, '她在等谁？'], ['林逸', false, '是我。'],
  ])
  const params = editedShotParams({ nodeType: 'video_generation', label: '车窗', params: { characters: ['林逸'] } }, prefix + '她在等谁？')
  expect(params).toMatchObject({ speaker: '林逸', audio_mode: 'voiceover', dialogue: '她在等谁？' })
})

it.each(['【小夏·心声】', '【小夏｜画外音】', '[小夏 | OS] ', '【小夏 O.S.】', '【小夏OS】'])(
  'keeps an off-camera voice owner out of the visible cast for %s', prefix => {
    const result = parseShotScript(prefix + '难道是他？林默：谁？', ['林默'])
    expect(result.error).toBe('')
    expect(result.lines.map(c => [c.speaker, c.off, c.words])).toEqual([
      ['小夏', true, '难道是他？'], ['林默', false, '谁？'],
    ])
  })

it('keeps unlabelled narration, broadcast and thoughts apart from the visible reply', () => {
  const script = '【旁白】雨下大了。\n【广播】列车已进站。林逸：快走。\n【心声】不能让他知道。'
  const result = parseShotScript(script, ['林逸'])
  expect(result.error).toBe('')
  expect(result.lines.map(c => [c.speaker, c.off, c.words])).toEqual([
    ['', true, '雨下大了。'], ['', true, '列车已进站。'],
    ['林逸', false, '快走。'], ['', true, '不能让他知道。'],
  ])
  for (const direction of ['【广播】', '【心声】画面：雨点落在窗上。', '【内心】△ 他转头。']) {
    expect(parseShotScript(direction, ['林逸']).error).not.toBe('')
  }
})

it('omits prop sounds and screen directions from speakers and inline turns', () => {
  const actors = ['叶青', '林默']
  for (const tag of ['电话铃声', '手机铃声', '铃声', '脚步声', '关门声', '车门声', '耳机声', '屏幕文字', '画面文字', '音效', 'SFX']) {
    const note = tag + '：叮铃铃。'
    const prompt = '叶青：等一下。' + note + '林默：我听到了。'
    expect(shotVoiceActors({ prompt }, []), tag).toEqual(actors)
    expect(editedShotParams({ nodeType: 'video_generation' }, prompt, true)?.dialogue, tag).toBe('叶青：等一下。\n林默：我听到了。')
    expect(shotSpeechPreview(note, actors).voiceLabel).toBe('')
    expect(parseShotScript('林默：“' + note + '”', actors).lines[0].words).toBe('“' + note + '”')
  }
})

it('keeps silent listeners out of the spoken words even when they end an inline exchange', () => {
  const actors = ['林默', '叶青']
  for (const reaction of ["（摇头）", "（没有说话）", "（闭口）", "（默默点头）", "（无台词）", "（沉默不语）", "（不说话，只点头）", "……", "...", "……（欲言又止）", "（一言不发）。"]) {
    const quiet = '叶青：' + reaction
    expect(shotSpeechPreview(quiet, actors).voiceLabel, reaction).toBe('')
    const prompt = '林默：快走。' + quiet
    expect(editedShotParams({ nodeType: 'video_generation', params: { characters: actors } }, prompt)?.dialogue).toBe('快走。')
    const body = '林默：我……（欲言又止）。' + quiet + '。林默：上车吧。'
    expect(shotVoiceActors({ prompt: body }, [])).toEqual(['林默'])
    expect(parseShotScript('林默：请在这里写“' + reaction + '”。', actors).lines[0].words).toBe('请在这里写“' + reaction + '”。')
  }
})

it('binds speaking verbs to an exact cast member and keeps the original script selection', () => {
  const names = ['叶青', '林默']
  for (const role of ["林默说", "林默说道", "林默低声说", "林默轻声问道", "林默笑道", "林默对叶青说", "林默对着叶青轻声说", "林默小声回答", "林默大喊", "林默反问", "林默低语", "林默轻声答道"]) {
    const body = '叶青（心里）：怎么办？' + role + '：上车吧。'
    const script = parseShotScript(body, names)
    expect(script.error, role).toBe('')
    expect(script.lines.map(cue => [cue.speaker, cue.off, cue.words])).toEqual([
      ['叶青', true, '怎么办？'], ['林默', false, '上车吧。'],
    ])
    expect(body.slice(script.lines[1].start, script.lines[1].end)).toBe(role + '：上车吧。')
    expect(shotVoiceActors({ prompt: body, params: { characters: names } }, [])).toEqual(names)
    expect(parseShotScript(role + '：知道了。', [...names, role]).lines[0].speaker).toBe(role)
  }
  expect(parseShotScript('叶青（默念）：别紧张。叶青（轻声）：等我。', names).lines.map(cue => cue.off)).toEqual([true, false])
})

it('keeps names ending in voice tags intact and never reads inline stage directions', () => {
  const actors = ['林心声', '林', 'Amos', 'Am']
  expect(parseShotScript('林心声：听到了。Amos：知道了。', actors).lines.map(c => [c.speaker, c.off]))
    .toEqual([['林心声', false], ['Amos', false]])
  const source = '林：到了。△他停下脚步。Amos：走吧！音效：汽笛。'
  expect(parseShotScript(source, actors).error).toContain('动作')
  const params = editedShotParams({ nodeType: 'video_generation', label: '站台', params: { characters: actors } }, source)
  expect(params?.dialogue).toBe('林：到了。\nAmos：走吧！')
})

it('reads marked-up cast and place fields without counting headings, staging or sound as dialogue', () => {
  const prompt = [
    '第一镜：雨水沿窗框滑落。', '- **地点**：@火车车厢。', '  **场景时间：** 夜',
    '出镜角色：江宁、老吴。', '道具：雨伞', '镜头时长：3 秒', '长镜头：月台逐渐远去。', '环境声：车轮声。老吴：上车！',
    '- 对白：江宁（心声）：终于赶上了。', '• [对白] 老吴：坐稳。', '第十三镜：火车广播：下一站，松山。',
  ].join('\n')
  const data = { nodeType: 'video_generation' }
  const params = editedShotParams(data, prompt, true)
  expect(params).toMatchObject({
    scene: '火车车厢', scene_time: '夜', characters: ['江宁', '老吴'], props: ['雨伞'], audio_mode: 'dialogue',
  })
  expect(params?.dialogue).not.toMatch(/出镜角色|长镜头|环境声|镜头时长/)
  expect(shotVoiceActors({ prompt, params }, [])).toEqual(['老吴', '江宁'])
  expect(editedShotParams({ ...data, prompt, params }, '他上车了。', true)).toEqual({})
})

it.each(["电话那头的林逸说","电话另一端的林逸轻声问道","耳机中传来林逸的声音","林逸的声音从听筒里传来","林逸在电话里说","林逸在对讲机里低声说","电话里的林逸回答"])('distinguishes the remote voice in %s from the person holding the phone', label => {
  const prompt = '叶青对着电话说：你在哪？' + label + '：我到了。叶青对着手机轻声说：等我。'
  const script = parseShotScript(prompt, ['叶青'])
  expect(script.error).toBe('')
  expect(script.lines.map(cue => [cue.speaker, cue.off, cue.words])).toEqual([
    ['叶青', false, '你在哪？'], ['林逸', true, '我到了。'], ['叶青', false, '等我。'],
  ])
  expect(shotVoiceActors({ prompt, params: { characters: ['叶青'] } }, [])).toEqual(['叶青', '林逸'])
  expect(prompt.slice(script.lines[1].start, script.lines[1].end)).toBe(label + '：我到了。')
  expect(parseShotScript(label + '：是我。', [label]).lines[0].speaker).toBe(label)
})

it.each(['电话那头', '手机里', '耳机里', '对讲机中', '听筒里', '对讲机传来'])('preserves a remote %s voice outside the cast and the on-camera replies', remote => {
  const prompt = '叶青（戴着耳机）：我在听。' + remote + '的林逸：别回头。叶青（对着对讲机）：收到。列车广播女声：请下车。'
  const result = parseShotScript(prompt, ['叶青'])
  expect(result.error).toBe('')
  expect(result.lines.map(cue => [cue.speaker, cue.off, cue.words])).toEqual([
    ['叶青', false, '我在听。'], ['林逸', true, '别回头。'], ['叶青', false, '收到。'], ['', true, '请下车。'],
  ])
  expect(shotVoiceActors({ prompt, params: { characters: ['叶青'] } }, [])).toEqual(['叶青', '林逸'])
  const quoted = '林逸（' + remote + '）：慢一点。林逸：我说的是“耳机里的叶青：喂。”'
  expect(parseShotScript(quoted, ['林逸']).lines.map(cue => [cue.speaker, cue.off, cue.words])).toEqual([
    ['林逸', true, '慢一点。'], ['林逸', false, '我说的是“耳机里的叶青：喂。”'],
  ])
})

it('keeps phone voices and a broadcast separate from the visible reply', () => {
  const script = '电话那头的林逸：请等一下。叶青（对着电话）：好。车内广播：终点到了。叶青（小声嘀咕）：真快。'
  const result = parseShotScript(script, ['林逸', '叶青'])
  expect(result.error).toBe('')
  expect(result.lines.map(c => [c.speaker, c.off])).toEqual([
    ['林逸', true], ['叶青', false], ['', true], ['叶青', false],
  ])
  expect(shotVoiceActors({ prompt: '女声广播：请下车。\n叶青：好的。' }, [])).toEqual(['叶青'])
})

it('keeps inline replies separate from a thought without splitting quoted speech', () => {
  const prompt = '林一（OS）：别出声。 苏晚：站住！【广播】：到站了。Mary Jane: Hello!'
  const data = { nodeType: 'video_generation', label: '站台', params: { characters: ['林一', '苏晚', 'Mary Jane'] } }
  expect(shotVoiceActors({ ...data, prompt }, [])).toEqual(['林一', '苏晚', 'Mary Jane'])
  const params = editedShotParams(data, prompt)
  expect(params?.dialogue).toBe('林一（OS）：别出声。\n苏晚：站住！\n【广播】：到站了。\nMary Jane: Hello!')
  expect(params?.audio_mode).toBe('dialogue')
  expect(params?.speaker).toBeUndefined()
  expect(shotVoiceActors({ ...data, prompt: '林一：她说“慢点。苏晚：等我。”我还记得。她说：十点到。时间：10:30。' }, [])).toEqual(['林一'])
})

it('offers the speakers in a hand-written shot without listing technical directions or broadcasts', () => {
  expect(shotVoiceActors({
    label: '车厢', prompt: '场景：硬座车厢\n动作：他看向窗外。\n苏晚：好\n林一OS：她同意了。\n火车广播：松山站到了。'
  }, ['光线：傍晚\n林一（轻声）：可以吗？'])).toEqual(['林一', '苏晚'])
  expect(shotVoiceActors({ label: '旧稿', prompt: '画面：车厢空无一人。', params: { speaker: '林一' } }, [])).toEqual([])
  expect(shotVoiceActors({
    label: '回忆', prompt: '闪回：雨夜的车站。\n时段：夜\n特写：雨滴。\n转场：黑场。\n梦境：旧屋。\n小林：是我。'
  }, [])).toEqual(['小林'])
  expect(shotVoiceActors({
    label: '车站', prompt: '【内心】画面：他看向车窗。\n【心声】动作：攥紧车票。\n声音处理：背景广播。'
  }, [])).toEqual([])
})

it('uses the same left-to-right columns for review and merging without moving nodes', () => {
  const nodes = [
    { id: 'C', position: { x: 240, y: 20 } },
    { id: 'B', position: { x: 120, y: 350 } },
    { id: 'A', position: { x: 218, y: 0 } },
  ]
  expect(canvasReadingOrder(nodes).map(n => n.id)).toEqual(['A', 'B', 'C'])
  expect(nodes.map(n => n.id)).toEqual(['C', 'B', 'A'])
})

describe('editing a canvas video prompt', () => {
  const params = {
    speaker: '林一', dialogue: '坐下。', audio_mode: 'dialogue', generate_audio: true,
    scene: '土屋', scene_key: 'room', characters: ['林一', '苏晚'], duration: 5,
  }
  const prompt = '场景（room）：土屋\n在场角色：林一、苏晚。\n台词（林一）：坐下。'
  const shot = { prompt, params, nodeType: 'video_generation' as const }

  it.each(['【内心独白】林一：她来了。', '镜头二：[O.S.] @林一：她来了。', '（VO）林一：她来了。',
    '林一：（心声，迟疑）她来了。', '台词（林一）：【内心话】她来了。'])('keeps off-screen words separate from the marker in %s', line => {
    const text = '在场角色：林一、苏晚。\n' + line
    expect(editedShotParams(shot, text)).toMatchObject({ speaker: '林一', audio_mode: 'voiceover', dialogue: '她来了。' })
    expect(shotVoiceActors({ label: '站台', prompt: text }, [])).toEqual(['林一'])
    expect(editedShotParams(shot, text + '\n林一：请进。')).toMatchObject({
      speaker: '林一', audio_mode: 'dialogue', dialogue: line + '\n林一：请进。',
    })
  })

  it('does not turn sound effects, staging or a bracketed narrator into actors', () => {
    expect(shotVoiceActors({ label: '广播', prompt: '【旁白】：天还没亮。\n【音效：广播】林一：听见了吗？\n系统播报：前方到站。' }, [])).toEqual(['林一'])
  })

  it('keeps separate metadata when the text never contained those fields', () => {
    expect(editedShotParams({ ...shot, prompt: '他推开门。' }, '他回头。')).toEqual(params)
    expect(editedShotParams(shot, prompt + '\n光线：很暗。')).toEqual(params)
    expect(editedShotParams(shot, '<Subject 2> says: <d>[Chinese] 坐下。</d>')).toEqual(params)
    expect(editedShotParams({ ...shot, workspace_id: 'clip' }, '他回头。')).toEqual(params)
    const narration = { ...params, audio_mode: 'voiceover' }
    expect(editedShotParams({ ...shot, params: narration }, prompt + '\n镜头后退。')).toEqual(narration)
  })

  it('treats unbracketed OS as audio only and updates explicit continuity notes', () => {
    const from = { ...shot, prompt: prompt + '\n人物与道具变化：林一拿杯子。',
      params: { ...params, continuity_notes: '林一拿杯子。' } }
    const next = '苏晚OS：他来过。\n人物与道具变化：苏晚拿车票。'
    expect(editedShotParams(from, next)).toMatchObject({
      speaker: '苏晚', dialogue: '他来过。', audio_mode: 'voiceover', continuity_notes: '苏晚拿车票。',
    })
  })

  it('follows the cast across a reverse shot and keeps silent and singing modes explicit', () => {
    const reverse = prompt.replace('林一、苏晚', '苏晚')
    expect(editedShotParams(shot, reverse)).toMatchObject({ characters: ['苏晚'], audio_mode: 'voiceover', speaker: '林一' })
    expect(editedShotParams({ ...shot, prompt: reverse, params: editedShotParams(shot, reverse) }, prompt)).toEqual(params)
    for (const mode of ['silent', 'singing']) {
      expect(editedShotParams({ ...shot, params: { ...params, audio_mode: mode } }, reverse)?.audio_mode).toBe(mode)
    }
  })

  it('does not bind one voice to a second speaker or to a broadcast', () => {
    const result = editedShotParams(shot, prompt + '\n苏晚（心声）：已经到了？')
    expect(result?.speaker).toBeUndefined()
    expect(result?.dialogue).toBe('台词（林一）：坐下。\n苏晚（心声）：已经到了？')
    const radio = editedShotParams(shot, '列车广播：列车即将到站。')
    expect(radio?.speaker).toBeUndefined()
    expect(radio?.audio_mode).toBe('voiceover')
    expect(radio?.scene_key).toBeUndefined()
    expect(radio?.characters).toBeUndefined()
  })

  it('keeps compound voice tags and longer names while ignoring visual notes', () => {
    const line = '在场角色：Mary Jane、苏晚。\n镜头动作：转身。\n台词（苏晚（心声））：怎么又是她？'
    expect(editedShotParams(shot, line)).toMatchObject({
      speaker: '苏晚', audio_mode: 'voiceover', dialogue: '怎么又是她？',
    })
    expect(editedShotParams(shot, '在场角色：Mary Jane、苏晚。\nMary Jane VO: Wait.')).toMatchObject({
      speaker: 'Mary Jane', audio_mode: 'voiceover', dialogue: 'Wait.',
    })
  })

  it('keeps the speaker suffix parser out of the actual dialogue', () => {
    const next = '在场角色：林一。\n林一：她说 VO: Wait.'
    expect(editedShotParams(shot, next)?.dialogue).toBe('她说 VO: Wait.')
  })

  it('does not replace the selected speaker with a marked visual direction', () => {
    const next = prompt + '\n【心声】画面：他看向车窗。'
    expect(editedShotParams(shot, next)).toMatchObject({ speaker: '林一', dialogue: '坐下。', audio_mode: 'dialogue' })
  })
})
