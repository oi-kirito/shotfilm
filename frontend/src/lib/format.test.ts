import { describe, expect, it } from 'vitest'
import { formatElapsedSeconds, parseServerDate } from './format'

describe('parseServerDate', () => {
  it('treats an offset-less server timestamp as UTC', () => {
    expect(parseServerDate('2026-10-24T13:00:00')?.toISOString()).toBe(
      '2026-10-24T13:00:00.000Z',
    )
  })

  it('keeps an explicit server timezone', () => {
    expect(parseServerDate('2026-10-24T21:00:00+08:00')?.toISOString()).toBe(
      '2026-10-24T13:00:00.000Z',
    )
  })
})

describe('formatElapsedSeconds', () => {
  it('uses explicit units instead of an ambiguous clock', () => {
    expect(formatElapsedSeconds(1161)).toBe('19分21秒')
    expect(formatElapsedSeconds(3723)).toBe('1小时02分03秒')
  })
})
