// @vitest-environment jsdom
import type { ComponentProps } from 'react'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { PromptTextarea } from './ProjectCanvas'

afterEach(cleanup)

function setup() {
  const readAsset = vi.fn()
  const readProjectAsset = vi.fn(() => 'street')
  const editor = {
    pendingPrompts: new Set(),
    assets: [
      {
        get id() { readAsset(); return 'rain' },
        get type() { readAsset(); return 'image' },
        url: '/rain.jpg', title: '雨夜', created_at: '2026-01-01',
      },
      { id: 'duplicate', type: 'image', url: '/street.jpg', title: '重复街景' },
    ],
    projectAssets: [
      { get id() { return readProjectAsset() }, image_url: '/street.jpg', name: '街景', created_at: '2026-02-01' },
    ],
    projectAssetNodeIds: new Map(),
    referenceAssetsByNode: new Map(),
    referenceNodeAssetIdsByNode: new Map(),
    updateNode: vi.fn(),
  } as unknown as ComponentProps<typeof PromptTextarea>['editor']
  const onKeyDown = vi.fn()
  render(
    <div onKeyDown={onKeyDown}>
      <PromptTextarea id="shot" editor={editor} data={{ nodeType: 'prompt', prompt: '开场' }}
        ariaLabel="提示词" placeholder="" />
    </div>,
  )
  const input = screen.getByRole('textbox')
  const type = (value: string) => fireEvent.change(input, { target: { value } })
  return { input, type, readAsset, readProjectAsset, onKeyDown }
}

it('only builds the image list for @ and reuses the deduplicated, newest-first list while filtering', () => {
  const { type, readAsset, readProjectAsset } = setup()
  type('开场镜头')
  expect(readAsset).not.toHaveBeenCalled()
  expect(readProjectAsset).not.toHaveBeenCalled()
  type('开场镜头@')
  expect(screen.getAllByRole('option').map(item => item.textContent)).toEqual(['街景', '雨夜'])
  readProjectAsset.mockClear()
  type('开场镜头@雨')
  expect(screen.getAllByRole('option').map(item => item.textContent)).toEqual(['雨夜'])
  expect(readProjectAsset).not.toHaveBeenCalled()
})

it('keeps Escape inside the image picker until it closes, including during IME composition', () => {
  const { input, type, onKeyDown } = setup()
  input.focus()
  type('开场@')
  fireEvent.keyDown(input, { key: 'Escape', isComposing: true })
  fireEvent.keyDown(input, { key: 'Escape', keyCode: 229 })
  expect(screen.getByRole('listbox')).toBeTruthy()
  fireEvent.keyDown(input, { key: 'Escape' })
  expect(screen.queryByRole('listbox')).toBeNull()
  expect(onKeyDown).not.toHaveBeenCalled()
  expect(document.activeElement).toBe(input)
  fireEvent.keyDown(input, { key: 'Escape' })
  expect(onKeyDown).toHaveBeenCalledOnce()
})

it('shows clip images beside the original @names and saves plain text without adding layout references', () => {
  const scene = '林老头土屋堂屋'
  const prompt = `Scene: @${scene}\n@林老头走进@堂屋。@林老头背影 @老人 @未找到`
  const editor = {
    pendingPrompts: new Set(),
    projectId: 'film',
    assets: [],
    projectAssetNodeIds: new Map(),
    projectAssets: [
      { id: 'person', name: '林老头', image_url: '/person.jpg', aliases: ['老人'] },
      { id: 'scene', name: scene, image_url: '/room.jpg', aliases: ['堂屋'] },
      { id: 'back', name: '林老头背影', image_url: null, aliases: ['老人'] },
    ],
    referenceAssetsByNode: new Map([['shot', [
      { id: 'photo', type: 'image', title: '生成图 01', url: '/room.jpg' },
    ]]]),
    referenceNodeAssetIdsByNode: new Map(),
    updateNode: vi.fn(),
  } as unknown as ComponentProps<typeof PromptTextarea>['editor']
  render(<PromptTextarea id="shot" editor={editor} ariaLabel="视频提示词" placeholder=""
    data={{ nodeType: 'video_generation', workspace_id: 'clip', prompt }} referenceTray={false} />)
  const input = screen.getByRole('textbox')
  expect([...input.querySelectorAll('img')].map(image => new URL(image.src).pathname))
    .toEqual(['/room.jpg', '/person.jpg', '/room.jpg'])
  expect(input.textContent).toContain(`@${scene}`)
  expect(editor.updateNode).not.toHaveBeenCalled()
  input.append('。缓慢推近。')
  fireEvent.input(input)
  fireEvent.blur(input)
  expect(editor.updateNode).toHaveBeenCalledOnce()
  expect(editor.updateNode).toHaveBeenCalledWith('shot', expect.objectContaining({ prompt: prompt + '。缓慢推近。' }))
})

it('keeps project images picked in a workspace clip as named mentions when there are no prior links', () => {
  const editor = {
    pendingPrompts: new Set(),
    assets: [],
    projectAssets: [{ id: 'room', name: '堂屋', image_url: '/room.jpg' }],
    projectAssetNodeIds: new Map(),
    referenceAssetsByNode: new Map(),
    referenceNodeAssetIdsByNode: new Map(),
    updateNode: vi.fn(),
    connectAsset: vi.fn(),
  } as unknown as ComponentProps<typeof PromptTextarea>['editor']
  render(<PromptTextarea id="shot" editor={editor} ariaLabel="视频提示词" placeholder=""
    data={{ nodeType: 'video_generation', workspace_id: 'clip', workspace_source: 'clip', prompt: 'Scene: ' }} />)
  const input = screen.getByRole('textbox')
  input.textContent = 'Scene: @堂'
  fireEvent.input(input)
  fireEvent.click(screen.getByRole('option', { name: '堂屋' }))
  expect(editor.updateNode).toHaveBeenCalledOnce()
  expect(editor.updateNode).toHaveBeenCalledWith('shot', expect.objectContaining({ prompt: 'Scene: @堂屋' }))
  expect(input.querySelector('img')?.src).toContain('room.jpg')
  window.getSelection()?.removeAllRanges()
  input.append('，窗外下雨。')
  fireEvent.input(input)
  expect(screen.queryByRole('listbox')).toBeNull()
  fireEvent.blur(input)
  expect(editor.updateNode).toHaveBeenLastCalledWith('shot', expect.objectContaining({ prompt: 'Scene: @堂屋，窗外下雨。' }))
})
