import { expect, test } from '@playwright/test'
import type { CanvasGraphDocument } from '../src/lib/types'

test('organizing script assets clears the entire episode frame, stays put and can be undone', async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 2280, height: 1440 })
  const project = { id: 'arrange', title: '剧本工坊', description: null }
  const workspace = '/projects/arrange/canvas'
  const assets = Array.from({ length: 17 }, (_, i) => ({
    id: String(i), kind: i < 6 ? 'character' : i < 9 ? 'scene' : 'prop', name: `素材 ${i}`, sort_order: i,
    image_url: '/comic-styles/cinematic-realism.webp',
  }))
  // 已出片的两镜在上方，余下五镜在下方。组内虽有大片留白，素材组也不能排进去。
  const clips = [[720, 0], [1280, 0], [1100, 1970], [1650, 1970], [0, 2380], [550, 2380], [1100, 2380]]
    .map(([x, y], i) => ({
      id: i < 2 ? `workspace-video:clip:c${i}` : `ep-video:c${i}`,
      type: 'video_generation' as const, position: { x, y },
      data: { label: `片段 ${i + 1}`, params: { ratio: '16:9' },
        ...(i < 2 ? { workspace_id: `c${i}`, workspace_source: 'clip', video_url: '/static/preview.mp4' }
          : { story_clip_id: `c${i}`, story_clip_index: i + 1, story_episode_id: 'ep' }) },
    }))
  let canvas: CanvasGraphDocument = {
    project, graph_saved: true, revision: 1, updated_at: null, viewport: { x: 220, y: 120, zoom: 0.42 },
    nodes: [
      { id: 'script:card', type: 'prompt', position: { x: 0, y: 360 }, data: { workspace_script: true } },
      ...clips.slice(2), ...clips.slice(0, 2),
      { id: 'group:episode:ep', type: 'group', position: { x: -28, y: -48 },
        data: { label: '第1集', group_member_ids: clips.map(c => c.id) } },
    ],
    edges: clips.map((c, i) => ({ id: `ep-ref:${i}:c${i}`, source: `asset:${i}`, target: c.id, role: 'reference' })),
  }
  await page.addInitScript(() => {
    localStorage.setItem('sf_token', 'canvas-test')
    localStorage.setItem('sf_canvas_guide_done', '1')
  })
  await page.route('**/*', route => {
    const request = route.request()
    const { pathname: path, origin } = new URL(request.url())
    if (origin !== new URL(baseURL!).origin) return route.abort()
    if (path.endsWith('/preview.mp4')) return route.fulfill({ status: 204 })
    if (!path.startsWith('/api/')) return route.continue()
    if (path.endsWith('/auth/me')) return route.fulfill({ json: { user: { id: 'tester', role: 'admin' } } })
    if (path.endsWith('/projects/arrange')) return route.fulfill({ json: { project: { ...project, config: {} } } })
    if (path.endsWith('/arrange/assets')) return route.fulfill({ json: { items: assets } })
    if (path.endsWith('/arrange/script')) return route.fulfill({ json: { episodes: [{ id: 'ep', index: 1 }] } })
    if (path.endsWith(workspace)) {
      if (request.method() === 'PUT') canvas = { ...canvas, ...request.postDataJSON(), revision: canvas.revision + 1 }
      return route.fulfill({ json: { canvas } })
    }
    return route.fulfill({ json: { items: [], models: [], entries: [] } })
  })
  await page.goto(workspace)
  const arrange = page.getByRole('button', { name: '整理素材', exact: true })
  const groups = page.locator('[data-canvas-node-id^="group:"]')
  await arrange.click()
  await expect.poll(() => canvas.nodes.filter(n => n.type === 'group').length).toBe(4)
  expect(canvas.nodes.filter(n => n.type === 'group').map(n => n.data.group_member_ids?.length).sort()).toEqual([3, 6, 7, 8])
  expect(canvas.edges).toHaveLength(clips.length)
  await expect(groups).toHaveCount(4)
  const positions = () => page.locator('[data-canvas-node-id]').evaluateAll(nodes =>
    Object.fromEntries(nodes.map(node => [node.dataset.canvasNodeId, node.style.transform])))
  const overlap = await groups.evaluateAll(nodes => nodes.flatMap((a, i) => {
    const r = a.getBoundingClientRect()
    return nodes.slice(i + 1).flatMap(b => {
      const s = b.getBoundingClientRect()
      return r.left < s.right && s.left < r.right && r.top < s.bottom && s.top < r.bottom
        ? [[a.dataset.canvasNodeId, b.dataset.canvasNodeId]] : []
    })
  }))
  expect(overlap).toEqual([])
  const ordered = clips.map(clip => canvas.nodes.find(n => n.id === clip.id)!.position)
  expect(ordered).toEqual([...ordered].sort((a, b) => a.y - b.y || a.x - b.x))
  expect(ordered[0].x).toBe(ordered[4].x)
  await expect(page.locator('[data-canvas-node-id="workspace-video:clip:c0"] .beef-node-caption')).toHaveAttribute('title', '片段 01')
  for (const group of canvas.nodes.filter(n => n.type === 'group')) {
    const frame = page.locator(`[data-canvas-node-id="${group.id}"]`)
    const outside = await frame.evaluate((el, ids) => {
      const box = el.getBoundingClientRect()
      return ids.filter(id => {
        const child = document.querySelector(`[data-canvas-node-id="${id}"]`)?.getBoundingClientRect()
        return !child || child.left < box.left || child.top < box.top || child.right > box.right || child.bottom > box.bottom
      })
    }, group.data.group_member_ids || [])
    expect(outside).toEqual([])
  }
  const first = await positions()
  await arrange.click()
  await expect.poll(positions).toEqual(first)
  await page.keyboard.press('Control+z')
  await expect(groups).toHaveCount(1)
  await expect.poll(() => canvas.nodes.filter(n => n.type === 'group').length).toBe(1)
  for (const clip of clips) expect(canvas.nodes.find(n => n.id === clip.id)?.position).toEqual(clip.position)
})
