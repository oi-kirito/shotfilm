import { expect, test } from '@playwright/test'
import { enterDemoWorkspace } from './auth'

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
  await page.getByRole('button', { name: '仍然拆', exact: true }).click()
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
  await page.route('**/preview-fixture.mp4', (route) => route.fulfill({ status: 204 }))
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
  await expect(column).toHaveCSS('display', 'flex')
  const landscape = (await frame.boundingBox())!
  expect(landscape.width / landscape.height).toBeCloseTo(16 / 9, 2)
  await player.locator('video[src]').first().evaluate((video) => {
    Object.defineProperties(video, { videoWidth: { value: 720 }, videoHeight: { value: 1280 } })
    video.dispatchEvent(new Event('loadedmetadata'))
  })
  await expect(column).toHaveCSS('display', 'grid')
  const desktop = (await frame.boundingBox())!
  expect(desktop.height).toBeGreaterThan(370)
  expect(desktop.width / desktop.height).toBeCloseTo(9 / 16, 2)
  await expect(player.locator('.sf-fbar')).toBeInViewport()
  await expect(column.getByRole('button', { name: '历史版本' })).toBeInViewport()
  await player.locator('.sf-player-zoom').click()
  await expect(column).toHaveCSS('display', 'flex')
  expect((await frame.boundingBox())!.height).toBeGreaterThan(330)

  await page.setViewportSize({ width: 390, height: 844 })
  await frame.scrollIntoViewIfNeeded()
  const mobile = (await frame.boundingBox())!
  expect(mobile.width).toBeGreaterThan(200)
  expect(mobile.x + mobile.width).toBeLessThanOrEqual(390)
  expect(mobile.width / mobile.height).toBeCloseTo(9 / 16, 2)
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
  await page.goto(`/comic/${id}`)
  const toolbar = page.locator('.sf-workbench-asset-toolbar')
  const categories = toolbar.getByRole('group', { name: '资产分类' })
  const model = toolbar.locator('.sf-workbench-model-slot')
  const scene = categories.getByRole('button', { name: /场景/ })
  await expect(categories.getByRole('button', { name: /角色/ })).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByText('已配音', { exact: true })).toBeVisible()
  await expect(page.getByText('已生成', { exact: true })).toHaveCount(0)
  await scene.focus()
  await page.keyboard.press('Space')
  await expect(scene).toHaveAttribute('aria-pressed', 'true')
  await expect(toolbar.getByRole('button', { name: '新建场景' })).toBeVisible()

  for (const width of [1536, 1050, 390]) {
    await page.setViewportSize({ width, height: 900 })
    const tabs = (await categories.boundingBox())!
    const slot = (await model.boundingBox())!
    expect(tabs.x + tabs.width <= slot.x || tabs.y + tabs.height <= slot.y).toBe(true)
    expect(tabs.x + tabs.width).toBeLessThanOrEqual(width)
    expect(slot.x + slot.width).toBeLessThanOrEqual(width)
    await toolbar.screenshot({ path: testInfo.outputPath(`asset-toolbar-${width}.png`) })
  }
})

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

  await enterDemoWorkspace(page)
  const project = await page.evaluate(async () => {
    const token = localStorage.getItem('sf_token') || ''
    const response = await fetch('/api/v1/projects?limit=50', {
      headers: { Authorization: `Bearer ${token}` },
    })
    if (!response.ok) throw new Error(`projects failed: ${response.status}`)
    const data = (await response.json()) as {
      items: Array<{ id: string; comic_card?: { fragment_ready?: number } }>
    }
    return data.items.find((item) => (item.comic_card?.fragment_ready || 0) > 0)
  })
  if (!project) test.skip(true, 'requires a seeded project with rendered fragments')

  await page.goto(`/comic/${project!.id}`)
  await expect(page.locator('.sf-comic')).toBeVisible()
  await expect(page.locator('.sf-top-sub')).toHaveCount(0)
  await expect(page.locator('.sf-nextbar')).toHaveCount(0)

  await page.locator('.sf-stage-list .sf-step').nth(2).click()
  const episodeCards = page.locator('.sf-ep-card')
  await expect(episodeCards.first()).toBeVisible()
  const readyEpisode = episodeCards.filter({ hasText: /[1-9]\d*\/\d+ 片段/ }).first()
  await expect(readyEpisode).toBeVisible()
  await readyEpisode.click()

  const assetCard = page.locator(
    '.sf-comic-video .sf-manual-body > .sf-col:first-child > .sf-card:last-child',
  )
  await expect(assetCard).toBeVisible()
  const [assetCardBox, footerBox] = await Promise.all([
    assetCard.boundingBox(),
    page.locator('.sf-footerbar').boundingBox(),
  ])
  expect(assetCardBox).not.toBeNull()
  expect(footerBox).not.toBeNull()
  expect(assetCardBox!.y + assetCardBox!.height).toBeLessThanOrEqual(footerBox!.y)
  await page.screenshot({
    path: 'test-results/workspace-assets-fit-1536x1024.png',
    fullPage: true,
  })

  const zoom = page.locator('.sf-player-zoom')
  const split = page.locator('.sf-clip-split')
  const player = split.locator('.sf-player')
  await expect(zoom).toHaveAttribute('aria-pressed', 'false')
  const before = (await player.boundingBox())!
  await zoom.click()
  await expect(split).toHaveClass(/is-preview-expanded/)
  await expect(zoom).toHaveAttribute('aria-pressed', 'true')
  await expect(page.locator('.sf-lightbox')).toHaveCount(0)
  const expanded = (await player.boundingBox())!
  expect(expanded.width).toBeGreaterThanOrEqual(before.width - 1)
  await zoom.click()
  await expect(split).not.toHaveClass(/is-preview-expanded/)
  await expect(zoom).toHaveAttribute('aria-pressed', 'false')
  expect((await player.boundingBox())!.width).toBeCloseTo(before.width, 0)

  await page.locator('.sf-stage-list .sf-step').nth(1).click()
  const steps = page.locator('.sf-stage-list .sf-step')
  await expect(steps.nth(0)).toHaveClass(/done/)
  await expect(steps.nth(1)).toHaveClass(/on/)
  await expect(steps.nth(2)).not.toHaveClass(/done|on/)
  await expect(page.locator('.sf-project-progress')).toContainText('资产提取')
  await expect(page.locator('.sf-project-progress')).toContainText('2 / 3')
  const [doneColor, currentColor] = await steps.evaluateAll((items) =>
    items.slice(0, 2).map((item) => getComputedStyle(item).color),
  )
  expect(doneColor).not.toBe(currentColor)
  const assetGrid = page.locator('.sf-workbench-assets')
  await expect(assetGrid).toBeVisible()
  await assetGrid.locator('.sf-asset-body').first().click()
  const modal = page.locator('.sf-modal')
  await expect(modal).toBeVisible()
  await modal.getByTitle('选择模型').click()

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
  await page.screenshot({
    path: 'test-results/workspace-details-1536x1024.png',
    fullPage: true,
  })
})

test('workspace marks completed, current and upcoming stages distinctly', async ({ page }) => {
  await enterDemoWorkspace(page)
  await page.getByRole('button', { name: '新建项目' }).first().click()
  await page.getByPlaceholder('例：雨夜镇魂').fill(`步骤条验收 ${Date.now()}`)
  await page.getByRole('button', { name: '创建画布' }).click()
  await expect(page).toHaveURL(/\/projects\/.+\/canvas/)
  const projectId = page.url().match(/\/projects\/([^/]+)\/canvas/)?.[1] || ''
  expect(projectId).not.toBe('')

  await page.goto(`/comic/${projectId}`)
  await expect(page.locator('.sf-comic')).toBeVisible()
  const steps = page.locator('.sf-stage-list .sf-step')
  await steps.nth(1).click()
  await expect(steps.nth(0)).toHaveClass(/done/)
  await expect(steps.nth(1)).toHaveClass(/on/)
  await expect(steps.nth(2)).not.toHaveClass(/done|on/)
  await expect(page.locator('.sf-project-progress')).toContainText('资产提取')
  await expect(page.locator('.sf-project-progress')).toContainText('2 / 3')
  const [doneColor, currentColor] = await steps.evaluateAll((items) =>
    items.slice(0, 2).map((item) => getComputedStyle(item).color),
  )
  expect(doneColor).not.toBe(currentColor)

  const footer = page.locator('.sf-footerbar')
  const footerTop = (await footer.boundingBox())?.y
  expect(footerTop).not.toBeUndefined()
  const assetTabs = page.locator('.sf-asset-tabs .sf-tab')
  for (const index of [1, 2, 0]) {
    await assetTabs.nth(index).click()
    await expect(assetTabs.nth(index)).toHaveClass(/on/)
    await expect
      .poll(async () => Math.abs(((await footer.boundingBox())?.y || 0) - (footerTop || 0)))
      .toBeLessThan(1)
  }

  await page.screenshot({
    path: 'test-results/workspace-stepper-1536x1024.png',
    fullPage: true,
  })

  const token = await page.evaluate(() => localStorage.getItem('sf_token') || '')
  await page.evaluate(
    async ({ id, authToken }) => {
      await fetch(`/api/v1/projects/${id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${authToken}` },
      })
    },
    { id: projectId, authToken: token },
  )
})

test('project cards restore the last project view and workspace step', async ({ page }) => {
  await enterDemoWorkspace(page)
  const projectName = `视图记忆验收 ${Date.now()}`
  await page.getByRole('button', { name: '新建项目' }).first().click()
  await page.getByPlaceholder('例：雨夜镇魂').fill(projectName)
  await page.getByRole('button', { name: '创建画布' }).click()
  await expect(page).toHaveURL(/\/projects\/.+\/canvas/)

  const projectId = page.url().match(/\/projects\/([^/]+)\/canvas/)?.[1] || ''
  expect(projectId).not.toBe('')
  const token = await page.evaluate(() => localStorage.getItem('sf_token') || '')
  const createdProject = await page.request.get(`/api/v1/projects/${projectId}`, {
    headers: { Authorization: `Bearer ${token}` },
  })
  expect(createdProject.ok()).toBe(true)
  expect((await createdProject.json()).project.config.clip_qa).toBe(false)

  await page.getByRole('tab', { name: '成片工作台' }).click()
  await expect(page).toHaveURL(new RegExp(`/comic/${projectId}`))
  await page.locator('.sf-stage-list .sf-step').nth(2).click()
  await expect(page.locator('.sf-stage-list .sf-step').nth(2)).toHaveClass(/on/)

  await page.getByRole('link', { name: '项目' }).click()
  await expect(page).toHaveURL(/\/projects$/)
  const projectCard = page.locator('.sf-project-card').filter({ hasText: projectName })
  await expect(projectCard).toContainText('继续制作')
  await projectCard.click()
  await expect(page).toHaveURL(new RegExp(`/comic/${projectId}`))
  await expect(page.locator('.sf-stage-list .sf-step').nth(2)).toHaveClass(/on/)

  await page.getByRole('tab', { name: '画布', exact: true }).click()
  await expect(page).toHaveURL(new RegExp(`/projects/${projectId}/canvas`))
  await page.getByRole('button', { name: '返回项目' }).click()
  await projectCard.click()
  await expect(page).toHaveURL(new RegExp(`/projects/${projectId}/canvas`))

  await page.request.delete(`/api/v1/projects/${projectId}`, {
    headers: { Authorization: `Bearer ${token}` },
  })
})

test('workspace voice count follows the current project assets', async ({ page }) => {
  await enterDemoWorkspace(page)
  await page.getByRole('button', { name: '新建项目' }).first().click()
  await page.getByPlaceholder('例：雨夜镇魂').fill(`配音统计验收 ${Date.now()}`)
  await page.getByRole('button', { name: '创建画布' }).click()
  await expect(page).toHaveURL(/\/projects\/.+\/canvas/)
  const projectId = page.url().match(/\/projects\/([^/]+)\/canvas/)?.[1] || ''
  expect(projectId).not.toBe('')
  const token = await page.evaluate(() => localStorage.getItem('sf_token') || '')
  const headers = { Authorization: `Bearer ${token}` }

  await page.goto(`/comic/${projectId}`)
  await expect(page.locator('.sf-comic')).toBeVisible()
  await page.locator('.sf-stage-list .sf-step').nth(1).click()
  await expect(page.locator('.sf-stage-list .sf-step').nth(1)).toHaveClass(/on/)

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
  await expect(page.locator('.sf-stage-list .sf-step').nth(1)).toHaveClass(/on/)
  await expect(page.locator('.sf-footerbar')).toContainText('配音 1/1')

  await page.request.delete(`/api/v1/projects/${projectId}`, { headers })
})

test('workspace scrolls when the pointer is over the right-side blank area', async ({ page }) => {
  await enterDemoWorkspace(page)
  const projects = await page.evaluate(async () => {
    const token = localStorage.getItem('sf_token') || ''
    const response = await fetch('/api/v1/projects?limit=100', {
      headers: { Authorization: `Bearer ${token}` },
    })
    return ((await response.json()) as {
      items: Array<{ id: string; comic_card?: { episode_count?: number } }>
    }).items
  })
  const project = projects.find((item) => (item.comic_card?.episode_count || 0) > 0)
  if (!project) test.skip(true, 'requires a seeded project with scripts')

  await page.goto(`/comic/${project!.id}`)
  await expect(page.locator('.sf-comic')).toBeVisible()
  await page.locator('.sf-stage-list .sf-step').first().click()
  await expect(page.locator('.sf-stage-list .sf-step').first()).toHaveClass(/on/)
  const scroller = page.locator('.sf-scroll')
  await expect
    .poll(() => scroller.evaluate((element) => element.scrollHeight > element.clientHeight))
    .toBe(true)

  const viewport = page.viewportSize()!
  await page.mouse.move(viewport.width - 20, Math.floor(viewport.height / 2))
  await page.mouse.wheel(0, 520)
  await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBeGreaterThan(0)
})

test.describe('mobile workspace scrolling', () => {
  test.use({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  })

  test('touch scrolling reaches the bottom of the shot workspace', async ({ page }) => {
    await enterDemoWorkspace(page)
    const projects = await page.evaluate(async () => {
      const token = localStorage.getItem('sf_token') || ''
      const response = await fetch('/api/v1/projects?limit=100', {
        headers: { Authorization: `Bearer ${token}` },
      })
      return ((await response.json()) as {
        items: Array<{
          id: string
          comic_card?: { episode_count?: number; fragment_ready?: number }
        }>
      }).items
    })
    const project =
      projects.find(
        (item) =>
          (item.comic_card?.episode_count || 0) > 0 &&
          (item.comic_card?.fragment_ready || 0) > 0,
      ) || projects.find((item) => (item.comic_card?.episode_count || 0) > 0)
    if (!project) test.skip(true, 'requires a seeded project with scripts')

    await page.goto(`/comic/${project!.id}`)
    await expect(page.locator('.sf-comic')).toBeVisible()
    await page.locator('.sf-stage-list .sf-step').nth(2).click()
    const episodeCards = page.locator('.sf-ep-card')
    await expect(episodeCards.first()).toBeVisible()
    const readyEpisode = episodeCards
      .filter({ hasText: /[1-9]\d*\/\d+ 片段/ })
      .first()
    await (await readyEpisode.count() ? readyEpisode : episodeCards.first()).click()
    await expect(page.locator('.sf-manual-body')).toBeVisible()

    const footer = page.locator('.sf-footerbar')
    expect((await footer.boundingBox())!.y).toBeGreaterThan(844)
    await expect(footer).toHaveCSS('position', 'static')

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

    for (let attempt = 0; attempt < 4; attempt += 1) await swipeUp(380)
    await expect
      .poll(async () => (await footer.boundingBox())?.y || Number.POSITIVE_INFINITY)
      .toBeLessThan(844)
  })
})

test('task progress refreshes do not restart an existing video', async ({ page }) => {
  await enterDemoWorkspace(page)
  const project = await page.evaluate(async () => {
    const token = localStorage.getItem('sf_token') || ''
    const response = await fetch('/api/v1/projects?limit=100', {
      headers: { Authorization: `Bearer ${token}` },
    })
    const data = (await response.json()) as {
      items: Array<{
        id: string
        comic_card?: { fragment_ready?: number; episode_count?: number }
      }>
    }
    return data.items.find(
      (item) =>
        (item.comic_card?.fragment_ready || 0) > 0 &&
        (item.comic_card?.episode_count || 0) > 0,
    )
  })
  if (!project) test.skip(true, 'requires a seeded project with rendered clips')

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

  await page.goto(`/comic/${project!.id}`)
  await expect(page.locator('.sf-comic')).toBeVisible()
  await page.locator('.sf-stage-list .sf-step').nth(2).click()
  const readyEpisode = page
    .locator('.sf-ep-card')
    .filter({ hasText: /[1-9]\d*\/\d+ 片段/ })
    .first()
  await expect(readyEpisode).toBeVisible()
  await readyEpisode.click()

  const video = page.locator('.sf-player video[src]').first()
  await expect(video).toBeVisible()
  await expect
    .poll(() => video.evaluate((element) => element.readyState))
    .toBeGreaterThan(1)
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

  await page.locator('.sf-playbig').click()
  await expect(page.locator('.sf-task')).toContainText('刷新')
  const animatedTaskParts = await page.locator('.sf-task').first().evaluate((card) =>
    [...card.querySelectorAll('*')]
      .filter((element) => getComputedStyle(element).animationName !== 'none')
      .map((element) => element.className),
  )
  expect(animatedTaskParts).toEqual([])
  await page.waitForTimeout(3200)
  await expect(page.locator('.sf-task-pct')).not.toHaveText('10%')
  await expect
    .poll(() => video.evaluate((element) => element.paused))
    .toBe(false)
  expect(await video.evaluate((element) => element.currentTime)).toBeGreaterThan(1.5)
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
