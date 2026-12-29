// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { get } from '../lib/api'
import type { ProjectAsset } from '../lib/types'
import CanvasAssetPicker from './CanvasAssetPicker'

vi.mock('../lib/api', async (original) => ({ ...(await original<typeof import('../lib/api')>()), get: vi.fn() }))
afterEach(() => {
  cleanup()
  window.localStorage.removeItem('sf_canvas_library_scope')
})

function openPicker(secondSetting = false) {
  const actor = { id: 'lin', project_id: 'p', kind: 'character', name: '林逸', image_url: '/a.png', asset_id: 'a',
    aliases: ['小林'], description: '白色背心', prompt: '日光侧照 Warm Light' }
  const settings = secondSetting ? [actor, { ...actor, id: 'boy', name: '少年林逸' }] : [actor]
  const image = { id: 'a', type: 'image', url: '/a.png', title: '人物原图', project_id: 'p' }
  const audio = { id: 'b', type: 'audio', url: '/b.mp3', title: '车厢声', project_id: 'p' }
  vi.mocked(get).mockImplementation(async (path, params) => ({
    items: path === '/assets' ? [params?.type === 'audio' ? audio : image] : [],
  }))
  const confirm = vi.fn()
  render(<CanvasAssetPicker projectId="p" projectTitle="项目" projectAssets={settings as ProjectAsset[]}
    onCanvasAssetIds={new Set()} onClose={vi.fn()} onConfirm={confirm} onOpenSettings={vi.fn()} onImport={vi.fn()} />)
  return confirm
}

it('shares selection across the library and a unique setting while preserving the original pick', async () => {
  const confirm = openPicker()
  fireEvent.click(await screen.findByRole('option', { name: /人物原图/ }))
  fireEvent.click(screen.getByRole('tab', { name: /角色/ }))
  const actor = screen.getByRole('option', { name: /林逸/ })
  expect(actor.getAttribute('aria-selected')).toBe('true')
  fireEvent.click(actor)
  expect(screen.getByRole('button', { name: '添加' }).hasAttribute('disabled')).toBe(true)
  fireEvent.click(actor)
  fireEvent.click(screen.getByRole('tab', { name: '图片' }))
  expect((await screen.findByRole('option', { name: /人物原图/ })).getAttribute('aria-selected')).toBe('true')
  fireEvent.click(screen.getByRole('button', { name: '添加 1 个' }))
  expect(confirm).toHaveBeenCalledWith([expect.objectContaining({ projectAssetId: 'lin', assetId: 'a', name: '林逸' })])
})

it('keeps different settings with a shared source image independently selectable', async () => {
  const confirm = openPicker(true)
  fireEvent.click(screen.getByRole('tab', { name: /角色/ }))
  for (const option of screen.getAllByRole('option')) fireEvent.click(option)
  fireEvent.click(screen.getByRole('tab', { name: '图片' }))
  expect((await screen.findByRole('option')).getAttribute('aria-selected')).toBe('false')
  fireEvent.click(screen.getByRole('button', { name: '添加 2 个' }))
  expect(confirm).toHaveBeenCalledWith([
    expect.objectContaining({ projectAssetId: 'lin' }), expect.objectContaining({ projectAssetId: 'boy' }),
  ])
})

it('finds a setting by its prompt, alias or description without querying the remote library', async () => {
  openPicker()
  await screen.findByRole('option', { name: /人物原图/ })
  fireEvent.click(screen.getByRole('tab', { name: /角色/ }))
  const input = screen.getByRole('searchbox', { name: '搜索素材' })
  vi.mocked(get).mockClear()
  for (const value of ['warm light', '小林', '白色背心']) {
    fireEvent.change(input, { target: { value } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(screen.getByRole('option', { name: /林逸/ })).toBeTruthy()
  }
  expect(get).not.toHaveBeenCalled()
})

it('clears an unmatched local search without losing the category, selection or keyboard focus', async () => {
  openPicker()
  await screen.findByRole('option', { name: /人物原图/ })
  const category = screen.getByRole('tab', { name: /角色/ })
  fireEvent.click(category)
  fireEvent.click(screen.getByRole('option', { name: /林逸/ }))
  const input = screen.getByRole('searchbox', { name: '搜索素材' })
  fireEvent.change(input, { target: { value: '无关人物' } })
  expect(screen.queryByRole('option')).toBeNull()
  expect(screen.queryByText('去素材设定')).toBeNull()
  const reset = screen.getByRole('button', { name: '清除关键词' })
  reset.focus()
  fireEvent.click(reset)
  expect(document.activeElement).toBe(input)
  expect(category.getAttribute('aria-selected')).toBe('true')
  expect(screen.getByRole('option', { name: /林逸/ }).getAttribute('aria-selected')).toBe('true')
})

it('removes hidden picks in order and keeps keyboard focus on the next selection', async () => {
  const confirm = openPicker()
  fireEvent.click(await screen.findByRole('option', { name: /人物原图/ }))
  fireEvent.click(screen.getByRole('tab', { name: '音频' }))
  fireEvent.click(await screen.findByRole('option', { name: /车厢声/ }))
  const [image, audio] = screen.getAllByRole('button', { name: /取消选择/ })
  expect(image.getAttribute('aria-label')).toContain('人物原图')
  expect(audio.getAttribute('aria-label')).toContain('车厢声')
  image.focus()
  fireEvent.click(image)
  expect(document.activeElement).toBe(audio)
  fireEvent.click(screen.getByRole('button', { name: '添加 1 个' }))
  expect(confirm).toHaveBeenCalledWith([expect.objectContaining({ assetId: 'b' })])
})

it('advances past overlapping pages and stops on an empty page with a stale total', async () => {
  const asset = { id: 'same', type: 'image', url: '/image.jpg' }
  vi.mocked(get).mockImplementation(async (path, params) => {
    if (path !== '/assets') return { items: [] }
    return { total: 3, items: Number(params?.offset) < 2 ? [asset] : [] }
  })
  render(<CanvasAssetPicker projectId="p" projectTitle="项目" projectAssets={[]} onCanvasAssetIds={new Set()}
    onClose={vi.fn()} onConfirm={vi.fn()} onOpenSettings={vi.fn()} onImport={vi.fn()} />)
  fireEvent.click(await screen.findByRole('button', { name: /还有 2 个/ }))
  fireEvent.click(await screen.findByRole('button', { name: /还有 1 个/ }))
  await act(async () => {})
  expect(screen.getAllByRole('option')).toHaveLength(1)
  expect(screen.queryByRole('button', { name: /加载更多/ })).toBeNull()
})

it('cancels pending search during IME composition and returns focus after clearing', async () => {
  vi.useFakeTimers()
  try {
    vi.mocked(get).mockReset().mockResolvedValue({ items: [] })
    render(<CanvasAssetPicker projectId="p" projectTitle="项目" projectAssets={[]} onCanvasAssetIds={new Set()}
      onClose={vi.fn()} onConfirm={vi.fn()} onOpenSettings={vi.fn()} onImport={vi.fn()} />)
    const input = screen.getByRole('searchbox', { name: '搜索素材' })
    fireEvent.change(input, { target: { value: 'A' } })
    fireEvent.compositionStart(input)
    await act(async () => vi.advanceTimersByTimeAsync(300))
    const queries = () => vi.mocked(get).mock.calls.filter(([path]) => path === '/assets').map(([, params]) => params?.q)
    expect(queries()).toEqual([undefined])
    fireEvent.change(input, { target: { value: 'A角色' } })
    fireEvent.compositionEnd(input)
    await act(async () => vi.advanceTimersByTimeAsync(300))
    expect(queries()).toEqual([undefined, 'A角色'])
    const clear = screen.getByRole('button', { name: '清空搜索' })
    clear.focus()
    fireEvent.click(clear)
    expect(document.activeElement).toBe(input)
  } finally {
    vi.useRealTimers()
  }
})

it('allows paging past unusable assets and ignores an old page error after switching categories', async () => {
  let rejectPage!: (error: Error) => void
  const pending = new Promise((_, reject) => { rejectPage = reject })
  vi.mocked(get).mockImplementation(async (path, params) => {
    if (path !== '/assets') return { items: [] }
    if (params?.offset) return pending
    return { total: 2, items: [{ id: 'missing', type: 'image', url: '' }] }
  })
  render(<CanvasAssetPicker projectId="p" projectTitle="项目" projectAssets={[]} onCanvasAssetIds={new Set()}
    onClose={vi.fn()} onConfirm={vi.fn()} onOpenSettings={vi.fn()} onImport={vi.fn()} />)
  fireEvent.click(await screen.findByRole('button', { name: /加载更多/ }))
  fireEvent.click(screen.getByRole('tab', { name: '角色' }))
  await act(async () => rejectPage(new Error('分页失败')))
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.getByText('素材设定里还没有带图的角色')).toBeTruthy()
})
