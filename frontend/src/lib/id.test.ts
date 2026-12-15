import { afterEach, describe, expect, it, vi } from 'vitest'
import { createId } from './id'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('createId', () => {
  it('uses randomUUID when the browser provides it', () => {
    vi.stubGlobal('crypto', { randomUUID: () => 'secure-id' })

    expect(createId()).toBe('secure-id')
  })

  it('still creates unique ids outside a secure browser context', () => {
    vi.stubGlobal('crypto', {})

    const first = createId()
    const second = createId()

    expect(first).toMatch(/^[a-z0-9]+-[a-z0-9]+-[a-z0-9]+$/)
    expect(second).not.toBe(first)
  })
})
