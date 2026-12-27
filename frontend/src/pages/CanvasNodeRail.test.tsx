// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { CanvasNodeRail, type FlowNode } from './ProjectCanvas'

afterEach(cleanup)

function node(id: string, nodeType: FlowNode['data']['nodeType'], members?: string[]): FlowNode {
  return { id, type: 'canvasNode', position: { x: 0, y: 0 }, data: { label: id, nodeType, group_member_ids: members } }
}

function setup() {
  const nodes = [
    node('剪辑', 'group', ['视频甲', '图片', '图片', '剪辑', '镜头', '已删除']),
    node('镜头', 'group', ['剪辑', '图片', '视频乙']),
    node('空组', 'group', ['图片', '不存在']),
    node('文本', 'prompt'),
    node('图片', 'image_generation'),
    node('视频甲', 'video_generation'),
    node('视频乙', 'video_generation'),
  ]
  const props = {
    nodes, selectedNodeIds: ['图片'], query: '', filter: 'all' as const, onQuery: vi.fn(), onFilter: vi.fn(),
    onSelect: vi.fn(), onCollapse: vi.fn(), onSelectionChange: vi.fn(),
  }
  const view = render(<CanvasNodeRail {...props} />)
  const labels = () => Array.from(view.container.querySelectorAll('.sf-canvas-rail-item b'), (item) => item.textContent)
  return { ...view, props, labels }
}

it('finds starred nodes in a collapsed group, respects search and keeps stars local to this project', () => {
  const { props, labels, rerender } = setup()
  const key = 'test-rail-stars'
  localStorage.setItem(key, 'bad value')
  rerender(<CanvasNodeRail key={key} {...props} starKey={key} />)
  fireEvent.click(screen.getByTitle('给「视频甲」添加星标'))
  fireEvent.click(screen.getByTitle('给「文本」添加星标'))
  expect(props.onSelect).not.toHaveBeenCalled()
  expect(JSON.parse(localStorage.getItem(key)!)).toEqual(['视频甲', '文本'])
  fireEvent.click(screen.getByRole('button', { name: '收起分组 剪辑' }))
  fireEvent.click(screen.getByRole('button', { name: '只看星标 2' }))
  expect(labels().sort()).toEqual(['文本', '视频甲'])
  rerender(<CanvasNodeRail key={key} {...props} starKey={key} query="视频" />)
  expect(labels()).toEqual(['视频甲'])
  fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' })
  expect(props.onSelect).toHaveBeenCalledWith('视频甲')
  rerender(<CanvasNodeRail key="elsewhere" {...props} starKey="other-project" />)
  expect(screen.queryByTitle('取消「视频甲」的星标')).toBeNull()
  rerender(<CanvasNodeRail key={key} {...props} starKey={key} />)
  fireEvent.click(screen.getByRole('button', { name: '只看星标 2' }))
  fireEvent.click(screen.getByTitle('取消「视频甲」的星标'))
  fireEvent.click(screen.getByTitle('取消「文本」的星标'))
  expect(labels()).toHaveLength(7)
  expect(localStorage.getItem(key)).toBeNull()
})

it('orders each member under its first valid group and keeps groups and loose nodes selectable', () => {
  const { props, labels } = setup()
  expect(labels()).toEqual(['剪辑', '视频甲', '图片', '镜头', '视频乙', '空组', '文本'])
  fireEvent.click(screen.getByRole('button', { name: '收起分组 剪辑' }))
  expect(props.onSelect).not.toHaveBeenCalled()
  expect(labels()).toEqual(['剪辑', '镜头', '视频乙', '空组', '文本'])
  fireEvent.click(screen.getByText('剪辑'))
  expect(props.onSelect).toHaveBeenLastCalledWith('剪辑')
  fireEvent.click(screen.getByText('空组'))
  expect(props.onSelect).toHaveBeenLastCalledWith('空组')
  fireEvent.click(screen.getByRole('button', { name: '展开分组 剪辑' }))
  fireEvent.click(screen.getByText('图片'))
  expect(props.onSelect).toHaveBeenLastCalledWith('图片')
})

it('searches collapsed members and filters across groups without losing collapse or multi-selection', () => {
  const { props, labels, rerender } = setup()
  fireEvent.click(screen.getByText('多选'))
  fireEvent.click(screen.getByRole('button', { name: '收起分组 剪辑' }))
  expect(props.onSelectionChange).not.toHaveBeenCalled()
  rerender(<CanvasNodeRail {...props} query="视频甲" />)
  expect(labels()).toEqual(['视频甲'])
  fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' })
  expect(props.onSelectionChange).toHaveBeenCalledWith(['图片', '视频甲'])
  rerender(<CanvasNodeRail {...props} filter="video" />)
  expect(labels()).toEqual(['视频甲', '视频乙'])
  rerender(<CanvasNodeRail {...props} />)
  expect(screen.getByRole('button', { name: '展开分组 剪辑' }).getAttribute('aria-expanded')).toBe('false')
  expect(labels()).not.toContain('视频甲')
  fireEvent.keyDown(screen.getByRole('textbox'), { key: 'ArrowDown' })
  expect(document.activeElement).toBe(screen.getByText('剪辑').closest('button'))
  fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' })
  expect(document.activeElement).toBe(screen.getByText('镜头').closest('button'))
})

it('jumps to failed nodes and cycles active nodes across folded groups without clearing search', () => {
  const { props, rerender, labels } = setup()
  expect(screen.getByText('和工作台同步')).toBeTruthy()
  const nodes = props.nodes.map(item => {
    if (item.id === '图片') return { ...item, data: { ...item.data, run_state: { status: 'failed' } } }
    if (item.id === '视频甲') return { ...item, data: { ...item.data, status: 'running' } }
    if (item.id === '视频乙') return { ...item, data: { ...item.data, status: 'queued' } }
    return item
  })
  fireEvent.click(screen.getByRole('button', { name: '收起分组 剪辑' }))
  rerender(<CanvasNodeRail {...props} nodes={nodes} />)
  expect(labels()).not.toContain('图片')
  fireEvent.click(screen.getByRole('button', { name: /1 项失败/ }))
  expect(props.onSelect).toHaveBeenLastCalledWith('图片')
  const active = screen.getByRole('button', { name: /2 项生成中/ })
  fireEvent.click(active)
  expect(props.onSelect).toHaveBeenLastCalledWith('视频甲')
  rerender(<CanvasNodeRail {...props} nodes={nodes} selectedNodeIds={['视频甲']} query="文本" />)
  fireEvent.click(active)
  expect(props.onSelect).toHaveBeenLastCalledWith('视频乙')
  rerender(<CanvasNodeRail {...props} nodes={nodes} selectedNodeIds={['视频乙']} query="文本" />)
  fireEvent.click(active)
  expect(props.onSelect).toHaveBeenLastCalledWith('视频甲')
  expect(props.onQuery).not.toHaveBeenCalled()
  expect(screen.getByText('1 / 7 个节点')).toBeTruthy()
  fireEvent.click(screen.getByText('多选'))
  expect(screen.queryByRole('button', { name: /生成中|失败/ })).toBeNull()
  expect(screen.getByText('清空选择')).toBeTruthy()
})

it('shows each direct connection once and searches by its frame role', () => {
  const { props, labels, rerender } = setup()
  const upstream = { id: '文本', edgeId: '文本连线', label: '文本', type: 'prompt' as const }
  const connections = {
    upstream: [upstream, upstream, { ...upstream, id: '已删除' }],
    downstream: [{ id: '视频乙', edgeId: '尾帧连线', label: '视频乙', type: 'video_generation' as const, role: 'tail_frame' }],
  }
  rerender(<CanvasNodeRail {...props} filter="related" connections={connections} />)
  expect(labels()).toEqual(['文本', '视频乙'])
  rerender(<CanvasNodeRail {...props} filter="related" connections={connections} query="尾帧" />)
  expect(labels()).toEqual(['视频乙'])
  fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' })
  expect(props.onSelect).toHaveBeenCalledWith('视频乙')
  fireEvent.click(screen.getByText('多选'))
  expect(props.onFilter).toHaveBeenCalledWith('all')
  expect(screen.getByRole('tab', { name: '关联' }).hasAttribute('disabled')).toBe(true)
})

it('explains how to use connections when there is no selection or no linked node', () => {
  const { props, rerender } = setup()
  rerender(<CanvasNodeRail {...props} filter="related" selectedNodeIds={[]} />)
  expect(screen.getByText('请在画布上选中一个节点')).toBeTruthy()
  rerender(<CanvasNodeRail {...props} filter="related" />)
  expect(screen.getByText('当前节点还没有连线')).toBeTruthy()
  fireEvent.click(screen.getByTitle('定位当前节点'))
  expect(props.onSelect).toHaveBeenCalledWith('图片')
})
