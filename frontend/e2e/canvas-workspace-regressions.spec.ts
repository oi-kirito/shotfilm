import { expect, test, type Page } from '@playwright/test'
import type { CanvasGraphDocument } from '../src/lib/types'

const project = { id: 'canvas-night', title: '雨夜街角', description: null }
const workspace = '/projects/canvas-night/canvas'
const graph: CanvasGraphDocument = {
  project, graph_saved: true, revision: 1, updated_at: null,
  viewport: { x: 108, y: 270, zoom: 0.86 },
  nodes: [
    { id: 'story', type: 'prompt', position: { x: 0, y: 100 },
      data: { label: '分镜脚本', prompt: '雨后的香港，便利店的灯还亮着。\n\n她推开玻璃门，发现街角有个熟悉的身影。两人并肩走入霓虹深处。' } },
    { id: 'keyframe', type: 'image_generation', position: { x: 520, y: 45 },
      data: { label: '便利店 · 夜景', prompt: '暖色灯光下，她在玻璃门前回头。', params: { ratio: '16:9' },
        preview_url: '/comic-styles/nineties-hong-kong-film.webp' } },
    { id: 'motion', type: 'video_generation', position: { x: 1100, y: 180 },
      data: { label: '街角重逢', prompt: '镜头平稳跟随两人走过街角，霓虹倒映在湿漉漉的路面上。',
        params: { ratio: '16:9', duration: 5 }, video_url: '/static/night-walk.mp4' } },
  ],
  edges: [
    { id: 'description', source: 'story', target: 'keyframe' },
    { id: 'first-frame', source: 'keyframe', target: 'motion', role: 'first_frame' },
  ],
}

const node = (page: Page, id: string) => page.locator('[data-canvas-node-id="' + id + '"]')
const path = (page: Page, id: string) => page.locator('[data-edge-id="' + id + '"] .beef-canvas-edge-path')

async function expectConnections(page: Page) {
  for (const edge of graph.edges) {
    const line = path(page, edge.id)
    // 水平连线的包围盒高度为零，用实际路径长度检查渲染结果。
    await expect(line).toHaveCSS('visibility', 'visible')
    await expect.poll(() => line.evaluate(el => (el as SVGPathElement).getTotalLength())).toBeGreaterThan(0)
  }
}

async function openCanvas(page: Page, baseURL: string, initial: Partial<CanvasGraphDocument> = {}, query = '') {
  let canvas = { ...graph, ...initial }
  await page.addInitScript(() => {
    localStorage.setItem('sf_token', 'canvas-test')
    localStorage.setItem('sf_canvas_guide_done', '1')
  })
  await page.route('**/*', route => {
    const request = route.request()
    const url = new URL(request.url())
    const api = url.pathname.startsWith('/api/v1/') ? url.pathname.slice('/api/v1'.length) : ''
    if (api === '/auth/me') return route.fulfill({ json: { user: { id: 'tester', role: 'admin', credits: 100 } } })
    if (api === '/projects/canvas-night') return route.fulfill({ json: { project: { ...project, config: {}, status: 'active' } } })
    if (api === workspace) {
      if (request.method() === 'PUT') {
        const { nodes, edges, viewport } = request.postDataJSON()
        canvas = { ...canvas, nodes, edges, viewport, revision: canvas.revision + 1 }
      }
      return route.fulfill({ json: { canvas } })
    }
    if (url.pathname.startsWith('/api/')) {
      return route.fulfill({ json: { items: [], episodes: [], entries: [], models: [], routes: [], count: 0 } })
    }
    // 只展示本地样图和视频封面，悬停也不会请求真实视频。
    if (url.pathname.endsWith('/night-walk.mp4')) {
      return url.pathname.startsWith('/thumb/')
        ? route.fulfill({ path: 'public/comic-styles/hong-kong-cinema.webp', contentType: 'image/webp' })
        : route.fulfill({ status: 204 })
    }
    return url.origin === new URL(baseURL).origin ? route.continue() : route.abort()
  })
  await page.goto(workspace + query)
  await expect(page.locator('.sf-graph-stage')).toBeVisible()
  // 远处节点按视口裁剪，深链加载只等目标节点就绪。
  const selected = new URLSearchParams(query).get('node')
  if (selected) await expect(node(page, selected)).toHaveClass(/is-selected/)
  else await expect(page.locator('[data-canvas-node-id]')).toHaveCount(canvas.nodes.length)
  return () => canvas
}

test('connected story, image and video cards keep their previews and selection', async ({ page, baseURL }) => {
  await openCanvas(page, baseURL!)
  for (const id of ['keyframe', 'motion']) {
    const image = node(page, id).locator('.sf-node-preview img')
    await expect(image).toBeInViewport()
    await expect.poll(() => image.evaluate(el => (el as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)
  }
  await node(page, 'story').click()
  await expect(node(page, 'story').locator('[data-node-selected]')).toHaveAttribute('data-node-selected', 'true')
  await node(page, 'keyframe').click({ position: { x: 50, y: 50 } })
  await expect(node(page, 'story').locator('[data-node-selected]')).toHaveAttribute('data-node-selected', 'false')
  await expect(node(page, 'keyframe').locator('[data-node-selected]')).toHaveAttribute('data-node-selected', 'true')
  await expectConnections(page)
})

for (const method of ['Ctrl+D', 'Alt drag', 'toolbar', 'context menu']) {
  test(`duplicate a selection with ${method} keeps only its internal frame link`, async ({ page, baseURL }) => {
    const saved = await openCanvas(page, baseURL!, { viewport: { x: 40, y: 160, zoom: 0.66 } })
    const selected = page.locator('.beef-canvas-node.is-selected')
    for (const id of ['keyframe', 'motion']) {
      await node(page, id).click({ modifiers: ['Shift'], position: { x: 50, y: 50 } })
    }
    await expect(selected).toHaveCount(2)
    if (method === 'Alt drag') {
      const box = (await node(page, 'keyframe').boundingBox())!
      await page.keyboard.down('Alt')
      await page.mouse.move(box.x + 50, box.y + 50)
      await page.mouse.down()
      await page.mouse.move(box.x + 120, box.y + 160, { steps: 6 })
      await page.mouse.up()
      await page.keyboard.up('Alt')
    } else if (method === 'toolbar') {
      await page.getByRole('button', { name: '复制节点', exact: true }).click()
    } else if (method === 'context menu') {
      await node(page, 'keyframe').click({ button: 'right', position: { x: 50, y: 50 } })
      await page.getByRole('menuitem', { name: /创建副本/ }).click()
    } else {
      await page.keyboard.press('Control+d')
    }
    await expect(page.locator('[data-canvas-node-id]')).toHaveCount(5)
    await expect(selected).toHaveCount(2)
    await expect.poll(() => saved().nodes.length).toBe(5)
    const copies = saved().nodes.filter(n => !graph.nodes.some(original => original.id === n.id))
    for (const copy of copies) await expect(node(page, copy.id)).toHaveClass(/is-selected/)
    if (method !== 'Alt drag') {
      const source = (await node(page, 'keyframe').boundingBox())!
      const first = node(page, copies.find(n => n.type === 'image_generation')!.id)
      expect((await first.boundingBox())!.y).toBeGreaterThan(source.y + source.height)
      for (const copy of copies) await expect(node(page, copy.id)).toBeInViewport({ ratio: 0.99 })
    }
    expect(saved().edges).toHaveLength(3)
    expect(saved().edges).toEqual(expect.arrayContaining([expect.objectContaining({
      source: copies.find(n => n.type === 'image_generation')!.id,
      target: copies.find(n => n.type === 'video_generation')!.id,
      role: 'first_frame',
    })]))
    await page.keyboard.press('Control+z')
    await expect(page.locator('[data-canvas-node-id]')).toHaveCount(3)
    await expectConnections(page)
  })
}

test('keyboard grouping keeps members and connections through ungroup and undo', async ({ page, baseURL }) => {
  await openCanvas(page, baseURL!)
  await page.keyboard.press('Control+a')
  await page.keyboard.press('Control+g')
  const group = page.locator('[data-node-kind="group"]')
  await expect(group).toHaveClass(/is-selected/)
  await page.keyboard.press('Control+d')
  await expect(page.locator('[data-canvas-node-id]')).toHaveCount(4)
  await page.keyboard.press('Control+Shift+g')
  await expect(group).toHaveCount(0)
  await expect(page.locator('.beef-canvas-node.is-selected')).toHaveCount(3)
  await page.keyboard.press('Control+z')
  await expect(group).toHaveCount(1)
  await expect(page.locator('.beef-canvas-node.is-selected')).toHaveCount(3)
  await expectConnections(page)
})

test('fit view brings the complete chain back from an offset viewport', async ({ page, baseURL }) => {
  await openCanvas(page, baseURL!, { viewport: { x: 750, y: 120, zoom: 1 } })
  await expect(node(page, 'motion')).not.toBeInViewport()
  await page.keyboard.press('f')
  for (const item of graph.nodes) await expect(node(page, item.id)).toBeInViewport({ ratio: 0.99 })
  const stage = (await page.locator('.sf-graph-stage').boundingBox())!
  const story = (await node(page, 'story').boundingBox())!
  const motion = (await node(page, 'motion').boundingBox())!
  expect(motion.x + motion.width - story.x).toBeGreaterThan(stage.width * 0.7)
  await expectConnections(page)
})

test('a direct node link brings the editor into view despite a saved offset', async ({ page, baseURL }) => {
  await openCanvas(page, baseURL!, { viewport: { x: 750, y: 120, zoom: 1 } }, '?node=motion')
  await expect(node(page, 'motion')).toBeInViewport({ ratio: 0.99 })
  await expect(node(page, 'motion').locator('.sf-node-composer-send')).toBeInViewport({ ratio: 0.99 })
})

test('search from overview opens a closed rail and zooms to a readable result', async ({ page, baseURL }) => {
  await page.addInitScript(() => localStorage.setItem('sf_canvas_node_rail_open', '0'))
  await openCanvas(page, baseURL!, { viewport: { x: 100, y: 200, zoom: 0.1 } })
  const zoom = page.getByRole('button', { name: '缩放与定位' })
  await expect(zoom).toHaveText('10%')
  await page.keyboard.press('/')
  const search = page.getByRole('textbox', { name: '搜索画布节点' })
  await expect(search).toBeFocused()
  await search.fill('街角 重逢')
  await search.press('Enter')
  await expect(zoom).toHaveText('85%')
  await expect(node(page, 'motion').locator('.sf-node-composer-send')).toBeInViewport({ ratio: 0.99 })
  await search.press('Escape')
  await expect(search).toHaveValue('')
  await expect(node(page, 'motion')).toHaveClass(/is-selected/)
})

test('a connection opens its distant target and Shift+F focuses the selection', async ({ page, baseURL }) => {
  const story = graph.nodes[0]
  await openCanvas(page, baseURL!, {
    nodes: [{ ...story, position: { x: 3400, y: 80 } }, { ...graph.nodes[1], data: { label: '夜景' } }],
    edges: [graph.edges[0]],
  }, '?node=keyframe')
  await node(page, 'keyframe').getByRole('button', { name: '分镜脚本' }).click()
  const target = node(page, 'story')
  await expect(target).toBeInViewport({ ratio: 0.99 })
  await expect(target).toHaveClass(/is-selected/)
  await page.keyboard.press('f')
  const zoom = page.getByRole('slider', { name: '缩放比例' })
  await expect.poll(async () => Number(await zoom.inputValue())).toBeLessThan(50)
  await page.keyboard.press('Shift+f')
  await expect.poll(async () => Number(await zoom.inputValue())).toBeGreaterThanOrEqual(85)
  await expect(target).toBeInViewport({ ratio: 0.99 })
})

test('the rail follows connections with frame roles even when lines are hidden', async ({ page, baseURL }) => {
  await openCanvas(page, baseURL!, {}, '?node=keyframe')
  const rail = page.getByRole('complementary', { name: '画布节点导航' })
  await page.keyboard.press('b')
  await rail.getByRole('tab', { name: '关联' }).click()
  await expect(rail.locator('.sf-canvas-rail-item')).toHaveCount(2)
  await expect(rail.locator('.sf-canvas-rail-item').first()).toContainText('上游')
  await expect(rail.locator('.sf-canvas-rail-item').last()).toContainText('下游 · 首帧')
  await rail.getByRole('button', { name: /街角重逢/ }).click()
  await expect(node(page, 'motion').locator('.sf-node-composer-send')).toBeInViewport({ ratio: 0.99 })
  await expect(rail.locator('.sf-canvas-rail-item')).toHaveCount(1)
  await expect(rail.locator('.sf-canvas-rail-item')).toContainText('上游 · 首帧')
  await rail.getByRole('tab', { name: '全部' }).click()
  await expect(rail.locator('.sf-canvas-rail-item')).toHaveCount(3)
})

test('the node list finds the displayed clip number and follows selection without stealing focus', async ({ page, baseURL }) => {
  const nodes = Array.from({ length: 35 }, (_, index) => ({
    ...graph.nodes[2], id: 'clip-' + (index + 1), position: { x: index * 510, y: 20 },
    data: { label: '分镜视频' + (index + 1) },
  }))
  await openCanvas(page, baseURL!, { nodes, edges: [] }, '?node=clip-29')
  const rail = page.getByRole('complementary', { name: '画布节点导航' })
  await expect(rail.locator('.sf-canvas-rail-item b').nth(2)).toHaveText('片段 03')
  await expect(rail.getByText('片段 29', { exact: true })).toBeInViewport({ ratio: 0.99 })
  const search = rail.getByRole('textbox')
  await search.fill('片段 03')
  await expect(rail.locator('.sf-canvas-rail-item')).toHaveCount(1)
  await search.press('Enter')
  await expect(node(page, 'clip-3')).toHaveClass(/is-selected/)
  await expect(search).toBeFocused()
  await search.press('Escape')
  await expect(rail.getByText('片段 03', { exact: true })).toBeInViewport({ ratio: 0.99 })
})

test('a folded 120-shot group remains searchable from the 10% overview', async ({ page, baseURL }) => {
  const shots = Array.from({ length: 120 }, (_, index) => ({
    ...graph.nodes[1], id: `shot-${index}`, position: { x: index % 12 * 640, y: Math.floor(index / 12) * 500 },
    data: { label: `雨夜镜头 ${index + 1}`, params: { ratio: '16:9' } },
  }))
  await openCanvas(page, baseURL!, {
    viewport: { x: 140, y: 120, zoom: 0.1 }, edges: [],
    nodes: [...shots, { id: 'night', type: 'group', position: { x: -40, y: -80 },
      data: { label: '夜戏', group_member_ids: shots.map(s => s.id) } }],
  })
  const rail = page.getByRole('complementary', { name: '画布节点导航' })
  await rail.getByRole('button', { name: '收起分组 夜戏' }).click()
  const result = rail.getByText('雨夜镜头 120', { exact: true })
  await expect(result).toBeHidden()
  await page.keyboard.press('/')
  const search = rail.getByRole('textbox')
  await search.fill('雨夜 120')
  await expect(result).toBeVisible()
  await search.press('Enter')
  await expect(node(page, 'shot-119').locator('.sf-node-composer-send')).toBeInViewport({ ratio: 0.99 })
  await search.press('Escape')
  await expect(rail.getByRole('button', { name: '展开分组 夜戏' })).toBeVisible()
  await search.press('Escape')
  await page.keyboard.press('f')
  await expect(node(page, 'shot-0')).toBeInViewport({ ratio: 0.99 })
  await expect(node(page, 'shot-119')).toBeInViewport({ ratio: 0.99 })
})

const blankText = {
  nodes: [{ ...graph.nodes[0], position: { x: 320, y: 100 }, data: { label: '文本节点', prompt: '', model_str: 'codex-local:codex-text' } }],
  edges: [], viewport: { x: 30, y: 20, zoom: 1 },
}

test('text node keeps a long pasted story intact and never submits a truncated instruction', async ({ page, baseURL }) => {
  const saved = await openCanvas(page, baseURL!, blankText)
  const story = node(page, 'story')
  await story.locator('.sf-text-start > svg').click()
  const input = story.getByLabel('AI 写作指令')
  const text = '开头\n' + '远处的列车缓缓驶入站台。'.repeat(350) + '\n最后一个镜头。'
  let calls = 0
  await page.route('**/api/v1/generations/text-draft', route => { calls++; return route.abort() })
  await input.focus()
  await page.keyboard.insertText(text)
  await expect(input).toHaveValue(text)
  await expect(story.getByRole('alert')).toContainText('4000')
  await expect(story.getByRole('button', { name: '生成文本' })).toBeDisabled()
  await input.press('Control+Enter')
  await story.getByRole('button', { name: '直接用作正文' }).click()
  await expect.poll(() => saved().nodes[0].data.prompt).toBe(text)
  expect(calls).toBe(0)
})

test('text node recovers cancelled edits after refresh without losing the newer instruction', async ({ page, baseURL }) => {
  const saved = await openCanvas(page, baseURL!, blankText)
  const story = node(page, 'story')
  await story.locator('.sf-text-start > svg').click()
  const input = story.getByLabel('AI 写作指令')
  await input.fill('描写雨后的街角')
  let calls = 0
  await page.route('**/api/v1/generations/text-draft', route => {
    calls++
    return route.fulfill({ json: { text: '小店还亮着灯。' } })
  })
  await input.press('Control+Enter')
  const draft = story.getByLabel('待采用的文本')
  await draft.fill('小店还亮着灯。窗边坐着一只猫。')
  await story.getByRole('button', { name: '取消', exact: true }).click()
  await input.fill('再加一点远处的车声')
  await page.reload()
  await story.click()
  await story.getByRole('button', { name: '找回草稿' }).click()
  await expect(draft).toHaveValue('小店还亮着灯。窗边坐着一只猫。')
  await draft.press('Control+Enter')
  await expect.poll(() => saved().nodes[0].data.prompt).toBe('小店还亮着灯。窗边坐着一只猫。')
  await expect(input).toHaveValue('再加一点远处的车声')
  await expect(story.getByRole('button', { name: '找回草稿' })).toHaveCount(0)
  expect(calls).toBe(1)
})

test('text node polish respects its linked video and keeps the edited result when switching nodes', async ({ page, baseURL }) => {
  const original = '  列车进站。\n\n'
  const saved = await openCanvas(page, baseURL!, {
    nodes: [{ ...blankText.nodes[0], data: { ...blankText.nodes[0].data, prompt: original } },
      { ...graph.nodes[2], position: { x: 880, y: 100 }, data: { label: '进站', model_str: 'video:test', params: { duration: 8 } } }],
    edges: [{ id: 'to-video', source: 'story', target: 'motion' }], viewport: blankText.viewport,
  })
  await page.route('**/api/v1/generations/prompt', route => {
    expect(route.request().postDataJSON()).toMatchObject({
      model_str: 'codex-local:codex-text', scene: 'video', target_model: 'video:test', duration: 8, text: '列车进站。',
    })
    return route.fulfill({ json: { prompt: '列车驶过灯火。', mock: true } })
  })
  const story = node(page, 'story')
  await story.click()
  await story.getByLabel('AI 写作指令').fill('下一步写台词')
  await story.getByRole('button', { name: 'AI 优化提示词' }).click()
  const draft = story.getByLabel('优化后的提示词')
  await draft.fill('列车慢慢驶过灯火。')
  await node(page, 'motion').click()
  await story.click()
  await expect(draft).toHaveValue('列车慢慢驶过灯火。')
  await expect(story.getByText('本地规则')).toBeVisible()
  await story.getByRole('button', { name: '对照原文' }).click()
  await expect(story.getByLabel('生成前的原文')).toHaveValue(original)
  await story.getByRole('button', { name: '采用', exact: true }).click()
  await expect.poll(() => saved().nodes[0].data.prompt).toBe('列车慢慢驶过灯火。')
  await expect(story.getByLabel('AI 写作指令')).toHaveValue('下一步写台词')
  await story.getByRole('button', { name: '恢复原文' }).click()
  await expect.poll(() => saved().nodes[0].data.prompt).toBe(original)
})

test('text node keeps a single preset and can use the input directly without calling a model', async ({ page, baseURL }) => {
  const saved = await openCanvas(page, baseURL!, blankText)
  let requests = 0
  await page.route('**/api/v1/generations/text-draft', route => { requests++; return route.abort() })
  const story = node(page, 'story')
  await story.locator('.sf-text-start > svg').click()
  const input = story.getByLabel('AI 写作指令')
  await input.fill('列车穿过山谷。')
  for (const name of ['分镜脚本', '分镜脚本', '故事梗概']) {
    await story.getByRole('button', { name: '预设提示词' }).click()
    await story.getByRole('button', { name, exact: true }).click()
  }
  await expect(input).toHaveValue(/^[^\n]*梗概[^\n]*\n列车穿过山谷。$/)
  await story.getByRole('button', { name: '移除预设' }).click()
  await expect(input).toHaveValue('列车穿过山谷。')
  await story.getByRole('button', { name: '直接用作正文' }).click()
  await expect.poll(() => saved().nodes[0].data.prompt).toBe('列车穿过山谷。')
  await expect(input).toHaveValue('')
  expect(requests).toBe(0)
})

test('text node keeps edited draft across reload and guards against overwriting newer text', async ({ page, baseURL }) => {
  const saved = await openCanvas(page, baseURL!, blankText)
  const story = node(page, 'story')
  await story.getByRole('button', { name: '自己编写内容' }).click()
  await page.keyboard.insertText('站台下雨了。')
  await page.route('**/api/v1/generations/text-draft', route => route.fulfill({ json: { text: '雨声渐密。' } }))
  await story.getByLabel('AI 写作指令').fill('续写一句')
  await story.getByLabel('生成文本', { exact: true }).click()
  const draft = story.getByLabel('待采用的文本')
  await draft.fill('有人撑伞走来。')
  await draft.press('Control+s')
  await expect(page.getByText('草稿已暂存到当前标签页，未改动正文')).toBeVisible()
  await expect.poll(() => saved().nodes[0].data.prompt).toBe('站台下雨了。')
  await page.reload()
  await story.click()
  await expect(draft).toHaveValue('有人撑伞走来。')
  await story.getByRole('button', { name: '对照原文' }).click()
  await expect(story.getByLabel('生成前的原文')).toHaveValue('站台下雨了。')
  await expect(draft).toBeEditable()
  await story.getByRole('button', { name: '返回草稿' }).click()
  await story.getByRole('button', { name: '编辑正文' }).click()
  await page.keyboard.press('Control+a')
  await page.keyboard.insertText('站台放晴了。')
  await draft.focus()
  await expect(story.getByRole('button', { name: '采用', exact: true })).toBeDisabled()
  await draft.press('Control+Enter')
  await expect.poll(() => saved().nodes[0].data.prompt).toBe('站台放晴了。')
  await story.getByRole('button', { name: '追加到正文' }).click()
  await expect.poll(() => saved().nodes[0].data.prompt).toBe('站台放晴了。\n\n有人撑伞走来。')
  await page.reload()
  await story.click()
  await expect(story.getByLabel('AI 写作指令')).toHaveValue('')
  await expect(draft).toHaveCount(0)
})

for (const [label, type] of [['视频', 'video_generation'], ['音乐', 'audio_generation']]) {
  test(`text node links an existing body to ${label} and returns from the upstream preview`, async ({ page, baseURL }) => {
    const saved = await openCanvas(page, baseURL!, blankText)
    const story = node(page, 'story')
    await story.getByRole('button', { name: '自己编写内容' }).click()
    await page.keyboard.insertText('雨夜的脚步声。')
    await story.getByRole('button', { name: '连接' + label }).click()
    const target = page.locator('[data-node-kind="' + type + '"]')
    const upstream = target.getByRole('button', { name: '查看上游文本：文本节点' })
    await expect(upstream).toContainText('雨夜的脚步声。')
    await expect(target.getByText('请输入提示词', { exact: true })).toHaveCount(0)
    await upstream.click()
    await expect(story).toHaveClass(/is-selected/)
    await expect(story.getByLabel('节点连接关系').getByTitle(/查看 /)).toBeVisible()
    await expect(story.getByRole('button', { name: '连接' + label })).toHaveCount(0)
    await expect.poll(() => saved().edges.length).toBe(1)
    expect(saved().nodes.find(row => row.type === type)?.data.prompt || '').toBe('')
  })
}

test('text node finishes a pending draft in overview and keeps the linked shortcut reachable when expanded', async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await openCanvas(page, baseURL!, blankText)
  const story = node(page, 'story')
  let finish!: () => void
  const waiting = new Promise<void>(resolve => { finish = resolve })
  await page.route('**/api/v1/generations/text-draft', async route => {
    await waiting
    await route.fulfill({ json: { text: '山谷亮起了灯。' } })
  })
  await story.getByRole('button', { name: '文生视频' }).click()
  await page.keyboard.insertText('雨夜。')
  const instruction = story.getByLabel('AI 写作指令')
  await instruction.fill('再加一句')
  await instruction.press('Control+Enter')
  await expect(story.getByRole('button', { name: '停止等待' })).toBeVisible()
  await page.mouse.click(1100, 165)
  const zoom = page.getByRole('slider', { name: '缩放比例' })
  await zoom.fill('10')
  await expect(story.getByText('生成文本中…')).toBeVisible()
  finish()
  await zoom.fill('100')
  await expect(story.getByText('草稿待采用')).toBeVisible()
  await story.click()
  await expect(story.getByLabel('待采用的文本')).toHaveValue('山谷亮起了灯。')
  await story.getByRole('button', { name: '展开编辑' }).click()
  await story.getByTitle(/查看 视频/).click()
  await expect(page.getByRole('button', { name: /查看上游文本/ })).toContainText('雨夜。')
})

test('text node mobile toolbar stays clickable after applying a draft', async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 375, height: 667 })
  await openCanvas(page, baseURL!, { nodes: [], edges: [] })
  await page.getByRole('button', { name: '添加节点', exact: true }).click()
  await page.getByRole('option', { name: '文本', exact: true }).click()
  const story = page.locator('[data-node-kind="prompt"]')
  await story.getByLabel('AI 写作指令').fill('站台放晴了。')
  await story.getByRole('button', { name: '直接用作正文' }).click()
  await story.getByRole('button', { name: '全屏显示' }).click()
  await expect(page.getByRole('dialog', { name: /全屏编辑/ }).getByRole('textbox')).toHaveValue('站台放晴了。')
})

test('text node writes directly, uses a separate instruction and previews before replacing text', async ({ page, baseURL }) => {
  const saved = await openCanvas(page, baseURL!, blankText)
  const story = node(page, 'story')
  await story.getByRole('button', { name: '自己编写内容' }).click()
  const body = story.getByRole('textbox', { name: '提示词内容' })
  await expect(body).toBeFocused()
  await page.keyboard.insertText('站台下雨了。')
  const instruction = story.getByRole('textbox', { name: 'AI 写作指令' })
  await instruction.fill('加一句环境描写')
  const requests: unknown[] = []
  await page.route('**/api/v1/generations/text-draft', route => {
    requests.push(route.request().postDataJSON())
    return route.fulfill({ json: { text: '站台下雨了。雨滴敲着铁皮顶。' } })
  })
  await instruction.press('Control+Enter')
  const draft = story.getByRole('textbox', { name: '待采用的文本' })
  await expect(draft).toHaveValue('站台下雨了。雨滴敲着铁皮顶。')
  expect(requests).toEqual([{ mode: 'write', source: '站台下雨了。', instruction: '加一句环境描写', model_str: 'codex-local:codex-text' }])
  await expect.poll(() => saved().nodes[0].data.prompt).toBe('站台下雨了。')
  await draft.fill('站台下雨了。雨声渐密。')
  await story.getByRole('button', { name: '采用', exact: true }).click()
  await expect.poll(() => saved().nodes[0].data.prompt).toBe('站台下雨了。雨声渐密。')
  await story.getByRole('button', { name: '恢复原文' }).click()
  await expect.poll(() => saved().nodes[0].data.prompt).toBe('站台下雨了。')
})

test('text node keeps shortcuts visible on a small card and opens all linked targets by keyboard', async ({ page, baseURL }) => {
  const shots = Array.from({ length: 5 }, (_, i) => ({
    ...graph.nodes[1], id: 'image-' + i, position: { x: 520 + i * 460, y: 100 },
    data: { label: '便利店夜景 · 雨夜街角的霓虹招牌与倒影 · 镜头 ' + (i + 1) },
  }))
  await openCanvas(page, baseURL!, {
    nodes: [{ ...graph.nodes[0], data: { ...graph.nodes[0].data, width: 232, height: 184 } }, ...shots],
    edges: shots.map(shot => ({ id: 'to-' + shot.id, source: 'story', target: shot.id })),
  }, '?node=story')
  const story = node(page, 'story')
  const outputs = story.getByLabel('节点连接关系')
  await expect(outputs.getByRole('button', { name: '连接视频' })).toBeInViewport({ ratio: 0.99 })
  await expect(outputs.getByRole('button', { name: '连接音乐' })).toBeInViewport({ ratio: 0.99 })
  const chooser = outputs.getByRole('button', { name: '已连接 5' })
  await chooser.press('ArrowDown')
  const items = page.getByRole('listbox', { name: '查看下游节点' }).getByRole('option')
  await expect(items).toHaveCount(5)
  await expect(items.first()).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(items).toHaveCount(0)
  await expect(chooser).toBeFocused()
  await chooser.click()
  await expect(items.last()).toContainText(shots[4].data.label)
  await items.last().click()
  await expect(node(page, 'image-4')).toHaveClass(/is-selected/)
})

for (const [label, type] of [['文生视频', 'video_generation'], ['文字生音乐', 'audio_generation']]) {
  test(`text node shortcut ${label} wires an editable downstream node without submitting`, async ({ page, baseURL }) => {
    const saved = await openCanvas(page, baseURL!, blankText)
    const story = node(page, 'story')
    await story.getByRole('button', { name: label }).click()
    await expect(story.getByRole('textbox', { name: '提示词内容' })).toBeFocused()
    await page.keyboard.insertText('雨夜的脚步声。')
    await expect.poll(() => saved().nodes[0].data.prompt).toBe('雨夜的脚步声。')
    const target = saved().nodes.find(row => row.type === type)!
    expect(saved().edges).toMatchObject([{ source: 'story', target: target.id }])
    expect(target.data.prompt || '').toBe('')
    await expect(node(page, target.id)).toBeInViewport()
    await story.getByRole('button', { name: '展开编辑' }).click()
    await expect.poll(async () => {
      const panel = (await story.getByRole('region', { name: '文本生成编辑器' }).boundingBox())!
      const next = (await node(page, target.id).boundingBox())!
      return next.x - panel.x - panel.width
    }).toBeGreaterThan(0)
  })
}

test('inline text double-click at reduced zoom edits the intended line and Ctrl+S includes the last input', async ({ page, baseURL }) => {
  const prompt = '雨夜街角\n店门敞开\n她推门而入。'
  const saved = await openCanvas(page, baseURL!, {
    nodes: [{ ...blankText.nodes[0], data: { label: '文本', prompt } }],
    edges: [], viewport: { x: 40, y: 20, zoom: 0.8 },
  })
  const input = node(page, 'story').getByRole('textbox', { name: '提示词内容' })
  const point = await input.evaluate((el: HTMLTextAreaElement) => {
    const box = el.getBoundingClientRect()
    const scale = box.width / el.offsetWidth
    const style = getComputedStyle(el)
    return {
      x: box.left + (el.clientLeft + parseFloat(style.paddingLeft) + 2 * parseFloat(style.fontSize)) * scale,
      y: box.top + (el.clientTop + parseFloat(style.paddingTop) + 1.5 * parseFloat(style.lineHeight)) * scale,
    }
  })
  await page.mouse.dblclick(point.x, point.y)
  await expect(input).toBeFocused()
  await page.keyboard.insertText('半')
  await page.keyboard.press('Control+s')
  await expect(page.getByText('画布已保存')).toBeVisible()
  // 成功提示出现时本次输入必须已经落库，不能靠随后的自动保存补上。
  expect(saved().nodes[0].data.prompt).toBe(prompt.replace('店门', '店门半'))
  await expect(input).toBeFocused()
})

test('inline text maps a scrolled Markdown list back to the matching bold source text', async ({ page, baseURL }) => {
  const prompt = '## 标题\n\n' + '- 夜色渐深\n'.repeat(25) + '- 街角 **招牌亮起**，行人驻足。'
  await openCanvas(page, baseURL!, {
    ...blankText, nodes: [{ ...blankText.nodes[0], data: { label: '文本', prompt } }],
  })
  const story = node(page, 'story')
  await story.locator('.sf-text-md-preview strong').dblclick()
  const input = story.getByRole('textbox', { name: '提示词内容' })
  await expect(input).toBeFocused()
  expect(await input.evaluate(el => el.scrollTop)).toBeGreaterThan(0)
  await page.keyboard.insertText('逐渐')
  await expect(input).toHaveValue(prompt.replace('招牌亮起', '招牌逐渐亮起'))
})

test('inline text keeps the reference intact when typing directly after its label', async ({ page, baseURL }) => {
  const layout = [{ assetId: 'canvas:keyframe', offset: 3 }]
  const data = { label: '文本', prompt: '街角\n灯光亮起。', prompt_reference_layout_version: 2, prompt_reference_layout: layout }
  const saved = await openCanvas(page, baseURL!, {
    ...blankText, nodes: [{ ...graph.nodes[0], data }, graph.nodes[1]],
  })
  const story = node(page, 'story')
  const label = (await story.locator('.sf-node-inline-reference-name').boundingBox())!
  await page.mouse.dblclick(label.x + label.width / 2, label.y + label.height / 2)
  await expect(story.getByRole('textbox', { name: '提示词内容' })).toBeFocused()
  await page.keyboard.insertText('窗边')
  await page.keyboard.press('Control+s')
  await expect(page.getByText('画布已保存')).toBeVisible()
  expect(saved().nodes[0].data).toMatchObject({ prompt: '街角\n窗边灯光亮起。', prompt_reference_layout: layout })
})

test('fullscreen text keeps IME composition and saves the latest draft without closing', async ({ page, baseURL }) => {
  const saved = await openCanvas(page, baseURL!)
  await node(page, 'story').click()
  await node(page, 'story').getByRole('button', { name: '全屏显示' }).click()
  const dialog = page.getByRole('dialog', { name: /全屏编辑/ })
  const input = dialog.getByRole('textbox')
  await input.fill('雨夜，灯光亮起。')
  await input.dispatchEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true })
  await expect(dialog).toBeVisible()
  await input.press('Control+s')
  await expect.poll(() => saved().nodes.find(n => n.id === 'story')?.data.prompt).toBe('雨夜，灯光亮起。')
  await expect(input).toBeFocused()
  await input.fill('雨夜，灯光熄灭。')
  await input.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect.poll(() => saved().nodes.find(n => n.id === 'story')?.data.prompt).toBe('雨夜，灯光熄灭。')
})

test('fullscreen text follows a long selection, formats it and returns to the same place', async ({ page, baseURL }) => {
  const prompt = '列车驶过山谷。\n'.repeat(90) + '终点站'
  const saved = await openCanvas(page, baseURL!, {
    ...blankText, nodes: [{ ...blankText.nodes[0], data: { label: '夜车', prompt } }],
  })
  const story = node(page, 'story')
  await story.click()
  await story.getByRole('button', { name: '编辑正文' }).click()
  const inline = story.getByRole('textbox', { name: '提示词内容' })
  await expect(inline).toBeFocused()
  await inline.press('Control+End')
  await inline.press('Shift+Home')
  await story.getByRole('button', { name: '全屏显示' }).click()
  const dialog = page.getByRole('dialog', { name: /全屏编辑/ })
  const input = dialog.getByRole('textbox')
  const preview = dialog.getByLabel('正文预览', { exact: true })
  await expect.poll(() => input.evaluate((el: HTMLTextAreaElement) => el.value.slice(el.selectionStart, el.selectionEnd))).toBe('终点站')
  await expect.poll(() => preview.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(2)
  await input.evaluate(el => { el.scrollTop = 0 })
  await expect.poll(() => preview.evaluate(el => el.scrollTop)).toBe(0)
  await input.press('Control+End')
  await input.press('Shift+Home')
  await dialog.getByRole('button', { name: '加粗' }).click()
  await expect(preview.locator('strong')).toHaveText('终点站')
  await expect(story).toHaveClass(/is-selected/)
  await dialog.getByRole('button', { name: '完成' }).click()
  await expect(dialog).toHaveCount(0)
  await expect(inline).toBeFocused()
  await expect.poll(() => inline.evaluate((el: HTMLTextAreaElement) => el.value.slice(el.selectionStart, el.selectionEnd))).toBe('终点站')
  await expect.poll(() => saved().nodes[0].data.prompt).toBe(prompt.replace('终点站', '**终点站**'))
})

test('fullscreen text on a small phone keeps completion and preview reachable without losing the selection', async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 320, height: 568 })
  await openCanvas(page, baseURL!, {
    ...blankText, nodes: [{ ...blankText.nodes[0], data: { label: '第十三章 风吹过夜色里的列车和铁道', prompt: '## 夜车\n窗边' } }],
  }, '?node=story')
  await node(page, 'story').getByRole('button', { name: '全屏显示' }).click()
  const dialog = page.getByRole('dialog', { name: /全屏编辑/ })
  const input = dialog.getByRole('textbox')
  const done = dialog.getByRole('button', { name: '完成' })
  await expect(done).toBeInViewport({ ratio: 0.99 })
  await expect(dialog.getByRole('button', { name: '分割线' })).toBeInViewport({ ratio: 0.99 })
  expect((await input.boundingBox())!.width).toBeGreaterThan(290)
  await input.press('Control+End')
  await input.press('Shift+Home')
  await dialog.getByRole('button', { name: '预览' }).click()
  await expect(dialog.getByRole('heading', { name: '夜车' })).toBeVisible()
  await dialog.getByRole('button', { name: '编辑' }).click()
  await expect(input).toBeFocused()
  await page.keyboard.insertText('车票')
  await expect(input).toHaveValue('## 夜车\n车票')
  await done.click()
  await expect(dialog).toHaveCount(0)
})

test('text node offers presets, retries translation and keeps the instruction on cancel', async ({ page, baseURL }) => {
  const saved = await openCanvas(page, baseURL!, blankText)
  const story = node(page, 'story')
  await story.locator('.sf-text-start > svg').click()
  const instruction = story.getByRole('textbox', { name: 'AI 写作指令' })
  await instruction.fill('列车穿过山谷。')
  await story.getByRole('button', { name: '预设提示词' }).click()
  await story.getByRole('button', { name: '分镜脚本' }).click()
  await expect(instruction).toHaveValue(/分镜.*\n列车穿过山谷。/)
  await instruction.fill('列车穿过山谷。')
  let attempts = 0
  await page.route('**/api/v1/generations/text-draft', route => {
    expect(route.request().postDataJSON()).toMatchObject({ mode: 'translate', source: '列车穿过山谷。' })
    return ++attempts === 1 ? route.fulfill({ status: 503, json: { detail: '模型暂不可用' } })
      : route.fulfill({ json: { text: 'The train crosses the valley.' } })
  })
  const translate = story.getByRole('button', { name: '翻译提示词' })
  await translate.click()
  await expect(story.getByRole('alert')).toBeVisible()
  await translate.click()
  await expect(story.getByRole('textbox', { name: '待采用的文本' })).toHaveValue('The train crosses the valley.')
  await story.getByRole('button', { name: '取消', exact: true }).click()
  await expect(instruction).toHaveValue('列车穿过山谷。')
  expect(saved().nodes[0].data.prompt).toBe('')
})

test('image to prompt retries the existing upload and shows the image beside its draft', async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 375, height: 667 })
  await openCanvas(page, baseURL!, { nodes: [], edges: [] })
  await page.getByRole('button', { name: '添加节点', exact: true }).click()
  await page.getByRole('option', { name: '文本', exact: true }).click()
  const story = page.locator('[data-node-kind="prompt"]')
  let uploads = 0
  let attempts = 0
  const file = 'public/comic-styles/hong-kong-cinema.webp'
  const url = '/static/scene.webp'
  await page.route('**/api/v1/assets/upload', route => {
    uploads++
    return route.fulfill({ json: { asset: { url } } })
  })
  await page.route('**/thumb/*/scene.webp', route => route.fulfill({ path: file, contentType: 'image/webp' }))
  await page.route('**/api/v1/projects/*/canvas/describe-image', route => {
    expect(route.request().postDataJSON().url).toBe(url)
    return ++attempts === 1 ? route.fulfill({ status: 503, json: { detail: '模型暂不可用' } })
      : route.fulfill({ json: { prompt: '灯光映在湿漉漉的街面上。' } })
  })
  const choosing = page.waitForEvent('filechooser')
  await story.getByRole('button', { name: '图片反推提示词' }).click()
  await (await choosing).setFiles(file)
  await story.getByRole('button', { name: '重试反推' }).click()
  await expect(story.getByLabel('待采用的文本')).toHaveValue('灯光映在湿漉漉的街面上。')
  await expect.poll(() => story.getByAltText('反推原图').evaluate(el => (el as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)
  await expect(story.getByRole('button', { name: '采用', exact: true })).toBeInViewport({ ratio: 0.99 })
  expect(uploads).toBe(1)
  expect(attempts).toBe(2)
})

test('image to prompt uses the selected text model and previews before adoption', async ({ page, baseURL }) => {
  const saved = await openCanvas(page, baseURL!, blankText)
  const story = node(page, 'story')
  await page.route('**/api/v1/assets/upload', route => route.fulfill({ json: { asset: { type: 'image', url: '/static/shot.webp' } } }))
  await page.route('**/api/v1/projects/*/canvas/describe-image', route => {
    expect(route.request().postDataJSON()).toEqual({ url: '/static/shot.webp', model_str: 'codex-local:codex-text' })
    return route.fulfill({ json: { prompt: '雨夜的街灯。' } })
  })
  const choosing = page.waitForEvent('filechooser')
  await story.getByRole('button', { name: '图片反推提示词' }).click()
  await (await choosing).setFiles('public/comic-styles/hong-kong-cinema.webp')
  await expect(story.getByRole('textbox', { name: '待采用的文本' })).toHaveValue('雨夜的街灯。')
  expect(saved().nodes[0].data.prompt).toBe('')
  await story.getByRole('button', { name: '采用', exact: true }).click()
  await expect.poll(() => saved().nodes[0].data.prompt).toBe('雨夜的街灯。')
})

test('mobile text node keeps the writing controls and manual editor reachable', async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 375, height: 667 })
  const saved = await openCanvas(page, baseURL!, { nodes: [], edges: [] })
  await page.getByRole('button', { name: '添加节点', exact: true }).click()
  await page.getByRole('option', { name: '文本', exact: true }).click()
  const story = page.locator('[data-node-kind="prompt"]')
  await story.getByRole('button', { name: '预设提示词' }).click()
  await expect(story.getByRole('button', { name: '生成文本' })).toBeInViewport({ ratio: 0.99 })
  await story.getByRole('button', { name: '文生视频' }).click()
  const input = story.getByRole('textbox', { name: '提示词内容' })
  await expect(input).toBeFocused()
  await expect(input).toBeInViewport({ ratio: 0.99 })
  await expect.poll(async () => (await input.boundingBox())!.width).toBeGreaterThan(200)
  await page.keyboard.insertText('路灯逐盏亮起。')
  await expect.poll(() => saved().nodes[0]?.data).toMatchObject({ label: '文本节点 1', prompt: '路灯逐盏亮起。' })
})

test('a pinned node menu stays available for repeated creation and yields to search', async ({ page, baseURL }) => {
  const saved = await openCanvas(page, baseURL!, { nodes: [], edges: [] })
  const add = page.getByRole('button', { name: '添加节点', exact: true })
  await add.click()
  const popup = page.getByRole('dialog', { name: '添加节点' })
  await popup.getByRole('button', { name: '固定到侧栏' }).click()
  const shelf = page.getByRole('region', { name: '添加节点' })
  await expect(popup).toHaveCount(0)
  await expect(shelf).toBeVisible()
  const stage = (await page.locator('.sf-graph-stage').boundingBox())!
  const box = (await shelf.boundingBox())!
  expect(box.x + box.width).toBeLessThanOrEqual(stage.x + 1)
  await shelf.getByRole('option', { name: '图像', exact: true }).click()
  await expect(page.locator('[data-node-kind="image_generation"]')).toHaveCount(1)
  const search = shelf.getByRole('combobox')
  await search.fill('视频')
  await search.press('Enter')
  await expect(shelf).toBeVisible()
  await expect.poll(() => saved().nodes.map(row => row.type)).toEqual(['image_generation', 'video_generation'])
  await page.locator('.beef-canvas').click({ position: { x: 140, y: 80 } })
  await expect(shelf).toBeVisible()
  await page.keyboard.press('Control+f')
  await expect(page.getByRole('textbox', { name: '搜索画布节点' })).toBeFocused()
  await expect(shelf).toHaveCount(0)
  await expect(page.locator('[data-canvas-node-id]')).toHaveCount(2)
})

test('Tab on the canvas opens node search and preserves keyboard navigation in controls', async ({ page, baseURL }) => {
  await openCanvas(page, baseURL!)
  await page.locator('.beef-canvas').click({ position: { x: 140, y: 80 } })
  await page.keyboard.press('Tab')
  const search = page.getByRole('combobox', { name: '搜索节点类型' })
  await expect(search).toBeFocused()
  await search.fill('音频')
  await search.press('Enter')
  await expect(search).toHaveCount(0)
  await expect(page.locator('[data-node-kind="audio_generation"]')).toHaveCount(1)
  const select = page.getByRole('button', { name: '选择工具' })
  await select.focus()
  await select.press('Tab')
  await expect(page.getByRole('button', { name: '平移工具' })).toBeFocused()
  await expect(search).toHaveCount(0)
})

test('empty canvas keeps creation, import and workflow controls reachable with a short viewport', async ({ page, baseURL }) => {
  await openCanvas(page, baseURL!, { nodes: [], edges: [] })
  const start = page.getByLabel('新建画布快捷入口')
  const actions = start.getByRole('group', { name: '开始创作' })
  await expect(actions.getByRole('button')).toHaveCount(4)
  for (const [width, height] of [[1024, 650], [375, 640], [700, 390]]) {
    await page.setViewportSize({ width, height })
    const tools = page.locator('.sf-canvas-tools')
    await expect.poll(async () => {
      const box = (await start.boundingBox())!
      return (await tools.boundingBox())!.y - box.y - box.height
    }).toBeGreaterThanOrEqual(0)
    for (const button of await start.getByRole('button').all()) await expect(button).toBeInViewport({ ratio: 0.99 })
  }
  await actions.getByRole('button', { name: '图片生成' }).click()
  await expect(page.locator('[data-node-kind="image_generation"]')).toHaveCount(1)
})

test('a blank canvas can build and undo a connected workflow without running it', async ({ page, baseURL }) => {
  const posts: string[] = []
  page.on('request', request => {
    if (request.method() === 'POST' && request.url().includes(workspace)) posts.push(request.url())
  })
  const saved = await openCanvas(page, baseURL!, { nodes: [], edges: [] })
  await page.getByRole('button', { name: '搭建视频工作流' }).click()
  await expect.poll(() => saved().nodes.map(n => n.type)).toEqual(['prompt', 'image_generation', 'video_generation', 'output'])
  const ids = saved().nodes.map(n => n.id)
  expect(saved().edges).toMatchObject([
    { source: ids[0], target: ids[1] },
    { source: ids[1], target: ids[2], role: 'first_frame' },
    { source: ids[2], target: ids[3] },
  ])
  for (const id of ids) await expect(node(page, id)).toBeInViewport({ ratio: 0.99 })
  await page.keyboard.press('Control+z')
  await expect(page.getByLabel('新建画布快捷入口')).toBeVisible()
  expect(posts).toEqual([])
})

test('the toolbar opens the library and the link switch shares the B shortcut preference', async ({ page, baseURL }) => {
  await openCanvas(page, baseURL!)
  const tools = page.getByRole('toolbar', { name: '创作工具' })
  const library = tools.getByRole('button', { name: '素材库', exact: true })
  await expect(library.getByText('素材库')).toBeVisible()
  await library.click()
  await expect(page.getByLabel('搜索素材')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByLabel('搜索素材')).toBeHidden()
  const edge = page.locator('[data-edge-id="first-frame"]')
  await edge.locator('.beef-canvas-edge-hit').dispatchEvent('pointerdown')
  await expect(edge).toHaveClass(/is-selected/)
  await page.getByRole('button', { name: '隐藏连接线' }).click()
  await expect(page.locator('.beef-canvas-edge-group')).toHaveCount(0)
  await page.keyboard.press('Delete')
  await expect(page.locator('.sf-graph-stage')).toHaveAttribute('data-edge-count', '2')
  await page.keyboard.press('b')
  await expectConnections(page)
  await expect(edge).not.toHaveClass(/is-selected/)
  await page.keyboard.press('b')
  await expect(page.locator('.beef-canvas-edge-group')).toHaveCount(0)
  await page.reload()
  await expect(page.getByRole('button', { name: '显示连接线' })).toBeVisible()
  await expect(page.locator('.beef-canvas')).toHaveClass(/is-edges-hidden/)
  await expect(page.locator('.beef-canvas-edge-group')).toHaveCount(0)
  await page.keyboard.press('b')
  await expectConnections(page)
})

test('a failed task can be located from a filtered node list on a narrow tablet', async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 768, height: 640 })
  await openCanvas(page, baseURL!, {
    nodes: graph.nodes.map(n => n.id === 'motion'
      ? { ...n, data: { ...n.data, video_url: undefined, run_state: { status: 'failed', error: '生成超时' } } }
      : n),
  })
  await page.getByLabel('搜索画布节点').fill('便利店')
  const jump = page.getByRole('button', { name: /1 项失败/ })
  await expect(jump).toBeInViewport({ ratio: 0.99 })
  await jump.click()
  await expect(node(page, 'motion').locator('[data-node-selected]')).toHaveAttribute('data-node-selected', 'true')
  await expect(page.getByLabel('搜索画布节点')).toHaveValue('便利店')
  await expect(page.getByRole('button', { name: '快捷键帮助' })).toBeInViewport({ ratio: 0.99 })
  const toolbar = (await page.getByRole('toolbar', { name: '创作工具' }).boundingBox())!
  const prompt = node(page, 'motion').locator('.sf-node-composer')
  await expect.poll(async () => (await prompt.boundingBox())?.x).toBeGreaterThan(toolbar.x + toolbar.width)
  await prompt.locator('.sf-node-composer-send').click({ trial: true })
})

test('organizing the canvas skips text input and is reversible in one step', async ({ page, baseURL }) => {
  await openCanvas(page, baseURL!)
  const position = () => node(page, 'motion').evaluate(el => el.style.transform)
  const before = await position()
  const undo = page.getByRole('button', { name: '撤销', exact: true })
  await page.getByLabel('搜索画布节点').press('Alt+Shift+f')
  await expect(undo).toBeDisabled()
  await page.keyboard.press('Escape')
  await page.keyboard.press('Alt+Shift+f')
  await expect.poll(position).not.toBe(before)
  await undo.click()
  await expect.poll(position).toBe(before)
  await expectConnections(page)
})

async function mockImageDrop(page: Page) {
  let uploads = 0
  await page.route('**/api/v1/assets/upload', route => route.fulfill({ json: { asset: {
    id: 'file-' + ++uploads, title: '雨夜', type: 'image', url: '/comic-styles/hong-kong-cinema.webp',
  } } }))
  const dataTransfer = await page.evaluateHandle(() => {
    const data = new DataTransfer()
    data.items.add(new File(['test'], 'night.webp', { type: 'image/webp' }))
    return data
  })
  return { dataTransfer, uploads: () => uploads }
}

test('dropping files creates assets on the canvas and references only on generation nodes', async ({ page, baseURL }) => {
  const current = await openCanvas(page, baseURL!)
  const { dataTransfer, uploads } = await mockImageDrop(page)
  const stage = page.locator('.beef-canvas')
  const drop = { dataTransfer, clientX: 680, clientY: 240 }
  await stage.dispatchEvent('dragover', drop)
  await expect(page.getByText('松开以导入素材')).toBeVisible()
  await stage.dispatchEvent('dragleave', drop)
  await expect(page.getByText('松开以导入素材')).toBeHidden()
  expect(uploads()).toBe(0)
  await stage.dispatchEvent('dragover', drop)
  await stage.dispatchEvent('drop', drop)
  await expect.poll(() => current().nodes.length).toBe(4)
  expect(current().edges).toHaveLength(2)
  const target = node(page, 'keyframe')
  await target.dispatchEvent('dragover', drop)
  await expect(page.getByText(/松开以添加参考素材/)).toBeVisible()
  await target.dispatchEvent('drop', drop)
  await expect.poll(() => current().edges.length).toBe(3)
  expect(current().edges.at(-1)).toMatchObject({ target: 'keyframe', role: 'reference' })
  expect(uploads()).toBe(2)
  await dataTransfer.dispose()
})

test('dropping a frame respects frame roles and leaves workspace clips read-only', async ({ page, baseURL }) => {
  const clip = { ...graph.nodes[2], id: 'clip', data: { workspace_id: 'one', workspace_source: 'clip' } }
  const current = await openCanvas(page, baseURL!, { nodes: [...graph.nodes, clip] }, '?node=motion')
  const { dataTransfer, uploads } = await mockImageDrop(page)
  await node(page, 'clip').dispatchEvent('drop', { dataTransfer })
  await expect(page.getByText('请在剧本工坊修改片段素材')).toBeVisible()
  const video = node(page, 'motion')
  await expect(video.getByRole('button', { name: '定位首帧 便利店 · 夜景' })).toBeVisible()
  await video.locator('[data-canvas-input-role="first_frame"]').dispatchEvent('drop', { dataTransfer })
  await expect(page.getByText('首帧已有连线，请先断开再替换')).toBeVisible()
  await video.locator('[data-canvas-input-role="tail_frame"]').dispatchEvent('drop', { dataTransfer })
  await expect.poll(() => current().edges.length).toBe(3)
  expect(current().edges.at(-1)).toMatchObject({ target: 'motion', role: 'tail_frame' })
  await expect(video.getByRole('button', { name: /定位尾帧/ })).toBeVisible()
  await video.getByRole('button', { name: '定位首帧 便利店 · 夜景' }).click()
  await expect(node(page, 'keyframe')).toBeInViewport({ ratio: 0.99 })
  await expect(node(page, 'keyframe')).toHaveClass(/is-selected/)
  expect(uploads()).toBe(1)
  await dataTransfer.dispose()
})

test('a previous video supplies continuity while the last image stays independently editable', async ({ page, baseURL }) => {
  const prev = { ...graph.nodes[2], id: 'prev', position: { x: 550, y: 180 }, data: { ...graph.nodes[2].data, label: '上一段' } }
  const current = await openCanvas(page, baseURL!, {
    nodes: [prev, graph.nodes[2]],
    edges: [{ id: 'continue', source: 'prev', target: 'motion', role: 'tail_frame' }],
  }, '?node=motion')
  const { dataTransfer, uploads } = await mockImageDrop(page)
  const video = node(page, 'motion')
  await expect(video.getByRole('button', { name: '定位接戏视频 上一段' })).toBeVisible()
  const preview = video.getByRole('button', { name: '放大参考视频 上一段' })
  await expect(preview.locator('img')).toHaveAttribute('src', /\/thumb\/96\/night-walk.mp4/)
  await preview.hover()
  await expect(page.getByRole('img', { name: '预览 上一段' })).toBeInViewport({ ratio: 0.99 })
  const choose = page.waitForEvent('filechooser')
  await video.getByRole('button', { name: '上传尾帧' }).click()
  await (await choose).setFiles({ name: 'end.webp', mimeType: 'image/webp', buffer: Buffer.from('test') })
  await expect(video.getByRole('button', { name: '定位尾帧 雨夜' })).toBeVisible()
  await expect.poll(() => current().edges.length).toBe(2)
  expect(current().edges[0]).toMatchObject({ source: 'prev', target: 'motion', role: 'tail_frame' })
  expect(current().edges[1]).toMatchObject({ target: 'motion', role: 'tail_frame' })
  expect(uploads()).toBe(1)
  await dataTransfer.dispose()
})

test('connecting to a frame rejects text and occupied slots, while a second image stays a reference', async ({ page, baseURL }) => {
  const extra = { ...graph.nodes[1], id: 'extra', position: { x: 480, y: 460 }, data: { label: '第二张图' } }
  const current = await openCanvas(page, baseURL!, { nodes: [...graph.nodes, extra] }, '?node=motion')
  const video = node(page, 'motion')
  const connect = async (source: string, selector: string) => {
    const dest = (await video.locator(selector).boundingBox())!
    const pointer = { pointerId: 17, clientX: dest.x + dest.width / 2, clientY: dest.y + dest.height / 2 }
    await node(page, source).locator('.beef-node-port-output').dispatchEvent('pointerdown', pointer)
    await page.locator('.beef-canvas').dispatchEvent('pointerup', pointer)
  }
  await connect('story', '[data-canvas-input-role="tail_frame"]')
  await expect(page.getByText('尾帧只能连接图片节点')).toBeVisible()
  await connect('extra', '[data-canvas-input-role="first_frame"]')
  await expect(page.getByText('首帧已有连线，请先断开再替换')).toBeVisible()
  await connect('extra', '.sf-node-preview')
  await expect.poll(() => current().edges.length).toBe(3)
  expect(current().edges[2]).toMatchObject({ source: 'extra', target: 'motion', role: 'reference' })
  await expect(video.getByRole('button', { name: '定位首帧 便利店 · 夜景' })).toBeVisible()
})

test('batch import tracks each file and recovers after a partial failure', async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 360, height: 640 })
  await openCanvas(page, baseURL!, { nodes: [], edges: [] })
  const pending: import('@playwright/test').Route[] = []
  await page.route('**/api/v1/assets/upload', route => { pending.push(route) })
  const files = ['street.webp', '灯火阑珊'.repeat(15) + '.webp']
  await page.getByLabel('导入本地图片视频音频').setInputFiles(
    files.map(name => ({ name, mimeType: 'image/webp', buffer: Buffer.from('test') })),
  )
  const hint = page.locator('.sf-canvas-file-hint')
  const button = page.getByRole('button', { name: '导入素材', exact: true })
  await expect.poll(() => pending.length).toBe(1)
  await expect(hint).toContainText('1 / 2')
  await expect(hint).toContainText(files[0])
  await expect(button).toBeDisabled()
  await pending[0].fulfill({ status: 500, json: { detail: '上传失败' } })
  await expect.poll(() => pending.length).toBe(2)
  await expect(hint).toContainText('2 / 2')
  await expect(hint).toContainText(files[1])
  await expect(hint).toBeInViewport({ ratio: 0.99 })
  expect((await hint.boundingBox())!.height).toBeLessThan(60)
  await pending[1].fulfill({ json: { asset: {
    id: 'second', title: '街灯', type: 'image', url: '/comic-styles/hong-kong-cinema.webp',
  } } })
  await expect(hint).toBeHidden()
  await expect(page.getByText(/已导入 1 个，1 个失败.*street\.webp/)).toBeVisible()
  await expect(page.locator('[data-canvas-node-id]')).toHaveCount(1)
  await expect(button).toBeEnabled()
})

test('batch import from a previous canvas cannot clear the current upload', async ({ page, baseURL }) => {
  const other = { ...project, id: 'canvas-day', title: '清晨' }
  await page.addInitScript(tab => localStorage.setItem('sh.canvasTabs', JSON.stringify([tab])), other)
  await openCanvas(page, baseURL!, { nodes: [], edges: [] })
  await page.route('**/api/v1/projects/canvas-day', route => route.fulfill({ json: { project: other } }))
  await page.route('**/api/v1/projects/canvas-day/canvas', route => route.fulfill({ json: {
    canvas: { ...graph, project: other, nodes: [], edges: [] },
  } }))
  const pending: import('@playwright/test').Route[] = []
  await page.route('**/api/v1/assets/upload', route => { pending.push(route) })
  const input = page.getByLabel('导入本地图片视频音频')
  const hint = page.locator('.sf-canvas-file-hint')
  const image = { mimeType: 'image/webp', buffer: Buffer.from('test') }
  await input.setInputFiles({ ...image, name: 'night.webp' })
  await expect.poll(() => pending.length).toBe(1)
  await page.getByRole('button', { name: '清晨', exact: true }).click()
  await expect(page).toHaveURL(/canvas-day\/canvas/)
  await expect(hint).toBeHidden()
  await expect(page.getByRole('button', { name: '导入文件' })).toBeEnabled()
  await input.setInputFiles({ ...image, name: 'day.webp' })
  await expect.poll(() => pending.length).toBe(2)
  await pending[0].fulfill({ status: 500, json: { detail: '上传失败' } })
  await expect(hint).toContainText('day.webp')
  await pending[1].fulfill({ json: { asset: { id: 'day', title: '日出', type: 'image', url: '/comic-styles/hong-kong-cinema.webp' } } })
  await expect(page.locator('[data-canvas-node-id]')).toHaveCount(1)
  await expect(hint).toBeHidden()
  await expect(page.getByText(/night\.webp/)).toHaveCount(0)
})

test('a failed import releases its controls and retry can be undone', async ({ page, baseURL }) => {
  await openCanvas(page, baseURL!, { nodes: [], edges: [] })
  const { dataTransfer, uploads } = await mockImageDrop(page)
  await page.route('**/api/v1/assets/upload', route => route.fulfill({ status: 500, json: { detail: '上传失败' } }), { times: 1 })
  const start = page.getByLabel('新建画布快捷入口')
  await expect(start.getByRole('button')).toHaveCount(7)
  await expect(start.getByRole('button', { name: '剧本工坊' })).toBeVisible()
  const stage = page.locator('.beef-canvas')
  await stage.dispatchEvent('drop', { dataTransfer })
  await expect(page.getByText(/night.webp/)).toBeVisible()
  await expect(start.getByRole('button', { name: '导入文件' })).toBeEnabled()
  await stage.dispatchEvent('drop', { dataTransfer })
  await expect(page.locator('[data-canvas-node-id]')).toHaveCount(1)
  await page.getByRole('button', { name: '撤销', exact: true }).click()
  await expect(start).toBeVisible()
  expect(uploads()).toBe(1)
  await dataTransfer.dispose()
})

test('workspace video opens a multiline prompt with its inline scene image before focus', async ({ page, baseURL }) => {
  const id = 'workspace-video:clip:shot-1'
  const scene = '林老头土屋堂屋'
  const prompt = `Scene: @${scene}\n斜阳透过门缝照亮木桌。` + '\n镜头缓慢推进，林老头从桌上拿起茶碗。'.repeat(30)
  await openCanvas(page, baseURL!, {
    nodes: [
      { id: 'asset:scene', type: 'project_asset', position: { x: 0, y: 80 },
        data: { label: scene, asset_kind: 'scene', asset_url: '/comic-styles/cinematic-realism.webp' } },
      { id, type: 'video_generation', position: { x: 550, y: 80 },
        data: { label: '堂屋', workspace_id: 'shot-1', workspace_source: 'clip', prompt, params: { ratio: '16:9' } } },
    ],
    edges: [{ id: 'scene-ref', source: 'asset:scene', target: id, role: 'reference' }],
  }, `?node=${encodeURIComponent(id)}`)
  const video = node(page, id)
  const collapse = video.getByRole('button', { name: '收起提示词' })
  const input = video.getByRole('textbox', { name: '视频提示词' })
  await expect(collapse).toBeVisible()
  await expect(input).not.toBeFocused()
  await expect.poll(() => input.evaluate(el => el.clientHeight / parseFloat(getComputedStyle(el).lineHeight))).toBeGreaterThan(3)
  const image = input.locator('img')
  await expect(image).toBeVisible()
  await expect.poll(() => image.evaluate(el => (el as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)
  await image.hover()
  await expect(page.getByRole('img', { name: `预览 ${scene}` })).toBeVisible()
  await expect(video.locator('.sf-node-composer-send')).toBeInViewport({ ratio: 0.99 })
  await collapse.click()
  await video.getByRole('button', { name: '放大提示词编辑' }).click()
  await expect(collapse).toBeVisible()
  await expect(image).toBeVisible()
  const clip = { prompt, version: 1 }
  await page.route('**/api/v1/projects/canvas-night/clips/shot-1', route => {
    if (route.request().method() === 'PATCH') {
      clip.prompt = route.request().postDataJSON().prompt
      clip.version++
    }
    return route.fulfill({ json: { clip } })
  })
  await input.focus()
  await input.press('Control+End')
  await page.keyboard.insertText('停在茶碗特写。')
  await input.blur()
  await expect.poll(() => clip.prompt).toBe(prompt + '停在茶碗特写。')
  await expect(image).toHaveCount(1)
  await page.keyboard.press('Escape')
  await expect(input).toHaveCount(0)
  await video.click({ position: { x: 45, y: 45 } })
  await expect(collapse).toBeVisible()
  await expect(image).toBeInViewport()
  await expect(input).toContainText('停在茶碗特写。')
})

test('image tools leave the upload and prompt buttons usable near the top of a tablet', async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 768, height: 640 })
  await openCanvas(page, baseURL!, { viewport: { x: -120, y: 0, zoom: 0.5 } })
  const image = node(page, 'keyframe')
  const tools = image.getByRole('toolbar', { name: '图片工具' })
  await image.click({ position: { x: 90, y: 52 } })
  await expect(tools).toBeInViewport({ ratio: 0.99 })
  await image.getByRole('button', { name: '上传参考素材' }).click({ trial: true, timeout: 3000 })
  await image.getByRole('button', { name: '放大提示词编辑' }).click({ trial: true, timeout: 3000 })
  await page.keyboard.press('Shift+f')
  await expect.poll(async () => {
    const bar = (await tools.boundingBox())!
    return (await image.boundingBox())!.y - bar.y - bar.height
  }).toBeGreaterThan(20)
  await expect(tools).toBeInViewport({ ratio: 0.99 })
  await image.getByRole('button', { name: '放大提示词编辑' }).click({ trial: true })
})

test('the enlarged prompt fits between the node rail and canvas edge on a tablet', async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 920, height: 680 })
  await openCanvas(page, baseURL!, {}, '?node=motion')
  const video = node(page, 'motion')
  await video.getByRole('button', { name: '放大提示词编辑' }).click()
  const editor = video.locator('.sf-node-composer.is-text-expanded')
  await expect(editor).toBeInViewport({ ratio: 0.99 })
  const stage = (await page.locator('.sf-graph-stage').boundingBox())!
  const bounds = (await editor.boundingBox())!
  expect(bounds.x).toBeGreaterThanOrEqual(stage.x)
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(stage.x + stage.width)
  await editor.locator('.sf-node-composer-send').click({ trial: true })
})

test('cancelling a connection over empty space leaves no creation menu', async ({ page, baseURL }) => {
  await openCanvas(page, baseURL!)
  const canvas = page.locator('.beef-canvas')
  const bounds = (await canvas.boundingBox())!
  const pointer = { pointerId: 12, clientX: bounds.x + bounds.width / 2, clientY: bounds.y + 100 }
  await node(page, 'keyframe').locator('.beef-node-port-output').dispatchEvent('pointerdown', {
    ...pointer, clientY: pointer.clientY + 200,
  })
  await canvas.dispatchEvent('pointermove', pointer)
  await expect(canvas).toHaveClass(/is-connecting/)
  await canvas.dispatchEvent('pointercancel', pointer)
  await expect(canvas).not.toHaveClass(/is-connecting/)
  await expect(page.locator('.sf-canvas-add-menu')).toHaveCount(0)
})

test('Escape cancels both a node drag and a connection before mouse release', async ({ page, baseURL }) => {
  await openCanvas(page, baseURL!)
  const card = node(page, 'keyframe')
  const box = (await card.boundingBox())!
  const canvas = page.locator('.beef-canvas')
  await page.mouse.move(box.x + 35, box.y + 50)
  await page.mouse.down()
  await page.mouse.move(box.x + 120, box.y + 80, { steps: 4 })
  await expect(card).toHaveClass(/is-dragging/)
  await page.keyboard.press('Escape')
  await expect(card).not.toHaveClass(/is-dragging/)
  await page.mouse.up()
  expect((await card.boundingBox())!.x).toBeCloseTo(box.x, 0)
  const pointer = { pointerId: 4, clientX: box.x, clientY: box.y - 160 }
  await card.locator('.beef-node-port-output').dispatchEvent('pointerdown', { ...pointer, clientY: box.y })
  await canvas.dispatchEvent('pointermove', pointer)
  await expect(canvas).toHaveClass(/is-connecting/)
  await page.keyboard.press('Escape')
  await expect(canvas).not.toHaveClass(/is-connecting/)
  await canvas.dispatchEvent('pointerup', pointer)
  await expect(page.locator('.sf-canvas-add-menu')).toHaveCount(0)
  await expectConnections(page)
})

test('losing focus during a drag restores the card and its edges', async ({ page, baseURL }) => {
  await openCanvas(page, baseURL!)
  const card = node(page, 'keyframe')
  const box = (await card.boundingBox())!
  const edge = path(page, 'first-frame')
  const original = await edge.getAttribute('d')
  await page.mouse.move(box.x + 50, box.y + 50)
  await page.mouse.down()
  await page.mouse.move(box.x + 80, box.y + 170, { steps: 8 })
  await expect(edge).not.toHaveAttribute('d', original!)
  await page.evaluate(() => window.dispatchEvent(new Event('blur')))
  await expect(card).not.toHaveClass(/is-dragging/)
  await page.mouse.up()
  await expect(edge).toHaveAttribute('d', original!)
  expect((await card.boundingBox())!.y).toBeCloseTo(box.y, 0)
})

async function moveKeyframe(page: Page) {
  const box = (await node(page, 'keyframe').boundingBox())!
  await page.mouse.move(box.x + 50, box.y + 50)
  await page.mouse.down()
  await page.mouse.move(box.x + 80, box.y + 170, { steps: 8 })
  await page.mouse.up()
}

test('dragging a selected image down keeps its composer above the zoom controls', async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 1366, height: 768 })
  await openCanvas(page, baseURL!)
  const card = node(page, 'keyframe')
  await card.click({ position: { x: 50, y: 50 } })
  await moveKeyframe(page)
  const editor = card.locator('.sf-node-composer')
  const bar = page.locator('.sf-canvas-tools')
  await expect.poll(async () => {
    const box = (await editor.boundingBox())!
    return (await bar.boundingBox())!.y - (box.y + box.height)
  }, { timeout: 2500 }).toBeGreaterThan(0)
  const preview = (await card.locator('.sf-node-preview').boundingBox())!
  const panel = (await editor.boundingBox())!
  expect(panel.y + panel.height).toBeLessThan(preview.y)
  await editor.locator('.sf-node-composer-send').click({ trial: true })
})

test('undo during an in-flight save persists the restored layout', async ({ page, baseURL }) => {
  const saved = await openCanvas(page, baseURL!)
  const requests: import('@playwright/test').Route[] = []
  await page.route('**/api/v1/projects/canvas-night/canvas*', route => {
    if (route.request().method() === 'PUT') {
      requests.push(route)
      if (requests.length === 1) return
    }
    return route.fallback()
  })
  const original = await path(page, 'first-frame').getAttribute('d')
  await moveKeyframe(page)
  await expect.poll(() => requests.length).toBe(1)
  await page.getByRole('button', { name: '撤销', exact: true }).click()
  await expect(path(page, 'first-frame')).toHaveAttribute('d', original!)
  await requests[0].fallback()
  await expect.poll(() => saved().revision).toBe(3)
  expect(saved().nodes.find(n => n.id === 'keyframe')?.position).toEqual(graph.nodes[1].position)
  expect(requests.map(r => r.request().postDataJSON().revision)).toEqual([1, 2])
})

test('a failed project switch shows recovery without the previous canvas or title', async ({ page, baseURL }) => {
  const other = { ...project, id: 'canvas-day', title: '清晨' }
  await page.addInitScript(tab => localStorage.setItem('sh.canvasTabs', JSON.stringify([tab])), other)
  await openCanvas(page, baseURL!)
  await page.route('**/api/v1/projects/canvas-day', route => route.fulfill({ json: { project: other } }))
  await page.route('**/api/v1/projects/canvas-day/canvas', route =>
    route.fulfill({ status: 503, json: { detail: '清晨项目暂时不可用' } }))
  const tab = page.getByRole('button', { name: '清晨', exact: true })
  await tab.click()
  await expect(page.locator('.sf-canvas-load-error')).toContainText('画布没读出来')
  await expect(page.locator('[data-canvas-node-id]')).toHaveCount(0)
  await expect(tab).toBeVisible()
  await page.route('**/api/v1/projects/canvas-day/canvas', route =>
    route.fulfill({ json: { canvas: { ...graph, project: other, nodes: [graph.nodes[0]], edges: [] } } }))
  await page.getByRole('button', { name: '重新读取' }).click()
  await expect(page.locator('[data-canvas-node-id]')).toHaveCount(1)
  await expect(tab).toBeVisible()
})

test('switching tabs keeps unsaved work on screen until a failed save can be retried', async ({ page, baseURL }) => {
  const other = { ...project, id: 'canvas-day', title: '清晨' }
  await page.addInitScript(tab => localStorage.setItem('sh.canvasTabs', JSON.stringify([tab])), other)
  const saved = await openCanvas(page, baseURL!)
  await page.route('**/api/v1/projects/canvas-day', route => route.fulfill({ json: { project: other } }))
  let blocked = true
  await page.route('**/api/v1/projects/canvas-night/canvas*', route =>
    blocked && route.request().method() === 'PUT'
      ? route.fulfill({ status: 503, json: { detail: '暂时无法保存' } })
      : route.fallback())
  await page.route('**/api/v1/projects/canvas-day/canvas', route =>
    route.fulfill({ json: { canvas: { ...graph, project: other, nodes: [], edges: [] } } }))
  await moveKeyframe(page)
  const tab = page.getByRole('button', { name: '清晨', exact: true })
  await tab.click()
  await expect(page.locator('.sh-tab-dot.error')).toBeVisible()
  await expect(page).toHaveURL(/canvas-night\/canvas/)
  await expect(node(page, 'keyframe')).toBeVisible()
  blocked = false
  await tab.click()
  await expect(page).toHaveURL(/canvas-day\/canvas/)
  expect(saved().nodes.find(n => n.id === 'keyframe')?.position.y).toBeGreaterThan(100)
})

test('a same project link focuses the target without reloading unsaved edits', async ({ page, baseURL }) => {
  const saved = await openCanvas(page, baseURL!)
  let reads = 0
  await page.route('**/api/v1/projects/canvas-night/canvas*', route => {
    if (route.request().method() === 'GET') reads += 1
    return route.fallback()
  })
  await moveKeyframe(page)
  await page.evaluate(() => {
    history.pushState(null, '', '?node=motion')
    window.dispatchEvent(new PopStateEvent('popstate'))
  })
  await expect(node(page, 'motion')).toHaveClass(/is-selected/)
  expect(reads).toBe(0)
  await expect.poll(() => saved().nodes.find(n => n.id === 'keyframe')?.position.y).toBeGreaterThan(100)
})

test('a version conflict needs explicit confirmation before overwriting a newer canvas', async ({ page, baseURL }) => {
  const saved = await openCanvas(page, baseURL!)
  const revisions: number[] = []
  await page.route('**/api/v1/projects/canvas-night/canvas*', route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: { canvas: { ...graph, revision: 7 } } })
    const revision = route.request().postDataJSON().revision
    revisions.push(revision)
    if (revision !== 7) return route.fulfill({ status: 409, json: { detail: '画布已更新' } })
    return route.fallback()
  })
  await moveKeyframe(page)
  const resolve = page.getByRole('button', { name: '用本页覆盖' })
  await expect(resolve).toBeVisible()
  expect(revisions).toEqual([1])
  await resolve.click()
  await page.getByRole('button', { name: '确认覆盖' }).click()
  await expect(resolve).toBeHidden()
  expect(revisions).toEqual([1, 7])
  expect(saved().nodes.find(n => n.id === 'keyframe')?.position.y).toBeGreaterThan(100)
})

test('a completed run cannot dismiss a pending conflict and reload requires confirmation', async ({ page, baseURL }) => {
  const running = graph.nodes.map(n => n.id !== 'motion' ? n : {
    ...n, data: { ...n.data, run_state: { run_id: 'running', status: 'running' } },
  })
  await openCanvas(page, baseURL!, { nodes: running })
  let finished = false
  let reads = 0
  const writes: number[] = []
  await page.route('**/api/v1/projects/canvas-night/canvas/runs/running', route =>
    route.fulfill({ json: { run: { id: 'running', status: finished ? 'succeeded' : 'running', nodes: [] } } }))
  await page.route('**/api/v1/projects/canvas-night/canvas*', route => {
    if (route.request().method() === 'GET') {
      reads++
      return route.fulfill({ json: { canvas: { ...graph, revision: 9, nodes: [graph.nodes[0]], edges: [] } } })
    }
    writes.push(route.request().postDataJSON().revision)
    return route.fulfill({ status: 409, json: { detail: '画布已更新' } })
  })
  await moveKeyframe(page)
  const reload = page.getByRole('button', { name: '读取新版' })
  await expect(reload).toBeVisible()
  finished = true
  await expect.poll(() => reads).toBeGreaterThan(0)
  await reload.click()
  await page.getByRole('button', { name: '取消', exact: true }).click()
  await expect(node(page, 'keyframe')).toBeVisible()
  await expect(reload).toBeVisible()
  await reload.click()
  await page.getByRole('button', { name: '确认读取' }).click()
  await expect(page.locator('[data-canvas-node-id]')).toHaveCount(1)
  await expect(reload).toBeHidden()
  expect(writes).toEqual([1])
})

test('closing the current tab after a slow save never reopens another closed tab', async ({ page, baseURL }) => {
  const tabs = [{ id: 'dawn', title: '日出' }, { id: 'day', title: '白天' }]
  await page.addInitScript(items => localStorage.setItem('sh.canvasTabs', JSON.stringify(items)), tabs)
  await openCanvas(page, baseURL!)
  const writes: import('@playwright/test').Route[] = []
  await page.route('**/api/v1/projects/canvas-night/canvas*', route => {
    if (route.request().method() === 'PUT') writes.push(route)
    else return route.fallback()
  })
  await page.route('**/api/v1/projects/dawn', route => route.fulfill({ json: { project: tabs[0] } }))
  await page.route('**/api/v1/projects/dawn/canvas', route =>
    route.fulfill({ json: { canvas: { ...graph, project: tabs[0], nodes: [], edges: [] } } }))
  await moveKeyframe(page)
  await page.getByRole('button', { name: '关闭 雨夜街角' }).click()
  await expect.poll(() => writes.length).toBe(1)
  await page.getByRole('button', { name: '关闭 白天' }).click()
  await expect(page.getByRole('button', { name: '关闭 白天' })).toHaveCount(0)
  await writes[0].fallback()
  await expect(page).toHaveURL(/dawn\/canvas/)
  await expect(page.getByRole('tab')).toHaveCount(1)
  expect(writes).toHaveLength(1)
})

test('moving the middle node preserves both connections and prompts across reload', async ({ page, baseURL }) => {
  const saved = await openCanvas(page, baseURL!)
  const card = node(page, 'keyframe')
  const original = await path(page, 'first-frame').getAttribute('d')
  await moveKeyframe(page)
  await expect(path(page, 'first-frame')).not.toHaveAttribute('d', original!)
  await expect.poll(() => saved().nodes.find(n => n.id === 'keyframe')?.position.y).toBeGreaterThan(100)
  for (const { id, type, data } of graph.nodes) {
    expect(saved().nodes.find(n => n.id === id)).toMatchObject({ type, data })
  }
  expect(saved().edges).toMatchObject(graph.edges)
  const moved = saved().nodes.find(n => n.id === 'keyframe')!.position
  await page.reload()
  await expect.poll(() => card.evaluate(el => {
    const transform = new DOMMatrixReadOnly(getComputedStyle(el).transform)
    return { x: transform.m41, y: transform.m42 }
  })).toEqual(moved)
  await expectConnections(page)
})

test.describe('mobile canvas', () => {
  test.use({ viewport: { width: 391, height: 844 }, isMobile: true, hasTouch: true })

  test('library selection stays removable and can be added on a small screen', async ({ page, baseURL }) => {
    await page.setViewportSize({ width: 360, height: 640 })
    await openCanvas(page, baseURL!, { nodes: [], edges: [] })
    const items = ['便利店的招牌', '雨中的行人', '安静的街角'].map(title => ({
      id: title, project_id: project.id, title, type: 'image', url: '/comic-styles/hong-kong-cinema.webp',
    }))
    await page.route('**/api/v1/assets?*', route => route.fulfill({ json: { items, total: items.length } }))
    await page.getByRole('toolbar', { name: '创作工具' }).getByRole('button', { name: '素材库' }).tap()
    for (const item of items) await page.getByRole('option', { name: new RegExp(item.title) }).tap()
    const selected = page.getByRole('group', { name: '已选素材' })
    await expect(selected.getByRole('button')).toHaveCount(3)
    await selected.getByRole('button', { name: /安静的街角/ }).tap()
    const add = page.getByRole('button', { name: '添加 2 个' })
    await expect(add).toBeInViewport({ ratio: 0.99 })
    await add.tap()
    await expect(page.locator('[data-canvas-node-id]')).toHaveCount(2)
    await expect(page.getByRole('button', { name: '所选节点操作' })).toBeInViewport({ ratio: 0.99 })
  })

  test('opening a long clip leaves the video tools below the mobile canvas tools', async ({ page, baseURL }) => {
    const motion = graph.nodes[2]
    await openCanvas(page, baseURL!, {
      nodes: [{ ...motion, data: { ...motion.data, workspace_id: 'shot', workspace_source: 'clip',
        prompt: '傍晚，镜头缓缓推近。\n'.repeat(30) } }],
      edges: [],
    }, '?node=motion')
    const tools = (await page.getByRole('toolbar', { name: '创作工具' }).boundingBox())!
    const video = node(page, 'motion')
    await expect(video.getByRole('button', { name: '收起提示词' })).toBeVisible()
    await expect.poll(async () => (await video.getByRole('toolbar', { name: '视频工具' }).boundingBox())?.y)
      .toBeGreaterThanOrEqual(tools.y + tools.height)
    await expect(video.locator('.sf-node-composer-send')).toBeInViewport({ ratio: 0.99 })
  })

  test('each media composer and its send button fit on a narrow screen', async ({ page, baseURL }) => {
    await openCanvas(page, baseURL!, { viewport: { x: 82, y: 260, zoom: 0.2 } })
    for (const id of ['motion', 'keyframe']) {
      await node(page, id).tap()
      const composer = node(page, id).locator('.sf-node-composer')
      await expect(composer).toBeInViewport({ ratio: 0.99 })
      await expect(composer.locator('.sf-node-composer-send')).toBeInViewport({ ratio: 0.99 })
      await page.keyboard.press('Escape')
    }
  })

  test('mobile controls leave room for creation and view options', async ({ page, baseURL }) => {
    await openCanvas(page, baseURL!, { nodes: [], edges: [] })
    const tools = (await page.getByRole('toolbar', { name: '创作工具' }).boundingBox())!
    expect(tools.y + tools.height).toBeLessThan((await page.getByLabel('新建画布快捷入口').boundingBox())!.y)
    for (const button of await page.locator('.sf-canvas-tools button:visible, .sf-canvas-empty button').all()) {
      await expect(button).toBeInViewport({ ratio: 0.99 })
    }
    await page.getByRole('button', { name: '画布设置' }).tap()
    await page.getByRole('button', { name: '网格点' }).tap()
    await expect(page.getByRole('button', { name: '网格点' })).toHaveAttribute('aria-pressed', 'false')
    await page.keyboard.press('Escape')
    await expect(page.getByRole('button', { name: '网格点' })).toBeHidden()
    await page.getByRole('button', { name: '视频生成', exact: true }).tap()
    await expect(page.locator('.sf-node-composer-send')).toBeInViewport({ ratio: 0.99 })
  })
})

test('overview folds automatic asset references and reveals only the selected connections', async ({ page, baseURL }) => {
  await openCanvas(page, baseURL!, {
    viewport: { x: 120, y: 240, zoom: 0.29 },
    nodes: [...graph.nodes, { ...graph.nodes[2], id: 'next', position: { x: 1730, y: 280 },
      data: { ...graph.nodes[2].data, merged_from: ['motion'] } }],
    edges: [
      { id: 'workspace-edge:a:motion', source: 'keyframe', target: 'motion', role: 'reference' },
      { id: 'ep-ref:a:next', source: 'keyframe', target: 'next', role: 'reference' },
      { id: 'manual', source: 'story', target: 'motion', role: 'reference' },
      { id: 'workspace-tail:motion:next', source: 'motion', target: 'next', role: 'tail_frame' },
    ],
  })
  const edge = (id: string) => page.locator('[data-edge-id="' + id + '"]')
  const first = edge('workspace-edge:a:motion')
  const second = edge('ep-ref:a:next')
  await expect(first).toHaveCSS('display', 'none')
  await expect(second).toHaveCSS('display', 'none')
  await expect(edge('manual')).toBeVisible()
  await expect(edge('workspace-tail:motion:next')).toBeVisible()
  await node(page, 'motion').click()
  await expect(first).toBeVisible()
  await expect(second).toHaveCSS('display', 'none')
  const derived = page.locator('[data-link-id="link:merge:motion:next"]')
  await expect(derived).toBeVisible()
  await page.keyboard.press('b')
  await expect(page.locator('.beef-canvas-edge-group, .beef-canvas-link')).toHaveCount(0)
  await page.keyboard.press('b')
  await expect(derived).toBeVisible()
  await expect(first).toBeVisible()
  await expect(first).toHaveClass(/is-node-related/)
  await expect(second).toHaveClass(/is-dimmed/)
  await page.getByRole('slider', { name: '缩放比例' }).fill('50')
  await expect(second).toBeVisible()
})

for (const projected of [true, false]) {
  test(`pasting a ${projected ? 'workspace' : 'storyboard'} clip at the menu keeps a local editable copy`, async ({ page, baseURL }) => {
    const id = projected ? 'workspace-video:clip:shot' : 'ep-video:shot'
    const prompt = '雨后街角。'
    const binding = projected
      ? { workspace_id: 'shot', workspace_source: 'clip', workspace_prompt: prompt, workspace_fragment_ids: ['f'] }
      : { story_clip_id: 'shot', story_project_id: 'origin', story_prompt_serialized: prompt, story_prompt_raw: prompt }
    const source = { ...graph.nodes[2], id, position: { x: 100, y: 60 }, data: { ...graph.nodes[2].data, prompt, ...binding } }
    const viewport = { x: 60, y: 140, zoom: 0.75 }
    const saved = await openCanvas(page, baseURL!, { nodes: [source], edges: [], viewport })
    const writes: string[] = []
    await page.route('**/api/v1/projects/*/clips/shot', route => {
      if (route.request().method() === 'PATCH') writes.push(route.request().url())
      return route.fulfill({ json: { clip: { prompt, version: 1 } } })
    })
    await node(page, id).click({ button: 'right', position: { x: 50, y: 50 } })
    await page.getByRole('menuitem', { name: /复制节点/ }).click()
    const canvas = (await page.locator('.beef-canvas').boundingBox())!
    await page.mouse.click(canvas.x + 660, canvas.y + 260, { button: 'right' })
    await page.getByRole('menuitem', { name: /粘贴/ }).click()
    const copy = page.locator('[data-canvas-node-id].is-selected')
    await expect(copy.locator('.sf-node-preview.output')).toBeVisible()
    const input = copy.getByRole('textbox', { name: '视频提示词' })
    await input.focus()
    await input.press('Control+End')
    await page.keyboard.insertText('只改副本。')
    await input.blur()
    const clone = () => saved().nodes.find(item => item.id !== id)
    await expect.poll(() => clone()?.data.prompt).toBe(prompt + '只改副本。')
    expect(clone()?.position).toEqual({ x: 800, y: 160 })
    expect(Object.keys(clone()!.data).filter(key => /^(story_|workspace_)/.test(key))).toEqual([])
    expect(saved().nodes.find(item => item.id === id)?.data).toMatchObject({ prompt, ...binding })
    expect(writes).toEqual([])
  })
}

test('repeated keyboard paste leaves each copy visible without covering the source', async ({ page, baseURL }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, 'clipboard', {
    value: { writeText: async () => undefined },
  }))
  const saved = await openCanvas(page, baseURL!, { nodes: [graph.nodes[1]], edges: [], viewport: { x: 0, y: 80, zoom: 0.64 } })
  await node(page, 'keyframe').click({ position: { x: 50, y: 50 } })
  await page.keyboard.press('Control+c')
  for (const count of [2, 3]) {
    await page.evaluate(() => document.body.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true })))
    await expect.poll(() => saved().nodes.length).toBe(count)
    await expect(page.locator('.beef-canvas-node.is-selected')).toBeInViewport({ ratio: 0.99 })
  }
  const [original, first, second] = saved().nodes
  expect(first.position.y).toBeGreaterThanOrEqual(original.position.y + 270)
  expect(second.position.y).toBeGreaterThanOrEqual(first.position.y + 270)
})

test('external text pasted through the canvas menu respects the clicked location', async ({ page, baseURL }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, 'clipboard', {
    value: { readText: async () => '雨后街角。' },
  }))
  const saved = await openCanvas(page, baseURL!, { nodes: [graph.nodes[0]], edges: [], viewport: { x: 60, y: 140, zoom: 0.75 } })
  const canvas = (await page.locator('.beef-canvas').boundingBox())!
  await page.mouse.click(canvas.x + 660, canvas.y + 260, { button: 'right' })
  await page.getByRole('menuitem', { name: /粘贴/ }).click()
  await expect.poll(() => saved().nodes.find(item => item.data.prompt === '雨后街角。')?.position).toEqual({ x: 800, y: 160 })
})
