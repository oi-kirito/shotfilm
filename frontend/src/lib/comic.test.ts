import { describe, expect, it } from 'vitest'
import { projectRatio } from './comic'

describe('projectRatio', () => {
  it.each([
    [{}, '16:9'],
    [{ ratio: '9:16' }, '9:16'],
    [{ ratio: '16:9' }, '16:9'],
    [{ aspect_ratio: '9:16', ratio: '16:9' }, '9:16'],
    [{ aspect_ratio: ' 9:16 ' }, '9:16'],
  ])('uses the saved generation ratio for %j', (config, expected) => {
    expect(projectRatio(config)).toBe(expected)
  })
})
