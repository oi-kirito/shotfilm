// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import CanvasNodeMenu from './CanvasNodeMenu'

afterEach(cleanup)

const items = [
  { type: 'prompt' as const, label: '提示词', searchTerms: 'text prompt', icon: null },
  { type: 'image_generation' as const, label: '图像生成', searchTerms: '图片 image', icon: null },
  { type: 'video_generation' as const, label: '视频生成', searchTerms: 'video', icon: null },
]

function setup(withImport = false) {
  const onSelect = vi.fn()
  const onClose = vi.fn()
  const onImport = withImport ? vi.fn() : undefined
  render(<CanvasNodeMenu x={10} y={10} items={items} onSelect={onSelect}
    onClose={onClose} onImport={onImport} />)
  return { onSelect, onClose, onImport }
}

describe('canvas node menu', () => {
  it('prioritizes a name match over incidental words in another node description', () => {
    const script = vi.fn()
    render(<CanvasNodeMenu x={10} y={10} items={items} onSelect={vi.fn()} onClose={vi.fn()}
      extras={[
        { key: 'workshop', label: '剧本工坊', group: 'film', icon: null, desc: '素材和分镜生成后自动连到这个工坊', onSelect: vi.fn() },
        { key: 'script', label: '剧本分镜', group: 'film', icon: null, onSelect: script },
      ]} />)
    const input = screen.getByRole('combobox')
    fireEvent.change(input, { target: { value: '分镜' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(script).toHaveBeenCalledOnce()
  })

  it('matches a node by multiple words, including its badge and description', () => {
    const script = vi.fn()
    render(<CanvasNodeMenu x={10} y={10} items={items} onSelect={vi.fn()} onClose={vi.fn()}
      extras={[{ key: 'script', label: '剧本分镜', badge: 'AI', group: 'film', icon: null,
        desc: '让 AI 写剧本并拆成分镜节点', onSelect: script }]} />)
    const input = screen.getByRole('combobox')
    fireEvent.change(input, { target: { value: ' 剧本   ai 拆成 ' } })
    expect(screen.getAllByRole('option').map((option) => option.getAttribute('aria-label'))).toEqual(['剧本分镜'])
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(script).toHaveBeenCalledOnce()
  })

  it('resets the old submenu selection when the search is cleared', () => {
    const onSelect = vi.fn()
    const workshop = vi.fn()
    render(<CanvasNodeMenu x={10} y={10} items={items} onSelect={onSelect} onClose={vi.fn()}
      extras={[{ key: 'workshop', label: '剧本工坊', group: 'film', icon: null, onSelect: workshop }]} />)
    const input = screen.getByRole('combobox')
    fireEvent.click(screen.getByRole('option', { name: '影视创作' }))
    fireEvent.change(input, { target: { value: '视频' } })
    fireEvent.change(input, { target: { value: '' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(workshop).not.toHaveBeenCalled()
    expect(onSelect).toHaveBeenCalledWith('prompt')
  })

  it('opens groups in place when neither side of the menu fits another column', () => {
    const parent = document.createElement('div')
    Object.defineProperties(parent, { clientWidth: { value: 360 }, clientHeight: { value: 520 } })
    const offsetParent = vi.spyOn(HTMLElement.prototype, 'offsetParent', 'get').mockReturnValue(parent)
    const width = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(218)
    try {
      const workshop = vi.fn()
      const onClose = vi.fn()
      render(<CanvasNodeMenu x={315} y={20} items={items} onSelect={vi.fn()} onClose={onClose}
        extras={[{ key: 'workshop', label: '剧本工坊', group: 'film', icon: null, onSelect: workshop }]} />)
      const input = screen.getByRole('combobox')
      fireEvent.click(screen.getByRole('option', { name: '影视创作' }))
      expect(screen.getByRole('option', { name: '剧本工坊' }).closest('.sh-add-sub')).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: '返回节点菜单' }))
      expect(document.activeElement).toBe(input)
      expect(screen.getByRole('option', { name: '影视创作' }).getAttribute('aria-selected')).toBe('true')
      expect(onClose).not.toHaveBeenCalled()
      fireEvent.keyDown(input, { key: 'ArrowRight' })
      fireEvent.keyDown(input, { key: 'Enter' })
      expect(workshop).toHaveBeenCalledOnce()
    } finally {
      offsetParent.mockRestore()
      width.mockRestore()
    }
  })

  it('focuses search, matches aliases and creates the matching node with Enter', () => {
    const { onSelect } = setup()
    const input = screen.getByRole('combobox', { name: '搜索节点类型' })
    expect(document.activeElement).toBe(input)
    fireEvent.change(input, { target: { value: ' 图片 ' } })
    expect(screen.getAllByRole('option')).toHaveLength(1)
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onSelect).toHaveBeenCalledExactlyOnceWith('image_generation')
  })

  it('wraps keyboard navigation and resets selection when search changes', () => {
    const { onSelect } = setup()
    const input = screen.getByRole('combobox')
    fireEvent.keyDown(input, { key: 'ArrowUp' })
    expect(screen.getByRole('option', { name: '视频生成' }).getAttribute('aria-selected')).toBe('true')
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    expect(screen.getByRole('option', { name: '提示词' }).getAttribute('aria-selected')).toBe('true')
    fireEvent.change(input, { target: { value: 'VIDEO' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onSelect).toHaveBeenCalledExactlyOnceWith('video_generation')
  })

  it('does not create a node on an IME confirmation or on an empty search result', () => {
    const { onSelect } = setup()
    const input = screen.getByRole('combobox')
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true })
    expect(onSelect).not.toHaveBeenCalled()
    fireEvent.change(input, { target: { value: 'not-a-node' } })
    expect(screen.getByRole('status').textContent).toBe('没有匹配的节点')
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('closes with Escape or an outside pointer and keeps inside interactions open', () => {
    const { onClose } = setup()
    fireEvent.pointerDown(screen.getByRole('combobox'))
    expect(onClose).not.toHaveBeenCalled()
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Escape' })
    expect(onClose).toHaveBeenCalledOnce()
    fireEvent.pointerDown(document.body)
    expect(onClose).toHaveBeenCalledTimes(2)
  })

  it('only offers importing when provided and does not confuse it with video search', () => {
    const { onImport, onSelect } = setup(true)
    fireEvent.change(screen.getByRole('combobox'), { target: { value: '上传文件' } })
    fireEvent.click(screen.getByRole('option', { name: '导入本地素材' }))
    expect(onImport).toHaveBeenCalledOnce()
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'video' } })
    expect(screen.queryByRole('option', { name: '导入本地素材' })).toBeNull()
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Enter' })
    expect(onSelect).toHaveBeenCalledExactlyOnceWith('video_generation')
  })

  it.each(['mouse', 'touch'])('opens a group on the first %s click after pointer entry', (pointerType) => {
    const onSelect = vi.fn()
    render(<CanvasNodeMenu x={10} y={10} items={items} onSelect={vi.fn()} onClose={vi.fn()}
      extras={[{ key: 'workshop', label: '剧本工坊', group: 'film', icon: null, onSelect }]} />)
    const group = screen.getByRole('option', { name: '影视创作' })
    fireEvent.pointerEnter(group, { pointerType })
    fireEvent.click(group)
    fireEvent.click(screen.getByRole('option', { name: '剧本工坊' }))
    expect(onSelect).toHaveBeenCalledOnce()
  })

  it('blocks duplicate creation while a request is pending and permits retry afterwards', async () => {
    let release!: () => void
    const pending = new Promise<void>((resolve) => { release = resolve })
    const onSelect = vi.fn(() => pending)
    render(<CanvasNodeMenu x={10} y={10} items={items} onSelect={onSelect} onClose={vi.fn()} />)
    const input = screen.getByRole('combobox')
    fireEvent.keyDown(input, { key: 'Enter' })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(onSelect).toHaveBeenCalledOnce()
    expect(screen.getByRole('listbox').getAttribute('aria-busy')).toBe('true')
    expect((screen.getAllByRole('option')[0] as HTMLButtonElement).disabled).toBe(true)
    await act(async () => { release(); await pending })
    expect(screen.getByRole('listbox').getAttribute('aria-busy')).toBe('false')
    expect((screen.getAllByRole('option')[0] as HTMLButtonElement).disabled).toBe(false)
  })
})
