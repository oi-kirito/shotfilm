// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Clip, Fragment, ProjectAsset } from '../lib/types'
import ClipShotsView from './ClipShotsView'

vi.mock('../lib/api', () => ({ thumbUrl: (url: string) => url }))

afterEach(() => { cleanup(); vi.resetAllMocks() })

const clip = { id: 'c1', shots: [] } as unknown as Clip
const fragment = (overrides: Partial<Fragment> = {}): Fragment => ({
  id: 'f1', body: '甲登场', character_asset_ids: [], duration_sec: 3, shot_no: null,
  ...overrides,
} as unknown as Fragment)
const character = (overrides: Partial<ProjectAsset> = {}): ProjectAsset => ({
  id: 'a', kind: 'character', name: '甲', image_url: '/a.png', ...overrides,
} as unknown as ProjectAsset)

describe('ClipShotsView 跨镜头角色参考（12-24）', () => {
  it('整段动作和环境声可原样编辑，输入法选词期间不触发保存或取消', async () => {
    const onEdit = vi.fn().mockResolvedValue(false)
    const shots = [{ visual_content: '站台', performance_flow: '拾起车票 → 起身', sound_environment: '远处汽笛' }]
    render(<ClipShotsView clip={{ ...clip, shots }} fragments={[fragment()]} assets={[]} onEdit={onEdit} />)
    expect(screen.getByText('远处汽笛')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '修改动作' }))
    const input = screen.getByRole('textbox', { name: '修改动作' }) as HTMLTextAreaElement
    expect(input.value).toBe('拾起车票 → 起身')
    fireEvent.change(input, { target: { value: '转身离开' } })
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true, ctrlKey: true })
    fireEvent.keyDown(input, { key: 'Escape', keyCode: 229 })
    expect(onEdit).not.toHaveBeenCalled()
    expect(input.isConnected).toBe(true)
    fireEvent.keyDown(input, { key: 's', metaKey: true })
    expect(onEdit).toHaveBeenCalledWith(0, 'performance_flow', '转身离开')
    await screen.findByRole('button', { name: '保存' })
    expect(input.dataset.shotPending).toBe('true')
  })

  it('只读时没有已选角色就不占一行', () => {
    render(<ClipShotsView clip={clip} fragments={[fragment()]} assets={[character()]} />)
    expect(screen.queryByText('角色参考')).toBeNull()
  })

  it('选角和只读预览都显示本段指定的形象，出片中保留预览但不能修改', () => {
    const actor = character({ looks: [{ id: 'coat', url: '/coat.png', label: '外套', at: null, source: 'upload' }] })
    const props = { clip: { ...clip, asset_looks: { a: { look: 'coat', url: '/coat.png' } } },
      fragments: [fragment({ character_asset_ids: ['a'] })], assets: [actor] }
    const { rerender } = render(<ClipShotsView {...props} onSetShotCharacters={vi.fn()} />)
    fireEvent.click(screen.getByText('+ 选角色'))
    expect(screen.getByRole('button', { name: '甲' }).getAttribute('data-preview-url')).toBe('/coat.png')
    rerender(<ClipShotsView {...props} />)
    expect(screen.queryByRole('button')).toBeNull()
    expect(screen.getByText('甲').closest('[data-preview-url]')?.getAttribute('data-preview-url')).toBe('/coat.png')
    expect(actor.image_url).toBe('/a.png')
  })

  it('显示已选中的角色，点 × 清空选择', () => {
    const onSet = vi.fn().mockResolvedValue(true)
    render(
      <ClipShotsView clip={clip} fragments={[fragment({ character_asset_ids: ['a'] })]}
        assets={[character()]} onSetShotCharacters={onSet} />,
    )
    expect(screen.getByText('甲')).toBeTruthy()
    fireEvent.click(screen.getByLabelText('取消「甲」的角色参考'))
    expect(onSet).toHaveBeenCalledWith('f1', [])
  })

  it('选过的角色资产被删除后显示「已删除的角色」，仍可一键清掉，不报错', () => {
    const onSet = vi.fn().mockResolvedValue(true)
    render(
      <ClipShotsView clip={clip} fragments={[fragment({ character_asset_ids: ['ghost'] })]}
        assets={[character()]} onSetShotCharacters={onSet} />,
    )
    expect(screen.getByText('已删除的角色')).toBeTruthy()
    fireEvent.click(screen.getByLabelText('移除这个失效的角色参考'))
    expect(onSet).toHaveBeenCalledWith('f1', [])
  })

  it('没有定妆图仍保留角色名，保存失败不显示为已选', async () => {
    const onSet = vi.fn().mockResolvedValue(false)
    render(<ClipShotsView clip={clip} fragments={[fragment({ character_asset_ids: ['a'] })]}
      assets={[character({ image_url: null }), character({ id: 'b', name: '乙' })]} onSetShotCharacters={onSet} />)
    expect(screen.getByText('甲 · 暂无定妆图')).toBeTruthy()
    fireEvent.click(screen.getByText('+ 选角色'))
    const choice = screen.getByRole('button', { name: '乙' })
    fireEvent.click(choice)
    expect((await screen.findByRole('alert')).textContent).toContain('未保存')
    expect(choice.getAttribute('aria-pressed')).toBe('false')
    fireEvent.pointerDown(document.body)
    expect(screen.queryByRole('group', { name: '本镜角色参考' })).toBeNull()
  })

  it('切换到另一条分镜不会带过去上一条的未提交内容或选角面板', () => {
    const renderShot = (id: string) => <ClipShotsView clip={{ ...clip, shots: [{ visual_content: id }] }}
      fragments={[fragment({ id })]} assets={[character()]} onEdit={vi.fn()} onSetShotCharacters={vi.fn()} />
    const { rerender } = render(renderShot('first'))
    fireEvent.click(screen.getByLabelText('修改画面'))
    fireEvent.click(screen.getByText('+ 选角色'))
    rerender(renderShot('next'))
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(screen.queryByRole('group', { name: '本镜角色参考' })).toBeNull()
    expect(screen.getByText('next')).toBeTruthy()
  })

  it('项目没有角色素材时提示补素材，不显示选角色按钮', () => {
    const onSet = vi.fn().mockResolvedValue(true)
    render(
      <ClipShotsView clip={clip} fragments={[fragment()]} assets={[]} onSetShotCharacters={onSet} />,
    )
    expect(screen.getByText('项目还没有角色素材，先去「素材设定」生成定妆图')).toBeTruthy()
    expect(screen.queryByText('+ 选角色')).toBeNull()
  })

  it('打开选角色弹层并勾选，追加到已选列表（支持一镜多角色）', () => {
    const onSet = vi.fn().mockResolvedValue(true)
    render(
      <ClipShotsView clip={clip} fragments={[fragment({ character_asset_ids: ['a'] })]}
        assets={[character(), character({ id: 'b', name: '乙', image_url: '/b.png' })]}
        onSetShotCharacters={onSet} />,
    )
    fireEvent.click(screen.getByText('+ 选角色'))
    fireEvent.click(screen.getByText('乙'))
    expect(onSet).toHaveBeenCalledWith('f1', ['a', 'b'])
  })
})
