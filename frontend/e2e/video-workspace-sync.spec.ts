import { expect, test, type Locator, type Page } from '@playwright/test'
import type { Clip } from '../src/lib/types'
import { silentTrack } from './silentTrack'

const payload = { project_id: 'film', episode_id: 'ep' }
const task = { id: 'job', domain: 'comic', task_type: 'generate_clip_prompt', status: 'running',
  payload: { ...payload, clip_ids: ['c', 'next'] }, result: { done_ids: [] as string[] } }
const clip = { id: 'c', index: 1, source_segment_ids: ['f'], prompt: '旧镜头', version: 1, render_version_count: 0,
  duration_sec: 4, shots: [] as Clip['shots'], referenced_asset_ids: [] }

async function workspace(page: Page, tasks: unknown[] = []) {
  await page.addInitScript(() => localStorage.setItem('sf_token', 'ui-test'))
  const episode = { id: 'ep', project_id: 'film', index: 1, title: '开场' }
  const fragment = { ...payload, id: 'f', index: 1, clip_index: 1, clip_id: 'c', duration_sec: 4 }
  const state = { tasks, clip, reads: 0 }
  await page.route('**/api/v1/**', route => {
    const path = new URL(route.request().url()).pathname
    if (path.endsWith('/fragments')) state.reads++
    const json = path.endsWith('/auth/me') ? { user: { id: 'tester', role: 'admin' } } :
      path.endsWith('/projects/film') ? { project: { id: 'film', title: '灯光', config: { stage: 'video' } } } :
      path.endsWith('/script') ? { episodes: [episode], characters: [] } :
      path.endsWith('/models/available') ? { models: [{ name: '视频模型', model_str: 'demo:video', provider_key: 'demo' }] } :
      path.endsWith('/tasks/active') ? { items: state.tasks } :
      path.endsWith('/fragments') ? { episode, items: [fragment], clips: [state.clip] } : { items: [], models: [] }
    return route.fulfill({ json })
  })
  return state
}

const poll = (page: Page) => page.evaluate(() => { document.dispatchEvent(new Event('visibilitychange')) })
const editor = (page: Page) => page.getByRole('textbox', { name: '视频提示词' })

const sheetWorkflow = '6b8d5cd7-5861-4e53-9235-b80fc232f892'
const codexImage = 'codex-local:codex-image'

async function assetModelPage(page: Page, imageModel: string, many = false) {
  await workspace(page)
  const images = [
    { name: 'Codex 文生图', model_str: codexImage, provider: '本机 Codex', provider_key: 'codex-local', available: true },
    { name: '示例图像', model_str: 'demo:image', provider: '示例服务', provider_key: 'demo', available: true, is_winner: true },
    ...Array.from({ length: many ? 14 : 0 }, (_, i) => ({
      name: '图像 ' + i, model_str: 'vendor' + i + ':image', provider: '出图服务 ' + i, provider_key: 'vendor' + i, available: true,
    })),
    ...Array.from({ length: many ? 24 : 0 }, (_, i) => ({
      name: '备选 ' + i, model_str: 'vendor0:image' + i, provider: '出图服务 0', provider_key: 'vendor0', available: true,
    })),
  ]
  const assets = ['林逸', '麻子脸'].map((name, i) => ({
    id: 'actor' + i, kind: 'character', name, prompt: '旅客', image_url: '/comic-styles/cinematic-realism.webp',
  }))
  const project = { id: 'film', title: '列车', config: { stage: 'assets', image_model: imageModel } }
  const requests: string[] = []
  await page.route('**/projects/film', async r => {
    if (r.request().method() === 'PATCH') Object.assign(project.config, r.request().postDataJSON().config)
    await r.fulfill({ json: { project } })
  })
  await page.route(/\/models\/available\?.*scene=image_generation/, r => r.fulfill({ json: { models: images } }))
  await page.route('**/comfy/workflows', r => r.fulfill({ json: { items: [
    { id: sheetWorkflow, output_type: 'image', name: '本地 Krea2', enabled: true },
  ] } }))
  await page.route('**/projects/film/assets', r => r.fulfill({ json: { items: assets } }))
  await page.route('**/projects/film/assets/*/generate*', r => {
    requests.push(r.request().url())
    return r.fulfill({ json: {} })
  })
  await page.goto('/comic/film?episode=ep')
  const panel = page.locator('.sh-side .sh-pill-model .mp-trigger')
  await expect(panel).toBeAttached({ timeout: 3500 })
  const open = async () => {
    await page.getByRole('button', { name: '项目设置' }).click()
    const dialog = page.getByRole('dialog', { name: '项目设置' })
    await dialog.locator('.sf-field').filter({ has: page.getByText('生图模型', { exact: true }) }).locator('.mp-trigger').click()
    return dialog
  }
  return { panel, open, requests, project }
}

test('project image selection drives regeneration even with a previously preferred local character sheet', async ({ page }) => {
  await page.setViewportSize({ width: 1408, height: 655 })
  await page.addInitScript(() => localStorage.setItem('shotfilm.characterSheet.film', 'on'))
  const { panel, open, requests, project } = await assetModelPage(page, 'demo:image')
  const settings = await open()
  await page.locator('[data-vendor="codex-local"]').click()
  await page.locator('.mp-layer.is-sub').getByText('Codex 文生图', { exact: true }).click()
  await expect.poll(() => project.config.image_model).toBe(codexImage)
  await settings.getByRole('button', { name: '完成' }).click()
  const card = page.locator('.sh-acard').filter({ hasText: '麻子脸' })
  await card.getByRole('button', { name: '重新生成' }).click()
  const confirm = page.locator('.sf-ask-tt')
  await expect(confirm).toContainText('Codex 文生图', { timeout: 2000 })
  await expect(confirm).not.toContainText('Krea2')
  await page.locator('.sf-ask-foot').getByRole('button', { name: '重新生成' }).click()
  await expect.poll(() => requests.length).toBe(1)
  expect(new URL(requests[0]).searchParams.get('model_str')).toBe(codexImage)
  await page.reload()
  await expect(panel).toContainText('Codex 文生图')
  await card.getByRole('button', { name: '重新生成' }).click()
  await expect(confirm).toContainText('Codex 文生图')
  await page.locator('.sf-ask-foot').getByText('取消').click()
  expect(requests).toHaveLength(1)
})

test('project model picker can scroll vendors and their lists without snapping back or scrolling settings', async ({ page }) => {
  await page.setViewportSize({ width: 1408, height: 655 })
  const { open } = await assetModelPage(page, codexImage, true)
  const settings = await open()
  const list = page.getByRole('menu', { name: '选择模型厂商' })
  const body = settings.locator('.sf-modal-body')
  await expect(list).toBeVisible()
  const y = await body.evaluate(el => el.scrollTop)
  const stayScrolled = async (el: Locator) => {
    await el.hover()
    await page.mouse.wheel(0, 2000)
    await expect.poll(() => el.evaluate(e => e.scrollHeight - e.clientHeight - e.scrollTop), { timeout: 1900 }).toBeLessThan(2)
    await el.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))))
    expect(await el.evaluate(e => e.scrollTop)).toBeGreaterThan(70)
  }
  await stayScrolled(list)
  await expect(list.locator('[data-vendor]').last()).toBeInViewport({ ratio: 0.9 })
  await list.locator('[data-vendor="vendor0"]').click()
  const options = page.getByRole('listbox', { name: '出图服务 0 的模型' })
  await stayScrolled(options)
  await expect(options.getByText('备选 23', { exact: true })).toBeInViewport({ ratio: 0.9 })
  expect(await body.evaluate(el => el.scrollTop)).toBe(y)
  await options.getByText('备选 23', { exact: true }).click()
  await expect(list).toBeHidden()
})

test('project image choice finishes saving before batch generation and one click on Done is enough', async ({ page }) => {
  const { panel, open } = await assetModelPage(page, 'demo:image')
  let release!: () => void
  const wait = new Promise<void>(resolve => { release = resolve })
  await page.route('**/projects/film', async r => {
    if (r.request().method() === 'PATCH') await wait
    return r.fallback()
  })
  const settings = await open()
  await page.locator('[data-vendor="codex-local"]').click()
  await page.locator('.mp-layer.is-sub').getByText('Codex 文生图', { exact: true }).click()
  try {
    await settings.getByRole('button', { name: '完成' }).click()
    await expect(settings.getByText(/正在保存生图模型/).first()).toBeVisible({ timeout: 1200 })
    await page.keyboard.press('Escape')
    await expect(settings).toBeVisible()
  } finally {
    release()
  }
  await expect(settings).toBeHidden()
  await expect(panel).toContainText('Codex 文生图')
  const batches: unknown[] = []
  await page.route('**/projects/film/assets/regenerate', r => {
    batches.push(r.request().postDataJSON())
    return r.fulfill({ json: {} })
  })
  await page.getByRole('button', { name: '全选', exact: true }).click()
  await page.getByRole('button', { name: '生成所选' }).click()
  await expect(page.locator('.sf-ask-tt')).toContainText('Codex 文生图')
  await page.locator('.sf-ask-foot').getByText('开始生成').click()
  await expect.poll(() => batches).toEqual([{ asset_ids: ['actor0', 'actor1'], model_str: codexImage }])
})

test('project image choice reports a failed save and restores the last model', async ({ page }) => {
  const { panel, open, project } = await assetModelPage(page, codexImage)
  await page.route('**/projects/film', r => r.request().method() === 'PATCH'
    ? r.fulfill({ status: 409, json: { detail: '保存冲突' } }) : r.fallback())
  const settings = await open()
  await page.locator('[data-vendor="demo"]').click()
  await page.locator('.mp-layer.is-sub').getByText('示例图像', { exact: true }).click()
  await expect(page.getByText(/这项设置没保存上/).first()).toBeVisible()
  await expect(settings.locator('.mp-trigger').filter({ hasText: 'Codex 文生图' })).toBeVisible()
  await settings.getByRole('button', { name: '完成' }).click()
  await expect(panel).toContainText('Codex 文生图')
  expect(project.config.image_model).toBe(codexImage)
})

test('project model picker leaves several rows reachable in a short landscape window', async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 320 })
  const { open } = await assetModelPage(page, codexImage, true)
  const settings = await open()
  const list = page.getByRole('menu', { name: '选择模型厂商' })
  await expect(list).toBeVisible()
  expect(await list.evaluate(el => el.clientHeight)).toBeGreaterThanOrEqual(120)
  await list.locator('[data-vendor="vendor0"]').click()
  const options = page.getByRole('listbox', { name: '出图服务 0 的模型' })
  await expect(options).toBeVisible()
  expect(await options.evaluate(el => el.clientHeight)).toBeGreaterThanOrEqual(120)
  await page.keyboard.press('ArrowUp')
  await expect(options.getByText('备选 23', { exact: true })).toBeInViewport()
  await page.keyboard.press('Escape')
  await expect(list).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(list).toBeHidden()
  await expect(settings).toBeVisible()
})

test('project image selection keeps a deliberate character-only workflow visible and reversible', async ({ page }) => {
  const { panel, project, requests } = await assetModelPage(page, codexImage)
  await panel.click()
  await page.locator('[data-vendor="__comfy"]').click()
  await page.locator('.mp-layer.is-sub').getByText('本地 Krea2', { exact: true }).click()
  await expect(panel).toContainText('本地 Krea2')
  await page.reload()
  await expect(panel).toContainText('本地 Krea2')
  expect(project.config.image_model).toBe(codexImage)
  const card = page.locator('.sh-acard').filter({ hasText: '麻子脸' })
  await card.getByRole('button', { name: '重新生成' }).click()
  await expect(page.locator('.sf-ask-tt')).toContainText('本地 Krea2')
  await page.locator('.sf-ask-foot').getByText('取消').click()
  await page.getByRole('button', { name: '项目设置' }).click()
  await page.getByRole('button', { name: '角色也用项目模型' }).click()
  await page.getByRole('dialog', { name: '项目设置' }).getByRole('button', { name: '完成' }).click()
  await expect(panel).toContainText('Codex 文生图')
  await page.reload()
  await expect(panel).toContainText('Codex 文生图')
  await card.getByRole('button', { name: '重新生成' }).click()
  await expect(page.locator('.sf-ask-tt')).toContainText('Codex 文生图')
  expect(requests).toHaveLength(0)
})

test('project image choice in the asset panel returns to the last saved value after a failed switch', async ({ page }) => {
  const { panel, project, requests } = await assetModelPage(page, 'demo:image')
  await panel.click()
  await page.locator('[data-vendor="codex-local"]').click()
  await page.locator('.mp-layer.is-sub').getByText('Codex 文生图', { exact: true }).click()
  await expect.poll(() => project.config.image_model).toBe(codexImage)
  await page.route('**/projects/film', r => r.request().method() === 'PATCH'
    ? r.fulfill({ status: 409, json: { detail: '保存冲突' } }) : r.fallback())
  await panel.click()
  await page.locator('[data-vendor="demo"]').click()
  await page.locator('.mp-layer.is-sub').getByText('示例图像', { exact: true }).click()
  await expect(panel).toContainText('Codex 文生图', { timeout: 2000 })
  await page.locator('.sh-acard').filter({ hasText: '麻子脸' }).getByRole('button', { name: '重新生成' }).click()
  await expect(page.locator('.sf-ask-tt')).toContainText('Codex 文生图')
  expect(requests).toHaveLength(0)
})

test('project image choice can follow the service default without pinning it to a workflow', async ({ page }) => {
  const { panel, requests, project } = await assetModelPage(page, '')
  await expect(panel).toContainText('示例图像', { timeout: 2500 })
  await page.locator('.sh-acard').filter({ hasText: '麻子脸' }).getByRole('button', { name: '重新生成' }).click()
  await expect(page.locator('.sf-ask-tt')).toContainText('默认 · 示例图像')
  await page.locator('.sf-ask-foot').getByText('重新生成').click()
  await expect.poll(() => requests.length).toBe(1)
  expect(new URL(requests[0]).searchParams.has('model_str')).toBe(false)
  expect(project.config.image_model).toBe('')
})

test('workspace assistant keeps the first click during a slow page load', async ({ page }) => {
  await workspace(page)
  let resume!: () => void
  const blocked = new Promise<void>(resolve => { resume = resolve })
  await page.route(/\/ComicWorkspace(?:-[\w-]+\.js|\.tsx)(?:\?.*)?$/, async route => {
    await blocked
    await route.continue()
  })
  await page.goto('/comic/film?episode=ep', { waitUntil: 'domcontentloaded' })
  const button = page.getByRole('button', { name: 'AI 助手', exact: true })
  try {
    await button.click()
    await expect(page.getByTitle(/更多操作（复制/)).toHaveCount(0)
  } finally {
    resume()
  }
  await expect(page.getByRole('textbox', { name: '给 AI 助手的消息' })).toBeVisible({ timeout: 5000 })
  await expect(button).toHaveAttribute('aria-pressed', 'true')
})

test('shot feedback preserves the complete note on validation or network failure and uses the right stage', async ({ page }) => {
  const state = await workspace(page)
  state.clip = { ...clip, shots: [{ visual_content: '车窗外下起雨。' }] }
  const submitted: unknown[] = []
  await page.route('**/projects/film/qa-candidates', route => {
    submitted.push(route.request().postDataJSON())
    return submitted.length === 1
      ? route.fulfill({ status: 500, json: { detail: '暂时无法记录' } })
      : route.fulfill({ json: { candidate: { status: 'pending' } } })
  })
  await page.goto('/comic/film?episode=ep')
  const more = page.getByTitle(/更多操作（复制/)
  await more.click()
  await page.getByRole('option', { name: '记录问题（分镜）' }).click()
  const modal = page.getByRole('dialog', { name: '记录问题' })
  const note = modal.getByRole('textbox', { name: '问题在哪里' })
  await note.fill('长'.repeat(201))
  await expect(modal).toContainText('超出 1 字')
  await expect(modal.getByRole('button', { name: '提交', exact: true })).toBeDisabled()
  const text = '内心独白时画面中的角色也跟着说话'
  await note.fill(text)
  await note.press('Control+Enter')
  await expect(modal.getByRole('alert')).toBeVisible()
  await expect(note).toHaveValue(text)
  await note.press('Control+Enter')
  await expect(modal).toBeHidden()
  const issue = { note: text, stage: 'shots', kind: 'issue' }
  expect(submitted).toEqual([issue, issue])
  await page.getByRole('button', { name: '完整提示词', exact: true }).click()
  await more.click()
  await page.getByRole('option', { name: '存为满意做法', exact: true }).click()
  await page.getByRole('textbox', { name: '好在哪里' }).fill('只给当前说话人特写')
  await page.getByRole('dialog', { name: '存为满意做法' }).getByRole('button', { name: '提交', exact: true }).click()
  await expect.poll(() => submitted[2]).toEqual({ note: '只给当前说话人特写', stage: 'clip', kind: 'good' })
})

test('Jianying export follows the flat status response, explains missing clips and can save again after cancel', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 })
  await workspace(page)
  await page.addInitScript(() => {
    let cancelled = false
    Object.defineProperty(window, 'showSaveFilePicker', { value: async () => {
      if (!cancelled) {
        cancelled = true
        throw new DOMException('cancel', 'AbortError')
      }
      return { createWritable: async () => ({ write: async () => {}, close: async () => {} }) }
    } })
  })
  let starts = 0, polls = 0, downloads = 0
  const job = { id: 'draft', title: '灯光 - 第1集', message: '正在打包…', percent: 85, done: false }
  await page.route('**/episodes/ep/jianying-export', r => {
    starts++
    return r.fulfill({ json: { job } })
  })
  await page.route('**/jianying-export/jobs/draft', r => r.fulfill({ json: ++polls === 1 ? job : {
    ...job, done: true, message: '已生成', filename: '灯光.zip', missing: [{ index: 2, reason: '未出片' }], stale: [1],
    clip_count: 1, duration_sec: 5.7,
  } }))
  await page.route('**/jianying-export/jobs/draft/file', r => {
    downloads++
    return r.fulfill({ body: 'ZIP', contentType: 'application/zip' })
  })
  await page.goto('/comic/film?episode=ep')
  await page.getByTitle('导出', { exact: true }).click()
  await page.getByRole('option', { name: /导出剪映草稿/ }).click()
  const dialog = page.getByRole('dialog', { name: '导出剪映草稿' })
  await expect(dialog.getByRole('progressbar')).toHaveAttribute('value', '85')
  await expect(dialog).toContainText('片段 02')
  await expect(dialog).toContainText('未出片')
  await expect(dialog).toContainText('片段 01 使用旧版成片')
  await expect(dialog.getByRole('status')).toContainText('1 个片段 · 5.7 秒')
  await expect(dialog).toContainText('不含视频文件')
  const save = dialog.getByRole('button', { name: '保存草稿' })
  await save.click()
  await expect(dialog).toContainText('已取消保存')
  expect(downloads).toBe(0)
  await save.click()
  await expect(dialog).toBeHidden()
  expect([starts, downloads]).toEqual([1, 1])
})

test('closing export stops polling, and failed exports keep their reason without downloading', async ({ page }) => {
  await workspace(page)
  let starts = 0, polls = 0
  await page.route('**/episodes/ep/jianying-export', r => r.fulfill({ json: { job: { id: String(++starts) } } }))
  await page.route('**/jianying-export/jobs/*', r => {
    polls++
    return r.fulfill({ json: starts === 1
      ? { id: '1', done: false, message: '正在收集片段…', percent: 10 }
      : { id: '2', done: true, error: '这一集没有可用的片段成片' } })
  })
  await page.goto('/comic/film?episode=ep')
  const open = async () => {
    await page.getByTitle('导出', { exact: true }).click()
    await page.getByRole('option', { name: /导出剪映草稿/ }).click()
  }
  await open()
  const dialog = page.getByRole('dialog', { name: '导出剪映草稿' })
  await expect(dialog).toContainText('正在收集片段')
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await open()
  await expect(dialog.getByRole('alert')).toContainText('这一集没有可用的片段成片')
  await expect(dialog.getByText('保存草稿')).toHaveCount(0)
  expect(polls).toBe(2)
})

test('long shot lists keep model controls in reach on a laptop and the player usable in landscape', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 })
  await workspace(page)
  const assets = Array.from({ length: 9 }, (_, i) => ({
    id: 'a' + i, kind: 'character', name: '乘客' + i, image_url: '/comic-styles/cinematic-realism.webp',
  }))
  const shots = assets.map(a => ({ visual_content: a.name + '起身。' }))
  await page.route('**/projects/film/assets', r => r.fulfill({ json: { items: assets } }))
  await page.route('**/episodes/ep/fragments', r => r.fulfill({ json: {
    episode: { id: 'ep', index: 1 }, items: [{ ...payload, id: 'f', index: 1, clip_id: 'c', clip_index: 1 }],
    clips: [{ ...clip, shots, referenced_asset_ids: assets.map(a => a.id) }],
  } }))
  await page.goto('/comic/film?episode=ep')
  await expect(page.locator('.sh-ref-grid .filled')).toHaveCount(9)
  const bar = page.locator('.sh-ed-bar')
  await expect(bar).toBeInViewport({ ratio: 0.99 })
  await page.locator('.sh-shot').last().scrollIntoViewIfNeeded()
  await expect(page.locator('.sh-ed-title')).toBeInViewport({ ratio: 0.99 })
  await expect(bar).toBeInViewport({ ratio: 0.99 })
  await page.setViewportSize({ width: 844, height: 390 })
  const player = page.locator('.sf-preview-column .sf-player').first()
  await expect.poll(async () => (await player.boundingBox())?.height ?? 0).toBeGreaterThan(150)
  await bar.scrollIntoViewIfNeeded()
  await expect(bar).toBeInViewport({ ratio: 0.99 })
  const generate = page.getByRole('button', { name: '生成视频', exact: true })
  await generate.scrollIntoViewIfNeeded()
  await expect(generate).toBeInViewport({ ratio: 0.99 })
})

test('shot cast remains reachable on small screens and saves before video submission', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await workspace(page)
  const names = ['站长', '一位穿浅色外套推着餐车的乘务员', '乘客', '学生', '检票员', '旅客', '司机']
  const assets = names.map((name, i) => ({ id: 'a' + i, kind: 'character', name,
    image_url: '/comic-styles/cinematic-realism.webp', status: 'ready', episode_indexes: [1] }))
  const episode = { id: 'ep', project_id: 'film', index: 1 }
  const frag = { ...payload, id: 'f', index: 1, clip_id: 'c', clip_index: 1, body: '站长回头。' }
  let finish!: () => void
  const delay = new Promise<void>(resolve => { finish = resolve })
  let renders = 0
  await page.route('**/projects/film/assets', r => r.fulfill({ json: { items: assets } }))
  await page.route('**/episodes/ep/fragments', r => r.fulfill({ json: {
    episode, items: [frag], clips: [{ ...clip, shots: [{ visual_content: frag.body, sound_environment: ['雨声'] }] }],
  } }))
  await page.route('**/episodes/ep/fragments/f', async r => {
    await delay
    return r.fulfill({ json: { fragment: { ...frag, ...r.request().postDataJSON() } } })
  })
  await page.route('**/episodes/ep/fragments/f/render', r => {
    renders++
    return r.fulfill({ json: { task: { ...task, task_type: 'render_fragment' } } })
  })
  await page.goto('/comic/film?episode=ep')
  const row = page.locator('.sh-shotchar-row')
  const trigger = row.getByRole('button', { name: /选角色/ })
  await trigger.click()
  const picker = row.getByRole('group', { name: '本镜角色参考' })
  const choice = picker.getByRole('button', { name: names[1] })
  await expect(choice).toBeInViewport({ ratio: 0.98 })
  expect(await picker.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
  await choice.press('Escape')
  await expect(trigger).toBeFocused()
  await trigger.click()
  await choice.click()
  const generate = page.getByRole('button', { name: '生成视频', exact: true })
  try {
    await expect(row.getByRole('status')).toContainText('保存中')
    await expect(generate).toBeDisabled()
  } finally {
    finish()
  }
  await expect(choice).toHaveAttribute('aria-pressed', 'true')
  await choice.press('Escape')
  await expect(row).toContainText(names[1])
  await expect(generate).toBeEnabled()
  await generate.click()
  await expect.poll(() => renders).toBe(1)
})

test('switching timeline clips keeps only the current English prompt reminders', async ({ page }) => {
  await workspace(page)
  const looks = [{ id: 'a', url: '/comic-styles/cinematic-realism.webp', label: '少年' },
    { id: 'b', url: '/comic-styles/3d-cartoon-animation.webp', label: '成年' }]
  const actor = { id: 'boy', name: '男孩', kind: 'character', image_url: looks[0].url, looks, episode_indexes: [1] }
  const items = [1, 2, 3].map(i => ({ ...payload, id: 'f' + i, index: i, clip_id: 'c' + i, clip_index: i, duration_sec: 4 }))
  const clips = items.map(f => ({ ...clip, id: f.clip_id, index: f.index, source_segment_ids: [f.id],
    referenced_asset_ids: [actor.id], shots: [{ visual_content: '站台' + f.index }] }))
  const tasks = clips.slice(0, 2).map(c => ({ ...task, id: 'job' + c.index, status: 'succeeded', task_type: 'render_fragment',
    result: { clip_id: c.id, h3_prompt_mode: 'official', h3_official_warnings: ['核对站台' + c.index] } }))
  await page.route('**/projects/film/assets', r => r.fulfill({ json: { items: [actor] } }))
  await page.route('**/episodes/ep/fragments', r => r.fulfill({ json: { episode: { id: 'ep', index: 1 }, items, clips } }))
  await page.route('**/tasks?project_id=film', r => r.fulfill({ json: { items: tasks } }))
  await page.goto('/comic/film?episode=ep')
  await expect(page.getByRole('group', { name: '按片段选角色形象' })).toBeVisible()
  const notes = page.locator('.sf-official-note')
  await notes.locator('summary').click()
  await expect(notes.locator('li')).toHaveText(['核对站台1'])
  await expect(notes.locator('li')).toBeVisible()
  for (const i of [2, 1, 2, 1, 3, 2]) {
    await page.locator('.sf-clip-slot[data-clip-id="c' + i + '"] .sf-clip').click()
    await expect(page.locator('.sh-tl-picked')).toHaveText('片段 0' + i)
    await expect(notes).toHaveCount(i === 3 ? 0 : 1, { timeout: 1500 })
    if (i !== 3) {
      await expect(notes.locator('li')).toHaveText(['核对站台' + i])
      await expect(notes.locator('li')).toBeHidden()
    }
  }
})

test('shot cast offers looks for pinned actors only and blocks generation until the selected range is saved', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 })
  await workspace(page)
  const name = '站台上推着小车的乘务员'
  const looks = [{ id: 'a', url: '/comic-styles/cinematic-realism.webp', label: '日常制服' },
    { id: 'b', url: '/comic-styles/3d-cartoon-animation.webp', label: '值夜班时的深蓝色制服与帽子' }]
  const actor = { id: 'driver', name, kind: 'character', image_url: looks[0].url, looks, episode_indexes: [1] }
  const ids = ['c', 'middle', 'last']
  const items = ids.map((id, i) => ({ ...payload, id: 'f' + i, index: i + 1, clip_id: id,
    clip_index: i + 1, character_asset_ids: i === 1 ? [] : [actor.id] }))
  const updates: unknown[] = []
  let finish!: () => void
  const delay = new Promise<void>(resolve => { finish = resolve })
  await page.route('**/projects/film/assets', r => r.fulfill({ json: { items: [actor] } }))
  await page.route('**/episodes/ep/fragments', r => r.fulfill({ json: {
    episode: { id: 'ep', index: 1 }, items,
    clips: ids.map((id, i) => ({ ...clip, id, index: i + 1, source_segment_ids: ['f' + i],
      asset_looks: updates.length && i !== 1 ? { driver: { look: 'b', url: looks[1].url } } : {} })),
  } }))
  await page.route('**/episodes/ep/clip-looks', async r => {
    updates.push(r.request().postDataJSON())
    await delay
    return r.fulfill({ json: { updated: [1, 3], changed: [1, 3] } })
  })
  await page.goto('/comic/film?episode=ep')
  const group = page.getByRole('group', { name: '按片段选角色形象' })
  const scope = group.getByRole('button', { name: name + '的形象应用范围' })
  const choose = group.getByRole('button', { name: name + '的片段形象' })
  await expect(choose).toBeVisible({ timeout: 4500 })
  await scope.click()
  const menu = page.getByRole('listbox', { name: name + '的形象应用范围' })
  await expect(menu.getByRole('option')).toHaveText(['只这一段', '到片段 03'])
  await expect(menu).toBeInViewport({ ratio: 0.98 })
  expect(await group.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
  await menu.getByRole('option', { name: '到片段 03' }).click()
  const generate = page.getByRole('button', { name: '生成视频', exact: true })
  try {
    await choose.click()
    await page.getByRole('option', { name: looks[1].label }).click()
    await expect.poll(() => updates).toEqual([{ asset_id: actor.id, look_id: 'b', clip_ids: ['c', 'last'] }])
    await expect(choose).toBeDisabled()
    await expect(generate).toBeDisabled()
  } finally { finish() }
  await expect(choose).toHaveText(looks[1].label)
  await expect(generate).toBeEnabled()
  await expect(group.locator('img')).toHaveAttribute('src', /3d-cartoon-animation/)
})

test('look preview reuses a saved costume across matching clips only and reports changes before saving', async ({ page }, testInfo) => {
  await workspace(page)
  const looks = [
    { id: 'night', label: '夜巡 · 深色外衣', url: '/comic-styles/hong-kong-cinema.webp' },
    { id: 'day', label: '日常 · 米色外套', url: '/comic-styles/cinematic-realism.webp' },
    { id: 'rain', label: '雨夜 · 防水长风衣', url: '/comic-styles/neon-cyber-cinema.webp' },
  ]
  const actor = { id: 'lin', kind: 'character', name: '林川', looks, image_url: looks[1].url,
    look_plans: [{ label: '白天', look_id: 'day', from_episode: 1, voice_key: 'young' },
      { label: '夜巡', look_id: 'night', from_episode: 2, voice_key: 'low' }], episode_indexes: [1] }
  const ids = ['c', 'other', 'later']
  const items = ids.map((id, i) => ({ ...payload, id: 'f' + i, index: i + 1, clip_id: id,
    clip_index: i + 1, character_asset_ids: i === 2 ? ['lin'] : [] }))
  const writes: unknown[] = []
  await page.route('**/voices', r => r.fulfill({ json: { items: [
    { key: 'young', name: '青年男声', sample_url: '/voice_samples/young.mp3' },
    { key: 'low', name: '沉稳男声', sample_url: '/voice_samples/low.mp3' },
  ] } }))
  await page.route('**/voice_samples/*', r => r.fulfill({ contentType: 'audio/wav', body: silentTrack(8) }))
  await page.route('**/projects/film/assets', r => r.fulfill({ json: { items: [actor] } }))
  await page.route('**/episodes/ep/fragments', r => r.fulfill({ json: {
    episode: { id: 'ep', index: 1 }, items,
    clips: ids.map((id, i) => ({ ...clip, id, index: i + 1, source_segment_ids: ['f' + i],
      prompt: i ? '走过街角。' : '林川在街边停下，回头看向路口。',
      referenced_asset_ids: i === 0 ? ['lin'] : [],
      video_url: i === 2 ? '/static/later.mp4' : '', video_status: i === 2 ? 'ready' : 'pending',
      asset_looks: !i || (i === 2 && writes.length) ? { lin: { look: 'night', url: looks[0].url } } : {},
    })),
  } }))
  await page.route('**/episodes/ep/clip-looks', r => {
    writes.push(r.request().postDataJSON())
    return r.fulfill({ json: { updated: [1, 3], changed: [3] } })
  })
  await page.goto('/comic/film?episode=ep')
  const group = page.getByRole('group', { name: '按片段选角色形象' })
  const range = group.getByLabel('林川的形象应用范围')
  const quick = group.getByLabel('林川的片段形象')
  await expect(quick).toHaveText(looks[0].label)
  const sizes = [[1366, 768], [375, 667], [320, 568], [414, 320], [480, 320], [568, 320]]
  for (const [width, height] of sizes) {
    await page.setViewportSize({ width, height })
    await group.scrollIntoViewIfNeeded()
    await page.screenshot({ path: testInfo.outputPath('row-' + width + '.png'), animations: 'disabled' })
    expect(await group.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
  }
  await page.setViewportSize({ width: 1366, height: 768 })
  await range.click()
  await page.getByRole('option', { name: '到片段 03' }).click()
  const open = group.getByRole('button', { name: '看图选形象 · 林川' })
  await expect(open).toBeVisible({ timeout: 1500 })
  await open.click()
  const dialog = page.getByRole('dialog', { name: /选择形象 · 林川/ })
  const use = dialog.getByRole('button', { name: '应用到 2 段' })
  const auto = dialog.getByRole('button', { name: /自动.*白天/ })
  const play = dialog.getByRole('button', { name: '试听声音：沉稳男声' })
  await expect(play).toBeVisible({ timeout: 1800 })
  const sample = page.waitForRequest('**/voice_samples/low.mp3')
  await play.click()
  await sample
  await expect(dialog.getByRole('button', { name: '暂停：沉稳男声' })).toBeVisible()
  await auto.click()
  await expect(dialog.getByRole('button', { name: '试听声音：青年男声' })).toBeVisible()
  await auto.press('ArrowDown')
  await expect(play).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(open).toBeFocused()
  expect(writes).toEqual([])
  await open.click()
  await expect(dialog.getByRole('button', { name: /夜巡 · 深色外衣/, pressed: true })).toBeVisible()
  await expect(dialog.getByRole('status')).toContainText('片段 01、03')
  await expect(dialog.getByRole('status')).toContainText('1 段已有成片需更新')
  await expect(dialog.getByRole('status')).toContainText('1 段换音色')
  for (const [width, height] of sizes) {
    await page.setViewportSize({ width, height })
    await page.screenshot({ path: testInfo.outputPath('look-' + width + '.png'), animations: 'disabled' })
    for (const control of [use, dialog.getByLabel('应用范围'), dialog.getByRole('button', { name: '放大参考图' })]) {
      await expect(control).toBeInViewport({ ratio: 0.98 })
    }
    expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
  }
  await dialog.getByRole('button', { name: '放大参考图' }).click()
  await expect(dialog.getByRole('button', { name: '还原参考图' })).toBeVisible()
  await use.click()
  await expect(dialog).toHaveCount(0)
  expect(writes).toEqual([{ asset_id: 'lin', look_id: 'night', clip_ids: ['c', 'later'] }])
  await expect(range).toHaveText('只这一段')
  await open.click()
  await dialog.getByLabel('应用范围').selectOption('later')
  await expect(use).toBeDisabled()
  await auto.click()
  await expect(use).toBeEnabled()
  await page.keyboard.press('Escape')
  expect(writes).toHaveLength(1)
})

test('dialogue timing hints leave room to edit and clear after shortening a saved draft', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 })
  const state = await workspace(page)
  const header = 'Scene：堂屋\nintegrated_multimodal_description:\n'
  const shots = [0, 3, 6, 9, 12].map((sec, i) =>
    `[Shot ${i + 1}] At 00:${String(sec).padStart(2, '0')}.000, @甲 is the ACTIVE SPEAKER: <d>[Chinese]${'好'.repeat(24)}</d>`)
  state.clip = { ...clip, duration_sec: 15, prompt: header + shots.join('\n') }
  await page.goto('/comic/film?episode=ep')
  const summary = page.getByText(/对白时间偏紧/)
  await summary.click()
  await expect(page.getByText(/镜头 3 共 3 秒，对白 24 字/)).toBeVisible()
  const input = editor(page)
  await expect(input).toBeInViewport()
  expect((await input.boundingBox())!.height).toBeGreaterThan(44)
  await input.fill(header + '[Shot 1] @甲 is the ACTIVE SPEAKER: <d>[Chinese]我去！</d>')
  await expect(summary).toHaveCount(0)
})

for (const width of [360, 740, 1024]) {
  test(`the ${width}px video workspace keeps the editor, episode picker and timeline usable`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 })
    await workspace(page)
    await page.goto('/comic/film?episode=ep')
    await expect(editor(page)).toHaveText(clip.prompt)
    await expect(editor(page)).toBeInViewport()
    await expect(page.locator('.sh-ws-ep button')).toBeInViewport()
    const controls = page.locator('.sh-ws-nav button:visible, .sh-tl-head button:visible')
    const clipped = await controls.evaluateAll(buttons => buttons.filter(button => {
      const rect = button.getBoundingClientRect()
      return rect.x < 0 || rect.right > window.innerWidth || buttons.some(other => {
        const r = other.getBoundingClientRect()
        return button !== other && rect.left < r.right && rect.right > r.left && rect.top < r.bottom && rect.bottom > r.top
      })
    }).map(button => button.textContent))
    expect(clipped).toEqual([])
    const generate = page.getByRole('button', { name: '生成视频', exact: true })
    await generate.click({ timeout: 3000 })
    await expect(page.getByRole('button', { name: '仍然生成' })).toBeInViewport()
  })
}

async function workspaceWithModels(page: Page) {
  await workspace(page)
  await page.route('**/projects/film', route => route.fulfill({ json: {
    project: { id: 'film', title: '灯光', config: { stage: 'video', video_model: 'demo:video' } },
  } }))
  await page.route('**/models/available?scene=video_generation', route => route.fulfill({ json: {
    models: [
      { name: '视频模型', model_str: 'demo:video', provider_key: 'demo' },
      { name: '另一路视频', model_str: 'next:new', provider_key: 'next' },
    ],
  } }))
  await page.goto('/comic/film?episode=ep')
  const trigger = page.locator('.sh-ed-model .mp-trigger')
  await expect(trigger).toContainText('视频模型')
  return trigger
}

test('compact picker keeps channels reachable when switching the current video model', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 })
  const trigger = await workspaceWithModels(page)
  await trigger.click()
  const channel = page.getByRole('menuitem', { name: /demo/ })
  await expect(channel).toBeVisible()
  await expect(page.getByRole('listbox', { name: /demo/ })).toBeHidden({ timeout: 1500 })
  await channel.click()
  await expect(page.getByRole('option', { name: /视频模型/ })).toBeInViewport()
  await page.getByRole('button', { name: '返回模型厂商' }).click()
  await page.getByRole('menuitem', { name: /next/ }).click()
  await page.getByRole('option', { name: /另一路视频/ }).click()
  await expect(trigger).toContainText('另一路视频')
})

test('a failed model save restores the original choice and stops a waiting video submission', async ({ page }) => {
  const trigger = await workspaceWithModels(page)
  let release!: () => void
  const hold = new Promise<void>(resolve => { release = resolve })
  const renders: string[] = []
  await page.route('**/projects/film', async route => {
    if (route.request().method() !== 'PATCH') return route.fallback()
    await hold
    return route.fulfill({ status: 503, json: { detail: '模型配置暂时无法保存' } })
  })
  await page.route('**/render', route => {
    renders.push(route.request().postDataJSON().model_str)
    return route.fulfill({ json: { task: { ...task, task_type: 'render_fragment' } } })
  })
  try {
    await trigger.click()
    await page.getByRole('menuitem', { name: /next/ }).click()
    await page.getByRole('option', { name: /另一路视频/ }).click()
    await expect(trigger).toContainText('另一路视频')
    await expect(page.getByText('正在保存模型…')).toBeVisible()
    const generate = page.getByRole('button', { name: '生成视频', exact: true })
    await generate.click()
    await page.getByRole('button', { name: '仍然生成' }).click()
    await expect(page.locator('.sf-player')).toContainText('模型保存后', { timeout: 1500 })
    expect(renders).toEqual([])
    release()
    await expect(trigger).toContainText('视频模型', { timeout: 2500 })
    await expect(generate).toBeEnabled()
    expect(renders).toEqual([])
    await generate.click()
    await page.getByRole('button', { name: '仍然生成' }).click()
    await expect.poll(() => renders).toEqual(['demo:video'])
  } finally {
    release()
  }
})

test('a prompt uses the newly saved video format and shows the accepted task before polling returns', async ({ page }) => {
  const trigger = await workspaceWithModels(page)
  const calls: string[] = []
  let releaseSave!: () => void
  let releasePoll!: () => void
  const save = new Promise<void>(resolve => { releaseSave = resolve })
  const list = new Promise<void>(resolve => { releasePoll = resolve })
  await page.route('**/projects/film', async route => {
    if (route.request().method() !== 'PATCH') return route.fallback()
    await save
    calls.push(route.request().postDataJSON().config.episode_video_models.ep)
    return route.fulfill({ json: {} })
  })
  await page.route('**/tasks/active*', async route => {
    await list
    return route.fulfill({ json: { items: [task] } })
  })
  await page.route('**/clips/prompts', route => {
    calls.push('prompt')
    return route.fulfill({ json: { task } })
  })
  try {
    await trigger.click()
    await page.getByRole('menuitem', { name: /next/ }).click()
    await page.getByRole('option', { name: /另一路视频/ }).click()
    await page.getByRole('button', { name: '重新生成提示词' }).click()
    await expect(page.getByRole('button', { name: '正在提交提示词…' })).toBeDisabled({ timeout: 1500 })
    expect(calls).toEqual([])
    releaseSave()
    await expect.poll(() => calls, { timeout: 3000 }).toEqual(['next:new', 'prompt'])
    await expect(page.locator('.sf-prompt-loading')).toBeVisible({ timeout: 2000 })
  } finally {
    releaseSave()
    releasePoll()
  }
})

test('rapid model changes keep the last saved selection after a later failure', async ({ page }) => {
  const trigger = await workspaceWithModels(page)
  const writes: string[] = []
  let release!: () => void
  const hold = new Promise<void>(resolve => { release = resolve })
  await page.route('**/projects/film', async route => {
    if (route.request().method() !== 'PATCH') return route.fallback()
    const model = route.request().postDataJSON().config.episode_video_models.ep
    writes.push(model)
    if (model === 'demo:video') return route.fulfill({ status: 503, json: { detail: '暂时无法保存' } })
    await hold
    return route.fulfill({ json: {} })
  })
  try {
    await trigger.click()
    await page.getByRole('menuitem', { name: /next/ }).click()
    await page.getByRole('option', { name: /另一路视频/ }).click()
    await trigger.click()
    await page.getByRole('menuitem', { name: /demo/ }).click()
    await page.getByRole('option', { name: /视频模型/ }).click()
    await expect(trigger).toContainText('视频模型')
    expect(writes).toEqual(['next:new'])
    release()
    await expect(page.getByText('正在保存模型…')).toBeHidden({ timeout: 2500 })
    await expect(trigger).toContainText('另一路视频')
    expect(writes).toEqual(['next:new', 'demo:video'])
  } finally {
    release()
  }
})

test('an unrendered clip with version counts needs no second clip list or video history', async ({ page }) => {
  await workspace(page)
  const extra: string[] = []
  page.on('request', req => {
    const path = new URL(req.url()).pathname
    if (/\/(clips|render-versions)$/.test(path)) extra.push(path)
  })
  await page.goto('/comic/film?episode=ep')
  await expect(editor(page)).toHaveText(clip.prompt)
  await expect(page.getByRole('button', { name: '生成视频', exact: true })).toBeEnabled()
  expect(extra).toEqual([])
})

async function withThreeClips(page: Page, withCurrent = true, staleIndex = 0, missingIndex = 0) {
  await workspace(page)
  const episode = { id: 'ep', project_id: 'film', index: 1, title: '开场' }
  const items = [1, 2, 3].map(i => ({ ...payload, id: 'f' + i, index: i, clip_index: i, clip_id: 'c' + i, duration_sec: 4 }))
  const clips = items.map(f => ({ ...clip, id: f.clip_id, index: f.index, source_segment_ids: [f.id],
    prompt_stale: f.index === staleIndex,
    video_url: withCurrent && f.index !== missingIndex ? '/static/' + f.clip_id + '.mp4' : null, render_version_count: 4 - f.index }))
  await page.route('**/episodes/ep/fragments', route => route.fulfill({ json: { episode, items, clips } }))
  await page.route('**/clips/*/render-versions', route => {
    const current = clips.find(c => route.request().url().includes('/' + c.id + '/'))!
    const versions = Array.from({ length: current.render_version_count - Number(withCurrent) }, (_, i) => ({
      id: current.id + '-v' + i, video_url: '/static/' + current.id + '-v' + i + '.mp4', prompt: '旧版' + i,
    }))
    return route.fulfill({ json: { items: [{ id: null, is_current: true, video_url: current.video_url }, ...versions] } })
  })
  return clips
}

test('picture check shows the model order and skipped reasons with an accessible preview, without generation', async ({ page }) => {
  await workspace(page)
  const items = [
    { id: 'coat', kind: 'character', name: '青禾', url: '/static/coat.png', look: '风衣', pinned: true },
    { id: 'train', kind: 'scene', name: '火车硬座车厢', url: '/static/train.png' },
  ]
  const skipped = [
    { id: 'old', kind: 'scene', name: '老屋', url: '/static/old.png', reason: '与本段分镜场景不符' },
    { id: 'ticket', kind: 'prop', name: '车票', url: '', reason: '缺图，请先补充素材' },
  ]
  const calls: string[] = []
  await page.route('**/clips/c/picture-check**', r => {
    calls.push(r.request().method())
    return r.fulfill({ json: { model: '本机多参考', numbered: true, frame: 'manual', frame_slot: true,
      capacity: 4, extras: 1, selected: items, skipped } })
  })
  await page.route('**/static/**', r => r.fulfill({ contentType: 'image/svg+xml',
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="600" height="300"><rect width="600" height="300" fill="#689"/></svg>' }))
  const posts: string[] = []
  page.on('request', r => { if (r.method() === 'POST' && r.url().endsWith('/render')) posts.push(r.url()) })
  await page.goto('/comic/film?episode=ep')
  const open = page.getByRole('button', { name: '核对图片与造型' })
  await expect(open).toBeVisible({ timeout: 4000 })
  expect(calls).toEqual([])
  await open.click()
  const dialog = page.getByRole('dialog', { name: /图片核对.*片段 01/ })
  await expect(dialog).toContainText('本机多参考')
  await expect(dialog).toContainText('手动首帧占用图 1')
  const actor = dialog.getByRole('button', { name: /图 2.*青禾/ })
  await expect(actor).toHaveAttribute('aria-pressed', 'true')
  await expect(dialog).toContainText('风衣')
  await expect(dialog).toContainText('分镜指定')
  await dialog.getByRole('button', { name: '放大参考图' }).click()
  await expect(dialog.getByRole('button', { name: '还原参考图' })).toBeVisible()
  await actor.press('ArrowDown')
  await expect(dialog.getByRole('button', { name: /图 3.*火车硬座车厢/ })).toBeFocused()
  await expect(dialog.getByRole('button', { name: '放大参考图' })).toBeVisible()
  await expect(dialog).toContainText('与本段分镜场景不符')
  await dialog.getByRole('button', { name: /车票.*缺图/ }).click()
  await expect(dialog.getByRole('button', { name: '去补素材' })).toBeVisible()
  for (const [width, height] of [[390, 844], [320, 568], [568, 320], [740, 360], [1280, 720]]) {
    await page.setViewportSize({ width, height })
    await expect(dialog).toBeInViewport({ ratio: 0.99 })
    await expect(dialog.getByRole('button', { name: '去补素材' })).toBeInViewport({ ratio: 0.96 })
    expect(await dialog.locator('.sh-pic-preview').evaluate(el => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1)
    expect(await dialog.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  }
  await page.keyboard.press('Escape')
  await expect(open).toBeFocused()
  expect(calls).toEqual(['GET'])
  expect(posts).toEqual([])
})

test('picture check recovers after a failed read and makes an empty plan actionable', async ({ page }) => {
  await workspace(page)
  let count = 0
  await page.route('**/clips/c/picture-check**', r => ++count === 1
    ? r.fulfill({ status: 503, json: { detail: '请稍后再试' } })
    : r.fulfill({ json: { model: '', selected: [], skipped: [], frame: '', extras: 0 } }))
  await page.goto('/comic/film?episode=ep')
  await page.getByRole('button', { name: '核对图片与造型' }).click({ timeout: 3600 })
  const dialog = page.getByRole('dialog', { name: /图片核对/ })
  await dialog.getByRole('button', { name: '重新核对' }).click()
  await expect(dialog).toContainText('本段还没有参考素材')
  await dialog.getByRole('button', { name: '返回编辑' }).click()
  await expect(dialog).not.toBeVisible()
  expect(count).toBe(2)
})

test('picture check explains a pending backend update without hiding a custom 404', async ({ page }) => {
  await workspace(page)
  let requests = 0
  await page.route('**/clips/c/picture-check**', r => r.fulfill({ status: 404,
    json: { detail: ++requests === 1 ? 'Not Found' : '所选视频工作流不可用，请重新选择。' } }))
  await page.goto('/comic/film?episode=ep')
  await page.getByRole('button', { name: '核对图片与造型' }).click()
  const dialog = page.getByRole('dialog', { name: /图片核对/ })
  await expect(dialog).toContainText('重启后端', { timeout: 2000 })
  await dialog.getByRole('button', { name: '重新核对' }).click()
  await expect(dialog).toContainText('所选视频工作流不可用')
  await expect(dialog).not.toContainText('重启后端')
})

async function withPartialReferences(page: Page) {
  await workspace(page)
  await page.route('**/projects/film/stage', route => route.fulfill({
    json: { project: { id: 'film', title: '灯光', config: { stage: route.request().postDataJSON().stage } } },
  }))
  const assets = [
    { id: 'scene', kind: 'scene', name: '站台', image_url: '/static/train.jpg', status: 'ready' },
    { id: 'actor', kind: 'character', name: '青禾', image_url: null, status: 'pending',
      looks: [{ id: 'coat', url: '/static/coat.png', label: '风衣', source: 'upload', at: 2 }] },
    { id: 'bag', kind: 'prop', name: '行李箱', image_url: null, status: 'pending' },
  ]
  await page.route('**/projects/film/assets', route => route.fulfill({ json: { items: assets } }))
  const items = [1, 2, 3].map(i => ({ ...payload, id: 'f' + i, index: i, clip_index: i, clip_id: 'c' + i,
    duration_sec: 4, character_asset_ids: i === 1 ? ['actor'] : [] }))
  const clips = items.map(f => ({ ...clip, id: f.clip_id, index: f.index, source_segment_ids: [f.id],
    asset_looks: f.index === 3 ? { actor: { look: 'coat', url: '/static/coat.png' } } : {},
    referenced_asset_ids: f.index === 3 ? ['actor'] : f.index === 2 ? ['scene', 'bag'] : ['scene'] }))
  await page.route('**/episodes/ep/fragments', route => route.fulfill({ json: { episode: { id: 'ep', index: 1 }, items, clips } }))
  const renders: string[] = []
  page.on('request', req => { if (req.url().endsWith('/render')) renders.push(req.url()) })
  await page.goto('/comic/film?episode=ep')
  await expect(editor(page)).toHaveText(clip.prompt)
  const toggle = page.locator('.sh-tl-toggle')
  if (await toggle.locator('input').isChecked()) await toggle.click()
  return { clips, renders, toggle, run: page.getByRole('button', { name: '生成视频', exact: true }), ask: page.locator('.sf-ask-mask') }
}

test('picture check traces one identity across gaps and can locate a pinned or changed look without another request', async ({ page }) => {
  const { renders } = await withPartialReferences(page)
  const calls: string[] = []
  await page.route('**/clips/c1/picture-check**', r => {
    calls.push(r.request().method())
    return r.fulfill({ json: { model: 'H3', numbered: true, capacity: 4, frame: '', frame_slot: false, extras: 0,
      selected: [{ id: 'scene', name: '站台', kind: 'scene', url: '/static/train.jpg' }],
      skipped: [{ id: 'actor', name: '青禾', kind: 'character', url: '', reason: '缺图，请先补充素材', pinned: true }] } })
  })
  await page.getByRole('button', { name: '核对图片与造型' }).click()
  const dialog = page.getByRole('dialog', { name: /图片核对/ })
  const trace = dialog.getByRole('button', { name: /本集引用.*2 段/ })
  await expect(trace).toBeVisible({ timeout: 2400 })
  await trace.click()
  const usages = dialog.getByRole('group', { name: '本集素材引用' })
  await expect(usages).toContainText('片段 02')
  await expect(usages).not.toContainText('片段 03')
  await dialog.getByRole('button', { name: /返回本段/ }).click()
  await dialog.getByRole('button', { name: /青禾.*缺图/ }).click()
  await trace.click()
  await expect(usages).not.toContainText('片段 02')
  await expect(usages).toContainText('片段 03')
  await usages.getByRole('button', { name: /片段 01/ }).focus()
  await page.keyboard.press('ArrowDown')
  await expect(usages.getByRole('button', { name: /片段 03.*风衣/ })).toBeFocused()
  const go = dialog.getByRole('button', { name: '定位片段 03' })
  for (const [width, height] of [[320, 568], [568, 320], [1280, 720]]) {
    await page.setViewportSize({ width, height })
    await expect(go).toBeInViewport({ ratio: 0.98 })
    expect(await dialog.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  }
  await go.click()
  await expect(dialog).toHaveCount(0)
  await expect(page.locator('.sh-tl-picked')).toHaveText('片段 03')
  expect(calls).toEqual(['GET'])
  expect(renders).toEqual([])
})

test('picture check opens a long episode at the current clip and keeps selection visible on keyboard and touch', async ({ page }) => {
  await workspace(page)
  const assets = [{ id: 'hero', kind: 'character', name: '小满', image_url: '/static/hero.jpg', status: 'ready' }]
  await page.route('**/projects/film/assets', route => route.fulfill({ json: { items: assets } }))
  const items = Array.from({ length: 40 }, (_, i) => ({
    ...payload, id: 'f' + i, index: i + 1, clip_index: i + 1, clip_id: 'c' + i, duration_sec: 4,
  }))
  const clips = items.map(f => ({ ...clip, id: f.clip_id, index: f.index, source_segment_ids: [f.id], referenced_asset_ids: ['hero'] }))
  await page.route('**/episodes/ep/fragments', r => r.fulfill({ json: { episode: { id: 'ep', index: 1 }, items, clips } }))
  await page.route('**/clips/c34/picture-check**', r => r.fulfill({ json: { model: 'H3', selected: [
    { id: 'hero', kind: 'character', name: '小满', url: '/static/hero.jpg' }], skipped: [] } }))
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/comic/film?episode=ep&clip=c34')
  await page.getByRole('button', { name: '核对图片与造型' }).click()
  await page.getByRole('button', { name: /本集引用.*40 段/ }).click()
  const uses = page.getByRole('group', { name: '本集素材引用' })
  const here = uses.getByRole('button', { name: /片段 35/ })
  await expect(here).toBeInViewport({ ratio: 0.97, timeout: 2000 })
  await here.focus()
  await page.keyboard.press('End')
  await expect(uses.getByRole('button', { name: /片段 40/ })).toBeFocused()
  await page.keyboard.press('Home')
  await expect(uses.getByRole('button', { name: /片段 01/ })).toBeFocused()
  await page.getByRole('button', { name: /返回本段/ }).click()
  await page.getByRole('button', { name: /本集引用.*40 段/ }).click()
  await expect(here).toBeInViewport({ ratio: 0.97 })
})

test('clip finder searches long episodes by displayed number, dialogue or role and stages a filtered selection on phones', async ({ page }) => {
  await workspace(page)
  const items = Array.from({ length: 38 }, (_, i) => ({
    ...payload, id: 'f' + i, index: i + 1, clip_index: i * 3 + 7, duration_sec: 4,
    body: i === 36 ? '列车员：请带好随身物品。' : '镜头缓慢推进。',
    character_asset_ids: i === 36 ? ['actor'] : [],
  }))
  const clips = items.map((f, i) => ({
    ...clip, id: 'c' + i, index: f.clip_index, source_segment_ids: [f.id], title: '候车室',
    prompt: i === 2 ? '' : i === 35 ? 'AzURE suitcase' : '车站', prompt_stale: i === 6,
    video_url: i < 2 ? '/static/old.mp4' : null,
    video_status: i === 0 ? 'ready' : i === 1 ? 'stale' : [33, 36].includes(i) ? 'failed' : 'pending',
  }))
  const episode = { id: 'ep', project_id: 'film', index: 1, title: '等车' }
  await page.route('**/episodes/ep/fragments', r => r.fulfill({ json: { episode, items, clips } }))
  await page.route('**/projects/film/assets', r => r.fulfill({ json: { items: [
    { id: 'actor', kind: 'character', name: '林逸', aliases: ['小林'], image_url: '/static/person.jpg', status: 'ready' },
  ] } }))
  const posts: string[] = []
  page.on('request', r => { if (r.method() === 'POST') posts.push(r.url()) })
  await page.setViewportSize({ width: 320, height: 568 })
  await page.goto('/comic/film?episode=ep&clip=c0')
  const open = page.getByRole('button', { name: /查找片段/ })
  const dialog = page.getByRole('dialog', { name: /查找片段/ })
  const search = dialog.getByRole('searchbox')
  await open.click()
  await expect(dialog.getByRole('button', { name: /已出片 1$/ })).toBeVisible()
  await expect(dialog.getByRole('button', { name: /待写稿 2$/ })).toBeVisible()
  for (const [needle, number] of [['小林', '37'], ['随身物品', '37'], ['azure', '36'], ['第 37 段', '37']]) {
    await search.fill(needle)
    await expect(dialog.getByRole('button', { name: /定位片段/ })).toHaveCount(1)
    await expect(dialog.getByRole('button', { name: '定位片段 ' + number })).toBeVisible()
  }
  await search.press('Enter')
  await expect(page).toHaveURL(/clip=c36/)
  await expect(page.locator('[data-clip-id="c36"] .sf-clip')).toBeInViewport({ ratio: 0.98 })
  await open.click()
  await dialog.getByRole('button', { name: /失败 2$/ }).click()
  await expect(dialog.getByRole('button', { name: /定位片段/ })).toHaveCount(2)
  await dialog.getByRole('checkbox', { name: '全选结果' }).check()
  await expect(dialog.getByRole('button', { name: '应用选择（2）' })).toBeInViewport()
  expect(await dialog.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await dialog.getByRole('button', { name: '应用选择（2）' }).click()
  await expect(page.locator('.sf-clip.picked')).toHaveCount(2)
  await expect(page.locator('[data-clip-id="c33"] .sf-clip')).toHaveClass(/picked/)
  await open.click()
  await search.fill('没有这句话')
  await expect(dialog.getByText('没有匹配的片段')).toBeVisible()
  await dialog.getByRole('button', { name: '清空选择' }).click()
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(page.locator('.sf-clip.picked')).toHaveCount(2)
  await open.click()
  await dialog.getByRole('button', { name: '清空选择' }).click()
  await dialog.getByRole('button', { name: /待写稿 2$/ }).click()
  await dialog.getByRole('checkbox', { name: '全选结果' }).check()
  await dialog.getByRole('button', { name: '应用选择（2）' }).click()
  await expect(page).toHaveURL(/clip=c2/)
  await expect(page.locator('[data-clip-id="c2"] .sf-clip')).toBeInViewport({ ratio: 0.98 })
  await page.setViewportSize({ width: 568, height: 320 })
  await open.click()
  await search.fill('候车室')
  await search.press('ArrowDown')
  await expect(dialog.getByRole('button', { name: '定位片段 01' })).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect(dialog.getByRole('button', { name: '定位片段 02' })).toBeInViewport({ ratio: 0.96 })
  await page.keyboard.press('Enter')
  await expect(page).toHaveURL(/clip=c1/)
  await expect(page.locator('.sf-clip.picked')).toHaveCount(0)
  expect(posts.filter(url => /\/(render|prompts|auto)$/.test(url))).toEqual([])
})

test('episode checks locate affected clips and assets without submitting or flagging alternate looks', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 })
  const { renders } = await withPartialReferences(page)
  const open = page.getByRole('button', { name: '出片检查 · 2 段' })
  await open.click()
  const dialog = page.getByRole('dialog', { name: /出片检查/ })
  await expect(dialog).toContainText('缺少「青禾」参考图')
  await expect(dialog).toContainText('缺少「行李箱」参考图')
  await expect(dialog).not.toContainText('片段 03')
  await dialog.getByRole('button', { name: /片段 02/ }).click()
  await expect(page.locator('.sh-tl-picked')).toHaveText('片段 02')
  await open.click()
  await dialog.getByRole('button', { name: '查看素材 青禾' }).click()
  await expect(page.locator('.sh-side-name')).toContainText('青禾')
  await expect(page).toHaveURL(/[?&]asset=actor/)
  await expect(page).not.toHaveURL(/[?&](?:step|clip|episode)=/)
  await page.getByRole('button', { name: /^(?:3 )?分镜脚本$/ }).click()
  await expect(page.locator('.sh-tl-picked')).toHaveText('片段 02')
  await expect(page).toHaveURL(/[?&]clip=c2/)
  await expect(page).not.toHaveURL(/[?&](?:step|asset)=/)
  await page.reload()
  await expect(page.locator('.sh-tl-picked')).toHaveText('片段 02')
  expect(renders).toEqual([])
})

test('episode checks group repeated assets and select only missing and stale drafts without starting work', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 })
  await workspace(page)
  const items = [1, 2, 3, 4].map(i => ({ ...payload, id: 'f' + i, index: i, clip_index: i, clip_id: 'c' + i,
    speech_over: i === 2, speech_seconds: 7, duration_sec: 4 }))
  const clips = items.map(f => ({ ...clip, id: f.clip_id, index: f.index, source_segment_ids: [f.id],
    referenced_asset_ids: ['scene'], prompt: f.index === 4 ? '' : '正文', prompt_stale: f.index === 1 }))
  await page.route('**/episodes/ep/fragments', r => r.fulfill({ json: { episode: { id: 'ep', index: 1 }, items, clips } }))
  await page.route('**/projects/film/assets', r => r.fulfill({ json: { items: [
    { id: 'scene', kind: 'scene', name: '江边渡口', status: 'pending' },
  ] } }))
  const starts: string[] = []
  page.on('request', req => { if (req.method() === 'POST' && /\/(render|prompts|auto|generate)/.test(req.url())) starts.push(req.url()) })
  await page.goto('/comic/film?episode=ep')
  const open = page.getByRole('button', { name: '出片检查 · 4 段' })
  await open.click()
  const box = page.getByRole('dialog', { name: /出片检查/ })
  const images = box.getByRole('button', { name: /参考图 1 项/ })
  // 弹窗从 0.96 放大到 1。以入场结束时的位置为基准，单独验证切换内容是否挤动页签。
  await box.evaluate(el => Promise.all(el.getAnimations().map(animation => animation.finished)))
  const top = (await images.boundingBox())!.y
  await images.click()
  await expect(box.getByRole('button', { name: '查看素材 江边渡口' })).toHaveCount(1)
  await expect(box.getByRole('button', { name: /定位片段/ })).toHaveCount(4)
  await expect(box.getByRole('button', { name: '定位片段 04' })).toBeInViewport()
  await box.getByRole('button', { name: /台词时长 1 段/ }).click()
  await expect(box).toContainText('预计需 7.0 秒')
  await expect(box).not.toContainText('江边渡口')
  expect(Math.abs((await images.boundingBox())!.y - top)).toBeLessThan(2)
  await box.getByRole('button', { name: /提示词 2 段/ }).click()
  await box.getByRole('button', { name: '在时间轴选中这 2 段' }).click()
  await expect(page.locator('.sf-clip.picked')).toHaveCount(2)
  for (const id of ['c1', 'c4']) await expect(page.locator('[data-clip-id="' + id + '"] .sf-clip')).toHaveClass(/picked/)
  expect(starts).toEqual([])
})

test('episode checks and the submission dialog agree on the actual H3 speech timing and chosen scope', async ({ page }) => {
  const clips = await withThreeClips(page, false)
  const prompt = 'integrated_multimodal_description:\n[Shot 1] ACTIVE SPEAKER: <d>[Chinese]' + '雨'.repeat(24) + '</d>'
  clips[1].prompt = prompt
  await page.goto('/comic/film?episode=ep')
  const open = page.getByRole('button', { name: '出片检查 · 3 段' })
  await open.click()
  const box = page.getByRole('dialog', { name: /出片检查/ })
  await box.getByRole('button', { name: /台词时长 1 段/ }).click()
  await expect(box).toContainText('对白 24 字')
  await page.keyboard.press('Escape')
  const toggle = page.locator('.sh-tl-toggle')
  if (!await toggle.locator('input').isChecked()) await toggle.click()
  await page.getByRole('button', { name: '生成视频', exact: true }).click()
  const ask = page.locator('.sf-ask')
  await expect(ask).toContainText('片段 02 · 镜头 1 共 4 秒，对白 24 字')
  await ask.getByRole('radio', { name: '只出所选 1 段' }).check()
  await expect(ask).not.toContainText('对白 24 字')
  await page.keyboard.press('Escape')
})

test('stale image warning opens the asset, and only visible old images are replaced after confirmation', async ({ page }) => {
  const state = await workspace(page)
  state.clip = { ...clip, referenced_asset_ids: ['pier'] }
  const assets = [
    { id: 'pier', kind: 'scene', name: '渡口', status: 'ready', image_url: '/static/pier.jpg', style_stale: true },
    { id: 'house', kind: 'scene', name: '茶楼', status: 'pending', image_url: '/static/house.jpg' },
    { id: 'tree', kind: 'scene', name: '渡口旁', status: 'ready', image_url: '/static/tree.jpg' },
    { id: 'hat', kind: 'prop', name: '斗笠', status: 'pending' },
  ]
  const submitted: string[][] = []
  await page.route('**/projects/film/assets', r => r.fulfill({ json: { items: assets } }))
  await page.route('**/projects/film/script', r => r.fulfill({ json: {
    summary: { logline: '渡口' }, episodes: [{ id: 'ep', project_id: 'film', index: 1 }], characters: [],
  } }))
  await page.route('**/projects/film/stage', r => r.fulfill({ json: {
    project: { id: 'film', title: '灯光', config: { stage: r.request().postDataJSON().stage } },
  } }))
  await page.route('**/projects/film/assets/regenerate', r => {
    submitted.push(r.request().postDataJSON().asset_ids)
    return r.fulfill({ json: { task: { id: 'regen' } } })
  })
  await page.goto('/comic/film?episode=ep')
  await page.getByRole('button', { name: '生成视频', exact: true }).click()
  await expect(page.locator('.sf-ask-mask')).toContainText('「渡口」参考图与项目风格不一致')
  await page.getByRole('button', { name: '先检查素材' }).click()
  await expect(page.locator('.sh-side-name')).toContainText('渡口')
  await page.getByRole('button', { name: /2 张素材图待更新/ }).click()
  await expect(page.locator('[data-asset-id]')).toHaveCount(2)
  await page.getByRole('searchbox', { name: '按素材名称或别名搜索' }).fill('渡口')
  const update = page.getByRole('button', { name: '更新图片（1）' })
  await update.click()
  await expect(page.locator('.sf-ask-mask')).toContainText('渡口')
  await page.keyboard.press('Escape')
  expect(submitted).toEqual([])
  await update.click()
  await page.getByRole('button', { name: '开始生成', exact: true }).click()
  await expect.poll(() => submitted).toEqual([['pier']])
})

test('missing pictures warn before spending on a pinned role and go straight to the right asset', async ({ page }) => {
  const { run, ask, renders } = await withPartialReferences(page)
  await run.click()
  await expect(ask).toContainText('青禾', { timeout: 2400 })
  await expect(ask).not.toContainText('行李箱')
  await page.keyboard.press('Escape')
  await expect(run).toBeEnabled()
  await run.click()
  await ask.getByRole('button', { name: '先去补素材' }).click()
  await expect(page.locator('[data-asset-id="actor"][aria-pressed=true]').first()).toBeInViewport()
  expect(renders).toEqual([])
})

test('missing pictures match the actual chain scope and submit once only after confirmation', async ({ page }) => {
  const { run, ask, toggle, renders } = await withPartialReferences(page)
  await page.locator('[data-clip-id="c3"] .sf-clip').click({ modifiers: ['Control'] })
  await run.click()
  await expect(ask).toContainText('青禾', { timeout: 2400 })
  await expect(ask).not.toContainText('行李箱')
  await page.keyboard.press('Escape')
  await toggle.click()
  await run.click()
  await expect(ask).toContainText('片段 02 缺少「行李箱」参考图')
  await expect(ask).toContainText('片段 01 缺少「青禾」参考图')
  await expect(ask).not.toContainText('03 缺少')
  expect(renders).toEqual([])
  await ask.getByRole('button', { name: '重新生成', exact: true }).click()
  await expect.poll(() => renders.length).toBe(1)
})

test('one-off scope excludes the unselected middle shot, its warnings and costs without changing the timeline default', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 })
  const { run, ask, toggle, renders } = await withPartialReferences(page)
  await toggle.click()
  await page.locator('[data-clip-id="c3"] .sf-clip').click({ modifiers: ['Control'] })
  await run.click()
  await expect(ask).toContainText('行李箱')
  const only = ask.getByRole('radio', { name: '只出所选 2 段' })
  await expect(ask.getByRole('radio', { name: '连续生成 3 段' })).toBeFocused()
  expect(await ask.locator('.sf-ask-top').evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0)
  await page.keyboard.press('Enter')
  await expect(ask).toBeVisible()
  await ask.getByRole('button', { name: '关闭确认框' }).click()
  await expect(ask).toHaveCount(0)
  expect(renders).toEqual([])
  await run.click()
  await only.check({ timeout: 2400 })
  await expect(ask).not.toContainText('行李箱')
  await expect(ask).toContainText('青禾')
  await expect(ask).not.toContainText('中间的片段')
  await expect(ask.getByRole('button', { name: '仅生成 2 段' })).toBeInViewport({ ratio: 1 })
  await ask.getByRole('radio', { name: '连续生成 3 段' }).check()
  await expect(ask).toContainText('行李箱')
  await only.check()
  expect(renders).toEqual([])
  const submitted = page.waitForRequest('**/episodes/ep/render')
  await ask.getByRole('button', { name: '仅生成 2 段' }).click()
  expect((await submitted).postDataJSON()).toMatchObject({ fragment_ids: ['f1', 'f3'], follow_chain: false })
  await expect(toggle.locator('input')).toBeChecked()
  expect(renders).toHaveLength(1)
})

test('one-off scope can stop at the current clip and removes issues that only apply to following shots', async ({ page }) => {
  const { run, ask, toggle, renders } = await withPartialReferences(page)
  await toggle.click()
  await run.click()
  await ask.getByRole('radio', { name: '只出所选 1 段' }).check({ timeout: 2400 })
  await expect(ask).not.toContainText('行李箱')
  await page.keyboard.press('Escape')
  await expect(ask).toHaveCount(0)
  await run.click()
  await expect(ask.getByRole('radio', { name: '连续生成 3 段' })).toBeChecked()
  await ask.getByRole('radio', { name: '只出所选 1 段' }).check()
  expect(renders).toEqual([])
  const submitted = page.waitForRequest('**/fragments/f1/render')
  await ask.getByRole('button', { name: '仅生成 1 段' }).click()
  expect((await submitted).postDataJSON()).toMatchObject({ follow_chain: false })
  await expect(toggle.locator('input')).toBeChecked()
})

test('video batch shows the newly saved references even when saving on blur', async ({ page }) => {
  const { clips, renders, run, ask } = await withPartialReferences(page)
  await page.locator('[data-clip-id="c3"] .sf-clip').click({ modifiers: ['Control'] })
  let release!: () => void
  const hold = new Promise<void>(resolve => { release = resolve })
  await page.route('**/projects/film/clips/*', async route => {
    if (route.request().method() !== 'PATCH') return route.fallback()
    const clip = clips.find(c => route.request().url().endsWith('/' + c.id))!
    await hold
    await route.fulfill({ json: { clip: { ...clip, prompt: route.request().postDataJSON().prompt,
      version: clip.version + 1, referenced_asset_ids: [...clip.referenced_asset_ids, 'bag'] } } })
  })
  try {
    await editor(page).fill('青禾提着行李箱，望向远处')
    await run.click()
    await expect(ask).toHaveCount(0)
  } finally {
    release()
  }
  await expect(ask).toContainText('缺少「行李箱」参考图')
  await page.keyboard.press('Escape')
  expect(renders).toEqual([])
})

test('a clip with complete pictures from a selected look still submits in one click', async ({ page }) => {
  const { run, ask, renders } = await withPartialReferences(page)
  await page.locator('[data-clip-id="c3"] .sf-clip').click()
  await run.click()
  await expect.poll(() => renders.length).toBe(1)
  await expect(ask).toHaveCount(0)
})

test('continuous generation confirms the order and submits a single chain from the chosen clip', async ({ page }) => {
  await withThreeClips(page, false)
  await page.goto('/comic/film?episode=ep&clip=c2')
  const toggle = page.locator('.sh-tl-toggle')
  if (!await toggle.locator('input').isChecked()) await toggle.click()
  await expect(page.locator('.sh-tl-picked')).toHaveText('片段 02')
  await page.getByRole('button', { name: '生成视频', exact: true }).click()
  await expect(page.getByText(/按编号逐段出片，失败就停/)).toBeVisible()
  await expect(page.locator('.sf-player')).toContainText('等待确认')
  await expect(page.locator('.sh-tl-btn.primary')).toHaveText('待确认')
  const submitted = page.waitForRequest('**/episodes/ep/fragments/f2/render')
  await page.getByRole('button', { name: '出 2 段', exact: true }).click()
  expect((await submitted).postDataJSON()).toMatchObject({ follow_chain: true })
})

test('dismissing a reference warning stays on the clip while the explicit asset action opens assets', async ({ page }) => {
  await withThreeClips(page, false)
  const assets = [{ id: 'scene', kind: 'scene', name: '待补的站台', image_url: null, status: 'pending' }]
  await page.route('**/projects/film/assets', r => r.fulfill({ json: { items: assets } }))
  const changes: string[] = []
  await page.route('**/projects/film/stage', route => {
    changes.push(route.request().postDataJSON().stage)
    return route.fulfill({ json: { project: { id: 'film', title: '灯光', config: { stage: 'assets' } } } })
  })
  await page.goto('/comic/film?episode=ep&clip=c1')
  const generate = page.getByRole('button', { name: '生成视频', exact: true })
  const assetsButton = page.getByRole('button', { name: '先去补素材' })
  await generate.click()
  await expect(assetsButton).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(generate).toBeEnabled({ timeout: 2000 })
  await expect(page.locator('.sh-tl-picked')).toHaveText('片段 01')
  expect(changes).toEqual([])
  await generate.click()
  await page.locator('.sf-ask-mask').click({ position: { x: 6, y: 6 } })
  await expect(generate).toBeEnabled()
  expect(changes).toEqual([])
  await generate.click()
  await assetsButton.click()
  await expect(page.locator('.sh-tl-picked')).toHaveCount(0)
  await expect.poll(() => changes).toEqual(['assets'])
})

test('continuous preview waits for a rewrite instead of counting old drafts or jumping a selected gap', async ({ page }) => {
  await withThreeClips(page, false)
  const writer = { ...task, payload: { ...payload, clip_ids: ['c2'] } }
  await page.route('**/tasks/active**', r => r.fulfill({ json: { items: [writer] } }))
  const posts: string[] = []
  page.on('request', r => { if (r.method() === 'POST' && r.url().endsWith('/render')) posts.push(r.url()) })
  await page.goto('/comic/film?episode=ep&clip=c1')
  const generate = page.getByRole('button', { name: '生成视频', exact: true })
  await generate.click()
  await expect(page.getByText(/片段 02 正在写提示词.*不会使用旧稿/)).toBeVisible({ timeout: 3000 })
  await expect(page.getByRole('button', { name: '出 3 段' })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await page.locator('[data-clip-id="c3"] .sf-clip').click({ modifiers: ['Control'] })
  await expect(generate).toBeDisabled()
  await expect(generate).toHaveAttribute('title', /片段 02 正在写提示词/)
  await page.locator('.sh-tl-toggle').click()
  await expect(generate).toBeEnabled()
  expect(posts).toEqual([])
})

test('continuous preview blocks a queued gap but allows the two independent clips', async ({ page }) => {
  await withThreeClips(page, false)
  const queued = { ...task, id: 'gap', task_type: 'render_fragment', status: 'pending',
    payload: { ...payload, fragment_ids: ['f2'], follow_chain: false } }
  await page.route('**/tasks/active**', r => r.fulfill({ json: { items: [queued] } }))
  await page.goto('/comic/film?episode=ep&clip=c1')
  await page.locator('[data-clip-id="c3"] .sf-clip').click({ modifiers: ['Control'] })
  const generate = page.getByRole('button', { name: '生成视频', exact: true })
  await expect(generate).toBeDisabled({ timeout: 2600 })
  await expect(generate).toHaveAttribute('title', /片段 02 正在出片或排队/)
  await page.locator('.sh-tl-toggle').click()
  await expect(generate).toBeEnabled()
})

test('waiting for a rewrite can be stopped without canceling the writer or another video', async ({ page }) => {
  await withThreeClips(page, false)
  const writer = { ...task, payload: { ...payload, clip_ids: ['c2'] } }
  const waiting = { ...task, id: 'batch', task_type: 'render_fragment', status: 'pending',
    payload: { ...payload, fragment_ids: ['f1'], follow_chain: true },
    result: { render_children: { c1: 'done' }, render_scope_ids: ['f1'], chain_wait_index: 2 } }
  const other = { ...task, id: 'other', task_type: 'render_fragment',
    payload: { ...payload, fragment_ids: ['f3'], follow_chain: false }, result: { clip_id: 'c3' } }
  const cancels: string[] = []
  await page.route('**/tasks/active**', r => r.fulfill({ json: { items: [writer, other, ...(cancels.length ? [] : [waiting])] } }))
  await page.route('**/tasks/*/cancel', r => {
    cancels.push(new URL(r.request().url()).pathname)
    return r.fulfill({ json: { task: { ...waiting, status: 'canceled' } } })
  })
  await page.goto('/comic/film?episode=ep&clip=c2')
  const card = page.locator('[data-clip-id="c2"] .sf-clip')
  await expect(card).toContainText('等提示词', { timeout: 3000 })
  await expect(page.locator('.sf-player')).toContainText('写好后自动出片')
  await page.getByRole('button', { name: /停止等待/ }).click()
  await expect(page.getByText(/写提示词的任务会继续/)).toBeVisible()
  await page.getByRole('button', { name: '停止等待', exact: true }).click()
  await expect(card).not.toContainText('等提示词')
  await expect(page.locator('[data-clip-id="c3"] .sf-clip')).toHaveAttribute('aria-label', /生成中/)
  await expect(page.locator('.sf-player')).toContainText('正在写提示词')
  expect(cancels).toEqual(['/api/v1/tasks/batch/cancel'])
})

test('a stopped chain in notifications and task history opens the exact clip without submitting anything', async ({ page }) => {
  await withThreeClips(page, false)
  const reason = '片段 03 提示词已过期，请更新后从这一段继续'
  const ended = { ...task, task_type: 'render_fragment', status: 'succeeded',
    payload: { ...payload, fragment_ids: ['f1'], follow_chain: true },
    result: { render_children: { c1: 'a', c2: 'b' }, chain_next_clip_id: 'c3', chain_stop: reason, ready: 2, shots: 2 },
    created_at: new Date().toISOString(), finished_at: new Date().toISOString() }
  const posts: string[] = []
  page.on('request', r => { if (r.method() === 'POST' && /\/(render|retry)$/.test(r.url())) posts.push(r.url()) })
  await page.route('**/api/v1/tasks?**', r => r.fulfill({ json: { items: [ended], total: 1 } }))
  await page.goto('/comic/film?episode=ep&clip=c1')
  await expect(page.locator('.sh-tl-picked')).toHaveText('片段 01')
  await page.locator('.tb-bell').click()
  const panel = page.getByRole('dialog', { name: '任务中心' })
  await panel.getByRole('tab', { name: /已完成/ }).click()
  await expect(panel).toContainText(reason, { timeout: 3000 })
  await panel.getByRole('button', { name: '定位' }).click()
  await expect(page.locator('.sh-tl-picked')).toHaveText('片段 03')
  await page.goto('/tasks?status=succeeded')
  const row = page.locator('.tk-row').filter({ hasText: reason })
  await expect(row).toContainText('连续生成已停止')
  await row.getByRole('button', { name: '定位' }).click()
  await expect(page.locator('.sh-tl-picked')).toHaveText('片段 03')
  expect(posts).toEqual([])
})

test('stale prompts stop automatic expansion and remain an explicit choice', async ({ page }) => {
  await withThreeClips(page, false, 2)
  await page.goto('/comic/film?episode=ep&clip=c1')
  const toggle = page.locator('.sh-tl-toggle')
  if (!await toggle.locator('input').isChecked()) await toggle.click()
  const generate = page.getByRole('button', { name: '生成视频', exact: true })
  const stale = page.getByRole('button', { name: /1 个片段提示词已过期/ })
  await expect(stale).toBeVisible()
  await generate.click()
  await expect(page.getByText(/连续生成会在片段 02 前停止/)).toBeVisible()
  await expect(page.getByRole('button', { name: '出 3 段' })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await page.locator('[data-clip-id="c3"] .sf-clip').click({ modifiers: ['Control'] })
  await expect(generate).toBeDisabled()
  await expect(generate).toHaveAttribute('title', /片段 02 提示词已过期/)
  await stale.click()
  await expect(page.locator('.sh-tl-picked')).toHaveText('片段 02')
  await toggle.click()
  await generate.click()
  await expect(page.getByText(/分镜已调整，旧稿可能与当前画面或台词不符/)).toBeVisible()
  const submitted = page.waitForRequest('**/episodes/ep/fragments/f2/render')
  await page.getByRole('button', { name: '仍用旧稿生成' }).click()
  expect((await submitted).postDataJSON()).toMatchObject({ follow_chain: false })
})

test('one-off scope warns when a same-scene gap will expire and the next selected shot must start independently', async ({ page }) => {
  const clips = await withThreeClips(page)
  Object.assign(clips[1], { video_status: 'ready' })
  await page.route('**/episodes/ep/junctions', r => {
    const base = { invalidated_by_previous: true, conflicts: [], notes: [], status: 'green', strategy: {}, invalidation: {} }
    return r.fulfill({ json: { items: {
      c2: { ...base, clip_id: 'c2', previous_clip_id: 'c1', kind: 'cut', follows_previous: false },
      c3: { ...base, clip_id: 'c3', previous_clip_id: 'c2', kind: 'continuous', follows_previous: true },
    } } })
  })
  await page.goto('/comic/film?episode=ep')
  await expect(page.locator('.sf-junction')).toHaveCount(2)
  const toggle = page.locator('.sh-tl-toggle')
  if (!await toggle.locator('input').isChecked()) await toggle.click()
  await page.locator('[data-clip-id="c3"] .sf-clip').click({ modifiers: ['Control'] })
  await page.getByRole('button', { name: '生成视频', exact: true }).click()
  const ask = page.locator('.sf-ask-mask')
  await expect(ask).not.toContainText('独立起步')
  await ask.getByRole('radio', { name: '只出所选 2 段' }).check()
  await expect(ask).toContainText(/片段 02 与前段有衔接关系.*可能过期/)
  await expect(ask).toContainText('片段 03 将独立起步')
  await page.keyboard.press('Escape')
})

test('disabling continuous generation respects a non-adjacent selection', async ({ page }) => {
  await withThreeClips(page)
  await page.goto('/comic/film?episode=ep')
  await expect(editor(page)).toHaveText(clip.prompt)
  const toggle = page.locator('.sh-tl-toggle')
  if (await toggle.locator('input').isChecked()) await toggle.click()
  await page.locator('[data-clip-id="c3"] .sf-clip').click({ modifiers: ['Control'] })
  await page.getByRole('button', { name: '生成视频', exact: true }).click()
  await expect(page.locator('.sh-tl-btn.primary')).toHaveText('待确认')
  await expect(page.getByText('重新生成所选的 2 个片段？')).toBeVisible({ timeout: 2500 })
  await expect(page.getByText(/中间的片段.*会一起出/)).toHaveCount(0, { timeout: 1000 })
  const submitted = page.waitForRequest('**/episodes/ep/render')
  await page.getByRole('button', { name: '重新生成', exact: true }).click()
  expect((await submitted).postDataJSON()).toMatchObject({ fragment_ids: ['f1', 'f3'], follow_chain: false })
})

test('episode line rehearsal loops the selected voice with its partners, keeps gaps and never changes the current clip', async ({ page }) => {
  await workspace(page)
  const items = [1, 2, 3].flatMap(i => [1, 3].map((duration_sec, j) => ({
    ...payload, id: 'f' + i + j, index: (i - 1) * 2 + j + 1, clip_index: i, clip_id: 'c' + i, duration_sec,
  })))
  const clips = [1, 2, 3].map(index => ({ ...clip, index, id: 'c' + index, video_status: index === 3 ? 'stale' : 'ready',
    source_segment_ids: ['f' + index + '0', 'f' + index + '1'], video_url: index === 2 ? null : '/static/review-' + index + '.mp4',
    shots: [{ start_sec: 15, end_sec: 16 }, { start_sec: 16, end_sec: 19 }] }))
  const episode = { id: 'ep', index: 1, title: '开场' }
  await page.route('**/episodes/ep/fragments', r => r.fulfill({ json: { episode, items, clips } }))
  const reviews = clips.map(({ index, id }) => ({ index, id, voices: [{ speaker: '阿青', asset_id: 'qing', aliases: ['小青'] }], items: [
    { index: 0, label: '镜头 1', lines: [{ speaker: '列车广播', kind: 'broadcast', text: '本站到了。' }] },
    { index: 1, label: '镜头 2', lines: [{ speaker: index === 3 ? '小青' : '阿青', kind: 'inner', text: '第' + index + '次见他。' },
      { speaker: '李明', kind: 'dialogue', text: '找谁呢？' }] },
  ] }))
  await page.route('**/clips/c1/voice-check*', r => r.fulfill({ json: reviews[0] }))
  await page.route('**/episodes/ep/voice-check*', r => r.fulfill({ json: { model: '本机', clips: reviews } }))
  const writes: string[] = []
  page.on('request', r => { if (r.method() !== 'GET' && r.url().includes('/projects/')) writes.push(r.url()) })
  await page.route('**/review-*.mp4', r => r.fulfill({ contentType: 'audio/wav', headers: { 'Accept-Ranges': 'bytes' }, body: silentTrack(4) }))
  await page.goto('/comic/film?episode=ep')
  await page.getByRole('button', { name: '核对台词与音色' }).click()
  const box = page.getByRole('dialog', { name: /台词与音色/ })
  await box.getByRole('button', { name: '本集核对' }).click()
  const filter = box.getByLabel('筛选说话人')
  await filter.selectOption('qing')
  const start = box.getByRole('button', { name: '逐镜对词 · 2 镜' })
  await start.click({ timeout: 3200 })
  const player = box.getByLabel('对词视频')
  await expect(player).toHaveJSProperty('paused', false)
  await expect.poll(() => player.evaluate(v => (v as HTMLVideoElement).currentTime)).toBeGreaterThanOrEqual(1)
  await expect(box.getByText('心声 · 闭口')).toBeVisible()
  await expect(box.getByText('找谁呢？')).toBeVisible()
  await expect(box.getByText('本站到了。')).toHaveCount(0)
  await expect(box.getByText(/1 镜暂无成片或时间/)).toBeVisible()
  await box.getByRole('button', { name: '半速对词' }).click()
  await expect(player).toHaveJSProperty('playbackRate', 0.5)
  await box.getByRole('button', { name: '下一镜' }).click()
  await expect(player).toHaveAttribute('src', /review-3.mp4/)
  await expect(player).toHaveJSProperty('paused', false)
  await expect(player).toHaveJSProperty('playbackRate', 0.5)
  await expect(box.getByText(/成片已过期/)).toBeVisible()
  await expect(box.getByText('第3次见他。')).toBeVisible()
  await expect(box.getByRole('button', { name: '下一镜' })).toBeDisabled()
  await player.evaluate(v => { (v as HTMLVideoElement).src = 'data:video/mp4,broken' })
  await expect(box.getByRole('alert')).toContainText('暂时无法复看')
  await box.getByRole('button', { name: '重试' }).click()
  await expect(player).toHaveJSProperty('paused', false)
  await expect(player).toHaveJSProperty('playbackRate', 0.5)
  await page.setViewportSize({ width: 568, height: 320 })
  await expect(box.getByRole('button', { name: '上一镜' })).toBeInViewport({ ratio: 0.95 })
  await expect(box.getByText('第3次见他。')).toBeInViewport({ ratio: 0.95 })
  await page.setViewportSize({ width: 375, height: 740 })
  await expect.poll(() => box.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThan(3)
  await box.getByRole('button', { name: '返回台词本' }).click()
  await expect(player).toHaveCount(0)
  await expect(filter).toHaveValue('qing')
  await expect(start).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(box).toHaveCount(0)
  expect(page.url()).not.toContain('clip=c3')
  expect(writes).toEqual([])
})

test('episode voice review groups aliases, warns about shared voices and long turns and jumps without generating', async ({ page }) => {
  await withThreeClips(page, false)
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: async (text: string) => { sessionStorage.setItem('qa-voice-book', text) } },
    })
  })
  const writes: string[] = []
  page.on('request', r => { if (r.method() !== 'GET' && r.url().includes('/projects/')) writes.push(r.url()) })
  const clipOne = { id: 'c1', index: 1, error: '',
    voices: [{ speaker: '小周', asset_id: 'zhou', source: 'character', voice_key: 'young' }],
    items: [{ index: 0, label: '镜头 1', duration: 3, speech_seconds: 1.8,
      lines: [{ speaker: '小周', kind: 'dialogue', text: '出发吧。' }] }],
  }
  const clipTwo = { id: 'c2', index: 2, error: '',
    voices: [{ speaker: '周哥', asset_id: 'zhou', source: 'character', voice_key: 'young' },
      { speaker: '小吴', asset_id: 'wu', source: 'automatic', voice_key: 'young' }],
    items: [{ index: 0, label: '镜头 2', duration: 2, speech_seconds: 3.8,
      lines: [{ speaker: '周哥', kind: 'dialogue', text: '还没好吗？' }, { speaker: '小吴', kind: 'inner', text: '我不敢去。' }] },
      { index: 1, label: '镜头 3', duration: 3, speech_seconds: 1.5,
        lines: [{ speaker: '列车广播', kind: 'broadcast', text: '请往里走。' }] }],
  }
  const clipThree = { id: 'c3', index: 3, error: '', voices: [], items: [] }
  await page.route('**/clips/c1/voice-check*', r => r.fulfill({ json: { model: 'H3', note: '', ...clipOne } }))
  let unavailable = true
  let reads = 0
  await page.route('**/episodes/ep/voice-check*', r => {
    reads++
    return unavailable ? r.fulfill({ status: 422, json: { detail: '暂时不能读取本集' } })
      : r.fulfill({ json: { model: 'H3', note: '', clips: [clipOne, clipTwo, clipThree] } })
  })
  await page.goto('/comic/film?episode=ep')
  await page.getByRole('button', { name: '核对台词与音色' }).click()
  const box = page.getByRole('dialog', { name: /台词与音色/ })
  await expect(box.getByText('出发吧。')).toBeVisible()
  expect(reads).toBe(0)
  await box.getByRole('button', { name: '本集核对' }).click()
  await expect(box.getByRole('alert')).toContainText('暂时不能读取本集')
  const firstReads = reads
  unavailable = false
  await box.getByRole('button', { name: '重试' }).click()
  await expect(box.getByText(/镜头 2.*超出.*1.8 秒/)).toBeVisible()
  await expect(box.getByText(/共用.*音色/)).toHaveCount(2)
  await expect(box.getByText(/使用了 2 种音色/)).toHaveCount(0)
  await box.getByRole('button', { name: '只看提醒 2' }).click()
  await expect(box.getByRole('button', { name: '定位片段 03' })).toHaveCount(0)
  await box.getByRole('button', { name: '复制本集台词本' }).click()
  const copied = await page.evaluate(() => sessionStorage.getItem('qa-voice-book') || '')
  expect(copied).toMatch(/片段 01[\s\S]*小周（对白 · 开口）出发吧。[\s\S]*片段 02[\s\S]*小吴（心声 · 闭口）我不敢去。/)
  expect(copied).not.toMatch(/共用|超出/)
  const speaker = box.getByRole('combobox', { name: '筛选说话人' })
  await speaker.selectOption('zhou')
  await expect(box.getByText('出发吧。', { exact: false })).toBeVisible()
  await expect(box.getByText('还没好吗？', { exact: false })).toBeVisible()
  await expect(box.getByText('我不敢去。', { exact: false })).toHaveCount(0)
  await expect(box.getByRole('button', { name: '定位片段 03' })).toHaveCount(0)
  await box.getByRole('button', { name: '复制角色台词' }).click()
  const part = await page.evaluate(() => sessionStorage.getItem('qa-voice-book') || '')
  expect(part).toMatch(/小周（对白 · 开口）出发吧。[\s\S]*周哥（对白 · 开口）还没好吗？/)
  expect(part).not.toContain('小吴')
  await speaker.selectOption({ label: '列车广播' })
  await expect(box.getByText(/共用.*音色|台词预计超出/)).toHaveCount(0)
  await expect(box.getByRole('button', { name: '只看提醒 0' })).toBeDisabled()
  await expect(box.getByText('请往里走。')).toBeVisible()
  await speaker.selectOption('')
  await box.getByText('展开台词', { exact: false }).last().click()
  await expect(box.getByText('我不敢去。', { exact: false })).toBeVisible()
  await box.getByRole('button', { name: '定位片段 02' }).click()
  await expect(box).toBeHidden()
  await expect(page.locator('.sh-tl-picked')).toHaveText('片段 02')
  expect(reads).toBe(firstReads + 1)
  expect(writes).toEqual([])
})

test('voice review checks each turn on demand, stops samples and replays the actual shot', async ({ page }) => {
  await withThreeClips(page)
  await page.route('**/projects/film/voices', r => r.fulfill({ json: { items: [
    { key: 'young', name: '清亮少年', sample_url: '/static/young.wav' },
  ] } }))
  await page.route(/\/(?:preview\/video\/c\d+\.mp4|static\/young\.wav)$/, r =>
    r.fulfill({ contentType: 'audio/wav', headers: { 'Accept-Ranges': 'bytes' }, body: silentTrack(4) }))
  const requests: string[] = []
  page.on('request', r => { if (r.method() !== 'GET' && r.url().includes('/projects/')) requests.push(r.url()) })
  let reads = 0
  await page.route('**/clips/c1/voice-check*', r => {
    reads++
    return r.fulfill({ json: { model: '本地 H3', note: '', error: '',
      voices: [
        { speaker: '小林', aliases: ['小林子'], source: 'character', voice_key: 'young' },
        { speaker: '旁白', source: 'narrator', voice_key: 'narrator' },
      ],
      items: [{ index: 0, label: '镜头 4', duration: 4, speech_seconds: 5.7, lines: [
        { speaker: '林一', kind: 'inner', text: '怎么会是他？' },
        { speaker: '小林', kind: 'dialogue', text: '你记得我吗？' },
        { speaker: '列车广播', kind: 'broadcast', text: '列车即将到站。' },
      ] }, { index: 1, label: '镜头 5', duration: 2, speech_seconds: 2.1, lines: [
        { speaker: '小林子', kind: 'dialogue', text: '我当然记得。' },
      ] }] } })
  })
  await page.goto('/comic/film?episode=ep')
  const open = page.getByRole('button', { name: '核对台词与音色' })
  await expect(open).toBeVisible()
  expect(reads).toBe(0)
  await open.click()
  const panel = page.getByRole('dialog', { name: /台词与音色/ })
  await expect(panel.getByText(/心声.*闭口/)).toBeVisible()
  await expect(panel.getByText(/对白.*开口/)).toHaveCount(2)
  await expect(panel.getByText(/广播.*闭口/)).toBeVisible()
  await expect(panel.getByText(/超出 1.7 秒/)).toBeVisible()
  await expect(panel.getByText(/超出 0.1 秒/)).toHaveCount(0)
  await expect(panel.getByText('无专属音色')).toHaveCount(1)
  await expect(panel.locator('.sh-voice-line').filter({ hasText: '小林子' }).locator('.sh-voice-slot')).toHaveText('1')
  const sample = panel.getByRole('button', { name: /试听声音.*清亮少年/ })
  await sample.click()
  await expect(panel.getByRole('button', { name: /暂停.*清亮少年/ })).toBeVisible()
  await panel.getByRole('button', { name: '复看镜头 4' }).click()
  await expect(panel).toBeHidden()
  await expect(page.getByRole('button', { name: '退出复看' })).toBeVisible()
  await page.getByRole('button', { name: '退出复看' }).click()
  await expect(open).toBeFocused()
  await open.click()
  await expect(sample).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(panel).toBeHidden()
  expect(requests).toEqual([])
})

async function expectReviewFits(modal: Locator, sizes: number[][]) {
  for (const [width, height] of sizes) {
    await modal.page().setViewportSize({ width, height })
    await expect.poll(() => modal.evaluate(el => {
      const body = el.querySelector('.sf-modal-body')!
      return Math.max(body.scrollWidth - body.clientWidth, body.scrollHeight - body.clientHeight)
    }), { message: 'review at ' + width }).toBeLessThan(3)
  }
}

test('review follows planned shot boundaries and attaches only the marked shot’s speaking rules', async ({ page }) => {
  await workspace(page)
  const items = [1, 2, 1].map((duration_sec, i) => ({ ...payload, id: 'f' + i, index: i + 1, clip_index: 1, clip_id: 'c', duration_sec }))
  const clips = [{ ...clip, source_segment_ids: items.map(i => i.id), shots: [
    { start_sec: 15, end_sec: 16 }, { start_sec: 16, end_sec: 18 }, { start_sec: 18, end_sec: 19 },
  ], video_url: '/static/shot-review.mp4', render_version_count: 1 }]
  await page.route('**/episodes/ep/fragments', r => r.fulfill({ json: { episode: { id: 'ep', index: 1 }, items, clips } }))
  await page.route(/\/preview\/video\/shot-review.*\.mp4$/, r => r.fulfill({
    contentType: 'audio/wav', headers: { 'Accept-Ranges': 'bytes' }, body: silentTrack(4),
  }))
  let reads = 0
  await page.route(/\/clips\/c\/voice-check/, r => {
    reads++
    return r.fulfill({ json: { voices: [], items: [
      { index: 1, label: '镜头 8', lines: [
        { speaker: '林一', kind: 'inner', text: '怎么又是他？' },
        { speaker: '列车广播', kind: 'broadcast', text: '列车即将到站。' },
      ] },
      { index: 2, label: '镜头 9', lines: [{ speaker: '小林', kind: 'dialogue', text: '你还好吗？' }] },
    ] } })
  })
  await page.goto('/comic/film?episode=ep')
  const main = page.locator('.sf-preview-column .sf-vlayer.on')
  await expect(main).toHaveJSProperty('duration', 4)
  expect(reads).toBe(0)
  await page.getByRole('button', { name: '审片标记' }).click()
  const modal = page.getByRole('dialog', { name: /审片标记/ })
  const guide = modal.getByRole('region', { name: '分镜对照' })
  await expect(guide).toContainText('未标注台词', { timeout: 3000 })
  const initialReads = reads
  await expectReviewFits(modal, [[320, 568], [390, 844], [568, 320], [844, 390], [1366, 768]])
  await guide.getByRole('button', { name: '下一镜' }).click()
  await expect(modal.locator('video')).toHaveJSProperty('currentTime', 1)
  await expect(modal.locator('video')).toHaveJSProperty('paused', true)
  await expect(guide).toContainText('镜头 8')
  await expect(guide).toContainText('心声 · 闭口')
  await expect(guide).toContainText('广播 · 闭口')
  await expect(guide).toContainText('怎么又是他？')
  await expect(guide).toContainText('逐句估时')
  const track = modal.locator('video')
  const second = guide.getByRole('button', { name: '定位第 2 句 · 列车广播' })
  await second.click()
  await expect(track).toHaveJSProperty('paused', true)
  expect(await track.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeCloseTo(1.95, 1)
  await expect(second).toHaveAttribute('aria-current', 'true')
  await expect(guide).toContainText('逐句估时 2/2')
  const replay = guide.getByRole('button', { name: '循环第 2 句 · 列车广播' })
  await replay.click()
  await expect(replay).toHaveAttribute('aria-pressed', 'true')
  await expect(track).toHaveJSProperty('paused', false)
  await track.evaluate((v: HTMLVideoElement) => { v.currentTime = 1.2 })
  await expect(replay).toHaveAttribute('aria-pressed', 'false')
  await expect(track).toHaveJSProperty('paused', true)
  await guide.getByRole('button', { name: '循环第 1 句 · 林一' }).click()
  await expect(replay).toHaveAttribute('aria-pressed', 'false')
  await expect.poll(() => track.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeLessThan(1.95)
  await guide.getByRole('button', { name: '定位第 1 句 · 林一' }).click()
  await expect(track).toHaveJSProperty('currentTime', 1)
  await expect(track).toHaveJSProperty('paused', true)
  await expect(guide.locator('[aria-pressed=true]')).toHaveCount(0)
  await modal.getByRole('button', { name: '标记口型' }).click()
  const note = modal.getByRole('textbox', { name: '审片备注' })
  await note.fill('这帧他张嘴了')
  await modal.locator('video').evaluate((v: HTMLVideoElement) => { v.currentTime = 3 })
  await expect(guide).toContainText('小林')
  await expect(guide).toContainText('对白 · 开口')
  await expect(guide).not.toContainText('林一')
  await expect(guide.getByRole('button', { name: '下一镜' })).toBeDisabled()
  const append = modal.getByRole('button', { name: '附上镜头 8的口型要求' })
  await append.click()
  await expect(note).toHaveValue(/^这帧他张嘴了\n镜头 8.*林一.*心声.*闭口.*广播.*闭口/)
  await expect(note).not.toHaveValue(/小林/)
  await expect(append).toHaveCount(0)
  await guide.getByRole('button', { name: '上一镜' }).click()
  await expect(guide).toContainText('镜头 8')
  expect(reads).toBe(initialReads)
})

test('voice review and player use the new fragment times after a split, even while the old shot list exists', async ({ page }) => {
  await workspace(page)
  const items = [1, 2].map(index => ({ ...payload, id: 'f' + index, index, clip_index: 1, clip_id: 'c', duration_sec: 2 }))
  const clips = [{ ...clip, source_segment_ids: items.map(i => i.id), video_url: '/static/split.mp4',
    render_version_count: 1, shots: [{ shot_number: 12, start_sec: 0, end_sec: 4 }] }]
  await page.route('**/episodes/ep/fragments', r => r.fulfill({ json: { episode: { id: 'ep', index: 1 }, items, clips } }))
  await page.route(/\/preview\/video\/split.*\.mp4$/, r => r.fulfill({
    contentType: 'audio/wav', headers: { 'Accept-Ranges': 'bytes' }, body: silentTrack(4),
  }))
  await page.route(/\/clips\/c\/voice-check/, r => r.fulfill({ json: { voices: [], items: [
    { index: 1, label: '镜头 13', duration: 2, speech_seconds: 1.2,
      lines: [{ speaker: '小林', kind: 'dialogue', text: '这是第二镜。' }] },
  ] } }))
  await page.goto('/comic/film?episode=ep')
  await page.getByRole('button', { name: '审片标记' }).click()
  const guide = page.getByRole('region', { name: '分镜对照' })
  await expect(guide).toContainText('未标注台词', { timeout: 2200 })
  await guide.getByRole('button', { name: '下一镜' }).click()
  await expect(guide).toContainText('这是第二镜')
  await expect(page.getByLabel('审片视频')).toHaveJSProperty('currentTime', 2)
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: '核对台词与音色' }).click()
  await expect(page.getByRole('button', { name: '复看镜头 13' })).toBeVisible()
})

test('review compares the chosen look, scene and prop in place and preserves a note on the same frame', async ({ page }) => {
  await workspace(page)
  const look = { id: 'young', label: '年轻时', url: '/comic-styles/nineties-hong-kong-film.webp' }
  const assets = [
    { id: 'room', kind: 'scene', name: '堂屋', image_url: '/comic-styles/cinematic-realism.webp' },
    { id: 'actor', kind: 'character', name: '林逸', image_url: '/comic-styles/3d-cartoon-animation.webp', looks: [look] },
    { id: 'bag', kind: 'prop', name: '背包', image_url: '/comic-styles/american-graphic-novel.webp' },
    { id: 'unused', kind: 'character', name: '路人', image_url: look.url },
  ].map(a => ({ ...a, status: 'ready', episode_indexes: [1] }))
  await page.route('**/projects/film/assets', r => r.fulfill({ json: { items: assets } }))
  await page.route('**/episodes/ep/fragments', r => r.fulfill({ json: {
    episode: { id: 'ep', index: 1 }, items: [{ ...payload, id: 'f', index: 1, clip_index: 1, clip_id: 'c', duration_sec: 4 }],
    clips: [{ ...clip, video_url: '/static/ref-proof.mp4', render_version_count: 1, referenced_asset_ids: ['actor', 'room', 'bag'],
      asset_looks: { actor: { look: look.id, url: look.url } } }],
  } }))
  await page.route(/\/preview\/video\/ref-proof.*\.mp4$/, r => r.fulfill({
    contentType: 'audio/wav', headers: { 'Accept-Ranges': 'bytes' }, body: silentTrack(4),
  }))
  const writes: string[] = []
  page.on('request', r => { if (r.method() !== 'GET' && /\/(clips|assets|tasks)/.test(r.url())) writes.push(r.url()) })
  await page.goto('/comic/film?episode=ep')
  await page.getByRole('button', { name: '审片标记' }).click()
  const modal = page.getByRole('dialog', { name: /审片标记/ })
  const video = modal.locator('video')
  await expect(video).toHaveJSProperty('duration', 4)
  await video.evaluate((v: HTMLVideoElement) => { v.currentTime = 1.25 })
  await modal.getByRole('button', { name: '标记角色' }).click()
  const note = modal.getByRole('textbox', { name: '审片备注' })
  await note.fill('袖口颜色偏蓝')
  const toggle = modal.getByRole('button', { name: '对照参考图' })
  await toggle.click({ timeout: 2300 })
  const refs = modal.getByRole('region', { name: '当前片段参考图' })
  await expect(refs.getByRole('img')).toHaveAttribute('src', look.url)
  await expect(refs).toContainText('年轻时')
  await expect(refs.getByRole('button', { name: /切换参考图/ })).toHaveCount(3)
  await expect(refs.getByText('路人')).toHaveCount(0)
  const firstRef = refs.getByRole('button', { name: /切换参考图.*林逸/ })
  await firstRef.focus()
  await page.keyboard.press('ArrowRight')
  await expect(refs.getByRole('img')).toHaveAttribute('src', assets[0].image_url)
  await page.keyboard.press('ArrowLeft')
  await expect(firstRef).toBeFocused()
  await expect(refs.getByRole('img')).toHaveAttribute('src', look.url)
  await expectReviewFits(modal, [[375, 667], [520, 340], [1366, 768]])
  const zoom = refs.getByRole('button', { name: '放大参考图' })
  await zoom.click()
  await expect(refs.getByRole('button', { name: '还原参考图' })).toBeVisible()
  await refs.getByRole('button', { name: '标记角色差异' }).click()
  await expect(video).toHaveJSProperty('currentTime', 1.25)
  await expect(note).toHaveValue(/^袖口颜色偏蓝\n.*林逸.*年轻时/)
  await expect(modal.getByRole('button', { name: /定位到 .* 角色/ })).toHaveCount(1)
  await toggle.click()
  await refs.getByRole('button', { name: /切换参考图.*堂屋/ }).click()
  await expect(refs.getByRole('img')).toHaveAttribute('src', assets[0].image_url)
  await refs.getByRole('button', { name: '标记场景差异' }).click()
  await expect(note).toHaveValue(/堂屋/)
  await toggle.click()
  await refs.getByRole('button', { name: /切换参考图.*背包/ }).click()
  await refs.getByRole('button', { name: '标记道具差异' }).click()
  await expect(note).toHaveValue(/背包/)
  expect(writes).toEqual([])
})

test('review compares the chosen look when a character only appears in the pinned shot cast', async ({ page }) => {
  await workspace(page)
  const look = { id: 'winter', label: '冬装', url: '/comic-styles/hong-kong-cinema.webp' }
  const actor = { id: 'lin', name: '林川', kind: 'character', looks: [look], image_url: '/comic-styles/cinematic-realism.webp' }
  await page.route('**/projects/film/assets', r => r.fulfill({ json: { items: [actor] } }))
  await page.route('**/episodes/ep/fragments', r => r.fulfill({ json: {
    episode: { id: 'ep', index: 1 },
    items: ['f', 'f2'].map((id, i) => ({ ...payload, id, index: i + 1, clip_index: 1, clip_id: 'c', duration_sec: 2,
      character_asset_ids: ['lin'] })),
    clips: [{ ...clip, source_segment_ids: ['f', 'f2'], video_url: '/static/actor.mp4', video_status: 'ready',
      asset_looks: { lin: { look: look.id, url: look.url } } }],
  } }))
  await page.route(/\/preview\/video\/actor.*\.mp4$/, r => r.fulfill({ contentType: 'audio/wav', body: silentTrack(4) }))
  await page.goto('/comic/film?episode=ep')
  await page.getByRole('button', { name: '审片标记' }).click()
  const modal = page.getByRole('dialog', { name: /审片标记/ })
  await modal.getByRole('button', { name: '对照参考图' }).click({ timeout: 2600 })
  const refs = modal.getByRole('region', { name: '当前片段参考图' })
  await expect(refs.getByRole('button', { name: /切换参考图/ })).toHaveCount(1)
  await expect(refs.getByRole('img')).toHaveAttribute('src', look.url)
  await refs.getByRole('button', { name: '标记角色差异' }).click()
  await expect(modal.getByRole('textbox', { name: '审片备注' })).toHaveValue(/林川.*冬装/)
})

test('subtitle flags open the matching take at the suspect frame and only create marks on request', async ({ page }) => {
  const clips = await withThreeClips(page)
  const review = { status: 'pending_review', source: 'local_check', label: '疑似字幕', reason: '两段待核对',
    video_url: '/static/c1.mp4', prompt_version: 1, checks: { burned_subtitles: [[0.5, 1.5], [2.75, 3.5], [4, 4], [-1, 1]] } }
  Object.assign(clips[0], { video_status: 'ready', quality_review: review })
  Object.assign(clips[1], { video_status: 'ready', quality_review: review })
  Object.assign(clips[2], { video_status: 'ready', quality_review: { ...review, video_url: '/static/c3.mp4', prompt_version: 0 } })
  await page.route(/\/preview\/video\/c\d.*\.mp4$/, r => r.fulfill({
    contentType: 'audio/wav', headers: { 'Accept-Ranges': 'bytes' }, body: silentTrack(4),
  }))
  const writes: string[] = []
  page.on('request', r => { if (r.method() !== 'GET' && r.url().includes('/clips/')) writes.push(r.url()) })
  await page.goto('/comic/film?episode=ep')
  const open = page.getByRole('button', { name: '复核疑似字幕 2 处' })
  const main = page.locator('.sf-preview-column .sf-vlayer.on')
  await expect(main).toHaveJSProperty('duration', 4)
  await open.click({ timeout: 2500 })
  const modal = page.getByRole('dialog', { name: /审片标记/ })
  const video = modal.locator('video')
  await expect(video).toHaveJSProperty('currentTime', 1)
  await expect(main).toHaveJSProperty('paused', true)
  await expect(video).toHaveJSProperty('controls', false, { timeout: 1500 })
  const zoom = modal.getByRole('button', { name: '放大画面' })
  await zoom.click({ position: { x: 72, y: 45 } })
  await expect(video).toHaveCSS('transform', 'matrix(2.5, 0, 0, 2.5, 0, 0)')
  await expect(video).toHaveCSS('transform-origin', /7[12].*px 4[45].*px/)
  const origin = () => video.evaluate(el => getComputedStyle(el).transformOrigin.split(' ').map(parseFloat))
  const before = await origin()
  await page.keyboard.press('ArrowDown')
  await expect.poll(async () => (await origin())[1], { timeout: 1500 }).toBeGreaterThan(before[1])
  await page.keyboard.press('Enter')
  await expect(video).toHaveCSS('transform', 'none')
  await modal.getByRole('button', { name: '显示播放控件' }).click()
  await expect(video).toHaveJSProperty('controls', true)
  const flags = modal.getByRole('group', { name: '疑似字幕' })
  const cue = flags.getByRole('button', { name: '查看 00:02.75 至 00:03.50', exact: true })
  await cue.click()
  await expect(video).toHaveJSProperty('controls', false)
  await expect(video).toHaveJSProperty('currentTime', 3.13)
  await expect(video).toHaveJSProperty('paused', true)
  await expect(modal.getByRole('button', { name: '复制返修清单' })).toBeDisabled()
  await flags.getByRole('button', { name: '循环 00:02.75 至 00:03.50' }).click()
  await expect(video).toHaveJSProperty('paused', false)
  await video.evaluate((v: HTMLVideoElement) => { v.currentTime = 3.7 })
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeLessThan(3.5)
  await flags.getByRole('button', { name: '停止循环' }).click()
  await expect(video).toHaveJSProperty('currentTime', 3.13)
  await modal.getByRole('button', { name: '标记字幕' }).click()
  await expect(modal.getByRole('button', { name: '定位到 00:03.13 字幕' })).toBeVisible()
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: '更早的一版' }).click()
  await expect(open).toHaveCount(0)
  await page.getByRole('button', { name: '审片标记' }).click()
  await expect(video).toHaveAttribute('src', /c1-v0/)
  await expect(flags).toHaveCount(0)
  await expect(video).toHaveJSProperty('controls', true)
  await modal.getByRole('button', { name: '隐藏播放控件' }).click()
  await zoom.press('Enter')
  await expect(video).toHaveCSS('transform', 'matrix(2.5, 0, 0, 2.5, 0, 0)')
  await page.keyboard.press('Escape')
  for (const n of [2, 3]) {
    await page.getByRole('button', { name: '下一个片段' }).click()
    await expect(main).toHaveAttribute('src', new RegExp('c' + n + '\\.mp4'))
    await expect(open).toHaveCount(0)
  }
  expect(writes).toEqual([])
})

test('time markers open at the playhead, seek and copy in order, and follow the exact render across reloads', async ({ page }) => {
  await withThreeClips(page)
  const writes: string[] = []
  page.on('request', r => { if (r.method() !== 'GET' && r.url().includes('/clips/')) writes.push(r.url()) })
  await page.route(/\/preview\/video\/c1.*\.mp4$/, r => r.fulfill({
    contentType: 'audio/wav', headers: { 'Accept-Ranges': 'bytes' }, body: silentTrack(4),
  }))
  await page.addInitScript(() => Object.defineProperty(navigator, 'clipboard', {
    value: { writeText: (text: string) => { document.body.dataset.copy = text } },
  }))
  await page.goto('/comic/film?episode=ep')
  const main = page.locator('.sf-preview-column .sf-vlayer.on')
  await expect(main).toHaveJSProperty('duration', 4)
  await main.evaluate((v: HTMLVideoElement) => { v.pause(); v.currentTime = 2.42 })
  const trigger = page.getByRole('button', { name: '审片标记' })
  await trigger.click()
  const modal = page.getByRole('dialog', { name: /审片标记/ })
  const video = modal.locator('video')
  await expect(video).toHaveJSProperty('currentTime', 2.42)
  await modal.getByRole('button', { name: '标记口型' }).click()
  const note = modal.getByRole('textbox', { name: '审片备注' })
  await note.fill('广播时乘客开口了')
  await video.evaluate((v: HTMLVideoElement) => { v.currentTime = 0.7 })
  await modal.getByRole('button', { name: '标记场景' }).click()
  await note.fill('车窗朝向变了')
  const first = modal.getByRole('button', { name: '定位到 00:02.42 口型' })
  await first.click()
  await expect(video).toHaveJSProperty('currentTime', 2.42)
  await expect(note).toHaveValue('广播时乘客开口了')
  await modal.getByRole('button', { name: '循环前后 1 秒' }).click()
  await expect(video).toHaveJSProperty('paused', false)
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeLessThan(2.42)
  await video.evaluate((v: HTMLVideoElement) => { v.currentTime = 3.6 })
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeLessThan(2.42)
  await modal.getByRole('button', { name: '停止循环' }).click()
  await expect(video).toHaveJSProperty('paused', true)
  await expect(video).toHaveJSProperty('currentTime', 2.42)
  await modal.getByRole('button', { name: '复制返修清单' }).click()
  await expect(page.locator('body')).toHaveAttribute('data-copy', /片段 01.*V03[\s\S]*00:00\.70.*场景.*车窗朝向变了[\s\S]*00:02\.42.*口型.*广播时乘客开口了/)
  await page.keyboard.press('Escape')
  await expect(trigger).toBeFocused()
  await page.getByRole('button', { name: '更早的一版' }).click()
  await trigger.click()
  await expect(video).toHaveAttribute('src', /c1-v0/)
  await expect(first).toHaveCount(0)
  await page.keyboard.press('Escape')
  await page.reload()
  await trigger.click()
  await first.click()
  await expect(note).toHaveValue('广播时乘客开口了')
  await modal.getByRole('button', { name: '删除标记' }).click()
  await expect(first).toHaveCount(0)
  await modal.getByRole('button', { name: '撤销删除' }).click()
  await expect(first).toBeVisible()
  expect(writes).toEqual([])
})

test('review selection sends only chosen time markers, keeps the draft and never edits the saved checklist', async ({ page }, testInfo) => {
  await withThreeClips(page)
  const writes: unknown[] = []
  await page.route('**/clips/prompts', route => {
    writes.push(route.request().postDataJSON())
    return route.fulfill({ json: { task } })
  })
  await page.route(/\/preview\/video\/c1.*\.mp4$/, r => r.fulfill({
    contentType: 'audio/wav', headers: { 'Accept-Ranges': 'bytes' }, body: silentTrack(4),
  }))
  await page.route(/\/clips\/c1\/voice-check/, route => route.fulfill({ json: { voices: [], items: [
    { index: 0, label: '镜头 4', lines: [{ speaker: '叶青', kind: 'inner', text: '车要开了。' }] },
  ] } }))
  await page.goto('/comic/film?episode=ep')
  const edit = page.getByRole('button', { name: /AI 调整/ }).first()
  const instruction = page.getByRole('textbox', { name: '补充调整要求' })
  await edit.click()
  await instruction.fill('保持人物的侧面构图。')
  await page.keyboard.press('Escape')
  const open = page.getByRole('button', { name: '审片标记' })
  await open.click()
  const dialog = page.getByRole('dialog', { name: /审片标记/ })
  const video = dialog.locator('video')
  await expect(video).toHaveJSProperty('duration', 4)
  const saved = () => page.evaluate(() => {
    const key = Object.keys(localStorage).find(key => key.startsWith('sf.clipMarks:'))!
    return localStorage.getItem(key)
  })
  const marks: [number, string, string][] = [
    [0.4, '道具', '手里的蓝色车票消失了。'.repeat(40)],
    [1.2, '场景', '远处列车的运动方向反了。'.repeat(40)],
    [2.6, '口型', '心声时嘴唇动了。'],
  ]
  for (const [at, kind, note] of marks) {
    await video.evaluate((v: HTMLVideoElement, pos) => { v.currentTime = pos }, at)
    await dialog.getByRole('button', { name: '标记' + kind }).click()
    await dialog.getByRole('textbox', { name: '审片备注' }).fill(note)
  }
  const original = await saved()
  const sizes = [[1366, 768], [375, 667], [320, 568], [568, 320]]
  for (const [width, height] of sizes) {
    await page.setViewportSize({ width, height })
    await page.screenshot({ path: testInfo.outputPath('marks-' + width + '.png'), animations: 'disabled' })
    await expect(dialog.getByRole('textbox', { name: '审片备注' })).toBeInViewport({ ratio: 0.95, timeout: 1500 })
    await expect(dialog.getByRole('button', { name: '带入 AI 调整' })).toBeInViewport({ ratio: 0.98 })
  }
  const apply = dialog.getByRole('button', { name: '带入 AI 调整' })
  await expect(dialog.getByText(/超出 \d+ 字/)).toBeVisible({ timeout: 1500 })
  await expect(dialog.getByRole('checkbox', { name: /选入/ })).toHaveCount(3)
  await dialog.getByRole('button', { name: '全不选' }).click()
  await expect(apply).toBeDisabled()
  await dialog.getByRole('button', { name: '全选' }).click()
  await expect(apply).toBeEnabled()
  await dialog.getByRole('button', { name: '仅选当前' }).click()
  await expect(dialog.getByRole('checkbox', { checked: true })).toHaveCount(1)
  await expect(dialog.getByRole('checkbox', { name: /口型/ })).toBeChecked()
  await expectReviewFits(dialog, sizes)
  await apply.click()
  await expect(instruction).toHaveValue(/保持人物的侧面构图。[\s\S]*00:02\.60.*口型.*心声时嘴唇动了。[\s\S]*镜头 4.*叶青.*心声.*闭口/)
  await expect(instruction).not.toHaveValue(/蓝色车票|列车的运动方向/)
  const text = await instruction.inputValue()
  await instruction.fill(text + '\n光线保持柔和。')
  await page.keyboard.press('Escape')
  await open.click()
  await expect(dialog.getByRole('checkbox', { checked: true })).toHaveCount(1)
  await dialog.getByRole('checkbox', { name: /场景/ }).check()
  await dialog.getByRole('checkbox', { name: /口型/ }).uncheck()
  await apply.click()
  await expect(instruction).toHaveValue(/保持人物的侧面构图。[\s\S]*列车的运动方向[\s\S]*光线保持柔和。/)
  await expect(instruction).not.toHaveValue(/蓝色车票|心声|叶青/)
  expect(await saved()).toBe(original)
  expect(writes).toEqual([])
})

test('review selection distinguishes a new render from a refreshed signature and removes only the old list', async ({ page }, testInfo) => {
  const clips = await withThreeClips(page)
  const writes: string[] = []
  page.on('request', req => { if (req.method() === 'POST' && req.url().endsWith('/clips/prompts')) writes.push(req.url()) })
  await page.route(/\/preview\/video\/c1.*\.mp4/, route => route.fulfill({ contentType: 'audio/wav', body: silentTrack(4) }))
  await page.goto('/comic/film?episode=ep')
  await page.getByRole('button', { name: '审片标记' }).click()
  const review = page.getByRole('dialog', { name: /审片标记/ })
  await review.getByRole('button', { name: '标记道具' }).click()
  await review.getByRole('textbox').fill('雨伞柄穿模')
  await review.getByRole('button', { name: '带入 AI 调整' }).click()
  const editor = page.getByRole('textbox', { name: '补充调整要求' })
  const text = await editor.inputValue()
  await editor.fill('保留站台\n' + text + '\n镜头向右摇')
  const edit = page.getByRole('button', { name: /AI 调整/ }).first()
  const submit = page.getByRole('dialog', { name: /AI 调整这一段/ }).getByRole('button', { name: '生成', exact: true })
  clips[0].video_url = '/static/c1.mp4?signature=rotated'
  await page.reload()
  await edit.click()
  await expect(submit).toBeEnabled()
  await expect(editor).toHaveValue(/雨伞柄穿模/)
  clips[0].video_url = '/static/c1-new.mp4'
  await page.reload()
  await edit.click()
  await expect(submit).toBeDisabled({ timeout: 1800 })
  await editor.press('Control+Enter')
  await page.screenshot({ path: testInfo.outputPath('review-version.png'), animations: 'disabled' })
  const reuse = page.getByRole('checkbox', { name: '沿用旧版标记' })
  await reuse.check()
  await expect(submit).toBeEnabled()
  await reuse.uncheck()
  await page.getByRole('button', { name: '移除清单' }).click()
  await expect(editor).toHaveValue('保留站台\n镜头向右摇')
  await expect(submit).toBeEnabled()
  await expect(reuse).toHaveCount(0)
  expect(writes).toEqual([])
})

test('time markers prefill a reviewable adjustment for the matching take only, with no automatic submission', async ({ page }) => {
  await withThreeClips(page)
  const requests: { clip_ids: string[]; instruction: string }[] = []
  await page.route('**/clips/prompts', r => {
    requests.push(r.request().postDataJSON())
    return r.fulfill({ json: { task: { id: 'rewrite', task_type: 'generate_clip_prompt', status: 'pending' } } })
  })
  await page.route(/\/preview\/video\/c1.*\.mp4$/, r => r.fulfill({
    contentType: 'audio/wav', headers: { 'Accept-Ranges': 'bytes' }, body: silentTrack(4),
  }))
  await page.goto('/comic/film?episode=ep')
  const adjust = page.getByRole('button', { name: /AI 调整/ }).first()
  const prompt = page.getByRole('dialog', { name: /AI 调整这一段/ })
  const field = prompt.getByRole('textbox')
  await adjust.click()
  await field.fill('保留原来的中景')
  await page.keyboard.press('Escape')
  const open = page.getByRole('button', { name: '审片标记' })
  const modal = page.getByRole('dialog', { name: /审片标记/ })
  const transfer = modal.getByRole('button', { name: '带入 AI 调整' })
  await open.click()
  await expect(modal.locator('video')).toHaveJSProperty('duration', 4)
  await modal.locator('video').evaluate((v: HTMLVideoElement) => { v.currentTime = 1.35 })
  await modal.getByRole('button', { name: '标记口型' }).click()
  await modal.getByRole('textbox').fill('独白时路人张嘴了')
  await transfer.click({ timeout: 3000 })
  await expect(field).toBeFocused()
  await expect(field).toHaveValue(/保留原来的中景[\s\S]*00:01\.35.*口型.*独白时路人张嘴了[\s\S]*闭口/)
  const saved = await field.inputValue()
  await field.press('Enter')
  await expect(prompt).toBeVisible()
  await field.fill(saved)
  await page.keyboard.press('Escape')
  await page.locator('[data-clip-id="c2"] .sf-clip').click()
  await adjust.click()
  await expect(field).toHaveValue('')
  await page.keyboard.press('Escape')
  await page.locator('[data-clip-id="c1"] .sf-clip').click()
  await page.getByRole('button', { name: '更早的一版' }).click()
  await open.click()
  await modal.getByRole('button', { name: '标记场景' }).click()
  await expect(transfer).toHaveCount(0)
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: '更新的一版' }).click()
  await open.click()
  await transfer.click()
  await expect(field).toHaveValue(saved)
  expect(requests).toEqual([])
  await prompt.getByRole('button', { name: '生成', exact: true }).click()
  await expect.poll(() => requests.length).toBe(1)
  expect(requests[0]).toMatchObject({ clip_ids: ['c1'], instruction: saved })
})

test('AI adjustment restores a clip note after reload and explicitly chooses the starting point', async ({ page }, testInfo) => {
  await withThreeClips(page, false)
  const writes: unknown[] = []
  await page.route('**/clips/prompts', route => {
    writes.push(route.request().postDataJSON())
    return route.fulfill({ json: { task: { ...task, id: 'updated' } } })
  })
  await page.goto('/comic/film?episode=ep')
  const edit = page.getByRole('button', { name: /AI 调整/ }).first()
  const dialog = page.getByRole('dialog', { name: /AI 调整这一段/ })
  const field = dialog.getByRole('textbox')
  const note = '只改最后一个镜头，保留前半段的中景和对白。'
  await edit.click()
  await field.fill(note)
  for (const [width, height] of [[1366, 768], [375, 667], [568, 320], [320, 568]]) {
    await page.setViewportSize({ width, height })
    await expect(dialog).toBeInViewport({ ratio: 0.98 })
    await page.screenshot({ path: testInfo.outputPath('adjust-' + width + '.png'), animations: 'disabled' })
  }
  await page.reload()
  await edit.click()
  await expect(field).toHaveValue(note, { timeout: 1800 })
  const current = dialog.getByRole('button', { name: '基于现稿' })
  await expect(current).toHaveAttribute('aria-pressed', 'true')
  await expect(dialog).toContainText('旧镜头')
  await dialog.getByRole('button', { name: '按分镜重写' }).click()
  await expect(current).toHaveAttribute('aria-pressed', 'false')
  await page.keyboard.press('Escape')
  await expect(edit).toBeFocused()
  await page.locator('[data-clip-id="c2"] .sf-clip').click()
  await edit.click()
  await expect(field).toHaveValue('')
  await page.keyboard.press('Escape')
  await page.locator('[data-clip-id="c1"] .sf-clip').click()
  await edit.click()
  await expect(field).toHaveValue(note)
  await expect(current).toHaveAttribute('aria-pressed', 'false')
  expect(writes).toEqual([])
  await dialog.getByRole('button', { name: '生成', exact: true }).click()
  await expect.poll(() => writes.length).toBe(1)
  expect(writes[0]).toMatchObject({ clip_ids: ['c1'], expected_version: 1, instruction: note, use_current_prompt: false })
  await page.reload()
  await edit.click()
  await expect(field).toHaveValue('')
})

test('AI adjustment waits for the saved draft and retains the note on a racing update', async ({ page }) => {
  const state = await workspace(page)
  const writes: unknown[] = []
  let release!: () => void
  const hold = new Promise<void>(resolve => { release = resolve })
  await page.route('**/clips/c', async route => {
    const { prompt } = route.request().postDataJSON()
    await hold
    state.clip = { ...clip, prompt, version: 2 }
    return route.fulfill({ json: { clip: state.clip } })
  })
  await page.route('**/clips/prompts', route => {
    writes.push(route.request().postDataJSON())
    if (writes.length === 1) {
      state.clip = { ...clip, version: 3, prompt: '另一窗口保留了站台长镜头' }
      return route.fulfill({ status: 409, json: { detail: '片段或提示词已更新，请核对最新稿后再调整' } })
    }
    return route.fulfill({ json: { task: { ...task, id: 'confirmed' } } })
  })
  await page.goto('/comic/film?episode=ep')
  await expect(editor(page)).toHaveText(clip.prompt)
  await editor(page).fill('刚刚写好的手稿')
  await page.getByRole('button', { name: /AI 调整/ }).first().click()
  const dialog = page.getByRole('dialog', { name: /AI 调整这一段/ })
  const instruction = '只改后半段的光线'
  const request = (expected_version: number) => ({ expected_version, use_current_prompt: true, clip_ids: ['c'], instruction })
  try {
    await expect(dialog).toContainText('刚刚写好的手稿')
    await dialog.getByRole('textbox').fill(instruction)
    await dialog.getByRole('textbox').press('Control+Enter')
    await expect(dialog.getByRole('button', { name: '提交中…' })).toBeDisabled()
    expect(writes).toEqual([])
  } finally { release() }
  await expect(dialog.getByRole('alert')).toContainText('已更新')
  await expect(dialog).toContainText('另一窗口保留了站台长镜头')
  await expect(dialog.getByRole('textbox')).toHaveValue(instruction)
  expect(writes).toEqual([request(2)])
  await dialog.getByRole('button', { name: '生成', exact: true }).dblclick()
  await expect(dialog).toBeHidden()
  expect(writes).toEqual([request(2), request(3)])
})

test('adjustment editor fits above a narrow keyboard and never truncates notes or submits on overflow', async ({ page }) => {
  await withThreeClips(page)
  await page.route(/\/preview\/video\/c.*\.mp4$/, r => r.fulfill({ contentType: 'audio/wav', body: silentTrack(4) }))
  await page.goto('/comic/film?episode=ep')
  await page.getByRole('button', { name: /AI 调整/ }).first().click()
  const dialog = page.getByRole('dialog', { name: /AI 调整这一段/ })
  const field = dialog.getByRole('textbox')
  const long = '镜头内不换服装，保持同一张脸。\n'.repeat(70)
  await field.fill(long)
  await expect(field).toHaveValue(long)
  const submit = dialog.getByRole('button', { name: '生成', exact: true })
  await expect(submit).toBeDisabled()
  await expect(dialog.getByRole('alert')).toContainText('请精简')
  const rect = () => dialog.evaluate(el => {
    const box = el.getBoundingClientRect()
    const visual = visualViewport!
    return Math.ceil(Math.max(0, visual.offsetTop - box.top, box.bottom - (visual.height + visual.offsetTop),
      visual.offsetLeft - box.left, box.right - (visual.width + visual.offsetLeft), el.scrollWidth - el.clientWidth))
  })
  for (const [width, height] of [[744, 376], [320, 568], [390, 844]]) {
    await page.setViewportSize({ width, height })
    await expect.poll(rect, { timeout: 1600 }).toBeLessThan(2)
  }
  await page.evaluate(() => {
    Object.defineProperties(visualViewport!, { height: { value: 326 }, offsetTop: { value: 37 } })
    visualViewport!.dispatchEvent(new Event('resize'))
  })
  await expect.poll(rect).toBeLessThan(2)
  await field.fill('只改广播那一镜')
  await expect(submit).toBeEnabled()
  await dialog.getByRole('button', { name: '关闭调整' }).click()
  await expect(dialog).toHaveCount(0)
})

test('episode markers use player order, exclude removed takes and open one note without switching the edit', async ({ page }) => {
  await withThreeClips(page)
  await page.route(/\/clips\/c\d\/voice-check/, route => route.fulfill({ json: {
    items: [{ index: 0, label: '镜头 1', lines: [{ kind: 'dialogue', speaker: '小林', text: '只在新版中出现。' }] }],
  } }))
  let reads = 0
  const writes: string[] = []
  page.on('request', r => { if (r.method() !== 'GET' && r.url().includes('/clips/')) writes.push(r.url()) })
  await page.route('**/episodes/ep/review-versions', route => {
    reads++
    return route.fulfill({ json: {
      c2: ['/static/c2.mp4', '/static/c2-v0.mp4'],
      c1: ['/static/c1.mp4', '/static/c1-v0.mp4', '/static/c1-v1.mp4'],
    } })
  })
  await page.route(/\/preview\/video\/c.*\.mp4$/, r => r.fulfill({
    contentType: 'audio/wav', headers: { 'Accept-Ranges': 'bytes' }, body: silentTrack(4),
  }))
  await page.addInitScript(() => Object.defineProperty(navigator, 'clipboard', {
    value: { writeText: (text: string) => { document.body.dataset.copy = text } },
  }))
  await page.goto('/comic/film?episode=ep')
  const open = page.getByRole('button', { name: '审片标记' })
  await open.click()
  const modal = page.getByRole('dialog', { name: /审片标记/ })
  await modal.getByRole('button', { name: '标记口型' }).click()
  const note = modal.getByRole('textbox', { name: '审片备注' })
  await note.fill('广播时路人动嘴')
  await expect(modal.getByText(/只在新版中出现/)).toBeVisible()
  await page.evaluate(() => {
    const key = Object.keys(localStorage).find(k => k.startsWith('sf.clipMarks:'))!
    const store = (clip: string, path: string, note: string) => localStorage.setItem(
      key.replace(':c1:', ':' + clip + ':').replace('/c1.mp4', path),
      JSON.stringify([{ at: 172, kind: '场景', note }]),
    )
    store('c1', '/c1-v0.mp4', '旧画面方向不对')
    store('c2', '/c2-v0.mp4', '车窗朝向变了')
    store('c2', '/deleted.mp4', '已经删除的版本')
    store('other', '/other.mp4', '其他集')
  })
  expect(reads).toBe(0)
  const all = modal.getByRole('button', { name: '本集标记' })
  await all.click()
  const go = modal.getByRole('button', { name: /片段 02.*V01.*00:01\.72.*场景/ })
  await expect(go).toBeVisible()
  await expect(modal.getByText(/已经删除的版本|其他集/)).toHaveCount(0)
  await modal.getByRole('button', { name: '复制本集返修清单' }).click()
  await expect(page.locator('body')).toHaveAttribute('data-copy',
    /第 1 集.*返修清单[\s\S]*片段 01.*V03[\s\S]*广播时路人动嘴[\s\S]*片段 01.*V02[\s\S]*旧画面方向不对[\s\S]*片段 02.*V01[\s\S]*车窗朝向变了/)
  await go.click()
  await expect(modal.locator('video')).toHaveAttribute('src', /c2-v0/)
  await expect(modal.locator('video')).toHaveJSProperty('currentTime', 1.72)
  await expect(note).toHaveValue('车窗朝向变了')
  await expect(modal.getByRole('region', { name: '分镜对照' })).toHaveCount(0)
  await expect(modal.getByRole('button', { name: '带入 AI 调整' })).toHaveCount(0)
  await note.fill('已复查第二片段')
  await all.click()
  await expect(modal.getByText('已复查第二片段')).toBeVisible()
  await expect(modal.getByText('车窗朝向变了')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(open).toBeFocused()
  await expect(page.locator('.sh-tl-picked')).toHaveText('片段 01')
  expect(writes).toEqual([])
})

test('episode markers can retry a failed lookup without losing this take', async ({ page }) => {
  await withThreeClips(page)
  let ok = false
  await page.route('**/episodes/ep/review-versions', r => ok
    ? r.fulfill({ json: { c1: ['/static/c1.mp4'] } })
    : r.fulfill({ status: 409, json: { detail: '稍后重试' } }))
  await page.route('**/preview/video/c1.mp4', r => r.fulfill({ contentType: 'audio/wav', body: silentTrack(4) }))
  await page.goto('/comic/film?episode=ep')
  await page.getByRole('button', { name: '审片标记' }).click()
  await page.setViewportSize({ width: 320, height: 630 })
  const modal = page.getByRole('dialog', { name: /审片标记/ })
  await modal.getByRole('button', { name: '标记场景' }).click()
  await modal.getByRole('textbox', { name: '审片备注' }).fill('不丢失备注')
  await modal.getByRole('button', { name: '本集标记' }).click()
  await expect(modal.getByRole('button', { name: '复制本集返修清单' })).toBeDisabled()
  const retry = modal.getByRole('button', { name: '重新加载本集标记' })
  await expect(retry).toBeVisible()
  ok = true
  await retry.click()
  await expect(modal.getByText('不丢失备注')).toBeVisible()
  expect(await modal.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThan(3)
  await modal.getByRole('button', { name: '本版标记' }).click()
  await expect(modal.getByRole('textbox', { name: '审片备注' })).toHaveValue('不丢失备注')
})

test('time markers on a narrow screen keep a copy available when local storage is full', async ({ page }) => {
  await withThreeClips(page)
  await page.setViewportSize({ width: 360, height: 720 })
  await page.route(/\/preview\/video\/c1\.mp4$/, r => r.fulfill({
    contentType: 'audio/wav', body: silentTrack(4),
  }))
  await page.goto('/comic/film?episode=ep')
  await page.getByRole('button', { name: '审片标记' }).click()
  const modal = page.getByRole('dialog', { name: /审片标记/ })
  await page.evaluate(() => { Storage.prototype.setItem = () => { throw new Error('full') } })
  await modal.getByRole('button', { name: '标记角色' }).click()
  await expect(modal.getByRole('status')).toContainText('未保存')
  await expect(modal.getByRole('button', { name: '本集标记' })).toBeDisabled()
  await expect(modal.getByRole('button', { name: '带入 AI 调整' })).toHaveCount(0)
  await expect(modal.getByRole('button', { name: '复制返修清单' })).toBeEnabled()
  expect(await modal.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThan(3)
})

test('shot replay seeks to the chosen shot, loops the last shot and restores normal playback', async ({ page }) => {
  await withThreeClips(page)
  const shots = [
    { shot_number: 4, start_sec: 0, end_sec: 1.2, visual_content: '林一抬眼。' },
    { shot_number: 5, start_sec: 1.2, end_sec: 2, speech: [{ speaker: '苏晚', text: '等一下。' }] },
  ]
  await page.route('**/episodes/ep/fragments', async r => {
    const items = [1, 2].map(i => ({ ...payload, id: 'f' + i, index: i, clip_index: i, clip_id: 'c' + i, duration_sec: 2 }))
    const clips = items.map(f => ({ ...clip, id: f.clip_id, index: f.index, source_segment_ids: [f.id],
      duration_sec: 2, video_url: '/static/' + f.clip_id + '.mp4', shots }))
    return r.fulfill({ json: { episode: { id: 'ep', index: 1, title: '开场' }, items, clips } })
  })
  const writes: string[] = []
  page.on('request', req => {
    if (req.method() !== 'GET' && req.url().includes('/clips/')) writes.push(req.url())
  })
  await page.route('**/c*.mp4', route => route.fulfill({
    contentType: 'audio/wav', headers: { 'Accept-Ranges': 'bytes' }, body: silentTrack(2),
  }))
  await page.goto('/comic/film?episode=ep')
  const last = page.getByRole('button', { name: '循环复看镜头 5' })
  const video = page.locator('.sf-vlayer.on')
  await expect(last).toBeVisible()
  await video.evaluate(v => v.addEventListener('seeked', () => {
    if (Math.abs((v as HTMLVideoElement).currentTime - 1.2) < 0.2) v.dataset.starts = String(Number(v.dataset.starts || 0) + 1)
  }))
  await last.click()
  await expect(last).toHaveAttribute('aria-pressed', 'true')
  await expect(video).toHaveJSProperty('paused', false)
  await expect.poll(() => video.evaluate(v => Number(v.dataset.starts))).toBeGreaterThanOrEqual(2)
  await expect(video).toHaveAttribute('src', /c1\.mp4/)
  await page.getByRole('button', { name: '半速复看' }).click()
  await expect(video).toHaveJSProperty('playbackRate', 0.5)
  const slider = page.getByRole('slider', { name: '镜头 5 复看进度' })
  await slider.press('Home')
  await slider.press('ArrowRight')
  await expect(video).toHaveJSProperty('paused', true)
  await expect.poll(() => video.evaluate(v => Math.round((v as HTMLVideoElement).currentTime * 10))).toBe(13)
  await page.getByRole('button', { name: '循环复看镜头 4' }).click()
  await expect(video).toHaveJSProperty('paused', false)
  await expect(video).toHaveJSProperty('playbackRate', 0.5)
  await page.getByRole('button', { name: '退出复看' }).click()
  await expect(video).toHaveJSProperty('playbackRate', 1)
  await expect(video).toHaveJSProperty('paused', true)
  await expect(page.locator('.sf-ftrack')).toBeVisible()
  await last.click()
  await page.locator('[data-clip-id="c2"] .sf-clip').click()
  await expect(page.getByRole('button', { name: '退出复看' })).toHaveCount(0)
  await expect(video).toHaveAttribute('src', /c2\.mp4/)
  await expect(video).toHaveJSProperty('playbackRate', 1)
  expect(writes).toEqual([])
})

test('shot replay on a phone brings the player into view and handles a short render without rewriting the script', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 760 })
  await workspace(page)
  const items = [1, 2].map(i => ({ ...payload, id: 'f' + i, index: i, clip_id: 'c', clip_index: 1, duration_sec: 3,
    body: i === 1 ? '林一（心声）：我来晚了。' : '苏晚：我们走吧。', shot_no: '镜头' + i }))
  const rendered = { ...clip, source_segment_ids: items.map(f => f.id), duration_sec: 6, video_url: '/static/c.mp4' }
  await page.route('**/episodes/ep/fragments', route => route.fulfill({ json: {
    episode: { id: 'ep', index: 1 }, clips: [rendered], items,
  } }))
  await page.route('**/c.mp4', route => route.fulfill({
    contentType: 'audio/wav', headers: { 'Accept-Ranges': 'bytes' }, body: silentTrack(2),
  }))
  await page.goto('/comic/film?episode=ep')
  const first = page.getByRole('button', { name: '循环复看镜头1' })
  await first.click()
  const close = page.getByRole('button', { name: '退出复看' })
  await expect(close).toBeInViewport({ ratio: 1 })
  await expect(page.locator('.sf-vlayer.on')).toBeInViewport({ ratio: 0.9 })
  await close.click()
  await expect(first).toBeInViewport()
  await page.getByRole('button', { name: '循环复看镜头2' }).click()
  await expect(page.getByText(/未覆盖镜头2的计划起点/)).toBeVisible()
  await expect(close).toHaveCount(0)
  await expect(page.locator('.sf-vlayer.on')).toHaveJSProperty('paused', true)
  await expect(page.locator('.sh-shots')).toContainText('林一（心声）：我来晚了。')
})

test('play and scrubbing while a distant clip loads never resume or seek the previous clip', async ({ page }) => {
  await withThreeClips(page)
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  await page.route(/\/preview\/video\/c\d\.mp4$/, async route => {
    if (route.request().url().endsWith('c3.mp4')) await gate
    await route.fulfill({ contentType: 'audio/wav', body: silentTrack(8) })
  })
  await page.goto('/comic/film?episode=ep')
  const player = page.getByLabel('分镜播放器')
  const old = player.locator('video[src$="c1.mp4"]')
  await expect(old).toHaveJSProperty('duration', 8)
  // 等第二段预热完成，再让同一层去读第三段，稳定覆盖换源前的一次渲染。
  await expect.poll(() => player.locator('video[src$="c2.mp4"]').evaluateAll(nodes =>
    nodes.some(v => (v as HTMLVideoElement).readyState >= 2))).toBe(true)
  const third = player.locator('.sf-fseg').nth(2)
  try {
    await third.click()
    await expect(page.locator('.sh-tl-picked')).toHaveText('片段 03')
    await expect(player.locator('video[src$="c3.mp4"]')).toHaveCount(1)
    await player.locator('.sf-playbig').click()
    await expect(old).toHaveJSProperty('paused', true, { timeout: 1000 })
    await third.click({ position: { x: (await third.boundingBox())!.width * 0.25, y: 4 } })
    await expect(old).toHaveJSProperty('currentTime', 0, { timeout: 1000 })
  } finally {
    release()
  }
  const current = player.locator('video.on')
  await expect(current).toHaveAttribute('src', /c3\.mp4$/)
  await expect(current).toHaveJSProperty('paused', false)
  await expect.poll(() => current.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeGreaterThan(1.7)
  expect(await current.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeLessThan(3.6)
})

test('a stalled clip can be loaded again in place before the pending request times out', async ({ page }) => {
  await withThreeClips(page)
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  let requests = 0
  await page.route(/\/preview\/video\/c\d\.mp4$/, async route => {
    if (route.request().url().endsWith('c3.mp4') && ++requests === 1) await gate
    await route.fulfill({ contentType: 'audio/wav', body: silentTrack(8) })
  })
  await page.goto('/comic/film?episode=ep')
  const player = page.getByLabel('分镜播放器')
  await expect(player.locator('video.on')).toHaveJSProperty('duration', 8)
  try {
    await player.locator('.sf-fseg').nth(2).click()
    const retry = player.getByRole('button', { name: '重新加载视频' })
    await expect(retry).toContainText('加载较慢', { timeout: 11500 })
    await retry.click()
    await expect.poll(() => requests).toBeGreaterThan(1)
    await expect(player.locator('video.on')).toHaveAttribute('src', /c3\.mp4$/)
    await expect(player.locator('video.on')).toHaveJSProperty('paused', false)
    await expect(retry).toHaveCount(0)
  } finally {
    release()
  }
})

test('a failed preview retries only the selected video, including a failed preload', async ({ page }) => {
  await withThreeClips(page)
  const writes: string[] = []
  const fixed = new Set<string>()
  page.on('request', req => {
    if (/\/(render|runs|generate)(?:\/|$)/.test(req.url()) && req.method() !== 'GET') writes.push(req.url())
  })
  await page.route(/\/preview\/video\/c\d\.mp4$/, route => fixed.has(route.request().url().split('/').pop()!)
    ? route.fulfill({ contentType: 'audio/wav', body: silentTrack(4) })
    : route.fulfill({ status: 503 }))
  await page.goto('/comic/film?episode=ep')
  const player = page.getByLabel('分镜播放器')
  const retry = player.getByRole('button', { name: '重新加载视频' })
  const movie = player.locator('video.on')
  await expect(retry).toBeVisible()
  fixed.add('c1.mp4')
  await retry.click()
  await expect(movie).toHaveJSProperty('paused', false)
  await player.locator('.sf-playbig').click()
  await expect(movie).toHaveJSProperty('paused', true)
  await expect.poll(() => player.locator('video[src$="c2.mp4"]').evaluateAll(nodes =>
    nodes.some(v => !!(v as HTMLVideoElement).error))).toBe(true)
  await expect(retry).toHaveCount(0)
  await player.press('ArrowRight')
  await expect(retry).toBeVisible()
  fixed.add('c2.mp4')
  await retry.press('Enter')
  await expect(movie).toHaveAttribute('src', /c2\.mp4$/)
  await expect(movie).toHaveJSProperty('paused', false)
  await expect(retry).toHaveCount(0)
  expect(writes).toEqual([])
})

test('cut review freezes adjacent end and start frames, plays through and leaves clips unchanged', async ({ page }) => {
  await withThreeClips(page)
  const writes: string[] = []
  page.on('request', req => {
    if (req.url().includes('/clips/') && req.method() !== 'GET') writes.push(req.url())
  })
  await page.route('**/c*.mp4', route => route.fulfill({
    contentType: 'audio/wav', headers: { 'Accept-Ranges': 'bytes' },
    body: silentTrack(route.request().url().endsWith('c1.mp4') ? 1 : 3),
  }))
  await page.goto('/comic/film?episode=ep')
  await page.getByRole('button', { name: '接戏对照' }).click()
  const dialog = page.getByRole('dialog', { name: /接戏对照/ })
  const videos = dialog.locator('video')
  const timeline = dialog.getByRole('slider', { name: '切点前后' })
  const times = () => videos.evaluateAll(items => items.map(v => Math.round((v as HTMLVideoElement).currentTime * 10)))
  await expect.poll(times).toEqual([10, 0])
  await expect(timeline).toHaveAttribute('min', '-1')
  await expect(timeline).toHaveAttribute('max', '2')
  await timeline.press('Home')
  await expect.poll(times).toEqual([0, 0])
  await dialog.getByRole('button', { name: '播放衔接' }).click()
  await expect(videos.last()).toHaveJSProperty('paused', false)
  await dialog.getByRole('button', { name: '暂停衔接' }).click()
  await expect(videos.last()).toHaveJSProperty('paused', true)
  await dialog.getByRole('button', { name: '回到切点' }).click()
  await expect.poll(times).toEqual([10, 0])
  await dialog.getByRole('combobox', { name: '选择切点' }).selectOption({ index: 1 })
  await expect(videos.first()).toHaveAttribute('src', /c2\.mp4/)
  await expect(videos.last()).toHaveAttribute('src', /c3\.mp4/)
  await expect.poll(times).toEqual([30, 0])
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(page.locator('.sh-pv-ver-nav')).toContainText('3/3')
  expect(writes).toEqual([])
})

test('cut review loops the tail and head, pauses on navigation and retains viewing options', async ({ page }) => {
  await withThreeClips(page)
  await page.route('**/c*.mp4', route => route.fulfill({
    contentType: 'audio/wav', headers: { 'Accept-Ranges': 'bytes' }, body: silentTrack(0.65),
  }))
  await page.goto('/comic/film?episode=ep&clip=c1')
  await page.getByRole('button', { name: '接戏对照' }).click()
  const dialog = page.getByRole('dialog', { name: /接戏对照/ })
  const prev = dialog.getByRole('button', { name: '上一个切点' })
  const next = dialog.getByRole('button', { name: '下一个切点' })
  const loop = dialog.getByRole('button', { name: '循环切点' })
  await expect(prev).toBeDisabled({ timeout: 2000 })
  await expect(loop).toHaveAttribute('aria-pressed', 'false')
  await loop.click()
  const videos = dialog.locator('video')
  await videos.first().evaluate(v => v.addEventListener('play', () => {
    v.dataset.starts = String(Number(v.dataset.starts || 0) + 1)
  }))
  const play = dialog.getByRole('button', { name: '播放衔接' })
  await play.click()
  await expect(videos.last()).toHaveJSProperty('paused', false)
  await expect(videos.first()).toHaveAttribute('data-starts', '2')
  await next.click()
  await expect(next).toBeDisabled()
  await expect(videos.first()).toHaveAttribute('src', /c2\.mp4/)
  await expect(play).toBeEnabled()
  await expect(loop).toHaveAttribute('aria-pressed', 'true')
  await expect(videos.first()).toHaveJSProperty('paused', true)
  await prev.click()
  await expect(prev).toBeDisabled()
  await loop.click()
  await play.click()
  await expect(videos.last()).toHaveJSProperty('paused', false)
  await expect(play).toBeEnabled()
  await expect(videos.last()).toHaveJSProperty('paused', true)
})

test('cut review does not connect clips across a missing render', async ({ page }) => {
  await withThreeClips(page, true, 0, 2)
  await page.goto('/comic/film?episode=ep')
  await expect(page.getByRole('button', { name: '对比成片' })).toBeVisible()
  await expect(page.getByRole('button', { name: '接戏对照' })).toHaveCount(0)
})

test('cut review retries one broken clip and keeps the listening mode on the next cut', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 })
  await withThreeClips(page)
  let broken = true
  await page.route('**/c*.mp4', route => broken && route.request().url().endsWith('c3.mp4')
    ? route.fulfill({ status: 404 })
    : route.fulfill({ contentType: 'audio/wav', headers: { 'Accept-Ranges': 'bytes' }, body: silentTrack(3) }))
  await page.goto('/comic/film?episode=ep&clip=c3')
  await page.getByRole('button', { name: '接戏对照' }).click()
  const dialog = page.getByRole('dialog', { name: /接戏对照/ })
  const play = dialog.getByRole('button', { name: '播放衔接' })
  await expect(dialog.getByRole('alert')).toContainText('片段 03')
  await expect(play).toBeDisabled()
  broken = false
  await dialog.getByRole('button', { name: '重试' }).click()
  await expect(play).toBeEnabled()
  await dialog.getByRole('button', { name: '静音' }).click()
  await dialog.getByRole('button', { name: '半速播放' }).click()
  await dialog.getByRole('combobox', { name: '选择切点' }).selectOption({ index: 0 })
  await expect(dialog.locator('video').first()).toHaveAttribute('src', /c1\.mp4/)
  await play.click()
  await expect(dialog.locator('video').first()).toHaveJSProperty('muted', true)
  await expect(dialog.locator('video').first()).toHaveJSProperty('playbackRate', 0.5)
  expect(await dialog.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
})

test('cut review seeks to the tail before the next clip finishes loading', async ({ page }) => {
  await withThreeClips(page)
  let release!: () => void
  const pending = new Promise<void>(done => { release = done })
  await page.route('**/c*.mp4', async route => {
    if (route.request().url().endsWith('c2.mp4')) await pending
    await route.fulfill({ contentType: 'audio/wav', headers: { 'Accept-Ranges': 'bytes' }, body: silentTrack(3) })
  })
  try {
    await page.goto('/comic/film?episode=ep')
    await page.getByRole('button', { name: '接戏对照' }).click()
    const dialog = page.getByRole('dialog', { name: /接戏对照/ })
    const first = dialog.locator('video').first()
    await expect.poll(() => first.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeGreaterThan(2.95)
    const play = dialog.getByRole('button', { name: '播放衔接' })
    await expect(play).toBeDisabled()
    release()
    await expect(play).toBeEnabled()
  } finally {
    release()
  }
})

test('cut review does not mark the first frame of an unseekable stream as the tail', async ({ page }) => {
  await withThreeClips(page)
  await page.route('**/c*.mp4', route => route.fulfill({ contentType: 'audio/wav', body: silentTrack(3) }))
  await page.goto('/comic/film?episode=ep')
  await page.getByRole('button', { name: '接戏对照' }).click()
  const dialog = page.getByRole('dialog', { name: /接戏对照/ })
  await expect(dialog.getByRole('alert')).toContainText('不支持跳转')
  await expect(dialog.getByText('尾帧', { exact: true })).toHaveCount(0)
  await expect(dialog.getByRole('button', { name: '播放衔接' })).toBeDisabled()
})

test('take comparison replays only the selected versions’ own review marks inside their shared timeline', async ({ page }) => {
  await withThreeClips(page)
  await page.route('**/c1*.mp4', route => route.fulfill({
    contentType: 'audio/wav', headers: { 'Accept-Ranges': 'bytes' },
    body: silentTrack(route.request().url().includes('-v0') ? 3 : 5),
  }))
  await page.goto('/comic/film?episode=ep')
  await page.evaluate(() => {
    const key = 'sf.clipMarks:tester:film:c1:' + location.origin + '/static/c1'
    localStorage.setItem(key + '-v0.mp4', JSON.stringify([{ at: 136, kind: '口型', note: '叶青听到广播时应闭口' }]))
    localStorage.setItem(key + '.mp4', JSON.stringify([{ at: 425, kind: '道具', note: '右手拿包' }]))
    localStorage.setItem(key.replace('tester', 'another') + '-v0.mp4', JSON.stringify([{ at: 100, kind: '其他', note: '别人的标记' }]))
  })
  await page.getByRole('button', { name: '对比成片' }).click()
  const modal = page.getByRole('dialog', { name: /成片对比/ })
  const videos = modal.locator('video')
  const old = modal.getByRole('button', { name: '历史版 00:01.36 口型' })
  const current = modal.getByRole('button', { name: '当前版 00:04.25 道具' })
  await expect(old).toBeEnabled({ timeout: 3500 })
  await expect(current).toBeDisabled()
  await expect(modal.getByText(/别人的标记/)).toHaveCount(0)
  await old.click()
  await expect(modal.getByText('叶青听到广播时应闭口')).toBeVisible()
  await expect(videos.first()).toHaveJSProperty('currentTime', 1.36)
  await expect(videos.last()).toHaveJSProperty('currentTime', 1.36)
  const loop = modal.getByRole('button', { name: '循环标记前后各一秒' })
  await loop.click()
  await expect(loop).toHaveAttribute('aria-pressed', 'true')
  await expect.poll(() => videos.first().evaluate((v: HTMLVideoElement) => v.currentTime)).toBeGreaterThan(1.6)
  await expect.poll(() => videos.first().evaluate((v: HTMLVideoElement) => v.currentTime)).toBeLessThan(1.3)
  await modal.getByRole('button', { name: '同步暂停' }).click()
  await modal.getByRole('combobox', { name: '对比历史版本' }).selectOption('c1-v1')
  await expect(old).toHaveCount(0)
  await expect(current).toBeEnabled()
  await current.click()
  await expect(videos.last()).toHaveJSProperty('currentTime', 4.25)
  await expect(loop).toHaveAttribute('aria-pressed', 'false')
  await loop.click()
  await expect.poll(() => videos.last().evaluate((v: HTMLVideoElement) => v.currentTime)).toBeGreaterThan(4.3)
  await expect.poll(() => videos.last().evaluate((v: HTMLVideoElement) => v.currentTime)).toBeLessThan(4)
  await modal.getByRole('button', { name: '−0.1 秒' }).click()
  await expect(loop).toHaveAttribute('aria-pressed', 'false')
  await expect(videos.first()).toHaveJSProperty('paused', true)
})

// 用浏览器原生的媒体时钟检查同步、暂停和进度，测试不依赖本机视频编码器。
test('comparing takes synchronizes the common timeline and cannot replace a render', async ({ page }) => {
  await withThreeClips(page)
  const writes: string[] = []
  page.on('request', req => {
    if (req.url().includes('/clips/') && req.method() !== 'GET') writes.push(req.url())
  })
  await page.route('**/c1*.mp4', route => route.fulfill({
    contentType: 'audio/wav', headers: { 'Accept-Ranges': 'bytes' },
    body: silentTrack(route.request().url().includes('-v1') ? 2 : 4),
  }))
  await page.goto('/comic/film?episode=ep')
  const compare = page.getByRole('button', { name: '对比成片' })
  await expect(compare).toBeVisible({ timeout: 3500 })
  await page.getByRole('button', { name: '更早的一版' }).click()
  await page.getByRole('button', { name: '更早的一版' }).click()
  await compare.click()
  const modal = page.getByRole('dialog', { name: /成片对比/ })
  const videos = modal.locator('video')
  await expect(videos).toHaveCount(2)
  await expect(videos.last()).toHaveAttribute('src', /c1-v1/)
  await expect(page.locator('.sh-pv-ver video')).toHaveJSProperty('paused', true)
  const seek = modal.getByRole('slider', { name: '同步进度' })
  await expect(seek).toHaveAttribute('max', '2')
  await seek.focus()
  await seek.press('ArrowRight')
  await expect(videos.first()).toHaveJSProperty('currentTime', 0.1)
  await expect(videos.last()).toHaveJSProperty('currentTime', 0.1)
  await modal.getByRole('button', { name: '听历史版' }).click()
  await expect(videos.first()).toHaveJSProperty('muted', true)
  await expect(videos.last()).toHaveJSProperty('muted', false)
  await modal.getByRole('button', { name: '半速播放' }).click()
  await modal.getByRole('button', { name: '同步播放' }).click()
  await expect(videos.last()).toHaveJSProperty('playbackRate', 0.5)
  await expect.poll(() => videos.first().evaluate((v: HTMLVideoElement) => v.currentTime)).toBeGreaterThan(0.22)
  await modal.getByRole('button', { name: '同步暂停' }).click()
  const positions = await videos.evaluateAll((items: HTMLVideoElement[]) => items.map(v => v.currentTime))
  expect(Math.abs(positions[0] - positions[1])).toBeLessThan(0.08)
  await modal.getByRole('combobox', { name: '对比历史版本' }).selectOption('c1-v0')
  await expect(videos.last()).toHaveAttribute('src', /c1-v0/)
  await expect(seek).toHaveAttribute('max', '4')
  await expect(videos.first()).toHaveJSProperty('paused', true)
  await page.keyboard.press('Escape')
  await expect(modal).toHaveCount(0)
  await expect(compare).toBeFocused()
  await expect(page.locator('.sh-pv-ver video')).toHaveAttribute('src', /c1-v1/)
  await page.getByRole('button', { name: '下一个片段' }).click()
  await page.getByRole('button', { name: '下一个片段' }).click()
  await expect(compare).toHaveCount(0)
  expect(writes).toEqual([])
})

test('a broken comparison video can be retried without leaving the dialog', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 })
  await withThreeClips(page)
  let broken = true
  await page.route('**/c1*.mp4', route => broken && route.request().url().includes('-v0')
    ? route.fulfill({ status: 404 })
    : route.fulfill({ contentType: 'audio/wav', headers: { 'Accept-Ranges': 'bytes' }, body: silentTrack(3) }))
  await page.goto('/comic/film?episode=ep')
  const compare = page.getByRole('button', { name: '对比成片' })
  await expect(compare).toBeVisible({ timeout: 3500 })
  await compare.click()
  const modal = page.getByRole('dialog', { name: /成片对比/ })
  await expect(modal.getByRole('alert')).toContainText('历史版')
  await expect(modal.getByRole('button', { name: '同步播放' })).toBeDisabled()
  expect(await modal.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  broken = false
  await modal.getByRole('button', { name: '重试' }).click()
  await expect(modal.getByRole('button', { name: '同步播放' })).toBeEnabled()
  await expect(modal.getByRole('alert')).toHaveCount(0)
})

test('switching clips hides previously loaded versions while the new history is slow', async ({ page }) => {
  await withThreeClips(page)
  let release!: () => void
  const hold = new Promise<void>(resolve => { release = resolve })
  await page.route('**/clips/c2/render-versions', async route => {
    await hold
    return route.fallback()
  })
  try {
    await page.goto('/comic/film?episode=ep')
    const older = page.getByRole('button', { name: '更早的一版' })
    await expect(older).toBeEnabled()
    await page.getByRole('button', { name: '下一个片段' }).click()
    await expect(page).toHaveURL(/clip=c2/)
    await expect(older).toBeDisabled({ timeout: 1500 })
    await expect(page.locator('.sh-pv-ver-nav')).toContainText('2/2')
    release()
    await older.click()
    await expect(page.locator('.sh-pv-ver video')).toHaveAttribute('src', /c2-v0/)
  } finally {
    release()
  }
})

test('restoring a prompt is opt-in separately for each previewed version', async ({ page }) => {
  await withThreeClips(page)
  await page.goto('/comic/film?episode=ep')
  const older = page.getByRole('button', { name: '更早的一版' })
  await older.click()
  const withPrompt = page.getByRole('checkbox', { name: '同时恢复当时的提示词' })
  await withPrompt.check()
  await older.click()
  await expect(page.locator('.sh-pv-ver video')).toHaveAttribute('src', /c1-v1/)
  await expect(withPrompt).not.toBeChecked({ timeout: 1200 })
  await expect(page.locator('.sf-preview-column .sf-player video')).toHaveCount(0)
})

test('a clip without a current video can preview its only historical version', async ({ page }) => {
  await withThreeClips(page, false)
  await page.goto('/comic/film?episode=ep&clip=c3')
  const older = page.getByRole('button', { name: '更早的一版' })
  await expect(older).toBeEnabled({ timeout: 2500 })
  await older.click()
  await expect(page.locator('.sh-pv-ver video')).toHaveAttribute('src', /c3-v0/)
  await expect(page.locator('.sh-pv-ver-nav')).toContainText('1/1')
})

test('the overview skips history and switching clips cancels the previous slow read', async ({ page }) => {
  await withThreeClips(page)
  let release!: () => void
  const hold = new Promise<void>(resolve => { release = resolve })
  let reads = 0
  let canceled = 0
  page.on('requestfailed', request => {
    if (request.url().endsWith('/clips/c1/render-versions')) canceled++
  })
  await page.route('**/clips/c1/render-versions', async route => {
    reads++
    await hold
    return route.fallback()
  })
  try {
    await page.goto('/comic/film')
    const card = page.locator('.sh-sb-card').first()
    await expect(card).toBeVisible()
    expect(reads).toBe(0)
    await card.click()
    await expect.poll(() => reads).toBe(1)
    await page.getByRole('button', { name: '下一个片段' }).click()
    await expect(page.getByRole('button', { name: '更早的一版' })).toBeEnabled()
    release()
    await expect.poll(() => canceled, { timeout: 2000 }).toBe(1)
    await expect(page.locator('.sh-pv-ver-nav')).toContainText('2/2')
  } finally {
    release()
  }
})

test('an unconfigured channel does not allow a video to enter the queue', async ({ page }) => {
  await workspace(page)
  await page.route('**/models/available?scene=video_generation', route => route.fulfill({ json: {
    models: [{ name: '未配置渠道', model_str: 'demo:video', provider_key: 'demo', available: false }],
  } }))
  await page.goto('/comic/film?episode=ep')
  await expect(page.getByRole('button', { name: '先配置视频模型' })).toBeVisible({ timeout: 3000 })
  await expect(page.locator('.sf-player')).toContainText('配置视频模型')
  await page.getByRole('button', { name: '先配置视频模型' }).click()
  await expect(page.locator('.sh-ws-issue')).toContainText('还没有可用的视频模型')
})

test('preview shows queued work instead of suggesting another submission', async ({ page }) => {
  const render = { id: 'movie', domain: 'comic', status: 'pending', task_type: 'render_fragment',
    payload: { ...payload, fragment_id: 'f', mode: 'video' } }
  await workspace(page, [render])
  await page.goto('/comic/film?episode=ep')
  await expect(page.getByRole('button', { name: /停止出片/ }).first()).toBeVisible()
  await expect(page.locator('.sf-player')).toContainText('已提交', { timeout: 2000 })
  await expect(page.locator('.sf-player')).not.toContainText('「生成视频」')
})

test('failed selection searches causes and retries only checked visible failures without extending the chain', async ({ page }, testInfo) => {
  await workspace(page)
  const items = [1, 2, 3, 4, 5, 6].map(i => ({ ...payload, id: 'f' + i, index: i, clip_index: 4 * i,
    clip_id: 'c' + i, duration_sec: 4, body: '列车驶过站台，林川抬头。', status: i === 2 ? 'ready' : 'failed_hard' }))
  const clips = items.map(f => ({ ...clip, id: f.clip_id, index: f.clip_index, version: f.index + 2,
    title: ['站台远景', '列车进站', '林川回望', '广播响起', '离开站台', '站外街景'][f.index - 1],
    source_segment_ids: [f.id], prompt_stale: f.index === 5, video_status: f.index === 2 ? 'ready' : 'failed',
    render_failure: f.index === 4 ? { reason: '等待渠道回执', kind: 'generation' } : null }))
  await page.route('**/episodes/ep/fragments', r => r.fulfill({ json: { episode: { id: 'ep', index: 1 }, items, clips } }))
  await page.route(/\/tasks\?.*status=failed/, r => r.fulfill({ json: { items: [
    { ...task, task_type: 'render_episode', status: 'failed', result: { video_failures: [
      { clip_id: 'c1', error: '上游服务暂时不可用' }, { clip_id: 'c3', error: '上游处理超时' },
      { clip_id: 'c5', error: '镜头时长不足' }, { clip_id: 'c6', error: '参考图分辨率超限' },
    ] } },
    { ...task, task_type: 'render_fragment', status: 'failed', payload: { ...payload, fragment_id: 'f4' },
      result: { video_submission_pending: 't4', failure: { reason: '未收到回执', next_step: '直接重试' } } },
  ] } }))
  const submissions: unknown[] = []
  await page.route('**/episodes/ep/render', r => {
    submissions.push(r.request().postDataJSON())
    return r.fulfill({ json: { task: { ...task, task_type: 'render_fragment', payload: { ...payload, fragment_ids: ['f1', 'f3'] } } } })
  })
  await page.goto('/comic/film?episode=ep&clip=c1')
  await page.getByRole('button', { name: '第 1 集 5 个片段出片失败' }).click()
  const dialog = page.getByRole('dialog', { name: /查找片段/ })
  await expect(dialog).toContainText('上游处理超时')
  const search = dialog.getByRole('searchbox')
  await dialog.getByRole('checkbox', { name: '全选结果' }).check()
  const sizes = [[1366, 768], [375, 667], [320, 568], [568, 320], [414, 320]]
  for (const [width, height] of sizes) {
    await page.setViewportSize({ width, height })
    await page.screenshot({ path: testInfo.outputPath('failures-' + width + '.png'), animations: 'disabled' })
  }
  await expect(dialog.getByRole('button', { name: '定位片段 04' })).toContainText('避免重复提交', { timeout: 1800 })
  await expect(dialog.getByRole('button', { name: '仅重试 3 段' })).toBeEnabled()
  await search.fill('上游')
  await expect(dialog.getByRole('button', { name: /定位片段/ })).toHaveCount(2)
  const retry = dialog.getByRole('button', { name: '仅重试 2 段' })
  for (const [width, height] of sizes) {
    await page.setViewportSize({ width, height })
    await page.screenshot({ path: testInfo.outputPath('retry-' + width + '.png'), animations: 'disabled' })
    await expect(retry).toBeInViewport({ ratio: 0.98 })
    await expect(dialog.getByRole('button', { name: '定位片段 01' })).toBeInViewport({ ratio: 0.9 })
    expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
  }
  await retry.click()
  const ask = page.locator('.sf-ask-mask')
  await expect(ask).toContainText('片段 01、03')
  await expect(ask).toContainText('生成额度')
  await page.screenshot({ path: testInfo.outputPath('retry-confirm.png'), animations: 'disabled' })
  await expect(ask.getByRole('radio')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(ask).toHaveCount(0)
  await expect(search).toHaveValue('上游')
  await expect(retry).toBeEnabled()
  await expect(retry).toBeFocused()
  expect(submissions).toEqual([])
  await retry.click()
  await ask.getByRole('button', { name: '确认重试' }).click()
  await expect(dialog).toHaveCount(0)
  expect(submissions).toEqual([expect.objectContaining({
    fragment_ids: ['f1', 'f3'], reset: true, follow_chain: false, failed_clip_versions: { c1: 3, c3: 5 },
  })])
})

test('failed selection refreshes a recovered clip on conflict instead of repeating the request', async ({ page }) => {
  const clips = await withThreeClips(page, false)
  Object.assign(clips[0], { video_status: 'failed', version: 5 })
  await page.route(/\/tasks\?.*status=failed/, r => r.fulfill({ json: { items: [] } }))
  const posts: unknown[] = []
  await page.route('**/episodes/ep/render', r => {
    posts.push(r.request().postDataJSON())
    Object.assign(clips[0], { video_status: 'ready', video_url: '/static/done.mp4' })
    return r.fulfill({ status: 409, json: { detail: '片段已完成，请重新核对失败清单' } })
  })
  await page.goto('/comic/film?episode=ep&clip=c1')
  await page.getByRole('button', { name: '第 1 集 1 个片段出片失败' }).click()
  const dialog = page.getByRole('dialog', { name: /查找片段/ })
  await dialog.getByRole('checkbox', { name: '全选结果' }).check()
  await dialog.getByRole('button', { name: '仅重试 1 段' }).click()
  await page.locator('.sf-ask-mask').getByRole('button', { name: '确认重试' }).click()
  await expect(dialog.getByRole('button', { name: '定位片段 01' })).toHaveCount(0)
  await expect(dialog.getByRole('button', { name: '仅重试 0 段' })).toBeDisabled()
  expect(posts).toEqual([expect.objectContaining({ fragment_ids: ['f1'], failed_clip_versions: { c1: 5 }, follow_chain: false })])
})

test('history can restore the original references when the wording is unchanged but never guesses for a legacy take', async ({ page }, testInfo) => {
  const clips = await withThreeClips(page)
  await page.route('**/clips/c1/render-versions', r => r.fulfill({ json: { items: [
    { id: null, is_current: true, video_url: clips[0].video_url },
    { id: 'before', video_url: '/static/old.mp4', prompt: clip.prompt, referenced_asset_ids: ['winter'] },
    { id: 'legacy', video_url: '/static/older.mp4', prompt: clip.prompt, referenced_asset_ids: null },
  ] } }))
  const posts: string[] = []
  await page.route('**/render-versions/before/restore*', r => {
    posts.push(r.request().url())
    return r.fulfill({ json: { clip: clips[0] } })
  })
  await page.goto('/comic/film?episode=ep')
  const older = page.getByRole('button', { name: '更早的一版' })
  await older.click()
  const history = page.locator('.sh-pv-ver')
  await expect(history).toContainText('提示词相同，素材引用不同', { timeout: 2000 })
  await history.getByRole('checkbox').check()
  for (const [width, height] of [[320, 568], [414, 320], [1366, 768]]) {
    await page.setViewportSize({ width, height })
    const button = (await page.locator('.sh-pv-nav.next').boundingBox())!
    const bar = (await history.locator('.sh-pv-ver-bar').boundingBox())!
    expect(button.y + button.height).toBeLessThanOrEqual(bar.y + 1)
  }
  await page.screenshot({ path: testInfo.outputPath('restore-refs.png'), animations: 'disabled' })
  await older.click()
  await expect(history.getByRole('checkbox')).toBeDisabled()
  await expect(history.getByRole('checkbox')).not.toBeChecked()
  await page.getByRole('button', { name: '更新的一版' }).click()
  await history.getByRole('checkbox').check()
  await history.getByRole('button', { name: '设为当前' }).click()
  await expect.poll(() => posts.length).toBe(1)
  expect(posts[0]).toContain('/before/restore?with_prompt=true')
})

test('failed clips show only their own cause, including a failed fragment and a previous video on mobile', async ({ page }) => {
  await workspace(page)
  const episode = { id: 'ep', project_id: 'film', index: 1, title: '开场' }
  const items = [1, 2, 3].map(i => ({ ...payload, id: 'f' + i, index: i, clip_index: 4 * i,
    clip_id: 'c' + i, duration_sec: 4, status: i === 2 ? 'failed_hard' : 'pending' }))
  const clips = items.map(f => ({ ...clip, id: f.clip_id, index: f.clip_index, source_segment_ids: [f.id],
    video_status: f.index === 1 ? 'failed' : 'pending', video_url: f.index === 1 ? '/old.mp4' : null }))
  await page.route('**/episodes/ep/fragments', r => r.fulfill({ json: { episode, items, clips } }))
  let reads = 0
  const submissions: string[] = []
  page.on('request', req => { if (req.method() === 'POST') submissions.push(req.url()) })
  await page.route(/\/tasks\?.*status=failed/, r => {
    reads++
    if (reads === 1) return r.fulfill({ status: 503, json: { detail: '网络暂不可用' } })
    return r.fulfill({ json: { items: [
      { ...task, task_type: 'render_episode', status: 'failed', error: '整批中断',
        payload: { ...payload, fragment_ids: ['f1', 'f2', 'f3'] },
        result: { video_failures: [{ clip_id: 'c1', error: '图片分辨率超限' }] } },
      { ...task, task_type: 'render_fragment', status: 'failed', payload: { ...payload, fragment_id: 'f2' },
        result: { failure: { reason: '该渠道额度不足', next_step: '请先更换渠道' } } },
    ] } })
  })
  await page.setViewportSize({ width: 320, height: 568 })
  await page.goto('/comic/film?episode=ep&clip=c1')
  const open = page.getByRole('button', { name: '第 1 集 2 个片段出片失败' })
  await open.click({ timeout: 3000 })
  const dialog = page.getByRole('dialog', { name: /查找片段/ })
  await dialog.getByRole('button', { name: '重新读取原因' }).click()
  const first = dialog.getByRole('button', { name: '定位片段 01' })
  const second = dialog.getByRole('button', { name: '定位片段 02' })
  await expect(first).toContainText('图片分辨率超限')
  await expect(first).not.toContainText('额度不足')
  await expect(second).toContainText('该渠道额度不足')
  await expect(second).toContainText('请先更换渠道')
  await expect(dialog).not.toContainText('整批中断')
  await expect(dialog.getByRole('button', { name: '定位片段 03' })).toHaveCount(0)
  await second.click()
  await expect(page).toHaveURL(/clip=c2/)
  await expect(page.locator('.sf-player')).toContainText('该渠道额度不足')
  await expect(page.locator('[data-clip-id="c2"] .sf-clip')).toHaveAttribute('title', /请先更换渠道/)
  expect(reads).toBe(2)
  expect(submissions.filter(url => /\/(render|prompts|retry)$/.test(url))).toEqual([])
})

test('a failed clip stays locked without being advertised as queued and a new batch clears the failure', async ({ page }) => {
  const episode = { id: 'ep', project_id: 'film', index: 1, title: '开场' }
  const items = [1, 2, 3, 4, 5, 6, 7].map(i => ({ ...payload, id: 'f' + i, index: i, clip_index: i,
    clip_id: 'c' + i, duration_sec: 4, continuity_key: i <= 5 ? 'room' : 'street' }))
  const clips = items.map(f => ({ ...clip, id: f.clip_id, index: f.index, source_segment_ids: [f.id],
    video_status: f.index === 3 ? 'failed' : 'pending' }))
  const batch = { ...task, task_type: 'render_fragment', payload: { ...payload, fragment_id: 'f2', follow_chain: true },
    result: { render_scope_ids: items.slice(1).map(f => f.id), render_children: { c2: 'a', c3: 'b', c6: 'd' },
      blocked_clip_ids: ['c4', 'c5', 'c7'], video_failures: [{ clip_id: 'c3', error: '出片失败' }] } }
  const active = { ...task, id: 'd', task_type: 'render_episode', payload: { ...payload, render_parent_id: 'job',
    fragment_ids: ['f6'] }, result: { clip_id: 'c6' }, progress: 31, stage: '正在生成视频' }
  const state = await workspace(page, [{ ...batch, result: { ...batch.result, video_failures: [] } }, active])
  await page.route('**/projects/film/script**', route => route.fulfill({ json: { episodes: [episode], summary: { title: '开场' } } }))
  await page.route('**/episodes/ep/fragments', route => route.fulfill({ json: { episode, items, clips } }))
  await page.goto('/comic/film?episode=ep&clip=c3')
  const card = (id: number) => page.locator(`[data-clip-id="c${id}"] .sf-clip`)
  const preview = page.locator('.sf-player')
  const generate = page.getByRole('button', { name: '生成视频', exact: true })
  await expect(card(3)).toContainText('排队中')
  state.tasks = [batch, active]
  await poll(page)
  await expect(card(3)).toContainText('失败')
  await expect(card(6)).toHaveAttribute('aria-label', /生成中/)
  await expect(page.getByText('第 1 集 1 个片段出片失败')).toBeVisible()
  await expect(preview).toContainText('片段 03 出片失败')
  await expect(page.locator('.sh-tl-why')).toContainText('出片失败')
  await expect(page.locator('.sh-aiadj-why')).not.toContainText('队列')
  await expect(generate).toBeDisabled()
  await card(4).click()
  await expect(preview).toContainText('片段 03 的末帧（前段出片失败）')
  await expect(card(4)).toContainText('等前镜末帧')
  await card(3).click()
  state.tasks = [{ ...batch, id: 'retry', result: { render_scope_ids: ['f3', 'f4'], render_children: {} } }]
  await poll(page)
  await expect(card(3)).toContainText('排队中')
  await expect(page.getByText('第 1 集 1 个片段出片失败')).toHaveCount(0)
  await expect(preview).toContainText('已加入队列')
  await expect(generate).toBeDisabled()
  state.tasks = []
  await poll(page)
  await expect(preview).toContainText('出片失败')
  await expect(generate).toBeEnabled()
})

test('hover previews show the reference and the selected inline look while rendering', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 })
  await workspace(page, [{ ...task, task_type: 'render_fragment', payload: { ...payload, fragment_ids: ['f'], mode: 'video' } }])
  const look = { id: 'young', label: '年轻时', url: '/comic-styles/nineties-hong-kong-film.webp' }
  const scene = { id: 'room', kind: 'scene', name: '堂屋', image_url: '/comic-styles/cinematic-realism.webp' }
  const actor = { id: 'actor', kind: 'character', name: '林逸', image_url: '/comic-styles/3d-cartoon-animation.webp', looks: [look] }
  const clips = [
    { ...clip, prompt: 'Scene: @堂屋\nCharacters: @林逸', referenced_asset_ids: ['room', 'actor'],
      video_status: 'rendering', asset_looks: { actor: { look: look.id, url: look.url } } },
    { ...clip, id: 'next', index: 2, source_segment_ids: ['f2'] },
  ]
  const episode = { id: 'ep', project_id: 'film', index: 1, title: '开场' }
  const items = clips.map(c => ({ ...payload, id: c.source_segment_ids[0], clip_id: c.id,
    index: c.index, clip_index: c.index, body: '雨后', duration_sec: 4 }))
  await page.route('**/projects/film/assets', route => route.fulfill({ json: {
    items: [scene, actor].map(a => ({ ...a, status: 'ready', episode_indexes: [1] })),
  } }))
  await page.route('**/episodes/ep/fragments', route => route.fulfill({ json: { episode, items, clips } }))
  await page.goto('/comic/film?episode=ep')
  await page.getByRole('button', { name: '完整提示词', exact: true }).click()
  await expect(page.getByRole('button', { name: /停止出片/ }).first()).toBeVisible()
  const preview = page.getByTestId('clip-reference-preview')
  const checkPreview = async (name: string, url: string) => {
    await expect(preview).toContainText(name, { timeout: 2500 })
    await expect(preview).toBeInViewport({ ratio: 0.99 })
    await expect(preview).toHaveCSS('pointer-events', 'none')
    await expect.poll(() => preview.locator('img').evaluate((img: HTMLImageElement) =>
      img.naturalWidth && img.getBoundingClientRect().width > 100 ? new URL(img.src).pathname : '')).toBe(url)
  }
  const grid = page.getByRole('list', { name: '参考图' })
  await grid.getByRole('img', { name: scene.name }).hover()
  await checkPreview(scene.name, scene.image_url)
  await page.mouse.move(4, 4)
  await expect(preview).toBeHidden()
  const inline = editor(page).locator('[data-asset-id="actor"]')
  await inline.locator('img').hover()
  await checkPreview(actor.name, look.url)
  await inline.getByRole('button', { name: '删除引用 林逸' }).hover()
  await expect(preview).toBeHidden()
  await inline.getByText('@林逸').hover()
  await checkPreview(actor.name, look.url)
  await inline.locator('img').click()
  const original = page.getByRole('dialog', { name: actor.name })
  await expect(original.getByRole('img', { name: actor.name })).toHaveAttribute('src', look.url)
  await expect(preview).toBeHidden()
  await original.getByRole('button', { name: '关闭预览' }).click()
  await grid.getByRole('img', { name: actor.name }).hover()
  await checkPreview(actor.name, look.url)
  await page.getByRole('button', { name: '下一个片段' }).press('Enter')
  await expect(page).toHaveURL(/clip=next/)
  await expect(preview).toBeHidden()
})

async function referenceLibrary(page: Page, bound = 1) {
  const state = await workspace(page)
  const assets = Array.from({ length: 24 }, (_, i) => ({
    id: 'ref-' + i, name: '物件' + i, kind: 'prop', aliases: [] as string[], episode_indexes: [1],
    image_url: '/comic-styles/cinematic-realism.webp',
  }))
  const look = { id: 'rain', label: '雨衣', url: '/comic-styles/3d-cartoon-animation.webp' }
  Object.assign(assets[20], { kind: 'character', aliases: ['船夫'], name: '老吴', looks: [look] })
  Object.assign(assets[21], { kind: 'scene', name: '渡口' })
  Object.assign(assets[22], { kind: 'character', name: '林芷', image_url: null })
  Object.assign(assets[23], { kind: 'character', name: '林风', episode_indexes: [2] })
  const ids = assets.slice(0, bound).map(a => a.id)
  state.clip = Object.assign({ ...clip }, { referenced_asset_ids: ids, asset_looks: { 'ref-20': { look: look.id, url: look.url } } })
  const writes: { prompt: string, expected_version: number }[] = []
  await page.route('**/projects/film/assets', r => r.fulfill({ json: { items: assets } }))
  await page.route('**/clips/c', r => {
    const body = r.request().postDataJSON()
    writes.push(body)
    const refs = [...new Set([...ids, ...Array.from(String(body.prompt).matchAll(/\[creative-asset:([^\]]+)\]/g), m => m[1])])]
    state.clip = Object.assign({ ...state.clip, version: state.clip.version + 1, prompt: body.prompt }, { referenced_asset_ids: refs })
    return r.fulfill({ json: { clip: state.clip } })
  })
  await page.goto('/comic/film?episode=ep')
  await expect(editor(page)).toHaveText(clip.prompt)
  const open = page.getByLabel('添加参考图', { exact: true })
  const modal = page.getByRole('dialog', { name: '选择参考素材' })
  return { writes, open, modal, search: modal.getByRole('searchbox') }
}

test('reference picker keeps freshly typed text when an image is dropped before the editor flushes', async ({ page }) => {
  const { writes } = await referenceLibrary(page)
  await editor(page).evaluate(node => {
    node.textContent = '刚刚写好的台词。'
    node.dispatchEvent(new InputEvent('input', { bubbles: true }))
    const dataTransfer = new DataTransfer()
    dataTransfer.setData('application/x-shuo-asset', 'ref-21')
    node.dispatchEvent(new DragEvent('drop', { dataTransfer, bubbles: true, cancelable: true }))
  })
  await expect.poll(() => writes.length).toBe(1)
  expect(writes[0]).toMatchObject({ prompt: '刚刚写好的台词。 渡口[creative-asset:ref-21] ', expected_version: 1 })
})

test('reference picker searches aliases, previews the chosen look and adds multiple images in one save', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 667 })
  const { open, modal, writes, search } = await referenceLibrary(page)
  await open.click()
  await expect(search).toBeInViewport({ ratio: 1 })
  await modal.getByRole('button', { name: '多选', exact: true }).click()
  await search.fill('船夫')
  const actor = modal.getByRole('menuitemcheckbox', { name: '老吴', exact: true })
  await expect(actor.locator('img')).toHaveAttribute('src', /3d-cartoon-animation/)
  await expect(actor).toContainText('雨衣')
  await actor.click()
  await expect(actor).toHaveAttribute('aria-checked', 'true')
  await search.fill('')
  await modal.getByRole('button', { name: /^场景/ }).click()
  await modal.getByRole('menuitemcheckbox', { name: '渡口' }).click()
  const apply = modal.getByRole('button', { name: '添加 2 张' })
  await expect(apply).toBeInViewport({ ratio: 1 })
  expect(writes).toEqual([])
  await modal.getByRole('button', { name: /已选 2/ }).click()
  await expect(modal.getByRole('menuitemcheckbox')).toHaveCount(2)
  await expect(modal.getByRole('menuitemcheckbox').first()).toHaveAccessibleName('老吴')
  await expect(modal.getByRole('menuitemcheckbox').last()).toHaveAccessibleName('渡口')
  await modal.getByRole('button', { name: '返回列表' }).click()
  await page.setViewportSize({ width: 568, height: 320 })
  await expect(apply).toBeInViewport({ ratio: 1 })
  await expect(modal.getByRole('menuitemcheckbox', { name: '渡口' })).toBeInViewport()
  await apply.click()
  await expect(modal).toBeHidden()
  await expect.poll(() => writes).toEqual([{ prompt: '旧镜头 老吴[creative-asset:ref-20] 渡口[creative-asset:ref-21] ', expected_version: 1 }])
  await expect(page.getByRole('list', { name: '参考图' }).getByRole('img', { name: '渡口' })).toBeVisible()
})

test('reference picker never writes a cancelled selection and explains missing and full images', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 })
  const { open, modal, writes, search } = await referenceLibrary(page, 7)
  await open.click()
  await search.fill('林芷')
  await expect(modal.getByRole('button', { name: /为林芷补图/ })).toBeInViewport()
  await search.fill('没有这个人')
  await expect(modal).toContainText('没有匹配的素材')
  await search.press('Escape')
  await expect(search).toHaveValue('')
  await search.press('ArrowUp')
  await expect(modal.getByRole('menuitem').last()).toBeFocused()
  await page.keyboard.press('Home')
  await expect(modal.getByRole('menuitem').first()).toBeFocused()
  await modal.getByRole('button', { name: '多选', exact: true }).click()
  await modal.getByRole('menuitemcheckbox', { name: '物件7' }).click()
  await modal.getByRole('menuitemcheckbox', { name: '物件8' }).click()
  await expect(modal.getByRole('menuitemcheckbox', { name: '物件9' })).toBeDisabled()
  await expect(modal.getByRole('button', { name: '添加 2 张' })).toBeInViewport({ ratio: 1 })
  await page.keyboard.press('Escape')
  await expect(modal).toBeHidden()
  await expect(open).toBeFocused()
  expect(writes).toEqual([])
})

test('reference picker routes a missing image to its own asset without adding it to the prompt', async ({ page }) => {
  const { open, modal, writes, search } = await referenceLibrary(page)
  await open.click()
  await search.fill('林芷')
  await modal.getByRole('button', { name: '为林芷补图' }).click()
  await expect(page).toHaveURL(/asset=ref-22/)
  await expect(modal).toBeHidden()
  expect(writes).toEqual([])
})

test('reference picker keeps the draft after a failed save and only reports success after a retry', async ({ page }) => {
  const { open, modal, writes, search } = await referenceLibrary(page)
  await page.route('**/clips/c', r => r.fulfill({ status: 503, json: { detail: '保存暂不可用' } }), { times: 1 })
  await open.click()
  await search.fill('渡口')
  await modal.getByRole('menuitem', { name: '渡口' }).click()
  const retry = page.getByRole('button', { name: /保存失败.*重试/ })
  await expect(retry).toBeVisible()
  await expect(editor(page)).toContainText('渡口')
  await expect(page.getByText(/已加入「渡口」/)).toHaveCount(0)
  expect(writes).toEqual([])
  await retry.click()
  await expect.poll(() => writes).toEqual([{ prompt: '旧镜头 渡口[creative-asset:ref-21] ', expected_version: 1 }])
  await expect(page.getByRole('list', { name: '参考图' }).getByRole('img', { name: '渡口' })).toBeVisible()
})

test('removing a reference while rendering saves only this clip and allows adding the asset back', async ({ page }) => {
  const state = await workspace(page, [{ ...task, task_type: 'render_fragment', payload: { ...payload, fragment_ids: ['f'], mode: 'video' } }])
  const actor = { id: '11111111-1111-4111-8111-111111111111', kind: 'character', name: '林老头', aliases: ['老爷子'],
    image_url: '/comic-styles/3d-cartoon-animation.webp' }
  const scene = { id: 'room', kind: 'scene', name: '林老头土屋堂屋', image_url: '/comic-styles/cinematic-realism.webp' }
  const token = `林老头[creative-asset:${actor.id}]`
  state.clip = Object.assign({ ...clip }, {
    prompt: `Scene: @林老头土屋堂屋\nCharacters: @林老头\n@老爷子 回头，${token}点头。`,
    referenced_asset_ids: [actor.id, scene.id], video_status: 'rendering',
  })
  await page.route('**/projects/film/assets', route => route.fulfill({ json: {
    items: [actor, scene].map(a => ({ ...a, status: 'ready', episode_indexes: [1] })),
  } }))
  const writes: unknown[] = []
  const destructive: string[] = []
  page.on('request', req => {
    if (req.method() === 'DELETE' || req.url().includes('/cancel')) destructive.push(req.url())
  })
  await page.route('**/projects/film/clips/c', route => {
    const patch = route.request().postDataJSON()
    writes.push({ method: route.request().method(), ...patch })
    const refs = patch.referenced_asset_ids ?? (patch.prompt.includes(token) ? [scene.id, actor.id] : [scene.id])
    state.clip = { ...state.clip, prompt: patch.prompt, referenced_asset_ids: refs, version: state.clip.version + 1 }
    return route.fulfill({ json: { clip: state.clip } })
  })
  await page.goto('/comic/film?episode=ep')
  const stop = page.getByRole('button', { name: /停止出片/ }).first()
  await expect(stop).toBeVisible()
  const grid = page.getByRole('list', { name: '参考图' })
  const thumb = grid.getByRole('img', { name: actor.name, exact: true })
  await thumb.hover()
  await expect(page.getByTestId('clip-reference-preview')).toContainText(actor.name)
  await grid.getByRole('button', { name: '移除参考图 林老头', exact: true }).click()
  const prompt = 'Scene: @林老头土屋堂屋\nCharacters: 林老头\n老爷子 回头，林老头点头。'
  await expect.poll(() => writes).toEqual([
    expect.objectContaining({ method: 'PATCH', prompt, expected_version: 1, referenced_asset_ids: [scene.id] }),
  ])
  await expect(thumb).toHaveCount(0)
  await expect(page.getByText('已移除参考图「林老头」，下次出片生效')).toBeVisible()
  await expect(editor(page)).toContainText('老爷子 回头，林老头点头。')
  await expect(stop).toBeVisible()
  await page.reload()
  await expect(grid.getByRole('img', { name: scene.name })).toBeVisible()
  await expect(thumb).toHaveCount(0)
  await grid.getByLabel('添加参考图').click()
  await page.getByRole('menuitem', { name: actor.name, exact: true }).click()
  await expect.poll(() => writes[1]).toMatchObject({ prompt: expect.stringContaining(token) })
  await expect(thumb).toBeVisible()
  expect(destructive).toEqual([])
  await thumb.click()
  await expect(page).toHaveURL(new RegExp('asset=' + actor.id))
})

test('removing a reference waits for the edited draft and keeps its newly bound image', async ({ page }) => {
  const state = await workspace(page)
  state.clip = Object.assign({ ...clip, prompt: '@林逸 回头。' }, { referenced_asset_ids: ['actor'] })
  const items = [
    { id: 'actor', kind: 'character', name: '林逸', image_url: '/comic-styles/3d-cartoon-animation.webp' },
    { id: 'room', kind: 'scene', name: '堂屋', image_url: '/comic-styles/cinematic-realism.webp' },
  ]
  await page.route('**/projects/film/assets', route => route.fulfill({ json: { items } }))
  const writes: unknown[] = []
  let release!: () => void
  const hold = new Promise<void>(resolve => { release = resolve })
  await page.route('**/clips/c', async route => {
    const patch = route.request().postDataJSON()
    writes.push(patch)
    if (writes.length === 1) await hold
    return route.fulfill({ json: { clip: { ...clip, referenced_asset_ids: ['actor', 'room'], ...patch, version: writes.length + 1 } } })
  })
  try {
    await page.goto('/comic/film?episode=ep')
    const draft = '雨停了，@林逸 走进 @堂屋。'
    await editor(page).fill(draft)
    await page.getByRole('button', { name: '移除参考图 林逸' }).click()
    await expect.poll(() => writes).toEqual([{ prompt: draft, expected_version: 1 }])
    release()
    await expect.poll(() => writes[1]).toMatchObject({
      prompt: '雨停了，林逸 走进 @堂屋。', expected_version: 2, referenced_asset_ids: ['room'],
    })
    const grid = page.getByRole('list', { name: '参考图' })
    await expect(grid.getByRole('img', { name: '堂屋' })).toBeVisible()
    await expect(grid.getByRole('img', { name: '林逸' })).toHaveCount(0)
  } finally {
    release()
  }
})

test('full prompt matches plain @ names to inline images and keeps the original text when switching clips', async ({ page }) => {
  await workspace(page)
  const assets = [
    ['scene', '林老头土屋堂屋', 'cinematic-realism'],
    ['character', '林逸', '3d-cartoon-animation'],
    ['character', '林老头', '3d-cartoon-miniature'],
    ['prop', '两张百元钞票', '3d-blind-box-paint'],
    ['prop', '茴香豆碟', '3d-digital-sculpture'],
    ['scene', '街口', 'hong-kong-cinema'],
  ].map(([kind, name, image], i) => ({
    id: 'asset-' + i, kind, name, image_url: `/comic-styles/${image}.webp`, status: 'ready', episode_indexes: [1],
  }))
  const prompt = 'Scene: @林老头土屋堂屋\nCharacters: @林逸, @林老头\nObjects: @两张百元钞票, @茴香豆碟\n镜头缓慢推进。<d>[Chinese]刚刚@林逸了，\n我在@街口等他。</d>'
  const look = { id: 'young', label: '年轻时', url: '/comic-styles/nineties-hong-kong-film.webp' }
  const first = { ...clip, prompt, referenced_asset_ids: assets.slice(0, 5).map(a => a.id),
    asset_looks: { [assets[1].id]: { look: look.id, url: look.url } } }
  const next = { ...clip, id: 'next', index: 2, source_segment_ids: ['f2'], prompt: 'Scene: @街口', referenced_asset_ids: [assets[5].id] }
  const episode = { id: 'ep', project_id: 'film', index: 1, title: '开场' }
  const items = [first, next].map(c => ({ ...payload, id: c.source_segment_ids[0], clip_id: c.id,
    index: c.index, clip_index: c.index, body: '雨后', duration_sec: 4 }))
  // 素材顺序与正文相反，并让较短的「林老头」排在「林老头土屋堂屋」之前。
  await page.route('**/projects/film/assets', route => route.fulfill({ json: {
    items: assets.map((a, i) => i === 1 ? { ...a, looks: [look] } : a).reverse(),
  } }))
  await page.route('**/episodes/ep/fragments', route => route.fulfill({ json: { episode, items, clips: [first, next] } }))
  const writes: string[] = []
  await page.route('**/clips/c', route => {
    first.prompt = route.request().postDataJSON().prompt
    writes.push(first.prompt)
    return route.fulfill({ json: { clip: { ...first, version: 2 } } })
  })
  await page.goto('/comic/film?episode=ep')
  await page.getByRole('button', { name: '完整提示词', exact: true }).click()
  const input = editor(page)
  const images = input.locator('img')
  const loadedImages = () => images.evaluateAll(els => els.map(el => {
    const img = el as HTMLImageElement
    return img.naturalWidth && img.getClientRects().length ? new URL(img.src).pathname : ''
  }))
  await expect(input).toContainText('镜头缓慢推进。')
  await expect.poll(loadedImages).toEqual(assets.slice(0, 5).map((a, i) => i === 1 ? look.url : a.image_url))
  for (const asset of assets.slice(0, 5)) await expect(input).toContainText('@' + asset.name)
  await input.press('Control+a')
  expect(await page.evaluate(() => window.getSelection()?.toString())).toBe(prompt)
  await page.keyboard.press('Control+End')
  await page.keyboard.insertText('停在桌面。')
  await page.getByRole('button', { name: '下一个片段' }).click()
  await expect.poll(() => writes).toEqual([prompt + '停在桌面。'])
  await expect(input).toContainText('@街口')
  await expect.poll(loadedImages).toEqual([assets[5].image_url])
})

for (const [width, height] of [[1280, 720], [375, 667]]) {
  test(`expanded editor keeps the latest text and saves before navigating at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height })
    const clips = await withThreeClips(page, false)
    clips[1].prompt = '进站'
    const writes: string[] = []
    const submissions: string[] = []
    page.on('request', req => { if (req.url().endsWith('/render')) submissions.push(req.url()) })
    await page.route('**/clips/c1', r => {
      const { prompt } = r.request().postDataJSON()
      writes.push(prompt)
      if (writes.length === 1) return r.fulfill({ status: 503, json: { detail: '暂时无法保存' } })
      Object.assign(clips[0], { prompt, version: writes.length })
      return r.fulfill({ json: { clip: clips[0] } })
    })
    await page.goto('/comic/film?episode=ep')
    const input = editor(page)
    await expect(input).toHaveText(clip.prompt)
    await expect(input).toHaveCSS('resize', 'none')
    await expect(input).toHaveCSS('overflow-y', 'auto')
    const before = (await input.boundingBox())!
    await page.getByRole('button', { name: '展开编辑' }).click({ timeout: 2200 })
    const after = (await input.boundingBox())!
    expect(after.height).toBeGreaterThan(before.height + 100)
    if (width > 760) expect(after.width).toBeGreaterThan(before.width * 1.5)
    await expect(page.locator('.sf-preview-column')).toBeHidden()
    await expect(page.locator('.sf-timeline')).toBeHidden()
    await expect(page.getByRole('button', { name: '收起编辑' })).toBeInViewport()
    await input.fill('旅客看向站牌。')
    await page.getByRole('button', { name: '编辑下一片段' }).click()
    await expect(page.getByRole('button', { name: /保存失败.*重试/ })).toBeVisible()
    await expect(input).toHaveText('旅客看向站牌。')
    await input.fill('旅客看向站牌，收起车票。')
    await input.press('Control+s')
    await expect.poll(() => writes, { timeout: 750 }).toEqual(['旅客看向站牌。', '旅客看向站牌，收起车票。'])
    await page.getByRole('button', { name: '编辑下一片段' }).click()
    await expect(input).toHaveText('进站')
    await page.getByRole('button', { name: '编辑上一片段' }).click()
    await expect(input).toHaveText('旅客看向站牌，收起车票。')
    await input.press('Escape')
    await expect(page.locator('.sf-timeline')).toBeVisible()
    await expect(page.getByRole('button', { name: '展开编辑' })).toBeFocused()
    expect(writes).toHaveLength(2)
    expect(submissions).toEqual([])
  })
}

test('expanded editor protects a pending shot edit from navigation and generation until the user finishes', async ({ page }) => {
  const clips = await withThreeClips(page, false)
  clips[0].shots = [{ visual_content: '雨中等车', performance_flow: '拾起车票 → 起身', sound_environment: '雨声' }]
  const starts: string[] = []
  page.on('request', req => { if (req.method() === 'POST' && /\/(render|prompts|shots\/edit)$/.test(req.url())) starts.push(req.url()) })
  await page.goto('/comic/film?episode=ep')
  await page.getByRole('button', { name: '展开编辑' }).click()
  await page.getByRole('button', { name: '修改画面' }).click()
  const edit = page.getByRole('textbox', { name: '修改画面' })
  await edit.fill('雨中跑向站台')
  await page.getByRole('button', { name: '编辑下一片段' }).click()
  await expect(edit).toHaveValue('雨中跑向站台', { timeout: 1800 })
  await page.getByRole('button', { name: '完整提示词' }).click()
  await expect(edit).toBeFocused()
  await page.getByRole('button', { name: '收起编辑' }).click()
  await page.getByRole('button', { name: '生成视频', exact: true }).click()
  await expect(page.locator('.sf-ask')).toHaveCount(0)
  await expect(edit).toHaveValue('雨中跑向站台')
  await edit.press('Escape')
  await expect(page.locator('.sh-shots')).toContainText('拾起车票 → 起身')
  await expect(page.locator('.sh-shots')).toContainText('雨声')
  await page.getByRole('button', { name: '展开编辑' }).click()
  await page.getByRole('button', { name: '编辑下一片段' }).click()
  await expect(page).toHaveURL(/clip=c2/)
  expect(starts).toEqual([])
})

test('editing again during autosave submits the latest draft once before confirming generation', async ({ page }) => {
  await workspace(page)
  const saved: string[] = []
  let release!: () => void
  const hold = new Promise<void>(resolve => { release = resolve })
  await page.route('**/clips/c', async route => {
    const { prompt } = route.request().postDataJSON()
    saved.push(prompt)
    if (saved.length === 1) await hold
    return route.fulfill({ json: { clip: { ...clip, prompt, version: saved.length + 1 } } })
  })
  try {
    await page.goto('/comic/film?episode=ep')
    await expect(editor(page)).toHaveText(clip.prompt)
    await editor(page).fill('街灯亮起')
    await expect.poll(() => saved).toEqual(['街灯亮起'])
    await editor(page).fill('街灯逐盏亮起')
    await page.getByRole('button', { name: '生成视频', exact: true }).click()
    release()
    await expect(page.getByRole('button', { name: '仍然生成' })).toBeVisible({ timeout: 3500 })
    expect(saved).toEqual(['街灯亮起', '街灯逐盏亮起'])
  } finally {
    release()
  }
})

test('a failed autosave keeps the draft and waits for an edit or explicit retry', async ({ page }) => {
  await workspace(page)
  let writes = 0
  await page.route('**/clips/c', route => {
    if (++writes === 1) return route.fulfill({ status: 503, json: { detail: '暂时无法保存' } })
    return route.fulfill({ json: { clip: { ...clip, prompt: route.request().postDataJSON().prompt, version: 2 } } })
  })
  await page.goto('/comic/film?episode=ep')
  await expect(editor(page)).toHaveText(clip.prompt)
  await editor(page).fill('远处有微光')
  const retry = page.getByRole('button', { name: /保存失败.*重试/ })
  await expect(retry).toBeVisible({ timeout: 3200 })
  await expect(editor(page)).toHaveText('远处有微光')
  await retry.click()
  await expect(retry).toHaveCount(0)
  await expect.poll(() => writes).toBe(2)
})

for (const destination of ['clip', 'episode', 'linked clip', 'linked episode']) {
  test(`switching ${destination} keeps the prompt editable when its save fails`, async ({ page }) => {
    await workspace(page)
    const first = { id: 'ep', project_id: 'film', index: 1, title: '开场' }
    const second = { ...first, id: 'ep2', index: 2, title: '夜景' }
    const fragment = { ...payload, id: 'f', index: 1, clip_index: 1, clip_id: 'c', duration_sec: 4 }
    const next = { ...clip, id: 'next', index: 2, source_segment_ids: ['f2'], prompt: '第二个镜头' }
    await page.route('**/projects/film/script', route => route.fulfill({ json: { episodes: [first, second], characters: [] } }))
    await page.route('**/episodes/ep/fragments', route => route.fulfill({ json: {
      episode: first, items: [fragment, { ...fragment, id: 'f2', index: 2, clip_index: 2, clip_id: 'next' }], clips: [clip, next],
    } }))
    await page.route('**/episodes/ep2/fragments', route => route.fulfill({ json: {
      episode: second, items: [{ ...fragment, episode_id: 'ep2', id: 'f3', clip_id: 'c3' }],
      clips: [{ ...clip, id: 'c3', source_segment_ids: ['f3'], prompt: '夜色降临' }],
    } }))
    let online = false
    const writes: string[] = []
    await page.route('**/clips/c', route => {
      const prompt = route.request().postDataJSON().prompt
      writes.push(prompt)
      return online ? route.fulfill({ json: { clip: { ...clip, prompt, version: 2 } } })
        : route.fulfill({ status: 503, json: { detail: '暂时无法保存' } })
    })
    const change = async () => {
      if (destination.startsWith('linked')) {
        return page.evaluate(url => {
          history.pushState({}, '', url)
          window.dispatchEvent(new PopStateEvent('popstate'))
        }, destination === 'linked clip' ? '?episode=ep&fragment=f2' : '?episode=ep2&clip=c3')
      }
      if (destination === 'clip') return page.getByRole('button', { name: '下一个片段' }).click()
      await page.locator('.sh-ws-ep button').click()
      await page.getByRole('option', { name: /夜景/ }).click()
    }
    await page.goto('/comic/film?episode=ep')
    await expect(editor(page)).toHaveText(clip.prompt)
    await editor(page).fill('灯光逐渐变暗')
    await change()
    await expect(page.getByRole('button', { name: /保存失败.*重试/ })).toBeVisible({ timeout: 2000 })
    await expect(editor(page)).toHaveText('灯光逐渐变暗')
    if (destination.startsWith('linked')) await expect(page).toHaveURL(/episode=ep&clip=c$/, { timeout: 2000 })
    expect(writes).toEqual(['灯光逐渐变暗'])
    online = true
    await editor(page).fill('灯光逐渐熄灭')
    await change()
    await expect(editor(page)).toHaveText(destination.endsWith('clip') ? next.prompt : '夜色降临')
    expect(writes.filter(value => value === '灯光逐渐熄灭')).toHaveLength(1)
  })
}

test('a slow voice catalogue does not block the video editor', async ({ page }) => {
  await workspace(page)
  let release!: () => void
  const hold = new Promise<void>(resolve => { release = resolve })
  await page.route('**/projects/film/voices', async route => {
    await hold
    return route.fulfill({ json: { items: [] } })
  })
  try {
    await page.goto('/comic/film?episode=ep')
    await expect(editor(page)).toHaveText(clip.prompt, { timeout: 3500 })
  } finally {
    release()
  }
})

async function promptHistory(page: Page, prompt = '当前项目稿', older = '车站远景', version = 3) {
  const state = await workspace(page)
  state.clip = { ...clip, prompt, version }
  const reads: number[] = []
  await page.route('**/clips/c/versions', route => {
    reads.push(state.clip.version)
    return route.fulfill({ json: { version: state.clip.version, items: [
      { id: null, is_current: true, prompt: state.clip.prompt, referenced_asset_ids: [] },
      { id: 'old', is_current: false, prompt: '林逸走出车站。', referenced_asset_ids: [] },
      { id: 'older', is_current: false, prompt: older, referenced_asset_ids: [] },
    ] } })
  })
  await page.goto('/comic/film?episode=ep')
  await expect(editor(page)).toHaveText(prompt)
  const open = async () => {
    await page.getByTitle(/更多操作（复制/).click()
    await page.getByRole('option', { name: '提示词历史版本' }).click()
  }
  const dialog = page.getByRole('dialog', { name: '视频提示词 · 历史版本' })
  return { state, reads, open, dialog, restore: dialog.getByRole('button', { name: '换回这版' }) }
}

test('prompt history waits for the latest edit to finish saving before reading versions', async ({ page }) => {
  const { state, open, reads, dialog } = await promptHistory(page, '站台', '车厢', 2)
  let release!: () => void
  const hold = new Promise<void>(resolve => { release = resolve })
  const writes: unknown[] = []
  await page.route('**/clips/c', async route => {
    const body = route.request().postDataJSON()
    writes.push(body)
    await hold
    state.clip = { ...state.clip, version: 3, prompt: body.prompt }
    return route.fulfill({ json: { clip: state.clip } })
  })
  const draft = '林逸在站台上抬起手。'
  await editor(page).fill(draft)
  try {
    await open()
    await expect.poll(() => writes).toEqual([{ prompt: draft, expected_version: 2 }])
    expect(reads).toEqual([])
  } finally { release() }
  await expect(dialog.locator('pre').filter({ hasText: draft })).toHaveCount(1)
  expect(reads).toEqual([3])
})

test('prompt history requires another explicit restore after a version conflict and reload', async ({ page }) => {
  const { state, open, reads, dialog, restore } = await promptHistory(page)
  const writes: unknown[] = []
  await page.route('**/clips/c/versions/old/restore', route => {
    writes.push(route.request().postDataJSON())
    if (writes.length === 1) {
      state.clip = { ...state.clip, version: 4, prompt: '另一窗口保存的新镜头' }
      return route.fulfill({ status: 409, json: { detail: '当前稿已更新，请重新核对后再换回。' } })
    }
    state.clip = { ...state.clip, version: 5, prompt: '林逸走出车站。' }
    return route.fulfill({ json: { clip: state.clip } })
  })
  await open()
  await restore.click()
  await expect(dialog).toContainText('当前稿已更新')
  await dialog.getByRole('button', { name: '重新读取' }).click()
  await expect(dialog.locator('pre').filter({ hasText: '另一窗口保存的新镜头' })).toBeVisible()
  expect(reads).toEqual([3, 4])
  expect(writes).toEqual([{ expected_version: 3 }])
  await restore.click()
  await expect(dialog).toBeHidden()
  expect(writes).toEqual([{ expected_version: 3 }, { expected_version: 4 }])
  await expect(editor(page)).toHaveText('林逸走出车站。')
})

test('prompt history navigates distant differences on mobile and restores the selected older draft', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 760 })
  const middle = Array.from({ length: 55 }, (_, i) => '镜头' + i + '，列车驶过青山。').join('\n')
  const older = '日出\n' + middle + '\n雪地'
  const { state, open, dialog, restore } = await promptHistory(page, '黄昏\n' + middle + '\n海面', older)
  const writes: unknown[] = []
  await page.route('**/clips/c/versions/older/restore', route => {
    writes.push(route.request().postDataJSON())
    state.clip = { ...state.clip, prompt: older, version: 4 }
    return route.fulfill({ json: { clip: state.clip } })
  })
  await open()
  const select = dialog.getByLabel('选择历史版本')
  await expect(select).toHaveValue('old')
  await select.selectOption('older')
  const active = dialog.locator('pre mark[aria-current=true]')
  await expect(active.filter({ hasText: '日出' })).toBeInViewport()
  await dialog.getByRole('button', { name: '下一处' }).click()
  await expect(active.filter({ hasText: '海面' })).toBeInViewport()
  await expect(active.filter({ hasText: '雪地' })).toBeInViewport()
  await dialog.getByRole('button', { name: '上一处' }).click()
  await expect(active.filter({ hasText: '日出' })).toBeInViewport()
  await restore.click()
  await expect(dialog).toBeHidden()
  expect(writes).toEqual([{ expected_version: 3 }])
  await expect(editor(page)).toHaveText(older)
})

test('a late episode refresh cannot overwrite the newly saved prompt', async ({ page }) => {
  const state = await workspace(page, [{ ...task, payload: { ...payload, clip_ids: ['next'] } }])
  await page.goto('/comic/film?episode=ep')
  await expect(editor(page)).toHaveText(clip.prompt)
  let release!: () => void
  const hold = new Promise<void>(resolve => { release = resolve })
  await page.route('**/episodes/ep/fragments', async route => {
    await hold
    const fragment = { ...payload, id: 'f', index: 1, clip_index: 1, clip_id: 'c', duration_sec: 9 }
    return route.fulfill({ json: { items: [fragment], clips: [clip] } })
  })
  await page.route('**/clips/c', route => route.fulfill({ json: {
    clip: { ...clip, version: 2, prompt: route.request().postDataJSON().prompt },
  } }))
  try {
    const stale = page.waitForRequest('**/episodes/ep/fragments')
    state.tasks = []
    await poll(page)
    await stale
    await editor(page).fill('新镜头')
    const saved = page.waitForResponse('**/clips/c')
    await editor(page).blur()
    await saved
    await expect(page.locator('.sf-prompt-saving')).toHaveCount(0)
    release()
    await expect(page.locator('.sh-ed-head')).toContainText('9s')
    await expect(editor(page)).toHaveText('新镜头', { timeout: 1500 })
  } finally {
    release()
  }
})

test('a completed prompt unlocks and refreshes once while the next clip is still running', async ({ page }) => {
  const state = await workspace(page, [task])
  await page.goto('/comic/film?episode=ep')
  await expect(page.locator('.sf-prompt-loading')).toBeVisible()
  const before = state.reads
  state.clip = { ...clip, prompt: '灯光落在窗台上', version: 2 }
  state.tasks = [{ ...task, result: { done_ids: ['c'] } }]
  await poll(page)
  await expect(editor(page)).toHaveText(state.clip.prompt, { timeout: 3500 })
  expect(state.reads - before).toBe(1)
})

test('auto episode advances the prompt stage with one fragment refresh', async ({ page }) => {
  const auto = { ...task, task_type: 'auto_episode', stage: '正在写提示词 1/2',
    result: { phase: 'prompts', prompt_active_id: 'c', prompt_done_ids: [] } }
  const state = await workspace(page, [auto])
  await page.goto('/comic/film?episode=ep')
  await expect(page.locator('.sf-prompt-loading')).toBeVisible()
  const before = state.reads
  state.clip = { ...clip, prompt: '镜头移向远处', version: 2 }
  state.tasks = [{ ...auto, stage: '正在写提示词 2/2',
    result: { phase: 'prompts', prompt_active_id: 'next', prompt_done_ids: ['c'] } }]
  await poll(page)
  await expect(editor(page)).toHaveText(state.clip.prompt, { timeout: 3500 })
  expect(state.reads - before).toBe(1)
})

test('clip progress receives new estimates and stages without refreshing the episode', async ({ page }) => {
  const render = { ...task, task_type: 'render_fragment', payload: { ...payload, fragment_id: 'f', mode: 'video' },
    progress: 35, stage: '正在生成视频', result: { progress_phase: { kind: 'sample' }, progress_eta_sec: 120 } }
  const state = await workspace(page, [render])
  await page.goto('/comic/film?episode=ep')
  const progress = page.locator('.sf-clip-progress')
  await expect(progress).toHaveAttribute('aria-valuetext', /2 分钟/, { timeout: 3000 })
  const before = state.reads
  state.tasks = [{ ...render, result: { ...render.result, progress_slow: true } }]
  await poll(page)
  await expect(progress).toHaveAttribute('aria-valuetext', /比预计慢/, { timeout: 2500 })
  state.tasks = [{ ...render, progress: 86, stage: '正在解码视频' }]
  await poll(page)
  await expect(progress).toHaveAttribute('aria-valuenow', '86', { timeout: 3000 })
  await expect(progress).toHaveAttribute('aria-valuetext', /正在解码视频/)
  expect(state.reads).toBe(before)
})

test('simultaneous task completion and batch progress share one fragment refresh', async ({ page }) => {
  const other = { ...task, id: 'other', payload: { ...payload, clip_ids: ['next'] } }
  const state = await workspace(page, [task, other])
  await page.goto('/comic/film?episode=ep')
  await expect(page.locator('.sf-prompt-loading')).toBeVisible()
  const before = state.reads
  state.clip = { ...clip, prompt: '窗台上的雨滴', version: 2 }
  state.tasks = [{ ...task, result: { done_ids: ['c'] } }]
  await poll(page)
  await expect(editor(page)).toHaveText(state.clip.prompt, { timeout: 3500 })
  expect(state.reads - before).toBe(1)
})

test('one slow task detail does not hide another failed generation', async ({ page }) => {
  const state = await workspace(page, [task, { ...task, id: 'slow' }])
  let release!: () => void
  const hold = new Promise<void>(resolve => { release = resolve })
  await page.route('**/tasks/slow', async route => {
    await hold
    return route.fulfill({ json: { task: { ...task, id: 'slow', status: 'succeeded' } } })
  })
  await page.route('**/tasks/job', route => route.fulfill({ json: {
    task: { ...task, status: 'failed', error: '分镜素材暂时不可用' },
  } }))
  try {
    await page.goto('/comic/film?episode=ep')
    await expect(page.locator('.sf-prompt-loading')).toBeVisible()
    state.tasks = []
    await poll(page)
    await expect(page.locator('.sh-ws-issue')).toContainText('分镜素材暂时不可用', { timeout: 3500 })
  } finally {
    release()
  }
})

async function promptRetry(page: Page, options: { extra?: number; conflict?: boolean; hold?: Promise<void>; edited?: boolean } = {}) {
  const items = [
    { id: 'next', index: 2, title: '站台', version: 4, reason: '缺少对白', edited: false },
    { id: 'c3', index: 3, title: '夜景', version: 2, reason: '', edited: !!options.edited },
    ...Array.from({ length: options.extra ?? 0 }, (_, i) => ({
      id: 'c' + (i + 4), index: i + 4, title: '雨夜候车厅', version: 1, reason: '', edited: false,
    })),
  ]
  const running = { ...task, payload: { ...payload, clip_ids: ['c', ...items.map(it => it.id)],
    instruction: '保留口型', model_str: 'demo:text', ratio: '9:16' } }
  const state = await workspace(page, [running])
  const reads: number[] = []
  const writes: unknown[] = []
  await page.route('**/tasks/job', route => route.fulfill({ json: { task: {
    ...running, status: 'failed', error: '片段 02 缺少对白',
    result: { done_ids: ['c', 'next'], prompt_failures: { next: '缺少对白' } },
  } } }))
  await page.route('**/tasks/job/prompt-retry', async route => {
    if (route.request().method() === 'GET') {
      reads.push(items[0].version)
      return route.fulfill({ json: { episode_index: 1, completed: 1, removed: 0, items } })
    }
    const body = route.request().postDataJSON()
    writes.push(body)
    if (options.conflict && writes.length === 1) {
      items[0] = { ...items[0], version: 5, reason: '对白位置已变化' }
      return route.fulfill({ status: 409, json: { detail: '片段或提示词已更新，请重新核对后再提交' } })
    }
    await options.hold
    const retry = { ...running, id: 'retry', payload: {
      ...running.payload, clip_ids: Object.keys(body.prompt_versions), instruction: body.instruction,
    } }
    state.tasks = [retry]
    return route.fulfill({ json: { task: retry, retried_from: task.id } })
  })
  await page.goto('/comic/film?episode=ep')
  await expect(page.locator('.sf-prompt-loading')).toBeVisible()
  state.tasks = []
  await poll(page)
  await page.locator('.sh-ws-issue').getByRole('button', { name: '核对重试' }).click()
  const dialog = page.getByRole('dialog', { name: '重试提示词' })
  const shot = (no: string) => dialog.getByRole('checkbox', { name: new RegExp('片段 ' + no) })
  const submit = (count: number) => dialog.getByRole('button', { name: '重试 ' + count + ' 段' })
  const instruction = dialog.getByRole('textbox', { name: '补充调整要求' })
  await expect(shot('02')).toBeChecked()
  return { dialog, shot, submit, instruction, reads, writes }
}

test('prompt retry keeps batch errors compact and recovers a failed scope check without sending', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 375, height: 667 })
  const ids = Array.from({ length: 18 }, (_, i) => i ? 'clip' + i : clip.id)
  const failures = Object.fromEntries(ids.map((id, i) => [id, '片段 ' + (i + 1) + '：角色对白在最后一个镜头被截断，请检查站台上的告别场景。']))
  const running = { ...task, payload: { ...payload, clip_ids: ids } }
  const state = await workspace(page, [running])
  const methods: string[] = []
  await page.route('**/tasks/job', route => route.fulfill({ json: { task: {
    ...running, status: 'failed', error: '18 个片段提示词没有生成（其余 0 个已生成）：' + Object.values(failures).join('；'),
    result: { done_ids: ids, prompt_failures: failures },
  } } }))
  await page.route('**/tasks/job/prompt-retry', route => {
    methods.push(route.request().method())
    return methods.length === 1
      ? route.fulfill({ status: 503, json: { detail: '暂时无法读取，稍后再试' } })
      : route.fulfill({ json: { episode_index: 1, completed: 0, removed: ids.length, items: [] } })
  })
  await page.goto('/comic/film?episode=ep')
  await expect(page.locator('.sf-prompt-loading')).toBeVisible()
  state.tasks = []
  await poll(page)
  const issue = page.locator('.sh-ws-issue')
  await expect(issue).toContainText('18 个片段')
  await page.screenshot({ path: testInfo.outputPath('prompt-retry-banner.png'), animations: 'disabled' })
  expect((await issue.boundingBox())!.height).toBeLessThan(175)
  await issue.getByText('查看原文').click()
  await expect(issue.locator('code')).toContainText('片段 18')
  await issue.getByRole('button', { name: '核对重试' }).click()
  const dialog = page.getByRole('dialog', { name: '重试提示词' })
  await dialog.getByRole('button', { name: '重新核对' }).click()
  await expect(dialog).toContainText('没有需要重试的片段')
  await expect(dialog.getByRole('button', { name: /重试 .* 段/ })).toHaveCount(0)
  expect(methods).toEqual(['GET', 'GET'])
})

test('prompt retry excludes completed clips, keeps the failed clip and cancels without writing', async ({ page }, testInfo) => {
  const { dialog, shot, instruction, reads, writes } = await promptRetry(page)
  await expect(shot('01')).toHaveCount(0)
  await expect(shot('03')).toBeChecked()
  await expect(dialog.getByRole('checkbox', { name: /片段 \d+/ })).toHaveCount(2)
  await expect(dialog).toContainText('缺少对白')
  await expect(instruction).toHaveValue('保留口型')
  await page.screenshot({ path: testInfo.outputPath('prompt-retry-desktop.png'), animations: 'disabled' })
  await dialog.getByRole('button', { name: '取消', exact: true }).click()
  await expect(dialog).toBeHidden()
  expect(reads).toEqual([4])
  expect(writes).toEqual([])
})

test('prompt retry requires explicit storyboard fallback if the adjustment source expired', async ({ page }) => {
  const running = { ...task, payload: { ...payload, clip_ids: ['c'], expected_version: 1,
    use_current_prompt: true, instruction: '保留第一镜' } }
  const state = await workspace(page, [running])
  const writes: unknown[] = []
  await page.route('**/tasks/job', route => route.fulfill({ json: { task: {
    ...running, status: 'failed', error: '现稿已过期',
  } } }))
  await page.route('**/tasks/job/prompt-retry', route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: {
      episode_index: 1, completed: 0, removed: 0, items: [{ id: 'c', index: 1, version: 3, can_use_current: false }],
    } })
    writes.push(route.request().postDataJSON())
    return route.fulfill({ json: { task: { ...running, id: 'retried' } } })
  })
  await page.goto('/comic/film?episode=ep')
  await expect(page.locator('.sf-prompt-loading')).toBeVisible()
  state.tasks = []
  await poll(page)
  await page.getByRole('button', { name: '核对重试' }).click()
  const dialog = page.getByRole('dialog', { name: '重试提示词' })
  const submit = dialog.getByRole('button', { name: '重试 1 段' })
  await expect(submit).toBeDisabled()
  await dialog.getByRole('checkbox', { name: /改为按分镜重写/ }).check()
  expect(writes).toEqual([])
  await submit.click()
  await expect(dialog).toBeHidden()
  expect(writes).toEqual([{ prompt_versions: { c: 3 }, instruction: '保留第一镜', use_current_prompt: false }])
})

test('prompt retry sends only the selected version and edited instruction once', async ({ page }) => {
  let release!: () => void
  const hold = new Promise<void>(resolve => { release = resolve })
  const { dialog, shot, instruction, submit, writes } = await promptRetry(page, { hold })
  const body = { prompt_versions: { next: 4 }, instruction: '保留口型，补全站台对白' }
  try {
    await shot('03').uncheck()
    await instruction.fill(body.instruction)
    await submit(1).dblclick()
    await expect.poll(() => writes).toEqual([body])
    await expect(dialog.getByRole('button', { name: '重试 1 段', disabled: false })).toHaveCount(0)
  } finally { release() }
  await expect(dialog).toBeHidden()
  expect(writes).toEqual([body])
})

test('prompt retry rechecks changed versions after 409 and waits for explicit confirmation', async ({ page }) => {
  const { dialog, submit, reads, writes } = await promptRetry(page, { conflict: true })
  const body = (next: number) => ({ prompt_versions: { next, c3: 2 }, instruction: '保留口型' })
  await submit(2).click()
  const recheck = dialog.getByRole('button', { name: '重新核对' })
  await expect(recheck).toBeVisible()
  await expect(dialog.getByRole('button', { name: '重试 2 段', disabled: false })).toHaveCount(0)
  expect(reads).toEqual([4])
  await recheck.click()
  await expect(dialog).toContainText('对白位置已变化')
  expect(reads).toEqual([4, 5])
  expect(writes).toEqual([body(4)])
  await submit(2).click()
  await expect(dialog).toBeHidden()
  expect(writes).toEqual([body(4), body(5)])
})

test('prompt retry protects manual edits on a phone and prevents overly long instructions', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 320, height: 568 })
  const { dialog, shot, submit, instruction, writes } = await promptRetry(page, { edited: true })
  await expect(shot('03')).not.toBeChecked()
  await expect(submit(1)).toBeEnabled()
  await expect(dialog).toBeInViewport({ ratio: 0.98 })
  await page.screenshot({ path: testInfo.outputPath('prompt-retry-mobile.png'), animations: 'disabled' })
  await shot('03').check()
  await instruction.fill('雨'.repeat(1001))
  await expect(submit(2)).toBeDisabled()
  await instruction.fill('雨'.repeat(1000))
  await expect(submit(2)).toBeEnabled()
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  expect(writes).toEqual([])
})

test('prompt retry keeps the last clip and confirmation reachable in short landscape', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 568, height: 320 })
  const { dialog, shot, submit, instruction, writes } = await promptRetry(page, { extra: 32 })
  await dialog.getByRole('button', { name: '关闭', exact: true }).click({ trial: true, timeout: 1500 })
  await instruction.click({ trial: true, timeout: 1500 })
  await expect(submit(34)).toBeInViewport({ ratio: 0.98 })
  const last = shot('35')
  await last.scrollIntoViewIfNeeded()
  await expect(last).toBeInViewport({ ratio: 0.95 })
  await last.uncheck()
  await expect(submit(33)).toBeInViewport({ ratio: 0.98 })
  await expect(dialog).toBeInViewport({ ratio: 0.98 })
  await page.screenshot({ path: testInfo.outputPath('prompt-retry-landscape.png'), animations: 'disabled' })
  expect(writes).toEqual([])
})

test('seeking into an unfinished preload keeps the requested position without autoplay', async ({ page }) => {
  await withThreeClips(page)
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  await page.route('**/c*.mp4', async route => {
    if (route.request().url().endsWith('c2.mp4')) await gate
    await route.fulfill({ contentType: 'audio/wav', headers: { 'Accept-Ranges': 'bytes' }, body: silentTrack(8) })
  })
  const player = page.getByLabel('分镜播放器')
  try {
    await page.goto('/comic/film?episode=ep')
    await expect(player.locator('video[src$="c2.mp4"]')).toHaveCount(1)
    const second = player.locator('.sf-fseg').nth(1)
    await second.click({ position: { x: (await second.boundingBox())!.width * 0.75, y: 4 } })
    await expect(page.locator('.sh-tl-picked')).toHaveText('片段 02')
  } finally {
    release()
  }
  const video = player.locator('video.on')
  await expect(video).toHaveAttribute('src', /c2\.mp4$/)
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.currentTime), { timeout: 2500 }).toBeGreaterThan(5.6)
  expect(await video.evaluate((v: HTMLVideoElement) => v.currentTime)).toBeLessThan(6.4)
  await expect(video).toHaveJSProperty('paused', true)
})

for (const reason of ['reload', 'conflict'] as const) {
  test('a prompt draft survives ' + reason + ' and waits for explicit review against the saved version', async ({ page }) => {
    const state = await workspace(page)
    const writes: unknown[] = []
    await page.route('**/clips/c', route => {
      if (route.request().method() === 'GET') return route.fulfill({ json: { clip: state.clip } })
      const body = route.request().postDataJSON()
      writes.push(body)
      if (body.expected_version !== state.clip.version) return route.fulfill({ status: 409, json: { detail: '提示词已更新' } })
      state.clip = { ...state.clip, version: state.clip.version + 1, prompt: body.prompt }
      return route.fulfill({ json: { clip: state.clip } })
    })
    await page.goto('/comic/film?episode=ep')
    await expect(editor(page)).toHaveText(clip.prompt)
    const draft = '雨停了，阿璃倚在车窗边。'
    state.clip = { ...clip, prompt: '另一窗口保存的分镜', version: 2 }
    await editor(page).fill(draft)
    if (reason === 'reload') await page.reload()
    const review = page.getByRole('button', { name: /核对两稿/ })
    await expect(review).toBeVisible({ timeout: 4000 })
    await expect(editor(page)).toHaveText(draft)
    await review.click()
    const dialog = page.getByRole('dialog', { name: /核对提示词/ })
    await expect(dialog).toContainText(state.clip.prompt)
    await expect(dialog).toContainText(draft)
    expect(writes).toEqual(reason === 'reload' ? [] : [{ prompt: draft, expected_version: 1 }])
    if (reason === 'reload') {
      await dialog.getByRole('button', { name: '保存本地稿' }).click()
      await expect.poll(() => writes).toEqual([{ prompt: draft, expected_version: 2 }])
    } else {
      await dialog.getByRole('button', { name: '保留项目稿' }).click()
      await expect(editor(page)).toHaveText(state.clip.prompt)
      expect(writes).toHaveLength(1)
    }
    await expect(review).toHaveCount(0)
    await page.reload()
    await expect(editor(page)).toHaveText(state.clip.prompt)
    await expect(review).toHaveCount(0)
    expect(writes).toHaveLength(1)
  })
}

test('the editor keeps line breaks from native block input and does not join speakers on reload', async ({ page }) => {
  const state = await workspace(page)
  const lines = '列车内\n\n阿澈（心声）：到站了。\n广播：请带好随身物品。'
  await page.goto('/comic/film?episode=ep')
  await expect(editor(page)).toHaveText(clip.prompt)
  await editor(page).fill(lines)
  await page.reload()
  await expect(editor(page)).toHaveText(lines)
  await page.route('**/clips/c', route => route.fulfill({ json: { clip: state.clip } }))
  await page.getByRole('button', { name: /核对两稿/ }).click()
  const preview = page.getByRole('dialog', { name: '核对提示词' }).locator('pre').last()
  expect(await preview.textContent()).toBe(lines)
})

test('a network failure during review never offers a blind overwrite and a racing update is protected', async ({ page }) => {
  const state = await workspace(page)
  const attempts: number[] = []
  let online = false
  await page.route('**/clips/c', route => {
    if (route.request().method() === 'GET') return !online
      ? route.fulfill({ status: 404, json: { detail: '片段暂不可用' } })
      : route.fulfill({ json: { clip: state.clip } })
    attempts.push(route.request().postDataJSON().expected_version)
    return route.fulfill({ status: attempts.length === 1 ? 503 : 409, json: { detail: '保存失败' } })
  })
  await page.goto('/comic/film?episode=ep')
  await expect(editor(page)).toHaveText(clip.prompt)
  const draft = '小巷雨声渐弱。'
  await editor(page).fill(draft)
  await expect(page.getByRole('button', { name: /保存失败.*重试/ })).toBeVisible()
  state.clip = { ...clip, version: 2, prompt: '远处传来一声鸟鸣。' }
  await page.reload()
  const review = page.getByRole('button', { name: /核对两稿/ })
  await review.click()
  const dialog = page.getByRole('dialog', { name: '核对提示词' })
  const save = dialog.getByRole('button', { name: '保存本地稿' })
  await expect(dialog.getByRole('alert')).toContainText('读取失败')
  await expect(save).toBeDisabled()
  online = true
  await dialog.getByRole('button', { name: '重新读取' }).click()
  await expect(dialog).toContainText(state.clip.prompt)
  state.clip = { ...clip, version: 3, prompt: '一只猫穿过街头。' }
  await save.click()
  await expect(review).toContainText('版本冲突')
  await review.click()
  await expect(dialog).toContainText(state.clip.prompt)
  await expect(dialog).toContainText(draft)
  await dialog.getByRole('button', { name: '保留项目稿' }).click()
  await expect(editor(page)).toHaveText(state.clip.prompt)
  expect(attempts).toEqual([1, 2])
})

async function episodeReel(page: Page, count = 5, gaps = true) {
  await workspace(page)
  const episode = { id: 'ep', project_id: 'film', index: 1, title: '末班列车' }
  const items = Array.from({ length: count }, (_, i) => ({
    ...payload, id: 'f' + i, index: i + 1, clip_index: i * 2 + 1, clip_id: 'c' + i, duration_sec: 6,
  }))
  const clips = items.map((item, i) => ({ ...clip, index: item.clip_index, id: item.clip_id, source_segment_ids: [item.id],
    title: i === 2 ? '车窗里的人影' : '站台上的旅客'.repeat(12), video_url: '/static/old' + i + '.mp4', video_status: 'ready' }))
  const segments = clips.map((c, i) => {
    const reason = gaps && i === 2 ? '成片文件丢失' : gaps && i === 4 ? '部分分镜未出片' : null
    return { clip_id: c.id, index: c.index, title: c.title, duration_sec: 6, ready: !reason,
      reason, stale: gaps && i === 1, parts: reason ? 0 : 1, preview_urls: reason ? [] : ['/static/reel' + i + '.mp4'] }
  })
  const missing = segments.filter(s => !s.ready).map(s => s.index)
  const plan = { episode, segments, plan_version: 'seen', total: count, ready: count - missing.length,
    missing, missing_count: missing.length, stale_count: gaps ? 1 : 0, ffmpeg_ok: true, ratio: '16:9' }
  const state = { reads: 0, plans: 0, submissions: [] as unknown[], plan, conflict: false }
  await page.route('**/episodes/ep/fragments', r => {
    state.reads++
    return r.fulfill({ json: { items, clips, episode } })
  })
  await page.route('**/episodes/ep/export-plan', r => {
    state.plans++
    return r.fulfill({ json: plan })
  })
  await page.route('**/episodes/ep/export-task', r => {
    state.submissions.push(r.request().postDataJSON())
    return state.conflict ? r.fulfill({ status: 409, json: { detail: '片段版本或画幅已变化' } }) :
      r.fulfill({ json: { task: { id: 'export', status: 'queued' } } })
  })
  await page.route('**/tasks/export', r => r.fulfill({ json: { task: { id: 'export', status: 'running', stage: '正在拼接', progress: 25 } } }))
  await page.route('**/preview/video/*', r => r.fulfill({ contentType: 'audio/wav', body: silentTrack(6) }))
  const open = async () => {
    await page.goto('/comic/film?episode=ep&clip=c0')
    await expect(editor(page)).toHaveText(clip.prompt)
    await page.getByRole('button', { name: '整集预览', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: /整集预览/ })
    await expect(dialog.locator('.sf-reel-track')).toBeVisible()
    return dialog
  }
  return { state, open }
}

test('episode reel follows the export snapshot, lists gaps by position and returns to the right clip', async ({ page }) => {
  const { state, open } = await episodeReel(page)
  const reel = await open()
  await expect(reel.locator('video.on')).toHaveAttribute('src', /reel0.mp4$/, { timeout: 1500 })
  await expect(reel.getByRole('button', { name: /待核对 3/ })).toBeVisible()
  await reel.getByRole('button', { name: /待核对/ }).click()
  await expect(reel.locator('.sf-reel-list button')).toHaveCount(3)
  await reel.getByRole('button', { name: /片段 03 .*成片文件丢失/ }).click()
  await expect(reel.locator('.sf-reel-cover')).toContainText('片段 03')
  await expect(reel.locator('video.on')).toHaveCount(0)
  await reel.getByRole('button', { name: '去编辑片段 03' }).click()
  await expect(reel).toHaveCount(0)
  await expect(page.locator('.sh-tl-picked')).toHaveText('片段 03')
  expect(state.submissions).toEqual([])
})

test('episode reel submits only the watched version after a gap and stale warning, then refreshes a conflict once', async ({ page }) => {
  const { state, open } = await episodeReel(page)
  const reel = await open()
  const submit = reel.getByRole('button', { name: '导出 MP4', exact: true })
  state.plan.plan_version = 'new'
  state.plan.segments[0].preview_urls = ['/static/new.mp4']
  state.conflict = true
  await submit.click()
  const confirm = page.locator('.sf-ask-mask')
  await expect(confirm).toContainText('片段 03、05', { timeout: 1500 })
  await expect(confirm).toContainText('片段 02')
  await confirm.getByText('取消', { exact: true }).click()
  expect(state.submissions).toEqual([])
  await submit.click()
  await confirm.getByRole('button', { name: '继续导出' }).click()
  await expect(reel.locator('video.on')).toHaveAttribute('src', /new.mp4$/)
  await expect(reel).toContainText('已更新')
  expect(state.plans).toBe(2)
  expect(state.submissions).toEqual([{ skip_missing: true, plan_version: 'seen' }])
  state.conflict = false
  await submit.click()
  await confirm.getByRole('button', { name: '继续导出' }).click()
  await expect(reel).toContainText('正在拼接')
  expect(state.submissions[1]).toEqual({ skip_missing: true, plan_version: 'new' })
})

test('episode reel never silently skips a broken preload even when missing clips are skipped', async ({ page }) => {
  const { state, open } = await episodeReel(page, 3, false)
  let broken = true
  await page.route('**/preview/video/reel1.mp4', r => broken ? r.fulfill({ status: 503 }) :
    r.fulfill({ contentType: 'audio/wav', body: silentTrack(6) }))
  const reel = await open()
  await expect.poll(() => reel.locator('video[src$="reel1.mp4"]').evaluateAll(nodes =>
    nodes.some(v => !!(v as HTMLVideoElement).error)), { timeout: 2200 }).toBe(true)
  await reel.getByRole('checkbox').check()
  await reel.locator('.sf-reel-ctrl [aria-label="播放"]').click()
  await reel.locator('video.on').evaluate((el: HTMLVideoElement) => { el.currentTime = 5.8 })
  const retry = reel.getByRole('button', { name: '重新加载视频' })
  await expect(retry).toBeVisible()
  await expect(reel.locator('.sf-reel-now')).toContainText('片段 02')
  broken = false
  await retry.press('Enter')
  await expect(reel.locator('video.on')).toHaveAttribute('src', /reel1.mp4$/)
  await expect(reel.locator('video.on')).toHaveJSProperty('paused', false)
  expect(state.submissions).toEqual([])
})

test('episode reel keeps slow seeks and play controls on the selected clip and away from the previous one', async ({ page }) => {
  const { open } = await episodeReel(page, 4, false)
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  await page.route('**/preview/video/reel3.mp4', async r => {
    await gate
    await r.fulfill({ contentType: 'audio/wav', headers: { 'Accept-Ranges': 'bytes' }, body: silentTrack(6) })
  })
  const reel = await open()
  try {
    const old = reel.locator('video[src$="reel0.mp4"]')
    await expect(old).toHaveJSProperty('duration', 6, { timeout: 1500 })
    const previous = await old.elementHandle()
    await reel.locator('.sf-reel-ctrl [aria-label="播放"]').click()
    await expect(old).toHaveJSProperty('paused', false)
    const last = reel.locator('.sf-reel-seg').last()
    await last.click()
    expect(await previous.evaluate(el => (el as HTMLVideoElement).paused)).toBe(true)
    await reel.locator('.sf-reel-ctrl [aria-label="暂停"]').click()
    await last.click({ position: { x: (await last.boundingBox())!.width * 0.25, y: 3 } })
    await expect(reel.getByRole('slider')).toHaveAttribute('aria-valuenow', /^(19|20)$/)
    expect(await previous.evaluate(el => (el as HTMLVideoElement).currentTime)).toBeLessThan(1)
  } finally {
    release()
  }
  await expect(reel.locator('video.on')).toHaveAttribute('src', /reel3.mp4$/)
  await expect(reel.locator('video.on')).toHaveJSProperty('paused', true)
  await expect.poll(() => reel.locator('video.on').evaluate((el: HTMLVideoElement) => el.currentTime)).toBeCloseTo(1.5, 1)
})

test('episode reel keeps controls, issue details and the last of 84 clips reachable in short and narrow windows', async ({ page }) => {
  const { open } = await episodeReel(page, 84)
  const reel = await open()
  const slider = reel.getByRole('slider')
  for (const [width, height] of [[1366, 768], [375, 667], [320, 568], [568, 320], [414, 320]]) {
    await page.setViewportSize({ width, height })
    await slider.press('Home')
    await slider.press('End')
    const last = reel.locator('.sf-reel-list button').last()
    await expect(last).toHaveAttribute('aria-current', 'true')
    await expect(last).toBeInViewport({ ratio: 0.95 })
    await expect(reel.getByRole('button', { name: '去编辑片段 84' })).toBeInViewport({ ratio: 1 })
    await expect(reel.getByRole('button', { name: '导出 MP4', exact: true })).toBeInViewport({ ratio: 1 })
    expect(await reel.evaluate(el => {
      const boxes = el.querySelectorAll('.sf-modal-body, .sf-reel-list, .sf-reel-ctrl, .sf-reel-tabs, .sf-reel-caption, .sf-reel-foot')
      return Array.from(boxes).filter(box => box.scrollWidth > box.clientWidth + 1 ||
        (box.classList.contains('sf-modal-body') && box.scrollHeight > box.clientHeight + 1)).map(box => box.className)
    }), width + 'px').toEqual([])
  }
})

test('episode reel plays all members in order, stops at a missing file and skips only on request', async ({ page }) => {
  const { state, open } = await episodeReel(page)
  state.plan.segments[1].preview_urls.push('/static/second-shot.mp4')
  state.plan.segments[1].parts = 2
  const reel = await open()
  await reel.getByRole('button', { name: /片段 02 .*旧稿成片/ }).click()
  await reel.locator('.sf-reel-ctrl [aria-label="播放"]').click()
  const video = reel.locator('video.on')
  await expect(video).toHaveJSProperty('paused', false)
  await video.evaluate((el: HTMLVideoElement) => { el.currentTime = 5.7 })
  await expect(video).toHaveAttribute('src', /second-shot.mp4$/)
  await expect(video).toHaveJSProperty('paused', false)
  await video.evaluate((el: HTMLVideoElement) => { el.currentTime = 5.7 })
  await expect(reel.locator('.sf-reel-cover')).toContainText('片段 03 · 成片文件丢失')
  await expect(reel.locator('video.on')).toHaveCount(0)
  await reel.getByRole('button', { name: '跳过，播放片段 04' }).click()
  await expect(video).toHaveAttribute('src', /reel3.mp4$/)
  await expect(video).toHaveJSProperty('paused', false)
  await page.keyboard.press('Escape')
  await expect(reel).toHaveCount(0)
  await expect(page.locator('.sh-tl-picked')).toHaveText('片段 01')
})

test('episode reel can retry unavailable preflight and checks stale-only exports without skipping any clips', async ({ page }) => {
  const { state, open } = await episodeReel(page, 3, false)
  state.plan.segments[1].stale = true
  state.plan.stale_count = 1
  await page.route('**/episodes/ep/export-plan', r => r.fulfill({ status: 400, json: { detail: '暂时无法读取导出清单' } }), { times: 1 })
  const reel = await open()
  const submit = reel.getByRole('button', { name: '导出 MP4', exact: true })
  await expect(submit).toBeDisabled()
  await expect(reel.locator('video.on')).toHaveAttribute('src', /old0.mp4$/)
  await reel.getByRole('button', { name: '刷新清单' }).click()
  await expect(reel.locator('video.on')).toHaveAttribute('src', /reel0.mp4$/)
  await submit.click()
  const confirm = page.locator('.sf-ask-mask')
  await expect(confirm).toContainText('片段 02')
  await expect(confirm).not.toContainText('跳过')
  await confirm.getByRole('button', { name: '继续导出' }).click()
  await expect(reel).toContainText('正在拼接')
  expect(state.submissions).toEqual([{ skip_missing: false, plan_version: 'seen' }])
})

test('episode reel pauses the editing player and never resumes it when closed', async ({ page }) => {
  await episodeReel(page, 3, false)
  await page.goto('/comic/film?episode=ep&clip=c0')
  const player = page.getByLabel('分镜播放器')
  const video = player.locator('video.on')
  await expect(video).toHaveJSProperty('duration', 6)
  await player.locator('.sf-playbig').click()
  await expect(video).toHaveJSProperty('paused', false)
  await page.getByRole('button', { name: '整集预览', exact: true }).click()
  await expect(page.locator('.sf-reel-track')).toBeVisible()
  await expect(video).toHaveJSProperty('paused', true)
  await page.keyboard.press('Escape')
  await expect(page.locator('.sf-reel-track')).toHaveCount(0)
  await expect(video).toHaveJSProperty('paused', true)
})

async function firstFrameWorkspace(page: Page, manual = true) {
  await workspace(page)
  const episode = { id: 'ep', project_id: 'film', index: 1, title: '开场' }
  const current = { ...clip, index: 5, source_segment_ids: ['f', 'second'], video_status: 'ready',
    video_url: '/static/current.mp4', render_version_count: 1 }
  const items = current.source_segment_ids.map((id, i) => ({
    ...payload, id, index: i + 1, clip_index: 5, clip_id: 'c', duration_sec: 2,
    first_frame_origin: manual ? 'manual' : 'auto', first_frame_url: manual ? '/static/gone.webp' : null as string | null,
  }))
  const assets = [
    { id: 'scene', name: '站台', kind: 'scene', aliases: ['月台'], image_url: '/static/new.webp', status: 'ready' },
    { id: 'actor', name: '林逸', kind: 'character', image_url: '/static/wrong.png', status: 'ready' },
    { id: 'broken', name: '车窗', kind: 'prop', image_url: '/static/missing.webp', status: 'ready' },
  ]
  const state = { current, items, assets, writes: [] as Record<string, unknown>[], runs: [] as string[],
    conflict: false, hold: null as Promise<void> | null }
  page.on('request', req => {
    if (req.method() === 'POST' && /\/(render|runs|generate|prompts)/.test(req.url())) state.runs.push(req.url())
  })
  await page.route('**/episodes/ep/fragments', r => r.fulfill({ json: { items, clips: [current], episode } }))
  await page.route('**/projects/film/assets', r => r.fulfill({ json: { items: assets } }))
  await page.route('**/static/*.webp', r => /\/(new|changed)\.webp$/.test(r.request().url())
    ? r.fulfill({ path: 'public/comic-styles/cinematic-realism.webp' }) : r.fulfill({ status: 404 }))
  await page.route('**/static/wrong.png', r => r.fulfill({ contentType: 'image/svg+xml',
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200"></svg>' }))
  await page.route('**/preview/video/current.mp4', r => r.fulfill({ contentType: 'audio/wav', body: silentTrack(4) }))
  await page.route('**/clips/c', async r => {
    if (r.request().method() !== 'PATCH') return r.fallback()
    const body = r.request().postDataJSON()
    state.writes.push(body)
    if (state.hold) await state.hold
    if (state.conflict || body.expected_version !== current.version) {
      assets[0].image_url = '/static/changed.webp'
      return r.fulfill({ status: 409, json: { detail: '素材图片已更新，请重新选择' } })
    }
    if (body.prompt) current.prompt = body.prompt
    else items.forEach((f, i) => {
      f.first_frame_url = i === 0 && body.first_frame_asset_url || null
      f.first_frame_origin = body.first_frame_mode || (i === 0 ? 'manual' : 'auto')
    })
    current.version++
    current.video_status = 'stale'
    return r.fulfill({ json: { clip: current } })
  })
  await page.goto('/comic/film?episode=ep&clip=c')
  await expect(editor(page)).toHaveText(clip.prompt)
  const button = page.locator('.sh-ed-mode button').first()
  const dialog = page.getByRole('dialog', { name: /首帧设置/ })
  return { state, button, dialog }
}

test('first frame settings recover missing manual frames without generating, and cancel leaves them untouched', async ({ page }) => {
  const { state, button, dialog } = await firstFrameWorkspace(page)
  await expect(button).toBeEnabled({ timeout: 1500 })
  await button.click()
  await expect(dialog).toContainText('首帧加载失败')
  await dialog.getByRole('button', { name: '只用参考图' }).click()
  await expect(dialog).toContainText('2 个手动首帧')
  await page.keyboard.press('Escape')
  expect(state.writes).toEqual([])
  await button.click()
  await dialog.getByRole('button', { name: '只用参考图' }).click()
  await dialog.getByRole('button', { name: '保存设置' }).click()
  await expect(dialog).toHaveCount(0)
  await expect(button).toContainText('只用参考图')
  expect(state.writes).toEqual([{ expected_version: 1, first_frame_mode: 'none' }])
  expect(state.runs).toEqual([])
})

test('first frame settings check dimensions, missing files and the exact asset before pinning a frame', async ({ page }) => {
  const { state, button, dialog } = await firstFrameWorkspace(page, false)
  await button.click()
  const save = dialog.getByRole('button', { name: '保存设置' })
  await dialog.getByRole('button', { name: /林逸/ }).click()
  await expect(dialog).toContainText('200 × 200')
  await expect(dialog).toContainText('画幅不符')
  await expect(save).toBeDisabled()
  await dialog.getByRole('button', { name: /车窗/ }).click()
  await expect(dialog).toContainText('首帧加载失败')
  await expect(save).toBeDisabled()
  await dialog.getByRole('searchbox').fill('月台')
  await dialog.getByRole('button', { name: /站台/ }).click()
  await expect(save).toBeEnabled()
  await save.click()
  await expect(dialog).toHaveCount(0)
  expect(state.writes).toEqual([{ expected_version: 1, first_frame_asset_id: 'scene', first_frame_asset_url: '/static/new.webp' }])
  await expect(button).toContainText('手动首帧')
  await page.reload()
  await button.click()
  await expect(dialog.locator('.sh-frame-preview img')).toHaveAttribute('src', /new.webp$/)
  expect(state.runs).toEqual([])
})

test('first frame settings recheck a changed image instead of binding the unseen replacement', async ({ page }) => {
  const { state, button, dialog } = await firstFrameWorkspace(page)
  state.conflict = true
  await button.click()
  const save = dialog.getByRole('button', { name: '保存设置' })
  await dialog.getByRole('button', { name: /站台/ }).click()
  await save.click()
  await expect(dialog.getByRole('alert')).toContainText('重新选择')
  await expect(save).toBeDisabled()
  expect(state.writes).toHaveLength(1)
  state.conflict = false
  await dialog.getByRole('button', { name: /站台/ }).click()
  await expect(dialog.locator('.sh-frame-preview img')).toHaveAttribute('src', /changed.webp$/)
  await save.click()
  await expect(dialog).toHaveCount(0)
  expect(state.writes[1]).toMatchObject({ first_frame_asset_url: '/static/changed.webp' })
  expect(state.runs).toEqual([])
})

test('first frame settings wait for the editor save and use its new version, including a double click', async ({ page }) => {
  const { state, button, dialog } = await firstFrameWorkspace(page)
  let release!: () => void
  state.hold = new Promise<void>(resolve => { release = resolve })
  try {
    await editor(page).fill('刚保存的分镜，镜头向右摇。')
    await button.click()
    await expect.poll(() => state.writes.length).toBe(1)
    await expect(dialog).toHaveCount(0)
  } finally {
    release()
  }
  await dialog.getByRole('button', { name: '自动衔接' }).click()
  state.hold = new Promise<void>(resolve => { release = resolve })
  try {
    await dialog.getByRole('button', { name: '保存设置' }).dblclick()
    await expect(dialog.getByRole('button', { name: '保存中…' })).toBeDisabled()
    await page.keyboard.press('Escape')
    await expect(dialog).toBeVisible()
  } finally {
    release()
  }
  await expect(button).toContainText('自动衔接')
  await expect(editor(page)).toHaveText('刚保存的分镜，镜头向右摇。')
  expect(state.writes).toEqual([
    { prompt: '刚保存的分镜，镜头向右摇。', expected_version: 1 },
    { expected_version: 2, first_frame_mode: 'auto' },
  ])
  expect(state.runs).toEqual([])
})

test('first frame settings open from a failed picture check and keep controls reachable after rotation', async ({ page }) => {
  const { state, dialog } = await firstFrameWorkspace(page)
  await page.route('**/clips/c/picture-check**', r => r.fulfill({ status: 409, json: { detail: '手动首帧已丢失' } }))
  await page.getByRole('button', { name: '核对图片与造型' }).click()
  await page.getByRole('button', { name: '检查手动首帧' }).click()
  await expect(page.getByRole('dialog', { name: /图片核对/ })).toHaveCount(0)
  await dialog.getByRole('button', { name: /站台/ }).click()
  const save = dialog.getByRole('button', { name: '保存设置' })
  await expect(save).toBeEnabled()
  for (const [width, height] of [[1366, 768], [375, 667], [320, 568], [568, 320], [414, 320]]) {
    await page.setViewportSize({ width, height })
    await expect(save).toBeInViewport({ ratio: 1 })
    await expect(dialog.getByRole('searchbox')).toBeInViewport({ ratio: 1 })
    await expect(dialog.getByRole('button', { name: '看原图' })).toBeInViewport({ ratio: 1 })
    expect(await dialog.evaluate(el => Array.from(el.querySelectorAll('.sf-modal-body, .sf-modal-foot, .sh-frame-pick, .sh-frame-list'))
      .filter(box => box.scrollWidth > box.clientWidth + 1 || (!box.classList.contains('sh-frame-list') &&
        box.scrollHeight > box.clientHeight + 1)).map(box => box.className)), width + 'px').toEqual([])
  }
  await dialog.getByRole('button', { name: '看原图' }).click()
  await expect(dialog).toContainText('首帧加载失败')
  await expect(dialog).toContainText('已保留所选新图')
  await expect(save).toBeDisabled()
  await dialog.getByRole('button', { name: '看新图' }).click()
  await expect(save).toBeEnabled()
  await expect(dialog).not.toContainText('已保留所选新图')
  await dialog.getByRole('button', { name: '取消' }).click()
  expect(state.writes).toEqual([])
  expect(state.runs).toEqual([])
})

test('first frame settings can save a copy of a manual still without modifying the clip', async ({ page }) => {
  const { state, dialog, button } = await firstFrameWorkspace(page)
  state.items[0].first_frame_url = '/static/new.webp'
  await page.reload()
  await button.click()
  // 只替换下载通道，启动时注入桌面对象会触发独立的桌面初始化流程。
  await page.evaluate(() => {
    Object.assign(window, { shotfilmDesktop: { saveDownload: async ({ url, filename }: { url: string; filename: string }) => {
      sessionStorage.setItem('download', JSON.stringify({ url, filename }))
      return { canceled: false }
    } } })
  })
  await dialog.getByRole('button', { name: '下载首帧原图' }).click()
  const download = await page.evaluate(() => JSON.parse(sessionStorage.getItem('download')!))
  expect(download.url).toMatch(/\/static\/new\.webp$/)
  expect(download.filename).toBe('片段01_首帧_1.webp')
  expect(state.writes).toEqual([])
  expect(state.runs).toEqual([])
})

test('first frame settings retry the chosen full image without changing the selection or starting a job', async ({ page }) => {
  const { state, button, dialog } = await firstFrameWorkspace(page)
  let reads = 0
  await page.route('**/thumb/*/new.webp', r => r.fulfill({ path: 'public/comic-styles/cinematic-realism.webp' }))
  await page.route('**/static/new.webp', r => ++reads === 1 ? r.fulfill({ status: 503 }) :
    r.fulfill({ path: 'public/comic-styles/cinematic-realism.webp' }))
  await button.click()
  await dialog.getByRole('button', { name: /站台/ }).click()
  await expect(dialog.getByRole('button', { name: '保存设置' })).toBeDisabled()
  await expect(dialog).toContainText('首帧加载失败')
  await dialog.getByRole('button', { name: '重新加载' }).click()
  await expect(dialog.getByRole('button', { name: '保存设置' })).toBeEnabled()
  await expect(dialog.getByRole('button', { name: /站台/ })).toHaveAttribute('aria-pressed', 'true')
  expect(reads).toBe(2)
  expect(state.writes).toEqual([])
  expect(state.runs).toEqual([])
})
