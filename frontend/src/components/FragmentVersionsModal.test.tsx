// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { get, post } from '../lib/api'
import { ToastProvider } from '../lib/store'
import type { Clip, Fragment } from '../lib/types'
import FragmentVersionsModal from './FragmentVersionsModal'

vi.mock('../lib/api', async (original) => ({
  ...await original<typeof import('../lib/api')>(),
  get: vi.fn(),
  post: vi.fn(),
}))

afterEach(() => {
  cleanup()
  vi.resetAllMocks()
})

const onClipRestored = vi.fn()
const onRestored = vi.fn()
function dialog(id: string, open = true, clip: Partial<Clip> = {}) {
  return (
    <ToastProvider>
      <FragmentVersionsModal open={open} projectId="p" episodeId="e" onClose={vi.fn()}
        clip={{ id, index: 1, video_url: '/current.mp4', ...clip } as Clip}
        fragment={{ id: 'shot-' + id, index: 1 } as Fragment}
        onClipRestored={onClipRestored} onRestored={onRestored} />
    </ToastProvider>
  )
}

function history(prompt: string) {
  return {
    items: [
      { id: null, is_current: true, video_url: '/current.mp4' },
      { id: 'v', is_current: false, video_url: '/previous.mp4' },
    ],
    submitted_prompts: [{ id: 'task', prompt }],
  }
}

it('restores a clip with historical video but no current render without counting the empty placeholder', async () => {
  vi.mocked(get).mockResolvedValueOnce({ items: [
    { id: null, is_current: true, video_url: null },
    { id: 'v', is_current: false, video_url: '/previous.mp4' },
  ] }).mockResolvedValueOnce(history('恢复后的提示词'))
  vi.mocked(post).mockResolvedValueOnce({ clip: { id: 'a' } })
  render(dialog('a', true, { video_url: null, render_version_count: 1 }))
  const restore = await screen.findByText('设为当前')
  expect(get).toHaveBeenCalledWith('/projects/p/clips/a/render-versions')
  expect(screen.queryByText('当前')).toBeNull()
  expect(screen.getByText(/共 1 版/).textContent).not.toContain('当前在最上面')
  fireEvent.click(restore)
  await screen.findByDisplayValue('恢复后的提示词')
  expect(post).toHaveBeenCalledWith('/projects/p/clips/a/render-versions/v/restore')
  expect(onClipRestored).toHaveBeenCalledWith({ id: 'a' })
  expect(onRestored).not.toHaveBeenCalled()
})

it('keeps first-frame-only fragment history when no clip renders exist', async () => {
  vi.mocked(get).mockResolvedValue({ items: [{ id: 'v', first_frame_url: '/still.png' }] })
  vi.mocked(post).mockResolvedValueOnce({ fragment: { id: 'shot-a' } })
  render(dialog('a', true, { video_url: null, render_version_count: 0 }))
  await screen.findByText('仅首帧')
  await act(async () => { fireEvent.click(screen.getByText('设为当前')) })
  expect(post).toHaveBeenCalledWith('/projects/p/episodes/e/fragments/shot-a/versions/v/restore')
  expect(onRestored).toHaveBeenCalledWith({ id: 'shot-a' })
})

it('ignores a previous opening’s delayed history and submitted prompt', async () => {
  let finish!: () => void
  vi.mocked(get).mockReturnValueOnce(new Promise(resolve => { finish = () => resolve(history('旧稿')) }))
    .mockResolvedValueOnce(history('新稿'))
  const { rerender } = render(dialog('a'))
  rerender(dialog('a', false))
  rerender(dialog('a'))
  await screen.findByDisplayValue('新稿')
  await act(async () => finish())
  expect(screen.queryByDisplayValue('旧稿')).toBeNull()
  expect(screen.getByDisplayValue('新稿')).toBeTruthy()
})

it('discards the previous preview and a late error when switching clips', async () => {
  let fail!: () => void
  vi.mocked(get).mockResolvedValueOnce(history('甲'))
    .mockReturnValueOnce(new Promise((_, reject) => { fail = () => reject(new Error('乙加载失败')) }))
    .mockReturnValueOnce(new Promise(() => {}))
  const { rerender, container } = render(dialog('a'))
  await screen.findByDisplayValue('甲')
  fireEvent.click(screen.getAllByTitle('点一下直接播放')[0])
  expect(container.querySelector('video.playing')).toBeTruthy()
  rerender(dialog('b'))
  expect(screen.queryByDisplayValue('甲')).toBeNull()
  expect(container.querySelector('video.playing')).toBeNull()
  rerender(dialog('c'))
  await act(async () => fail())
  expect(screen.queryByText('乙加载失败')).toBeNull()
  expect(screen.getByText('读取中…')).toBeTruthy()
})

it('does not block or refresh the new clip when the previous restore finishes', async () => {
  let finish!: () => void
  vi.mocked(get).mockResolvedValueOnce(history('甲')).mockResolvedValueOnce(history('乙'))
  vi.mocked(post).mockReturnValueOnce(new Promise(resolve => { finish = () => resolve({ clip: { id: 'a' } }) }))
  const { rerender } = render(dialog('a'))
  fireEvent.click(await screen.findByText('设为当前'))
  rerender(dialog('b'))
  await screen.findByDisplayValue('乙')
  expect(screen.getByText('设为当前').hasAttribute('disabled')).toBe(false)
  await act(async () => finish())
  expect(onClipRestored).toHaveBeenCalledWith({ id: 'a' })
  expect(get).toHaveBeenCalledTimes(2)
  expect(screen.getByDisplayValue('乙')).toBeTruthy()
})

it('waits for the same clip restore to finish on reopen before reading its new history', async () => {
  let finish!: () => void
  vi.mocked(get).mockResolvedValueOnce(history('旧稿')).mockResolvedValueOnce(history('还原稿'))
  vi.mocked(post).mockReturnValueOnce(new Promise(resolve => { finish = () => resolve({ clip: { id: 'a' } }) }))
  const { rerender } = render(dialog('a'))
  fireEvent.click(await screen.findByText('设为当前'))
  rerender(dialog('a', false))
  rerender(dialog('a'))
  expect(get).toHaveBeenCalledTimes(1)
  await act(async () => finish())
  await screen.findByDisplayValue('还原稿')
  expect(get).toHaveBeenCalledTimes(2)
})
