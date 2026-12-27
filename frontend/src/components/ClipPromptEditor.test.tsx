// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ProjectAsset } from '../lib/types'
import ClipPromptEditor, { refsToNames, refsToVisibleText } from './ClipPromptEditor'

const asset = {
  id: 'asset-1',
  project_id: 'project-1',
  kind: 'character',
  name: '林一 角色图',
  description: null,
  status: 'ready',
  image_url: '/static/linyi.png',
  ref_urls: [],
  asset_id: null,
  episode_indexes: [1],
  prompt: null,
  sort_order: 0,
  audio_text: null,
  voice_key: null,
  voice_source: null,
  audio_status: 'pending',
  audio_url: null,
  audio_seconds: null,
  audio_asset_id: null,
  created_at: null,
} satisfies ProjectAsset

const token = `${asset.name}[creative-asset:${asset.id}]`

afterEach(cleanup)

describe('ClipPromptEditor', () => {
  it('keeps the Chinese preedit during a look refresh and applies the thumbnail after composition', () => {
    const onChange = vi.fn()
    const show = (image_url: string) => (
      <ClipPromptEditor value={`${token}回头`} onChange={onChange} assets={[{ ...asset, image_url }]} />
    )
    const { rerender } = render(show('/old.png'))
    const editor = screen.getByRole('textbox')
    editor.focus()
    fireEvent.compositionStart(editor)
    editor.lastChild!.textContent = '回头wei'
    fireEvent.input(editor)
    rerender(show('/new.png'))
    expect(editor.lastChild!.textContent).toBe('回头wei')
    expect(editor.querySelector('img')?.getAttribute('src')).toContain('old.png')
    expect(onChange).not.toHaveBeenCalled()
    editor.lastChild!.textContent = '回头微笑'
    window.getSelection()?.collapse(editor, editor.childNodes.length)
    fireEvent.compositionEnd(editor, { data: '微笑' })
    expect(editor.querySelector('img')?.getAttribute('src')).toContain('new.png')
    expect(onChange).toHaveBeenLastCalledWith(`${token}回头微笑`)
  })

  it('preserves selected text across a thumbnail refresh and replaces it with the chosen asset', () => {
    const onChange = vi.fn()
    const show = (image_url: string) => (
      <ClipPromptEditor value={`${token}看向原主角，停步。`} onChange={onChange} assets={[{ ...asset, image_url }]} />
    )
    const { rerender } = render(show('/old.png'))
    const editor = screen.getByRole('textbox')
    editor.focus()
    window.getSelection()!.setBaseAndExtent(editor.lastChild!, 2, editor.lastChild!, 5)
    rerender(show('/new.png'))
    expect(window.getSelection()?.toString()).toBe('原主角')
    fireEvent.click(screen.getByRole('button', { name: '插入图片引用' }))
    fireEvent.click(document.querySelector('.sf-atitem')!)
    expect(onChange).toHaveBeenLastCalledWith(`${token}看向${token}，停步。`)
  })

  it('does not erase the selected draft when pasting a clipboard without text', () => {
    const onChange = vi.fn()
    render(<ClipPromptEditor value="镜头缓慢推进" onChange={onChange} assets={[]} />)
    const editor = screen.getByRole('textbox')
    editor.focus()
    window.getSelection()!.selectAllChildren(editor)
    fireEvent.paste(editor, { clipboardData: { getData: () => '' } })
    expect(editor.textContent).toBe('镜头缓慢推进')
    expect(onChange).not.toHaveBeenCalled()
  })

  it('keeps the keyboard choice under a stationary pointer and reaches the end of an episode cast', () => {
    const frame = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(() => 0)
    try {
      const cast = Array.from({ length: 17 }, (_, i) => ({ ...asset, id: `role-${i}`, name: `角色${i + 1}` }))
      const onChange = vi.fn()
      render(<ClipPromptEditor value="" onChange={onChange} assets={cast} />)
      const editor = screen.getByRole('textbox')
      fireEvent.click(screen.getByRole('button', { name: '插入图片引用' }))
      fireEvent.mouseEnter(screen.getByText('角色2'))
      expect(document.querySelector('.sf-atitem.on')?.textContent).toBe('角色1')
      fireEvent.pointerMove(screen.getByText('角色3'))
      expect(screen.getByRole('option', { selected: true }).textContent).toBe('角色3')
      for (let i = 0; i < 3; i++) fireEvent.keyDown(editor, { key: 'ArrowUp' })
      const last = screen.getByRole('option', { selected: true })
      expect(last.textContent).toBe('角色17')
      expect(editor.getAttribute('aria-activedescendant')).toBe(last.id)
      fireEvent.keyDown(editor, { key: 'Enter' })
      expect(onChange).toHaveBeenLastCalledWith('角色17[creative-asset:role-16] ')
      expect(editor.hasAttribute('aria-activedescendant')).toBe(false)
    } finally {
      frame.mockRestore()
    }
  })

  it('keeps the highlighted asset when results reorder and falls back safely when it disappears', () => {
    const frame = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(() => 0)
    try {
      const onChange = vi.fn()
      const other = { ...asset, id: 'asset-2', name: '车站' }
      const show = (assets: ProjectAsset[]) => (
        <ClipPromptEditor value="镜头@" onChange={onChange} assets={assets} />
      )
      const { rerender } = render(show([asset, other]))
      const editor = screen.getByRole('textbox')
      editor.focus()
      window.getSelection()?.collapse(editor, editor.childNodes.length)
      fireEvent.click(editor)
      fireEvent.keyDown(editor, { key: 'ArrowDown' })
      expect(document.querySelector('.sf-atitem.on')?.textContent).toBe(other.name)
      rerender(show([other, asset]))
      expect(document.querySelector('.sf-atitem.on')?.textContent).toBe(other.name)
      rerender(show([asset]))
      expect(document.querySelector('.sf-atitem.on')?.textContent).toBe(asset.name)
      fireEvent.keyDown(editor, { key: 'Enter' })
      expect(onChange).toHaveBeenLastCalledWith(`镜头${token} `)
    } finally {
      frame.mockRestore()
    }
  })

  it('leaves Chinese candidate navigation and confirmation to the IME before selecting an @ reference', () => {
    const frame = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(() => 0)
    try {
      const onChange = vi.fn()
      const outerKey = vi.fn()
      render(
        <div onKeyDown={outerKey}>
          <ClipPromptEditor value="镜头中@" onChange={onChange} assets={[asset]} />
        </div>,
      )
      const editor = screen.getByRole('textbox', { name: '视频提示词' })
      editor.focus()
      window.getSelection()?.collapse(editor, editor.childNodes.length)
      fireEvent.click(editor)
      expect(document.querySelector('.sf-atitem')).toBeTruthy()
      fireEvent.compositionStart(editor)
      editor.textContent = '镜头中@lin'
      window.getSelection()?.collapse(editor, editor.childNodes.length)
      fireEvent.keyUp(editor, { key: 'n' })
      expect(document.querySelector('.sf-atitem')).toBeTruthy()
      for (const key of ['ArrowDown', 'ArrowUp', 'Escape', 'Enter']) {
        expect(fireEvent.keyDown(editor, { key })).toBe(true)
      }
      expect(outerKey).not.toHaveBeenCalled()
      expect(onChange).not.toHaveBeenCalled()
      editor.textContent = '镜头中@林'
      window.getSelection()?.collapse(editor, editor.childNodes.length)
      fireEvent.compositionEnd(editor, { data: '林' })
      expect(onChange).toHaveBeenLastCalledWith('镜头中@林')
      fireEvent.keyDown(editor, { key: 'Enter' })
      expect(onChange).toHaveBeenLastCalledWith(`镜头中${token} `)
    } finally {
      frame.mockRestore()
    }
  })

  it.each([{ isComposing: true }, { keyCode: 229 }])('does not insert a newline on an IME Enter marked by %o', (marker) => {
    const onChange = vi.fn()
    render(<ClipPromptEditor value="镜头推进" onChange={onChange} assets={[]} />)
    const editor = screen.getByRole('textbox', { name: '视频提示词' })
    expect(fireEvent.keyDown(editor, { key: 'Enter', ...marker })).toBe(true)
    expect(onChange).not.toHaveBeenCalled()
  })

  it('renders asset references as visible @mentions with thumbnails', () => {
    render(
      <ClipPromptEditor
        value={`镜头推进，${token}回头。`}
        onChange={() => {}}
        assets={[asset]}
      />,
    )

    const editor = screen.getByRole('textbox', { name: '视频提示词' })
    expect(editor.querySelector('.sf-prompt-inline-ref img')).not.toBeNull()
    expect(editor.textContent).toBe('镜头推进，@林一 角色图回头。')
    expect(editor.textContent).not.toContain('creative-asset')
  })

  it('matches official names and unique aliases without changing either prompt format', () => {
    const lin = { ...asset, name: '林老头', aliases: ['老林', '店主'] }
    const room = { ...asset, id: 'room', name: '林老头土屋堂屋', image_url: '/room.jpg' }
    const boy = { ...asset, id: 'boy', name: '林逸', aliases: ['店主', '林老头'], image_url: '/boy.jpg' }
    const assets = [lin, room, boy, { ...room, id: 'yard', name: '林老头家后院', image_url: null }]
    const value = 'Scene: @林老头土屋堂屋\nCharacters: @林逸, @老林, @林老头\n林逸[creative-asset:boy] @店主 @林老头家后院 @未知'
    const onChange = vi.fn()
    render(<ClipPromptEditor value={value} onChange={onChange} assets={assets} />)
    const editor = screen.getByRole('textbox')
    const refs = [...editor.querySelectorAll<HTMLElement>('.sf-prompt-inline-ref')]
    expect(refs.map(ref => ref.dataset.assetId)).toEqual(['room', 'boy', lin.id, lin.id, 'boy'])
    expect(refs.map(ref => ref.textContent)).toEqual(['@林老头土屋堂屋', '@林逸', '@老林', '@林老头', '@林逸'])
    expect(editor.querySelectorAll('img')).toHaveLength(5)
    expect(onChange).not.toHaveBeenCalled()
    editor.append('。')
    fireEvent.input(editor)
    expect(onChange).toHaveBeenLastCalledWith(value + '。')
    fireEvent.click(refs[2].querySelector('.sf-prompt-inline-ref-remove')!)
    expect(onChange).toHaveBeenLastCalledWith(value.replace('@老林', '') + '。')
  })

  it('refreshes named pictures as assets load and the selected look changes, without opening the picker', () => {
    const value = 'Scene: @堂屋'
    const onChange = vi.fn()
    const show = (assets: ProjectAsset[]) => <ClipPromptEditor value={value} onChange={onChange} assets={assets} />
    const { rerender } = render(show([]))
    const editor = screen.getByRole('textbox')
    rerender(show([asset]))
    expect(editor.querySelector('img')).toBeNull()
    rerender(show([{ ...asset, aliases: ['堂屋'] }]))
    expect(editor.querySelector('img')?.src).toContain('linyi.png')
    rerender(show([{ ...asset, name: '堂屋', image_url: '/night.jpg' }]))
    expect(editor.querySelector('img')?.src).toContain('night.jpg')
    editor.focus()
    window.getSelection()?.collapse(editor, editor.childNodes.length)
    fireEvent.keyUp(editor, { key: 'End' })
    expect(document.querySelector('.sf-atlist')).toBeNull()
    expect(onChange).not.toHaveBeenCalled()
  })

  it('shows pasted @names immediately and keeps the original text', () => {
    const onChange = vi.fn()
    render(<ClipPromptEditor value="" onChange={onChange} assets={[asset]} />)
    const editor = screen.getByRole('textbox')
    const text = `Characters: @${asset.name}, @${asset.name}`
    fireEvent.paste(editor, { clipboardData: { getData: () => text } })
    expect(editor.querySelectorAll('img')).toHaveLength(2)
    expect(onChange).toHaveBeenCalledWith(text)
  })

  it('falls back to the original image if a thumbnail fails', () => {
    const onChange = vi.fn()
    render(<ClipPromptEditor value={`@${asset.name}`} onChange={onChange} assets={[asset]} />)
    const image = screen.getByRole('textbox').querySelector('img')!
    fireEvent.error(image)
    expect(new URL(image.src).pathname).toBe(asset.image_url)
    expect(onChange).not.toHaveBeenCalled()
  })

  it('shows the existing thumbnail for every repeated asset mention', () => {
    render(
      <ClipPromptEditor
        value={`${token}回头。${token}坐下。`}
        onChange={() => {}}
        assets={[asset]}
      />,
    )

    const editor = screen.getByRole('textbox', { name: '视频提示词' })
    expect(editor.querySelectorAll('.sf-prompt-inline-ref')).toHaveLength(2)
    expect(editor.querySelectorAll('.sf-prompt-inline-ref img')).toHaveLength(2)
    expect(editor.textContent).toBe('@林一 角色图回头。@林一 角色图坐下。')
  })

  it('shows thumbnails for all generated assets without a display cap', () => {
    const assets = Array.from({ length: 6 }, (_, index) => ({
      ...asset,
      id: `asset-${index + 1}`,
      name: `角色${index + 1}`,
    }))
    const value = assets
      .map((item) => `${item.name}[creative-asset:${item.id}]`)
      .join('、')
    render(<ClipPromptEditor value={value} onChange={() => {}} assets={assets} />)

    const editor = screen.getByRole('textbox', { name: '视频提示词' })
    expect(editor.querySelectorAll('.sf-prompt-inline-ref')).toHaveLength(6)
    expect(editor.querySelectorAll('.sf-prompt-inline-ref img')).toHaveLength(6)
    expect(editor.textContent).toContain('@角色5、@角色6')
  })

  it('removes a reference without removing the surrounding prompt', () => {
    const onChange = vi.fn()
    render(
      <ClipPromptEditor
        value={`镜头推进，${token}回头。`}
        onChange={onChange}
        assets={[asset]}
      />,
    )

    const remove = screen
      .getByRole('textbox', { name: '视频提示词' })
      .querySelector('.sf-prompt-inline-ref-remove')
    expect(remove).not.toBeNull()
    fireEvent.click(remove!)
    expect(onChange).toHaveBeenLastCalledWith('镜头推进，回头。')
  })

  it('opens the original asset image from the inline reference', () => {
    render(
      <ClipPromptEditor
        value={`镜头推进，${token}回头。`}
        onChange={() => {}}
        assets={[asset]}
      />,
    )

    fireEvent.click(
      screen.getByRole('textbox', { name: '视频提示词' }).querySelector('.sf-prompt-inline-ref')!,
    )
    const dialog = screen.getByRole('dialog')
    expect(dialog).not.toBeNull()
    expect(screen.getByAltText(asset.name)).not.toBeNull()
    expect(dialog.querySelector('.sf-lightbox-image-preview')).not.toBeNull()
  })

  it('converts stored tokens to asset names for copying', () => {
    expect(refsToNames(`镜头推进，${token}回头。`, [asset])).toBe('镜头推进，@林一 角色图回头。')
    expect(refsToVisibleText(`镜头推进，${token}回头。`, [asset])).toBe('镜头推进，@林一 角色图回头。')
  })

  it('allows inserting an asset already referenced elsewhere in the prompt', () => {
    render(<ClipPromptEditor value={`${token}回头。`} onChange={() => {}} assets={[asset]} />)
    fireEvent.click(screen.getByRole('button', { name: '插入图片引用' }))
    expect(document.querySelector('.sf-atitem')?.textContent).toBe(asset.name)
  })

  it.each(['### 【分镜时间轴】@', '镜头中@'])('opens asset mentions directly after prompt text: %s', (text) => {
    const frame = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(() => 0)
    try {
      const onChange = vi.fn()
      render(<ClipPromptEditor value="" onChange={onChange} assets={[asset]} />)
      const editor = screen.getByRole('textbox', { name: '视频提示词' })
      editor.textContent = text
      editor.focus()
      const range = document.createRange()
      range.selectNodeContents(editor)
      range.collapse(false)
      window.getSelection()?.removeAllRanges()
      window.getSelection()?.addRange(range)
      fireEvent.input(editor)
      const option = document.querySelector('.sf-atitem')
      expect(option?.textContent).toBe(asset.name)
      fireEvent.click(option!)
      expect(onChange).toHaveBeenLastCalledWith(`${text.slice(0, -1)}${token} `)
    } finally {
      frame.mockRestore()
    }
  })
})
