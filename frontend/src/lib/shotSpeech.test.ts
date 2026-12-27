import { expect, it } from 'vitest'
import { cueWindows, type ShotLine } from './shotSpeech'

const turns = (...words: string[]): ShotLine[] => words.map(text => ({ kind: 'dialogue', speaker: '林默', text }))

it('uses complete authored timing with its quiet gaps unless the uploaded take ends early', () => {
  const lines = turns('等我。', '慢点。')
  const times = [{ start: 1.25, end: 2.5 }, { start: 4, end: 6 }]
  const planned = lines.map((line, i) => ({ ...line, planned: times[i] }))
  expect(cueWindows(planned, 8)).toEqual(times)
  expect(cueWindows(planned, 4)).toEqual(cueWindows(lines, 4))
  expect(cueWindows([planned[0], lines[1]], 8)).toEqual(cueWindows(lines, 8))
})

it('keeps the estimated boundaries stable at browser playback precision', () => {
  const lines = turns('她在等我？', '你怎么来了？', '别让她看出来。', '带你回家。', '请上车。')
  const windows = cueWindows(lines, 6.013991)
  expect(windows[2].start).toBe(2.436)
  expect(windows.slice(1).map(w => w.start)).toEqual(windows.slice(0, -1).map(w => w.end))
  expect(windows[4].end).toBeCloseTo(6.014, 3)
})

it('uses explicit H3 cut times, keeping silent shots clear and distributing only within a cut', () => {
  const lines = turns('是你吗？', '我来了。', '回家吧。')
  const prompt = 'subject_definitions: <Subject 1> appears in [Shot 2].\n'
    + 'detailed_description: [Shot 1] Road. [Shot 2] At 00:03.500, (S1) <d>[Chinese] 是你吗？</d> '
    + '(S2) <d>[Chinese] 我来了。</d>\n[Shot 3] At 00:07.500, an empty road.\n'
    + '[Shot 4] At 00:09.000, (S1) <d>[Chinese] 回家吧。</d>\noverall_soundscape: Rain.'
  expect(cueWindows(lines, 12, prompt)).toEqual([
    { start: 3.5, end: 5.5 }, { start: 5.5, end: 7.5 }, { start: 9, end: 12 },
  ])
  const estimate = cueWindows(lines, 12)
  for (const invalid of ['[Shot 4]', '00:07.500', '回家吧。']) {
    expect(cueWindows(lines, 12, prompt.replace(invalid, ''))).toEqual(estimate)
  }
  expect(cueWindows(lines, 7, prompt)).toEqual(cueWindows(lines, 7))
  expect(cueWindows(lines, 12, prompt.replace('00:07.500', '00:02.000'))).toEqual(estimate)
})

it('keeps a place for a silent pause and weighs both Chinese and English words', () => {
  expect(cueWindows([], 6)).toEqual([])
  expect(cueWindows(turns('……', '！？'), 6)).toEqual([{ start: 0, end: 3 }, { start: 3, end: 6 }])
  const w = cueWindows(turns('好。', 'Please wait for me.'), 5)
  expect(w[1].start).toBeLessThan(2)
  expect(w[1].start).toBeGreaterThan(0)
})
