import { expect, test, type Page } from '@playwright/test'
import type { CanvasGraphDocument } from '../src/lib/types'
import { silentTrack } from './silentTrack'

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
    return url.origin === new URL(baseURL).origin ? route.fallback() : route.abort()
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

test('a fresh library canvas fits tall media without covering the next row', async ({ page, baseURL }) => {
  await page.route('**/local-*.png*', route => route.fulfill({
    contentType: 'image/svg+xml',
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="480"><rect width="120" height="480" fill="blue"/></svg>',
  }))
  const nodes = Array.from({ length: 4 }, (_, i) => ({
    id: 'asset-' + i, type: 'project_asset' as const,
    data: { label: '参考图 ' + i, asset_kind: 'image', asset_id: String(i), asset_url: '/static/local-' + i + '.png',
      params: { ratio: '1:4' }, library_source: { label: '素材库', asset_id: String(i) } },
    position: { x: i % 2 * 540, y: Math.floor(i / 2) * 660 },
  }))
  await openCanvas(page, baseURL!, { nodes, edges: [], revision: 0 })
  const upper = node(page, 'asset-0')
  const lower = node(page, 'asset-2')
  await expect(lower).toBeVisible()
  await expect.poll(() => upper.locator('img').first().evaluate(el => (el as HTMLImageElement).naturalWidth)).toBe(120)
  await expect.poll(async () => {
    const a = await upper.boundingBox()
    const b = await lower.boundingBox()
    return a && b && b.y - a.y - a.height
  }).toBeGreaterThan(4)
  await expect(upper).toBeInViewport()
  await expect(lower).toBeInViewport()
})

const twoActorShot: Partial<CanvasGraphDocument> = {
  nodes: [
    ...graph.nodes.slice(0, 2),
    ...['林默', '叶青', '街角', '雨伞'].map((label, i) => ({
      id: 'ref' + i, type: 'image_generation' as const, position: { x: 20, y: -300 * (i + 1) },
      data: { label, production_role: ['character', 'character', 'scene', 'prop'][i] },
    })),
    { id: 'audio', type: 'audio_generation', position: { x: 10, y: 460 }, data: { label: '旧配音' } },
    { id: 'shot', type: 'video_generation', position: { x: 1100, y: 180 },
      data: {
        label: '街角重逢', prompt: '镜头跟随。\n场景（ext）：街角\n在场角色：林默、叶青。\n台词（林默）：许久不见。',
        model_str: 'demo:video', params: {
          scene: '街角', scene_key: 'ext', scene_time: '深夜', characters: ['林默', '叶青'], speaker: '林默', dialogue: '许久不见。',
          props: ['雨伞'], duration: 6, ratio: '16:9', resolution: '720p', generate_audio: true, audio_mode: 'dialogue',
          audio_start_seconds: 5, continuity_notes: '林默递出信封', seed: 32,
        },
      } },
  ],
  edges: [
    { id: 'frame', source: 'keyframe', target: 'shot', role: 'first_frame' },
    { id: 'upstream', source: 'story', target: 'shot' },
    { id: 'voice', source: 'audio', target: 'shot', role: 'singing' },
    ...['ref0', 'ref1', 'ref2', 'ref3'].map(source => ({ id: source + '-shot', source, target: 'shot', role: 'reference' as const })),
  ],
}

for (const clicks of [1, 2]) {
  test('AI assistant respects ' + clicks + ' clicks while the canvas module loads', async ({ page, baseURL }) => {
    let resume!: () => void
    const paused = new Promise<void>(resolve => { resume = resolve })
    await page.route(/\/ProjectCanvas(?:-[\w-]+\.js|\.tsx)(?:\?.*)?$/, async route => {
      await paused
      await route.continue()
    })
    const loading = openCanvas(page, baseURL!)
    const entry = page.getByRole('button', { name: 'AI 助手', exact: true })
    try {
      await expect(entry).toBeVisible()
      await expect(page.locator('.sf-graph-stage')).toHaveCount(0)
      for (let i = 0; i < clicks; i++) await entry.click()
    } finally {
      resume()
      await loading
    }
    const assistant = page.getByRole('complementary', { name: 'AI 助手' })
    if (clicks === 1) {
      await expect(assistant.getByRole('textbox')).toBeVisible({ timeout: 3000 })
      await expect(entry).toHaveAttribute('aria-pressed', 'true')
      await entry.click()
    }
    await expect(assistant).toHaveCount(0)
    await expect(entry).toHaveAttribute('aria-pressed', 'false')
  })
}

test('canvas editing and review stay reachable beside the assistant', async ({ page, baseURL }) => {
  await openCanvas(page, baseURL!, twoActorShot, '?node=shot')
  const assistant = page.getByRole('complementary', { name: 'AI 助手' })
  const review = page.getByRole('button', { name: '连戏检查' })
  const composer = node(page, 'shot').locator('.sf-node-composer')
  await page.getByRole('button', { name: 'AI 助手', exact: true }).click()
  await expect(assistant).toBeVisible()
  for (const width of [1536, 1280, 1160, 1024, 800, 768, 1366]) {
    await page.setViewportSize({ width, height: 768 })
    await expect.poll(async () => {
      const rect = await composer.boundingBox()
      const tools = await page.locator('.sf-canvas-tools').boundingBox()
      const panel = await assistant.boundingBox()
      return !!rect && !!tools && !!panel && rect.x >= 0 && Math.max(rect.x + rect.width, tools.x + tools.width) <= panel.x + 1
    }, { message: 'docked width ' + width, timeout: 2500 }).toBe(true)
    await review.click({ trial: true })
    await composer.locator('.sf-node-composer-send').click({ trial: true })
  }
  await assistant.getByRole('button', { name: '收起为浮窗' }).click()
  await page.setViewportSize({ width: 960, height: 650 })
  await page.getByRole('button', { name: '快捷键帮助' }).click({ trial: true })
  await assistant.getByRole('button', { name: '展开到侧栏' }).click()
  await expect(page.getByRole('complementary', { name: '画布节点导航' })).toHaveCount(0)
  await page.keyboard.press('Control+f')
  await expect(page.getByLabel('搜索画布节点')).toBeFocused()
  await expect(assistant).toHaveCount(0)
})

test('review and zoom fit the smallest video canvas', async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 320, height: 640 })
  await openCanvas(page, baseURL!, twoActorShot, '?node=shot')
  const tools = page.locator('.sf-canvas-tools')
  expect(await tools.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  const slider = page.getByRole('slider', { name: '缩放比例' })
  expect((await slider.boundingBox())?.width).toBeGreaterThanOrEqual(56)
  await page.getByRole('button', { name: '连戏检查' }).click({ trial: true })
  await page.getByRole('button', { name: '缩放与定位' }).click()
  await expect(page.getByRole('group', { name: '缩放选项' })).toBeInViewport({ ratio: 0.99 })
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: '画布设置' }).click()
  await page.getByRole('button', { name: '快捷键帮助' }).click()
  await expect(page.getByRole('dialog', { name: /快捷键/ })).toBeVisible()
})

test('canvas cut review uses real neighbours, keeps filter gaps and locates the incoming shot', async ({ page, baseURL }) => {
  const shots = ['门前', '站台', '空镜', '雨夜赶车 · 她放下手里的购物袋，靠窗坐下，终于长舒了一口气', '车窗', '列车驶离'].map((label, i) => ({
    id: 'shot' + i, type: 'video_generation' as const, position: { x: 100 + 530 * i, y: 100 },
    data: { label, prompt: label, video_url: i === 2 ? undefined : '/static/cut-' + i + '.mp4' },
  }))
  await page.route('**/cut-*.mp4', r => r.fulfill({ contentType: 'audio/wav',
    headers: { 'Accept-Ranges': 'bytes' }, body: silentTrack(2.5) }))
  const saved = await openCanvas(page, baseURL!, { nodes: shots, edges: [] }, '?node=shot4')
  const before = saved().nodes
  await page.route('**/canvas/check-shots', r => r.fulfill({ json: { items: shots.map((s, i) => ({
    id: s.id, label: s.data.label, scene: i === 4 ? '车厢' : '站外', scene_time: '夜晚', duration: 5,
    characters: [], warnings: i % 2 ? ['请核对'] : [], lines: [],
  })).reverse() } }))
  await page.getByRole('button', { name: '连戏检查' }).click()
  const review = page.getByRole('dialog', { name: '连戏检查' })
  const open = review.getByRole('button', { name: '接戏对照' })
  await expect(open).toBeVisible({ timeout: 2800 })
  await review.getByRole('button', { name: '有提醒 3' }).click()
  await expect(open).toHaveCount(0)
  await review.getByRole('button', { name: '全部 6' }).click()
  await page.setViewportSize({ width: 390, height: 600 })
  const list = review.locator('.sf-modal-body')
  const previousScroll = await list.evaluate(el => { el.scrollTop = 117; return el.scrollTop })
  expect(previousScroll).toBeGreaterThan(0)
  await open.click()
  const cut = page.getByRole('dialog', { name: '接戏对照' })
  const pick = cut.getByRole('combobox', { name: '选择切点' })
  await expect(pick.locator('option')).toHaveCount(3)
  await expect(cut.locator('video').first()).toHaveAttribute('src', /cut-3\.mp4/)
  await expect(cut.locator('video').last()).toHaveAttribute('src', /cut-4\.mp4/)
  await expect(cut).toContainText('车厢')
  const track = cut.getByRole('slider', { name: '切点前后' })
  await expect(track).toBeEnabled()
  for (const [width, height] of [[320, 568], [390, 844], [520, 320], [568, 320], [740, 360]]) {
    await page.setViewportSize({ width, height })
    const body = cut.locator('.sf-modal-body')
    expect(await body.evaluate(el => el.scrollWidth - el.clientWidth), 'width ' + width).toBeLessThanOrEqual(1)
    await expect(cut.locator('video').first()).toBeInViewport({ ratio: 0.99 })
    await expect(cut.getByRole('button', { name: '静音' })).toBeInViewport({ ratio: 0.99 })
  }
  await page.setViewportSize({ width: 390, height: 600 })
  await cut.getByRole('button', { name: '播放衔接' }).click()
  await expect(cut.locator('video').first()).toHaveJSProperty('paused', false)
  await page.keyboard.press('Escape')
  await expect(open).toBeFocused()
  await expect(list).toHaveJSProperty('scrollTop', previousScroll)
  await page.setViewportSize({ width: 1366, height: 768 })
  await review.getByRole('combobox', { name: '按场景筛选' }).selectOption('站外')
  await open.click()
  await expect(pick.locator('option')).toHaveCount(1)
  await expect(cut.locator('video').first()).toHaveAttribute('src', /cut-0\.mp4/)
  await expect(cut.locator('video').last()).toHaveAttribute('src', /cut-1\.mp4/)
  await cut.getByRole('button', { name: '定位站台' }).click()
  await expect(node(page, 'shot1')).toHaveClass(/is-selected/)
  expect(saved().nodes).toEqual(before)
  expect(saved().edges).toEqual([])
})

test('rehearsal keeps the scripted gaps and loops only the supplied interval of a line on a board', async ({ page, baseURL }) => {
  const prompt = '场景：车厢\n[00:01.25 --> 00:02.50] 叶青（OS）：等我。\n△ 林默回头。\n4秒至6秒｜林默：慢点。'
  const saved = await openCanvas(page, baseURL!, { nodes: [
    { id: 'board', type: 'video_generation', position: { x: 180, y: 50 }, data: { prompt, label: '月台' } },
  ], edges: [] })
  await page.route('**/canvas/check-shots', r => r.fulfill({ json: { items: [{
    id: 'board', label: '月台', duration: 8, characters: ['林默', '叶青'], warnings: [], mode: 'dialogue',
    lines: [{ kind: 'inner', speaker: '叶青', text: '等我。', planned: { start: 1.25, end: 2.5 } },
      { kind: 'dialogue', speaker: '林默', text: '慢点。', planned: { start: 4, end: 6 } }],
  }] } }))
  await page.getByRole('button', { name: '连戏检查' }).click()
  const review = page.getByRole('dialog', { name: '连戏检查' })
  await expect(review.getByText('1.25–2.5 秒')).toBeVisible({ timeout: 1700 })
  await expect(review.getByRole('button', { name: /第 1 句叶青改为对白/ })).toBeVisible()
  await page.getByRole('button', { name: '顺序预演' }).click()
  const dialog = page.getByRole('dialog', { name: '顺序预演' })
  const bar = dialog.getByRole('slider', { name: '当前镜头进度' })
  const first = dialog.getByRole('button', { name: /定位第 1 句/ })
  await expect(dialog).toContainText('原稿时间', { timeout: 1800 })
  await expect(first).toContainText('1.25–2.5 秒')
  await first.click()
  await expect(bar).toHaveValue('1.25')
  await expect(first).toHaveAttribute('aria-current', 'time')
  await bar.focus()
  await bar.press('End')
  await expect(dialog.locator('button[aria-label^="定位第"][aria-current="time"]')).toHaveCount(0)
  await dialog.getByRole('button', { name: '循环第 2 句' }).click()
  await expect.poll(async () => Number(await bar.inputValue())).toBeGreaterThanOrEqual(4)
  await expect(dialog.getByRole('button', { name: /定位第 2 句/ })).toHaveAttribute('aria-current', 'time')
  expect(saved().nodes[0].data.prompt).toBe(prompt)
})

test('canvas rehearsal seeks to estimated voice turns using the playable duration or board clock', async ({ page, baseURL }) => {
  const shot = graph.nodes.find(n => n.id === 'motion')!
  const draft = { id: 'board', type: 'video_generation' as const, position: { x: 1800, y: 120 },
    data: { label: '回到站台', prompt: '月台空无一人。' } }
  const saved = await openCanvas(page, baseURL!, { nodes: [shot, draft], edges: [] }, '?node=motion')
  const before = saved().nodes
  const lines = [{ kind: 'inner', speaker: '叶青', text: '走吗？' }, { kind: 'dialogue', speaker: '叶青', text: '等我。' },
    { kind: 'dialogue', speaker: '林默', text: '快来。' }]
  await page.route('**/canvas/check-shots', r => r.fulfill({ json: { items: [shot, draft].map(s => ({
    id: s.id, label: s.data.label, duration: 12, lines, characters: ['林默', '叶青'], warnings: [],
  })) } }))
  await page.route('**/night-walk.mp4', r => r.fulfill({
    contentType: 'audio/wav', headers: { 'Accept-Ranges': 'bytes' }, body: silentTrack(6),
  }))
  await page.getByRole('button', { name: '连戏检查' }).click()
  await page.getByRole('button', { name: '顺序预演' }).click()
  const d = page.getByRole('dialog', { name: '顺序预演' })
  const bar = d.getByRole('slider', { name: '当前镜头进度' })
  const cue = (n: number) => d.getByRole('button', { name: new RegExp('定位第 ' + n + ' 句') })
  await expect(bar).toHaveAttribute('max', '6')
  await expect(d).toContainText('估时', { timeout: 1600 })
  const repeat = (n: number) => d.getByRole('button', { name: '循环第 ' + n + ' 句' })
  const whole = d.getByRole('button', { name: '循环本镜' })
  const video = d.locator('video')
  await whole.click()
  await repeat(2).click({ timeout: 1800 })
  await expect(whole).toHaveAttribute('aria-pressed', 'false')
  await expect(repeat(2)).toHaveAttribute('aria-pressed', 'true')
  await expect(video).toHaveJSProperty('paused', false)
  await expect(cue(2)).toHaveAttribute('aria-current', 'time')
  await video.evaluate((v: HTMLVideoElement) => { v.currentTime = 4.2 })
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => Math.floor(v.currentTime))).toBe(2)
  await repeat(3).click()
  await expect(cue(3)).toHaveAttribute('aria-current', 'time')
  await video.evaluate((v: HTMLVideoElement) => { v.currentTime = 5.98 })
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => Math.floor(v.currentTime))).toBe(4)
  await expect(repeat(2)).toHaveAttribute('aria-pressed', 'false')
  await cue(2).click()
  await expect(repeat(3)).toHaveAttribute('aria-pressed', 'false')
  await expect(d.locator('video')).toHaveJSProperty('paused', true)
  await expect.poll(() => d.locator('video').evaluate(v => (v as HTMLVideoElement).currentTime)).toBeCloseTo(2, 1)
  await expect(cue(2)).toHaveAttribute('aria-current', 'time')
  await d.getByRole('button', { name: '后退 0.1 秒' }).click()
  await expect(cue(1)).toHaveAttribute('aria-current', 'time')
  await d.getByRole('button', { name: '继续预演' }).click()
  await expect(cue(2)).toHaveAttribute('aria-current', 'time')
  await d.getByRole('button', { name: '下一镜' }).click()
  await expect(bar).toHaveAttribute('max', '12')
  await expect(cue(1)).toHaveAttribute('aria-current', 'time')
  await cue(3).press('Enter')
  await expect(bar).toHaveValue('8')
  await expect(d.getByRole('button', { name: '继续预演' })).toBeVisible()
  await expect(cue(3)).toHaveAttribute('aria-current', 'time')
  await page.setViewportSize({ width: 568, height: 320 })
  await expect.poll(async () => (await cue(3).locator('.sf-review-line > div').boundingBox())?.width,
    { timeout: 1750 }).toBeGreaterThan(110)
  await expect.poll(async () => (await repeat(3).boundingBox())?.height).toBeLessThanOrEqual(40)
  await repeat(1).press('Enter')
  await expect(cue(1)).toHaveAttribute('aria-current', 'time')
  await expect(d.getByRole('button', { name: '暂停预演' })).toBeVisible()
  await repeat(1).press('Enter')
  await expect(bar).toHaveValue('0')
  await expect(d.getByRole('button', { name: '继续预演' })).toBeVisible()
  await d.getByRole('button', { name: '返回检查' }).click()
  expect(saved().nodes).toEqual(before)
})

test('canvas rehearsal follows long scripts until the viewer scrolls away', async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 390, height: 744 })
  const story = { id: 'board', type: 'video_generation' as const, position: { x: 180, y: 80 },
    data: { label: '火车到站', prompt: '林默放下书包。' } }
  await openCanvas(page, baseURL!, { nodes: [story], edges: [] }, '?node=board')
  const lines = Array.from({ length: 12 }, (_, i) => ({
    speaker: i % 2 ? '叶青' : '林默', kind: 'dialogue', text: '请核对第' + String(i + 1).padStart(2, '0') + '张车票。',
  }))
  await page.route('**/canvas/check-shots', r => r.fulfill({ json: { items: [{
    id: story.id, label: story.data.label, duration: 24, lines, characters: ['林默', '叶青'], warnings: [],
  }] } }))
  await page.getByRole('button', { name: '连戏检查' }).click()
  await page.getByRole('button', { name: '顺序预演' }).click()
  const d = page.getByRole('dialog', { name: '顺序预演' })
  const panel = d.locator('.sf-rehearsal-notes')
  const bar = d.getByRole('slider', { name: '当前镜头进度' })
  const cue = (n: number) => d.getByRole('button', { name: new RegExp('定位第 ' + n + ' 句') })
  await bar.fill('18.15')
  await expect(cue(10)).toHaveAttribute('aria-current', 'time')
  await expect(cue(10)).toBeInViewport({ ratio: 0.98, timeout: 1000 })
  await panel.hover()
  await page.mouse.wheel(0, -1000)
  await expect.poll(() => panel.evaluate(el => el.scrollTop)).toBe(0)
  await bar.fill('14.15')
  await expect(cue(8)).toHaveAttribute('aria-current', 'time')
  await expect(cue(8)).not.toBeInViewport()
  await cue(1).click()
  await d.getByRole('button', { name: '继续预演' }).click()
  await bar.fill('14.15')
  await expect(cue(8)).toBeInViewport({ ratio: 0.98 })
})

test('a rehearsal opens the same canvas take at the paused frame with its checked lines and returns to the same shot', async ({ page, baseURL }) => {
  const saved = await openCanvas(page, baseURL!, graph, '?node=motion')
  const before = saved()
  const submissions = observeSubmissions(page)
  let checks = 0
  await page.route('**/canvas/check-shots', r => {
    checks++
    return r.fulfill({ json: { items: [{
      id: 'motion', label: '雨夜车站', duration: 5, warnings: [], characters: ['林默'],
      lines: [{ speaker: '林默', kind: 'inner', text: '谁在等我？' }, { speaker: '叶青', kind: 'offscreen', text: '我到了。' }],
    }] } })
  })
  await page.route('**/night-walk.mp4', r => r.fulfill({
    contentType: 'audio/wav', headers: { 'Accept-Ranges': 'bytes' }, body: silentTrack(8),
  }))
  await page.getByRole('button', { name: '连戏检查' }).click()
  await page.getByRole('button', { name: '顺序预演' }).click()
  const panel = page.getByRole('dialog', { name: '顺序预演' })
  const trigger = panel.getByRole('button', { name: '标记当前画面' })
  await expect(panel.locator('video')).toHaveJSProperty('paused', false)
  await expect(trigger).toBeVisible({ timeout: 1800 })
  await panel.getByRole('button', { name: '暂停预演' }).click()
  await panel.locator('video').evaluate((v: HTMLVideoElement) => { v.currentTime = 4.83 })
  await trigger.click()
  const box = page.getByRole('dialog', { name: /审片标记/ })
  await expect(box.locator('video')).toHaveJSProperty('currentTime', 4.83)
  await expect(box.getByRole('button', { name: '定位第 2 句 · 叶青' })).toHaveAttribute('aria-current', 'true')
  await box.getByRole('button', { name: '标记口型' }).click()
  await box.getByRole('textbox', { name: '审片备注' }).fill('听电话的林默闭口')
  await page.keyboard.press('Escape')
  await expect(box).toHaveCount(0)
  await expect(trigger).toBeFocused()
  await expect(panel.locator('video')).toHaveJSProperty('paused', true)
  await expect(panel.locator('video')).toHaveJSProperty('currentTime', 4.83)
  await panel.getByRole('button', { name: '定位当前镜头' }).click()
  await node(page, 'motion').getByRole('button', { name: '审片标记' }).click()
  await box.getByRole('button', { name: '定位到 00:04.83 口型' }).click()
  await expect(box.getByRole('textbox', { name: '审片备注' })).toHaveValue('听电话的林默闭口')
  expect(checks).toBe(1)
  expect(saved().nodes).toEqual(before.nodes)
  expect(submissions).toEqual([])
})

test('canvas rehearsal plays real clips and timed boards without changing the graph', async ({ page, baseURL }) => {
  const draft = { id: 'draft', type: 'video_generation' as const, position: { x: 600, y: 450 },
    data: { label: '雨夜街角', prompt: '叶青跑出便利店。', params: { duration: 3 } } }
  const missing = { id: 'missing', type: 'video_generation' as const, position: { x: 1700, y: 200 },
    data: { label: '末班车', prompt: '列车驶入站台。', video_url: '/static/missing.mp4' } }
  const saved = await openCanvas(page, baseURL!, {
    nodes: [...graph.nodes, draft, missing],
    edges: [...graph.edges, { id: 'start', source: 'keyframe', target: draft.id, role: 'first_frame' }],
  }, '?node=motion')
  const normal = { scene: '街角', duration: 3, warnings: [], lines: [], characters: [] }
  await page.route('**/canvas/check-shots', r => r.fulfill({ json: { items: [
    { ...normal, id: 'motion', label: '街角重逢', lines: [{ speaker: '林默', kind: 'inner', text: '怎么是她？' }] },
    { ...normal, id: 'missing', label: '末班车', duration: 1 },
    { ...normal, id: 'draft', label: '雨夜街角' },
  ] } }))
  await page.route('**/night-walk.mp4', r => r.fulfill({ contentType: 'audio/wav', body: silentTrack(1.5) }))
  await page.route('**/missing.mp4', r => r.fulfill({ status: 404 }))
  const posted: string[] = []
  page.on('request', r => { if (r.method() === 'POST') posted.push(new URL(r.url()).pathname) })
  const before = saved().nodes
  await page.getByRole('button', { name: '连戏检查' }).click()
  const play = page.getByRole('button', { name: '顺序预演' })
  await play.click()
  const panel = page.getByRole('dialog', { name: '顺序预演' })
  await expect(panel.getByRole('img', { name: /首帧/ })).toBeVisible()
  await panel.getByRole('button', { name: '暂停预演' }).click()
  const slider = panel.getByRole('slider', { name: '当前镜头进度' })
  const value = await slider.inputValue()
  await page.waitForTimeout(200)
  expect(await slider.inputValue()).toBe(value)
  await panel.getByRole('button', { name: '下一镜', exact: true }).click()
  await expect(panel).toContainText('心声 · 闭口')
  await expect(panel.locator('video')).toHaveJSProperty('paused', true)
  await panel.getByRole('button', { name: '继续预演' }).click()
  await expect(panel.locator('video')).toHaveJSProperty('paused', false)
  await expect(panel).toContainText('列车驶入站台。')
  await expect(panel).toContainText('视频无法播放')
  await expect(panel.getByRole('button', { name: '重新预演' })).toBeVisible()
  await page.setViewportSize({ width: 640, height: 360 })
  await expect(panel.getByRole('button', { name: '重新预演' })).toBeInViewport({ ratio: 0.99 })
  await expect(panel.getByRole('group', { name: '预演镜头' })).toBeInViewport({ ratio: 0.99 })
  await page.setViewportSize({ width: 360, height: 740 })
  await expect(panel.getByRole('button', { name: '上一镜', exact: true })).toBeInViewport()
  expect(await panel.locator('.sf-modal-body').evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await page.route('**/missing.mp4', r => r.fulfill({ contentType: 'audio/wav', body: silentTrack(2.5) }))
  await panel.getByRole('button', { name: '重试播放' }).click()
  await expect(panel.locator('video')).toHaveJSProperty('paused', false)
  await expect(slider).toHaveAttribute('max', '2.5')
  await expect(panel.getByRole('button', { name: '重试播放' })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(play).toBeFocused()
  await play.click()
  await panel.getByRole('button', { name: '定位当前镜头' }).click()
  await expect(node(page, 'draft')).toHaveClass(/is-selected/)
  expect(saved().nodes).toEqual(before)
  expect(posted).toEqual(['/api/v1' + workspace + '/check-shots'])
})

test('rehearsal pins a connected picture across cuts without seeking or changing references', async ({ page, baseURL }) => {
  const actor = { id: 'look', type: 'project_asset' as const, position: { x: 300, y: 30 },
    data: { label: '角色 · 叶青', asset_kind: 'character' as const, asset_url: '/static/cinematic-realism.webp' } }
  const shot = { id: 'second', type: 'video_generation' as const, position: { x: 1700, y: 180 },
    data: { label: '反打', prompt: '林默挥手。' } }
  const saved = await openCanvas(page, baseURL!, {
    nodes: [...graph.nodes, actor, shot], edges: [...graph.edges, { id: 'look-in', source: actor.id, target: 'motion', role: 'reference' }],
  }, '?node=motion')
  const normal = { duration: 8, scene: '街角', warnings: [], lines: [], characters: [] }
  await page.route('**/canvas/check-shots', r => r.fulfill({ json: { items: [
    { ...normal, id: 'motion', label: '街角重逢' }, { ...normal, id: 'second', label: '反打' },
  ] } }))
  await page.route('**/night-walk.mp4', r => r.fulfill({ contentType: 'audio/wav', headers: { 'Accept-Ranges': 'bytes' }, body: silentTrack(8) }))
  const before = saved()
  await page.getByRole('button', { name: '连戏检查' }).click()
  await page.getByRole('button', { name: '顺序预演' }).click()
  const panel = page.getByRole('dialog', { name: '顺序预演' })
  const pin = panel.getByRole('button', { name: '固定对照 叶青' })
  const close = panel.getByRole('button', { name: '取消固定对照' })
  const reference = panel.getByRole('img', { name: '对照 · 叶青' })
  await expect(panel.locator('video')).toHaveJSProperty('paused', false)
  await panel.getByRole('button', { name: '暂停预演' }).click()
  await panel.getByRole('button', { name: '前进 0.1 秒' }).click()
  const video = await panel.locator('video').elementHandle()
  const position = await panel.getByRole('slider').inputValue()
  await expect(pin).toBeVisible()
  await page.route('**/static/cinematic-realism.webp', r => r.fulfill({ path: 'public/comic-styles/cinematic-realism.webp', contentType: 'image/webp' }))
  await page.route('**/static/cinematic-realism.webp', r => r.fulfill({ status: 404 }), { times: 1 })
  await pin.click()
  await panel.getByRole('button', { name: '重试加载对照图' }).click()
  await expect(pin).toHaveAttribute('aria-pressed', 'true')
  await expect(reference).toHaveAttribute('src', /cinematic-realism/)
  await expect.poll(() => reference.evaluate(el => (el as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)
  const left = panel.getByRole('button', { name: '放大对照图' })
  const right = panel.getByRole('button', { name: '放大预演画面' })
  await left.click({ position: { x: 90, y: 145 } })
  await expect(reference).toHaveCSS('transform', /matrix\(2.5/)
  await expect(panel.locator('video')).toHaveCSS('transform', 'none')
  await right.click()
  await expect(panel.locator('video')).toHaveCSS('transform', /matrix\(2.5/)
  const origin = () => panel.locator('video').evaluate(el => parseFloat(getComputedStyle(el).transformOrigin))
  const center = await origin()
  await right.press('ArrowRight')
  await expect.poll(origin).toBeGreaterThan(center)
  await expect(panel.locator('video')).toHaveJSProperty('paused', true)
  await expect(panel.getByRole('slider')).toHaveValue(position)
  expect(await video?.evaluate(el => el.isConnected)).toBeTruthy()
  await panel.getByRole('button', { name: '下一镜', exact: true }).click()
  await expect(pin).toHaveCount(0)
  await expect(reference).toBeVisible()
  await expect(left).toHaveAttribute('aria-pressed', 'true')
  await expect(right).toHaveCount(0)
  await left.press('Enter')
  await expect(reference).toHaveCSS('transform', 'none')
  await expect(panel).toContainText('林默挥手。')
  for (const [width, height] of [[320, 568], [640, 360]]) {
    await page.setViewportSize({ width, height })
    await expect(close).toBeInViewport({ ratio: 0.99 })
    expect(await panel.locator('.sf-modal-body').evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  }
  await close.click()
  await expect(reference).toHaveCount(0)
  await page.keyboard.press('Escape')
  expect(saved().edges).toEqual(before.edges)
  expect(saved().nodes).toEqual(before.nodes)
})

test('rehearsal loops only this take, slows playback and steps by a tenth without skipping a cut', async ({ page, baseURL }) => {
  const board = { id: 'board', type: 'video_generation' as const, position: { x: 580, y: 470 },
    data: { label: '等车', prompt: '叶青看向远处。' } }
  await openCanvas(page, baseURL!, { nodes: [...graph.nodes, board], edges: graph.edges }, '?node=motion')
  const item = { scene: '站台', duration: 2, warnings: [], lines: [], characters: [] }
  await page.route('**/canvas/check-shots', r => r.fulfill({ json: { items: [
    { ...item, id: 'board', label: '等车' }, { ...item, id: 'motion', label: '上车' },
  ] } }))
  await page.route('**/night-walk.mp4', r => r.fulfill({ contentType: 'audio/wav', headers: { 'Accept-Ranges': 'bytes' }, body: silentTrack(3) }))
  await page.getByRole('button', { name: '连戏检查' }).click()
  await page.getByRole('button', { name: '顺序预演' }).click()
  const panel = page.getByRole('dialog', { name: '顺序预演' })
  const button = (name: string) => panel.getByRole('button', { name, exact: true })
  const slider = panel.getByRole('slider', { name: '当前镜头进度' })
  await button('暂停预演').click()
  await button('循环本镜').click()
  await button('半速预演').click()
  await slider.press('End')
  await button('继续预演').click()
  await expect.poll(async () => Number(await slider.inputValue())).toBeLessThan(1)
  await expect(panel.locator('video')).toHaveCount(0)
  await button('下一镜').click()
  const video = panel.locator('video')
  await expect(video).toHaveJSProperty('paused', false)
  await expect(video).toHaveJSProperty('loop', true)
  await expect(video).toHaveJSProperty('playbackRate', 0.5)
  await button('后退 0.1 秒').click()
  await expect(video).toHaveJSProperty('paused', true)
  await slider.press('Home')
  await button('前进 0.1 秒').click()
  await expect(slider).toHaveAttribute('aria-valuetext', '0.1 秒')
  await expect(video).toHaveJSProperty('currentTime', 0.1)
  await button('半速预演').click()
  await expect(video).toHaveJSProperty('playbackRate', 1)
  await button('循环本镜').click()
  await expect(video).toHaveJSProperty('loop', false)
  await slider.press('End')
  await button('后退 0.1 秒').click()
  await expect(slider).toHaveAttribute('aria-valuetext', '2.9 秒')
  await button('继续预演').click()
  await expect(button('重新预演')).toBeVisible()
  await button('后退 0.1 秒').click()
  await expect(slider).toHaveAttribute('aria-valuetext', '2.9 秒')
  await expect(button('继续预演')).toBeVisible()
})

test('shot review previews just the selection or reminders and restores a long list after playing from a row', async ({ page, baseURL }) => {
  const items = Array.from({ length: 18 }, (_, i) => ({
    id: 'take-' + i, label: '末班车 · 第 ' + (i + 1) + ' 镜', duration: 12, scene: '候车室',
    warnings: i === 2 || i === 13 ? ['请核对出场角色'] : [],
    lines: [{ kind: 'inner', speaker: '林默', text: '车还没来。' }], characters: ['林默'],
  }))
  await openCanvas(page, baseURL!, {
    nodes: items.map((item, i) => ({
      id: item.id, type: 'video_generation', position: { x: i * 520, y: 30 }, data: { label: item.label },
    })), edges: [],
  }, '?node=take-8')
  let checks = 0
  await page.route('**/canvas/check-shots', route => {
    checks++
    return route.fulfill({ json: { items } })
  })
  await page.getByRole('button', { name: '连戏检查' }).click()
  const box = page.getByRole('dialog', { name: '连戏检查' })
  const play = box.getByRole('button', { name: '顺序预演' })
  const strip = page.getByRole('group', { name: '预演镜头' })
  await box.getByRole('button', { name: '有提醒 2' }).click()
  await play.click()
  await expect(strip.getByRole('button')).toHaveCount(2)
  await expect(strip.locator('[aria-current]')).toContainText(items[2].label)
  await page.keyboard.press('Escape')
  await expect(play).toBeFocused()
  await box.getByRole('button', { name: '已选 1' }).click()
  await expect(box.getByRole('article')).toHaveAccessibleName(items[8].label)
  await play.click()
  await expect(strip.getByRole('button')).toHaveCount(1)
  await page.getByRole('button', { name: '返回检查' }).click()
  await box.getByRole('button', { name: '全部 18' }).click()
  await page.setViewportSize({ width: 320, height: 600 })
  const body = box.locator('.sf-modal-body')
  const start = box.getByRole('button', { name: '从' + items[14].label + '开始预演' })
  await start.evaluate(el => el.scrollIntoView({ block: 'center' }))
  const before = await body.evaluate(el => el.scrollTop)
  expect(before).toBeGreaterThan(400)
  await start.click()
  await expect(strip.locator('[aria-current]')).toContainText(items[14].label)
  await page.keyboard.press('Escape')
  await expect(start).toBeFocused()
  expect(await body.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  expect(Math.abs(await body.evaluate(el => el.scrollTop) - before)).toBeLessThan(3)
  expect(checks).toBe(1)
})

test('shot review batches fitting duration changes only for the filtered takes, with one undo', async ({ page, baseURL }) => {
  const saved = await openCanvas(page, baseURL!, { nodes: ['甲', '乙', '丙', '丁', '戊'].map((label, i) => ({
    id: 't' + i, type: 'video_generation', position: { x: i * 520, y: 0 },
    data: { label, prompt: '原始台词 ' + label, model_str: i === 4 ? 'short' : 'cinema',
      params: { duration: 4, speaker: i === 3 ? '叶青' : '林默', generate_audio: !!i } },
  })), edges: [] })
  await page.route('**/models/available**', r => r.fulfill({ json: { models: [
    { model_str: 'cinema', specs: { duration: [10, 4, 6] } },
    { model_str: 'short', specs: { duration: [3, 4] } },
  ] } }))
  await page.route('**/canvas/check-shots', r => {
    const { nodes } = r.request().postDataJSON() as CanvasGraphDocument
    return r.fulfill({ json: { items: nodes.map(({ id, data }, i) => {
      const duration = Number(data.params?.duration), needed = i === 1 ? 8 : 6
      return { id, label: data.label, duration, characters: [], speech_seconds: needed - .2,
        min_duration: duration < needed ? needed : undefined, warnings: duration < needed ? ['时长不足'] : [],
        lines: [{ kind: 'dialogue', speaker: data.params?.speaker, text: data.prompt }] }
    }) } })
  })
  const events: string[] = []
  page.on('request', r => { if (r.method() === 'POST') events.push(new URL(r.url()).pathname) })
  await page.getByRole('button', { name: '连戏检查' }).click()
  const box = page.getByRole('dialog', { name: '连戏检查' })
  await box.getByLabel('按说话人筛选').selectOption('林默')
  await expect(box.getByText('批量延长 · 3 镜')).toBeVisible({ timeout: 3000 })
  await box.getByText('批量延长 · 3 镜').click()
  await expect(box.getByRole('checkbox')).toHaveCount(3)
  const apply = box.getByRole('button', { name: '应用时长' })
  for (const input of await box.getByRole('checkbox').all()) await input.uncheck()
  await expect(apply).toBeDisabled()
  await box.getByRole('checkbox', { name: '甲 · 4 秒到 6 秒' }).check()
  await box.getByRole('checkbox', { name: '乙 · 4 秒到 10 秒' }).check()
  await expect(box.getByText('2 镜共增加 8 秒')).toBeVisible()
  const durations = () => saved().nodes.map(n => n.data.params?.duration)
  expect(durations()).toEqual([4, 4, 4, 4, 4])
  await apply.click()
  await expect.poll(durations).toEqual([6, 10, 4, 4, 4])
  expect(saved().nodes[0].data).toMatchObject({ prompt: '原始台词 甲', params: { generate_audio: false, speaker: '林默' } })
  await page.keyboard.press('Escape')
  await page.keyboard.press('Control+z')
  await expect.poll(durations).toEqual([4, 4, 4, 4, 4])
  expect(events.filter(url => /generations|\/runs|\/execute/.test(url))).toEqual([])
})

test('shot review repairs muted inner voice and picks the shortest fitting model preset in separate undo steps', async ({ page, baseURL }) => {
  const words = '苏晚（心声）：原来你一直记得我们一起等车的地方。'
  const saved = await openCanvas(page, baseURL!, { nodes: ['cinema', 'short'].map((model, i) => ({
    id: model, type: 'video_generation', position: { x: i * 520, y: 0 },
    data: { label: i ? '短镜' : '月台', prompt: words, model_str: model,
      params: { duration: 4, audio_mode: 'voiceover', speaker: '苏晚', generate_audio: !!i } },
  })), edges: [] })
  await page.route('**/models/available**', r => r.fulfill({ json: { models: [
    { model_str: 'cinema', specs: { duration: ['10', '4', '8'] } },
    { model_str: 'short', specs: { duration: [3, 4] } },
  ] } }))
  await page.route('**/canvas/check-shots', r => {
    const { nodes } = r.request().postDataJSON() as CanvasGraphDocument
    return r.fulfill({ json: { items: nodes.map(({ id, data }) => {
      const mute = !data.params?.generate_audio, duration = Number(data.params?.duration)
      return { id, label: data.label, duration, characters: ['苏晚'], speech_seconds: 5.6, can_enable_audio: mute,
        min_duration: duration < 6 ? 6 : undefined, lines: [{ kind: 'inner', speaker: '苏晚', text: '原来你一直记得。' }],
        warnings: [mute && '已关闭声音', duration < 6 && '时长不足'].filter(Boolean) }
    }) } })
  })
  const events: string[] = []
  page.on('request', r => { if (r.method() === 'POST') events.push(new URL(r.url()).pathname) })
  await page.getByRole('button', { name: '连戏检查' }).click()
  const box = page.getByRole('dialog', { name: '连戏检查' })
  const shot = box.getByRole('article', { name: '月台' })
  await expect(box.getByRole('article', { name: '短镜' }).getByRole('button', { name: /延长/ })).toHaveCount(0)
  await shot.getByRole('button', { name: '开启本镜声音' }).click()
  await expect(shot.getByText('已关闭声音')).toHaveCount(0)
  await shot.getByRole('button', { name: '延长到 8 秒' }).click()
  await expect(shot.getByText('时长不足')).toHaveCount(0)
  const current = () => saved().nodes.find(n => n.id === 'cinema')!.data
  await expect.poll(current).toMatchObject({ prompt: words, params: { generate_audio: true, duration: 8, audio_mode: 'voiceover' } })
  await page.keyboard.press('Escape')
  await page.keyboard.press('Control+z')
  await expect.poll(() => current().params).toMatchObject({ generate_audio: true, duration: 4 })
  expect(events.filter(url => /generations|\/runs|\/execute/.test(url))).toEqual([])
})

test('shot review compares the same voice across locations and swaps only the audio reference with undo', async ({ page, baseURL }) => {
  const actor = '叶青'
  const samples = ['a', 'b'].map((id, i) => ({
    id, type: 'project_asset' as const, position: { x: i * 580, y: 0 }, data: {
      label: '试听 ' + id, asset_kind: 'audio', asset_id: 'asset-' + id, asset_url: '/samples/' + id + '.wav',
    },
  }))
  const shots = ['小站', '车厢'].map((scene, i) => ({
    id: 'clip-' + i, type: 'video_generation' as const, position: { x: i * 580, y: 520 },
    data: { label: scene, prompt: '叶青（心声）：明天就到了。', params: {
      scene, characters: [actor], speaker: actor, duration: 4, generate_audio: true, audio_mode: 'voiceover',
    } },
  }))
  const edges = samples.map(({ id }, i) => ({
    id: 'edge-' + i, source: id, target: shots[i].id, role: 'voice_reference' as const, voice_actor: actor,
  }))
  const saved = await openCanvas(page, baseURL!, { nodes: [...samples, ...shots], edges })
  await page.route('**/samples/*.wav', r => r.fulfill({ contentType: 'audio/wav', body: silentTrack(8) }))
  await page.route('**/canvas/check-shots', r => {
    const body = r.request().postDataJSON() as CanvasGraphDocument
    return r.fulfill({ json: { items: shots.map(s => ({
      id: s.id, label: s.data.label, duration: 4, characters: [actor], scene: s.data.params.scene, warnings: [],
      lines: [{ kind: 'inner', speaker: actor, text: '明天就到了。' }],
      voice_inputs: [{ source: body.edges.find(e => e.target === s.id)?.source, actor }],
    })) } })
  })
  const events: string[] = []
  page.on('request', r => { if (r.method() === 'POST') events.push(new URL(r.url()).pathname) })
  await page.getByRole('button', { name: '连戏检查' }).click()
  const box = page.getByRole('dialog', { name: '连戏检查' })
  const filter = box.getByRole('button', { name: '音色样本变化 1' })
  await filter.click()
  await expect(box.getByRole('article')).toHaveCount(1)
  await box.getByRole('button', { name: '试听声音：小站的叶青' }).click()
  await expect(box.getByRole('button', { name: '暂停：小站的叶青' })).toBeVisible()
  await box.getByRole('button', { name: '试听声音：本镜的叶青' }).click()
  await expect(box.getByRole('button', { name: '暂停：本镜的叶青' })).toBeVisible()
  await expect(box.getByRole('button', { name: '试听声音：小站的叶青' })).toBeVisible()
  await page.setViewportSize({ width: 360, height: 740 })
  await box.getByRole('button', { name: '叶青沿用上次音色' }).click()
  await expect(filter).toHaveCount(0)
  await expect.poll(() => saved().edges.find(e => e.target === 'clip-1')).toMatchObject({ ...edges[1], source: 'a' })
  expect(saved().nodes.find(n => n.id === shots[1].id)?.data).toMatchObject(shots[1].data)
  await page.keyboard.press('Escape')
  await page.keyboard.press('Control+z')
  await expect.poll(() => saved().edges.find(e => e.target === 'clip-1')).toMatchObject(edges[1])
  expect(events.filter(url => /generations|\/runs|\/execute/.test(url))).toEqual([])
})

test('shot review spots a changed face across a cutaway and restores only that wire with undo', async ({ page, baseURL }) => {
  const actors = ['cinematic-realism', 'nineties-hong-kong-film'].map((file, i) => ({
    id: 'lin-' + i, type: 'project_asset' as const, position: { x: i * 560, y: 30 },
    data: { label: '林默', asset_kind: 'character', asset_url: '/comic-styles/' + file + '.webp' },
  }))
  const shots = ['等车', '空站台', '回身'].map((label, i) => ({
    id: 'shot-' + i, type: 'video_generation' as const, position: { x: i * 520, y: 650 },
    data: { label, prompt: i === 1 ? '空镜。' : '林默（心声）：又晚了。', params: {
      scene_name: '站台', characters: i === 1 ? [] : ['林默'], duration: 4, audio_mode: i === 1 ? 'silent' : 'voiceover',
    } },
  }))
  const links = [
    { id: 'a', source: 'lin-0', target: 'shot-0', role: 'reference' as const },
    { id: 'b', source: 'lin-1', target: 'shot-2', role: 'reference' as const },
    { id: 'still', source: 'keyframe', target: 'shot-2', role: 'first_frame' as const },
    { id: 'voice', source: 'voice', target: 'shot-2', role: 'voice_reference' as const, voice_actor: '林默' },
  ]
  const saved = await openCanvas(page, baseURL!, { nodes: [
    ...shots, ...actors, graph.nodes[1], { id: 'voice', type: 'project_asset', position: { x: 1580, y: 0 },
      data: { label: '林默试音', asset_kind: 'audio', asset_id: 'wav', audio_url: '/static/lin.wav' } },
  ], edges: links })
  const posted: string[] = []
  page.on('request', r => { if (r.method() === 'POST') posted.push(new URL(r.url()).pathname) })
  await page.route('**/canvas/check-shots', r => r.fulfill({ json: { items: shots.map((s, i) => ({
    id: s.id, label: s.data.label, duration: 4, scene: '站台', characters: s.data.params.characters,
    lines: i === 1 ? [] : [{ kind: 'inner', speaker: '林默', text: '又晚了。' }], warnings: [],
  })).reverse() } }))
  await page.getByRole('button', { name: '连戏检查' }).click()
  const box = page.getByRole('dialog', { name: '连戏检查' })
  const change = box.getByRole('button', { name: '参考图变化 1' })
  await change.click()
  await expect(box.getByRole('article')).toHaveCount(1)
  await expect(box.getByRole('img', { name: '等车的林默' })).toHaveAttribute('src', /cinematic-realism/)
  const image = box.getByRole('img', { name: '本镜的林默' })
  await image.hover()
  await expect(page.getByRole('img', { name: '预览 林默' })).toBeVisible()
  await page.setViewportSize({ width: 360, height: 700 })
  await expect.poll(() => box.locator('.sf-modal-body').evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThan(2)
  await box.getByRole('button', { name: '林默沿用前图' }).click()
  await expect(change).toHaveCount(0)
  await expect.poll(() => saved().edges.find(e => e.id === 'b')?.source).toBe('lin-0')
  for (const link of links) expect(saved().edges.find(e => e.id === link.id)).toMatchObject(link.id === 'b' ? { ...link, source: 'lin-0' } : link)
  expect(saved().nodes.find(n => n.id === 'shot-2')?.data).toMatchObject(shots[2].data)
  await page.keyboard.press('Escape')
  await page.keyboard.press('Control+z')
  await expect.poll(() => saved().edges.find(e => e.id === 'b')?.source).toBe('lin-1')
  expect(posted.filter(url => /generations|\/runs|\/execute/.test(url))).toEqual([])
})

test('shot review detaches only the conflicting image and keeps scripts, other views and key frames', async ({ page, baseURL }) => {
  const scene = { id: 'house', type: 'project_asset' as const, position: { x: 0, y: 600 },
    data: { label: '老宅', asset_kind: 'scene', asset_url: '/comic-styles/cinematic-realism.webp' } }
  const prompt = '场景：站台\n叶青（心声）：再也回不去了。'
  const saved = await openCanvas(page, baseURL!, { nodes: [
    ...graph.nodes.slice(0, 2), scene,
    { ...graph.nodes[2], data: { label: '夜车', prompt } },
    { ...graph.nodes[2], id: 'opening', position: { x: 1300, y: 700 }, data: { label: '开场', prompt: '场景：老宅' } },
  ], edges: [...graph.edges, { id: 'bad', source: 'house', target: 'motion', role: 'reference' },
    { id: 'good', source: 'house', target: 'opening', role: 'reference' }] })
  await page.route('**/canvas/check-shots', route => {
    const linked = route.request().postDataJSON().edges.some((e: { id: string }) => e.id === 'bad')
    return route.fulfill({ json: { items: [{ id: 'motion', label: '夜车', lines: [], duration: 4, characters: [], scene: '站台',
      warnings: linked ? ['场景图「老宅」和本镜「站台」名称不同，确认是否要沿用。'] : [],
      reference_issues: linked ? [{ edge: 'bad', source: 'house', index: 0, name: '老宅' }] : [] }] } })
  })
  await page.getByRole('button', { name: '连戏检查' }).click()
  const box = page.getByRole('dialog', { name: '连戏检查' })
  const detach = box.getByRole('button', { name: '移除本镜对老宅的引用' })
  await expect(detach).toBeVisible({ timeout: 4000 })
  await box.locator('.sf-review-warning img').hover()
  await expect(page.getByRole('img', { name: '预览 老宅' })).toBeVisible()
  await page.setViewportSize({ width: 320, height: 568 })
  await expect.poll(() => box.locator('.sf-modal-body').evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThan(2)
  await detach.click()
  await expect(detach).toHaveCount(0)
  await expect.poll(() => saved().edges.map(e => e.id)).toEqual(['description', 'first-frame', 'good'])
  expect(saved().nodes.find(n => n.id === 'motion')?.data.prompt).toBe(prompt)
  expect(saved().nodes.some(n => n.id === 'house')).toBe(true)
  await page.keyboard.press('Escape')
  await page.keyboard.press('Control+z')
  await expect.poll(() => saved().edges.find(e => e.id === 'bad')?.source).toBe('house')
})

test('script conflict links back to its text and can detach only this shot with undo', async ({ page, baseURL }) => {
  const old = '场景：土屋\n角色：林伯\n林伯：早点回来。'
  const current = '场景：站台\n角色：叶青\n叶青（心声）：还来得及吗？'
  const linked = { id: 'old-story', source: 'story', target: 'motion' }
  const saved = await openCanvas(page, baseURL!, { nodes: [
    { ...graph.nodes[0], data: { label: '土屋原稿', prompt: old } }, graph.nodes[1],
    { ...graph.nodes[2], data: { label: '末班车', prompt: current } },
  ], edges: [graph.edges[0], linked] })
  await page.route('**/canvas/check-shots', route => {
    const used = route.request().postDataJSON().edges.some((e: { id: string }) => e.id === linked.id)
    return route.fulfill({ json: { items: [{ id: 'motion', label: '末班车', lines: [], duration: 4,
      characters: ['叶青'], scene: '站台', warnings: used ? ['上游文本「土屋原稿」的场景是「土屋」，本镜是「站台」。两份内容会一起发送，请核对。'] : [],
      reference_issues: used ? [{ edge: linked.id, source: 'story', index: 0, name: '土屋原稿' }] : [] }] } })
  })
  await page.getByRole('button', { name: '连戏检查' }).click()
  const box = page.getByRole('dialog', { name: '连戏检查' })
  const view = box.getByRole('button', { name: '查看上游文本土屋原稿' })
  const remove = box.getByRole('button', { name: '断开本镜与土屋原稿的文本连线' })
  await expect(view).toBeVisible({ timeout: 3000 })
  await page.setViewportSize({ width: 320, height: 568 })
  await expect.poll(() => box.locator('.sf-modal-body').evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThan(2)
  await remove.click()
  await expect.poll(() => saved().edges.map(e => e.id)).toEqual(['description'])
  await expect(remove).toHaveCount(0)
  expect(saved().nodes.find(n => n.id === 'story')?.data.prompt).toBe(old)
  expect(saved().nodes.find(n => n.id === 'motion')?.data.prompt).toBe(current)
  await page.keyboard.press('Escape')
  await page.keyboard.press('Control+z')
  await expect.poll(() => saved().edges.map(e => e.id)).toContain(linked.id)
})

test('night shot can switch a wrong daytime reference in place and undo in one step', async ({ page, baseURL }) => {
  const places = ['候车亭·日', '候车亭（夜景）'].map((label, i) => ({
    id: 'art-' + i, type: 'project_asset' as const, position: { x: 800 + 500 * i, y: 460 },
    data: { label, asset_kind: 'scene', asset_url: '/comic-styles/cinematic-realism.webp?' + i },
  }))
  const prompt = '场景：候车亭\n时段：深夜\n叶青（心声）：还来得及吗？'
  const link = { id: 'still', source: 'art-0', target: 'motion', role: 'reference' as const }
  const saved = await openCanvas(page, baseURL!, { nodes: [
    ...graph.nodes.slice(0, 2), ...places, { ...graph.nodes[2], data: { label: '末班车', prompt } },
  ], edges: [graph.edges[0], link, graph.edges[1]] })
  await page.route('**/canvas/check-shots', route => {
    const wrong = route.request().postDataJSON().edges.some((e: { source: string }) => e.source === link.source)
    return route.fulfill({ json: { items: [{ id: 'motion', label: '末班车', lines: [], duration: 4,
      characters: [], scene: '候车亭', scene_time: '深夜', warnings: wrong ? ['场景图「候车亭·日」与本镜时段「深夜」不一致，请核对光线。'] : [],
      reference_issues: wrong ? [{ edge: 'still', source: 'art-0', index: 0, name: '候车亭·日' }] : [] }] } })
  })
  await page.getByRole('button', { name: '连戏检查' }).click()
  const box = page.getByRole('dialog', { name: '连戏检查' })
  const replace = box.getByRole('button', { name: '改用候车亭（夜景）' })
  await expect(replace).toBeVisible({ timeout: 3000 })
  await expect(box.getByRole('button', { name: /补入 1 张/ })).toHaveCount(0)
  await page.setViewportSize({ width: 320, height: 568 })
  await expect.poll(() => box.locator('.sf-modal-body').evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThan(2)
  await replace.click()
  await expect(replace).toHaveCount(0)
  await expect.poll(() => saved().edges.map(e => [e.id, e.source])).toEqual([
    [graph.edges[0].id, graph.edges[0].source], ['still', 'art-1'], [graph.edges[1].id, graph.edges[1].source],
  ])
  expect(saved().nodes.find(n => n.id === 'motion')?.data.prompt).toBe(prompt)
  await page.keyboard.press('Escape')
  await page.keyboard.press('Control+z')
  await expect.poll(() => saved().edges.find(e => e.id === link.id)?.source).toBe('art-0')
})

test('batch shot references show an editable plan and undo as one without touching other shots', async ({ page, baseURL }) => {
  const params = { scene: '站台', characters: ['叶青', '林默'], props: ['手表'] }
  const shots = ['到站', '告别', '回首'].map((label, i) => ({
    id: 'shot' + i, type: 'video_generation' as const, position: { x: 500 * i, y: 0 }, data: { label, params },
  }))
  const assets = ['叶青', '林默', '林默', '站台', '手表'].map((label, i) => ({
    id: 'ref' + i, type: 'project_asset' as const, position: { x: i * 200, y: 500 },
    data: { label, asset_url: '/comic-styles/cinematic-realism.webp?' + i,
      asset_kind: i < 3 ? 'character' : i === 3 ? 'scene' : 'prop' },
  }))
  const saved = await openCanvas(page, baseURL!, { nodes: [...shots, ...assets],
    edges: [{ id: 'existing', source: 'ref4', target: 'shot1', role: 'reference' }] })
  const sent: string[] = []
  page.on('request', r => { if (r.method() === 'POST') sent.push(new URL(r.url()).pathname) })
  await page.route('**/canvas/check-shots', route => route.fulfill({ json: { items: shots.map((s, i) => ({
    id: s.id, label: s.data.label, lines: [], duration: 5, warnings: [], mode: i === 2 ? 'compiled' : 'dialogue', ...params,
  })) } }))
  await page.getByRole('button', { name: '连戏检查' }).click()
  const start = page.getByRole('button', { name: '批量补图 · 2 镜' })
  await start.click()
  const plan = page.getByRole('dialog', { name: '批量补图' })
  await expect(plan.getByRole('checkbox')).toHaveCount(5)
  await expect(plan.getByText(/林默|回首/)).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(start).toBeFocused()
  expect(saved().edges).toHaveLength(1)
  await start.click()
  await page.setViewportSize({ width: 360, height: 660 })
  await expect.poll(() => plan.locator('.sf-modal-body').evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThan(2)
  await plan.getByRole('button', { name: '全不选' }).click()
  await expect(plan.getByRole('button', { name: /确认补入/ })).toBeDisabled()
  await plan.getByRole('button', { name: '全选' }).click()
  await plan.getByRole('checkbox', { name: '到站 · 手表' }).uncheck()
  await plan.getByRole('button', { name: '确认补入 4 张' }).click()
  await expect(page.getByRole('dialog', { name: '连戏检查' })).toBeVisible()
  await expect.poll(() => saved().edges.length).toBe(5)
  for (const i of [0, 1]) {
    const added = saved().edges.filter(e => e.id !== 'existing' && e.target === 'shot' + i)
    expect(added.map(e => e.source)).toEqual(['ref3', 'ref0'])
    expect(added.every(e => e.role === 'reference')).toBe(true)
  }
  await page.keyboard.press('Escape')
  await page.keyboard.press('Control+z')
  await expect.poll(() => saved().edges.map(e => e.id)).toEqual(['existing'])
  expect(sent.filter(url => /generations|\/runs|\/execute/.test(url))).toEqual([])
})

test('shot review connects matching references on demand and undoes them together without a render', async ({ page, baseURL }) => {
  const prompt = '在场角色：叶青\n本镜道具：雨伞\n叶青（心声）：他来了。'
  const params = { characters: ['叶青'], props: ['雨伞'], audio_mode: 'voiceover', speaker: '叶青', duration: 5 }
  const saved = await openCanvas(page, baseURL!, { nodes: [
    graph.nodes[0], { ...graph.nodes[1], data: { label: '保留首帧' } },
    { ...graph.nodes[2], data: { label: '街角重逢', prompt, params } },
    { id: 'actor', type: 'project_asset', position: { x: 520, y: 500 },
      data: { label: '叶青', asset_kind: 'character', asset_url: '/comic-styles/nineties-hong-kong-film.webp' } },
    { id: 'prop', type: 'project_asset', position: { x: 0, y: 500 },
      data: { label: '雨伞', asset_kind: 'prop', asset_url: '/comic-styles/nineties-hong-kong-film.webp?2' } },
  ] }, '?node=motion')
  const posted: string[] = []
  page.on('request', r => { if (r.method() === 'POST') posted.push(new URL(r.url()).pathname) })
  await page.route('**/canvas/check-shots', route => route.fulfill({ json: { items: [
    { id: 'motion', label: '街角重逢', duration: 5, characters: ['叶青'], lines: [], warnings: [] },
  ] } }))
  await page.getByRole('button', { name: '连戏检查' }).click()
  const box = page.getByRole('dialog', { name: '连戏检查' })
  const button = box.getByRole('button', { name: '补入 2 张参考图' })
  await expect(button).toBeVisible()
  await expect(box).toContainText('雨伞')
  expect(saved().edges).toHaveLength(2)
  await button.click()
  await expect(button).toHaveCount(0)
  await expect(box).toBeVisible()
  await expect.poll(() => saved().edges.length).toBe(4)
  expect(saved().edges.filter(e => e.role === 'reference').map(e => e.source)).toEqual(['actor', 'prop'])
  expect(saved().edges.find(e => e.id === 'first-frame')?.role).toBe('first_frame')
  expect(saved().nodes.find(n => n.id === 'motion')?.data).toMatchObject({ prompt, params })
  await page.keyboard.press('Escape')
  await page.keyboard.press('Control+z')
  await expect.poll(() => saved().edges.length).toBe(2)
  expect(posted.filter(url => /generations|\/runs|\/execute/.test(url))).toEqual([])
})

test('on-camera rehearsal follows a listener across cuts and keeps inner speech and broadcasts closed', async ({ page, baseURL }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, 'clipboard', {
    value: { writeText: async (text: string) => { sessionStorage.setItem('reaction-copy', text) } },
  }))
  const items = [
    { label: '车厢双人', scene: '车厢', characters: ['青', '叶青'], lines: [
      { kind: 'dialogue', speaker: '青', text: '还要坐多久？' },
      { kind: 'inner', speaker: '叶青', text: '不能让他看出来。' },
      { kind: 'broadcast', speaker: '列车广播', text: '下一站，松山。' },
      { kind: 'dialogue', speaker: '叶青', text: '马上就到。' },
    ] },
    { label: '车窗反应', scene: '车厢', characters: ['叶青'], mode: 'silent', lines: [] },
    { label: '站台空镜', scene: '站台', characters: ['无人'], lines: [{ kind: 'offscreen', speaker: '叶青', text: '等等！' }] },
    { label: '站台回望', scene: '站台', characters: ['叶青'], lines: [{ kind: 'dialogue', speaker: '', text: '谁在那儿？' }] },
  ].map((s, i) => ({ ...s, id: 's' + i, duration: 6, warnings: [] }))
  const posted: string[] = []
  page.on('request', r => { if (r.method() === 'POST') posted.push(new URL(r.url()).pathname) })
  await openCanvas(page, baseURL!, {
    nodes: items.map(({ id, label }, i) => ({ id, type: 'video_generation', position: { x: i * 550, y: 0 }, data: { label } })), edges: [],
  })
  let checks = 0
  await page.route('**/canvas/check-shots', r => { checks++; return r.fulfill({ json: { items } }) })
  await page.getByRole('button', { name: '连戏检查' }).click()
  const box = page.getByRole('dialog', { name: '连戏检查' })
  const actor = box.getByRole('combobox', { name: '按出镜角色筛选' })
  const scene = box.getByRole('combobox', { name: '按场景筛选' })
  await expect(actor).toBeVisible({ timeout: 2400 })
  await expect(actor.locator('option')).toHaveCount(3)
  await actor.selectOption('叶青')
  const shots = box.getByRole('article')
  await expect(shots).toHaveCount(3)
  await expect(shots.nth(0).locator('.sf-review-line .talk')).toHaveCount(1)
  await expect(shots.nth(0)).toContainText('叶青闭口听')
  await expect(shots.nth(0)).toContainText('心声 · 叶青闭口')
  await expect(shots.nth(0)).toContainText('广播 · 叶青闭口')
  await expect(shots.nth(0)).toContainText('叶青开口')
  await expect(shots.nth(1)).toContainText('无人声')
  await expect(shots.nth(2)).toContainText('说话人待确认')
  await expect(shots.nth(2)).toContainText('00:18')
  await scene.selectOption('车厢')
  await expect(shots).toHaveCount(2)
  await box.getByRole('button', { name: '顺序预演' }).click()
  const preview = page.getByRole('dialog', { name: '顺序预演' })
  await expect(preview).toContainText('叶青闭口听')
  await expect(preview.getByRole('group', { name: '预演镜头' }).getByRole('button')).toHaveCount(2)
  await page.keyboard.press('Escape')
  await expect(actor).toHaveValue('叶青')
  await expect(scene).toHaveValue('车厢')
  const mouth = box.getByRole('combobox', { name: '按口型筛选' })
  await mouth.selectOption({ label: '听者闭口' }, { timeout: 2200 })
  await expect(shots).toHaveCount(1)
  await expect(shots.locator('.sf-review-line:not(.is-context)')).toHaveText(/叶青闭口听.*青.*还要坐多久/)
  await box.getByRole('button', { name: '复制台词本' }).click()
  const copied = await page.evaluate(() => sessionStorage.getItem('reaction-copy'))
  expect(copied).toContain('青（对白 · 开口）还要坐多久？')
  expect(copied).toContain('叶青闭口听')
  expect(copied).not.toMatch(/不能让他|下一站|马上就到/)
  await mouth.selectOption({ label: '本人开口' })
  await expect(shots.locator('.sf-review-line:not(.is-context)')).toHaveText(/叶青开口.*马上就到/)
  await mouth.selectOption('')
  await scene.selectOption('站台')
  await actor.selectOption('青')
  await expect(shots).toHaveCount(0)
  await expect(box.getByRole('button', { name: '顺序预演' })).toBeDisabled()
  await box.getByRole('button', { name: '清除筛选' }).click()
  await expect(shots).toHaveCount(4)
  expect(checks).toBe(1)
  expect(posted.filter(url => /generations|\/runs|\/execute/.test(url))).toEqual([])
})

test('review confirmations stay in the dialog header without covering close on a narrow phone', async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 360, height: 740 })
  await page.addInitScript(() => Object.defineProperty(navigator, 'clipboard', { value: { writeText: async () => {} } }))
  const prompt = '在场角色：叶青、林默\n叶青：别走。'
  await openCanvas(page, baseURL!, { nodes: [{ ...graph.nodes[2], data: { label: '月台', prompt } }], edges: [] })
  await page.route('**/canvas/check-shots', r => {
    const inner = r.request().postDataJSON().nodes[0].data.prompt.includes('【心声】')
    return r.fulfill({ json: { items: [{
      id: 'motion', label: '月台', duration: 6, characters: ['林默', '叶青'], warnings: [],
      lines: [{ kind: inner ? 'inner' : 'dialogue', speaker: '叶青', text: '别走。' }],
    }] } })
  })
  await page.getByRole('button', { name: '连戏检查' }).click()
  const review = page.getByRole('dialog', { name: '连戏检查' })
  const header = review.locator('.sf-modal-head')
  await review.getByRole('button', { name: /改为心声/ }).click()
  await expect(header).toContainText('已改为心声', { timeout: 1600 })
  await review.getByRole('button', { name: '复制台词本' }).click()
  await expect(header).toContainText('已复制', { timeout: 1600 })
  await expect(page.locator('.sf-toasts .sf-toast.ok')).toHaveCount(0)
  await review.getByRole('button', { name: '顺序预演' }).click()
  const dialog = page.getByRole('dialog', { name: '顺序预演' })
  await dialog.getByRole('button', { name: '关闭', exact: true }).click({ timeout: 1400 })
  await expect(review).toBeVisible()
  await review.getByRole('button', { name: '关闭', exact: true }).click({ timeout: 1400 })
  await page.getByRole('button', { name: '连戏检查' }).click()
  await expect(header).not.toContainText('已复制')
})

test('review corrects the actor of one local cue without moving the other lines or reusing a wired voice', async ({ page, baseURL }) => {
  const prompt = '在场角色：叶青、林默\n台词（叶青）：叶青，别走。\n@叶青（OS）：我忘了什么？'
  const take = (id: string, x: number) => ({ ...graph.nodes[2], id, position: { x, y: 0 }, data: {
    label: id, prompt, params: { duration: 8, generate_audio: true, characters: ['叶青', '林默'], speaker: '叶青' },
  } })
  const saved = await openCanvas(page, baseURL!, { nodes: [
    take('one', 0), take('two', 520),
    { ...graph.nodes[1], id: 'audio', type: 'audio_generation', data: { label: '音色' } },
  ], edges: [{ id: 'voice', source: 'audio', target: 'two', role: 'voice_reference', voice_actor: '叶青' }] })
  const events = observeSubmissions(page)
  await page.route('**/canvas/check-shots', route => {
    const changed = route.request().postDataJSON().nodes.find((n: { id: string }) => n.id === 'one').data.prompt.includes('台词（林默）')
    return route.fulfill({ json: { items: ['one', 'two'].map(id => ({
      id, label: id, duration: 8, characters: ['叶青', '林默'], mode: 'dialogue', warnings: [], lines: [
        { speaker: id === 'one' && changed ? '林默' : '叶青', kind: 'dialogue', text: '叶青，别走。' },
        { speaker: '叶青', kind: 'inner', text: '我忘了什么？' },
        { speaker: '旁白', kind: 'narration', text: '那是最后一次。' },
      ],
    })) } })
  })
  await page.getByRole('button', { name: '连戏检查' }).click()
  const review = page.getByRole('dialog', { name: '连戏检查' })
  const choose = review.getByRole('combobox', { name: '改正第 1 句说话人' })
  await expect(choose).toHaveCount(1, { timeout: 2100 })
  await expect(review.getByRole('combobox', { name: /改正第 .* 句说话人/ })).toHaveCount(2)
  await review.getByLabel('按说话人筛选').selectOption('叶青')
  await choose.focus()
  await choose.press('End')
  const data = (id: string) => saved().nodes.find(n => n.id === id)!.data
  await expect.poll(() => data('one').prompt).toBe(prompt.replace('台词（叶青）', '台词（林默）'))
  expect(data('one').params?.speaker).toBeUndefined()
  expect(data('two').prompt).toBe(prompt)
  expect(saved().edges[0].voice_actor).toBe('叶青')
  await expect(choose).toHaveValue('林默')
  await expect(choose).toBeFocused()
  await page.keyboard.press('Escape')
  await page.keyboard.press('Control+z')
  await expect.poll(() => data('one').prompt).toBe(prompt)
  expect(events.filter(url => /generations|\/runs|\/execute/.test(url))).toEqual([])
})

test('continuity check can correct one line from speech to thought and back without touching upstream or starting a run', async ({ page, baseURL }) => {
  const prompt = '场景：车厢\n在场角色：叶青、林默\n叶青：别走。'
  const saved = await openCanvas(page, baseURL!, { nodes: [
    { ...graph.nodes[2], data: { label: '车窗', prompt, source_prompt: prompt,
      params: { speaker: '叶青', dialogue: '别走。', audio_mode: 'dialogue', duration: 6, generate_audio: true, characters: ['叶青', '林默'] } } },
  ], edges: [] })
  const events = observeSubmissions(page)
  await page.route('**/canvas/check-shots', route => {
    const thought = route.request().postDataJSON().nodes[0].data.prompt.includes('【心声】')
    return route.fulfill({ json: { items: [{ id: 'motion', label: '车窗', scene: '车厢', duration: 6,
      characters: ['叶青', '林默'], mode: thought ? 'voiceover' : 'dialogue', lines: [
        { speaker: '叶青', kind: thought ? 'inner' : 'dialogue', text: '别走。' },
        { speaker: '林默', kind: 'dialogue', text: '来自上游。' },
        { speaker: '广播', kind: 'broadcast', text: '请下车。' },
      ], warnings: [] }] } })
  })
  await page.getByRole('button', { name: '连戏检查' }).click()
  const panel = page.getByRole('dialog', { name: '连戏检查' })
  const fromSpeech = panel.getByRole('button', { name: '第 1 句叶青改为心声，闭口留声' })
  const fromThought = panel.getByRole('button', { name: '第 1 句叶青改为对白，开口说话' })
  await expect(fromSpeech).toBeVisible({ timeout: 2200 })
  await expect(panel.getByRole('button', { name: /第 .* 句.*改为/ })).toHaveCount(1)
  await fromSpeech.click()
  await expect.poll(() => saved().nodes[0].data.params?.audio_mode).toBe('voiceover')
  expect(saved().nodes[0].data.prompt).toBe(prompt.replace('别走。', '【心声】别走。'))
  expect(saved().nodes[0].data.source_prompt).toBe(saved().nodes[0].data.prompt)
  expect(saved().nodes[0].data.params).toMatchObject({ speaker: '叶青', dialogue: '别走。', duration: 6, generate_audio: true })
  await expect(fromThought).toBeFocused()
  await fromThought.press('Enter')
  await expect.poll(() => saved().nodes[0].data.prompt).toBe(prompt)
  expect(saved().nodes[0].data.params?.audio_mode).toBe('dialogue')
  await page.keyboard.press('Escape')
  await page.keyboard.press('Control+z')
  await expect.poll(() => saved().nodes[0].data.params?.audio_mode).toBe('voiceover')
  expect(events.filter(url => /generations|\/runs|\/execute/.test(url))).toEqual([])
})

test('assign a missing speaker only on an unambiguous local line and undo', async ({ page, baseURL }) => {
  const prompt = '场景：车厢\n在场角色：叶青、林默\n台词（指定说话人）：下一站见。'
  const saved = await openCanvas(page, baseURL!, { nodes: [
    { ...graph.nodes[2], data: { label: '末班车', prompt, source_prompt: prompt,
      params: { characters: ['叶青', '林默'], duration: 7, generate_audio: true } } },
  ], edges: [] })
  await page.route('**/canvas/check-shots', route => {
    const assigned = route.request().postDataJSON().nodes[0].data.prompt.includes('台词（叶青）')
    return route.fulfill({ json: { items: [{ id: 'motion', label: '末班车', scene: '车厢', duration: 7,
      characters: ['叶青', '林默'], mode: 'dialogue', lines: [
        { speaker: assigned ? '叶青' : '', kind: 'dialogue', text: '下一站见。' },
        { speaker: '', kind: 'dialogue', text: '来自上游的台词。' },
      ], warnings: assigned ? [] : ['有对白未指定说话人'] }] } })
  })
  await page.getByRole('button', { name: '连戏检查' }).click()
  const box = page.getByRole('dialog', { name: '连戏检查' })
  await expect(box).toContainText('下一站见。')
  await expect(box.locator('.talk')).toHaveCount(0)
  const choose = box.getByRole('combobox', { name: /为第.*句指定说话人/ })
  await expect(choose).toHaveCount(1)
  await choose.selectOption('叶青')
  await expect.poll(() => saved().nodes[0].data.params?.speaker).toBe('叶青')
  expect(saved().nodes[0].data.prompt).toBe(prompt.replace('指定说话人', '叶青'))
  expect(saved().nodes[0].data.source_prompt).toBe(saved().nodes[0].data.prompt)
  await expect(box.locator('.talk')).toHaveCount(1)
  await expect(choose).toHaveCount(0)
  await page.keyboard.press('Escape')
  await page.keyboard.press('Control+z')
  await expect.poll(() => saved().nodes[0].data.prompt).toBe(prompt)
})

test('assigning the last uncredited line clears an obsolete mouth filter and keeps the original monologue', async ({ page, baseURL }) => {
  const prompt = '在场角色：叶青、林默\n林默（心声）：不要回头。\n对白（指定说话人）：下一站见。'
  const saved = await openCanvas(page, baseURL!, { nodes: [
    { ...graph.nodes[2], data: { label: '离站', prompt, source_prompt: '车站原稿',
      params: { characters: ['叶青', '林默'], duration: 7, generate_audio: true } } },
  ], edges: [] })
  await page.route('**/canvas/check-shots', route => {
    const assigned = route.request().postDataJSON().nodes[0].data.prompt.includes('对白（叶青）')
    return route.fulfill({ json: { items: [{ id: 'motion', label: '离站', duration: 7,
      characters: ['叶青', '林默'], mode: 'dialogue', lines: [
        { speaker: '林默', kind: 'inner', text: '不要回头。' },
        { speaker: assigned ? '叶青' : '', kind: 'dialogue', text: '下一站见。' },
      ], warnings: assigned ? [] : ['有对白未指定说话人'] }] } })
  })
  await page.getByRole('button', { name: '连戏检查' }).click()
  const box = page.getByRole('dialog', { name: '连戏检查' })
  const mouth = box.getByRole('combobox', { name: '按口型筛选' })
  await mouth.selectOption({ label: '说话人待确认' })
  await box.getByRole('combobox', { name: '为第 2 句指定说话人' }).selectOption('叶青')
  await expect.poll(() => saved().nodes[0].data.prompt).toBe(prompt.replace('指定说话人', '叶青'))
  expect(saved().nodes[0].data.source_prompt).toBe('车站原稿')
  expect(saved().nodes[0].data.params?.speaker).toBeFalsy()
  await expect(box.locator('.talk')).toHaveCount(1)
  await expect(mouth).toHaveValue('')
  await expect(box).toContainText('心声 · 闭口')
  await expect(box.getByRole('button', { name: '顺序预演' })).toBeEnabled()
})

test('find spoken words across shots without losing timecodes, reactions or the original text', async ({ page, baseURL }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: async (text: string) => { sessionStorage.setItem('line-copy', text) } },
    })
  })
  const items = [
    [{ kind: 'dialogue', speaker: '叶青', text: '什么时间到？' }],
    [{ kind: 'inner', speaker: '林默', text: '原来是她，还是那条蓝围巾。' },
      { kind: 'dialogue', speaker: '叶青', text: '你认错人了。' }],
    [{ kind: 'dialogue', speaker: '叶青', text: 'OK，蓝围巾是我的。' }],
  ].map((lines, i) => ({ id: 'part' + i, label: '镜头 ' + (i + 1), duration: 6, lines,
    scene: '车站', warnings: [], characters: ['林默', '叶青'] }))
  const script = { id: 'arrival', type: 'prompt' as const, position: { x: 200, y: 450 },
    data: { label: '站台原稿', prompt: '时段：夜晚\n动作：车灯掠过站牌。' } }
  await openCanvas(page, baseURL!, { nodes: [script, ...items.map(({ id, label }, i) =>
    ({ id, type: 'video_generation' as const, position: { x: i * 520, y: 0 },
      data: { label, prompt: '场景：车站\n时段：夜晚' } }))],
  edges: [{ id: 'story', source: script.id, target: 'part1' }] })
  let checks = 0
  await page.route('**/canvas/check-shots', route => { checks++; return route.fulfill({ json: { items } }) })
  await page.getByRole('button', { name: '连戏检查' }).click()
  const box = page.getByRole('dialog', { name: '连戏检查' })
  const search = box.getByRole('searchbox', { name: '搜索台词' })
  await expect(search).toBeVisible({ timeout: 3000 })
  await search.fill('蓝围巾')
  await expect(box.getByRole('article')).toHaveCount(2)
  await expect(box.locator('mark')).toHaveCount(2)
  await search.fill('原来 蓝围巾')
  const shot = box.getByRole('article')
  await expect(shot).toHaveCount(1)
  await expect(shot).toContainText('00:06')
  await expect(shot).toContainText('你认错人了。')
  await expect(shot.locator('mark')).toHaveText(['原来', '蓝围巾'])
  await box.getByRole('button', { name: '复制台词本' }).click()
  const copied = await page.evaluate(() => sessionStorage.getItem('line-copy'))
  expect(copied).toContain('00:06')
  expect(copied).toContain('原来是她，还是那条蓝围巾。')
  expect(copied).not.toContain('你认错人')
  await box.getByRole('button', { name: '顺序预演' }).click()
  const playback = page.getByRole('dialog', { name: '顺序预演' })
  await expect(playback).toContainText('你认错人了。')
  await expect(playback.locator('mark')).toHaveText(['原来', '蓝围巾'], { timeout: 2200 })
  await expect(playback).toContainText('预计起点 00:06.0')
  await expect(playback.locator('.sf-rehearsal-words')).toContainText('车灯掠过站牌。', { timeout: 2000 })
  await page.keyboard.press('Escape')
  await expect(search).toHaveValue('原来 蓝围巾')
  await search.fill('ok，蓝围巾')
  await expect(shot).toContainText('00:12')
  await search.fill('.*[')
  await expect(shot).toHaveCount(0)
  await expect(box.getByRole('button', { name: '复制台词本' })).toBeDisabled()
  await search.press('Escape')
  await expect(search).toHaveValue('')
  await expect(shot).toHaveCount(3)
  expect(checks).toBe(1)
})

test('a role rehearsal keeps original timecodes and complete shots but copies only the chosen voice', async ({ page, baseURL }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: async (text: string) => { sessionStorage.setItem('voice-copy', text) } },
    })
  })
  const items = [
    [{ kind: 'dialogue', speaker: '青', text: '你去哪儿？' }],
    [{ kind: 'inner', speaker: '叶青', text: '他怎么来了？' }, { kind: 'dialogue', speaker: '青', text: '快上车。' }],
    [{ kind: 'dialogue', speaker: '叶青', text: '稍等。' }],
  ].map((lines, i) => ({ id: 'take-' + i, label: '片段 ' + i, duration: 5, lines, warnings: [], characters: ['青', '叶青'] }))
  await openCanvas(page, baseURL!, {
    nodes: items.map(({ id, label }, i) => ({ id, type: 'video_generation', position: { x: i * 550, y: 0 }, data: { label } })), edges: [],
  })
  let checks = 0
  await page.route('**/canvas/check-shots', route => {
    checks++
    return route.fulfill({ json: { items } })
  })
  await page.getByRole('button', { name: '连戏检查' }).click()
  const box = page.getByRole('dialog', { name: '连戏检查' })
  const who = box.getByRole('combobox', { name: '按说话人筛选' })
  const kind = box.getByRole('combobox', { name: '按口型筛选' })
  await expect(who).toBeVisible({ timeout: 2500 })
  await who.selectOption({ label: '叶青' })
  await expect(box.getByRole('article')).toHaveCount(2)
  await kind.selectOption({ label: '心声 · 闭口' })
  await expect(box.getByRole('article')).toHaveAccessibleName('片段 1')
  await expect(box.getByRole('article')).toContainText('快上车。')
  await expect(box.getByRole('article')).toContainText('00:05')
  await box.getByRole('button', { name: '复制台词本' }).click()
  const copied = await page.evaluate(() => sessionStorage.getItem('voice-copy'))
  expect(copied).toContain('00:05')
  expect(copied).toContain('叶青（心声 · 闭口）他怎么来了？')
  expect(copied).not.toMatch(/快上车|稍等|你去哪儿/)
  await box.getByRole('button', { name: '顺序预演' }).click()
  await expect(page.getByRole('group', { name: '预演镜头' }).getByRole('button')).toHaveCount(1)
  await expect(page.getByRole('dialog', { name: '顺序预演' })).toContainText('快上车。')
  await page.keyboard.press('Escape')
  await expect(who).toHaveValue('叶青')
  await who.selectOption({ label: '青' })
  await expect(box.getByRole('article')).toHaveCount(0)
  await expect(box.getByRole('button', { name: '顺序预演' })).toBeDisabled()
  await expect(box.getByRole('button', { name: '复制台词本' })).toBeDisabled()
  await box.getByRole('button', { name: '清除台词筛选' }).click()
  await expect(box.getByRole('article')).toHaveCount(3)
  expect(checks).toBe(1)
})

test('shot review reads the current draft and locates a risky take without starting a run', async ({ page, baseURL }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: async (text: string) => { sessionStorage.setItem('qa-copied', text) } },
    })
  })
  const saved = await openCanvas(page, baseURL!, {
    ...twoActorShot,
    nodes: [
      ...twoActorShot.nodes!,
      { id: 'first', type: 'video_generation', position: { x: 480, y: 880 }, data: { label: '街景空镜' } },
    ],
  }, '?node=shot')
  const requested: string[] = []
  const bodies: CanvasGraphDocument[] = []
  page.on('request', req => {
    if (req.method() === 'POST' && req.url().includes('/canvas/')) requested.push(new URL(req.url()).pathname)
  })
  await page.route('**/canvas/check-shots', route => {
    bodies.push(route.request().postDataJSON())
    if (bodies.length === 1) return route.fulfill({ status: 422, json: { detail: '检查暂时不可用' } })
    return route.fulfill({ json: { items: [
      { id: 'shot', label: '街角重逢', scene: '街角', transition: '换场，不接尾帧', duration: 5,
        characters: ['林默', '叶青'], speech_seconds: 8, warnings: ['台词预计需要 8 秒，超过本镜时长。'],
        lines: [{ kind: 'inner', speaker: '叶青', text: '怎么是他？' }, { kind: 'dialogue', speaker: '林默', text: '许久不见。' }] },
      { id: 'first', label: '街景空镜', scene: '车站', duration: 4, warnings: [], lines: [], characters: [] },
    ] } })
  })
  const entry = page.getByRole('button', { name: '连戏检查' })
  await entry.click({ timeout: 4000 })
  const modal = page.getByRole('dialog', { name: '连戏检查' })
  await expect(modal.getByRole('alert')).toContainText('检查暂时不可用')
  await modal.getByRole('button', { name: '重试' }).click()
  await expect(modal).toContainText('街景空镜')
  await expect(modal).toContainText('换场，不接尾帧')
  await expect(modal).toContainText('叶青')
  await expect(modal).toContainText('心声')
  await expect(modal).toContainText('闭口')
  await expect(modal).toContainText('林默')
  await expect(modal).toContainText('台词预计需要 8 秒')
  await expect(modal.getByRole('article').first()).toHaveAccessibleName('街景空镜')
  await expect(modal.getByRole('article').last()).toContainText('00:04')
  await modal.getByRole('button', { name: '复制台词本' }).click()
  const text = await page.evaluate(() => sessionStorage.getItem('qa-copied'))
  expect(text).toContain('00:04')
  expect(text).toContain('叶青（心声 · 闭口）')
  expect(text).toContain('林默（对白 · 开口）')
  expect(text).not.toMatch(/台词预计需要|换场，不接尾帧/)
  expect(bodies[1].nodes.find(n => n.id === 'shot')?.data.prompt).toEqual(saved().nodes.find(n => n.id === 'shot')?.data.prompt)
  await modal.getByRole('button', { name: /有提醒/ }).click()
  await expect(modal).not.toContainText('街景空镜')
  await expect(modal.getByRole('article')).toContainText('00:04')
  await page.setViewportSize({ width: 360, height: 700 })
  expect(await modal.locator('.sf-modal-body').evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await modal.getByRole('button', { name: '定位街角重逢' }).click()
  await expect(modal).toHaveCount(0)
  await expect(node(page, 'shot')).toHaveClass(/is-selected/)
  const path = '/api/v1' + workspace + '/check-shots'
  expect(requested).toEqual([path, path])
})

test('next shot pins a typed line to its owner and reuses only the chosen matching voice sample', async ({ page, baseURL }) => {
  const saved = await openCanvas(page, baseURL!, {
    nodes: twoActorShot.nodes!.map(n => n.id !== 'audio' ? n : {
      ...n, type: 'project_asset', data: { label: '林默试音', asset_kind: 'audio', asset_id: 'wav', audio_url: '/static/lin.wav' },
    }),
    edges: twoActorShot.edges!.map(e => e.id !== 'voice' ? e : {
      ...e, role: 'voice_reference', voice_actor: '林默',
    }),
  }, '?node=shot')
  await node(page, 'shot').getByRole('button', { name: '新建下一镜' }).click()
  const dialog = page.getByRole('dialog', { name: '新建下一镜' })
  const sound = dialog.getByLabel('声音处理')
  const who = dialog.getByLabel('发声角色')
  const useVoice = dialog.getByRole('checkbox', { name: '沿用林默的音色' })
  const create = dialog.getByRole('button', { name: '创建镜头' })
  await sound.selectOption('inner')
  await dialog.getByLabel('台词内容').fill('还好我没有迟到。')
  await expect(useVoice).not.toBeChecked()
  await useVoice.check()
  await dialog.getByLabel('出镜角色').fill('叶青、林默')
  await expect(who).toHaveValue('林默')
  await dialog.getByLabel('出镜角色').fill('叶青')
  await expect(useVoice).toHaveCount(0)
  await expect(create).toBeDisabled()
  await expect(who).toHaveValue('')
  await who.selectOption('叶青')
  await expect(create).toBeEnabled()
  await expect(useVoice).toHaveCount(0)
  await dialog.getByRole('button', { name: '空镜' }).click()
  await sound.selectOption('narration')
  await expect(dialog.getByLabel('台词内容')).toHaveValue('')
  await dialog.getByRole('button', { name: '接动作' }).click()
  await sound.selectOption('inner')
  await expect(dialog.getByLabel('台词内容')).toHaveValue('还好我没有迟到。')
  await dialog.getByLabel('出镜角色').fill('林默')
  await who.selectOption('林默')
  await useVoice.check()
  await create.click()
  const count = twoActorShot.nodes!.length
  await expect.poll(() => saved().nodes.length).toBe(count + 1)
  const next = saved().nodes[count]
  expect(next.data.params).toMatchObject({ characters: ['林默'], audio_mode: 'voiceover', speaker: '林默', generate_audio: true })
  const links = saved().edges.filter(e => e.target === next.id)
  expect(links.filter(e => e.role !== 'reference')).toMatchObject([{ source: 'audio', role: 'voice_reference', voice_actor: '林默' }])
  expect(links.filter(e => e.role === 'reference').map(e => e.source).sort()).toEqual(['ref0', 'ref2', 'ref3'])
  await page.keyboard.press('Control+z')
  await expect.poll(() => saved().edges.length).toBe(twoActorShot.edges!.length)
})

test('next shot keeps scripted turns in order without lending inner speech to the selected actor', async ({ page, baseURL }) => {
  const saved = await openCanvas(page, baseURL!, twoActorShot, '?node=shot')
  const submissions = observeSubmissions(page)
  await node(page, 'shot').getByRole('button', { name: '新建下一镜' }).click()
  const dialog = page.getByRole('dialog', { name: '新建下一镜' })
  const sound = dialog.getByLabel('声音处理')
  const create = dialog.getByRole('button', { name: '创建镜头' })
  await sound.selectOption('dialogue')
  const line = '叶青（心声）：他认出我了？'
  await dialog.getByLabel('台词内容').fill(line)
  await expect(create).toBeDisabled()
  await dialog.getByRole('button', { name: '按原稿识别' }).click()
  await expect(dialog.getByLabel('发声角色')).toHaveCount(0)
  const script = dialog.getByLabel('逐句台词')
  await expect(script).toHaveValue(line)
  await script.fill(line + '\n没有标注名字')
  await expect(dialog).toContainText('第 2 行')
  await expect(create).toBeDisabled()
  const text = line + '\n林默：你也来了？\n叶青：嗯。\n列车广播：请先下后上。'
  await script.fill(text)
  await expect(dialog).toContainText('叶青 · 闭口')
  await expect(dialog).toContainText('林默 · 开口')
  await expect(dialog).toContainText('列车广播 · 闭口')
  await dialog.getByLabel('出镜角色').fill('叶青')
  await expect(create).toBeDisabled()
  await dialog.getByLabel('出镜角色').fill('林默、叶青')
  await page.setViewportSize({ width: 360, height: 720 })
  expect(await dialog.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await create.click()
  const count = twoActorShot.nodes!.length
  await expect.poll(() => saved().nodes.length).toBe(count + 1)
  const next = saved().nodes[count]
  expect(next.data.params).toMatchObject({ audio_mode: 'dialogue', dialogue: text })
  expect(next.data.params?.speaker).toBeFalsy()
  expect(next.data.prompt?.split(line)).toHaveLength(2)
  expect(next.data.prompt).not.toContain('唯一主说话人')
  expect(submissions).toEqual([])
})

test('next shot locates individual voice cues and fixes only the missing speaker without submitting', async ({ page, baseURL }) => {
  const saved = await openCanvas(page, baseURL!, twoActorShot, '?node=shot')
  const submissions = observeSubmissions(page)
  await node(page, 'shot').getByRole('button', { name: '新建下一镜' }).click()
  const dialog = page.getByRole('dialog', { name: '新建下一镜' })
  await dialog.getByRole('button', { name: '反打', exact: true }).click()
  await dialog.getByLabel('声音处理').selectOption('script')
  const action = dialog.getByLabel('镜头动作')
  const script = dialog.getByLabel('逐句台词')
  const cast = dialog.getByLabel('出镜角色')
  const create = dialog.getByRole('button', { name: '创建镜头' })
  await cast.fill('林默、叶青')
  await action.fill('风吹动窗帘。')
  const lines = '【叶青·心声】他看见我了吗？\n林默：等等。小夏：车来了。林默：等等。'
  await script.fill('△ 她抬头。\n' + lines)
  await dialog.getByRole('button', { name: '移到镜头动作' }).click()
  await expect(action).toHaveValue('风吹动窗帘。\n△ 她抬头。')
  await expect(script).toHaveValue(lines)
  await expect(create).toBeDisabled()
  await dialog.getByRole('button', { name: '让小夏出镜' }).click()
  await expect(cast).toHaveValue('林默、叶青、小夏')
  await expect(create).toBeEnabled()
  await cast.fill('林默、叶青')
  await dialog.getByRole('button', { name: '改为画外音' }).click()
  const corrected = lines.replace('小夏：', '【画外音】小夏：')
  await expect(script).toHaveValue(corrected)
  await expect(dialog).toContainText('小夏 · 闭口')
  await expect(dialog).toContainText('叶青 · 闭口')
  await page.setViewportSize({ width: 360, height: 720 })
  await dialog.getByRole('button', { name: /定位第 4 句/ }).click()
  await expect(script).toBeFocused()
  const range = await script.evaluate((el: HTMLTextAreaElement) => [el.selectionStart, el.selectionEnd])
  expect(range).toEqual([corrected.lastIndexOf('林默：'), corrected.length])
  expect(await dialog.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await create.click()
  const count = twoActorShot.nodes!.length
  await expect.poll(() => saved().nodes.length).toBe(count + 1)
  const next = saved().nodes[count]
  expect(next.data.params?.dialogue).toBe('【叶青·心声】他看见我了吗？\n林默：等等。\n【画外音】小夏：车来了。\n林默：等等。')
  expect(next.data.prompt?.split('她抬头。')).toHaveLength(2)
  expect(next.data.prompt).not.toContain('单人近景')
  expect(next.data.prompt).toContain('反打到林默、叶青')
  expect(next.data.params?.characters).toEqual(['林默', '叶青'])
  expect(submissions).toEqual([])
})

test('next shot offers a fitting model duration without silently increasing the render time', async ({ page, baseURL }) => {
  const saved = await openCanvas(page, baseURL!, twoActorShot, '?node=shot')
  const submissions = observeSubmissions(page)
  await page.route('**/api/v1/models/available*', route => route.fulfill({ json: { models: [
    { ...localVideoModel, model_str: 'demo:video', specs: { duration: ['12', '6', '10', '10'] } },
  ] } }))
  await page.reload()
  const source = node(page, 'shot')
  await expect(source.getByRole('button', { name: '选择模型：本机视频' })).toBeVisible()
  await source.getByRole('button', { name: '新建下一镜' }).click()
  const dialog = page.getByRole('dialog', { name: '新建下一镜' })
  await dialog.getByLabel('声音处理').selectOption('inner')
  const words = dialog.getByLabel('台词内容')
  await words.fill('雨'.repeat(75))
  await expect(dialog).toContainText('建议拆镜')
  await words.fill('如果你在这里'.repeat(5))
  await expect(dialog).toContainText('台词约 7.5 秒')
  const extend = dialog.getByRole('button', { name: '改为 10 秒' })
  await expect(dialog).toContainText('本镜 6 秒')
  await extend.click()
  await expect(dialog).toContainText('本镜 10 秒')
  await dialog.getByRole('button', { name: '恢复 6 秒' }).click()
  await extend.click()
  await dialog.getByRole('button', { name: '创建镜头' }).click()
  await expect.poll(() => saved().nodes.length).toBe(twoActorShot.nodes!.length + 1)
  const next = saved().nodes.find(n => !twoActorShot.nodes!.some(item => item.id === n.id))!
  expect(next.data.params).toMatchObject({ audio_mode: 'voiceover', duration: 10, speaker: '林默' })
  expect(saved().nodes.find(n => n.id === 'shot')!.data.params?.duration).toBe(6)
  expect(submissions).toEqual([])
})

for (const cut of ['接动作', '反打', '换场', '空镜']) {
  test('next shot drafts a ' + cut + ' without carrying old cues, frames or sound', async ({ page, baseURL }) => {
    if (cut === '反打') await page.setViewportSize({ width: 375, height: 740 })
    if (cut === '空镜') await page.setViewportSize({ width: 320, height: 640 })
    const submissions: string[] = []
    page.on('request', req => {
      if (req.method() === 'POST' && req.url().includes('/canvas/')) submissions.push(req.url())
    })
    const saved = await openCanvas(page, baseURL!, twoActorShot, '?node=shot')
    await node(page, 'shot').getByRole('button', { name: '新建下一镜' }).click({ timeout: 4000 })
    const dialog = page.getByRole('dialog', { name: '新建下一镜' })
    await dialog.getByRole('button', { name: cut, exact: true }).click()
    const create = dialog.getByRole('button', { name: '创建镜头' })
    if (cut === '换场') {
      await expect(create).toBeDisabled()
      await dialog.getByLabel('新场景').fill('候车室')
    } else if (cut === '反打') {
      await expect(dialog.getByLabel('出镜角色')).toHaveValue('叶青')
      await dialog.getByLabel('声音处理').selectOption({ label: '内心独白' })
      await expect(create).toBeDisabled()
      await dialog.getByLabel('台词内容').fill('他怎么会在这里？')
    }
    if (cut === '空镜') {
      await expect(dialog.getByLabel('出镜角色')).toHaveCount(0)
      await expect(dialog.getByLabel('发声角色')).toHaveCount(0)
      await dialog.getByLabel('声音处理').selectOption({ label: '画外旁白' })
      await dialog.getByLabel('台词内容').fill('雨又落了下来。')
    }
    const action = cut === '空镜' ? '雨滴沿伞尖滑落。' : '停下脚步，抬起视线。'
    await dialog.getByLabel('镜头动作').fill(action)
    await expect(create).toBeInViewport()
    const cancel = dialog.getByRole('button', { name: '取消', exact: true })
    expect((await cancel.boundingBox())?.y).toEqual((await create.boundingBox())?.y)
    await create.click()
    await expect(dialog).toHaveCount(0)
    const count = twoActorShot.nodes!.length
    await expect.poll(() => saved().nodes.length).toBe(count + 1)
    const next = saved().nodes.find(n => !twoActorShot.nodes!.some(item => item.id === n.id))!
    const data = next.data
    expect(data).toMatchObject({ model_str: 'demo:video', params: { duration: 6, ratio: '16:9', resolution: '720p' } })
    expect(data.prompt).toContain(action)
    if (cut === '换场') {
      expect(data.params?.scene_time).toBeUndefined()
      expect(data.prompt).not.toContain('深夜')
    } else {
      expect(data.params?.scene_time).toBe('深夜')
      expect(data.prompt).toContain('场景时间：深夜')
    }
    expect(JSON.stringify(data)).not.toMatch(/许久不见|递出信封|audio_start_seconds|"seed"/)
    const incoming = saved().edges.filter(e => e.target === next.id)
    const refs = incoming.filter(e => e.role === 'reference').map(e => e.source).sort()
    expect(incoming.filter(e => e.role !== 'reference').map(e => [e.source, e.role])).toEqual(
      cut === '接动作' ? [['shot', 'tail_frame']] : [],
    )
    if (cut === '换场') {
      expect(data.params).toMatchObject({ scene: '候车室', scene_change: true })
      expect(data.prompt).not.toMatch(/街角|雨伞/)
      expect(data.params?.scene_key).toBeUndefined()
      expect(refs).toEqual(['ref0', 'ref1'])
    } else if (cut === '反打') {
      expect(data.params).toMatchObject({ scene: '街角', characters: ['叶青'], audio_mode: 'voiceover', speaker: '叶青' })
      expect(data.prompt).toContain('不出字幕')
      expect(data.prompt).toContain('叶青（内心独白）：他怎么会在这里？')
      expect(data.prompt).not.toContain('林默')
      expect(refs).toEqual(['ref1', 'ref2', 'ref3'])
    } else if (cut === '空镜') {
      expect(data.params).toMatchObject({ scene: '街角', characters: ['无'], audio_mode: 'voiceover' })
      expect(data.prompt).toContain('旁白：雨又落了下来。')
      expect(data.prompt).not.toMatch(/林默|叶青/)
      expect(refs).toEqual(['ref2', 'ref3'])
    } else {
      expect(data.params).toMatchObject({ scene_key: 'ext', audio_mode: 'silent' })
      expect(refs).toEqual(['ref0', 'ref1', 'ref2', 'ref3'])
    }
    expect(submissions).toEqual([])
    await expect(node(page, next.id)).toHaveClass(/is-selected/)
    await page.keyboard.press('Control+z')
    await expect(node(page, next.id)).toHaveCount(0)
    await expect.poll(() => saved().edges.length).toBe(twoActorShot.edges!.length)
  })
}

test('a linked draft preserves the ordered frame and actor voice inputs without copying output media or rewiring later shots', async ({ page, baseURL }) => {
  const source: CanvasGraphDocument['nodes'][number] = {
    ...graph.nodes[2], data: { ...graph.nodes[2].data,
      model_str: 'model-local', asset_id: 'old', asset_ids: ['old'], asset_url: '/static/night-walk.mp4',
      run_state: { status: 'succeeded', task_id: 'finished', asset_ids: ['old'] },
    },
  }
  const saved = await openCanvas(page, baseURL!, {
    viewport: { x: 30, y: 75, zoom: 0.64 },
    nodes: [graph.nodes[0], graph.nodes[1], source,
      { id: 'actor', type: 'project_asset', data: { label: '林默', asset_kind: 'audio' }, position: { x: 0, y: 600 } },
      { id: 'tail', type: 'image_generation', data: { label: '出门' }, position: { x: 500, y: 650 } },
      { id: 'next', type: 'video_generation', data: { label: '上车' }, position: { x: 1730, y: 200 } }],
    edges: [...graph.edges, { id: 'text', source: 'story', target: 'motion' },
      { id: 'audio', source: 'actor', target: 'motion', role: 'voice_reference', voice_actor: '林默' },
      { id: 'end', source: 'tail', target: 'motion', role: 'tail_frame' },
      { id: 'following', source: 'motion', target: 'next', role: 'tail_frame' }],
  })
  const posts = observeSubmissions(page)
  const { nodes, edges } = saved()
  for (const id of ['motion', 'keyframe']) {
    await node(page, id).click({ button: 'right', position: { x: 50, y: 50 } })
    await page.getByRole('menuitem', { name: /复用输入建草稿/ }).click({ timeout: 2200 })
    await expect.poll(() => saved().nodes.length).toBe(nodes.length + 1)
    const draft = saved().nodes.find(n => !nodes.some(original => n.id === original.id))!
    const original = nodes.find(n => n.id === id)!
    await expect(node(page, draft.id)).toHaveClass(/is-selected/)
    expect(draft.data).toMatchObject({ prompt: original.data.prompt, params: original.data.params })
    expect(draft.data.model_str).toBe(original.data.model_str)
    for (const key of ['status', 'run_state', 'asset_id', 'asset_ids', 'asset_url', 'video_url', 'preview_url']) expect(draft.data[key]).toBeUndefined()
    const inputs = (items: CanvasGraphDocument['edges'], target: string) => items.filter(e => e.target === target)
      .map(e => [e.source, e.role || '', e.voice_actor || ''])
    expect(inputs(saved().edges, draft.id)).toEqual(inputs(edges, id))
    expect(saved().edges.some(e => e.source === draft.id)).toBe(false)
    expect(saved().edges.find(e => e.target === 'next')?.source).toBe('motion')
    expect(saved().nodes.find(n => n.id === 'motion')?.data.video_url).toBe(source.data.video_url)
    await page.keyboard.press('Control+z')
    await expect(node(page, draft.id)).toHaveCount(0)
    await expect.poll(() => saved().edges.length).toBe(edges.length)
  }
  expect(posts).toEqual([])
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

function compareImages(second = '/comic-styles/hong-kong-cinema.webp'): Partial<CanvasGraphDocument> {
  return {
    nodes: [
      { id: 'look-B', type: 'project_asset', position: { x: 550, y: 0 },
        data: { label: '定妆图 · 第二版', asset_kind: 'image', asset_id: 'look-b', asset_url: second } },
      { ...graph.nodes[1], position: { x: 0, y: 0 }, data: { ...graph.nodes[1].data, label: '街角 · 第一版' } },
    ],
    edges: [],
  }
}

test('a normal size note can still be dragged and double clicked to edit in place', async ({ page, baseURL }) => {
  const saved = await openCanvas(page, baseURL!, {
    nodes: [{ id: 'note', type: 'note', position: { x: 220, y: 110 }, data: { label: '注释', note_text: '听者闭口' } }],
    edges: [], viewport: { x: 200, y: 160, zoom: 1 },
  })
  const card = node(page, 'note')
  const body = card.locator('.sf-note-text')
  const box = (await body.boundingBox())!
  await page.mouse.move(box.x + 20, box.y + 10)
  await page.mouse.down()
  await page.mouse.move(box.x + 100, box.y + 10, { steps: 8 })
  await page.mouse.up()
  await expect.poll(() => saved().nodes[0].position.x).toBeGreaterThan(270)
  await body.dblclick()
  const input = card.getByRole('textbox')
  await expect(input).toHaveValue('听者闭口')
  await input.fill('只有司机开口')
  await input.press('Escape')
  await expect.poll(() => saved().nodes[0].data.note_text).toBe('只有司机开口')
})

test('a small canvas note opens at reading size and saves plain text without changing the viewport', async ({ page, baseURL }) => {
  const body = '车站相遇 · 返修清单\n00:02.25  口型 · 闭口听广播。'
  const saved = await openCanvas(page, baseURL!, {
    nodes: [{ id: 'note', type: 'note', position: { x: 420, y: 180 }, data: { label: '返修清单', note_text: body, width: 350 } }],
    edges: [], viewport: { x: 220, y: 120, zoom: .32 },
  })
  const card = node(page, 'note')
  await card.locator('.sf-note-text').dblclick()
  const expanded = page.getByRole('dialog', { name: '全屏编辑：返修清单' })
  const input = expanded.getByRole('textbox', { name: '编辑注释' })
  await expect(input).toHaveValue(body, { timeout: 2100 })
  await expect(expanded.getByRole('toolbar', { name: '文本格式' })).toHaveCount(0)
  await input.fill(body + '\n已确认')
  await page.keyboard.press('Control+s')
  await expect.poll(() => saved().nodes[0].data.note_text).toBe(body + '\n已确认')
  await page.keyboard.press('Escape')
  await expect(expanded).toHaveCount(0)
  await expect(card.locator('.sf-note-text')).toContainText('已确认')
  expect(saved().viewport?.zoom).toBeCloseTo(.32)
  await card.click()
  await card.getByRole('button', { name: '放大注释' }).click()
  await expect(input).toHaveValue(body + '\n已确认')
  await expanded.getByRole('button', { name: '完成' }).click()
  await expect(expanded).toHaveCount(0)
  await page.keyboard.press('Control+z')
  await expect.poll(() => saved().nodes[0].data.note_text).toBe(body)
})

test('review marks create an editable repair draft and a separate checklist in one undo', async ({ page, baseURL }) => {
  await page.route('**/review-repair.mp4', r => r.fulfill({ contentType: 'audio/wav',
    headers: { 'Accept-Ranges': 'bytes' }, body: silentTrack(5) }))
  const saved = await openCanvas(page, baseURL!, {
    nodes: graph.nodes.map(n => n.id === 'motion' ? { ...n, data: { ...n.data, video_url: '/static/review-repair.mp4' } } : n),
  }, '?node=motion')
  const posts = observeSubmissions(page)
  const original = saved().nodes[2]
  const clip = node(page, 'motion').locator('video').first()
  await expect(clip).toHaveJSProperty('duration', 5)
  await clip.evaluate((v: HTMLVideoElement) => { v.pause(); v.currentTime = 1.25 })
  await node(page, 'motion').getByRole('button', { name: '审片标记' }).click()
  const dialog = page.getByRole('dialog', { name: /审片标记/ })
  const create = dialog.getByRole('button', { name: '建返修草稿' })
  await expect(dialog.locator('video')).toHaveJSProperty('duration', 5)
  await expect(create).toHaveCount(0)
  await dialog.getByRole('button', { name: '标记口型' }).click()
  const note = '听见广播时保持闭口。' + '仅检查眼神。'.repeat(45)
  await dialog.getByRole('textbox', { name: '审片备注' }).fill(note)
  await create.click({ timeout: 2100 })
  await expect(page.getByText(/时间点和备注会.*保存在项目/)).toBeVisible()
  await page.getByRole('button', { name: '取消', exact: true }).click()
  expect(saved().nodes).toHaveLength(graph.nodes.length)
  await expect(dialog.getByRole('textbox', { name: '审片备注' })).toHaveValue(note)
  await create.click()
  await page.getByRole('button', { name: '创建草稿', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  await expect.poll(() => saved().nodes.length).toBe(graph.nodes.length + 2)
  const draft = saved().nodes.find(n => n.type === 'video_generation' && n.id !== 'motion')!
  const checklist = saved().nodes.find(n => n.type === 'note')!
  expect(checklist.data.note_text).toContain('00:01.25  口型 · ' + note)
  expect(draft.data).toMatchObject({ label: '街角重逢 · 返修', prompt: original.data.prompt, params: original.data.params })
  expect(draft.data.video_url).toBeUndefined()
  expect(saved().edges.filter(e => e.target === draft.id)).toMatchObject([{ source: 'keyframe', role: 'first_frame' }])
  expect(saved().edges.some(e => e.target === checklist.id || e.source === checklist.id)).toBe(false)
  expect(saved().nodes.find(n => n.id === 'motion')?.data.video_url).toBe(original.data.video_url)
  await expect(node(page, draft.id)).toBeInViewport()
  const text = node(page, checklist.id).locator('.sf-note-text')
  await expect(text).toBeInViewport()
  expect(await text.evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true)
  await page.keyboard.press('Control+z')
  await expect.poll(() => saved().nodes.length).toBe(graph.nodes.length)
  expect(saved().edges).toHaveLength(graph.edges.length)
  expect(posts).toEqual([])
})

test('canvas review marks stay with the video, follow the playhead and replay beside the workshop take', async ({ page, baseURL }) => {
  const shots = [
    { id: 'v1', type: 'video_generation' as const, position: { x: 100, y: 90 },
      data: { label: '重逢', video_url: '/static/sample-a.mp4?sig=short' } },
    { id: 'v2', type: 'video_generation' as const, position: { x: 690, y: 90 },
      data: { label: '重逢', video_url: '/static/sample-b.mp4', story_clip_id: 'clip1', story_project_id: 'film' } },
  ]
  await page.addInitScript(() => {
    localStorage.setItem('sf.clipMarks:tester:film:clip1:' + location.origin + '/static/sample-b.mp4',
      JSON.stringify([{ at: 117, kind: '角色', note: '手里的伞换人了' }]))
  })
  await page.route('**/sample-*.mp4*', r => r.fulfill({ contentType: 'audio/wav',
    headers: { 'Accept-Ranges': 'bytes' }, body: silentTrack(5) }))
  const saved = await openCanvas(page, baseURL!, { nodes: shots, edges: [] }, '?node=v1')
  const submissions = observeSubmissions(page)
  const first = node(page, 'v1')
  const video = first.locator('video').first()
  await expect(video).toHaveJSProperty('duration', 5)
  await video.evaluate((v: HTMLVideoElement) => { v.pause(); v.currentTime = 2.42 })
  await first.getByRole('button', { name: '审片标记' }).click({ timeout: 2350 })
  const modal = page.getByRole('dialog', { name: /审片标记/ })
  await expect(modal.getByRole('button', { name: '本集标记' })).toHaveCount(0)
  await expect(modal.locator('video')).toHaveJSProperty('currentTime', 2.42)
  await modal.getByRole('button', { name: '标记口型' }).click()
  await modal.getByRole('textbox', { name: '审片备注' }).fill('广播时乘客开口了')
  await page.keyboard.press('Escape')
  await expect(modal).toHaveCount(0)
  const keys = await page.evaluate(() => Object.keys(localStorage).filter(k => k.startsWith('sf.clipMarks:')))
  expect(keys).toHaveLength(2)
  expect(keys.join()).not.toContain('sig=')
  await page.reload()
  await expect(first).toBeVisible()
  await page.keyboard.press('Control+a')
  await page.getByRole('button', { name: '视频对照', exact: true }).click()
  const d = page.getByRole('dialog', { name: '视频对照' })
  await d.getByRole('button', { name: '视频 B 00:01.17 角色' }).click()
  await expect(d.getByText('手里的伞换人了')).toBeVisible()
  await d.getByRole('button', { name: '视频 A 00:02.42 口型' }).click()
  await expect(d.getByText('广播时乘客开口了')).toBeVisible()
  await expect(d.locator('video').first()).toHaveJSProperty('currentTime', 2.42)
  await expect(d.locator('video').last()).toHaveJSProperty('currentTime', 2.42)
  await d.getByRole('button', { name: '循环标记前后各一秒' }).click()
  await expect(d.locator('video').first()).toHaveJSProperty('paused', false)
  await page.keyboard.press('Escape')
  expect(saved().nodes).toEqual(shots)
  expect(submissions).toEqual([])
})

async function openVideoComparison(page: Page, baseURL: string) {
  const shots = ['街角 · 第一版', '街角 · 第二版'].map((label, i) => ({
    id: 'shot' + i, type: 'video_generation' as const, position: { x: 100 + 580 * i, y: 100 },
    data: { label, prompt: i ? '停下脚步，向远处望去。' : '转头，停下脚步。', video_url: '/static/take-' + i + '.mp4' },
  }))
  await page.route('**/take-*.mp4', r => r.fulfill({ contentType: 'audio/wav',
    headers: { 'Accept-Ranges': 'bytes' }, body: silentTrack(r.request().url().includes('take-0') ? 6 : 4) }))
  const saved = await openCanvas(page, baseURL!, { nodes: shots.reverse(), edges: [] })
  const before = saved().nodes
  const submissions = observeSubmissions(page)
  const launch = page.getByRole('button', { name: '视频对照', exact: true })
  await expect(launch).toHaveCount(0)
  await page.keyboard.press('Control+a')
  await launch.click({ timeout: 2700 })
  const d = page.getByRole('dialog', { name: '视频对照' })
  const videos = d.locator('video')
  await expect(videos).toHaveCount(2)
  await expect(videos.first()).toHaveAttribute('src', /take-0\.mp4/)
  await expect(videos.last()).toHaveAttribute('src', /take-1\.mp4/)
  await expect(d.getByRole('slider', { name: '同步进度' })).toHaveAttribute('max', '4')
  return { saved, before, submissions, launch, d, videos }
}

test('canvas video comparison retries at the same frame and preserves the open draft and controls', async ({ page, baseURL }) => {
  const { saved, before, submissions, d, videos } = await openVideoComparison(page, baseURL!)
  const seek = d.getByRole('slider', { name: '同步进度' })
  await seek.fill('2.5')
  const audio = d.getByRole('button', { name: '听 B' })
  const slow = d.getByRole('button', { name: '半速播放' })
  await audio.click()
  await slow.click()
  for (const [width, height] of [[375, 667], [320, 568], [480, 320], [568, 320]]) {
    await page.setViewportSize({ width, height })
    for (const video of await videos.all()) {
      await expect(video).toBeInViewport({ ratio: 0.99 })
      expect((await video.boundingBox())!.height).toBeGreaterThan(100)
    }
    await expect(d.getByText('对照提示词')).toBeInViewport({ ratio: 0.99 })
    await expect(audio).toBeInViewport({ ratio: 0.99 })
    await expect(seek).toBeInViewport({ ratio: 0.99 })
  }
  await d.getByText('对照提示词').click()
  await page.route('**/lost-take.mp4', route => route.fulfill({ status: 404 }))
  await videos.first().evaluate((v: HTMLVideoElement) => { v.src = '/static/lost-take.mp4' })
  await expect(d.getByRole('alert')).toContainText('视频 A')
  await d.getByRole('button', { name: '重试' }).click()
  await expect(seek).toBeFocused()
  await expect(seek).toHaveValue('2.5')
  await expect(d.getByText('停下脚步，向远处望去。')).toBeVisible()
  await expect(audio).toHaveAttribute('aria-pressed', 'true')
  await expect(slow).toHaveAttribute('aria-pressed', 'true')
  for (const video of await videos.all()) {
    await expect(video).toHaveJSProperty('currentTime', 2.5)
    await expect(video).toHaveJSProperty('paused', true)
  }
  await page.keyboard.press('ArrowRight')
  await expect(videos.last()).toHaveJSProperty('currentTime', 2.6)
  expect(saved().nodes).toEqual(before)
  expect(submissions).toEqual([])
})

test('canvas video comparison syncs two selected clips, switches audio and opens the chosen draft without edits', async ({ page, baseURL }) => {
  const { saved, before, submissions, launch, d, videos } = await openVideoComparison(page, baseURL!)
  await expect(d).toContainText('街角 · 第二版')
  await expect(d.getByText('单独预览历史版')).toHaveCount(0)
  await d.getByRole('button', { name: '同步播放' }).click()
  await expect(videos.last()).toHaveJSProperty('paused', false)
  await d.getByRole('button', { name: '听 B' }).click()
  await expect(videos.first()).toHaveJSProperty('muted', true)
  await expect(videos.last()).toHaveJSProperty('muted', false)
  await d.getByRole('slider', { name: '同步进度' }).fill('2.5')
  await expect.poll(() => videos.evaluateAll(els => els.map(el => (el as HTMLVideoElement).currentTime))).toEqual([2.5, 2.5])
  await page.setViewportSize({ width: 568, height: 320 })
  await expect(d.getByText('对照提示词')).toBeInViewport({ ratio: 1, timeout: 1200 })
  await d.getByText('对照提示词').click()
  await expect(d.getByText('停下脚步，向远处望去。')).toBeVisible()
  await page.setViewportSize({ width: 1280, height: 720 })
  await page.keyboard.press('Escape')
  await expect(launch).toBeVisible()
  await launch.click()
  await d.getByRole('button', { name: '定位视频 B' }).click()
  await expect(d).toHaveCount(0)
  await expect(node(page, 'shot1')).toHaveClass(/is-selected/)
  await expect(node(page, 'shot0')).not.toHaveClass(/is-selected/)
  expect(saved().nodes).toEqual(before)
  expect(submissions).toEqual([])
})

test('image comparison respects canvas order and supports a keyboard wipe, swap and linked zoom without editing', async ({ page, baseURL }) => {
  const saved = await openCanvas(page, baseURL!, compareImages())
  const submissions = observeSubmissions(page)
  await page.keyboard.press('Control+a')
  const launch = page.getByRole('button', { name: '图片对照', exact: true })
  await launch.click({ timeout: 3500 })
  const dialog = page.getByRole('dialog', { name: '图片对照' })
  const images = dialog.locator('.sf-image-pair-pane img')
  await expect(images).toHaveCount(2)
  await expect(images.first()).toHaveAttribute('alt', '街角 · 第一版')
  await expect.poll(() => images.evaluateAll(els => els.every(el => (el as HTMLImageElement).naturalWidth > 0))).toBe(true)
  await dialog.getByRole('button', { name: '滑动', exact: true }).click()
  const wipe = dialog.getByRole('slider', { name: '对照分界线' })
  await expect(wipe).toHaveAttribute('aria-valuenow', '50')
  await wipe.press('ArrowRight')
  await expect(wipe).toHaveAttribute('aria-valuenow', '51')
  await wipe.press('End')
  await expect(wipe).toHaveAttribute('aria-valuenow', '100')
  await wipe.press('Home')
  await expect(wipe).toHaveAttribute('aria-valuenow', '0')
  await dialog.getByRole('button', { name: '交换左右' }).click()
  await expect(images.first()).toHaveAttribute('alt', '定妆图 · 第二版')
  await dialog.getByRole('button', { name: '并排', exact: true }).click()
  await expect(wipe).toHaveCount(0)
  await dialog.getByRole('button', { name: '同步放大到 2 倍' }).click()
  await expect.poll(() => images.evaluateAll(els => els.map(el => new DOMMatrix(getComputedStyle(el).transform).a))).toEqual([2, 2])
  const rect = await dialog.locator('.sf-image-pair-pane').first().boundingBox()
  await page.mouse.move(rect!.x + rect!.width / 2, rect!.y + rect!.height / 2)
  await page.mouse.down()
  await page.mouse.move(rect!.x + rect!.width / 4, rect!.y + rect!.height / 3)
  await page.mouse.up()
  // 两张图横向随手势同步移动，纵向仍小于窗口，不应把黑边拖进来。
  const offsets = () => images.evaluateAll(els => els.map(el => {
    const matrix = new DOMMatrix(getComputedStyle(el).transform)
    return [matrix.e, matrix.f]
  }))
  for (const [x, y] of await offsets()) {
    expect(x).toBeCloseTo(-rect!.width / 4, 0)
    expect(y).toBe(0)
  }
  await dialog.getByRole('button', { name: '复位' }).click()
  expect(await offsets()).toEqual([[0, 0], [0, 0]])
  expect(await images.evaluateAll(els => els.map(el => new DOMMatrix(getComputedStyle(el).transform).a))).toEqual([1, 1])
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(launch).toBeVisible()
  expect(saved().nodes.map(n => n.id)).toEqual(['look-B', 'keyframe'])
  expect(submissions).toEqual([])
})

test('image comparison keeps both zoomed pictures in view when panning to the edge and rotating', async ({ page, baseURL }) => {
  await openCanvas(page, baseURL!, compareImages())
  await page.keyboard.press('Control+a')
  await page.getByRole('button', { name: '图片对照', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '图片对照' })
  await dialog.getByRole('button', { name: '滑动', exact: true }).click()
  await dialog.getByRole('button', { name: '同步放大到 4 倍' }).click()
  const stage = dialog.locator('.sf-image-pair-stage')
  for (const [width, height] of [[375, 667], [568, 320], [1366, 768]]) {
    await page.setViewportSize({ width, height })
    await expect(stage).toBeInViewport({ ratio: 0.99 })
    const area = (await stage.boundingBox())!
    expect(area.height).toBeGreaterThan(height / 2)
    if (width === 375) {
      await page.mouse.move(area.x + 0.8 * area.width, area.y + 0.1 * area.height)
      await page.mouse.down()
      await page.mouse.move(area.x - 3 * area.width, area.y + 4 * area.height, { steps: 4 })
      await page.mouse.up()
    }
    for (const img of await stage.locator('img').all()) {
      const bounds = (await img.boundingBox())!
      expect(bounds.x + bounds.width).toBeCloseTo(area.x + area.width, 0)
      expect(bounds.y).toBeCloseTo(area.y, 0)
      expect(bounds.width).toBeGreaterThanOrEqual(area.width)
      expect(bounds.height).toBeGreaterThanOrEqual(area.height)
    }
  }
})

test('image comparison fits phones and retries a single broken source in place', async ({ page, baseURL }) => {
  let fail = true
  await page.setViewportSize({ width: 360, height: 700 })
  await page.route('**/static/look-b.png', route => fail ? route.fulfill({ status: 404 }) : route.fulfill({
    contentType: 'image/svg+xml', body: '<svg width="120" height="300" xmlns="http://www.w3.org/2000/svg"></svg>',
  }))
  await openCanvas(page, baseURL!, compareImages('/static/look-b.png'))
  await page.keyboard.press('Control+a')
  await page.getByRole('button', { name: '图片对照', exact: true }).click({ timeout: 4000 })
  const dialog = page.getByRole('dialog', { name: '图片对照' })
  const retry = dialog.getByRole('button', { name: '重试加载 定妆图 · 第二版' })
  await expect(retry).toBeVisible()
  fail = false
  await retry.click()
  await expect(dialog).toContainText('120 × 300')
  await expect(retry).toHaveCount(0)
  await expect(dialog.getByRole('button', { name: '并排', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await dialog.getByRole('button', { name: '滑动', exact: true }).click()
  const wipe = dialog.getByRole('slider')
  const box = (await wipe.boundingBox())!
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.mouse.down()
  await page.mouse.move(box.x + 95, box.y + 30)
  await page.mouse.up()
  expect(Number(await wipe.getAttribute('aria-valuenow'))).toBeGreaterThan(65)
  for (const width of [320, 390, 768]) {
    await page.setViewportSize({ width, height: 620 })
    expect(await dialog.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
    expect(await dialog.locator('.sf-image-pair-tools').evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
    await expect(dialog.getByRole('button', { name: '并排', exact: true })).toHaveCSS('white-space', 'nowrap')
    await expect(dialog.getByRole('button', { name: '关闭' })).toBeInViewport()
    await expect(wipe).toBeInViewport()
  }
})

test('image comparison stays hidden for mixed media and unfinished nodes', async ({ page, baseURL }) => {
  const nodes = [graph.nodes[1], graph.nodes[2]]
  await openCanvas(page, baseURL!, { nodes, edges: [] })
  await page.keyboard.press('Control+a')
  await expect(page.getByRole('toolbar', { name: '多选节点操作' })).toBeVisible()
  await expect(page.getByRole('button', { name: '图片对照' })).toHaveCount(0)
})

test('image comparison opens from the result and switches only connected image references', async ({ page, baseURL }) => {
  const initial = compareImages()
  const target = initial.nodes![1]
  const first = initial.nodes![0]
  const saved = await openCanvas(page, baseURL!, {
    ...initial,
    nodes: [target, first, graph.nodes[0], {
      id: 'look-C', type: 'image_generation', position: { x: 550, y: 500 },
      data: { label: '街角 · 建筑', preview_url: '/comic-styles/cinematic-realism.webp' },
    }, { id: 'blank', type: 'image_generation', position: { x: 100, y: 500 }, data: { label: '候选图' } }],
    edges: ['story', 'look-B', 'blank', 'look-C'].map(source => ({ id: source, source, target: target.id })),
  }, '?node=keyframe')
  const submissions = observeSubmissions(page)
  const current = node(page, 'keyframe')
  await current.click({ button: 'right', position: { x: 50, y: 50 } })
  await page.getByRole('menuitem', { name: '与参考图对照' }).click({ timeout: 3000 })
  const dialog = page.getByRole('dialog', { name: '图片对照' })
  const selector = dialog.getByRole('combobox', { name: '选择对照参考图' })
  await expect(selector.getByRole('option')).toHaveCount(2)
  await expect(selector).toHaveValue('look-B')
  const images = dialog.locator('.sf-image-pair-pane img')
  await expect(images.last()).toHaveAttribute('alt', '街角 · 第一版')
  await dialog.getByRole('button', { name: '交换左右' }).click()
  await selector.press('ArrowDown')
  await expect(selector).toBeFocused()
  await expect(images.first()).toHaveAttribute('alt', '街角 · 第一版')
  await expect(images.last()).toHaveAttribute('alt', '街角 · 建筑')
  await page.keyboard.press('ArrowUp')
  await expect(images.last()).toHaveAttribute('alt', '定妆图 · 第二版')
  await page.setViewportSize({ width: 320, height: 660 })
  expect(await dialog.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(page.getByRole('menu', { name: '节点操作' })).toHaveCount(0)
  expect(saved().edges).toHaveLength(4)
  expect(submissions).toEqual([])
})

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

test('related lines follow the selection without changing the saved graph or hiding linked inputs', async ({ page, baseURL }) => {
  const saved = await openCanvas(page, baseURL!, { viewport: { x: 48, y: 188, zoom: 0.56 } })
  await expectConnections(page)
  await node(page, 'story').click()
  await page.getByRole('button', { name: '画布设置' }).click()
  const filter = page.getByRole('button', { name: '只看关联线' })
  await filter.click({ timeout: 2000 })
  await expect(filter).toHaveAttribute('aria-pressed', 'true')
  await expect(path(page, 'description')).toHaveCount(1)
  await expect(path(page, 'first-frame')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await node(page, 'motion').click()
  await expect(path(page, 'first-frame')).toHaveCount(1)
  await expect(path(page, 'description')).toHaveCount(0)
  await page.keyboard.press('b')
  await expect(page.locator('.beef-canvas-edge-group')).toHaveCount(0)
  await page.keyboard.press('b')
  await expect(path(page, 'description')).toHaveCount(0)
  await expect(path(page, 'first-frame')).toHaveCount(1)
  await page.keyboard.press('Shift+b')
  await expectConnections(page)
  await expect(page.locator('.sf-graph-stage')).toHaveAttribute('data-edge-count', '2')
  expect(saved().edges).toEqual(graph.edges)
})

test('a long node rail keeps distant selections visible after search and keyboard navigation', async ({ page, baseURL }) => {
  const nodes = Array.from({ length: 120 }, (_, i) => ({
    id: 'shot-' + i, type: 'video_generation' as const, position: { x: (i % 12) * 560, y: Math.floor(i / 12) * 420 },
    data: { label: '镜头 ' + String(i + 1).padStart(3, '0') },
  }))
  await openCanvas(page, baseURL!, { nodes, edges: [] }, '?node=shot-119')
  const rail = page.getByRole('complementary', { name: '画布节点导航' })
  const items = rail.locator('.sf-canvas-rail-item')
  const active = rail.locator('.sf-canvas-rail-item.on')
  const height = () => rail.locator('.sf-canvas-rail-list').evaluate(el => el.scrollHeight)
  await expect(items).toHaveCount(nodes.length)
  await expect(active).toContainText('镜头 120')
  await expect(active).toBeInViewport({ ratio: .95 })
  const before = await height()
  await active.focus()
  await page.keyboard.press('ArrowUp')
  await expect(items.nth(118)).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect(active).toBeFocused()
  const search = rail.getByLabel('搜索画布节点')
  await search.fill('镜头 062')
  await expect(items).toHaveCount(1)
  await items.first().click()
  await search.fill('')
  await expect(items).toHaveCount(nodes.length)
  await expect(active).toContainText('镜头 062')
  await expect(active).toBeInViewport({ ratio: .95 })
  expect(await height()).toBe(before)
})

test('node rail stars sync to another tab in read-only mode without saving the graph', async ({ page, context, baseURL }) => {
  const updates: string[] = []
  context.on('request', req => { if (req.method() === 'PUT' && req.url().endsWith(workspace)) updates.push(req.url()) })
  await openCanvas(page, baseURL!)
  const rail = page.getByRole('complementary', { name: '画布节点导航' })
  const peer = await context.newPage()
  await openCanvas(peer, baseURL!)
  await peer.getByRole('button', { name: '只读查看' }).click()
  const other = peer.getByRole('complementary', { name: '画布节点导航' })
  const first = other.getByTitle('给「街角重逢」添加星标')
  await first.focus()
  await peer.keyboard.press('Enter')
  await expect(rail.getByRole('button', { name: '只看星标 1' })).toBeVisible()
  await expect(peer.locator('.sf-presence-banner')).toContainText('只读')
  await peer.close()
  await page.bringToFront()
  await rail.getByTitle('给「分镜脚本」添加星标').click()
  await rail.getByRole('button', { name: '只看星标 2' }).click()
  await expect(rail.locator('.sf-canvas-rail-item')).toHaveCount(2)
  await rail.getByRole('tab', { name: '视频' }).click()
  await expect(rail.locator('.sf-canvas-rail-item')).toHaveCount(1)
  expect(updates).toEqual([])
  await page.reload()
  await page.setViewportSize({ width: 360, height: 720 })
  if (!await rail.isVisible()) await page.getByRole('button', { name: /展开节点列表|展开节点栏/ }).first().click()
  await rail.getByRole('button', { name: '只看星标 2' }).click()
  await expect(rail.locator('.sf-canvas-rail-item')).toHaveCount(2)
  await rail.getByTitle('取消「分镜脚本」的星标').click()
  await expect(rail).toBeVisible()
  await rail.locator('.sf-canvas-rail-item').click()
  await expect(rail).toBeHidden()
  await expect(node(page, 'motion')).toHaveClass(/is-selected/)
})

test('the related rail frames the current node and both sides without changing selection or layout', async ({ page, baseURL }) => {
  const nodes = graph.nodes.map(n => n.id === 'motion' ? { ...n, position: { x: 2790, y: 215 } } : n)
  nodes.push({ ...graph.nodes[0], id: 'side-note', position: { x: 1500, y: 50 }, data: { label: '无关笔记' } })
  const saved = await openCanvas(page, baseURL!, { nodes }, '?node=keyframe')
  const rail = page.getByRole('complementary', { name: '画布节点导航' })
  await rail.getByRole('tab', { name: '关联' }).click()
  await rail.getByRole('button', { name: '同屏查看关联节点' }).click({ timeout: 2000 })
  for (const n of nodes) await expect(node(page, n.id)).toBeInViewport({ ratio: 0.98 })
  await expect(node(page, 'keyframe')).toHaveClass(/is-selected/)
  await expect(node(page, 'keyframe').locator('.sf-node-composer')).toHaveCount(0, { timeout: 1200 })
  await expect(node(page, 'motion')).toHaveClass(/is-related/, { timeout: 1200 })
  await expect(path(page, 'first-frame')).toHaveClass(/is-node-related/, { timeout: 1200 })
  const opacity = () => node(page, 'side-note').evaluate(el => Number(getComputedStyle(el).opacity))
  await expect.poll(opacity, { timeout: 1000 }).toBeLessThan(0.6)
  await expect(rail.locator('.sf-canvas-rail-item')).toHaveCount(2)
  await rail.getByRole('button', { name: '返回当前节点' }).click()
  await expect(node(page, 'keyframe').locator('.sf-node-composer-send')).toBeInViewport({ ratio: 0.96 })
  await rail.getByRole('button', { name: '同屏查看关联节点' }).click()
  await node(page, 'keyframe').click({ position: { x: 42, y: 35 } })
  await expect(node(page, 'keyframe').locator('.sf-node-composer-send')).toBeVisible()
  await expect.poll(opacity).toBe(1)
  expect(saved().nodes.map(n => n.position)).toEqual(nodes.map(n => n.position))
})

test('phone image tools fit after opening the selected node from a distant connection overview', async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await openCanvas(page, baseURL!, {}, '?node=keyframe')
  await page.getByRole('button', { name: /展开节点列表|展开节点栏/ }).first().click()
  const rail = page.getByRole('complementary', { name: '画布节点导航' })
  await rail.getByRole('tab', { name: '关联' }).click()
  await rail.getByRole('button', { name: '同屏查看关联节点' }).click()
  await expect(rail).toBeHidden()
  await node(page, 'keyframe').click({ position: { x: 30, y: 20 } })
  const tools = page.getByRole('toolbar', { name: '图片工具' })
  for (const width of [390, 320, 430]) {
    await page.setViewportSize({ width, height: 768 })
    await expect.poll(async () => {
      const rect = await tools.boundingBox()
      return !!rect && rect.x >= 4 && rect.x + rect.width <= width - 4
    }, { timeout: 1600 }).toBe(true)
  }
  await tools.getByRole('button', { name: '更多操作' }).click()
  await expect(page.getByRole('menu', { name: '更多操作' }).getByText('编辑元素')).toBeVisible()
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

test('overview shows what a draft is about and uses only real output thumbnails', async ({ page, baseURL }) => {
  const draft = { ...graph.nodes[2], id: 'draft', position: { x: 10, y: 150 },
    data: { label: '镜头 01', prompt: '天色暗了下来。', params: { scene: '箱根小站', ratio: '16:9' } } }
  const action = { ...draft, id: 'action', position: { x: 10, y: 600 },
    data: { label: '镜头 02', prompt: '他拎起了行李。', params: { ratio: '16:9' } } }
  await openCanvas(page, baseURL!, {
    viewport: { x: 116, y: 90, zoom: 0.3 }, nodes: [draft, action, graph.nodes[2]], edges: [],
  })
  const first = node(page, 'draft').locator('.beef-node-lod')
  await expect(first).toContainText('箱根小站')
  await expect(first.locator('img')).toHaveCount(0)
  await expect(node(page, 'action').locator('.beef-node-lod')).toContainText('他拎起了行李')
  await expect(node(page, 'motion').locator('.beef-node-lod img')).toHaveAttribute('src', /night-walk\.mp4/)
  await node(page, 'draft').click()
  await expect(node(page, 'draft').getByRole('group', { name: '视频草稿' })).toContainText('天色暗了下来')
})

test('text node can split dialogue turns while preserving the cast and silent lips for thoughts and PA', async ({ page, baseURL }) => {
  const prompt = '场景：月台\n在场角色：林默、叶青\n林默：你别走！叶青（内心）：还是被他发现了。\n车站广播：前往南站的列车即将发车，请旅客们带好随身物品，依次排队上车。'
  const story = { ...graph.nodes[0], data: { prompt, label: '对话稿', width: 260 } }
  const saved = await openCanvas(page, baseURL!, { nodes: [story], edges: [] }, '?node=story')
  const open = node(page, 'story').getByRole('button', { name: '按台词拆镜' })
  await open.click()
  const dialog = page.getByRole('dialog', { name: '按台词拆镜' })
  await expect(dialog.getByText('仅林默开口')).toBeVisible()
  await expect(dialog.getByText('叶青 · 内心 · 闭口')).toBeVisible()
  await expect(dialog.getByText('车站广播 · 闭口')).toBeVisible()
  await expect(dialog.getByLabel('镜头 01 时长')).toHaveValue('3')
  expect(Number(await dialog.getByLabel('镜头 03 时长').inputValue())).toBeGreaterThan(5)
  await dialog.getByLabel('镜头 02 时长').fill('5')
  await dialog.getByRole('button', { name: '创建 3 个节点' }).click()
  await expect.poll(() => saved().nodes.length).toBe(4)
  const [original, first, thought, pa] = saved().nodes
  expect(original.data.prompt).toBe(prompt)
  expect(first.data.params).toMatchObject({ audio_mode: 'dialogue', speaker: '林默', dialogue: '你别走！' })
  expect(thought.data.params).toMatchObject({ audio_mode: 'voiceover', speaker: '叶青', duration: 5, dialogue: '还是被他发现了。' })
  expect(pa.data.params).toMatchObject({ audio_mode: 'voiceover', scene: '月台', characters: ['林默', '叶青'], generate_audio: true })
  expect(pa.data.params?.speaker).toBeUndefined()
  expect(pa.data.prompt).not.toContain('被他发现')
  await page.keyboard.press('Control+z')
  await expect.poll(() => saved().nodes.length).toBe(1)
})

test('numbered dialogue can split turns, inherit chosen looks, rejoin and create only on confirmation', async ({ page, baseURL }) => {
  const prompt = '镜头7（12秒）：\n场景：车站\n在场角色：林默、叶青\n林默（心声）：她也来了。【开口】早。\n叶青：早上好！\n镜头10：△ 汽笛响起。'
  const story = { ...graph.nodes[0], data: { prompt, label: '重逢' } }
  const looks = ['cinematic-realism', 'nineties-hong-kong-film'].map((filename, i) => ({
    id: 'actor-' + i, type: 'project_asset' as const, position: { x: 550 + i * 380, y: 50 },
    data: { label: '林默', asset_kind: 'character', asset_url: '/comic-styles/' + filename + '.webp' },
  }))
  const saved = await openCanvas(page, baseURL!, { nodes: [story, ...looks], edges: [] }, '?node=story')
  const posts: string[] = []
  page.on('request', r => { if (r.method() === 'POST') posts.push(r.url()) })
  await node(page, 'story').getByRole('button', { name: '按镜头创建视频节点' }).click()
  const d = page.getByRole('dialog', { name: '按镜头创建视频节点' })
  const split = d.getByRole('button', { name: '按开口顺序拆成 3 镜' })
  await expect(split).toBeVisible({ timeout: 2000 })
  await d.getByLabel('镜头 07 时长').fill('15')
  await d.getByRole('button', { name: '林默 · 参考图 2' }).click()
  await split.click()
  await expect(d.getByLabel('镜头 07-02 时长')).toHaveValue('5')
  await expect(d.getByRole('button', { name: '林默 · 参考图 2', pressed: true })).toHaveCount(3)
  await d.getByLabel('镜头 07-02 时长').fill('6')
  await d.getByRole('button', { name: '合回镜头 07' }).click()
  await expect(d.getByLabel('镜头 07 时长')).toHaveValue('15')
  await split.click()
  await expect(d.getByLabel('镜头 07-02 时长')).toHaveValue('6')
  await d.getByLabel('到原稿第几镜结束').fill('1')
  expect(saved().nodes).toHaveLength(3)
  await d.getByRole('button', { name: '创建 3 个节点' }).click()
  await expect.poll(() => saved().nodes.length).toBe(6)
  const parts = saved().nodes.slice(3)
  expect(parts.map(n => [n.data.label, n.data.params?.speaker, n.data.params?.audio_mode, n.data.params?.duration])).toEqual([
    ['镜头 07-01', '林默', 'voiceover', 5], ['镜头 07-02', '林默', 'dialogue', 6], ['镜头 07-03', '叶青', 'dialogue', 5],
  ])
  expect(parts.map(n => n.data.params?.dialogue)).toEqual(['她也来了。', '早。', '早上好！'])
  expect(saved().edges.map(e => e.source)).toEqual(['actor-1', 'actor-1', 'actor-1'])
  expect(saved().nodes[0].data.prompt).toBe(prompt)
  expect(posts.filter(path => /\/(submit|generate|run|runs)(\/|$)/.test(path))).toEqual([])
  await page.keyboard.press('Control+z')
  await expect.poll(() => saved().nodes.length).toBe(3)
})

test('text node previews a numbered storyboard, places independent shots and undoes as one', async ({ page, baseURL }) => {
  const prompt = '雨夜的故事\n镜头 1（2.5秒）：\n场景：车站\n在场角色：林默\n林默（内心）：又晚了。\n镜头 2：叶青：快上来！\n镜头 3（8秒）：站台上空无一人。'
  const story = { ...graph.nodes[0], data: { prompt, label: '末班车', width: 232 } }
  const saved = await openCanvas(page, baseURL!, { nodes: [story, graph.nodes[1]], edges: [] }, '?node=story')
  const posted: string[] = []
  page.on('request', r => { if (r.method() === 'POST') posted.push(new URL(r.url()).pathname) })
  const open = node(page, 'story').getByRole('button', { name: '按镜头创建视频节点' })
  await open.click()
  const dialog = page.getByRole('dialog', { name: '按镜头创建视频节点' })
  await expect(dialog.getByText(/雨夜的故事/)).toBeVisible()
  await expect(dialog.getByLabel('镜头 01 时长')).toHaveValue('3')
  await dialog.getByRole('button', { name: '取消' }).click()
  expect(saved().nodes).toHaveLength(2)
  await open.click()
  await dialog.getByRole('button', { name: '16:9' }).click()
  const submit = dialog.getByRole('button', { name: '创建 3 个节点' })
  const duration = dialog.getByLabel('镜头 02 时长')
  await duration.fill('31')
  await expect(submit).toBeDisabled()
  await duration.fill('6')
  await submit.click()
  await expect(dialog).toHaveCount(0)
  await expect.poll(() => saved().nodes.length).toBe(5)
  const [original, image, a, b, c] = saved().nodes
  expect(original.data.prompt).toBe(prompt)
  const draft = node(page, a.id).getByRole('group', { name: '视频草稿' })
  await expect(draft).toBeInViewport({ ratio: 0.99 })
  await expect(draft).toContainText('车站')
  await expect(draft.getByText('3 秒', { exact: true })).toBeVisible()
  await expect(draft).toContainText('林默（内心）：又晚了。')
  await expect(draft).not.toContainText('快上来')
  await expect(node(page, b.id).getByRole('group', { name: '视频草稿' })).toContainText('叶青：快上来！')
  expect(a.type).toBe('video_generation')
  expect(a.data.params).toMatchObject({ ratio: '16:9', duration: 3, scene: '车站', speaker: '林默', audio_mode: 'voiceover', generate_audio: true })
  expect(b.data).toMatchObject({ prompt: '叶青：快上来！', params: { duration: 6, audio_mode: 'dialogue', speaker: '叶青' } })
  expect(c.data).toMatchObject({ prompt: '站台上空无一人。', params: { duration: 8 } })
  expect(c.data.params?.speaker).toBeUndefined()
  expect(saved().edges).toEqual([])
  for (const shot of [a, b, c]) {
    expect(shot.position.x > image.position.x + 256 || shot.position.y > image.position.y + 168).toBeTruthy()
  }
  await page.keyboard.press('Control+z')
  await expect.poll(() => saved().nodes.length).toBe(2)
  expect(saved().nodes[0].data.prompt).toBe(prompt)
  expect(posted.filter(url => /generations|\/runs|\/execute/.test(url))).toEqual([])
})

test('a storyboard range keeps original shot numbers, duration and only the chosen references', async ({ page, baseURL }) => {
  const prompt = [11, 12, 15, 16].map(n => '镜头 ' + n + '：\n在场角色：林默\n林默（心声）：第' + n + '次。').join('\n')
  const story = { ...graph.nodes[0], data: { prompt, label: '回忆' } }
  const looks = ['cinematic-realism', 'nineties-hong-kong-film'].map((file, i) => ({
    id: 'look-' + i, type: 'project_asset' as const, position: { x: 550 + i * 380, y: 50 },
    data: { label: '林默', asset_kind: 'character', asset_url: '/comic-styles/' + file + '.webp' },
  }))
  const saved = await openCanvas(page, baseURL!, { nodes: [story, ...looks], edges: [] }, '?node=story')
  await node(page, 'story').getByRole('button', { name: '按镜头创建视频节点' }).click()
  const d = page.getByRole('dialog', { name: '按镜头创建视频节点' })
  const from = d.getByLabel('从原稿第几镜开始')
  const to = d.getByLabel('到原稿第几镜结束')
  await d.getByLabel('镜头 11 时长').fill('31')
  await d.getByLabel('镜头 15 时长').fill('8')
  await d.evaluate(async el => { await Promise.all(el.getAnimations().map(a => a.finished)) })
  await from.click()
  const top = (await from.boundingBox())!.y
  await from.clear()
  await expect(d.getByRole('button', { name: /^创建/ })).toBeDisabled()
  expect(Math.abs((await from.boundingBox())!.y - top)).toBeLessThan(2)
  await from.fill('2')
  await to.fill('3')
  await expect(d.getByRole('status')).toHaveText('2 镜 · 13 秒')
  const shot = (n: number) => d.getByRole('region', { name: '镜头 ' + n })
  await expect(shot(15).getByText('林默 · 心声 · 闭口')).toBeVisible()
  await shot(15).getByRole('button', { name: '林默 · 参考图 2' }).click()
  await d.getByRole('button', { name: '沿用到另 1 镜' }).click()
  await d.getByRole('button', { name: '选取全部镜头' }).click()
  await expect(shot(11).getByRole('button', { name: '林默 · 参考图 2' })).toHaveAttribute('aria-pressed', 'false')
  await expect(shot(12).getByRole('button', { name: '林默 · 参考图 2' })).toHaveAttribute('aria-pressed', 'true')
  await expect(d.getByRole('button', { name: '创建 4 个节点' })).toBeDisabled()
  await from.fill('3')
  await to.fill('2')
  await expect(d.getByRole('status')).toContainText('起始镜头不能晚于结束镜头')
  await expect(d.getByRole('button', { name: /^创建/ })).toBeDisabled()
  await to.fill('3')
  await expect(d.getByRole('status')).toHaveText('1 镜 · 8 秒')
  await d.getByRole('button', { name: '创建 1 个节点' }).click()
  await expect.poll(() => saved().nodes.length).toBe(4)
  expect(saved().nodes[0].data.prompt).toBe(prompt)
  expect(saved().nodes[3].data).toMatchObject({
    label: '镜头 15', params: { speaker: '林默', audio_mode: 'voiceover', duration: 8 },
  })
  expect(saved().edges.map(e => [e.source, e.target])).toEqual([['look-1', saved().nodes[3].id]])
  await page.keyboard.press('Control+z')
  await expect.poll(() => saved().nodes.length).toBe(3)
  expect(saved().edges).toEqual([])
})

test('selecting a scene keeps numbered shots, edited timing and only the matching night references', async ({ page, baseURL }) => {
  const prompt = [
    '雨停以后', '1-1 候车亭｜日｜外', '镜头11：△ 林默坐下。', '镜头13：林默：明天见。',
    '1-2 候车亭｜夜｜外', '镜头15：林默（心声）：他没来。', '镜头16：△ 林默收起伞。',
  ].join('\n')
  const story = { ...graph.nodes[0], data: { prompt, label: '重逢' } }
  const places = ['日', '夜'].map((light, i) => ({
    id: 'place-' + i, type: 'project_asset' as const, position: { x: 550 + i * 380, y: 50 },
    data: { label: '候车亭·' + light, asset_kind: 'scene', asset_url: '/comic-styles/cinematic-realism.webp' },
  }))
  const saved = await openCanvas(page, baseURL!, { nodes: [story, ...places], edges: [] }, '?node=story')
  await node(page, 'story').getByRole('button', { name: '按镜头创建视频节点' }).click()
  const d = page.getByRole('dialog', { name: '按镜头创建视频节点' })
  const scene = d.getByRole('combobox', { name: '按场次选镜' })
  await expect(scene).toBeVisible()
  await expect(d.getByRole('region', { name: '镜头 13' })).not.toContainText('1-2')
  await d.getByLabel('镜头 15 时长').fill('8')
  await page.setViewportSize({ width: 360, height: 640 })
  await scene.selectOption({ label: '1-1 候车亭｜日｜外 · 2 镜' })
  await expect(d.getByRole('region', { name: '镜头 11' })).toContainText('候车亭·日')
  await expect(d.getByRole('region', { name: '镜头 15' })).toHaveCount(0)
  await scene.selectOption({ label: '1-2 候车亭｜夜｜外 · 2 镜' })
  await expect(d.getByRole('status')).toHaveText('2 镜 · 13 秒')
  await expect(d.getByRole('region', { name: '镜头 15' })).toContainText('候车亭·夜')
  await expect(d.getByRole('region', { name: '镜头 16' })).toContainText('时段：夜')
  await d.getByRole('button', { name: '创建 2 个节点' }).click()
  await expect.poll(() => saved().nodes.length).toBe(5)
  expect(saved().nodes[0].data.prompt).toBe(prompt)
  expect(saved().nodes[3].data).toMatchObject({ label: '镜头 15', params: {
    speaker: '林默', scene: '候车亭', scene_time: '夜', duration: 8, audio_mode: 'voiceover',
  } })
  expect(saved().edges.map(e => [e.source, e.target])).toEqual([['place-1', saved().nodes[3].id], ['place-1', saved().nodes[4].id]])
})

test('storyboard looks apply to untouched shots only and keep the selected role and voice cues', async ({ page, baseURL }) => {
  const prompt = '镜头1：\n在场角色：林默\n林默（内心）：我又回来了。\n镜头2：\n在场角色：林默\n林默：你好。\n镜头3：\n在场角色：林默\n林默撑开雨伞。\n镜头4：\n在场角色：林默\n他朝远处跑去。'
  const story = { ...graph.nodes[0], data: { prompt, label: '雨夜' } }
  const looks = ['cinematic-realism', 'nineties-hong-kong-film'].map((filename, i) => ({
    id: 'look-' + i, type: 'project_asset' as const, position: { x: 550 + i * 380, y: 50 },
    data: { label: '林默', asset_kind: 'character', asset_url: '/comic-styles/' + filename + '.webp' },
  }))
  const saved = await openCanvas(page, baseURL!, { nodes: [story, ...looks], edges: [] }, '?node=story')
  const posted: string[] = []
  page.on('request', r => { if (r.method() === 'POST') posted.push(new URL(r.url()).pathname) })
  await node(page, 'story').getByRole('button', { name: '按镜头创建视频节点' }).click()
  const dialog = page.getByRole('dialog', { name: '按镜头创建视频节点' })
  const shot = (i: number) => dialog.getByRole('region', { name: '镜头 0' + i })
  const choice = (i: number, n: number) => shot(i).getByRole('button', { name: '林默 · 参考图 ' + n })
  const link = dialog.getByRole('checkbox', { name: /自动连接同名素材/ })
  await expect(dialog.getByText(/0 条连线/)).toBeVisible()
  await choice(2, 1).click()
  await choice(3, 2).click()
  await choice(3, 2).click()
  await choice(1, 2).hover()
  await expect(page.getByRole('img', { name: '预览 角色 · 林默' })).toBeVisible()
  await choice(1, 2).click()
  await shot(1).getByRole('button', { name: '沿用到另 1 镜' }).click()
  await link.uncheck()
  await expect(choice(1, 2)).toHaveCount(0)
  await link.check()
  await expect(choice(1, 2)).toHaveAttribute('aria-pressed', 'true')
  await expect(choice(2, 1)).toHaveAttribute('aria-pressed', 'true')
  await expect(choice(3, 2)).toHaveAttribute('aria-pressed', 'false')
  await expect(choice(4, 2)).toHaveAttribute('aria-pressed', 'true')
  await expect(dialog.getByText(/3 条连线/)).toBeVisible()
  await dialog.getByRole('button', { name: '创建 4 个节点' }).click()
  await expect.poll(() => saved().nodes.length).toBe(7)
  const shots = saved().nodes.slice(3)
  expect(shots.map(s => saved().edges.filter(e => e.target === s.id).map(e => e.source)))
    .toEqual([['look-1'], ['look-0'], [], ['look-1']])
  expect(shots[0].data.params).toMatchObject({ speaker: '林默', audio_mode: 'voiceover' })
  expect(posted.filter(path => /\/(submit|generate|run)(\/|$)/.test(path))).toEqual([])
})

test('storyboard speech timing can extend a selection without overwriting edits, short lines or oversized takes', async ({ page, baseURL }) => {
  const line = '林默（心声）：他在车站已经等了三个小时。'
  const prompt = [line, line, '叶青：嗯。', line, '叶青：' + '我一直在等你。'.repeat(33)]
    .map((words, i) => '镜头' + (i + 1) + '（2秒）：\n' + words).join('\n')
  const story = { ...graph.nodes[0], data: { prompt, label: '雨夜' } }
  const saved = await openCanvas(page, baseURL!, { nodes: [story], edges: [] }, '?node=story')
  await node(page, 'story').getByRole('button', { name: '按镜头创建视频节点' }).click()
  const d = page.getByRole('dialog', { name: '按镜头创建视频节点' })
  const time = (n: number) => d.getByLabel('镜头 0' + n + ' 时长')
  const extend = d.getByRole('checkbox', { name: /按语速延长/ })
  await expect(extend).not.toBeChecked()
  await time(1).fill('3')
  for (const [width, height] of [[844, 390], [568, 320], [320, 568]]) {
    await page.setViewportSize({ width, height })
    await expect.poll(() => d.locator('.sf-modal-body').evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThan(2)
  }
  await expect(d.getByText(/按语速延长.*2 镜.*4 秒/)).toBeVisible()
  await extend.check()
  await expect(d.getByRole('status')).toHaveText('5 镜 · 15 秒')
  await expect(time(1)).toHaveValue('3')
  await expect(time(2)).toHaveValue('4')
  await expect(time(3)).toHaveValue('2')
  await expect(time(5)).toHaveValue('2')
  await extend.uncheck()
  await expect(d.getByRole('status')).toHaveText('5 镜 · 11 秒')
  await expect(time(2)).toHaveValue('2')
  await extend.check()
  await time(2).fill('6')
  await expect(d.getByRole('status')).toHaveText('5 镜 · 17 秒')
  await expect(d.getByText('建议拆成多镜')).toBeVisible()
  await d.getByRole('button', { name: '创建 5 个节点' }).click()
  await expect.poll(() => saved().nodes.length).toBe(6)
  expect(saved().nodes.slice(1).map(n => n.data.params?.duration)).toEqual([3, 6, 2, 4, 2])
  expect(saved().nodes[0].data.prompt).toBe(prompt)
})

test('storyboard timing is optional, counts speech only and suggests another shot beyond the duration limit', async ({ page, baseURL }) => {
  const long = '他在车站已经等了三个小时。'.repeat(13)
  const prompt = '镜头一（2秒）：\n△ 他看向车门。林默（心声）：他在车站已经等了三个小时。\n第二镜（2秒）：\n' +
    '场景：车厢\n林默：' + long + '\n镜头３（4秒）：\n叶青：好。'
  const story = { ...graph.nodes[0], data: { prompt, label: '长台词', width: 232 } }
  const saved = await openCanvas(page, baseURL!, { nodes: [story], edges: [] }, '?node=story')
  await node(page, 'story').getByRole('button', { name: '按镜头创建视频节点' }).click()
  const dialog = page.getByRole('dialog', { name: '按镜头创建视频节点' })
  await expect(dialog.getByText(/3 镜 · 8 秒/)).toBeVisible()
  const first = dialog.getByRole('region', { name: '镜头 01' })
  const second = dialog.getByRole('region', { name: '镜头 02' })
  await expect(first.getByText(/台词约 3\.5 秒/)).toBeVisible({ timeout: 2500 })
  await expect(first.getByRole('spinbutton')).toHaveValue('2')
  await expect(second.getByText(/建议拆成多镜/)).toBeVisible()
  await expect(second.getByRole('button')).toHaveCount(0)
  await expect(dialog.getByRole('region', { name: '镜头 03' })).not.toContainText('台词约')
  await page.setViewportSize({ width: 320, height: 568 })
  const adopt = first.getByRole('button', { name: '改为 4 秒' })
  await expect(adopt).toBeVisible()
  expect(await dialog.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThan(2)
  await adopt.click()
  await expect(first.getByRole('spinbutton')).toHaveValue('4')
  await expect(adopt).toHaveCount(0)
  await expect(dialog.getByText('3 镜 · 10 秒')).toBeVisible()
  await dialog.getByRole('button', { name: '创建 3 个节点' }).click()
  await expect.poll(() => saved().nodes.length).toBe(4)
  const [, a, b, c] = saved().nodes
  expect(a.data.params).toMatchObject({ duration: 4, audio_mode: 'voiceover', speaker: '林默', dialogue: '他在车站已经等了三个小时。' })
  expect(b.data.params).toMatchObject({ duration: 2, dialogue: long })
  expect(c.data.params).toMatchObject({ duration: 4, speaker: '叶青' })
  expect(saved().nodes[0].data.prompt).toBe(prompt)
})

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

test('text edit takes keyboard focus before the next paint and keeps the user selection', async ({ page, baseURL }) => {
  await openCanvas(page, baseURL!)
  const story = node(page, 'story')
  await story.click()
  const selected = await story.getByRole('button', { name: '编辑正文' }).evaluate(async (button) => {
    ;(button as HTMLElement).click()
    await Promise.resolve()
    const input = document.activeElement
    if (!(input instanceof HTMLTextAreaElement)) return ''
    input.select()
    await new Promise(requestAnimationFrame)
    return input.value.slice(input.selectionStart, input.selectionEnd)
  })
  expect(selected).toBe(graph.nodes[0].data.prompt)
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

for (const [label, type] of [['图片', 'image_generation'], ['视频', 'video_generation'], ['音乐', 'audio_generation']]) {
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

for (const [label, type] of [['文生图', 'image_generation'], ['文生视频', 'video_generation'], ['文字生音乐', 'audio_generation']]) {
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

test('touch text actions stay reachable while the canvas rotates', async ({ browser, baseURL }) => {
  const context = await browser.newContext({ viewport: { width: 660, height: 360 }, isMobile: true, hasTouch: true })
  try {
    const page = await context.newPage()
    const story = { ...graph.nodes[0], data: { label: '末班车', width: 304, prompt: '场景：车站\n叶青（心声）：他来了。\n林默：快上车！' } }
    await openCanvas(page, baseURL!, { nodes: [story], edges: [] }, '?node=story')
    const card = node(page, 'story')
    const split = card.getByRole('button', { name: '按台词拆镜' })
    const editor = card.locator('.sf-text-composer')
    const links = card.getByLabel('节点连接关系')
    for (const [width, height] of [[660, 360], [480, 320], [480, 490], [375, 510], [320, 568], [844, 390], [390, 844]]) {
      await page.setViewportSize({ width, height })
      await expect(links.getByRole('button')).toHaveCount(4)
      await expect.poll(() => links.getByRole('button').evaluateAll(buttons => buttons.every(button => {
        const box = button.getBoundingClientRect()
        return box.height >= 30 && box.width >= 32 &&
          button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))
      })), { timeout: 3000 }).toBe(true)
      await expect(editor).toBeInViewport({ ratio: 0.98 })
      await expect(editor.getByRole('button', { name: '生成文本' })).toBeInViewport({ ratio: 0.98 })
      await expect(card.getByRole('button', { name: '编辑正文' })).toBeInViewport({ ratio: 0.98 })
      await card.getByRole('button', { name: '复制', exact: true }).tap({ trial: true })
    }
    await split.tap()
    await expect(page.getByRole('dialog', { name: '按台词拆镜' })).toBeVisible()
    await page.getByRole('button', { name: '创建 2 个节点' }).tap()
    await expect(page.locator('[data-node-kind="video_generation"]')).toHaveCount(2)
  } finally {
    await context.close()
  }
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

async function openLibraryGrid(page: Page, baseURL: string) {
  const saved = await openCanvas(page, baseURL, { nodes: [], edges: [] })
  const all = Array.from({ length: 20 }, (_, index) => ({
    id: 'platform-' + index, project_id: project.id, title: '雨夜站台 ' + (index + 1),
    type: 'image', url: '/comic-styles/hong-kong-cinema.webp?look=' + index,
  }))
  await page.route('**/api/v1/assets?*', route => {
    const query = new URL(route.request().url()).searchParams.get('q') || ''
    const items = all.filter(item => item.title.includes(query))
    return route.fulfill({ json: { items, total: items.length } })
  })
  const library = page.getByRole('toolbar', { name: '创作工具' }).getByRole('button', { name: '素材库', exact: true })
  await expect(library).toBeInViewport({ ratio: 0.99 })
  await library.click()
  await expect(page.getByRole('option')).toHaveCount(all.length)
  return saved
}

test('library keyboard selection survives clearing a search and adds the chosen assets in order', async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 1366, height: 768 })
  const saved = await openLibraryGrid(page, baseURL!)
  const search = page.getByRole('searchbox', { name: '搜索素材' })
  const cards = page.getByRole('option')
  await search.fill('站台 19')
  await search.press('Enter')
  await expect(cards).toHaveCount(1)
  await search.press('ArrowDown')
  await expect(cards.first()).toBeFocused()
  await page.keyboard.press('Space')
  await page.keyboard.press('ArrowUp')
  await expect(search).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(search).toHaveValue('')
  await expect(cards).toHaveCount(20)
  await expect(cards.nth(18)).toHaveAttribute('aria-selected', 'true')
  await search.press('ArrowDown')
  await page.keyboard.press('ArrowRight')
  await expect(cards.nth(1)).toBeFocused()
  await page.keyboard.press('Enter')
  await page.keyboard.press('End')
  await expect(cards.last()).toBeFocused()
  await expect(cards.last()).toBeInViewport({ ratio: 0.99 })
  await expect(search).toBeInViewport({ ratio: 0.99 })
  await page.keyboard.press('Home')
  await page.keyboard.press('Tab')
  await expect(page.getByRole('button', { name: '清空', exact: true })).toBeFocused()
  await page.getByRole('button', { name: '添加 2 个' }).click()
  await expect.poll(() => saved().nodes.map(item => item.data.asset_id)).toEqual(['platform-18', 'platform-1'])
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

function observeSubmissions(page: Page) {
  const submissions: string[] = []
  page.on('request', request => {
    if (request.method() === 'POST' && /\/canvas\/(preview|run)/.test(request.url())) submissions.push(request.url())
  })
  return submissions
}

test('empty model setup leads to settings and refreshes new workflows without dropping the draft', async ({ page, baseURL }) => {
  const submissions = observeSubmissions(page)
  await openCanvas(page, baseURL!, {}, '?node=motion')
  const video = node(page, 'motion')
  const prompt = video.getByRole('textbox', { name: '视频提示词' })
  await prompt.focus()
  await prompt.press('Control+End')
  await page.keyboard.insertText('镜头停在门口。')
  await video.getByRole('button', { name: '配置视频模型' }).click({ timeout: 4000 })
  const close = page.getByRole('button', { name: '关闭设置' })
  await expect(close).toBeVisible()
  await page.route('**/api/v1/comfy/workflows*', route => route.fulfill({ json: {
    items: [{ id: 'local-video', name: '本地分镜', output_type: 'video' }],
  } }))
  await close.click()
  await video.getByRole('button', { name: '选择视频模型', exact: true }).click()
  await page.getByRole('menuitem', { name: /ComfyUI 工作流/ }).click()
  await page.getByRole('option', { name: /本地分镜/ }).click()
  await expect(video.getByRole('button', { name: '生成视频', exact: true })).toBeEnabled()
  await video.getByRole('button', { name: /视频时长.*声音由工作流控制/ }).click({ timeout: 3000 })
  const sound = video.getByRole('dialog', { name: '视频时长与声音' })
  await expect(sound).toContainText('声音由工作流控制')
  await expect(sound.getByRole('button', { name: '关闭', exact: true })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(prompt).toContainText('镜头停在门口。')
  expect(submissions).toEqual([])
})

const localVideoModel = {
  model_str: 'local:test', name: '本机视频', provider: 'local', provider_key: 'local',
  is_default: true, is_winner: true, specs: {}, capabilities: {},
}

test('a failed video preview can reopen the original or retry the same result without rendering', async ({ page, baseURL }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  const saved = await openCanvas(page, baseURL!)
  const submissions = observeSubmissions(page)
  const previous = saved().nodes
  const pending: import('@playwright/test').Route[] = []
  const loaded = { contentType: 'audio/wav', headers: { 'Accept-Ranges': 'bytes' }, body: silentTrack(6) }
  let requests = 0
  let originals = 0
  await page.route('**/preview/video/night-walk.mp4', route => {
    if (++requests === 1) return route.fulfill({ status: 503 })
    pending.push(route)
  })
  await page.route('**/static/night-walk.mp4', route => {
    originals++
    return route.fulfill(loaded)
  })
  await page.goto(workspace + '?node=motion')
  const card = node(page, 'motion')
  const retry = card.getByRole('button', { name: '重试加载视频预览' })
  await expect(retry).toBeVisible({ timeout: 3500 })
  await expect(card.getByText('预览加载失败')).toBeVisible()
  await expect(card.getByRole('slider', { name: '视频进度' })).toHaveCount(0)
  await page.screenshot({ path: testInfo.outputPath('preview-offline-1440.png'), animations: 'disabled' })
  expect(originals).toBe(0)
  await card.getByRole('button', { name: '查看原片' }).click()
  const original = page.getByRole('dialog', { name: '街角重逢' })
  await expect(original.locator('video[src]').first()).toHaveAttribute('src', /\/static\/night-walk.mp4/)
  await expect.poll(() => originals).toBeGreaterThan(0)
  await original.getByRole('button', { name: '关闭预览' }).click()
  expect(requests).toBe(1)
  for (const [width, height] of [[375, 667], [667, 375], [320, 568], [568, 320]]) {
    await page.setViewportSize({ width, height })
    await expect(retry).toBeInViewport({ ratio: 0.99, timeout: 1800 })
    await retry.click({ trial: true, timeout: 2000 })
    await expect.poll(() => card.locator('.sf-node-video-time').evaluate(e => e.scrollWidth - e.clientWidth)).toBeLessThanOrEqual(1)
  }
  await retry.click()
  await expect.poll(() => pending.length).toBe(1)
  await expect(card.getByRole('status').filter({ hasText: '加载视频中' })).toBeVisible()
  await pending[0].fulfill(loaded)
  await expect(card.locator('video')).toHaveJSProperty('paused', false)
  await expect(card.getByRole('button', { name: '暂停视频' })).toBeVisible()
  await expect(retry).toHaveCount(0)
  await page.setViewportSize({ width: 1440, height: 900 })
  const track = card.getByRole('slider', { name: '视频进度' })
  await expect(track).toHaveAttribute('aria-valuemax', '6')
  await track.press('Home')
  await track.press('Shift+ArrowRight')
  await expect(track).toHaveAttribute('aria-valuenow', '1')
  expect(requests).toBe(2)
  expect(submissions).toEqual([])
  expect(saved().nodes).toEqual(previous)
})

test('portrait player clears the canvas tools and keeps an inspected frame paused', async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 1536, height: 1024 })
  await openCanvas(page, baseURL!, {
    viewport: { x: 20, y: 20, zoom: 0.9 }, edges: [],
    nodes: [{ ...graph.nodes[2], position: { x: 200, y: 180 },
      data: { ...graph.nodes[2].data, params: { ratio: '9:16', duration: 6 } } }],
  })
  await page.route('**/night-walk.mp4', route => route.request().url().includes('/thumb/') ? route.fallback()
    : route.fulfill({ contentType: 'audio/wav', headers: { 'Accept-Ranges': 'bytes' }, body: silentTrack(6) }))
  const video = node(page, 'motion')
  const preview = video.locator('.sf-node-preview')
  const frame = video.getByRole('button', { name: '截帧', exact: true })
  const position = await preview.boundingBox()
  await preview.hover()
  await frame.click({ trial: true, timeout: 3000 })
  const track = video.getByRole('slider', { name: '视频进度' })
  await expect(track).toHaveAttribute('aria-valuemax', '6')
  await track.press('Home')
  await track.press('Shift+ArrowRight')
  await track.press('ArrowLeft')
  await expect(video.locator('video')).toHaveJSProperty('paused', true)
  await expect(track).toHaveAttribute('aria-valuenow', '0.9')
  await video.getByRole('slider', { name: '视频音量' }).press('Home')
  await expect(video.locator('video')).toHaveJSProperty('paused', true)
  expect(await preview.boundingBox()).toEqual(position)
  await page.setViewportSize({ width: 1280, height: 720 })
  await frame.click({ trial: true, timeout: 3000 })
  await expect(frame).toBeInViewport({ ratio: 1 })
})

test.describe('touch video controls', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 768 } })

  test('a second preview failure stays tappable on a phone without loading the original', async ({ page, baseURL }) => {
    await openCanvas(page, baseURL!)
    const submissions = observeSubmissions(page)
    let reads = 0
    let originals = 0
    await page.route('**/preview/video/night-walk.mp4', r => {
      reads++
      return r.fulfill({ status: 503 })
    })
    await page.route('**/static/night-walk.mp4', r => { originals++; return r.fulfill({ status: 204 }) })
    await page.goto(workspace + '?node=motion')
    const video = node(page, 'motion')
    const retry = video.getByRole('button', { name: '重试加载视频预览' })
    await expect(retry).toBeVisible()
    await page.setViewportSize({ width: 375, height: 667 })
    await expect(video.getByText('预览加载失败')).toBeInViewport({ ratio: 0.99 })
    await retry.tap()
    await expect.poll(() => reads).toBe(2)
    await expect(retry).toBeVisible()
    await page.setViewportSize({ width: 320, height: 568 })
    await retry.tap({ trial: true })
    expect((await retry.boundingBox())!.height).toBeGreaterThanOrEqual(36)
    await expect(video.getByRole('textbox', { name: '视频提示词' })).toBeEditable()
    expect(originals).toBe(0)
    expect(submissions).toEqual([])
  })

  test('a tap selects the video, seeking stays paused and capture remains reachable after rotation', async ({ page, baseURL }) => {
    await openCanvas(page, baseURL!, {
      viewport: { x: 20, y: 20, zoom: 0.7 }, edges: [],
      nodes: [{ ...graph.nodes[2], position: { x: 0, y: 130 },
        data: { ...graph.nodes[2].data, params: { ratio: '16:9', duration: 6 } } }],
    })
    await page.route('**/night-walk.mp4', route => route.request().url().includes('/thumb/') ? route.fallback()
      : route.fulfill({ contentType: 'audio/wav', headers: { 'Accept-Ranges': 'bytes' }, body: silentTrack(6) }))
    const video = node(page, 'motion')
    await video.locator('.sf-node-preview').tap()
    const track = video.getByRole('slider', { name: '视频进度' })
    const frame = video.getByRole('button', { name: '截帧', exact: true })
    await expect(track).toHaveAttribute('aria-valuemax', '6')
    for (const target of [video.locator('.sf-node-video-toggle'), frame, track]) {
      const box = await target.boundingBox()
      expect(Math.min(box!.width, box!.height)).toBeGreaterThanOrEqual(36)
    }
    await track.tap()
    await expect(video.locator('video')).toHaveJSProperty('paused', true)
    await expect(track).toHaveAttribute('aria-valuenow', /^3(\.0)?$/)
    const current = await video.locator('video').evaluate((el: HTMLVideoElement) => el.currentTime.toFixed(2))
    await expect(track).toHaveAttribute('data-frame-time', '0:0' + current)
    expect(await track.evaluate(el => getComputedStyle(el, '::after').content)).toContain(current)
    await page.setViewportSize({ width: 740, height: 375 })
    await frame.tap({ trial: true, timeout: 3000 })
    await expect(frame).toBeInViewport({ ratio: 1 })
  })
})

test('browsing unset canvas models follows the service default without saving recent providers or losing presets', async ({ page, baseURL }) => {
  const saved = await openCanvas(page, baseURL!)
  const submissions = observeSubmissions(page)
  await page.evaluate(() => {
    for (const kind of ['image_generation', 'video_generation']) {
      localStorage.setItem('sf.modelPicker.recent.' + kind, JSON.stringify(['last:remote']))
    }
  })
  await page.route('**/api/v1/models/available*', route => route.fulfill({ json: { models: [
    { ...localVideoModel, name: '本机默认', specs: { duration: ['6', '8', '10'] } },
    { ...localVideoModel, provider: 'last', provider_key: 'last', model_str: 'last:remote',
      name: '上次手选', is_default: false, is_winner: false },
  ] } }))
  for (const id of ['keyframe', 'motion']) {
    const card = node(page, id)
    await card.click({ position: { x: 80, y: 50 } })
    const picker = card.getByRole('button', { name: '选择模型：默认 · 本机默认' })
    await expect(picker).toBeVisible({ timeout: 3500 })
    if (id === 'motion') {
      await card.getByRole('button', { name: /^视频时长/ }).click()
      await expect(card.getByRole('button', { name: '时长预设 8 秒' })).toBeVisible()
      await card.getByRole('button', { name: '关闭生成参数' }).click()
    }
  }
  const video = node(page, 'motion')
  const choice = video.getByRole('button', { name: '选择模型：默认 · 本机默认' })
  await choice.click()
  const follow = page.getByRole('menuitemradio', { name: '跟随默认模型' })
  await expect(follow).toHaveAttribute('aria-checked', 'true')
  await page.getByRole('option', { name: /上次手选/ }).first().click()
  const current = (id: string) => saved().nodes.find(item => item.id === id)!.data
  await expect.poll(() => current('motion').model_str).toBe('last:remote')
  expect(current('keyframe').model_str).toBeUndefined()
  expect(current('keyframe').execution_engine).toBeUndefined()
  await video.getByRole('button', { name: '选择模型：上次手选' }).click()
  await follow.click()
  await expect(choice).toBeVisible()
  await expect.poll(() => current('motion').model_str || '').toBe('')
  expect(submissions).toEqual([])
})

test('a legacy model stored in params stays explicit until follow default is chosen', async ({ page, baseURL }) => {
  const saved = await openCanvas(page, baseURL!, {
    nodes: [{ ...graph.nodes[2], data: { ...graph.nodes[2].data, params: { duration: 6, model_str: 'local:legacy' } } }],
    edges: [],
  })
  await page.route('**/api/v1/models/available*', route => route.fulfill({ json: { models: [
    localVideoModel, { ...localVideoModel, model_str: 'local:legacy', name: '旧画布固定模型', is_default: false, is_winner: false },
  ] } }))
  const video = node(page, 'motion')
  await video.click({ position: { x: 80, y: 50 } })
  await video.getByRole('button', { name: '选择模型：旧画布固定模型' }).click({ timeout: 3500 })
  await page.getByRole('menuitemradio', { name: '跟随默认模型' }).click()
  await expect(video.getByRole('button', { name: '选择模型：默认 · 本机视频' })).toBeVisible()
  await expect.poll(() => saved().nodes[0].data.params?.model_str).toBeUndefined()
  expect(saved().nodes[0].data.params?.duration).toBe(6)
})

test('retrying an unavailable model catalog restores generation without submitting a job', async ({ page, baseURL }) => {
  await openCanvas(page, baseURL!)
  let recovered = false
  const submissions = observeSubmissions(page)
  await page.route('**/api/v1/models/available*', route => {
    if (!recovered) return route.fulfill({ json: {} })
    return route.fulfill({ json: { models: [localVideoModel] } })
  })
  const video = node(page, 'motion')
  await video.click()
  const retry = video.getByRole('button', { name: '重试加载视频模型' })
  await expect(retry).toBeVisible()
  recovered = true
  await retry.click()
  await expect(video.getByRole('button', { name: '选择模型：默认 · 本机视频' })).toBeVisible()
  await expect(video.getByRole('button', { name: '生成视频', exact: true })).toBeEnabled()
  expect(submissions).toEqual([])
})

test('slow or failed workflows leave the canvas editable and retry the saved workflow in place', async ({ page, baseURL }) => {
  const submissions = observeSubmissions(page)
  const saved = await openCanvas(page, baseURL!, {
    nodes: graph.nodes.map(n => n.id !== 'motion' ? n : {
      ...n, data: { ...n.data, execution_engine: 'comfyui', workflow_id: 'video-1' },
    }),
  })
  let release!: () => void
  const waiting = new Promise<void>(resolve => { release = resolve })
  let recovered = false
  await page.route('**/api/v1/comfy/workflows*', async route => {
    if (recovered) return route.fulfill({ json: { items: [{ id: 'video-1', name: '本机视频', output_type: 'video' }] } })
    await waiting
    return route.fulfill({ status: 503, json: { detail: '工作流加载失败' } })
  })
  await page.goto(workspace + '?node=motion')
  const video = node(page, 'motion')
  const prompt = video.getByRole('textbox', { name: '视频提示词' })
  try {
    await expect(prompt).toBeEditable({ timeout: 3000 })
    await prompt.press('End')
    await page.keyboard.insertText('雨停了。')
    await expect(video.getByRole('button', { name: '正在加载模型' })).toBeDisabled()
  } finally {
    release()
  }
  const retry = video.getByRole('button', { name: '重试加载视频模型' })
  await expect(retry).toBeVisible()
  recovered = true
  await retry.click()
  await expect(video.getByRole('button', { name: '生成视频', exact: true })).toBeEnabled()
  await expect(prompt).toContainText('雨停了。')
  await expect.poll(() => saved().nodes.find(n => n.id === 'motion')?.data).toMatchObject({
    workflow_id: 'video-1', prompt: expect.stringContaining('雨停了。'),
  })
  expect(submissions).toEqual([])
})

test('an unavailable saved model never silently switches the canvas to another provider', async ({ page, baseURL }) => {
  const saved = await openCanvas(page, baseURL!, {
    nodes: graph.nodes.map(item => item.id === 'motion'
      ? { ...item, data: { ...item.data, model_str: 'previous:movie' } } : item),
  })
  await page.route('**/api/v1/models/available*', route => route.fulfill({ json: { models: [localVideoModel] } }))
  const video = node(page, 'motion')
  await video.click()
  const choose = video.getByRole('button', { name: '选择视频模型', exact: true })
  await expect(choose).toBeVisible({ timeout: 3000 })
  await choose.click()
  await expect(page.getByRole('menu', { name: '选择模型厂商' })).toBeVisible()
  expect(saved().nodes.find(item => item.id === 'motion')?.data.model_str).toBe('previous:movie')
})

test('interrupted video batch restores its retry after a reload and confirms the remaining shots in order', async ({ page, baseURL }) => {
  const nodes = [3, 2, 1].map((n, i) => ({
    ...graph.nodes[2], id: 'take-' + n, position: { x: 410 * i, y: 0 }, data: { label: '镜头 0' + n, prompt: '列车停稳。' },
  }))
  const retry_run = {
    id: 'retry-seq', project_id: project.id, target_node_ids: ['take-1', 'take-2', 'take-3'],
    status: 'partial_failed', summary: { sequential: true },
    nodes: nodes.map((n, i) => ({ node_id: n.id, node_type: n.type, status: ['blocked', 'canceled', 'succeeded'][i] })),
  }
  const saved = await openCanvas(page, baseURL!, { nodes, edges: [] })
  await page.route('**/api/v1/projects/canvas-night/canvas', r => r.request().method() === 'GET'
    ? r.fulfill({ json: { canvas: { ...saved(), retry_run } } }) : r.fallback())
  const retryRequests: string[] = []
  await page.route('**/canvas/runs/retry-seq/retry-failed', r => {
    retryRequests.push(r.request().url())
    return r.fulfill({ status: 422, json: { detail: '只测试确认' } })
  })
  await page.reload()
  const retry = page.getByRole('button', { name: '重试失败项', exact: true }).filter({ visible: true }).first()
  await expect(retry).toBeVisible({ timeout: 3200 })
  await retry.click()
  const ask = page.getByRole('dialog', { name: /继续逐镜生成/ })
  await expect(ask).toContainText('镜头 02 → 镜头 03')
  await expect(ask).not.toContainText('镜头 01')
  await expect(ask).toContainText('费用')
  await page.keyboard.press('Escape')
  expect(retryRequests).toHaveLength(0)
  await retry.click()
  await ask.getByRole('button', { name: '继续生成', exact: true }).click()
  await expect.poll(() => retryRequests.length).toBe(1)
})

test('video batch shows the numbered order and sends stop-on-failure only on explicit confirmation', async ({ page, baseURL }) => {
  const saved = await openCanvas(page, baseURL!, { nodes: [3, 1, 2].map((n, i) => ({
    ...graph.nodes[2], id: 'take-' + n, position: { x: 420 * i, y: 0 },
    data: { label: '镜头 0' + n, prompt: '车灯划过站台。' },
  })), edges: [] })
  await page.route('**/api/v1/models/available*', route => route.fulfill({ json: { models: [localVideoModel] } }))
  const starts: { target_node_ids: string[]; sequential?: boolean }[] = []
  let conflict = ''
  await page.route('**/canvas/preview', route => route.fulfill({ json: { revision: saved().revision, preview: {
    ...route.request().postDataJSON(), entries: [], reuse_count: 0, rerun_count: 3, sequential_supported: !conflict,
    sequence_error: conflict, reference_warnings: ['场景图与本镜不同'],
  } } }))
  await page.route('**/canvas/runs', route => {
    starts.push(route.request().postDataJSON())
    return route.fulfill({ status: 422, json: { detail: '本次只测试提交参数' } })
  })
  await page.keyboard.press('Control+a')
  const start = page.getByRole('button', { name: /批量生成/ })
  const ask = page.getByRole('dialog', { name: /批量生成/ })
  const serial = ask.getByRole('checkbox', { name: /逐镜生成/ })
  const confirm = ask.getByRole('button', { name: '生成 3 个' })
  await start.click()
  await expect(ask).toContainText('场景图与本镜不同')
  await expect(serial).not.toBeChecked({ timeout: 2500 })
  await serial.check()
  await expect(ask).toContainText('镜头 01 → 镜头 02 → 镜头 03')
  await page.keyboard.press('Escape')
  await expect(ask).toHaveCount(0)
  expect(starts).toEqual([])
  conflict = '镜头 01 依赖后面的镜头 02'
  await start.click()
  await expect(ask).toContainText(conflict)
  await expect(serial).toHaveCount(0)
  await confirm.click()
  await expect.poll(() => starts.length).toBe(1)
  expect(starts[0].sequential).toBeUndefined()
  conflict = ''
  await start.click()
  await expect(serial).not.toBeChecked()
  await serial.check()
  await confirm.click()
  await expect.poll(() => starts.length).toBe(2)
  expect(starts[1]).toMatchObject({ sequential: true, target_node_ids: ['take-1', 'take-2', 'take-3'] })
})

test('rerender and batch include reference checks in one confirmation and accept immediate escape', async ({ page, baseURL }) => {
  const saved = await openCanvas(page, baseURL!, {
    nodes: graph.nodes.map(n => n.id === 'motion' ? { ...n, data: { ...n.data, run_state: { status: 'succeeded' } } } : n),
  })
  await page.route('**/api/v1/models/available*', r => r.fulfill({ json: { models: [localVideoModel] } }))
  const starts: string[] = []
  const previews: { force_target: boolean; target_node_ids?: string[] }[] = []
  await page.route('**/canvas/preview', route => {
    const req = route.request().postDataJSON()
    previews.push(req)
    return route.fulfill({ json: { revision: saved().revision, preview: { ...req, entries: [], reuse_count: 0,
      rerun_count: 2, reference_warnings: ['场景图「土屋」和本镜「车站」名称不同。'] } } })
  })
  await page.route('**/canvas/runs', route => {
    starts.push(route.request().url())
    return route.fulfill({ status: 422, json: { detail: '只测试预检' } })
  })
  const video = node(page, 'motion')
  await video.click()
  const regen = video.getByRole('button', { name: '重新生成视频', exact: true })
  await page.evaluate(() => {
    const watch = new MutationObserver(() => {
      const btn = document.querySelector('.sf-ask.danger .sf-ask-foot button')
      if (!btn) return
      watch.disconnect()
      btn.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      document.body.dataset.firstEscape = 'sent'
    })
    watch.observe(document.body, { childList: true, subtree: true })
  })
  await regen.click()
  await expect(page.locator('body')).toHaveAttribute('data-first-escape', 'sent')
  await expect(page.locator('.sf-ask')).toHaveCount(0, { timeout: 1500 })
  expect(previews[0].force_target).toBe(true)
  await regen.click()
  const retry = page.getByRole('dialog', { name: /重新生成.*街角重逢/ })
  await expect(retry).toContainText('场景图「土屋」')
  await expect(retry.getByRole('button', { name: '先去核对' })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(retry).toHaveCount(0)
  await node(page, 'keyframe').click({ modifiers: ['Shift'], position: { x: 55, y: 56 } })
  await page.getByRole('button', { name: /批量生成/ }).click()
  const batch = page.getByRole('dialog', { name: /批量生成/ })
  await expect(batch).toContainText('场景图「土屋」')
  await expect(batch.getByRole('button', { name: '先去核对' })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(batch).toHaveCount(0)
  expect(previews).toHaveLength(3)
  expect(previews.at(-1)?.target_node_ids).toEqual(['motion', 'keyframe'])
  expect(starts).toEqual([])
})

test('a preflight speaker warning jumps to flagged shots without launching and Escape only dismisses', async ({ page, baseURL }) => {
  const prompt = '在场角色：林默、叶青\n台词（指定说话人）：下一站见。'
  const saved = await openCanvas(page, baseURL!, { nodes: [
    { ...graph.nodes[2], id: 'other', position: { x: 1400, y: 200 } },
    { ...graph.nodes[2], data: { label: '离站', prompt, params: { characters: ['林默', '叶青'], generate_audio: true } } },
  ], edges: [] })
  await page.route('**/api/v1/models/available*', r => r.fulfill({ json: { models: [localVideoModel] } }))
  const starts: string[] = []
  let checks = 0
  const warning = '有对白未指定说话人，建议写成「角色名：台词」。'
  await page.route('**/canvas/preview', r => r.fulfill({ json: { revision: saved().revision,
    preview: { target_node_id: 'motion', entries: [], rerun_count: 1, reuse_count: 0, reference_warnings: ['「离站」' + warning] } } }))
  await page.route('**/canvas/runs', r => { starts.push(r.request().url()); return r.abort() })
  await page.route('**/canvas/check-shots', r => {
    checks++
    return r.fulfill({ json: { items: [
      { id: 'other', label: '空镜', duration: 5, characters: [], lines: [], warnings: [] },
      { id: 'motion', label: '离站', duration: 5, characters: ['林默', '叶青'], warnings: [warning],
        lines: [{ speaker: '', kind: 'dialogue', text: '下一站见。' }] },
    ] } })
  })
  const video = node(page, 'motion')
  await video.click()
  const generate = video.getByRole('button', { name: '生成视频', exact: true })
  const notice = page.getByRole('dialog', { name: '出片前请核对分镜' })
  const box = page.getByRole('dialog', { name: '连戏检查' })
  await generate.click()
  await expect(notice).toContainText(warning, { timeout: 3000 })
  await expect(notice).not.toContainText('参考图与分镜不一致')
  await page.keyboard.press('Escape')
  await expect(notice).toHaveCount(0)
  expect(checks).toBe(0)
  await generate.click()
  await notice.getByRole('button', { name: '先去核对' }).click()
  await expect(box.getByRole('article')).toHaveCount(1)
  await expect(box.getByRole('button', { name: '有提醒 1' })).toHaveAttribute('aria-pressed', 'true')
  await expect(box.getByRole('combobox', { name: '为第 1 句指定说话人' })).toBeVisible()
  await expect.poll(() => box.evaluate(el => el.contains(document.activeElement))).toBeTruthy()
  expect(starts).toEqual([])
  expect(checks).toBe(1)
})

test('a reference mismatch can be cancelled before a video run or explicitly accepted once', async ({ page, baseURL }) => {
  const saved = await openCanvas(page, baseURL!)
  await page.route('**/api/v1/models/available*', route => route.fulfill({ json: { models: [localVideoModel] } }))
  const starts: number[] = []
  const warning = '「列车」场景图「老宅」和本镜「站台」名称不同，确认是否要沿用。'
  await page.route('**/canvas/preview', route => route.fulfill({ json: { revision: saved().revision,
    preview: { target_node_id: 'motion', entries: [], rerun_count: 1, reuse_count: 0, reference_warnings: [warning] } } }))
  await page.route('**/canvas/runs', route => {
    starts.push(route.request().postDataJSON().revision)
    return route.fulfill({ status: 422, json: { detail: '只核对提交次数' } })
  })
  const video = node(page, 'motion')
  await video.click()
  const generate = video.getByRole('button', { name: '生成视频', exact: true })
  await generate.click()
  const notice = page.getByRole('dialog', { name: '出片前请核对分镜' })
  await expect(notice).toContainText(warning, { timeout: 3500 })
  await expect(notice.getByRole('button', { name: '先去核对' })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(notice).toHaveCount(0)
  expect(starts).toEqual([])
  await generate.click()
  await notice.getByRole('button', { name: '仍按当前设置生成' }).click()
  await expect.poll(() => starts).toEqual([saved().revision])
})

test('a single generation waits for extra upstream work but skips the dialog for reused inputs', async ({ page, baseURL }, testInfo) => {
  const saved = await openCanvas(page, baseURL!)
  await page.route('**/api/v1/models/available*', r => r.fulfill({ json: { models: [localVideoModel] } }))
  const starts: number[] = []
  let reuse = false
  await page.route('**/canvas/preview', r => r.fulfill({ json: { revision: saved().revision, preview: {
    target_node_id: 'motion', target_node_ids: ['motion'], reuse_count: reuse ? 1 : 0, rerun_count: reuse ? 1 : 2,
    estimated_seconds: 90, entries: [
      { node_id: 'story', node_type: 'prompt', action: 'pass' },
      { node_id: 'keyframe', node_type: 'image_generation', action: reuse ? 'reuse' : 'run' },
      { node_id: 'motion', node_type: 'video_generation', action: 'run' },
    ],
  } } }))
  await page.route('**/canvas/runs', r => {
    starts.push(r.request().postDataJSON().revision)
    return r.fulfill({ status: 422, json: { detail: '只测试提交参数' } })
  })
  const video = node(page, 'motion')
  await video.click()
  const generate = video.getByRole('button', { name: '生成视频', exact: true })
  const ask = page.getByRole('dialog', { name: /生成.*街角重逢/ })
  await generate.click()
  await expect(ask).toContainText('便利店 · 夜景', { timeout: 3000 })
  await expect(ask).toContainText('1 个上游节点')
  await expect(ask).not.toContainText('分镜脚本')
  await expect(ask.getByRole('button', { name: '取消' })).toBeFocused()
  await page.screenshot({ path: testInfo.outputPath('canvas-upstream.png'), animations: 'disabled' })
  await page.keyboard.press('Escape')
  await expect(ask).toHaveCount(0)
  expect(starts).toEqual([])
  await generate.click()
  await ask.getByRole('button', { name: '生成 2 个任务' }).click()
  await expect.poll(() => starts).toEqual([saved().revision])
  reuse = true
  await generate.click()
  await expect.poll(() => starts.length).toBe(2)
  await expect(ask).toHaveCount(0)
})

test('failed video details expose the complete reason and keep retry usable on a short screen', async ({ page, baseURL }) => {
  const error = '视频生成失败。' + '当前选择的参考图数量超过此模型允许的上限。'.repeat(10)
  const reason = '当前模型只能使用两张参考图。'
  const next = '请先删除多余的图片，或切换到支持更多参考图的视频模型。'
  const taskId = 'render-city-0926'
  const original = { ...graph.nodes[2], data: { label: '街角重逢', prompt: '停在街角。', params: { ratio: '16:9' },
    status: 'failed', run_state: { status: 'failed', error, task_id: taskId } } }
  const saved = await openCanvas(page, baseURL!, { nodes: [original], edges: [] }, '?node=motion')
  await page.route('**/api/v1/tasks/' + taskId, route => route.fulfill({ json: {
    task: { id: taskId, status: 'failed', result: { failure: { reason, next_step: next } } },
  } }))
  await page.reload()
  const submissions = observeSubmissions(page)
  const card = node(page, 'motion')
  const more = card.getByRole('button', { name: '查看失败详情' })
  const retry = card.getByRole('button', { name: '重试', exact: true })
  await expect(card.getByRole('alert')).toContainText(reason)
  for (const [width, height] of [[320, 568], [812, 375], [568, 320]]) {
    await page.setViewportSize({ width, height })
    await expect(retry).toBeInViewport({ ratio: 0.99 })
    await retry.click({ trial: true, timeout: 2500 })
    await more.click({ trial: true, timeout: 2500 })
  }
  await more.press('Enter')
  const dialog = page.getByRole('dialog', { name: '生成失败详情' })
  await expect(dialog).toContainText(next)
  await expect(dialog).toContainText(taskId)
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', {
    configurable: true, value: { writeText: async (text: string) => sessionStorage.setItem('copied', text) },
  }))
  await dialog.getByRole('button', { name: '复制任务编号' }).click()
  expect(await page.evaluate(() => sessionStorage.getItem('copied'))).toBe(taskId)
  await dialog.getByText('原始报错').click()
  await expect(dialog.getByText(error, { exact: true })).toBeVisible()
  await expect(dialog.getByRole('button', { name: '返回画布' })).toBeInViewport({ ratio: 0.99 })
  await page.keyboard.press('Escape')
  await expect(more).toBeFocused()
  expect(saved().nodes[0]).toEqual(original)
  expect(submissions).toEqual([])
})

test('a failed rerun labels the previous picture and still confirms before retrying', async ({ page, baseURL }) => {
  const picture = graph.nodes[1]
  const original = { ...picture, data: { ...picture.data, status: 'failed', run_state: { status: 'failed', error: '重出失败' } } }
  const saved = await openCanvas(page, baseURL!, { nodes: [original], edges: [] }, '?node=keyframe')
  const submissions = observeSubmissions(page)
  await page.route('**/api/v1/models/available*', r => r.fulfill({ json: {
    models: [{ ...localVideoModel, name: '本机出图' }],
  } }))
  const force: boolean[] = []
  await page.route('**/canvas/preview', r => {
    force.push(r.request().postDataJSON().force_target)
    return r.fulfill({ json: { revision: saved().revision, preview: {
      target_node_id: 'keyframe', reuse_count: 0, rerun_count: 1,
      entries: [{ node_id: 'keyframe', node_type: 'image_generation', action: 'run' }],
    } } })
  })
  await page.reload()
  await page.setViewportSize({ width: 320, height: 568 })
  const card = node(page, 'keyframe')
  await expect(card.getByRole('alert')).toContainText('旧结果')
  const more = card.getByRole('button', { name: '查看失败详情' })
  const replace = card.getByRole('button', { name: '替换图片', exact: true })
  await expect.poll(async () => {
    const box = await replace.boundingBox()
    return box && (await more.boundingBox())!.y > box.y + box.height
  }).toBe(true)
  await more.click()
  const dialog = page.getByRole('dialog', { name: '生成失败详情' })
  await expect(dialog).toContainText('仍显示之前的结果')
  expect(submissions).toEqual([])
  await dialog.getByRole('button', { name: '重试', exact: true }).click()
  const confirm = page.getByRole('dialog', { name: /重试.*便利店/ })
  await expect(confirm).toContainText('费用')
  await page.keyboard.press('Escape')
  await card.getByRole('button', { name: '重新生成图片', exact: true }).click()
  await expect(page.getByRole('dialog', { name: /重新生成.*便利店/ })).toContainText('费用')
  await page.keyboard.press('Escape')
  await expect(card.locator('.sf-node-preview img').first()).toBeVisible()
  expect(force).toEqual([true, true])
  expect(submissions).toEqual([expect.stringMatching(/canvas\/preview$/), expect.stringMatching(/canvas\/preview$/)])
  expect(saved().nodes[0].data.preview_url).toBe(picture.data.preview_url)
})

test('a retry and its upstream costs and reference warnings need just one confirmation on a small screen', async ({ page, baseURL }, testInfo) => {
  const saved = await openCanvas(page, baseURL!, { nodes: graph.nodes.map(n => n.id === 'motion'
    ? { ...n, data: { label: '街角重逢', status: 'failed', run_state: { status: 'failed', error: '视频生成失败' } } }
    : n.id === 'keyframe' ? { ...n, data: { ...n.data, label: '首帧-' + 'abcdefgh'.repeat(15) } } : n) })
  const starts: unknown[] = []
  const previews: unknown[] = []
  await page.route('**/canvas/preview', r => {
    previews.push(r.request().postDataJSON())
    return r.fulfill({ json: { revision: saved().revision, preview: {
      target_node_id: 'motion', reuse_count: 0, rerun_count: 2, reference_warnings: ['请核对上镜尾帧'],
      entries: [
        { node_id: 'keyframe', node_type: 'image_generation', action: 'run' },
        { node_id: 'motion', node_type: 'video_generation', action: 'run' },
      ],
    } } })
  })
  await page.route('**/canvas/runs', r => {
    starts.push(r.request().postDataJSON())
    return r.fulfill({ status: 422, json: { detail: '只测试提交参数' } })
  })
  await node(page, 'motion').getByRole('button', { name: '重试', exact: true }).click()
  const ask = page.getByRole('dialog', { name: /重试.*街角重逢/ })
  await expect(ask).toContainText('请核对上镜尾帧', { timeout: 3000 })
  await expect(ask).toContainText('首帧-')
  await expect(ask).toContainText('费用')
  await expect(ask.getByRole('button', { name: '先去核对' })).toBeFocused()
  expect(starts).toEqual([])
  const confirm = ask.getByRole('button', { name: '确定重试' })
  for (const [width, height] of [[320, 568], [568, 320]]) {
    await page.setViewportSize({ width, height })
    await expect(confirm).toBeInViewport({ ratio: 1 })
    expect(await ask.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
    await expect(ask.getByText('请核对上镜尾帧')).toBeInViewport()
    await page.screenshot({ path: testInfo.outputPath('canvas-retry-' + width + '.png'), animations: 'disabled' })
  }
  await confirm.click()
  await expect.poll(() => starts.length).toBe(1)
  expect(previews).toEqual([expect.objectContaining({ target_node_id: 'motion', force_target: true })])
  expect(starts).toEqual([expect.objectContaining({ target_node_id: 'motion', force_target: true, revision: saved().revision })])
})

test('batch confirmation distinguishes additional upstream work from selected nodes', async ({ page, baseURL }) => {
  const saved = await openCanvas(page, baseURL!, { nodes: [
    { ...graph.nodes[0], type: 'image_generation', data: { label: '人物参考' } }, ...graph.nodes.slice(1),
  ] })
  await page.route('**/canvas/preview', r => r.fulfill({ json: { revision: saved().revision, preview: {
    ...r.request().postDataJSON(), reuse_count: 0, rerun_count: 3, entries: saved().nodes.map(n => ({
      node_id: n.id, node_type: n.type, action: 'run',
    })),
  } } }))
  const starts: string[][] = []
  await page.route('**/canvas/runs', r => {
    starts.push(r.request().postDataJSON().target_node_ids)
    return r.fulfill({ status: 422, json: { detail: '只测试批量参数' } })
  })
  await node(page, 'motion').click()
  await node(page, 'keyframe').click({ modifiers: ['Shift'], position: { x: 55, y: 56 } })
  await page.getByRole('button', { name: /批量生成/ }).click()
  const ask = page.getByRole('dialog', { name: '批量生成 2 个节点？' })
  await expect(ask.getByRole('listitem')).toHaveText(['图像人物参考'])
  await expect(ask).toContainText('1 个上游节点')
  expect(starts).toEqual([])
  await ask.getByRole('button', { name: '生成 3 个任务' }).click()
  await expect.poll(() => starts).toEqual([['motion', 'keyframe']])
})

test('the project asset editor and stale badge both confirm before replacing the shared image', async ({ page, baseURL }, testInfo) => {
  await openCanvas(page, baseURL!, { nodes: [], edges: [] })
  await page.route('**/api/v1/projects/canvas-night/assets', r => r.fulfill({ json: { items: [{
    id: 'shop', name: '便利店', kind: 'scene', status: 'pending', image_url: '/comic-styles/hong-kong-cinema.webp',
    prompt: '暖色灯光', sort_order: 0,
  }] } }))
  await page.route('**/api/v1/models/available*', r => r.fulfill({ json: { models: [{ ...localVideoModel, name: '本机图像' }] } }))
  const starts: string[] = []
  await page.route('**/assets/shop/generate*', r => {
    starts.push(r.request().method())
    return r.fulfill({ status: 422, json: { detail: '只测试素材生成确认' } })
  })
  await page.reload()
  const asset = node(page, 'asset:shop')
  const ask = page.getByRole('dialog', { name: '重新生成「便利店」的图片？' })
  const badge = asset.getByRole('button', { name: /提示词已更新/ })
  await badge.click({ timeout: 4500 })
  await expect(ask).toContainText('提示词已更新')
  await page.keyboard.press('Escape')
  await asset.getByRole('img').click()
  const replace = asset.getByRole('button', { name: '替换图片' })
  await expect(replace).toHaveCSS('opacity', '1')
  const staleBox = (await badge.boundingBox())!
  const uploadBox = (await replace.boundingBox())!
  expect(staleBox.y).toBeGreaterThan(uploadBox.y + uploadBox.height)
  await page.screenshot({ path: testInfo.outputPath('canvas-stale-asset.png'), animations: 'disabled' })
  await asset.getByRole('button', { name: '重新生成图片', exact: true }).click({ timeout: 4500 })
  await expect(ask).toContainText('替换')
  expect(starts).toEqual([])
  await ask.getByRole('button', { name: '重新生成', exact: true }).click()
  await expect.poll(() => starts).toEqual(['POST'])
})

for (const mode of ['automatic', 'custom', 'delayed'] as const) {
  test('asset prompt undo and redo update the workshop before generating (' + mode + ')', async ({ page, baseURL }) => {
    await openCanvas(page, baseURL!, { nodes: [], edges: [] })
    const automatic = '便利店，暖色顶灯。'
    const initial = mode === 'custom' ? '街角的便利店。' : automatic
    const edited = '下雨的便利店，冷色灯管。'
    const asset = { id: 'shop', name: '便利店', kind: 'scene', status: 'pending', sort_order: 0,
      prompt: initial, prompt_customized: mode === 'custom', description: '暖色顶灯' }
    const patches: Record<string, unknown>[] = []
    const submissions: string[] = []
    let resume!: () => void
    const paused = new Promise<void>(resolve => { resume = resolve })
    await page.route('**/api/v1/projects/canvas-night/assets', r => r.fulfill({ json: { items: [asset] } }))
    await page.route('**/api/v1/projects/canvas-night/assets/shop', async r => {
      const patch = r.request().postDataJSON()
      patches.push(patch)
      if (mode === 'delayed' && patches.length === 1) await paused
      asset.prompt = patch.prompt || automatic
      asset.prompt_customized = Boolean(patch.prompt)
      await r.fulfill({ json: { asset } })
    })
    await page.route('**/api/v1/models/available*', r => r.fulfill({ json: { models: [{ ...localVideoModel, name: '本机图像' }] } }))
    await page.route('**/assets/shop/generate*', r => {
      submissions.push(asset.prompt)
      return r.fulfill({ status: 422, json: { detail: '仅核对本次使用的提示词' } })
    })
    await page.reload()
    const card = node(page, 'asset:shop')
    await card.click({ position: { x: 45, y: 46 } })
    const input = card.getByRole('textbox', { name: '素材提示词' })
    await input.fill(edited)
    await input.blur()
    await expect.poll(() => patches).toEqual([{ prompt: edited }])
    await page.getByRole('button', { name: '撤销', exact: true }).click()
    await expect(input).toHaveText(initial)
    resume()
    await expect.poll(() => patches.length, { timeout: 3000 }).toBe(2)
    expect(patches[1]).toEqual({ prompt: mode === 'custom' ? initial : '' })
    await expect(input).toHaveText(initial)
    await page.getByRole('button', { name: '重做', exact: true }).click()
    await expect(input).toHaveText(edited)
    await card.getByRole('button', { name: '生成图片', exact: true }).click()
    await expect.poll(() => submissions).toEqual([edited])
    expect(patches[2]).toEqual({ prompt: edited })
    await page.keyboard.press('Control+s')
    await expect(page.getByText('画布已保存', { exact: true })).toBeVisible()
    await page.reload()
    await card.click({ position: { x: 45, y: 46 } })
    await expect(input).toHaveText(edited)
  })
}

test('a saved layout cannot hide an unsynced workshop prompt or submit the old one', async ({ page, baseURL }) => {
  const saved = await openCanvas(page, baseURL!, { nodes: [], edges: [] })
  const asset = { id: 'shop', name: '便利店', kind: 'scene', status: 'pending', sort_order: 0, prompt: '傍晚' }
  const edited = '清晨的暖色灯光'
  let offline = true
  const submissions: string[] = []
  await page.route('**/api/v1/projects/canvas-night/assets', r => r.fulfill({ json: { items: [asset] } }))
  await page.route('**/api/v1/projects/canvas-night/assets/shop', r => {
    if (offline) return r.fulfill({ status: 503, json: { detail: '工坊暂不可用' } })
    asset.prompt = r.request().postDataJSON().prompt
    return r.fulfill({ json: { asset } })
  })
  await page.route('**/assets/shop/generate*', r => {
    submissions.push(asset.prompt)
    return r.fulfill({ status: 422, json: { detail: '仅检查提交的素材稿' } })
  })
  await page.reload()
  const card = node(page, 'asset:shop')
  await card.click({ position: { x: 45, y: 46 } })
  const input = card.getByRole('textbox', { name: '素材提示词' })
  await input.fill(edited)
  await input.blur()
  await expect.poll(() => saved().nodes.find(n => n.id === 'asset:shop')?.data.prompt).toBe(edited)
  const error = page.getByRole('alert').filter({ hasText: '素材未同步' })
  await expect(error).toBeVisible({ timeout: 3500 })
  const generate = card.getByRole('button', { name: '生成场景图' })
  await generate.click()
  await expect(page.getByText(/工坊暂不可用/).first()).toBeVisible()
  expect(submissions).toEqual([])
  await page.setViewportSize({ width: 360, height: 640 })
  const retry = error.getByRole('button', { name: '重试保存' })
  await expect(retry).toBeInViewport({ ratio: 1 })
  offline = false
  await retry.click()
  await expect(error).toHaveCount(0)
  await expect.poll(() => asset.prompt).toBe(edited)
  await expect(input).toHaveText(edited)
})

for (const refresh of ['ready', 'offline'] as const) {
  test('a finished asset task refreshes only its image and never turns a read error into another render (' + refresh + ')', async ({ page, baseURL }) => {
    await openCanvas(page, baseURL!, { nodes: [], edges: [] })
    const image = '/comic-styles/hong-kong-cinema.webp'
    const asset = { id: 'shop', name: '便利店', kind: 'scene', status: 'pending', sort_order: 0, prompt: '傍晚' }
    const next = '夜晚，霓虹初亮'
    let finish!: () => void
    const waiting = new Promise<void>(resolve => { finish = resolve })
    let completed = false
    let starts = 0
    await page.route('**/api/v1/projects/canvas-night/assets', r => {
      if (completed && refresh === 'offline') return r.fulfill({ status: 503, json: { detail: '获取素材失败' } })
      return r.fulfill({ json: { items: [completed ? { ...asset, status: 'ready', image_url: image } : asset] } })
    })
    await page.route('**/api/v1/projects/canvas-night/assets/shop', r => r.fulfill({
      json: { asset: { ...asset, ...r.request().postDataJSON() } },
    }))
    await page.route('**/assets/shop/generate*', r => {
      starts++
      return r.fulfill({ json: { task: { id: 'render-shop' } } })
    })
    await page.route('**/tasks/render-shop', async r => {
      await waiting
      completed = true
      await r.fulfill({ json: { task: { id: 'render-shop', status: 'succeeded', progress: 100 } } })
    })
    await page.reload()
    const card = node(page, 'asset:shop')
    await card.click({ position: { x: 45, y: 46 } })
    await card.getByRole('button', { name: '生成场景图' }).click()
    await expect.poll(() => starts).toBe(1)
    const input = card.getByRole('textbox', { name: '素材提示词' })
    const edited = page.waitForResponse(r => r.request().method() === 'PATCH' && r.url().endsWith('/assets/shop'))
    await input.fill(next)
    await input.blur()
    await edited
    finish()
    if (refresh === 'ready') {
      await expect(card.locator('.sf-node-preview img')).toBeVisible({ timeout: 3500 })
      await expect(input).toHaveText(next)
    } else {
      await expect(page.getByText(/生成已完成.*刷新/)).toBeVisible({ timeout: 3500 })
      await expect(card.getByRole('button', { name: '重试', exact: true })).toHaveCount(0)
    }
    expect(starts).toBe(1)
  })
}

test('a temporary outage preserves the original asset task progress and reconnects without resubmitting', async ({ page, baseURL }, testInfo) => {
  await openCanvas(page, baseURL!, { nodes: [], edges: [] })
  await page.setViewportSize({ width: 375, height: 667 })
  let starts = 0
  let polls = 0
  let offline = true
  const asset = { id: 'shop', name: '便利店', kind: 'scene', status: 'pending', sort_order: 0, prompt: '傍晚' }
  await page.route('**/api/v1/projects/canvas-night/assets', r => r.fulfill({ json: { items: [asset] } }))
  await page.route('**/assets/shop/generate*', r => {
    starts++
    return r.fulfill({ json: { task: { id: 'shop-job' } } })
  })
  await page.route('**/tasks/shop-job', r => {
    if (polls++ && offline) return r.fulfill({ status: 500, json: { detail: '暂时无法查询任务' } })
    return r.fulfill({ json: { task: { id: 'shop-job', status: 'running', progress: offline ? 36 : 78 } } })
  })
  const stops: string[] = []
  await page.route('**/tasks/shop-job/cancel', r => {
    stops.push(r.request().method())
    return r.fulfill({ json: { task: { id: 'shop-job', status: 'canceled' } } })
  })
  await page.reload()
  const card = node(page, 'asset:shop')
  await card.hover()
  await card.getByRole('button', { name: '生成场景图' }).click()
  await expect(card.getByText('36%')).toBeVisible()
  await expect(card.getByText(/正在重连/)).toBeVisible({ timeout: 4500 })
  await expect(card.getByText('36%')).toBeVisible()
  await expect(card.getByRole('button', { name: '重试', exact: true })).toHaveCount(0)
  const stop = card.getByRole('button', { name: '停止生成' })
  await expect(stop).toBeInViewport({ ratio: 0.99 })
  expect((await stop.boundingBox())?.height).toBeGreaterThanOrEqual(36)
  await page.screenshot({ path: testInfo.outputPath('canvas-reconnecting-375.png'), animations: 'disabled' })
  offline = false
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await expect(card.getByText('78%')).toBeVisible({ timeout: 2200 })
  await stop.click()
  await expect(stop).toHaveCount(0)
  expect(starts).toBe(1)
  expect(stops).toEqual(['POST'])
})

for (const kind of ['asset', 'clip', 'mismatch', 'switched'] as const) {
  test('canvas reload follows only its own submitted task and cancellation stays scoped (' + kind + ')', async ({ page, baseURL }) => {
    const clip = kind === 'clip'
    const nodeId = clip ? 'workspace-video:take' : 'asset:shop'
    const other = { ...project, id: 'canvas-day', title: '清晨' }
    if (kind === 'switched') await page.addInitScript(tab => localStorage.setItem('sh.canvasTabs', JSON.stringify([tab])), other)
    await openCanvas(page, baseURL!, { nodes: clip ? [{
      id: nodeId, type: 'video_generation', position: { x: 300, y: 100 }, data: {
        workspace_id: 'take', workspace_episode_id: 'e', workspace_fragment_ids: ['one', 'two'],
        label: '夜行', prompt: '雨夜街道', status: 'failed', run_state: { status: 'failed', error: '上次生成失败' },
      },
    }] : [], edges: [] })
    let starts = 0
    let reads = 0
    let reloaded = false
    let clipRequest: Record<string, unknown> = {}
    const stops: string[] = []
    const pending: import('@playwright/test').Route[] = []
    const asset = { id: 'shop', name: '便利店', kind: 'scene', status: 'pending', sort_order: 0, prompt: '傍晚' }
    if (!clip) await page.route('**/api/v1/projects/canvas-night/assets', r => r.fulfill({ json: { items: [asset] } }))
    await page.route(clip ? '**/episodes/e/render' : '**/assets/shop/generate*', r => {
      starts++
      if (clip) clipRequest = r.request().postDataJSON()
      if (kind === 'switched') return void pending.push(r)
      return r.fulfill({ json: { task: { id: 'existing' } } })
    })
    await page.route('**/tasks/existing', r => {
      reads++
      return r.fulfill({ json: { task: {
        id: 'existing', domain: 'comic', task_type: clip ? (clipRequest.reset ? 'render_fragment' : 'render_episode') : 'extract_assets',
        status: reloaded && kind === 'asset' ? 'requeued' : 'running', progress: reloaded ? 64 : 28,
        payload: { project_id: project.id, ...(clip ? { episode_id: 'e', ...clipRequest }
          : { asset_ids: [kind === 'mismatch' && reloaded ? 'some-other-asset' : 'shop'] }) },
      } } })
    })
    await page.route('**/tasks/existing/cancel', r => {
      stops.push(r.request().method())
      return r.fulfill({ json: { task: { id: 'existing', status: 'canceled' } } })
    })
    await page.reload()
    const card = node(page, nodeId)
    await card.hover()
    await card.getByRole('button', { name: clip ? '重试' : '生成场景图', exact: true }).click()
    if (clip) await page.getByRole('button', { name: '重新生成', exact: true }).click()
    if (kind === 'switched') {
      await page.route('**/api/v1/projects/canvas-day', r => r.fulfill({ json: { project: other } }))
      await page.route('**/api/v1/projects/canvas-day/canvas', r => r.fulfill({ json: {
        canvas: { ...graph, project: other, nodes: [], edges: [] },
      } }))
      await expect.poll(() => pending.length).toBe(1)
      await page.getByRole('button', { name: other.title, exact: true }).click()
      await expect(page).toHaveURL(/canvas-day\/canvas/)
      await pending[0].fulfill({ json: { task: { id: 'existing' } } })
      await expect(card).toHaveCount(0)
      reloaded = true
      await page.getByRole('button', { name: project.title, exact: true }).click()
    } else {
      await expect(card.getByText('28%')).toBeVisible()
      if (clip) expect(clipRequest).toMatchObject({
        fragment_ids: ['one', 'two'], mode: 'video', reset: true, follow_chain: false, allow_independent_start: true,
      })
      reloaded = true
      await page.reload()
    }
    const stop = card.getByRole('button', { name: '停止生成' })
    if (kind === 'mismatch') {
      await expect.poll(() => reads).toBeGreaterThan(1)
      await expect(card.getByRole('button', { name: '生成场景图' })).toBeEnabled()
      await expect(stop).toHaveCount(0)
      expect(stops).toEqual([])
    } else {
      await expect(card.getByText('64%')).toBeVisible({ timeout: 3500 })
      await stop.click()
      await expect(stop).toHaveCount(0)
      expect(stops).toEqual(['POST'])
      const before = reads
      await page.reload()
      await expect(card).toBeVisible()
      await expect(stop).toHaveCount(0)
      expect(reads).toBe(before)
    }
    expect(starts).toBe(1)
  })
}

for (const change of ['prompt', 'first frame', 'model', 'resolution', 'workspace prompt', 'workspace model', 'workspace resolution', 'save error'] as const) {
  test('retry skips stale inputs changed during a slow save and accepts the next confirmation (' + change + ')', async ({ page, baseURL }, testInfo) => {
    const clip = change.startsWith('workspace')
    const saved = await openCanvas(page, baseURL!, clip ? { nodes: [{
      ...graph.nodes[2], data: { label: '夜行', prompt: '雨夜街道', workspace_id: 'take',
        workspace_episode_id: 'e', workspace_fragment_ids: ['take'], status: 'failed',
        run_state: { status: 'failed', error: '上次生成失败' } },
    }], edges: [] } : {}, '?node=motion')
    const retry_run = { id: 'failed', status: 'failed', project_id: project.id, target_node_id: 'motion',
      nodes: [{ node_id: 'motion', node_type: 'video_generation', status: 'failed' }] }
    if (!clip) await page.route('**/api/v1/projects/canvas-night/canvas', r => r.request().method() === 'GET'
      ? r.fulfill({ json: { canvas: { ...saved(), retry_run } } }) : r.fallback())
    const modelChange = change.endsWith('model')
    const resolutionChange = change.endsWith('resolution')
    if (modelChange || resolutionChange) {
      await page.route('**/api/v1/models/available*', r => r.fulfill({ json: { models: [
        localVideoModel,
        { ...localVideoModel, name: '新选视频模型', model_str: 'local:alternate', is_default: false, is_winner: false },
      ] } }))
      await page.evaluate(() => localStorage.setItem('sf.modelPicker.recent.video_generation', JSON.stringify(['local:alternate'])))
    }
    const starts: string[] = []
    let submitted: Record<string, unknown> = {}
    let submittedCanvas = saved()
    await page.route(clip ? '**/episodes/e/render' : '**/canvas/runs/failed/retry-failed', r => {
      starts.push(r.request().method())
      submitted = r.request().postDataJSON()
      submittedCanvas = saved()
      return r.fulfill({ status: 422, json: { detail: '仅核对提交次数' } })
    })
    await page.reload()
    const video = node(page, 'motion')
    const retry = clip ? video.getByRole('button', { name: '重试', exact: true })
      : page.getByRole('button', { name: '重试失败项', exact: true }).filter({ visible: true }).first()
    const confirm = async () => {
      await retry.click()
      await page.getByRole('dialog').getByRole('button', { name: clip ? '重新生成' : '确定重试', exact: true }).click()
    }
    await expect(retry).toBeEnabled()
    const pending: import('@playwright/test').Route[] = []
    await page.route('**/projects/canvas-night/canvas?lite=1', r => { pending.push(r) }, { times: 1 })
    await confirm()
    await expect.poll(() => pending.length).toBe(1)
    if (!clip) {
      const waiting = page.locator('.sh-canvas-info').getByRole('button', { name: '保存画布中…' })
      await expect(waiting).toBeDisabled()
      expect(await waiting.evaluate(button => button.scrollWidth <= button.clientWidth)).toBe(true)
    }
    const updated = '列车停稳，两人走下站台。'
    if (change === 'first frame') {
      await video.getByRole('button', { name: '断开首帧 便利店 · 夜景' }).press('Enter')
      await expect(video.getByRole('button', { name: '上传首帧' })).toBeVisible()
    } else if (modelChange) {
      await video.getByRole('button', { name: clip ? '选择模型：跟随项目设置' : '选择模型：默认 · 本机视频' }).click()
      await page.getByRole('option', { name: /新选视频模型/ }).first().click()
      await expect(video.getByRole('button', { name: '选择模型：新选视频模型' })).toBeVisible()
    } else if (resolutionChange) {
      await video.getByRole('button', { name: /^画面比例/ }).click()
      await video.getByRole('dialog', { name: '比例与清晰度' }).getByRole('button', { name: '1080P' }).click()
      await video.getByRole('button', { name: '关闭生成参数' }).click()
    } else if (change !== 'save error') {
      await video.getByRole('textbox', { name: '视频提示词' }).fill(updated)
    }
    if (change === 'save error') {
      await pending[0].fulfill({ status: 422, json: { detail: '模拟保存失败' } })
      await expect(page.getByText(/本次未提交。保存成功后请重新确认/)).toBeVisible()
    } else {
      await pending[0].fallback()
      await expect(page.getByText('画布内容已变更，本次未提交，请确认后重新生成')).toBeVisible({ timeout: 2800 })
    }
    expect(starts).toHaveLength(0)
    if (change === 'prompt' || change === 'model') await page.screenshot({ path: testInfo.outputPath('retry-edited.png'), animations: 'disabled' })
    await confirm()
    await expect.poll(() => starts).toEqual(['POST'])
    if (!clip) expect(submitted.revision).toBe(submittedCanvas.revision)
    const input = submittedCanvas.nodes.find(item => item.id === 'motion')?.data
    if (change === 'first frame') expect(submittedCanvas.edges.some(edge => edge.id === 'first-frame')).toBe(false)
    else if (modelChange) {
      expect(input?.model_str).toBe('local:alternate')
      if (clip) expect(submitted.model_str).toBe('local:alternate')
    } else if (resolutionChange) {
      expect(input?.params?.resolution).toBe('1080p')
      if (clip) expect(submitted.resolution).toBe('1080p')
    } else if (change !== 'save error') expect(input?.prompt).toBe(updated)
  })
}

test('one click previews the last prompt edit before the debounce expires', async ({ page, baseURL }) => {
  const saved = await openCanvas(page, baseURL!)
  await page.route('**/api/v1/models/available*', route => route.fulfill({ json: { models: [localVideoModel] } }))
  const previews: string[] = []
  await page.route('**/canvas/preview', route => {
    previews.push(String(saved().nodes.find(item => item.id === 'motion')?.data.prompt))
    return route.fulfill({ status: 422, json: { detail: '仅检查提交的草稿' } })
  })
  const video = node(page, 'motion')
  await video.click()
  const submit = video.getByRole('button', { name: '生成视频', exact: true })
  await expect(submit).toBeEnabled()
  const input = video.getByRole('textbox', { name: '视频提示词' })
  await input.focus()
  await input.press('Control+End')
  await page.keyboard.insertText('末帧停在路口。')
  await submit.click()
  await expect.poll(() => previews).toEqual([graph.nodes[2].data.prompt + '末帧停在路口。'])
})

for (const change of ['server', 'prompt', 'targets'] as const) {
  test('a delayed run preview cannot start generation after a change to the ' + change, async ({ page, baseURL }) => {
    const saved = await openCanvas(page, baseURL!)
    await page.route('**/api/v1/models/available*', route => route.fulfill({ json: { models: [localVideoModel] } }))
    const pending: import('@playwright/test').Route[] = []
    const starts: number[] = []
    await page.route('**/canvas/preview', route => { pending.push(route) })
    await page.route('**/canvas/runs', route => {
      starts.push(route.request().postDataJSON().revision)
      return route.fulfill({ status: 422, json: { detail: '仅核对提交的版本' } })
    })
    const video = node(page, 'motion')
    await video.click()
    const generate = video.getByRole('button', { name: '生成视频', exact: true })
    await generate.click()
    await expect.poll(() => pending.length).toBe(1)
    const old = saved().revision
    const input = video.getByRole('textbox', { name: '视频提示词' })
    if (change === 'prompt') {
      await input.fill('把台词换成画外音。')
      await input.blur()
    }
    const preview = { target_node_id: 'motion', entries: [], rerun_count: 1, reuse_count: 0 }
    await pending[0].fulfill({ json: {
      revision: change === 'server' ? old + 3 : old,
      preview: change === 'targets' ? { ...preview, target_node_ids: ['motion', 'keyframe'] } : preview,
    } })
    await expect(page.getByText('画布内容已变更，本次未提交，请确认后重新生成')).toBeVisible()
    expect(starts).toEqual([])
    await generate.click()
    await expect.poll(() => pending.length).toBe(2)
    const next = saved().revision
    await pending[1].fulfill({ json: { revision: next, preview } })
    await expect.poll(() => starts).toEqual([next])
    if (change === 'prompt') expect(saved().nodes.find(item => item.id === 'motion')?.data.prompt).toBe('把台词换成画外音。')
  })
}

test('a late prompt suggestion cannot overwrite a newer video description', async ({ page, baseURL }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.setViewportSize({ width: 1366, height: 768 })
  const saved = await openCanvas(page, baseURL!, {}, '?node=motion')
  const pending: import('@playwright/test').Route[] = []
  await page.route('**/api/v1/generations/prompt', route => { pending.push(route) })
  const video = node(page, 'motion')
  await video.getByRole('button', { name: 'AI 优化提示词' }).click()
  await expect.poll(() => pending.length).toBe(1)
  const input = video.getByRole('textbox', { name: '视频提示词' })
  const current = '两人在站台挥手告别。'
  await input.fill(current)
  await input.blur()
  await pending[0].fulfill({ json: { prompt: '街角的霓虹灯熄灭。' } })
  await expect(video.getByLabel('优化后的提示词')).toHaveValue('街角的霓虹灯熄灭。')
  await expect(video.getByText('原文已修改', { exact: true })).toBeVisible()
  await expect(video.getByRole('button', { name: '采用', exact: true })).toHaveCount(0)
  await page.setViewportSize({ width: 375, height: 667 })
  await expect(video.getByRole('button', { name: '复制结果' })).toBeInViewport({ ratio: 0.99 })
  await expect(video.locator('.sf-node-composer-send')).toBeInViewport({ ratio: 0.99 })
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', {
    value: { writeText: (value: string) => { document.body.dataset.copied = value } },
  }))
  await video.getByRole('button', { name: '复制结果' }).click()
  await expect(page.locator('body')).toHaveAttribute('data-copied', '街角的霓虹灯熄灭。')
  await video.getByRole('button', { name: '取消', exact: true }).click()
  await expect.poll(() => saved().nodes.find(item => item.id === 'motion')?.data.prompt).toBe(current)
})

test('out-of-order prompt suggestions and user edits stay with their own nodes', async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 1536, height: 920 })
  const saved = await openCanvas(page, baseURL!)
  const pending: import('@playwright/test').Route[] = []
  await page.route('**/api/v1/generations/prompt', route => { pending.push(route) })
  const video = node(page, 'motion')
  const image = node(page, 'keyframe')
  const button = { name: 'AI 优化提示词' }
  await video.click()
  await video.getByRole('button', button).click()
  await expect.poll(() => pending.length).toBe(1)
  await image.click()
  await image.getByRole('button', button).click()
  await expect.poll(() => pending.length).toBe(2)
  await pending[1].fulfill({ json: { prompt: '柜台边的灯光。' } })
  const draft = image.getByLabel('优化后的提示词')
  await draft.fill('柜台边的灯光照亮雨伞。')
  await pending[0].fulfill({ json: { prompt: '镜头跟随两人穿过街角。' } })
  await expect(page.getByText('优化结果已生成', { exact: true }).first()).toBeVisible()
  await video.click()
  await expect(video.getByLabel('优化后的提示词')).toHaveValue('镜头跟随两人穿过街角。')
  await image.click()
  await expect(draft).toHaveValue('柜台边的灯光照亮雨伞。')
  await image.getByRole('button', { name: '采用', exact: true }).click()
  await expect.poll(() => saved().nodes.find(item => item.id === 'keyframe')?.data.prompt).toBe('柜台边的灯光照亮雨伞。')
  expect(saved().nodes.find(item => item.id === 'motion')?.data.prompt).toBe(graph.nodes[2].data.prompt)
})

test('video settings stay reachable across rotation and use the selected model presets', async ({ page, baseURL }) => {
  const saved = await openCanvas(page, baseURL!)
  await page.route('**/api/v1/models/available*', route => route.fulfill({ json: { models: [{
    ...localVideoModel, specs: { duration: [4, 8, 12], resolution: ['720p', '1080p'], ratio: ['9:16', '16:9'] },
  }] } }))
  const video = node(page, 'motion')
  await video.click()
  await expect(video.getByRole('button', { name: '生成视频', exact: true })).toBeEnabled()
  await page.setViewportSize({ width: 700, height: 390 })
  await video.getByRole('button', { name: /^视频时长/ }).click()
  const timing = video.getByRole('dialog', { name: '视频时长与声音' })
  const close = video.getByRole('button', { name: '关闭生成参数' })
  await expect(close).toBeInViewport({ ratio: 0.99, timeout: 2500 })
  await timing.getByRole('button', { name: '时长预设 8 秒' }).click()
  await timing.getByRole('button', { name: '开启' }).click()
  await expect(timing.getByRole('slider', { name: '视频时长（秒）' })).toHaveValue('8')
  await page.setViewportSize({ width: 360, height: 640 })
  await expect(timing).toBeInViewport({ ratio: 0.99 })
  await close.click()
  await expect.poll(() => video.locator('.sf-node-composer-foot').evaluate(el => el.clientHeight),
    { timeout: 1800 }).toBeLessThan(50)
  await expect(video.getByRole('button', { name: '视频时长 8 秒，生成音频已开启' })).toBeVisible()
  await video.getByRole('button', { name: /^画面比例/ }).click()
  const format = video.getByRole('dialog', { name: '比例与清晰度' })
  await expect(format).toBeInViewport({ ratio: 0.99 })
  await page.setViewportSize({ width: 844, height: 390 })
  await expect(close).toBeInViewport({ ratio: 0.99 })
  await format.getByRole('button', { name: '4:3' }).click()
  await expect(format).toContainText('模型预设 9:16 / 16:9', { timeout: 1800 })
  await format.getByRole('button', { name: '9:16' }).click()
  await expect(format).not.toContainText('模型预设')
  await format.getByRole('button', { name: '480P' }).click()
  await expect(format).toContainText('模型预设 720p / 1080p')
  await format.getByRole('button', { name: '1080P' }).click()
  await expect(format).not.toContainText('模型预设')
  await close.click()
  await expect.poll(() => video.locator('.sf-node-composer-model .sf-cs-value')
    .evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await expect.poll(() => saved().nodes.find(item => item.id === 'motion')?.data.params)
    .toMatchObject({ ratio: '9:16', resolution: '1080p', duration: 8, generate_audio: true })
  await video.getByRole('textbox', { name: '视频提示词' }).focus()
  await page.setViewportSize({ width: 568, height: 320 })
  const model = video.getByRole('button', { name: /选择模型.*本机视频/ })
  await expect.poll(() => model.locator('.sf-cs-value').evaluate(el => el.scrollWidth - el.clientWidth))
    .toBeLessThanOrEqual(1)
  await model.click({ trial: true })
  const submit = video.getByRole('button', { name: '生成视频', exact: true })
  await expect(submit).toBeInViewport({ ratio: 0.99 })
  await submit.click({ trial: true })
})

test('short landscape leaves prompt, upstream source and upload accessible beside next shot', async ({ page, baseURL }) => {
  await openCanvas(page, baseURL!, graph, '?node=motion')
  const video = node(page, 'motion')
  const prompt = video.getByRole('textbox', { name: '视频提示词' })
  const source = video.getByRole('button', { name: /查看上游文本/ })
  const upload = video.getByRole('button', { name: '上传参考素材' })
  const next = video.getByRole('button', { name: '新建下一镜' })
  for (const [width, height] of [[768, 360], [568, 320], [480, 320]]) {
    await page.setViewportSize({ width, height })
    await expect.poll(async () => {
      const button = (await upload.boundingBox())!
      return button.x + button.width - (await next.boundingBox())!.x
    }).toBeLessThanOrEqual(0)
    for (const el of [source, prompt, upload]) {
      await expect.poll(() => el.evaluate(e => {
        const r = e.getBoundingClientRect()
        return e.contains(document.elementFromPoint(r.left + r.width / 2, r.top + Math.min(12, r.height / 2)))
      })).toBe(true)
    }
  }
})

test('a connected audio track is shown instead of an ineffective mute switch', async ({ page, baseURL }) => {
  await openCanvas(page, baseURL!, {
    nodes: [...graph.nodes, { id: 'voice', type: 'project_asset', position: { x: 500, y: 500 },
      data: { label: '录音', asset_kind: 'audio', asset_id: 'track' } }],
    edges: [...graph.edges, { id: 'soundtrack', source: 'voice', target: 'motion', role: 'singing' }],
  }, '?node=motion')
  const video = node(page, 'motion')
  await video.getByRole('button', { name: /视频时长.*已连接上游音频/ }).click({ timeout: 3000 })
  const panel = video.getByRole('dialog', { name: '视频时长与声音' })
  await expect(panel).toContainText('已连接上游音频')
  await expect(panel.getByRole('button', { name: '关闭', exact: true })).toHaveCount(0)
})

test('a role voice reference is saved on its own edge and can be undone without changing the audio node', async ({ page, baseURL }) => {
  const saved = await openCanvas(page, baseURL!, twoActorShot, '?node=shot')
  const video = node(page, 'shot')
  await video.getByRole('button', { name: /视频时长.*已连接上游音频/ }).click()
  const panel = video.getByRole('dialog', { name: '视频时长与声音' })
  const choice = panel.getByRole('combobox', { name: '音频用途 旧配音' })
  await expect(choice).toHaveValue('')
  await choice.selectOption({ label: '林默 · 音色' })
  await expect(panel).toContainText('只借音色')
  const voice = () => saved().edges.find(edge => edge.id === 'voice')
  await expect.poll(voice).toMatchObject({ role: 'voice_reference', voice_actor: '林默' })
  await expect(video.getByRole('button', { name: /视频时长.*林默/ })).toBeVisible()
  await page.keyboard.press('Escape')
  await page.keyboard.press('Control+z')
  await expect.poll(() => voice()?.role).toBe('singing')
  await expect(video.getByRole('button', { name: /视频时长.*已连接上游音频/ })).toBeVisible()
  expect(saved().nodes.find(item => item.id === 'audio')?.data.label).toBe('旧配音')
})

test('audio samples stay attached to the right speaker across reload, including offscreen dialogue', async ({ page, baseURL }) => {
  const saved = await openCanvas(page, baseURL!, {
    ...twoActorShot,
    nodes: [
      ...twoActorShot.nodes!.map(item => item.id !== 'story' ? item : {
        ...item, data: { ...item.data, prompt: '许安（心声）：他来了。' },
      }),
      { id: 'voice2', type: 'project_asset', position: { x: 0, y: 900 },
        data: { label: '录音', asset_kind: 'audio', asset_id: 'track' } },
    ],
    edges: [
      ...twoActorShot.edges!.map(edge => edge.id === 'voice'
        ? { ...edge, role: 'voice_reference' as const, voice_actor: '林默' } : edge),
      { id: 'track', source: 'voice2', target: 'shot', role: 'reference' },
    ],
  }, '?node=shot')
  const video = node(page, 'shot')
  await video.getByRole('button', { name: /视频时长.*林默/ }).click()
  await expect(video.getByRole('combobox', { name: '音频用途 旧配音' })).toHaveValue('林默')
  await video.getByRole('combobox', { name: '音频用途 录音' }).selectOption({ label: '许安 · 音色' })
  const voices = () => saved().edges.filter(edge => edge.role === 'voice_reference').map(edge => edge.voice_actor)
  await expect.poll(voices).toEqual(['林默', '许安'])
  await page.reload()
  await video.getByRole('button', { name: /视频时长.*林默.*许安/ }).click()
  await expect(video.getByRole('combobox', { name: '音频用途 录音' })).toHaveValue('许安')
  await video.getByRole('combobox', { name: '音频用途 旧配音' }).selectOption({ label: '演唱或伴奏' })
  await expect.poll(voices).toEqual(['许安'])
  expect(saved().edges.find(edge => edge.id === 'voice')?.voice_actor).toBeFalsy()
})

test('voice samples can be auditioned in place and stop when the voice panel closes', async ({ page, baseURL }) => {
  const requests: string[] = []
  await page.route('**/static/voice-sample.wav', route => {
    requests.push(route.request().method())
    return route.fulfill({ contentType: 'audio/wav', body: silentTrack(8) })
  })
  await openCanvas(page, baseURL!, {
    nodes: [...graph.nodes, { id: 'voice', type: 'project_asset', position: { x: 500, y: 500 },
      data: { label: '车站录音', asset_kind: 'audio', audio_url: '/static/voice-sample.wav', asset_id: 'track' } }],
    edges: [...graph.edges, { id: 'track', source: 'voice', target: 'motion', role: 'singing' }],
  }, '?node=motion')
  const video = node(page, 'motion')
  const open = video.getByRole('button', { name: /视频时长.*已连接上游音频/ })
  await open.click()
  const play = video.getByRole('button', { name: /试听声音.*车站录音/ })
  await play.click()
  await expect(video.getByRole('button', { name: /暂停.*车站录音/ })).toHaveAttribute('aria-pressed', 'true')
  await expect.poll(() => requests).toContain('GET')
  await open.click()
  await expect(video.getByRole('dialog', { name: '视频时长与声音' })).toHaveCount(0)
  await open.click()
  await expect(play).toHaveAttribute('aria-pressed', 'false')
})

test('a linked frame previews in its own slot and disconnects without deleting the source', async ({ page, baseURL }) => {
  const current = await openCanvas(page, baseURL!, {}, '?node=motion')
  const video = node(page, 'motion')
  const first = video.locator('[data-canvas-input-role="first_frame"]')
  const preview = first.getByRole('button', { name: '放大参考图片 便利店 · 夜景' })
  await expect(video.locator('.sf-node-composer img')).toHaveCount(1)
  await preview.hover()
  await expect(page.getByRole('img', { name: '预览 便利店 · 夜景' })).toBeInViewport({ ratio: 0.99 })
  await preview.press('Tab')
  await expect(page.getByRole('img', { name: '预览 便利店 · 夜景' })).toHaveCount(0)
  const disconnect = first.getByRole('button', { name: '断开首帧 便利店 · 夜景' })
  await disconnect.focus()
  await disconnect.press('Enter')
  await expect(video.getByRole('button', { name: '上传首帧' })).toBeVisible()
  await expect(video).toHaveClass(/is-selected/)
  await expect.poll(() => current().edges.map(edge => edge.id)).toEqual(['description'])
  expect(current().nodes).toHaveLength(3)
  await page.keyboard.press('Control+z')
  await expect.poll(() => current().edges.map(edge => edge.id)).toEqual(['description', 'first-frame'])
})

function withFrameAndReference(): Partial<CanvasGraphDocument> {
  const example = (id: string, src: string) => ({
    ...graph.nodes[1], id, data: { label: id, preview_url: '/comic-styles/' + src + '.webp' },
  })
  return {
    nodes: [...graph.nodes, example('end', 'cinematic-realism'), example('coat', '3d-cartoon-animation')],
    edges: [...graph.edges, { id: 'end', source: 'end', target: 'motion', role: 'tail_frame' },
      { id: 'coat', source: 'coat', target: 'motion', role: 'reference' }],
  }
}

test('prompt thumbnails keep their reference numbers when frames are connected or removed', async ({ page, baseURL }) => {
  await openCanvas(page, baseURL!, withFrameAndReference(), '?node=motion')
  const video = node(page, 'motion')
  await video.getByRole('button', { name: '放大参考图片 coat' }).hover()
  await video.getByRole('button', { name: '引用素材 coat 到提示词' }).click()
  const index = video.locator('.sf-node-inline-reference-index')
  await expect(index).toHaveText('1')
  await video.getByRole('button', { name: '断开尾帧 end' }).click()
  await expect(index).toHaveText('1')
  await video.getByRole('button', { name: '放大提示词编辑' }).click()
  await expect(index).toHaveText('1')
})

async function openNumberedReferences(page: Page, baseURL: string, repeated = false) {
  const items = ['原角色', '街头背景', '手提包', '新角色'].map((title, index) => ({
    id: 'scene-' + index, type: 'image', title, project_id: project.id,
    url: '/comic-styles/hong-kong-cinema.webp?scene=' + index,
  }))
  const sources = items.slice(0, 3).map((item, index) => ({
    id: 'source-' + index, type: 'project_asset' as const, position: { x: 650, y: index * 220 },
    data: { label: item.title, asset_kind: 'image', asset_id: item.id, asset_url: item.url },
  }))
  const prompt = '参考图1人物在图2街景中拿着图3的包。'
  const layout = [4, 9, 16].map((offset, index) => ({ assetId: items[index].id, offset }))
  if (repeated) layout.push({ assetId: items[0].id, offset: prompt.length })
  const saved = await openCanvas(page, baseURL, {
    nodes: [...sources, { ...graph.nodes[2], data: {
      label: '街角重逢', prompt, params: { ratio: '16:9', duration: 5 },
      prompt_reference_layout_version: 2, prompt_reference_layout: layout,
    } }],
    edges: sources.map((item, index) => ({ id: 'ref-' + index, source: item.id, target: 'motion', role: 'reference' })),
  }, '?node=motion')
  await page.route('**/api/v1/assets?*', r => r.fulfill({ json: { items, total: items.length } }))
  await page.route('**/api/v1/models/available*', r => r.fulfill({ json: { models: [localVideoModel] } }))
  await page.reload()
  const order = () => saved().edges.filter(edge => edge.target === 'motion' && edge.role === 'reference')
    .map(edge => saved().nodes.find(n => n.id === edge.source)?.data.asset_id)
  return { saved, order, prompt, video: node(page, 'motion'), picker: page.getByRole('dialog', { name: '替换参考素材' }) }
}

test('replacing a numbered prompt image keeps its slot in the saved graph and next video preflight', async ({ page, baseURL }) => {
  const { saved, video, picker, order, prompt } = await openNumberedReferences(page, baseURL!)
  const checks: unknown[] = []
  await page.route('**/canvas/preview', route => {
    checks.push({ order: order(), prompt: saved().nodes.find(n => n.id === 'motion')?.data.prompt })
    return route.fulfill({ status: 422, json: { detail: '只核对参考图顺序' } })
  })
  await page.setViewportSize({ width: 375, height: 667 })
  await video.getByRole('button', { name: '替换参考图 原角色' }).click()
  await expect(picker.locator('b')).toContainText('参考 1 · 原角色')
  await expect(picker.getByRole('button', { name: '街头背景' })).toHaveAccessibleDescription('参考 2')
  await page.setViewportSize({ width: 568, height: 320 })
  const search = picker.getByRole('textbox', { name: '搜索项目素材' })
  await search.fill('新角色')
  await search.press('ArrowDown')
  const replacement = picker.getByRole('button', { name: '新角色' })
  await expect(replacement).toBeFocused()
  await expect(replacement).toBeInViewport({ ratio: 0.99 })
  await page.keyboard.press('Enter')
  await video.getByRole('button', { name: '生成视频', exact: true }).click()
  const next = ['scene-3', 'scene-1', 'scene-2']
  await expect.poll(() => checks).toEqual([{ order: next, prompt }])
  expect(saved().edges.map(edge => edge.id)).toEqual(['ref-0', 'ref-1', 'ref-2'])
  const inline = video.locator('.sf-node-inline-reference')
  await expect(inline).toHaveText(['1新角色', '2街头背景', '3手提包'])
  await page.keyboard.press('Control+z')
  await expect.poll(order).toEqual(['scene-0', 'scene-1', 'scene-2'])
  await expect(inline).toHaveText(['1原角色', '2街头背景', '3手提包'])
  await page.keyboard.press('Control+Shift+z')
  await expect.poll(order).toEqual(next)
  await page.reload()
  await expect(inline).toHaveText(['1新角色', '2街头背景', '3手提包'])
})

test('replacing one of two mentions keeps the original image connected without duplicate links', async ({ page, baseURL }) => {
  const { video, picker, order } = await openNumberedReferences(page, baseURL!, true)
  await video.getByRole('button', { name: '替换参考图 原角色' }).first().click()
  await picker.getByRole('button', { name: '新角色' }).click()
  await expect.poll(order).toEqual(['scene-0', 'scene-1', 'scene-2', 'scene-3'])
  const inline = video.locator('.sf-node-inline-reference')
  await expect(inline).toHaveText(['4新角色', '2街头背景', '3手提包', '1原角色'])
  await video.getByRole('button', { name: '替换参考图 新角色' }).click()
  await picker.getByRole('button', { name: '原角色' }).click()
  await expect.poll(order).toEqual(['scene-0', 'scene-1', 'scene-2'])
  await expect(inline).toHaveText(['1原角色', '2街头背景', '3手提包', '1原角色'])
})

test('the reference picker keeps the last result and search accessible across rotation and a short screen', async ({ page, baseURL }, testInfo) => {
  await page.setViewportSize({ width: 1366, height: 768 })
  await openCanvas(page, baseURL!, withFrameAndReference(), '?node=motion')
  const items = Array.from({ length: 15 }, (_, index) => ({
    id: 'scene-' + index, type: 'image', title: '站台参考 ' + (index + 1), project_id: project.id,
    url: '/comic-styles/hong-kong-cinema.webp?scene=' + index,
  }))
  await page.route('**/api/v1/assets?*', r => r.fulfill({ json: { items, total: items.length } }))
  await page.reload()
  const video = node(page, 'motion')
  await video.getByRole('button', { name: '放大参考图片 coat' }).hover()
  await video.getByRole('button', { name: '引用素材 coat 到提示词' }).click()
  await video.getByRole('button', { name: '替换参考图 coat' }).click()
  const picker = page.getByRole('dialog', { name: '替换参考素材' })
  const search = picker.getByRole('textbox', { name: '搜索项目素材' })
  await expect(search).toBeFocused()
  await expect(page.getByRole('img', { name: '预览 coat' })).toHaveCount(0)
  await search.fill('站台')
  const last = picker.getByRole('button', { name: '站台参考 15' })
  await search.press('ArrowUp')
  await expect(last).toBeFocused()
  for (const [width, height] of [[1366, 768], [375, 667], [568, 320], [320, 568]]) {
    await page.setViewportSize({ width, height })
    await expect(picker).toBeInViewport({ ratio: 0.99, timeout: 2000 })
    await expect(search).toHaveValue('站台')
    await expect(last).toBeInViewport({ ratio: 0.99, timeout: 2000 })
    await picker.getByRole('button', { name: '关闭参考素材选择器' }).click({ trial: true })
    await page.screenshot({ path: testInfo.outputPath('picker-' + width + '.png'), animations: 'disabled' })
  }
  await page.keyboard.press('Escape')
  await expect(picker).toHaveCount(0)
  await expect(video.getByRole('textbox', { name: '视频提示词' })).toBeFocused()
  await expect(video.getByRole('button', { name: '替换参考图 coat' })).toBeVisible()
})

test('switching a prompt reference to and from a frame keeps the exact first and last frame roles', async ({ page, baseURL }) => {
  const initial = structuredClone(withFrameAndReference())
  initial.nodes![1].data.asset_id = 'scene-0'
  const saved = await openCanvas(page, baseURL!, initial, '?node=motion')
  const items = ['原首帧', '新参考'].map((title, index) => ({
    id: 'scene-' + index, type: 'image', title, project_id: project.id,
    url: '/comic-styles/hong-kong-cinema.webp?scene=' + index,
  }))
  await page.route('**/api/v1/assets?*', r => r.fulfill({ json: { items, total: items.length } }))
  await page.reload()
  const video = node(page, 'motion')
  await video.getByRole('button', { name: '放大参考图片 coat' }).hover()
  await video.getByRole('button', { name: '引用素材 coat 到提示词' }).click()
  for (const [from, to, assetId] of [['coat', '原首帧', 'scene-0'], ['原首帧', '新参考', 'scene-1']]) {
    await video.getByRole('button', { name: '替换参考图 ' + from }).click()
    const picker = page.getByRole('dialog', { name: '替换参考素材' })
    await picker.getByRole('button', { name: to, exact: true }).click()
    await expect.poll(() => saved().nodes.find(item => item.id === 'motion')?.data.prompt_reference_layout)
      .toMatchObject([{ assetId }])
    const target = saved().edges.filter(edge => edge.target === 'motion')
    expect(target.find(edge => edge.id === 'first-frame')?.role).toBe('first_frame')
    expect(target.find(edge => edge.id === 'end')?.role).toBe('tail_frame')
    expect(target.filter(edge => edge.role === 'reference')).toHaveLength(assetId === 'scene-0' ? 0 : 1)
  }
})

test('the asset mention menu follows the editor, keeps the selected option visible and does not cover the prompt', async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 1440, height: 940 })
  await openCanvas(page, baseURL!, {}, '?node=motion')
  const items = Array.from({ length: 14 }, (_, i) => ({
    id: 'scene-' + i, type: 'image', title: '站台 ' + i, project_id: project.id,
    url: '/comic-styles/hong-kong-cinema.webp?scene=' + i,
  }))
  await page.route('**/api/v1/assets?*', route => route.fulfill({ json: { items, total: items.length } }))
  await page.reload()
  const prompt = node(page, 'motion').getByRole('textbox', { name: '视频提示词' })
  await prompt.fill('镜头停在空旷的站台上。@')
  const list = page.getByRole('listbox', { name: '插入项目图片' })
  await expect(list.getByRole('option')).toHaveCount(items.length)
  const last = list.getByRole('option').last()
  await prompt.press('ArrowUp')
  await expect(last).toHaveAttribute('aria-selected', 'true')
  await expect(last).toBeInViewport({ ratio: 0.98 })
  await expect(prompt).toHaveAttribute('aria-activedescendant', await last.getAttribute('id') || 'missing')
  for (const [width, height] of [[1440, 940], [360, 640], [768, 520], [1280, 720]]) {
    await page.setViewportSize({ width, height })
    await expect.poll(async () => {
      const field = await prompt.boundingBox()
      const menu = await list.boundingBox()
      return !!field && !!menu && menu.x >= 4 && menu.y >= 4 && menu.x + menu.width <= width - 4
        && menu.y + menu.height <= height - 4 && (menu.y + menu.height <= field.y || menu.y >= field.y + field.height)
    }, { timeout: 2000 }).toBe(true)
    await expect(last).toBeInViewport({ ratio: 0.98 })
  }
  await prompt.press('ArrowDown')
  await expect(list.getByRole('option').first()).toBeInViewport({ ratio: 0.98 })
  await prompt.press('Escape')
  await expect(list).toHaveCount(0)
  await expect(prompt).toBeFocused()
})

test('a wrapped mention remains readable after closing the panel on a short phone', async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 360, height: 740 })
  await openCanvas(page, baseURL!, withFrameAndReference(), '?node=motion')
  const video = node(page, 'motion')
  await video.getByRole('button', { name: '放大参考图片 coat' }).hover()
  await video.getByRole('button', { name: '引用素材 coat 到提示词' }).click()
  await video.getByRole('button', { name: /^视频时长/ }).click()
  await video.getByRole('button', { name: '关闭生成参数' }).click()
  await expect(video.locator('.sf-node-composer:focus-within')).toHaveCount(0)
  for (const [width, height] of [[360, 740], [360, 640], [320, 568]]) {
    await page.setViewportSize({ width, height })
    await expect(video.locator('.sf-node-inline-reference')).toBeInViewport({ ratio: 0.98, timeout: 2000 })
    await expect(video.locator('.sf-node-composer-send')).toBeInViewport({ ratio: 0.99 })
    await expect.poll(async () => {
      const card = (await video.locator('.sf-node-preview').boundingBox())!
      const form = (await video.locator('.sf-node-composer').boundingBox())!
      return card.width >= 72 && card.y + card.height <= form.y + 2
    }, { timeout: 2000 }).toBe(true)
  }
})

test('resizing the canvas keeps the selected video, controls and draft in view', async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 1366, height: 768 })
  await openCanvas(page, baseURL!, {}, '?node=motion')
  const video = node(page, 'motion')
  const editor = video.locator('.sf-node-composer [contenteditable="true"]')
  await expect(video.locator('.sf-node-preview')).toBeInViewport({ ratio: 0.99 })
  await editor.click()
  await page.keyboard.press('End')
  await page.keyboard.insertText('结尾定格。')
  for (const [width, height] of [[390, 844], [1024, 720], [360, 640], [568, 320], [700, 390], [768, 360], [785, 320], [844, 390], [1366, 768]]) {
    await page.setViewportSize({ width, height })
    await expect(video.locator('.sf-node-preview')).toBeInViewport({ ratio: 0.98 })
    await expect(video.locator('.sf-node-composer-send')).toBeInViewport({ ratio: 0.99 })
    await expect(editor).toBeFocused()
    await expect(editor).toContainText('结尾定格。')
    const toolbar = video.getByRole('toolbar', { name: '视频工具' })
    await expect(toolbar).toBeInViewport({ ratio: 0.99 })
    if (height <= 390) {
      await toolbar.getByRole('button', { name: '审片标记' }).click({ trial: true, timeout: 2000 })
      await toolbar.getByRole('button', { name: '全屏预览' }).click({ trial: true, timeout: 2000 })
      await expect.poll(async () => {
        const box = (await video.locator('.sf-node-preview').boundingBox())!
        const form = (await video.locator('.sf-node-composer').boundingBox())!
        const tools = (await page.getByRole('toolbar', { name: '创作工具' }).boundingBox())!
        const strip = (await toolbar.boundingBox())!
        return box.width >= 120 && box.x + box.width <= form.x &&
          strip.y >= tools.y + tools.height && strip.x + strip.width <= form.x
      }).toBe(true)
    }
  }
  await expect.poll(async () => (await video.boundingBox())!.width).toBeGreaterThan(390)
})

test('a tall opening image preview fits above or below a focused slot in landscape', async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 700, height: 390 })
  const portrait = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="180" height="480"><rect width="180" height="480" fill="teal"/></svg>')
  await openCanvas(page, baseURL!, { nodes: graph.nodes.map(n => n.id === 'keyframe'
    ? { ...n, data: { ...n.data, preview_url: portrait } } : n) }, '?node=motion')
  const frame = node(page, 'motion').getByRole('button', { name: '放大参考图片 便利店 · 夜景' })
  await frame.focus()
  const pop = page.getByRole('img', { name: '预览 便利店 · 夜景' })
  await expect.poll(() => pop.locator('img').evaluate(el => (el as HTMLImageElement).naturalHeight)).toBe(480)
  await expect(pop).toBeInViewport({ ratio: 0.99 })
  await frame.press('Tab')
  await expect(pop).toHaveCount(0)
})

for (const [width, scene, cut] of [[1366, '火车车厢', '换场'], [375, '便利店', '换人']] as const) {
  test('video composer explains a cut and the voice source at ' + width, async ({ page, baseURL }) => {
    await page.setViewportSize({ width, height: 800 })
    const prev = { ...graph.nodes[2], id: 'prev', position: { x: 520, y: 180 },
      data: { ...graph.nodes[2].data, label: '上镜', params: { scene: '便利店', characters: ['店员'] } } }
    const current = { ...graph.nodes[2], data: { label: '等车', prompt: '林一看向窗外。\n林一（内心）：来得及吗？',
      params: { scene, ratio: '16:9', characters: ['林一', '坐在窗边的乘客'], speaker: '林一', dialogue: '来得及吗？',
        audio_mode: 'voiceover', generate_audio: true } } }
    const read = await openCanvas(page, baseURL!, {
      nodes: [prev, current], edges: [{ id: 'cut', source: 'prev', target: 'motion', role: 'tail_frame' }],
    }, '?node=motion')
    const video = node(page, 'motion')
    const info = video.getByRole('group', { name: '本镜连戏' })
    await expect(info).toBeInViewport({ ratio: 0.99 })
    await expect(info).toContainText(scene)
    await expect(info).toContainText('画外音 · 林一')
    await expect(info).toContainText('林一、坐在窗边的乘客')
    await expect(info).toContainText(cut)
    expect(await info.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
    await expect(video.getByRole('button', { name: '上传首帧' })).toBeVisible()
    await expect(video.getByRole('button', { name: '放大参考视频 上镜' })).toHaveCount(0)
    await expect(video.getByRole('group', { name: '视频草稿' })).toContainText('林一（内心）：来得及吗？')
    await expect(video.locator('.sf-node-placeholder')).not.toContainText('输入视频描述')
    await info.getByRole('button', { name: /不接尾帧，定位上镜/ }).click()
    await expect(node(page, 'prev').locator('.sf-node-composer')).toBeVisible()
    expect(read().edges).toHaveLength(1)
  })
}

test('editing a workflow shot updates the saved scene, cast, voice and tail link without reviving deleted lines', async ({ page, baseURL }) => {
  const prev = { ...graph.nodes[2], id: 'prev', position: { x: 520, y: 180 },
    data: { ...graph.nodes[2].data, label: '上镜', params: { scene_key: 'room', scene: '土屋', characters: ['林一'] } } }
  const prompt = '有人敲窗。\n场景（room）：土屋\n在场角色：林一、苏晚。\n台词（林一）：先等一下。\n本镜道具：茶杯。'
  const current = { ...graph.nodes[2], data: { label: '回头', prompt, params: {
    scene_key: 'room', scene: '土屋', ratio: '16:9', characters: ['林一', '苏晚'], props: ['茶杯'],
    speaker: '林一', dialogue: '先等一下。', audio_mode: 'dialogue', generate_audio: true,
  } } }
  const saved = await openCanvas(page, baseURL!, {
    nodes: [prev, current], edges: [{ id: 'tail', source: 'prev', target: 'motion', role: 'tail_frame' }],
  }, '?node=motion')
  const video = node(page, 'motion')
  const summary = video.getByRole('group', { name: '本镜连戏' })
  const input = video.getByRole('textbox', { name: '视频提示词' })
  const params = () => saved().nodes.find(n => n.id === 'motion')!.data.params
  await expect(summary).toContainText('对白 · 林一')
  const next = '车窗倒映灯光。\n场景（train）：车厢\n在场角色：苏晚。\n本镜道具：车票、行李。'
  await input.fill(next + '\n台词（苏晚）：嗯')
  await input.blur()
  await expect(summary).toContainText('对白 · 苏晚')
  await expect(summary).toContainText('车厢')
  await expect(summary).toContainText('换场')
  await expect.poll(params).toMatchObject({ scene: '车厢', scene_key: 'train', characters: ['苏晚'], speaker: '苏晚',
    dialogue: '嗯', audio_mode: 'dialogue', props: ['车票', '行李'] })
  await input.fill(next + '\n苏晚（OS）：会是谁？')
  await input.blur()
  await expect(summary).toContainText('画外音 · 苏晚')
  await expect.poll(params).toMatchObject({ dialogue: '会是谁？', audio_mode: 'voiceover' })
  await page.reload()
  await expect(summary).toContainText('画外音 · 苏晚')
  await input.fill(next)
  await input.blur()
  await expect(summary).not.toContainText('画外音')
  await expect.poll(() => params()?.dialogue).toBeUndefined()
  expect(params()?.speaker).toBeUndefined()
  expect(params()?.audio_mode).toBeUndefined()
  expect(params()?.generate_audio).toBe(true)
  expect(saved().edges).toHaveLength(1)
})

test('short links leave room for the ports while wider links show their role', async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 1366, height: 768 })
  const prev = { ...graph.nodes[2], id: 'prev', position: { x: 565, y: 180 },
    data: { ...graph.nodes[2].data, label: '上镜', params: { scene: '便利店' } } }
  const current = { ...graph.nodes[2], data: { label: '等车', prompt: '林一看向窗外。', params: { scene: '车站' } } }
  await openCanvas(page, baseURL!, {
    nodes: [prev, { ...graph.nodes[1], position: { x: 390, y: -130 } }, current],
    edges: [{ id: 'cut', source: 'prev', target: 'motion', role: 'tail_frame' },
      { id: 'wide', source: 'keyframe', target: 'motion', role: 'reference' }],
  }, '?node=motion')
  const cut = page.locator('[data-edge-id="cut"]')
  await expect(cut.locator('.beef-canvas-edge-label')).toHaveCSS('visibility', 'hidden', { timeout: 2000 })
  await expect(cut.locator('title')).toHaveText('转场')
  await expect(page.locator('[data-edge-id="wide"] .beef-canvas-edge-label')).toBeVisible()
  const links = node(page, 'motion').getByLabel('节点连接关系')
  await expect(links.getByTitle('查看 上镜 · 转场')).toBeVisible()
})

for (const width of [1366, 375]) {
  test('a shot can switch from an exact opening to a reference without losing the link at ' + width, async ({ page, baseURL }) => {
    await page.setViewportSize({ width, height: 800 })
    const prev = { ...graph.nodes[2], id: 'prev', position: { x: 370, y: 180 }, data: { ...graph.nodes[2].data, label: '上镜' } }
    const shot = { ...graph.nodes[2], data: {
      ...graph.nodes[2].data, params: { ...graph.nodes[2].data.params, scene: '火车硬座车厢', speaker: '叶青',
        audio_mode: 'voiceover', characters: ['林默', '叶青', '张师傅'], generate_audio: true },
    } }
    const saved = await openCanvas(page, baseURL!, {
      nodes: [prev, shot], edges: [{ id: 'join', source: 'prev', target: 'motion', role: 'tail_frame' }],
    }, '?node=motion')
    const video = node(page, 'motion')
    const mode = video.getByRole('combobox', { name: '接戏方式' })
    const anchor = () => saved().nodes.find(n => n.id === 'motion')?.data.params?.continuity_reference
    await expect(mode).toBeInViewport({ ratio: 0.98 })
    await expect(mode).toHaveValue('first')
    await mode.selectOption({ label: '只参考上镜' })
    await expect(video.getByRole('button', { name: '上传首帧' })).toBeVisible()
    await expect.poll(anchor).toBe(true)
    expect(saved().edges).toHaveLength(1)
    expect(saved().edges[0].role).toBe('tail_frame')
    await page.reload()
    await expect(mode).toHaveValue('reference')
    await expect(video.getByRole('group', { name: '本镜连戏' })).toContainText('画外音 · 叶青')
    await mode.selectOption('first')
    await expect(video.getByRole('button', { name: '定位接戏视频 上镜' })).toBeVisible()
    await expect.poll(anchor).toBeFalsy()
  })
}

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
  const prompt = `Scene: @${scene}\n斜阳透过门缝照亮木桌。<d>[Chinese]请转告\n@${scene}。</d>` + '\n镜头缓慢推进，林老头从桌上拿起茶碗。'.repeat(30)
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

for (const width of [768, 844, 915]) {
  test('landscape image editing leaves the preview and reference upload clear at ' + width, async ({ page, baseURL }, testInfo) => {
    await page.setViewportSize({ width, height: 414 })
    const image = node(page, 'keyframe')
    if (width === 844) {
      await openCanvas(page, baseURL!, { nodes: [graph.nodes[1]], edges: [], viewport: { x: -55, y: 102, zoom: 0.43 } })
      await image.click()
    } else {
      await openCanvas(page, baseURL!, {}, '?node=keyframe')
    }
    const preview = image.locator('.sf-node-preview')
    const tools = image.getByRole('toolbar', { name: '图片工具' })
    const editor = image.locator('.sf-node-composer')
    await expect(editor).toBeInViewport({ ratio: 0.99 })
    await expect.poll(async () => {
      const [picture, bar, prompt] = await Promise.all([preview.boundingBox(), tools.boundingBox(), editor.boundingBox()])
      return !!(picture && bar && prompt && picture.width > 150 &&
        picture.x + picture.width < prompt.x && bar.x + bar.width < prompt.x &&
        bar.y + bar.height <= picture.y)
    }).toBe(true)
    await page.screenshot({ path: testInfo.outputPath('landscape-image-' + width + '.png'), animations: 'disabled' })
    await image.getByRole('button', { name: '上传参考素材' }).click({ trial: true })
    await editor.locator('.sf-node-composer-send').click({ trial: true })
    await tools.getByRole('button', { name: '全屏预览' }).click({ trial: true })
    await tools.getByRole('button', { name: '更多操作' }).click()
    await expect(page.getByRole('menu', { name: '更多操作' }).getByText('编辑元素')).toBeVisible()
  })
}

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
  await card.click({ position: { x: 35, y: 50 } })
  const prompt = card.getByLabel('图像提示词', { exact: true })
  await prompt.fill('雨夜的车站，暖色灯光')
  const box = (await card.boundingBox())!
  const canvas = page.locator('.beef-canvas')
  await page.mouse.move(box.x + 35, box.y + 50)
  await page.mouse.down()
  await page.mouse.move(box.x + 120, box.y + 80, { steps: 4 })
  await expect(card).toHaveClass(/is-dragging/)
  await expect(card.locator('.sf-node-composer')).toBeHidden()
  await page.keyboard.press('Escape')
  await expect(card).not.toHaveClass(/is-dragging/)
  await page.mouse.up()
  await expect(prompt).toBeVisible()
  await expect(prompt).toHaveText('雨夜的车站，暖色灯光')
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

async function interruptCanvasSave(page: Page, baseURL: string) {
  const saved = await openCanvas(page, baseURL)
  let offline = true
  const writes: number[] = []
  page.on('dialog', dialog => dialog.accept())
  await page.route('**/api/v1/projects/canvas-night/canvas*', route => {
    if (route.request().method() !== 'PUT') return route.fallback()
    if (offline) return route.fulfill({ status: 503, json: { detail: '暂时无法保存' } })
    writes.push(route.request().postDataJSON().revision)
    return route.fallback()
  })
  await moveKeyframe(page)
  await node(page, 'story').click()
  await node(page, 'story').getByRole('button', { name: '全屏显示' }).click()
  const input = page.getByRole('dialog', { name: /全屏编辑/ }).getByRole('textbox')
  await input.fill('她把伞递给他，独自走进了雨里。')
  await input.press('Escape')
  await expect(page.getByRole('button', { name: '重试保存' })).toBeVisible()
  return { saved, writes, reconnect: () => { offline = false } }
}

test('an interrupted canvas can recover text and layout after reload with one undo', async ({ page, baseURL }) => {
  const { saved, writes, reconnect } = await interruptCanvasSave(page, baseURL!)
  await page.reload()
  const draft = page.getByRole('dialog', { name: '发现未保存的画布' })
  await expect(draft).toBeVisible({ timeout: 3500 })
  await expect(draft).toContainText('她把伞递给他，独自走进了雨里。')
  expect(saved().nodes[0].data.prompt).toBe(graph.nodes[0].data.prompt)
  reconnect()
  await draft.getByRole('button', { name: '恢复草稿' }).click()
  await expect(draft).toHaveCount(0)
  await expect.poll(() => saved().nodes.find(n => n.id === 'story')?.data.prompt).toBe('她把伞递给他，独自走进了雨里。')
  expect(saved().nodes.find(n => n.id === 'keyframe')?.position.y).toBeGreaterThan(100)
  expect(writes).toEqual([1])
  await page.getByRole('button', { name: '撤销', exact: true }).click()
  await expect.poll(() => saved().nodes.find(n => n.id === 'story')?.data.prompt).toBe(graph.nodes[0].data.prompt)
  expect(saved().nodes.find(n => n.id === 'keyframe')?.position).toEqual(graph.nodes[1].position)
  await page.reload()
  await expect(node(page, 'story')).toBeVisible()
  await expect(draft).toHaveCount(0)
})

test('canvas recovery keeps a newer server version and offers the interrupted text', async ({ page, baseURL }) => {
  const { saved, writes, reconnect } = await interruptCanvasSave(page, baseURL!)
  saved().revision = 2
  saved().nodes = saved().nodes.map(n => n.id === 'story' ? { ...n, data: { ...n.data, prompt: '另一个窗口保存的新结尾' } } : n)
  reconnect()
  await page.setViewportSize({ width: 390, height: 780 })
  await page.reload()
  const draft = page.getByRole('dialog', { name: '发现未保存的画布' })
  await expect(draft).toBeVisible({ timeout: 3500 })
  await expect(draft).toContainText('已有新版')
  await expect(draft.getByRole('button', { name: '恢复草稿' })).toHaveCount(0)
  await expect(draft.getByRole('button', { name: '复制文字' })).toBeInViewport()
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', {
    configurable: true, value: { writeText: async (text: string) => sessionStorage.setItem('copied', text) },
  }))
  await draft.getByRole('button', { name: '复制文字' }).click()
  expect(await page.evaluate(() => sessionStorage.getItem('copied'))).toContain('她把伞递给他，独自走进了雨里。')
  await page.keyboard.press('Escape')
  await expect(draft).toHaveCount(0)
  await page.getByRole('button', { name: '查看本地草稿' }).click()
  await expect(draft).toBeVisible()
  expect(writes).toEqual([])
  expect(saved().nodes[0].data.prompt).toBe('另一个窗口保存的新结尾')
})

test('a handoff during an outage keeps the unsaved work in its original tab', async ({ page, context, baseURL }) => {
  const { saved, writes, reconnect } = await interruptCanvasSave(page, baseURL!)
  const peer = await context.newPage()
  await openCanvas(peer, baseURL!)
  await peer.getByRole('button', { name: '在这里接管' }).click()
  const banner = page.locator('.sf-presence-banner')
  await expect(banner).toContainText('未保存', { timeout: 6000 })
  await banner.getByRole('button', { name: '查看本地草稿' }).click()
  const draft = page.getByRole('dialog', { name: '发现未保存的画布' })
  await expect(draft).toContainText('她把伞递给他，独自走进了雨里。')
  await expect(draft.getByRole('button', { name: '恢复草稿' })).toHaveCount(0)
  await page.keyboard.press('Escape')
  reconnect()
  await expect(peer.locator('.sf-presence-banner')).toHaveCount(0)
  await peer.close()
  await page.bringToFront()
  await expect(banner).toHaveCount(0)
  await expect(draft).toBeVisible()
  expect(writes).toEqual([])
  await draft.getByRole('button', { name: '恢复草稿' }).click()
  await expect.poll(() => saved().nodes.find(n => n.id === 'story')?.data.prompt).toBe('她把伞递给他，独自走进了雨里。')
  expect(writes).toEqual([1])
})

test('discarding canvas recovery needs confirmation and leaves the saved graph alone', async ({ page, baseURL }) => {
  const { saved, writes, reconnect } = await interruptCanvasSave(page, baseURL!)
  await page.reload()
  reconnect()
  const draft = page.getByRole('dialog', { name: '发现未保存的画布' })
  await draft.getByRole('button', { name: '放弃草稿' }).click({ timeout: 3600 })
  const confirm = page.locator('.sf-ask-mask [role="dialog"]')
  await expect(confirm).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(confirm).toHaveCount(0)
  await expect(draft).toBeVisible()
  await draft.getByRole('button', { name: '放弃草稿' }).click()
  await confirm.getByRole('button', { name: '放弃草稿' }).click()
  await expect(draft).toHaveCount(0)
  await page.reload()
  await expect(node(page, 'story')).toBeVisible()
  await expect(draft).toHaveCount(0)
  expect(writes).toEqual([])
  expect(saved().nodes[0].data.prompt).toBe(graph.nodes[0].data.prompt)
})

for (const editor of ['fullscreen text', 'fullscreen note', 'inline note']) {
  test('canvas recovery preserves ' + editor + ' on reload before leaving the editor', async ({ page, baseURL }) => {
    const story = editor === 'fullscreen text'
    const id = story ? 'story' : 'note'
    const saved = await openCanvas(page, baseURL!, story ? {} : {
      nodes: [{ id, type: 'note', position: { x: 120, y: 60 }, data: { label: '返修清单', note_text: '第一镜返修' } }],
      edges: [], viewport: { x: 150, y: 130, zoom: 1 },
    }, '?node=' + id)
    const submissions = observeSubmissions(page)
    const original = saved().nodes[0]
    const writes: number[] = []
    let offline = true
    page.on('dialog', dialog => dialog.accept())
    await page.route('**/api/v1/projects/canvas-night/canvas*', route => {
      if (route.request().method() !== 'PUT') return route.fallback()
      if (offline) return route.fulfill({ status: 503, json: { detail: '暂时无法保存' } })
      writes.push(route.request().postDataJSON().revision)
      return route.fallback()
    })
    const card = node(page, id)
    if (editor === 'inline note') await card.locator('.sf-note-text').dblclick()
    else await card.getByRole('button', { name: story ? '全屏显示' : '放大注释' }).click()
    const input = editor === 'inline note' ? card.locator('textarea.sf-note-text')
      : page.getByRole('dialog', { name: /全屏编辑/ }).getByRole('textbox')
    const latest = (story ? '她收起伞，把信塞进他的口袋。\n'.repeat(20) : '') + '最后一镜，停在十字路口。'
    await input.fill(latest)
    await page.reload()
    const draft = page.getByRole('dialog', { name: '发现未保存的画布' })
    await expect(draft).toContainText('最后一镜，停在十字路口。')
    expect(saved().nodes[0]).toEqual(original)
    if (story) {
      await page.setViewportSize({ width: 414, height: 320 })
      const text = draft.getByLabel('草稿中改动的文字')
      await expect(text).toBeInViewport({ ratio: 0.99 })
      await text.press('End')
      await expect.poll(() => text.evaluate(el => el.scrollTop)).toBeGreaterThan(0)
      await expect(draft.getByText(/草稿仅在当前标签页暂存/)).toBeInViewport({ ratio: 0.99 })
      await expect(draft.getByRole('button', { name: '恢复草稿' })).toBeInViewport({ ratio: 0.99 })
    }
    offline = false
    await draft.getByRole('button', { name: '恢复草稿' }).click()
    await expect.poll(() => saved().nodes[0].data[story ? 'prompt' : 'note_text']).toBe(latest)
    expect(writes).toEqual([1])
    expect(submissions).toEqual([])
  })
}

test('fullscreen text skips duplicate background saves but keeps edits made while the previous save is pending', async ({ page, baseURL }) => {
  const saved = await openCanvas(page, baseURL!, {}, '?node=story')
  const writes: string[] = []
  let release!: () => void
  const hold = new Promise<void>(resolve => { release = resolve })
  await page.route('**/api/v1/projects/canvas-night/canvas*', async route => {
    if (route.request().method() === 'PUT') {
      writes.push(route.request().postDataJSON().nodes[0].data.prompt)
      if (writes.length === 1) await hold
    }
    await route.fallback()
  })
  const switchTabs = () => page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
    document.dispatchEvent(new Event('visibilitychange'))
    Reflect.deleteProperty(document, 'visibilityState')
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await node(page, 'story').getByRole('button', { name: '全屏显示' }).click()
  const input = page.getByRole('dialog', { name: /全屏编辑/ }).getByRole('textbox')
  try {
    await input.fill('她收起伞。')
    await switchTabs()
    await expect.poll(() => writes).toEqual(['她收起伞。'])
    await switchTabs()
    await input.fill('她收起伞，把信塞进口袋。')
    await switchTabs()
  } finally {
    release()
  }
  await expect.poll(() => saved().nodes[0].data.prompt).toBe('她收起伞，把信塞进口袋。')
  expect(writes).toEqual(['她收起伞。', '她收起伞，把信塞进口袋。'])
  await expect(input).toHaveValue('她收起伞，把信塞进口袋。')
})

test('canvas recovery includes the last keystroke before the rich prompt debounce', async ({ page, baseURL }) => {
  const saved = await openCanvas(page, baseURL!, {}, '?node=motion')
  page.on('dialog', dialog => dialog.accept())
  await page.route('**/api/v1/projects/canvas-night/canvas*', route => route.request().method() === 'PUT'
    ? route.fulfill({ status: 503, json: { detail: '暂时无法保存' } }) : route.fallback())
  const editor = node(page, 'motion').locator('.sf-node-composer [contenteditable="true"]')
  await editor.click()
  await page.keyboard.press('Control+End')
  await page.keyboard.insertText('雨停，最后一帧切到车票。')
  await page.reload()
  const draft = page.getByRole('dialog', { name: '发现未保存的画布' })
  await expect(draft).toContainText('雨停，最后一帧切到车票。', { timeout: 4000 })
  expect(saved().nodes.find(n => n.id === 'motion')?.data.prompt).toBe(graph.nodes[2].data.prompt)
})

test('canvas recovery storage limits never prevent a manual retry', async ({ page, baseURL }) => {
  await page.addInitScript(() => {
    const write = Storage.prototype.setItem
    Storage.prototype.setItem = function (key, value) {
      if (this === sessionStorage && key.startsWith('sf_canvas_unsaved:')) throw new DOMException('full', 'QuotaExceededError')
      return write.call(this, key, value)
    }
  })
  const { saved, writes, reconnect } = await interruptCanvasSave(page, baseURL!)
  await expect(page.locator('.sf-canvas-save-notice')).toContainText('暂存不可用，请勿刷新')
  reconnect()
  await page.getByRole('button', { name: '重试保存' }).click()
  await expect.poll(() => saved().nodes.find(n => n.id === 'story')?.data.prompt).toBe('她把伞递给他，独自走进了雨里。')
  await expect(page.locator('.sf-canvas-save-notice')).toHaveCount(0)
  expect(writes).toEqual([1])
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

  test('one reference fits beside empty frame slots and leaves the dialogue visible', async ({ page, baseURL }) => {
    await page.setViewportSize({ width: 360, height: 740 })
    const motion = { ...graph.nodes[2], data: { label: '重逢', prompt: '雨后的街角，阿清望向小梁，指尖收紧了伞柄。\n阿清（心声）：他还在等我？',
      params: { scene: '霓虹街角', characters: ['阿清', '小梁'], speaker: '阿清', generate_audio: true, audio_mode: 'voiceover' } } }
    await openCanvas(page, baseURL!, {
      nodes: [graph.nodes[1], motion], edges: [{ id: 'street', source: 'keyframe', target: 'motion', role: 'reference' }],
    }, '?node=motion')
    const video = node(page, 'motion')
    const chip = video.locator('.sf-node-reference-chip')
    await expect(chip).toBeInViewport({ ratio: 0.99 })
    const frame = video.getByRole('button', { name: '上传首帧' })
    expect(Math.abs((await chip.boundingBox())!.y - (await frame.boundingBox())!.y)).toBeLessThan(4)
    const script = video.locator('.sf-node-prompt-input, .sf-node-prompt-rich').first()
    expect(await script.evaluate(el => el.scrollHeight <= el.clientHeight + 1)).toBe(true)
    await expect(video.locator('.sf-node-composer-send')).toBeInViewport({ ratio: 0.99 })
    for (const [width, height] of [[360, 740], [320, 640], [700, 390]]) {
      await page.setViewportSize({ width, height })
      const tools = (await page.getByRole('toolbar', { name: '创作工具' }).boundingBox())!
      await expect.poll(async () => (await video.locator('.sf-node-connections').boundingBox())?.y, { timeout: 1800 })
        .toBeGreaterThan(tools.y + tools.height)
      expect((await video.locator('.sf-node-connections button').first().boundingBox())!.height).toBeGreaterThan(24)
      await expect(video.locator('.sf-node-composer-send')).toBeInViewport({ ratio: 0.99 })
    }
  })

  test('two rows of connections stay below the tools and overflow entries can be tapped', async ({ page, baseURL }) => {
    await page.setViewportSize({ width: 360, height: 740 })
    const motion = { ...graph.nodes[2], data: { label: '重逢', prompt: '街头，两人远远对望。', params: { ratio: '16:9' } } }
    const inputs = Array.from({ length: 5 }, (_, i) => ({
      ...graph.nodes[1], id: 'in-' + i, data: { ...graph.nodes[1].data, label: '街角的参考图' + i },
    }))
    const outputs = Array.from({ length: 5 }, (_, i) => ({
      ...motion, id: 'out-' + i, data: { ...motion.data, label: '下一段视频' + i },
    }))
    await openCanvas(page, baseURL!, {
      nodes: [...inputs, motion, ...outputs],
      edges: [...inputs.map(n => ({ id: n.id, source: n.id, target: 'motion', role: 'reference' as const })),
        ...outputs.map(n => ({ id: n.id, source: 'motion', target: n.id, role: 'tail_frame' as const }))],
    }, '?node=motion')
    const video = node(page, 'motion')
    const links = video.locator('.sf-node-connections')
    for (const [width, height] of [[360, 740], [700, 390]]) {
      await page.setViewportSize({ width, height })
      const tools = (await page.getByRole('toolbar', { name: '创作工具' }).boundingBox())!
      await expect.poll(async () => (await links.boundingBox())?.y, { timeout: 1800 }).toBeGreaterThan(tools.y + tools.height)
      await expect(video.locator('.sf-node-composer-send')).toBeInViewport({ ratio: 0.99 })
    }
    await links.locator('summary').first().tap()
    const item = links.getByRole('button', { name: '街角的参考图4' })
    await expect(item).toBeInViewport({ ratio: 0.99 })
    await item.tap()
    await expect(node(page, 'in-4').locator('.sf-node-composer')).toBeVisible()
  })

  test('both frame slots leave the next reference and its remove action usable', async ({ page, baseURL }) => {
    await page.setViewportSize({ width: 360, height: 740 })
    const saved = await openCanvas(page, baseURL!, withFrameAndReference(), '?node=motion')
    const video = node(page, 'motion')
    await expect(video.getByRole('button', { name: '放大参考图片 coat' })).toBeInViewport({ ratio: 0.99 })
    await video.getByRole('button', { name: '断开尾帧 end' }).tap()
    await expect(video.getByRole('button', { name: '上传尾帧' })).toBeVisible()
    await expect.poll(() => saved().edges.map(edge => edge.id)).toEqual(['description', 'first-frame', 'coat'])
  })

  test('library filters, the result grid and selected items stay reachable on rotation', async ({ page, baseURL }) => {
    await page.setViewportSize({ width: 320, height: 568 })
    await openLibraryGrid(page, baseURL!)
    const cards = page.getByRole('option')
    await cards.first().tap()
    await cards.nth(1).tap()
    const add = page.getByRole('button', { name: '添加 2 个' })
    for (const viewport of [{ width: 320, height: 568 }, { width: 568, height: 320 }]) {
      await page.setViewportSize(viewport)
      await expect(cards.nth(1)).toBeInViewport({ ratio: 0.99 })
      await expect(page.getByRole('tab', { name: '道具' })).toBeInViewport({ ratio: 0.99 })
      await expect(page.getByRole('group', { name: '已选素材' })).toBeInViewport({ ratio: 0.99 })
      await expect(add).toBeInViewport({ ratio: 0.99 })
    }
    await cards.last().scrollIntoViewIfNeeded()
    await expect(cards.last()).toBeInViewport({ ratio: 0.99 })
    await expect(page.getByRole('searchbox', { name: '搜索素材' })).toBeInViewport({ ratio: 0.99 })
    await expect(page.getByRole('tab', { name: '当前项目' })).toBeInViewport({ ratio: 0.99 })
    await page.getByRole('tab', { name: '图片' }).tap()
    await expect(cards.first()).toBeInViewport({ ratio: 0.99 })
    await expect(cards.first()).toHaveAttribute('aria-selected', 'true')
    await add.tap()
    await expect(page.locator('[data-canvas-node-id]')).toHaveCount(2)
  })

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
