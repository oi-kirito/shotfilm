// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { api, get, post } from './api'
import { videoProgressOf } from './taskFamily'
import type { Task } from './types'
import { useTaskFeedPolling, useTaskWatch } from './useTasks'

vi.mock('./api', () => ({ api: vi.fn(), get: vi.fn(), post: vi.fn(), subscribeBackendDown: () => () => {} }))

const running = { items: [{ id: 'first', status: 'running' }] }
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })

beforeEach(() => { vi.useFakeTimers() })
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); vi.resetAllMocks() })

it('hides the previous export on switch and ignores its late completion', async () => {
  const first = { id: 'first', status: 'running', progress: 82 }
  const second = { id: 'second', status: 'succeeded' }
  const onDone = vi.fn()
  let finishFirst!: () => void
  let finishSecond!: () => void
  vi.mocked(get).mockResolvedValueOnce({ task: first })
    .mockReturnValueOnce(new Promise(resolve => { finishFirst = () => resolve({ task: { ...first, status: 'succeeded' } }) }))
    .mockReturnValueOnce(new Promise(resolve => { finishSecond = () => resolve({ task: second }) }))
  const { result, rerender } = renderHook(id => useTaskWatch(id, onDone), { initialProps: first.id })
  await advance(2500)
  expect(result.current).toEqual(first)
  rerender(second.id)
  expect(result.current).toBeNull()
  await act(async () => finishFirst())
  expect(result.current).toBeNull()
  expect(onDone).not.toHaveBeenCalled()
  await act(async () => finishSecond())
  expect(result.current).toEqual(second)
  expect(onDone).toHaveBeenCalledExactlyOnceWith(second)
})

it.each(['done_ids', 'render_scope_ids', 'video_failures'])('publishes %s changes even if the stage and progress are unchanged', async key => {
  const task = { id: 'job', status: 'running', result: { [key]: [] } }
  const updated = { ...task, result: { [key]: key === 'video_failures' ? [{ clip_id: 'c' }] : ['segment'] } }
  vi.mocked(api).mockResolvedValueOnce({ items: [task] }).mockResolvedValue({ items: [updated] })
  const { result } = renderHook(() => useTaskFeedPolling(true))
  await advance(2500)
  expect(result.current.active).toEqual([updated])
  const previous = result.current.active[0]
  await advance(2500)
  expect(result.current.active[0]).toBe(previous)
})

it.each([
  { progress_phase: { kind: 'estimate' } },
  { progress_eta_sec: 160 },
  { progress_eta_at: 11 },
  { progress_slow: true },
])('refreshes video timing when only %o changes and reuses identical snapshots', async change => {
  const timing = {
    progress_phase: 'progress_phase' in change ? undefined : { kind: 'estimate' },
    progress_eta_sec: 80, progress_eta_at: 1, progress_slow: false,
  }
  const id = `video-${Object.keys(change)[0]}`
  const task = { id, status: 'awaiting_poll', stage: '正在生成', progress: 48, result: timing }
  const updated = { ...task, result: { ...timing, ...change } }
  vi.mocked(api).mockResolvedValueOnce({ items: [task] })
    .mockResolvedValueOnce({ items: [updated] })
    .mockResolvedValue({ items: [structuredClone(updated)] })
  const { result } = renderHook(() => useTaskFeedPolling(true))
  await advance(0)
  videoProgressOf(result.current.byId[id])
  await advance(2500)
  const current = result.current.byId[id]
  expect(current).toEqual(updated)
  expect(videoProgressOf(current)).toMatchObject({
    etaSec: 'progress_slow' in change ? 77.5 : updated.result.progress_eta_sec,
    slow: updated.result.progress_slow,
  })
  await advance(2500)
  expect(result.current.byId[id]).toBe(current)
})

it('shows the accepted render before polling returns and keeps it canceled after a stale response', async () => {
  const task = { id: 'clip', domain: 'comic', task_type: 'render_fragment', status: 'queued' } as Task
  let release!: () => void
  vi.mocked(api).mockResolvedValueOnce({ items: [] })
    .mockReturnValueOnce(new Promise(resolve => { release = () => resolve({ items: [task] }) }))
    .mockResolvedValue({ items: [] })
  vi.mocked(post).mockResolvedValue({ task: { ...task, status: 'canceled' } })
  const { result } = renderHook(() => useTaskFeedPolling(true))
  await advance(0)
  act(() => { void result.current.reload(task) })
  expect(result.current.active).toEqual([task])
  await act(async () => { await result.current.cancel(task.id) })
  await act(async () => release())
  expect(result.current.active).toEqual([])
  await advance(6000)
  expect(api).toHaveBeenCalledTimes(3)
})

it('shares one slow refresh across a burst of submissions without losing new or canceled tasks', async () => {
  const accepted = ['a', 'b', 'c'].map(id => ({ id, task_type: 'generate_storyboard', status: 'pending' } as Task))
  const updated = { ...accepted[0], status: 'running', progress: 35 }
  let release!: () => void
  vi.mocked(api).mockResolvedValueOnce({ items: [] })
    .mockReturnValueOnce(new Promise(resolve => { release = () => resolve({ items: [updated] }) }))
    .mockResolvedValue({ items: [] })
  vi.mocked(post).mockResolvedValue({ task: { ...accepted[1], status: 'canceled' } })
  const { result } = renderHook(() => useTaskFeedPolling(true))
  await advance(0)
  act(() => { accepted.forEach(task => { void result.current.reload(task) }) })
  expect(result.current.active).toHaveLength(3)
  expect(api).toHaveBeenCalledTimes(2)
  await act(async () => { await result.current.cancel('b') })
  await act(async () => release())
  expect(result.current.active).toEqual([accepted[2], updated])
  await advance(2500)
  expect(api).toHaveBeenCalledTimes(3)
  expect(result.current.active).toEqual([])
})

it('uses the latest response to switch immediately between active and idle polling', async () => {
  vi.mocked(api).mockResolvedValueOnce(running).mockResolvedValue({ items: [] })
  const { result } = renderHook(() => useTaskFeedPolling(true))
  await advance(0)
  expect(result.current.active).toHaveLength(1)
  await advance(2500)
  expect(result.current.active).toHaveLength(0)
  await advance(5999)
  expect(api).toHaveBeenCalledTimes(2)
  await advance(1)
  expect(api).toHaveBeenCalledTimes(3)
})

it('replaces the idle timer after reloading newly submitted tasks', async () => {
  vi.mocked(api).mockResolvedValueOnce({ items: [] }).mockResolvedValue(running)
  const { result } = renderHook(() => useTaskFeedPolling(true))
  await advance(500)
  await act(() => result.current.reload())
  await advance(2500)
  expect(api).toHaveBeenCalledTimes(3)
  await advance(3000)
  expect(api).toHaveBeenCalledTimes(4)
})

it('slows down when hidden and shares the in-flight poll when returning', async () => {
  const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
  vi.mocked(api).mockResolvedValue(running)
  renderHook(() => useTaskFeedPolling(true))
  await advance(19999)
  expect(api).toHaveBeenCalledTimes(1)
  await advance(1)
  expect(api).toHaveBeenCalledTimes(2)
  visibility.mockReturnValue('visible')
  await act(async () => {
    document.dispatchEvent(new Event('visibilitychange'))
    document.dispatchEvent(new Event('visibilitychange'))
  })
  expect(api).toHaveBeenCalledTimes(3)
  await advance(2500)
  expect(api).toHaveBeenCalledTimes(4)
})

it('ignores a late idle response while backing off a failed active poll', async () => {
  let finish!: (value: unknown) => void
  vi.mocked(api)
    .mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
    .mockResolvedValueOnce(running)
    .mockRejectedValueOnce(new Error('断开'))
    .mockResolvedValue(running)
  const { result, unmount } = renderHook(() => useTaskFeedPolling(true))
  await act(() => result.current.reload())
  await act(async () => finish({ items: [] }))
  expect(result.current.active).toHaveLength(1)
  await advance(5499)
  expect(api).toHaveBeenCalledTimes(3)
  await advance(1)
  expect(api).toHaveBeenCalledTimes(4)
  unmount()
  await advance(6000)
  expect(api).toHaveBeenCalledTimes(4)
})
