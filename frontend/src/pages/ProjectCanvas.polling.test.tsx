// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { afterEach, expect, it, vi } from 'vitest'
import { ApiError, api, get, post, put } from '../lib/api'
import { AskProvider, AuthProvider, ToastProvider } from '../lib/store'
import ProjectCanvas, { type FlowNode } from './ProjectCanvas'

vi.mock('../lib/api', async original => ({
  ...(await original<typeof import('../lib/api')>()), api: vi.fn(async () => ({})), get: vi.fn(), put: vi.fn(), post: vi.fn(),
}))
vi.mock('../components/BeefCanvas', async original => ({
  ...(await original<typeof import('../components/BeefCanvas')>()),
  BeefCanvas: ({ nodes, onNodeMove, renderNode }: {
    nodes: FlowNode[]
    onNodeMove: (id: string, position: FlowNode['position']) => void
    renderNode: (node: FlowNode, dragging: boolean, interacting: boolean) => React.ReactNode
  }) => (
    <>
      <button data-testid="video" data-url={nodes[0]?.data.outputUrl} data-ratio={nodes[0]?.data.params?.ratio}
        data-x={nodes[0]?.position.x} onClick={() => onNodeMove(nodes[0].id, { x: 500, y: 100 })}>{nodes[0]?.data.status}</button>
      {nodes[0] && renderNode(nodes[0], false, false)}
    </>
  ),
}))

afterEach(() => {
  cleanup()
  localStorage.clear()
  sessionStorage.clear()
  vi.unstubAllGlobals()
  vi.resetAllMocks()
})

async function renderCanvas() {
  localStorage.setItem('sf_canvas_guide_done', '1')
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
  await act(async () => {
    render(<MemoryRouter initialEntries={['/projects/p/canvas']}>
      <AuthProvider><ToastProvider><AskProvider><Routes>
        <Route path="/projects/:id/canvas" element={<ProjectCanvas />} />
      </Routes></AskProvider></ToastProvider></AuthProvider>
    </MemoryRouter>)
  })
}

it.each([
  { source: 'run', ratio: '9:16', expected: '9:16' },
  { source: 'comfyui', ratio: '4:3', expected: '4:3' },
  { source: 'workspace', ratio: '1:1', expected: '1:1' },
  { source: 'run', ratio: undefined, expected: '16:9' },
  { source: 'workspace', ratio: undefined, expected: '16:9' },
  { source: 'empty', ratio: undefined, expected: null },
])('restores video ratio $ratio for $source without overwriting the next generation settings', async ({ source, ratio, expected }) => {
  const media = source === 'run' || source === 'comfyui' ? { run_state: { asset_ids: ['old'] } }
    : source === 'workspace' ? { workspace_id: 'clip', video_url: '/old.mp4' } : {}
  const node = { id: 'v', type: source === 'comfyui' ? 'comfyui' : 'video_generation', data: { params: { ratio }, ...media } }
  vi.mocked(get).mockImplementation(async path => {
    if (path === '/projects/p') return { project: { id: 'p', title: '短片' } }
    if (path === '/projects/p/canvas') return { canvas: { graph_saved: true, nodes: [node], edges: [], revision: 1 } }
    if (path === '/assets') return { items: [{ id: 'old', type: 'video', url: source === 'empty' ? null : '/old.mp4', width: 1920, height: 1080 }] }
    return { items: [] }
  })
  await renderCanvas()
  expect(screen.getByTestId('video').getAttribute('data-ratio')).toBe(expected)
  expect(screen.getByTestId('video').getAttribute('data-url')).toBe(source === 'empty' ? null : '/old.mp4')
})

it.each(['newer revision', 'local movement'])('ignores a late peer refresh after %s', async change => {
  let channel!: EventTarget
  vi.stubGlobal('BroadcastChannel', class extends EventTarget {
    constructor() { super(); channel = this }
    postMessage() {}
    close() {}
  })
  const peerSaved = (revision: number) => channel.dispatchEvent(new MessageEvent('message', {
    data: { canvasId: 'p', type: 'saved', from: 'peer', revision },
  }))
  let requests = 0
  let finish!: () => void
  vi.mocked(get).mockImplementation(async path => {
    if (path === '/projects/p') return { project: { id: 'p', title: '短片' } }
    if (path !== '/projects/p/canvas') return { items: [] }
    const revision = ++requests
    const node = { id: 'v', type: 'video_generation', position: { x: revision * 100, y: 100 }, data: {} }
    if (revision === 2) await new Promise<void>(resolve => { finish = resolve })
    return { canvas: { graph_saved: true, nodes: [node], edges: [], revision } }
  })
  await renderCanvas()
  const card = screen.getByTestId('video')
  await act(async () => { peerSaved(2) })
  expect(requests).toBe(2)
  if (change === 'newer revision') await act(async () => { peerSaved(3) })
  else fireEvent.click(card)
  const expectedX = change === 'newer revision' ? '300' : '500'
  expect(card.dataset.x).toBe(expectedX)
  await act(async () => finish())
  expect(card.dataset.x).toBe(expectedX)
})

it('keeps showing progress after stopping a node fails and allows a second stop', async () => {
  let progress = 10
  vi.mocked(get).mockImplementation(async path => {
    if (path === '/projects/p') return { project: { id: 'p', title: '短片' } }
    if (path === '/projects/p/canvas') {
      const node = { id: 'v', type: 'video_generation', data: { run_state: { run_id: 'r', status: 'running' } } }
      return { canvas: { graph_saved: true, nodes: [node], edges: [], revision: 1 } }
    }
    if (path === '/projects/p/canvas/runs/r') {
      const video = { node_id: 'v', node_type: 'video_generation', status: 'running', result: { progress } }
      return { run: { id: 'r', status: 'running', nodes: [video] } }
    }
    return { items: [] }
  })
  vi.mocked(post)
    .mockRejectedValueOnce(new ApiError(500, '停止请求未成功'))
    .mockResolvedValueOnce({ run: { id: 'r', status: 'canceled', nodes: [{ node_id: 'v', status: 'canceled' }] } })
  await renderCanvas()
  const stop = screen.getByRole('button', { name: '停止生成' })
  expect(screen.getByText('10%')).toBeTruthy()
  await act(async () => { fireEvent.click(stop) })
  expect(post).toHaveBeenCalledWith('/projects/p/canvas/runs/r/cancel')
  expect(screen.getByText('停止请求未成功')).toBeTruthy()
  progress = 60
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  expect(screen.getByText('60%')).toBeTruthy()
  await act(async () => { fireEvent.click(stop) })
  expect(post).toHaveBeenCalledTimes(2)
  expect(screen.getByTestId('video').textContent).toBe('canceled')
})

it.each(['asset', 'clip'])('only stops the submitted %s task and keeps cancellation separate from failure', async kind => {
  const node = kind === 'asset'
    ? { id: 'asset:a', type: 'project_asset', data: { project_asset_id: 'a' } }
    : { id: 'clip', type: 'video_generation', data: {
      workspace_id: 'clip', workspace_episode_id: 'e', workspace_fragment_ids: ['f'], status: 'failed',
      run_state: { status: 'failed', run_id: 'old-run', task_id: 'old-task' },
    } }
  vi.mocked(get).mockImplementation(async path => {
    if (path === '/projects/p') return { project: { id: 'p', title: '短片' } }
    if (path === '/projects/p/canvas') return { canvas: { graph_saved: true, nodes: [node], edges: [], revision: 1 } }
    if (path === '/projects/p/assets' && kind === 'asset') {
      return { items: [{ id: 'a', kind: 'scene', name: '小镇', prompt: '日落', status: 'pending' }] }
    }
    return { items: [] }
  })
  vi.mocked(put).mockResolvedValue({ canvas: { revision: 2 } })
  let submit!: () => void
  vi.mocked(post)
    .mockImplementationOnce(() => new Promise(resolve => { submit = () => resolve({ task: { id: 'new' } }) }))
    .mockRejectedValueOnce(new ApiError(500, '停止请求未成功'))
    .mockResolvedValueOnce({ task: { id: 'new', status: 'canceled' } })
  vi.mocked(api).mockImplementation(async path => path === '/tasks/new'
    ? { task: { id: 'new', status: kind === 'clip' ? 'pending' : 'running', progress: 35 } }
    : {})
  await renderCanvas()
  if (kind === 'clip') fireEvent.click(screen.getByRole('button', { name: '重试' }))
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: kind === 'clip' ? '重新生成' : '生成场景图' })) })
  const stop = () => fireEvent.click(screen.getByRole('button', { name: '停止生成' }))
  await act(async () => { stop() })
  expect(post).toHaveBeenCalledTimes(1)
  expect(screen.getByText(/任务正在提交/)).toBeTruthy()
  await act(async () => submit())
  await act(async () => { stop() })
  expect(post).toHaveBeenNthCalledWith(2, '/tasks/new/cancel')
  expect(screen.getByText('35%')).toBeTruthy()
  await act(async () => { stop(); stop() })
  expect(post).toHaveBeenCalledTimes(3)
  expect(post).toHaveBeenLastCalledWith('/tasks/new/cancel')
  expect(screen.getByTestId('video').textContent).toBe('canceled')
  expect(screen.queryByText('生成失败')).toBeNull()
})

it.each(['external', 'late progress'])('does not turn a canceled asset task back into a running or failed node (%s)', async source => {
  vi.mocked(get).mockImplementation(async path => {
    if (path === '/projects/p') return { project: { id: 'p', title: '短片' } }
    if (path === '/projects/p/canvas') return { canvas: { graph_saved: true, nodes: [], edges: [], revision: 1 } }
    if (path === '/projects/p/assets') return { items: [{ id: 'a', kind: 'scene', name: '小镇', prompt: '日落', status: 'pending' }] }
    return { items: [] }
  })
  const canceled = { task: { id: 'new', status: 'canceled' } }
  vi.mocked(post).mockResolvedValueOnce({ task: { id: 'new' } }).mockResolvedValueOnce(canceled)
  let finish!: () => void
  vi.mocked(api).mockImplementation(async path => {
    if (path !== '/tasks/new') return {}
    if (source === 'external') return canceled
    return new Promise(resolve => { finish = () => resolve({ task: { id: 'new', status: 'running', progress: 80 } }) })
  })
  await renderCanvas()
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '生成场景图' })) })
  if (source === 'late progress') {
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '停止生成' })) })
    await act(async () => finish())
  }
  expect(screen.getByTestId('video').textContent).toBe('canceled')
  expect(screen.queryByText('生成失败')).toBeNull()
  expect(screen.getByRole('button', { name: '生成场景图' })).toBeTruthy()
})

it.each(['slow', 'missing', 'late'])('keeps polling video generation when the asset list is %s', async failure => {
  let polls = 0
  let assets = 0
  let finish!: () => void
  vi.mocked(get).mockImplementation(async path => {
    if (path === '/projects/p') return { project: { id: 'p', title: '短片' } }
    if (path === '/projects/p/canvas') {
      const status = polls < 2 ? 'running' : 'succeeded'
      const node = { id: 'v', type: 'video_generation', data: { run_state: { run_id: 'r', status } } }
      return { canvas: { graph_saved: true, nodes: [node], edges: [], revision: 1 } }
    }
    if (path === '/projects/p/canvas/runs/r') {
      const status = ++polls === 1 ? 'running' : 'succeeded'
      return { run: { id: 'r', status, nodes: [{ node_id: 'v', node_type: 'video_generation', status, asset_ids: ['result'] }] } }
    }
    if (path === '/assets' && ++assets > 1) {
      if (failure === 'missing') throw new ApiError(404, '素材库不可用')
      if (failure === 'late' && assets > 2) return { items: [{ id: 'result', type: 'video', url: '/done.mp4' }] }
      return new Promise(resolve => { finish = () => resolve({ items: [] }) })
    }
    return { items: [] }
  })
  await renderCanvas()
  expect(polls).toBe(1)
  expect(screen.getByTestId('video').textContent).toBe('running')
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  expect(polls).toBe(2)
  expect(screen.getByTestId('video').textContent).toBe('succeeded')
  expect(screen.queryByText(/运行记录已不存在/)).toBeNull()
  expect(assets).toBe(3)
  if (failure === 'missing') expect(screen.getByText(/画布结果暂时没有刷新/)).toBeTruthy()
  if (failure === 'late') {
    await act(async () => finish())
    expect(screen.getByTestId('video').getAttribute('data-url')).toBe('/done.mp4')
  }
})
