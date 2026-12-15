import { expect, test, type Page } from '@playwright/test'

const payload = { project_id: 'film', episode_id: 'ep' }
const task = { id: 'job', domain: 'comic', task_type: 'generate_clip_prompt', status: 'running',
  payload: { ...payload, clip_ids: ['c', 'next'] }, result: { done_ids: [] as string[] } }
const clip = { id: 'c', index: 1, source_segment_ids: ['f'], prompt: '旧镜头', version: 1, render_version_count: 0,
  duration_sec: 4, shots: [], referenced_asset_ids: [] }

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

async function withThreeClips(page: Page, withCurrent = true) {
  await workspace(page)
  const episode = { id: 'ep', project_id: 'film', index: 1, title: '开场' }
  const items = [1, 2, 3].map(i => ({ ...payload, id: 'f' + i, index: i, clip_index: i, clip_id: 'c' + i, duration_sec: 4 }))
  const clips = items.map(f => ({ ...clip, id: f.clip_id, index: f.index, source_segment_ids: [f.id],
    video_url: withCurrent ? '/static/' + f.clip_id + '.mp4' : null, render_version_count: 4 - f.index }))
  await page.route('**/episodes/ep/fragments', route => route.fulfill({ json: { episode, items, clips } }))
  await page.route('**/clips/*/render-versions', route => {
    const current = clips.find(c => route.request().url().includes('/' + c.id + '/'))!
    const versions = Array.from({ length: current.render_version_count - Number(withCurrent) }, (_, i) => ({
      id: current.id + '-v' + i, video_url: '/static/' + current.id + '-v' + i + '.mp4', prompt: '旧版' + i,
    }))
    return route.fulfill({ json: { items: [{ id: null, is_current: true, video_url: current.video_url }, ...versions] } })
  })
}

test('continuous generation confirms the order and submits a single chain from the chosen clip', async ({ page }) => {
  await withThreeClips(page, false)
  await page.goto('/comic/film?episode=ep&clip=c2')
  const toggle = page.locator('.sh-tl-toggle')
  if (!await toggle.locator('input').isChecked()) await toggle.click()
  await expect(page.locator('.sh-tl-picked')).toHaveText('片段 02')
  await page.getByRole('button', { name: '生成视频', exact: true }).click()
  await expect(page.getByText(/按编号逐段出片，失败就停/)).toBeVisible()
  const submitted = page.waitForRequest('**/episodes/ep/fragments/f2/render')
  await page.getByRole('button', { name: '出 2 段', exact: true }).click()
  expect((await submitted).postDataJSON()).toMatchObject({ follow_chain: true })
})

test('disabling continuous generation respects a non-adjacent selection', async ({ page }) => {
  await withThreeClips(page)
  await page.goto('/comic/film?episode=ep')
  await expect(editor(page)).toHaveText(clip.prompt)
  const toggle = page.locator('.sh-tl-toggle')
  if (await toggle.locator('input').isChecked()) await toggle.click()
  await page.locator('[data-clip-id="c3"] .sf-clip').click({ modifiers: ['Control'] })
  await page.getByRole('button', { name: '生成视频', exact: true }).click()
  await expect(page.getByText('重新生成所选的 2 个片段？')).toBeVisible({ timeout: 2500 })
  await expect(page.getByText(/中间的片段.*会一起出/)).toHaveCount(0, { timeout: 1000 })
  const submitted = page.waitForRequest('**/episodes/ep/render')
  await page.getByRole('button', { name: '重新生成', exact: true }).click()
  expect((await submitted).postDataJSON()).toMatchObject({ fragment_ids: ['f1', 'f3'], follow_chain: false })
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
    await expect.poll(() => writes).toEqual([{ prompt: draft }])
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
  const prompt = 'Scene: @林老头土屋堂屋\nCharacters: @林逸, @林老头\nObjects: @两张百元钞票, @茴香豆碟\n镜头缓慢推进。'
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

for (const destination of ['clip', 'episode']) {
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
    expect(writes).toEqual(['灯光逐渐变暗'])
    online = true
    await editor(page).fill('灯光逐渐熄灭')
    await change()
    await expect(editor(page)).toHaveText(destination === 'clip' ? next.prompt : '夜色降临')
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
