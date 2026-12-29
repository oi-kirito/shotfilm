// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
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
  expect((await screen.findByLabelText('历史稿')).textContent).toBe('乙历史稿')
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
  expect((await screen.findByLabelText('当前稿')).textContent).toBe('新当前稿')
  expect(onClose).not.toHaveBeenCalled()
})

it.each(['success', 'failure'])('ignores a late %s after reopening history for another clip', async (result) => {
  let finish!: () => void
  vi.mocked(get).mockReturnValueOnce(new Promise((resolve, reject) => {
    finish = () => result === 'success' ? resolve(versions('甲')) : reject(new Error('甲加载失败'))
  })).mockResolvedValueOnce(versions('乙'))
  const { rerender } = render(dialog('a'))
  await waitFor(() => expect(get).toHaveBeenCalledTimes(1))
  rerender(dialog('a', false))
  rerender(dialog('b'))
  expect((await screen.findByLabelText('历史稿')).textContent).toBe('乙历史稿')
  await act(async () => finish())
  expect(screen.getByLabelText('历史稿').textContent).toBe('乙历史稿')
  expect(screen.queryByText(/甲/)).toBeNull()
})

it('keeps the new clip loading until its own request finishes', async () => {
  let finish!: () => void
  vi.mocked(get).mockReturnValueOnce(new Promise(resolve => { finish = () => resolve(versions('甲')) }))
    .mockReturnValueOnce(new Promise(() => {}))
  const { rerender } = render(dialog('a'))
  await waitFor(() => expect(get).toHaveBeenCalledTimes(1))
  rerender(dialog('b'))
  await act(async () => finish())
  expect(screen.getByText('加载中…')).toBeTruthy()
})

it('distinguishes a failed read from an empty history and retries in place', async () => {
  vi.mocked(get).mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(versions('乙'))
  render(dialog('b'))
  fireEvent.click(await screen.findByText('重新读取'))
  expect((await screen.findByLabelText('历史稿')).textContent).toBe('乙历史稿')
  expect(get).toHaveBeenCalledTimes(2)
  expect(post).not.toHaveBeenCalled()
})

it.each([true, false])('never silently selects a different version on conflict (still present: %s)', async present => {
  const old = versions('甲')
  vi.mocked(get).mockResolvedValueOnce({ ...old, version: 2 }).mockResolvedValueOnce({
    version: 3,
    items: [{ is_current: true, prompt: '新稿' }, { id: 'newer', prompt: '甲当前稿' }, ...(present ? old.items.slice(1) : [])],
  })
  vi.mocked(post).mockRejectedValueOnce({ status: 409 })
  render(dialog('a'))
  fireEvent.click(await screen.findByText('换回这版'))
  fireEvent.click(await screen.findByText('重新读取'))
  const picker = await screen.findByRole('combobox') as HTMLSelectElement
  expect(picker.value).toBe(present ? 'old' : '')
  expect(!!screen.queryByText('换回这版')).toBe(present)
  expect(post).toHaveBeenCalledTimes(1)
  expect(post).toHaveBeenCalledWith('/projects/p/clips/a/versions/old/restore', { expected_version: 2 })
})

it('shows changed asset bindings and titles even when both prompts read the same', async () => {
  vi.mocked(get).mockResolvedValueOnce({ version: 4, items: [
    { id: null, is_current: true, title: '开场', prompt: '江边', referenced_asset_ids: ['day'] },
    { id: 'old', is_current: false, title: '夜渡', prompt: '江边', referenced_asset_ids: ['night'] },
    { id: 'older', is_current: false, title: '开场', prompt: '江边', refs_from_prompt: true },
  ] })
  render(<ToastProvider><ClipVersionsModal open projectId="p" clipId="c" assets={[
    { id: 'day', name: '日景' }, { id: 'night', name: '夜景' },
  ] as import('../lib/types').ProjectAsset[]} onClose={onClose} /></ToastProvider>)
  await screen.findByText('正文一致，请核对引用')
  expect(screen.getByText('引用 · 日景')).toBeTruthy()
  expect(screen.getByText('引用 · 夜景')).toBeTruthy()
  expect(screen.getByText('标题 · 夜渡')).toBeTruthy()
  fireEvent.change(screen.getByLabelText('选择历史版本'), { target: { value: 'older' } })
  expect(screen.getByText(/换回时按正文识别/)).toBeTruthy()
  expect(screen.queryByText('标题 · 夜渡')).toBeNull()
  expect(post).not.toHaveBeenCalled()
})
