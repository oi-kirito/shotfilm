import { expect, test, type Page } from '@playwright/test'
import { enterDemoWorkspace } from './auth'
import { silentTrack } from './silentTrack'

for (const legacyBackend of [false, true]) {
test(`inserts, appends and deletes storyboard clips while retaining timeline position (${legacyBackend ? 'legacy API' : 'bulk API'})`, async ({ page }) => {
  const id = 'e2e-workbench-insert'
  const episode = { id: 'episode-1', project_id: id, index: 1, title: '第一集', status: 'ready', script_text: '' }
  const shot = (id: string, index: number) => ({
    id, index, episode_id: episode.id, project_id: episode.project_id, clip_index: index,
    clip_id: `clip-${id}`, duration_sec: 4, status: 'pending', prompt: '',
    ref_image_urls: [], ref_video_urls: [], ref_audio_urls: [],
  })
  const items = Array.from({ length: 13 }, (_, index) => shot(`shot-${index + 1}`, index + 1))
  const clip = (fragment: ReturnType<typeof shot>) => ({
    id: fragment.clip_id, index: fragment.index, duration_sec: 4,
    source_segment_ids: [fragment.id], title: fragment.id, prompt: fragment.id === 'inserted' ? '' : '已有提示词',
    shots: [], base_settings: {}, atmosphere_and_image_quality: {}, referenced_asset_ids: [],
    video_status: 'pending', status: 'pending', version: 1,
  })
  let savedPrompt = ''
  let remakeRequested = false
  await page.route('**/api/v1/**', async (route) => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    if (path.endsWith('/auth/me')) {
      return route.fulfill({ json: { user: { id: 'ui-test', role: 'admin', credits: 100 } } })
    }
    if (path.endsWith(`/projects/${id}`)) {
      return route.fulfill({ json: { project: { id, title: '分镜插入', type: 'lishi_gudai', config: { stage: 'video' } } } })
    }
    if (path.endsWith('/script')) {
      return route.fulfill({ json: { raw_text: '', characters: [], episodes: [episode] } })
    }
    if (path.endsWith('/fragments')) {
      if (request.method() === 'POST') {
        const anchor = request.postDataJSON().after_fragment_id
        expect(anchor).toBe(items.length === 13 ? 'shot-1' : items.at(-1)?.id)
        const index = items.findIndex((item) => item.id === anchor) + 1
        const created = shot(items.length === 13 ? 'inserted' : `appended-${index + 1}`, index + 1)
        items.splice(index, 0, created)
        items.forEach((item, i) => { item.index = item.clip_index = i + 1 })
        return route.fulfill({ json: { fragment: created } })
      }
      return route.fulfill({ json: { episode, items, clips: items.map(clip) } })
    }
    if (request.method() === 'DELETE' && path.includes('/fragments/')) {
      const fragmentId = path.split('/').at(-1)
      const index = items.findIndex((item) => item.id === fragmentId)
      expect(index).toBeGreaterThanOrEqual(0)
      items.splice(index, 1)
      return route.fulfill({ json: { ok: true } })
    }
    if (request.method() === 'POST' && path.endsWith('/fragments/delete')) {
      expect(request.postDataJSON().fragment_ids).toEqual(['shot-12', 'shot-13'])
      if (legacyBackend) return route.fulfill({ status: 405, json: { detail: 'Method Not Allowed' } })
      items.splice(12, 2)
      items.forEach((item, index) => { item.index = item.clip_index = index + 1 })
      return route.fulfill({ json: { ok: true } })
    }
    if (request.method() === 'POST' && path.endsWith('/storyboard')) {
      remakeRequested = request.postDataJSON().force === true
      return route.fulfill({ json: { task: { id: 'remake' } } })
    }
    if (path.endsWith('/clips/clip-inserted') && request.method() === 'PATCH') {
      savedPrompt = request.postDataJSON().prompt
      return route.fulfill({ json: { clip: { ...clip(items[1]), prompt: savedPrompt } } })
    }
    return route.fulfill({ json: { items: [], count: 0, entries: [], models: [], routes: [] } })
  })
  await page.goto(`/comic/${id}?episode=${episode.id}`)
  const strip = page.locator('.sf-timeline-strip')
  await expect(strip.locator('.sf-clip')).toHaveCount(13)
  await expect(strip.locator('.sf-clip-insert, .sf-clip.add')).toHaveCount(0)
  async function manage(action: string) {
    await page.getByRole('button', { name: '片段管理', exact: true }).click()
    await page.getByRole('option', { name: action, exact: true }).click()
  }
  const card = (index: number) => strip.getByRole('button', { name: new RegExp(`^片段 ${index}，`) })
  const current = strip.locator('.sf-clip[aria-current="true"]')
  const confirmDelete = () => page.getByRole('dialog').getByRole('button', { name: '删除片段', exact: true }).click()
  await manage('在当前片段后插入')
  await expect(strip.locator('.sf-clip')).toHaveCount(14)
  await expect(current).toHaveAccessibleName(/^片段 2，/)
  await page.getByRole('textbox', { name: '视频提示词' }).fill('他回头看向走廊。')
  await card(14).click()
  await expect.poll(() => savedPrompt).toBe('他回头看向走廊。')
  for (const index of [15, 16]) {
    await manage('追加片段')
    await expect(current).toHaveAccessibleName(new RegExp(`^片段 ${index}，`))
    await expect.poll(() => strip.evaluate(el => el.scrollWidth - el.clientWidth - el.scrollLeft)).toBeLessThan(2)
  }
  await manage('删除当前片段')
  await confirmDelete()
  await expect(current).toHaveAccessibleName(/^片段 15，/)
  await card(13).click()
  await card(14).click({ modifiers: ['Control'] })
  await page.getByRole('button', { name: '删除', exact: true }).click()
  await confirmDelete()
  await expect(strip.locator('.sf-clip')).toHaveCount(13)
  await card(3).click()
  await card(3).click({ button: 'right' })
  await page.getByRole('menuitem', { name: '删除片段' }).click()
  await confirmDelete()
  const numbers = Array.from({ length: 12 }, (_, i) => String(i + 1).padStart(2, '0'))
  await expect(strip.locator('.sf-clip-n')).toHaveText(numbers)
  await page.reload()
  await expect(strip.locator('.sf-clip-n')).toHaveText(numbers)
  await card(3).focus()
  await card(3).press('ArrowRight')
  await expect(card(4)).toBeFocused()
  await card(4).press('Enter')
  await expect(current).toHaveAccessibleName(/^片段 4，/)
  await manage('按剧本重拆本集')
  await expect(page.getByRole('dialog')).toContainText('还没选视频模型')
  await page.getByRole('dialog').getByRole('button', { name: '重新生成', exact: true }).click()
  await expect.poll(() => remakeRequested).toBe(true)
})
}

test('portrait preview uses the actual video ratio in a landscape project', async ({ page }) => {
  await page.setViewportSize({ width: 1920, height: 911 })
  const id = 'e2e-portrait-preview'
  const episode = { id: 'episode-1', project_id: id, index: 1, title: '第一集', status: 'ready' }
  const shot = {
    id: 'shot-1', index: 1, episode_id: episode.id, project_id: id, clip_id: 'clip-1',
    clip_index: 1, duration_sec: 5, status: 'ready', video_url: '/preview-fixture.mp4',
  }
  const clip = {
    id: shot.clip_id, index: 1, duration_sec: 5, source_segment_ids: [shot.id],
    title: '分镜', prompt: '已有提示词', video_url: shot.video_url, video_status: 'ready',
  }
  await page.route('**/preview-fixture.mp4', route => route.fulfill({ contentType: 'audio/wav', body: silentTrack(5) }))
  await page.route('**/api/v1/**', (route) => {
    const path = new URL(route.request().url()).pathname
    if (path.endsWith('/auth/me')) return route.fulfill({ json: { user: { id: 'ui-test', role: 'admin' } } })
    if (path.endsWith(`/projects/${id}`)) return route.fulfill({ json: {
      project: { id, title: '画幅测试', config: { stage: 'video', ratio: '16:9' } },
    } })
    if (path.endsWith('/script')) return route.fulfill({ json: { characters: [], episodes: [episode] } })
    if (path.endsWith('/fragments')) return route.fulfill({ json: { episode, items: [shot], clips: [clip] } })
    return route.fulfill({ json: { items: [], models: [] } })
  })
  await page.goto(`/comic/${id}?episode=${episode.id}`)
  const player = page.getByLabel('分镜播放器')
  const frame = player.locator('.sf-player')
  const column = page.locator('.sf-preview-column')
  const ratio = () => player.evaluate(el => Number(getComputedStyle(el).getPropertyValue('--sf-ar')))
  const video = player.locator('video[src]').first()
  await expect(video).toHaveJSProperty('duration', 5)
  expect(await ratio()).toBeCloseTo(16 / 9)
  await expect(video).toHaveCSS('object-fit', 'contain')
  await player.locator('video[src]').first().evaluate((video) => {
    Object.defineProperties(video, { videoWidth: { value: 720 }, videoHeight: { value: 1280 } })
    video.dispatchEvent(new Event('loadedmetadata'))
  })
  await expect.poll(ratio).toBeCloseTo(9 / 16)
  await expect(player).toHaveClass(/is-portrait/)
  const desktop = (await frame.boundingBox())!
  expect(desktop.height).toBeGreaterThan(370)
  await expect(video).toHaveCSS('object-fit', 'contain')
  await expect(player.locator('.sf-fbar')).toBeInViewport()
  await expect(column.getByText('视频结果', { exact: true })).toBeInViewport()

  await page.setViewportSize({ width: 390, height: 844 })
  await column.evaluate(el => el.scrollIntoView({ block: 'center' }))
  const mobile = (await frame.boundingBox())!
  expect(mobile.height).toBeGreaterThan(500)
  expect(mobile.x + mobile.width).toBeLessThanOrEqual(390)
  expect(await ratio()).toBeCloseTo(9 / 16)
  await expect(video).toHaveCSS('object-fit', 'contain')
  await expect(player.locator('.sf-fbar')).toBeInViewport({ ratio: 1 })
  await expect(column.getByText('视频结果', { exact: true })).toBeInViewport()
})

test('asset categories stay clear of model controls and support keyboard selection', async ({ page }, testInfo) => {
  const id = 'e2e-workbench-asset-toolbar'
  await page.route('**/api/v1/**', async (route) => {
    const path = new URL(route.request().url()).pathname
    if (path === '/api/v1/auth/me') {
      await route.fulfill({ json: { user: { id: 'ui-test', role: 'admin', credits: 100 } } })
    } else if (path === `/api/v1/projects/${id}`) {
      await route.fulfill({ json: { project: { id, title: '工作台验收项目', type: 'lishi_gudai', config: { stage: 'assets' } } } })
    } else if (path.endsWith('/script')) {
      await route.fulfill({ json: { raw_text: null, summary: null, characters: [], episodes: [] } })
    } else if (path.endsWith(`/projects/${id}/assets`)) {
      await route.fulfill({ json: { items: [{
        id: 'character-1', name: '已完成角色', kind: 'character', status: 'ready', audio_status: 'ready',
        image_url: '/comic-styles/cinematic-realism.webp', ref_urls: [],
      }] } })
    } else {
      await route.fulfill({ json: { items: [], count: 0, entries: [], models: [], routes: [] } })
    }
  })
  let online = false
  await page.route('**/image-prompt', route => route.fulfill({ json: online ? { prompt: '雨中车站' } : {} }))
  await page.setViewportSize({ width: 1536, height: 900 })
  await page.goto(`/comic/${id}`)
  const toolbar = page.locator('.sh-assets-bar')
  const categories = toolbar.getByRole('group', { name: '素材分类' })
  const model = page.locator('.sh-side-foot .sh-pill-model')
  const scene = categories.getByRole('button', { name: /场景/ })
  await expect(categories.getByRole('button', { name: /角色/ })).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByText(/配音 1\/1/)).toBeVisible()
  const prompt = page.getByRole('textbox', { name: '素材提示词' })
  await expect(prompt).toBeDisabled()
  const retry = page.getByRole('button', { name: '重新加载提示词' })
  await expect(retry).toBeVisible()
  online = true
  await retry.click()
  await expect(prompt).toHaveValue('雨中车站')
  await expect(prompt).toBeEnabled()
  for (const width of [1536, 1050, 390]) {
    await page.setViewportSize({ width, height: 900 })
    const tabs = (await categories.boundingBox())!
    expect(tabs.x + tabs.width).toBeLessThanOrEqual(width)
    if (width > 760) {
      const slot = (await model.boundingBox())!
      expect(tabs.x + tabs.width <= slot.x || tabs.y + tabs.height <= slot.y).toBe(true)
      expect(slot.x + slot.width).toBeLessThanOrEqual(width)
    } else {
      await expect(model).toBeHidden()
    }
    await toolbar.screenshot({ path: testInfo.outputPath(`asset-toolbar-${width}.png`) })
  }
  await scene.focus()
  await page.keyboard.press('Space')
  await expect(scene).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByRole('button', { name: /新建场景/ })).toBeVisible()
})

async function workspaceSample(page: Page, stage = 'video') {
  const id = 'e2e-story-workspace'
  const episodes = Array.from({ length: 20 }, (_, index) => ({
    id: 'ep-' + index, index: index + 1, title: '站台重逢 ' + (index + 1),
    project_id: id, status: 'ready', script_text: '列车进站，旅客下车。'.repeat(20),
  }))
  const shot = {
    id: 's1', index: 1, clip_id: 'c1', clip_index: 1, episode_id: episodes[0].id, project_id: id,
    body: '林一：车来了。', duration_sec: 12, status: 'ready', video_url: '/static/workspace-sample.mp4',
  }
  const clips = [{
    id: shot.clip_id, index: 1, project_id: id, episode_id: shot.episode_id, duration_sec: 12,
    source_segment_ids: [shot.id], video_status: 'ready', video_url: shot.video_url, prompt: '站台上，林一等车。',
  }]
  const project = { id, title: '车站', config: { stage, ratio: '16:9' } }
  const actor = { id: 'actor', kind: 'character', name: '林一', status: 'ready', description: '旅客',
    image_url: '/comic-styles/cinematic-realism.webp', ref_urls: [], episode_indexes: [1] }
  await page.route('**/api/v1/**', route => {
    const path = new URL(route.request().url()).pathname
    const json = path.endsWith('/auth/me') ? { user: { id: 'ui-test', role: 'admin' } }
      : path.endsWith('/projects/' + id) ? { project }
      : path.endsWith('/stage') ? { project: { ...project, config: route.request().postDataJSON() } }
      : path.endsWith('/script') ? { summary: { logline: '站台上的相遇' }, raw_text: '旅客下车。', episodes, characters: [] }
      : path.endsWith('/assets') ? { items: [actor] }
      : path.endsWith('/image-prompt') ? { prompt: '黑发青年，浅色上衣。' }
      : path.endsWith('/fragments') ? { items: [shot], clips, episode: episodes[0] }
      : { items: [], entries: [], models: [], routes: [] }
    return route.fulfill({ json })
  })
  await page.route('**/workspace-sample.mp4', r => r.fulfill({ contentType: 'audio/wav', body: silentTrack(12) }))
  return '/comic/' + id + (stage === 'video' ? '?episode=ep-0' : '')
}

test('workspace keeps bundled media, preview controls and menus usable', async ({ page }) => {
  const pageErrors: string[] = []
  page.on('pageerror', (error) => pageErrors.push(error.message))

  for (const path of [
    '/comic-styles/cinematic-realism.webp',
    '/voice_samples/narrator.mp3',
  ]) {
    const response = await page.request.get(path)
    expect(response.ok()).toBe(true)
    expect((await response.body()).byteLength).toBeGreaterThan(100)
  }

  await page.setViewportSize({ width: 1536, height: 1024 })
  await page.goto(await workspaceSample(page))
  const manual = page.locator('.sf-manual-body')
  await expect(manual).toBeVisible()
  await expect(page.locator('.sh-ed-left').getByRole('button', { name: '林一', exact: true })).toBeInViewport()
  await expect(page.locator('.sf-player video.on')).toHaveJSProperty('duration', 12)
  await expect(page.locator('.sf-fbar')).toBeInViewport()
  await expect(page.locator('.sf-timeline')).toBeInViewport()
  await page.getByRole('button', { name: '审片标记' }).click()
  const modal = page.getByRole('dialog', { name: /审片标记/ })
  await expect(modal).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(modal).toHaveCount(0)
  await page.locator('.sh-ws-ep button').first().click()
  const menu = page.locator('.sf-cs-menu-portal')
  await expect(menu).toBeVisible()
  const menuPosition = await menu.evaluate((element) => {
    const rect = element.getBoundingClientRect()
    return {
      position: getComputedStyle(element).position,
      x: rect.x,
      y: rect.y,
      right: rect.right,
      bottom: rect.bottom,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
    }
  })
  expect(menuPosition.position).toBe('fixed')
  expect(menuPosition.x).toBeGreaterThanOrEqual(0)
  expect(menuPosition.y).toBeGreaterThanOrEqual(0)
  expect(menuPosition.right).toBeLessThanOrEqual(menuPosition.viewportWidth)
  expect(menuPosition.bottom).toBeLessThanOrEqual(menuPosition.viewportHeight)

  expect(pageErrors).toEqual([])
  await expect(menu.getByRole('option')).toHaveCount(20)
  await page.keyboard.press('Escape')
  await expect(menu).toHaveCount(0)
})

const projectTest = test.extend<{
  project: { id: string; title: string; headers: { Authorization: string }; config: { clip_qa: boolean } }
}>({
  project: async ({ page }, use) => {
    await enterDemoWorkspace(page)
    const token = await page.evaluate(() => localStorage.getItem('sf_token') || '')
    const headers = { Authorization: 'Bearer ' + token }
    const created = await page.request.post('/api/v1/projects', {
      headers, data: { title: '工作台验收 ' + Date.now() },
    })
    expect(created.ok()).toBe(true)
    const { project } = await created.json()
    try {
      await use({ ...project, headers })
    } finally {
      await page.request.delete('/api/v1/projects/' + project.id, { headers })
    }
  },
})

projectTest('workspace marks completed, current and upcoming stages distinctly', async ({ page, project }) => {
  await page.goto('/comic/' + project.id)
  const steps = page.locator('.sh-ws-step')
  await steps.nth(1).click()
  await expect(steps.nth(0)).toHaveClass(/\bdone\b/)
  await expect(steps.nth(1)).toHaveAttribute('aria-current', 'step')
  await expect(steps.nth(2)).not.toHaveClass(/\b(done|on)\b/)
  const colors = await steps.evaluateAll(items => items.map(item => getComputedStyle(item).color))
  expect(colors[0]).not.toBe(colors[1])

  const footer = page.locator('.sh-footbar')
  await expect(footer).toBeVisible()
  const top = (await footer.boundingBox())!.y
  const tabs = page.getByRole('group', { name: '素材分类' }).getByRole('button')
  for (const index of [1, 2, 0]) {
    await tabs.nth(index).click()
    await expect(tabs.nth(index)).toHaveAttribute('aria-pressed', 'true')
    await expect.poll(async () => Math.abs((await footer.boundingBox())!.y - top)).toBeLessThan(1)
  }
  await steps.nth(2).click()
  await expect(page.getByText('还没有分集', { exact: true })).toHaveCount(1)
  await expect(page.getByRole('button', { name: '都已拆完' })).toHaveCount(0)
  await page.getByRole('button', { name: '前往故事设定' }).click()
  await expect(steps.first()).toHaveAttribute('aria-current', 'step')
  await expect(page.getByRole('button', { name: '粘贴或上传剧本' })).toBeVisible()
})

projectTest('project cards restore the last project view and workspace step', async ({ page, project }) => {
  expect(project.config.clip_qa).toBe(false)
  const card = page.getByRole('link', { name: project.title, exact: true })
  const canvas = '/projects/' + project.id + '/canvas'
  await page.goto('/projects?list=1')
  await card.getByRole('button', { name: '工作台', exact: true }).click()
  const step = page.locator('.sh-ws-step').nth(2)
  const saved = page.waitForResponse(r => r.url().endsWith('/' + project.id + '/stage'))
  await step.click()
  expect((await saved).ok()).toBe(true)
  await page.getByRole('button', { name: /剧本项目/ }).click()
  await card.click({ position: { x: 20, y: 20 } })
  await expect(page).toHaveURL(new RegExp('/comic/' + project.id))
  await expect(step).toHaveAttribute('aria-current', 'step')
  await page.getByRole('button', { name: /剧本项目/ }).click()
  await card.getByRole('button', { name: '画布', exact: true }).click()
  await expect(page).toHaveURL(new RegExp(canvas))
  await page.getByRole('button', { name: /回到项目列表/ }).click()
  await card.focus()
  await page.keyboard.press('Enter')
  await expect(page).toHaveURL(new RegExp(canvas))
})

projectTest('workspace voice count follows the current project assets', async ({ page, project }) => {
  const { id: projectId, headers } = project
  await page.goto('/comic/' + projectId)
  const assets = page.locator('.sh-ws-step').nth(1)
  const saved = page.waitForResponse(r => r.url().endsWith('/' + projectId + '/stage'))
  await assets.click()
  expect((await saved).ok()).toBe(true)
  await expect(assets).toHaveAttribute('aria-current', 'step')

  const created = await page.request.post(`/api/v1/projects/${projectId}/assets`, {
    headers,
    data: {
      kind: 'character',
      name: '配音统计角色',
      description: '用于验证底部配音统计。',
      audio_text: '这一句已经有配音。',
      voice_key: 'female_warm',
    },
  })
  expect(created.ok()).toBe(true)
  const assetId = ((await created.json()).asset as { id: string }).id
  const patched = await page.request.patch(
    `/api/v1/projects/${projectId}/assets/${assetId}`,
    {
      headers,
      data: {
        audio_url: '/voice_samples/female_warm.mp3',
        audio_seconds: 3,
      },
    },
  )
  expect(patched.ok()).toBe(true)

  await page.reload()
  await expect(assets).toHaveAttribute('aria-current', 'step')
  await expect(page.locator('.sh-footbar')).toContainText('配音 1/1')
})

test('workspace scrolls when the pointer is over the right-side blank area', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 660 })
  await page.goto(await workspaceSample(page, 'script'))
  const scroller = page.locator('.sf-scroll.sh-ws')
  await expect(page.locator('.sh-ws-step').first()).toHaveAttribute('aria-current', 'step')
  await expect.poll(() => scroller.evaluate(el => el.scrollHeight - el.clientHeight)).toBeGreaterThan(0)
  await page.mouse.move(1410, 340)
  await page.mouse.wheel(0, 400)
  await expect.poll(() => scroller.evaluate(el => el.scrollTop)).toBeGreaterThan(0)
  await expect(page.locator('.sh-footbar')).toBeInViewport()
})

test.describe('mobile workspace scrolling', () => {
  test.use({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  })

  test('touch scrolling reaches the bottom of the shot workspace', async ({ page }) => {
    await page.goto(await workspaceSample(page))
    const bottom = page.locator('.sf-preview-column').getByRole('button', { name: '审片标记' })
    await expect(bottom).toBeVisible()
    expect((await bottom.boundingBox())!.y).toBeGreaterThan(844)
    await expect(page.locator('.sf-scroll.sh-ws')).toHaveCSS('position', 'static')

    const client = await page.context().newCDPSession(page)
    async function swipeUp(x: number) {
      await client.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [{ x, y: 700, radiusX: 3, radiusY: 3, force: 1, id: 1 }],
      })
      for (let step = 1; step <= 12; step += 1) {
        await client.send('Input.dispatchTouchEvent', {
          type: 'touchMove',
          touchPoints: [
            { x, y: 700 - step * 35, radiusX: 3, radiusY: 3, force: 1, id: 1 },
          ],
        })
        await page.waitForTimeout(16)
      }
      await client.send('Input.dispatchTouchEvent', {
        type: 'touchEnd',
        touchPoints: [],
      })
      await page.waitForTimeout(300)
    }

    await swipeUp(380)
    await expect
      .poll(() => page.evaluate(() => document.scrollingElement?.scrollTop || 0))
      .toBeGreaterThan(0)

    for (let attempt = 0; attempt < 4 && (await bottom.boundingBox())!.y >= 800; attempt++) await swipeUp(380)
    await expect(bottom).toBeInViewport({ ratio: 1 })
    await bottom.tap()
    await expect(page.getByRole('dialog', { name: /审片标记/ })).toBeVisible()
  })
})

test('task progress refreshes do not restart an existing video', async ({ page }) => {
  const url = await workspaceSample(page)
  const project = { id: 'e2e-story-workspace' }
  let tick = 0
  await page.route('**/api/v1/tasks/active*', async (route) => {
    tick += 1
    const now = new Date().toISOString()
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        items: [
          {
            id: 'e2e-live-progress',
            domain: 'comic',
            task_type: 'render_episode',
            status: 'running',
            progress: Math.min(90, tick * 10),
            stage: `刷新 ${tick}`,
            error: null,
            created_at: now,
            started_at: now,
            finished_at: null,
            payload: { project_id: project!.id },
            asset_ids: [],
          },
        ],
        count: 1,
      }),
    })
  })

  await page.goto(url)
  const video = page.locator('.sf-player video.on')
  await expect(video).toBeVisible()
  await expect(video).toHaveJSProperty('duration', 12)
  const source = await video.getAttribute('src')
  expect(source).toBeTruthy()
  await video.evaluate((element) => {
    const target = window as typeof window & {
      __sfVideoEvents?: { emptied: number; loadstart: number }
    }
    target.__sfVideoEvents = { emptied: 0, loadstart: 0 }
    element.addEventListener('emptied', () => target.__sfVideoEvents!.emptied++)
    element.addEventListener('loadstart', () => target.__sfVideoEvents!.loadstart++)
  })

  const before = tick
  await page.locator('.sf-playbig').click()
  await expect(video).toHaveJSProperty('paused', false)
  await expect.poll(() => tick, { timeout: 8400 }).toBeGreaterThan(before)
  await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.currentTime)).toBeGreaterThan(1.5)
  await expect(video).toHaveJSProperty('paused', false)
  expect(await video.getAttribute('src')).toBe(source)
  expect(
    await page.evaluate(
      () =>
        (
          window as typeof window & {
            __sfVideoEvents?: { emptied: number; loadstart: number }
          }
        ).__sfVideoEvents,
    ),
  ).toEqual({ emptied: 0, loadstart: 0 })
})
