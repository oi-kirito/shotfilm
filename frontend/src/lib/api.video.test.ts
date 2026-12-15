// @vitest-environment jsdom

import { afterEach, expect, it, vi } from 'vitest'
import { act, cleanup, renderHook } from '@testing-library/react'
import { post } from './api'
import { useTaskFeedPolling } from './useTasks'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

it('keeps the last task visible during a stalled poll and resumes after backoff', async () => {
  vi.useFakeTimers()
  const task = { id: 'job', status: 'running', task_type: 'render_fragment' }
  const fetch = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json({ items: [task] }))
    .mockImplementationOnce((_url, options) =>
      new Promise((_, reject) => options?.signal?.addEventListener('abort', () => reject(new Error('aborted')))))
    .mockResolvedValue(Response.json({ items: [] }))
  const { result } = renderHook(() => useTaskFeedPolling(true))
  await act(async () => { await vi.advanceTimersByTimeAsync(2500 + 8000) })
  expect(fetch).toHaveBeenCalledTimes(2)
  expect(result.current.active).toEqual([task])
  await act(async () => { await vi.advanceTimersByTimeAsync(3000) })
  expect(fetch).toHaveBeenCalledTimes(3)
  expect(result.current.active).toHaveLength(0)
})

it.each(['auto', 'render', 'fragments/f/render'])('bounds the %s queue acknowledgement without resubmitting', async path => {
  vi.useFakeTimers()
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation((_url, options) =>
    new Promise((_, reject) => options?.signal?.addEventListener('abort', () => reject(new Error('aborted')))))
  const result = post(`/projects/p/episodes/e/${path}`, {}).catch(error => error)
  await vi.advanceTimersByTimeAsync(30_000)
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(true)
  expect(await result).toMatchObject({ timeout: true, message: expect.stringContaining('避免重复提交') })
})
