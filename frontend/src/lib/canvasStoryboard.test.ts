import { expect, it } from 'vitest'
import { cutForSetting, planShotReferences, hasStoryboard, resolveShotReferences, splitStoryboard, storyboardMode, turnDurations } from './canvasStoryboard'
import type { CanvasGraphNode } from './types'

it('can isolate lip turns within a numbered shot while keeping cast, setting, lines and duration', () => {
  const source = [
    '【转场】候车亭 夜 外', '镜头7（12秒）：', '在场角色：林默、叶青', '道具：车票',
    '林默（心声）：真的是她。【开口】等等！林默：票掉了。', '叶青（轻声）：谢谢你。', '镜头9：两人下车。',
  ].join('\n')
  const { shots, scenes } = splitStoryboard(source, [
    { id: 'place', data: { label: '候车亭·夜', asset_kind: 'scene', asset_url: 'night.jpg' } },
    { id: 'actor', data: { label: '林默', asset_kind: 'character', asset_url: 'person.jpg' } },
  ])
  expect(scenes.map(s => [s.start, s.end])).toEqual([[0, 2]])
  const turns = shots[0].turns
  expect(turns.map(s => s.label)).toEqual(['镜头 07-01', '镜头 07-02', '镜头 07-03'])
  expect(turns.map(s => s.params.speaker)).toEqual(['林默', '林默', '叶青'])
  expect(turns.map(s => s.params.audio_mode)).toEqual(['voiceover', 'dialogue', 'dialogue'])
  expect(turns.map(s => !!s.params.scene_change)).toEqual([true, false, false])
  expect(turnDurations(turns, 12)).toEqual([4, 4, 4])
  expect(turnDurations(turns, 5)).toEqual([3, 3, 3])
  expect(turnDurations(turns, 11)).toEqual([4, 4, 3])
  expect(turns[0].params.dialogue).toBe('真的是她。')
  expect(turns[1].prompt).toContain('林默（开口）：等等！\n林默：票掉了。')
  expect(turns[1].prompt).not.toContain('真的是她')
  expect(turns[2].prompt).toContain('叶青（轻声）：谢谢你。')
  for (const turn of turns) {
    expect(turn.params).toMatchObject({ characters: ['林默', '叶青'], props: ['车票'], scene_time: '夜' })
    expect(turn.references.map(r => r.id)).toEqual(['place', 'actor'])
  }
})

it('does not split unknown speakers, unassigned actions, quoted speech, silent scenes or same-speaker lines', () => {
  for (const body of [
    '在场角色：林默\n林默：再见。\n叶青：再等一下。', '林默：再见。\n她抬手。\n叶青：再等一下。',
    '林默：他说“叶青：再见。”', '林默：好。\n动作：叶青转身。\n叶青：再等一下。',
    '广播：请上车。\n旁白：他犹豫了。', '林默：别走。\n林默：等等。',
  ]) expect(splitStoryboard('镜头1：' + body + '\n镜头2：终。', []).shots[0].turns).toEqual([])
})

it('keeps the same setting across equivalent day/night labels, including a tagged reference', () => {
  const base = { scene: '候车亭', scene_time: '夜' }
  expect(cutForSetting(base, { scene: '候车亭·夜', scene_time: '晚上' })).toBe(false)
  expect(cutForSetting(base, { scene: '候车亭（夜景）' })).toBe(false)
  expect(cutForSetting(base, { scene: '候车亭·日' })).toBe(true)
  expect(cutForSetting(base, { scene: '站台', scene_time: '夜晚' })).toBe(true)
  expect(cutForSetting(base, { scene_time: '深夜' })).toBe(true)
  expect(cutForSetting(base, { scene_time: '夜里', transition_type: 'time_jump' })).toBe(true)
  const { shots, scenes } = splitStoryboard('1-1 候车亭｜夜｜外\n镜头1：时段：晚上\n动作：抬头。\n镜头2：看表。', [])
  expect(scenes).toHaveLength(1)
  expect(shots.map(s => s.params.scene)).toEqual(['候车亭', '候车亭'])
  expect(shots[0].params.scene_time).toBe('晚上')
})

it('scopes a standalone scene heading to its own numbered shots and picks the right time variant', () => {
  const source = [
    '雨停以后', '1-1 候车亭｜夜｜外', '镜头11：林默：怎么还没来？', '镜头12：动作：看表。',
    '1-2 候车亭，内景，日。', '镜头15：叶青：车来了。', '镜头17：△ 她挥手。',
  ].join('\r\n')
  const assets = ['日', '夜'].map(id => ({ id, data: { label: '候车亭·' + id, asset_kind: 'scene', asset_url: id + '.jpg' } }))
  const { intro, shots, scenes } = splitStoryboard(source, assets)
  expect(intro).toBe('雨停以后')
  expect(scenes).toEqual([
    { title: '1-1 候车亭｜夜｜外', start: 0, end: 2 },
    { title: '1-2 候车亭，内景，日。', start: 2, end: 4 },
  ])
  expect(shots.map(s => s.references.map(r => r.id))).toEqual([['夜'], ['夜'], ['日'], ['日']])
  expect(shots[0].params).toMatchObject({ scene: '候车亭', scene_key: '外景', scene_time: '夜', dialogue: '怎么还没来？' })
  expect(shots[1].prompt).toBe('场景（外景）：候车亭\n时段：夜\n动作：看表。')
  expect(shots[2].params).toMatchObject({ scene_key: '内景', scene_time: '日', speaker: '叶青' })
  expect(shots[3].params.dialogue).toBeUndefined()
})

it('respects an explicit field or a time jump, ignores quoted headings and never imports a title as an empty shot', () => {
  const { shots } = splitStoryboard([
    '镜头1：', '【场景：车厢 / 夜 / 内】', '林默：她说“候车亭｜日｜外”。',
    '镜头2：△ 林默闭眼。', '镜头3：场景：旅馆\n动作：敲门。', '镜头4：听见回声。',
    '镜头5：1-2 月台｜日｜外\n林默：走！', '镜头6：△ 三天后，他再次醒来。', '镜头7：林默：月台，日，外。',
    '镜头8：1-3 客厅｜夜｜内',
  ].join('\n'), [])
  expect(shots.map(s => s.params.scene)).toEqual(['车厢', '车厢', '旅馆', undefined, '月台', undefined, undefined, undefined])
  expect(shots[7].error).toContain('缺少镜头内容')
  expect(shots[0].params.dialogue).toContain('候车亭｜日｜外')
  expect(shots[2].params.scene_time).toBeUndefined()
})

it('clears the old heading on an unlabelled transition but preserves dialogue that mentions tomorrow', () => {
  const source = '1-1 火车车厢 夜 内\n镜头1：林默：三天后见。\n镜头2：叶青：好。\n镜头3：△ 转场到候车厅。'
  const { shots } = splitStoryboard(source, [])
  expect(shots.map(s => s.params.scene)).toEqual(['火车车厢', '火车车厢', undefined])
})

it('accepts either order of a screenplay heading and stops before another location or an unlabelled flashback', () => {
  for (const title of ['1-1 夜 外 候车亭', '外景 / 夜 / 候车亭', '△ 候车亭，外景，夜。', '【场景：候车亭｜夜】']) {
    const source = [title, '镜头1：次日，林默看向车道。', '镜头2：叶青：什么时候到？', '镜头3：闪回，旧街。'].join('\n')
    const { shots } = splitStoryboard(source, [])
    expect(shots.map(s => s.params.scene), title).toEqual(['候车亭', '候车亭', undefined])
    expect(shots[0].params.scene_time).toBe('夜')
  }
  const { shots } = splitStoryboard('1-1 候车亭｜夜｜外\n镜头1：等车。\n镜头2：\n【场景：机场】\n动作：办理值机。\n镜头3：看表。', [])
  expect(shots[1].prompt).not.toContain('候车亭')
  expect(shots[2].params.scene).toBeUndefined()
})

it('applies explicit transition headings to the next shot without leaving the transition in the previous prompt', () => {
  const assets = ['日', '夜'].map(id => ({ id, data: { label: '候车厅·' + id, asset_kind: 'scene', asset_url: id + '.jpg' } }))
  for (const [title, time, light] of [
    ['【转场】候车厅｜晚上｜内', '晚上', '夜'],
    ['△ 转场到候车厅，夜间，内景。', '夜间', '夜'],
    ['【场景切换】至 候车厅，夜，内景', '夜', '夜'],
    ['[换场] 候车厅，白昼，内景', '白昼', '日'],
    ['【场景】候车厅 白日 内', '白日', '日'],
    ['3-1 松山车站，候车厅，日间，内景', '日间', '日'],
    ['转场：候车厅｜夜景', '夜景', '夜'],
    ['换场至候车厅｜day', 'day', '日'],
    ['【场景切换】候车厅·夜', '夜', '夜'],
    ['【转场】内景 NIGHT 候车厅', 'NIGHT', '夜'],
  ]) {
    const source = ['1-1 老屋 日 内', '镜头1：动作：起身。', title, '镜头2：叶青：到了。', '镜头3：动作：她看表。'].join('\n')
    const { shots, scenes } = splitStoryboard(source, assets)
    expect(shots[0].prompt, title).not.toContain('候车厅')
    expect(scenes.at(-1), title).toEqual({ title, start: 1, end: 3 })
    for (const shot of shots.slice(1)) {
      expect(shot.params, title).toMatchObject({ scene: '候车厅', scene_time: time })
      expect(shot.references.map(r => r.id)).toEqual([light])
    }
    expect(shots[1].params.dialogue).toBe('到了。')
  }
  const { shots } = splitStoryboard('镜头1：叶青：转场到候车厅，晚上，内景。\n镜头2：△ 转场到候车厅，旅客起身。', [])
  expect(shots[0].params.dialogue).toBe('转场到候车厅，晚上，内景。')
  expect(shots[1].prompt).toContain('旅客起身')
})

it('starts an untimed transition at the next shot without carrying night light or assigning a new time', () => {
  const assets = [{ id: 'lane', data: { label: '巷口', asset_kind: 'scene', asset_url: 'lane.jpg' } }]
  for (const title of ['【转场】巷口', '△ 转场到巷口。', '[换场] 巷口', '场景切换至巷口']) {
    const source = ['1-1 巷口，晚上，外景。', '镜头1：看表。', title, '镜头2：动作：回头。', '镜头3：叶青：走吧。'].join('\n')
    const { shots, scenes } = splitStoryboard(source, assets)
    expect(shots[0].prompt).not.toContain(title)
    expect(scenes.at(-1)).toEqual({ title, start: 1, end: 3 })
    expect(shots[1].params.scene_change).toBe(true)
    expect(cutForSetting(shots[0].params, shots[1].params)).toBe(true)
    expect(cutForSetting(shots[1].params, shots[2].params)).toBe(false)
    for (const s of shots.slice(1)) {
      expect(s.params.scene).toBe('巷口')
      expect(s.params.scene_time).toBeUndefined()
      expect(s.prompt).not.toContain('时段')
      expect(s.references.map(r => r.id)).toEqual(['lane'])
    }
  }
  for (const line of ['△ 转场到候车厅，旅客起身。', '转场：淡出。', '【转场】黑场', '转场：镜头拉远。']) {
    const { shots } = splitStoryboard('镜头1：' + line + '\n动作：看表。\n镜头2：窗外下雨。', assets)
    expect(shots[0].prompt).toContain(line)
    expect(shots[1].params.scene).toBeUndefined()
  }
})

it('keeps the first character of a place and treats a standalone period as lighting only', () => {
  const source = ['【转场】到达大厅', '镜头1：动作：抬头。', '【换场】至善公园', '镜头2：动作：看表。',
    '转场：晚上', '镜头3：动作：亮灯。', '镜头4：叶青：好晚了。'].join('\n')
  const { shots } = splitStoryboard(source, [])
  expect(shots.map(s => s.params.scene)).toEqual(['到达大厅', '至善公园', undefined, undefined])
  expect(shots.map(s => s.params.scene_time)).toEqual([undefined, undefined, '晚上', '晚上'])
  expect(shots[2].params.scene_change).toBe(true)
  expect(shots[2].prompt).toBe('时段：晚上\n动作：亮灯。')
})

it('keeps identical but separate scene headings independently selectable', () => {
  const { scenes } = splitStoryboard('车厢 夜 内\n镜头1：林默睡着了。\n车厢 夜 内\n镜头2：林默睁开眼。', [])
  expect(scenes).toHaveLength(2)
})

it('keeps the same voice across implicit dialogue switches when a line is split into separate shots', () => {
  const script = '在场角色：叶青、林默\n叶青（心声）：真巧。【出声】你也在啊。（心里想）怎么办？林默：是我。'
  const { shots } = splitStoryboard(script, [])
  expect(shots.map(s => [s.params.speaker, s.params.audio_mode, s.params.dialogue])).toEqual([
    ['叶青', 'voiceover', '真巧。'], ['叶青', 'dialogue', '你也在啊。'],
    ['叶青', 'voiceover', '怎么办？'], ['林默', 'dialogue', '是我。'],
  ])
})

it('previews one shot per labelled turn with the same scene, cast and props, even on a shared line', () => {
  const script = '场景：月台\r\n时段：夜\r\n在场角色：林默、叶青\r\n道具：雨伞\r\n\r\n林默：快上车！【叶青】（心中暗道）是他。\r\n叶青：等等！\r\n车站广播：列车进站。'
  expect(storyboardMode(script)).toBe('dialogue')
  const { shots, intro } = splitStoryboard(script, [
    { id: 'actor', data: { label: '林默', asset_kind: 'character', asset_url: '/a' } },
    { id: 'scene', data: { label: '月台', asset_kind: 'scene', asset_url: '/s' } },
  ])
  expect(intro).toBe('')
  expect(shots.map(s => [s.params.speaker, s.params.audio_mode, s.params.dialogue])).toEqual([
    ['林默', 'dialogue', '快上车！'], ['叶青', 'voiceover', '是他。'],
    ['叶青', 'dialogue', '等等！'], [undefined, 'voiceover', '列车进站。'],
  ])
  for (const shot of shots) {
    expect(shot.params).toMatchObject({ scene: '月台', scene_time: '夜', characters: ['林默', '叶青'], props: ['雨伞'] })
    expect(shot.references.map(r => r.id)).toEqual(['scene', 'actor'])
  }
  expect(shots[1].prompt).toContain('【叶青】（心中暗道）是他。')
  expect(shots[1].prompt).not.toContain('快上车')
})

it('uses the explicit visible speaker without guessing who appears in a voiceover', () => {
  const { shots } = splitStoryboard('林默：你说“叶青：等等！”是什么意思？\n叶青（电话里）：我还在路上。\n广播：到站了。', [])
  expect(shots).toHaveLength(3)
  expect(shots[0].params.characters).toEqual(['林默'])
  expect(shots[1].params.characters).toBeUndefined()
  expect(shots[1].params.audio_mode).toBe('voiceover')
  expect(shots[2].params.speaker).toBeUndefined()
})

it('never partially converts a script, overrides an explicit cast or splits a numbered shot by turn', () => {
  const lines = '林默：喂？\n叶青：在。'
  for (const source of ['林默：喂？', '标题：回家\n简介：旅途', lines + '\n她转身。', '人物：林默\n' + lines,
    '△ 雨停了。\n' + lines, '场景：屋内\n场景：站台\n' + lines, lines + '\n场景：街道\n林默：出发。', '镜头 1：\n' + lines]) {
    expect(storyboardMode(source), source).toBe('')
  }
  expect(storyboardMode('镜头 1：\n' + lines + '\n镜头 2：\n' + lines)).toBe('numbered')
})

it('matches pasted English labels to the same actors, scene and props as the Chinese storyboard', () => {
  const { shots } = splitStoryboard('镜头1\n**Scene:** @月台\nTime of day: 夜\nCharacters: @叶青, @Lin\nObjects: @行李箱\nLin: 快走。', [])
  expect(shots[0].params).toMatchObject({
    scene: '月台', scene_time: '夜', characters: ['叶青', 'Lin'], props: ['行李箱'],
    speaker: 'Lin', dialogue: '快走。', audio_mode: 'dialogue',
  })
  expect(shots[0].prompt).toContain('**Scene:** @月台')
})

it('splits only numbered shot headings, keeping cues with the right shot', () => {
  const source = '雨夜，末班车。\r\n## 镜头 01（2.5秒）：\r\n  场景：候车室\r\n  在场角色：@林默、叶青\r\n  林默（内心）：别出声。\r\n@\r\n【镜头 02】\r\n叶青：你说的“镜头3：别回头”是什么意思？'
  expect(hasStoryboard(source)).toBe(true)
  const { intro, shots } = splitStoryboard(source, [])
  expect(intro).toBe('雨夜，末班车。')
  expect(shots).toHaveLength(2)
  expect(shots[0]).toMatchObject({
    label: '镜头 01', seconds: 2.5,
    prompt: '场景：候车室\n在场角色：@林默、叶青\n林默（内心）：别出声。',
    params: { scene: '候车室', characters: ['林默', '叶青'], audio_mode: 'voiceover', speaker: '林默', dialogue: '别出声。' },
  })
  expect(shots[1]).toMatchObject({
    label: '镜头 02', prompt: '叶青：你说的“镜头3：别回头”是什么意思？',
    params: { speaker: '叶青', audio_mode: 'dialogue' },
  })
  expect(shots[1].params.characters).toBeUndefined()
  expect(shots[1].params.scene).toBeUndefined()
})

it('recognises actual headings, skips prose and protects malformed scripts from partial imports', () => {
  expect(hasStoryboard('镜头一转，车开了。\n林默：镜头1（5秒）：你好。\n镜头2在车内。')).toBe(false)
  expect(hasStoryboard('镜头 1：第一行\n镜头推近。')).toBe(false)
  const { shots } = splitStoryboard('**镜头3 (6 s)：**火车进站。\n镜头 3：\n镜头5（若干秒）：一束光。\n镜头6: 广播：请下车。', [])
  expect(shots).toHaveLength(4)
  expect(shots[0]).toMatchObject({ seconds: 6, prompt: '火车进站。' })
  expect(shots[1].error).toBeTruthy()
  expect(shots[2].error).toBeTruthy()
  expect(shots[3].params).toMatchObject({ audio_mode: 'voiceover', dialogue: '请下车。' })
  expect(splitStoryboard('镜头01：走上前。\n镜头1：停下。', []).shots[1].error).toContain('重复')
})

it('keeps mixed Chinese and full-width headings in order without splitting a camera direction', () => {
  const text = '镜头一转，列车进站。\n【镜头九】（2.5秒）：\n动作：抬手。\n## 第十镜：风声。\n**镜头十一（3s）：**\n月光。\n镜头１２：黎明。'
  expect(hasStoryboard(text)).toBe(true)
  const { intro, shots } = splitStoryboard(text, [])
  expect(intro).toBe('镜头一转，列车进站。')
  expect(shots.map(s => s.number)).toEqual([9, 10, 11, 12])
  expect(shots.map(s => s.seconds)).toEqual([2.5, undefined, 3, undefined])
  expect(shots.every(s => !s.error)).toBe(true)
  expect(splitStoryboard('镜头02：回头。\n第二镜：眨眼。', []).shots[1].error).toContain('重复')
  expect(splitStoryboard('镜头零：回头。\n镜头1：眨眼。', []).shots[0].error).toBeTruthy()
})

it('previews mouth movement per turn even in mixed numbered shots and keeps the dialogue text untouched', () => {
  const lines = '叶青：OS：他来了。林默：你还好吗？叶青：嗯。列车广播声：请下车。'
  const { shots } = splitStoryboard('镜头1：\n在场角色：叶青、林默\n' + lines +
    '\n镜头2：\n在场角色：叶青\n林默：明天见。\n镜头3：\n备注：她穿着浅色衬衫。', [])
  expect(shots.map(s => s.voiceLabel)).toEqual([
    '叶青 · OS · 闭口 → 仅林默开口 → 仅叶青开口 → 列车广播声 · 闭口', '林默 · 画外音 · 闭口', '',
  ])
  expect(shots[0].prompt).toContain(lines)
  expect(shots[1].params.audio_mode).toBe('voiceover')
  expect(shots[2].params.dialogue).toBeUndefined()
})

it('reads the action before the voice without timing the action or merging separate speakers', () => {
  const source = '镜头1（2秒）：\n在场角色：林默、叶青\n本镜道具：无\n△ 林默望向窗外。林默（内心）：真的到了吗？叶青：嗯\n镜头2：\n△ 人群散开。列车广播：前方到站。\n镜头3：\n动作：她放下伞。'
  const { shots } = splitStoryboard(source, [])
  expect(shots[0].params).toMatchObject({ dialogue: '林默（内心）：真的到了吗？\n叶青：嗯', audio_mode: 'dialogue' })
  expect(shots[0].params.speaker).toBeUndefined()
  expect(shots[0].missing).toEqual(['林默', '叶青'])
  expect(shots[0].speechSeconds).toBe(2.1)
  expect(shots[1].params).toMatchObject({ dialogue: '前方到站。', audio_mode: 'voiceover' })
  expect(shots[2].speechSeconds).toBe(0)
})

it('matches each typed reference once by kind and exact name, leaves duplicates and missing images unlinked', () => {
  function asset(id: string, asset_kind: string, label: string, asset_url = '/a.png') {
    return { id, data: { asset_kind, label, asset_url } }
  }
  const { shots } = splitStoryboard('镜头 1：\n场景：客厅\n在场角色：小叶、叶、叶、阿姨\n本镜道具：时钟\n镜头 2：\n阿姨（画外）：等等！', [
    asset('room', 'scene', '客厅'), asset('clock', 'prop', '时钟'),
    asset('person', 'character', '叶'), asset('obj', 'prop', '叶'),
    asset('a', 'character', '阿姨'), asset('b', 'character', '阿姨'),
    asset('missing', 'character', '小叶', ''),
  ])
  expect(shots[0].references.map(item => item.id)).toEqual(['room', 'person', 'clock'])
  expect(shots[0].missing).toEqual(['小叶', '阿姨'])
  expect(shots[1].references).toEqual([])
})

it('lets one shot pick an exact look without changing the next shot or a prop sharing the same name', () => {
  const asset = (id: string, asset_kind: string, label: string, asset_url = '/' + id + '.png') =>
    ({ id, data: { asset_kind, label, asset_url } })
  const scene = '场景：站台\n在场角色：林默、叶青\n本镜道具：林默'
  const { shots: [a, b] } = splitStoryboard('镜头1：' + scene + '\n镜头2：' + scene, [
    asset('empty', 'character', '林默', ''), asset('young', 'character', '林默'), asset('old', 'character', '林默'),
    asset('ye', 'character', '叶青'), asset('room', 'scene', '站台'), asset('book', 'prop', '林默'),
  ])
  expect(a.choices).toHaveLength(1)
  expect(a.choices[0].options.map(r => r.id)).toEqual(['young', 'old'])
  expect(resolveShotReferences(a.slots, { 'character/林默': 'old' }).references.map(r => r.id))
    .toEqual(['room', 'old', 'ye', 'book'])
  expect(resolveShotReferences(a.slots, { 'character/林默': 'book' }).missing).toEqual(['林默'])
  expect(b.references.map(r => r.id)).toEqual(['room', 'ye', 'book'])
  expect(b.missing).toEqual(['林默'])
})

it('never displaces a linked reference when the nine image slots are full', () => {
  const labels = ['小明', '小红', '小兰', '小蓝', '小紫', '老李', '老王', '老张', '林默', '叶青']
  const { shots: [a] } = splitStoryboard('镜头1：在场角色：' + labels.join('、'), [...labels, '小明'].map((label, i) =>
    ({ id: String(i), data: { asset_kind: 'character', label, asset_url: '/' + i + '.png' } })))
  expect(a.references).toHaveLength(9)
  const updated = resolveShotReferences(a.slots, { 'character/小明': '10' })
  expect(updated.references).toEqual(a.references)
  expect(updated.missing).toEqual(['小明'])
})

it('chooses matching day/night art by the shot period and never doubles a manually linked scene', () => {
  const place = (id: string, label: string): CanvasGraphNode => ({
    id, type: 'project_asset', position: { x: 0, y: 0 }, data: { asset_kind: 'scene', label, asset_url: '/' + id + '.png' },
  })
  const day = place('day', '候车亭·日')
  const night = place('night', '候车亭（夜景）')
  const plain = place('plain', '候车亭')
  const script = '镜头1：\n场景：候车亭\n时段：深夜\n镜头2：\n场景：候车亭\n时段：白天\n镜头3：\n场景：候车亭'
  const { shots } = splitStoryboard(script, [day, night, plain])
  expect(shots.map(s => s.references.map(r => r.id))).toEqual([['night'], ['day'], ['plain']])
  const conflict = '镜头1：\n场景：@候车亭·日\n时段：夜晚\n叶青：我白天来过。'
  const corrected = splitStoryboard(conflict, [day, night, plain]).shots[0]
  expect(corrected.references.map(r => r.id)).toEqual(['night'])
  expect(corrected.prompt).toBe('场景：候车亭\n时段：夜晚\n叶青：我白天来过。')
  expect(splitStoryboard(conflict, [day]).shots[0].unavailable).toEqual(['候车亭'])
  expect(splitStoryboard(conflict, [day, plain]).shots[0].references.map(r => r.id)).toEqual(['plain'])
  const [a, b] = splitStoryboard(script, [night, place('other', '候车亭 - 夜')]).shots
  expect(a.choices[0].options.map(r => r.name)).toEqual(['候车亭（夜景）', '候车亭 - 夜'])
  expect(a.references).toEqual([])
  expect(b.unavailable).toEqual(['候车亭'])
  const target: CanvasGraphNode = { id: 'video', type: 'video_generation', position: { x: 0, y: 0 }, data: {} }
  const nodes = [day, night, plain, target]
  const context = new Map([['video', { scene: '候车亭', scene_time: '晚上', characters: [] }]])
  expect(planShotReferences({ nodes, edges: [] }, context).available.get('video')?.[0].id).toBe('night')
  const edges = [{ id: 'user', source: 'day', target: 'video' }]
  expect(planShotReferences({ nodes, edges }, context).available.size).toBe(0)
  const review = new Map([['video', { ...context.get('video')!,
    reference_issues: [{ edge: 'user', source: 'day', name: '候车亭·日' }] }]])
  const { replacements, available } = planShotReferences({ nodes, edges }, review)
  expect(available.size).toBe(0)
  expect(replacements.get('user')).toMatchObject({ id: 'night', light: '夜' })
  target.data.params = { scene: '候车亭·日', scene_time: '夜里' }
  expect(planShotReferences({ nodes, edges }, review).replacements.get('user')?.id).toBe('night')
  expect(planShotReferences({ nodes: [...nodes, place('extra', '候车亭·夜')], edges }, review).replacements.size).toBe(0)
  expect(planShotReferences({ nodes, edges: [...edges, { ...edges[0], source: 'plain' }] }, review).replacements.size).toBe(0)
})

it('offers only missing named references and leaves existing frames, looks and voice links alone', () => {
  const node = (id: string, type: CanvasGraphNode['type'], data: CanvasGraphNode['data'] = {}) =>
    ({ id, type, data, position: { x: 0, y: 0 } })
  const asset = (id: string, label: string, asset_kind: string) =>
    node(id, 'project_asset', { label, asset_kind, asset_url: '/' + id + '.png' })
  const params = { scene_name: '@车厢', characters: ['阿青', '李明', '小王', '阿丽'], props: ['钥匙'] }
  const nodes = [
    node('shot', 'video_generation', { params }),
    node('projected', 'video_generation', { params, workspace_id: 'ep' }),
    asset('train', '车厢', 'scene'), asset('key', '钥匙', 'prop'),
    asset('person', '阿青', 'character'), asset('li', '李明', 'character'),
    asset('a', '小王', 'character'), asset('b', '小王', 'character'),
    asset('wrong', '阿丽', 'prop'), node('voice', 'audio_generation'),
    node('frame', 'image_generation', { asset_url: '/train.png' }),
    node('look', 'image_generation', { production_role: 'character', label: '角色 · 李明' }),
  ]
  const edges = ['voice', 'look', 'frame'].map(source => ({ id: source, source, target: 'shot' }))
  const found = planShotReferences({ nodes, edges }).available
  expect(found.get('shot')?.map(ref => ref.id)).toEqual(['person', 'key'])
  expect(found.has('projected')).toBe(false)
  const linked = node('linked', 'video_generation')
  const context = new Map([['linked', { scene: '车厢', characters: ['阿青'], props: ['钥匙'] }]])
  const result = planShotReferences({ nodes: [...nodes, linked], edges }, context).available
  expect(result.get('linked')?.map(ref => ref.id)).toEqual(['train', 'person', 'key'])
  for (let i = 0; i < 7; i++) {
    const source = 'img-' + i
    nodes.push(node(source, 'image_generation'))
    edges.push({ source, target: 'shot', id: source })
  }
  expect(planShotReferences({ nodes, edges }).available.size).toBe(0)
})
