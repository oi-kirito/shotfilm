// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { patch } from '../lib/api'
import { ToastProvider } from '../lib/store'
import type { Project } from '../lib/types'
import ComicSettingsModal from './ComicSettingsModal'

vi.mock('../lib/api', async (original) => ({
  ...await original<typeof import('../lib/api')>(),
  get: vi.fn(async () => ({ items: [], models: [] })),
  patch: vi.fn(),
}))

const project: Project = {
  id: 'a', config: { resolution: '720p' }, shot_tier: 10, type: 'comic_v3', prod_style: '3d',
  title: '示例', description: null, status: 'draft', comic_card: null, cover_url: null,
  created_at: null, updated_at: null,
}
HTMLElement.prototype.scrollIntoView = vi.fn()
const modal = (p: Project) => (
  <ToastProvider>
    <ComicSettingsModal project={p} open onClose={vi.fn()} />
  </ToastProvider>
)

function select(current: string, next: string) {
  fireEvent.click(screen.getByText(current))
  fireEvent.click(screen.getByRole('option', { name: next }))
}

afterEach(() => {
  cleanup()
  vi.mocked(patch).mockReset()
})

describe('ComicSettingsModal', () => {
  it('keeps a newer choice pending when the first save fails, then restores the saved value if both fail', async () => {
    let failFirst!: () => void
    let failSecond!: () => void
    vi.mocked(patch)
      .mockImplementationOnce(() => new Promise((_, reject) => { failFirst = () => reject(new Error('保存失败')) }))
      .mockImplementationOnce(() => new Promise((_, reject) => { failSecond = () => reject(new Error('保存失败')) }))
    render(modal(project))
    select('720P', '1080P')
    select('1080P', '480P')
    await act(async () => {})
    expect(patch).toHaveBeenCalledTimes(1)
    await act(async () => failFirst())
    expect(patch).toHaveBeenLastCalledWith('/projects/a', { config: { resolution: '480p' } })
    expect(screen.getByText('480P')).toBeTruthy()
    await act(async () => failSecond())
    expect(screen.getByText('720P')).toBeTruthy()
  })

  it('shows subsequent project updates after a shot tier save settles', async () => {
    const saved = { ...project, shot_tier: 15 }
    vi.mocked(patch).mockResolvedValueOnce({ project: saved })
    const { rerender } = render(modal(project))
    select('10 秒', '15 秒')
    await act(async () => {})
    expect(patch).toHaveBeenCalledWith('/projects/a', { shot_tier: 15 })
    rerender(modal(saved))
    expect(screen.getByText('15 秒')).toBeTruthy()
    rerender(modal(project))
    expect(screen.getByText('10 秒')).toBeTruthy()
  })
})
