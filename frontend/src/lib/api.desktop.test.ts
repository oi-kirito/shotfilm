// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'

afterEach(() => {
  vi.restoreAllMocks()
  vi.resetModules()
  localStorage.clear()
})

it('keeps the local session in memory and only sends it to this backend', async () => {
  const { get, setLocalSession, getToken } = await import('./api')
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('{}'))
  setLocalSession({ apiBase: 'http://127.0.0.1:45678', token: 'this-launch', version: '0.8.0' })
  await get('/auth/me')
  expect(fetch).toHaveBeenCalledWith('http://127.0.0.1:45678/api/v1/auth/me', expect.objectContaining({
    headers: { Authorization: 'Bearer this-launch' },
  }))
  expect(localStorage.getItem('sf_token')).toBeNull()
  await get('http://127.0.0.1:45679/other')
  expect(fetch.mock.calls[1][1]?.headers).not.toHaveProperty('Authorization')
  fetch.mockResolvedValueOnce(new Response('', { status: 401 }))
  await expect(get('https://example.test/other')).rejects.toMatchObject({ status: 401 })
  expect(fetch.mock.calls[2][1]?.headers).not.toHaveProperty('Authorization')
  expect(getToken()).toBe('this-launch')
})
