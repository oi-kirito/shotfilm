// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import { OfficialPromptNote } from '../ComicWorkspace'
import { h3SpeechWarnings } from './h3SpeechWarnings'

afterEach(cleanup)

const header = 'Scene：堂屋\nH3 Mode：T2VA\nintegrated_multimodal_description:\n'
const line = (count: number) => `@甲 (S1) is the ACTIVE SPEAKER: <d>[Chinese]「${'好'.repeat(count)}！」</d>`

it('shows the risk without a rendering task and recalculates after edits alongside existing hints', () => {
  const prompt = header + '[Shot 1] ' + line(18)
  const { rerender } = render(<OfficialPromptNote prompt={prompt} duration={3} shots={[]} />)
  const summary = screen.getByText('英文稿 · 1 条提醒 · 对白时间偏紧')
  fireEvent.click(summary)
  expect(screen.getByText(/建议把长对白拆成多个片段/)).toBeTruthy()
  const warnings = ['英文稿 8000 字符，超过 7000']
  rerender(<OfficialPromptNote warnings={warnings} prompt={prompt} duration={3} shots={[]} />)
  expect(screen.getByText('英文稿 · 2 条提醒 · 对白时间偏紧')).toBeTruthy()
  rerender(<OfficialPromptNote warnings={warnings} prompt={header + '[Shot 1] ' + line(6)} duration={3} shots={[]} />)
  expect(screen.queryByText(/对白时间偏紧/)).toBeNull()
  expect(screen.getByText(/英文稿偏长/)).toBeTruthy()
  rerender(<OfficialPromptNote prompt="普通提示词" duration={3} shots={[]} />)
  expect(screen.queryByText(/英文稿/)).toBeNull()
})

it.each([
  ['00:08.500', 46, 2.5, 11],
  ['00:09.000', 62, 3, 14.6],
] as const)('uses the official cut at %s instead of the Chinese storyboard duration', (cut, count, seconds, needed) => {
  const prompt = header + `[Shot 1] ${line(8)}
[Shot 2] At 00:03.000, listening.
[Shot 3] At 00:06.000, ${line(count)}
[Shot 4] At ${cut}, listening.
[Shot 5] At 00:12.000, ${line(4)}`
  const shots = [3, 2.5, 3.5, 2.5, 3.5].map(duration => ({ duration }))
  expect(h3SpeechWarnings(prompt, 15, shots)).toEqual([
    `镜头 3 共 ${seconds} 秒，对白 ${count} 字，预计需要 ${needed} 秒。`,
  ])
})

it('counts multiple dialogue lines in the last shot, excluding punctuation and the soundscape', () => {
  const prompt = header + `[Shot 1] Listening.
[Shot 2] At 00:12.000, ${line(10)} ${line(8)}
overall_soundscape:
${line(60)}`
  expect(h3SpeechWarnings(prompt, 15, [])).toEqual(['镜头 2 共 3 秒，对白 18 字，预计需要 4.8 秒。'])
})

it('budgets mixed language lines without counting the English directions or speaker labels', () => {
  const body = header + '[Shot 1] @甲 (S1) is the ACTIVE SPEAKER: <d>[English]Please call me back at 13900009765.</d>'
  expect(h3SpeechWarnings(body, 3, [])).toEqual(['镜头 1 共 3 秒，对白 11 字、5 词，预计需要 5.2 秒。'])
  expect(h3SpeechWarnings(body.replace('[English]', '[Chinese]'), 3, [])).toHaveLength(1)
  expect(h3SpeechWarnings(body.replace('Please call me back at 13900009765.', 'Wait!'), 3, [])).toEqual([])
})

it('uses matching storyboard timing when the prompt has no cut times', () => {
  const prompt = header + `[Shot 1] ${line(18)}\n[Shot 2] ${line(10)}`
  expect(h3SpeechWarnings(prompt, 6, [{ duration: 3 }, { duration: 3 }])).toHaveLength(1)
  expect(h3SpeechWarnings(prompt, 6, [{ start_sec: 0, end_sec: 3 }, { start_sec: 3, end_sec: 6 }])).toHaveLength(1)
  expect(h3SpeechWarnings(prompt, 6, [{ duration: 3 }])).toEqual([])
  expect(h3SpeechWarnings(prompt, 6, [{ duration: 2 }, { duration: 3 }])).toEqual([])
})

it('skips unrelated text, voice-over, incomplete timelines and near-normal speech', () => {
  const body = `[Shot 1] ${line(25)}`
  expect(h3SpeechWarnings(body, 3, [])).toEqual([])
  expect(h3SpeechWarnings(header + body.replace('@甲', 'voice-over narrator'), 3, [])).toEqual([])
  expect(h3SpeechWarnings(header + body.replace('ACTIVE SPEAKER', 'listening'), 3, [])).toEqual([])
  expect(h3SpeechWarnings(header + body + '\n[Shot 2] At 00:09.000, waiting.', 6, [])).toEqual([])
  expect(h3SpeechWarnings(header + body + '\n[Shot 3] At 00:02.000, waiting.', 6, [])).toEqual([])
  expect(h3SpeechWarnings(header + '[Shot 1] ' + line(14), 3, [])).toEqual([])
  expect(h3SpeechWarnings(header + '[Shot 1] ' + line(25), 3, [])).toHaveLength(1)
})
