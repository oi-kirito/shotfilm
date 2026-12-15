// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { get, post } from '../lib/api'
import { ToastProvider } from '../lib/store'
import ClipVersionsModal from './ClipVersionsModal'

vi.mock('../lib/api', () => ({ get: vi.fn(), post: vi.fn() }))

afterEach(() => {
  cleanup()
  vi.resetAllMocks()
})

function versions(name: string) {
  return { items: [
    { id: null, is_current: true, prompt: name + '当前稿' },
    { id: 'old', is_current: false, prompt: name + '历史稿' },
  ] }
}

const onClose = vi.fn()
const onRestored = vi.fn()
function dialog(clipId: string, open = true) {
  return <ToastProvider><ClipVersionsModal open={open} projectId="p" clipId={clipId} onClose={onClose} onRestored={onRestored} /></ToastProvider>
}

it('applies a completed restore to the original clip without closing or blocking another clip', async () => {
  vi.mocked(get).mockResolvedValueOnce(versions('甲')).mockResolvedValue(versions('乙'))
  let finish!: () => void
  vi.mocked(post).mockReturnValueOnce(new Promise(resolve => { finish = () => resolve({ clip: { id: 'a' } }) }))
    .mockResolvedValueOnce({ clip: { id: 'b' } })
  const { rerender } = render(dialog('a'))
  fireEvent.click(await screen.findByText('换回这版'))
  rerender(dialog('a', false))
  rerender(dialog('b'))
  await screen.findByText('乙历史稿')
  expect(screen.getByText('换回这版').hasAttribute('disabled')).toBe(false)
  await act(async () => finish())
  expect(onRestored).toHaveBeenCalledWith({ id: 'a' })
  expect(onClose).not.toHaveBeenCalled()
  expect(get).toHaveBeenCalledTimes(2)
  await act(async () => { fireEvent.click(screen.getByText('换回这版')) })
  expect(onRestored).toHaveBeenLastCalledWith({ id: 'b' })
  expect(onClose).toHaveBeenCalledTimes(1)
})

it('waits for a pending restore when the same clip is reopened and then refreshes its history', async () => {
  vi.mocked(get).mockResolvedValueOnce(versions('旧')).mockResolvedValueOnce(versions('新'))
  let finish!: () => void
  vi.mocked(post).mockReturnValueOnce(new Promise(resolve => { finish = () => resolve({ clip: { id: 'a' } }) }))
  const { rerender } = render(dialog('a'))
  fireEvent.click(await screen.findByText('换回这版'))
  rerender(dialog('a', false))
  rerender(dialog('a'))
  expect(screen.getByText('正在换回历史版本…')).toBeTruthy()
  expect(get).toHaveBeenCalledTimes(1)
  await act(async () => finish())
  await screen.findByText('新当前稿')
  expect(onClose).not.toHaveBeenCalled()
})

it.each(['success', 'failure'])('ignores a late %s after reopening history for another clip', async (result) => {
  let finish!: () => void
  vi.mocked(get).mockReturnValueOnce(new Promise((resolve, reject) => {
    finish = () => result === 'success' ? resolve(versions('甲')) : reject(new Error('甲加载失败'))
  })).mockResolvedValueOnce(versions('乙'))
  const { rerender } = render(dialog('a'))
  rerender(dialog('a', false))
  rerender(dialog('b'))
  await screen.findByText('乙历史稿')
  await act(async () => finish())
  expect(screen.getByText('乙历史稿')).toBeTruthy()
  expect(screen.queryByText(/甲/)).toBeNull()
})

it('keeps the new clip loading until its own request finishes', async () => {
  let finish!: () => void
  vi.mocked(get).mockReturnValueOnce(new Promise(resolve => { finish = () => resolve(versions('甲')) }))
    .mockReturnValueOnce(new Promise(() => {}))
  const { rerender } = render(dialog('a'))
  rerender(dialog('b'))
  await act(async () => finish())
  expect(screen.getByText('加载中…')).toBeTruthy()
})
