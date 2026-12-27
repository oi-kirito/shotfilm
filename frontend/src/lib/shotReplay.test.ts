import { expect, it } from 'vitest'
import { shotWindows } from './shotReplay'

it('maps episode timecodes into the clip and keeps gaps between shots', () => {
  expect(shotWindows([
    { start_sec: 30, end_sec: 31.5 }, { start_sec: '32', end_sec: '34' },
  ], [])).toEqual([{ start: 0, end: 1.5 }, { start: 2, end: 4 }])
})

it('uses the actual duration of each original shot and does not guess after an unknown one', () => {
  expect(shotWindows([], [{ duration_sec: 1 }, { duration_sec: 2.5 }, { duration_sec: null }, { duration_sec: 1 }]))
    .toEqual([{ start: 0, end: 1 }, { start: 1, end: 3.5 }, null, null])
  expect(shotWindows([{ duration: 2 }, {}, { start_sec: 3, end_sec: 4 }], [{ duration_sec: 8 }]))
    .toEqual([{ start: 0, end: 2 }, null, { start: 3, end: 4 }])
})

it('uses aligned fragment durations when the structured shots lack timecodes', () => {
  expect(shotWindows([{}, { start_sec: 2, end_sec: 1 }], [{ duration_sec: 2 }, { duration_sec: 1 }]))
    .toEqual([{ start: 0, end: 2 }, null])
})
