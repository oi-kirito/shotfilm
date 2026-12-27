import { expect, test } from '@playwright/test'

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('sf_token', 'ui-test'))
  await page.route('**/api/v1/**', route => route.fulfill({ json: {
    user: { id: 'tester', role: 'admin' }, items: [], entries: [], routes: [], models: [],
  } }))
})

test('a slow settings save updates its project without reopening the closed dialog', async ({ page }) => {
  const project = { id: 'film', title: '街灯', config: { resolution: '720p' }, status: 'active' }
  await page.route('**/api/v1/projects?**', route => route.fulfill({ json: { items: [project] } }))
  let release!: () => void
  const hold = new Promise<void>(resolve => { release = resolve })
  await page.route('**/projects/film', async route => {
    await hold
    return route.fulfill({ json: { project: { ...project, config: { resolution: '1080p' } } } })
  })
  await page.goto('/projects?list=1')
  const open = async () => {
    await page.getByRole('button', { name: '「街灯」的更多操作' }).click()
    await page.getByText('项目设置', { exact: true }).click()
  }
  await open()
  const dialog = page.getByRole('dialog', { name: '项目设置' })
  await dialog.getByText('720P', { exact: true }).click()
  const saving = page.waitForRequest('**/projects/film')
  await page.getByText('1080P', { exact: true }).click()
  await saving
  await dialog.getByRole('button', { name: '完成' }).click()
  await expect(dialog).toBeHidden()
  const saved = page.waitForResponse('**/projects/film')
  release()
  await saved
  await open()
  await expect(dialog.getByText('1080P', { exact: true })).toBeVisible()
})

test('late cover candidates cannot replace the next project’s images', async ({ page }) => {
  const projects = ['甲', '乙'].map((title, i) => ({ id: 'case-' + i, title, config: {}, status: 'active' }))
  await page.route('**/api/v1/projects?**', route => route.fulfill({ json: { items: projects } }))
  let release!: () => void
  const wait = new Promise<void>(resolve => { release = resolve })
  await page.route('**/case-*/assets', async route => {
    const slow = route.request().url().includes('/case-0/')
    if (slow) await wait
    await route.fulfill({ json: { items: [{ id: 'image', name: slow ? '甲图' : '乙图', image_url: '/cover.png' }] } })
  })
  await page.goto('/projects?list=1')
  async function open(title: string) {
    await page.getByRole('button', { name: `「${title}」的更多操作` }).click()
    await page.getByText('设置封面', { exact: true }).click()
  }
  const first = page.waitForRequest('**/case-0/assets')
  await open('甲')
  await first
  await page.keyboard.press('Escape')
  await open('乙')
  const dialog = page.getByRole('dialog', { name: '设置封面' })
  await expect(dialog.getByAltText('乙图')).toBeVisible()
  const finished = page.waitForResponse('**/case-0/assets')
  release()
  await finished
  await expect(dialog.getByAltText('乙图')).toBeVisible()
})

test('task history and total request use the selected project', async ({ page }) => {
  await page.route('**/api/v1/tasks?**', route => route.fulfill({ json: {
    items: [], total: 0, counts: { all: 64, failed: 64 },
  } }))
  const request = page.waitForRequest(req => {
    const u = new URL(req.url())
    return u.pathname.endsWith('/tasks') && u.searchParams.get('project_id') === 'p' && u.searchParams.get('status') === 'failed'
  })
  await page.goto('/tasks?project_id=p&status=failed')
  await request
  await expect(page.getByRole('tab', { name: /失败.*64/ })).toBeVisible()
})

test('mobile home title and project controls fit without stray lines or horizontal scrolling', async ({ page }) => {
  await page.route('**/api/v1/projects?**', route => route.fulfill({ json: {
    items: [{ id: 'film', title: '街灯', config: {}, status: 'active' }],
  } }))
  await page.goto('/projects')
  const title = page.getByRole('heading', { name: /从一个想法/ })
  await expect(title).toBeVisible()
  await page.getByRole('button', { name: '最近创建' }).click()
  await page.getByRole('option', { name: '最久未更新' }).click()
  const manage = page.getByRole('button', { name: '批量管理' })
  await expect(manage).toBeVisible()
  for (const width of [320, 360, 390, 430, 641, 720, 768]) {
    await page.setViewportSize({ width, height: 780 })
    const lines = await title.evaluate(el => {
      const range = document.createRange()
      range.selectNodeContents(el)
      return range.getClientRects().length
    })
    expect(lines).toBe(1)
    const sort = page.locator('.sh-sort .sf-cs-value')
    await expect(sort).toHaveText('最久未更新')
    expect(await sort.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0)
    expect((await manage.boundingBox())!.y).toBe((await page.locator('.sh-sort').boundingBox())!.y)
    for (const selector of ['.sh-home', '.sh-composer', '.sh-proj-tools']) {
      expect(await page.locator(selector).evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
    }
  }
})

test('an interrupted duplicate import keeps its upload and displays readable dates, counts and progress', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 })
  let uploads = 0, choices = 0, processing = false
  const duplicate = {
    id: 'film', title: '街灯', updated_at: '2026-12-23T22:10:00',
    incoming_exported_at: '2026-12-23T22:10:00Z', incoming_counts: { episodes: 2, clips: 12, node_runs: 30 },
  }
  await page.route('**/projects/import-package', route => {
    uploads++
    return route.fulfill({ json: { job: { id: 'first' } } })
  })
  await page.route('**/project-packages/jobs/first', route => route.fulfill({ json: { job: choices < 2
    ? { stage: 'duplicate', duplicate, percent: 4 }
    : processing ? { stage: 'done', done: true, percent: 100, counts: { clips: 12 } }
      : { stage: 'read', message: '正在读取项目包', percent: 10 } } }))
  await page.route('**/project-packages/jobs/first/decision', route => {
    expect(route.request().postDataJSON()).toEqual({ action: 'new' })
    return ++choices === 1 ? route.fulfill({ status: 503, json: { detail: '服务暂不可用' } }) : route.fulfill({ json: {} })
  })
  await page.goto('/projects')
  await page.locator('input[accept=".aicpkg,.zip"]').setInputFiles({
    name: '街灯.aicpkg', mimeType: 'application/zip', buffer: Buffer.from('test'),
  })
  const dialog = page.getByRole('dialog')
  await expect(dialog).toContainText('2 集')
  await expect(dialog).toContainText('12 个片段')
  await expect(dialog).not.toContainText('node_runs')
  const dates = dialog.locator('time')
  await expect(dates).toHaveCount(2)
  expect(await dates.first().innerText()).toBe(await dates.last().innerText())
  expect(await dialog.locator('.sh-pkg-card').evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  const save = dialog.getByRole('button', { name: '另存为新项目' })
  await save.click()
  await expect(dialog.getByRole('alert')).toContainText('请重新选择')
  await save.click()
  await expect(dialog.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '37')
  processing = true
  await expect(dialog).toContainText('导入完成')
  expect([uploads, choices]).toEqual([1, 2])
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
})

test('home creation keeps actions aligned with long model names and validation hints', async ({ page }) => {
  await page.route('**/models/available?scene=text_generation', route => route.fulfill({ json: { models: [{
    model_str: 'text:flash', name: 'Deepseek V4.1 Flash', provider_key: 'text', is_winner: true,
  }] } }))
  await page.route('**/comfy/workflows', route => route.fulfill({ json: { items: [{
    id: 'u24', name: 'U24-文武双修T8版MiniMaxH3双采参考生视频V2', output_type: 'video', prompt_profile: 'h3',
  }] } }))
  await page.setViewportSize({ width: 1920, height: 912 })
  await page.goto('/projects')
  const bar = page.locator('.sh-bar')
  const action = bar.locator('.sh-go')
  await expect(bar).toContainText('Deepseek V4.1 Flash')
  await expect(bar).toContainText('U24-文武双修')
  const input = page.getByPlaceholder(/写下人物/)
  await bar.getByTitle('目标集数').click()
  const episodes = bar.getByRole('spinbutton', { name: '自定义目标集数' })
  await episodes.fill('100')
  await episodes.press('Enter')
  await expect(bar.getByTitle('目标集数')).toContainText('100集')
  const check = async (desktop: boolean) => {
    const bounds = await bar.evaluate(el => {
      const row = el.getBoundingClientRect()
      const submit = el.querySelector('.sh-go')!.getBoundingClientRect()
      const model = el.querySelector('.mp-trigger')!.getBoundingClientRect()
      return {
        right: row.right - submit.right - parseFloat(getComputedStyle(el).paddingRight),
        offset: (submit.top + submit.bottom - model.top - model.bottom) / 2,
        overflow: el.scrollWidth - el.clientWidth,
        top: submit.top,
      }
    })
    expect(Math.abs(bounds.right)).toBeLessThan(1)
    expect(bounds.overflow).toBe(0)
    if (desktop) expect(Math.abs(bounds.offset)).toBeLessThan(1)
    return bounds.top
  }
  const top = await check(true)
  for (const idea of ['雨', '雨后初晴', '雨'.repeat(5001)]) {
    await input.fill(idea)
    expect(await check(true)).toBe(top)
  }
  for (const width of [768, 390, 320]) {
    await page.setViewportSize({ width, height: 844 })
    await check(false)
    await expect(action).toBeInViewport()
    const chips = await bar.locator('.sh-chip').evaluateAll(items => items.map(item => item.getBoundingClientRect().top))
    expect(chips[0]).toBe(chips[1])
  }
  await page.getByRole('tab', { name: '上传剧本' }).click()
  await expect(action).toContainText('导入剧本')
  await check(false)
  await page.setViewportSize({ width: 1440, height: 900 })
  await check(true)
})

test('AI creation keeps the ending of a long idea and preserves edits made during creation', async ({ page }) => {
  const idea = '雨'.repeat(4996) + '结尾天晴'
  let project: Record<string, unknown> = {}
  let release!: () => void
  const wait = new Promise<void>(resolve => { release = resolve })
  await page.route('**/api/v1/projects', async route => {
    project = { ...route.request().postDataJSON(), id: 'long-idea' }
    await wait
    await route.fulfill({ json: { project } })
  })
  await page.route('**/projects/long-idea', route => route.fulfill({ json: { project } }))
  await page.route('**/long-idea/script', route => route.fulfill({ json: { raw_text: '', characters: [], episodes: [] } }))
  await page.route('**/long-idea/ideate/stream', route => route.fulfill({
    contentType: 'text/event-stream', body: 'data: {"type":"done","content":"故事写好了"}\n\n',
  }))
  await page.goto('/projects')
  const input = page.getByPlaceholder(/写下人物/)
  await input.fill(idea + '。')
  await expect(page.getByRole('button', { name: '开始创作' })).toBeDisabled()
  await expect(input).toHaveValue(idea + '。')
  await input.fill(idea)
  const creating = page.waitForRequest('**/api/v1/projects')
  await page.getByRole('button', { name: '开始创作' }).click()
  await creating
  await input.fill('下一个故事')
  const writing = page.waitForRequest('**/long-idea/ideate/stream')
  release()
  expect((await writing).postDataJSON().idea).toBe(idea)
  await page.goBack()
  await expect(input).toHaveValue('下一个故事')
})

test('reopening an interrupted AI story offers the saved text without starting a new generation', async ({ page }) => {
  const requests: string[] = []
  await page.route('**/projects/paused-idea', route => route.fulfill({ json: { project: {
    id: 'paused-idea', title: '未完稿', config: {
      stage: 'script', seed_kind: 'ai', seed_text: '首次想法',
      story_draft_partial: { status: 'stopped', text: '写到雨停', idea: '改过的想法' },
    },
  } } }))
  await page.route('**/paused-idea/script', route => route.fulfill({ json: { raw_text: '', characters: [], episodes: [] } }))
  await page.route('**/paused-idea/ideate/stream', route => {
    requests.push(route.request().url())
    return route.fulfill({ status: 400, json: { detail: '不应自动重写' } })
  })
  await page.goto('/comic/paused-idea')
  await expect(page.getByText('上次没写完的故事稿', { exact: true })).toBeVisible({ timeout: 4000 })
  const input = page.getByPlaceholder(/写下人物/)
  await expect(input).toHaveValue('改过的想法')
  await page.getByRole('button', { name: '丢弃', exact: true }).click()
  await expect(page.getByText('已丢弃这份没写完的故事稿')).toBeVisible()
  await input.fill('字'.repeat(5001))
  await expect(page.getByRole('button', { name: '帮我写故事' })).toBeDisabled()
  await expect(input).toHaveValue('字'.repeat(5001))
  expect(requests).toEqual([])
})

test('an intentionally empty saved draft wins over the initial story seed', async ({ page }) => {
  await page.route('**/projects/draft', route => route.fulfill({ json: { project: {
    id: 'draft', title: '剧本', config: { stage: 'script', story_draft: '', seed_text: '已经删去的原文' },
  } } }))
  await page.route('**/draft/script', route => route.fulfill({ json: { raw_text: '', characters: [], episodes: [] } }))
  await page.goto('/comic/draft')
  await page.getByRole('button', { name: '粘贴或上传剧本' }).click()
  await expect(page.getByPlaceholder(/把小说或剧本原文粘贴到这里/)).toHaveValue('')
})

test('keyboard upload accepts a short script and reports the exact excess for a long script', async ({ page }) => {
  await page.route('**/projects/upload-test', route => route.fulfill({ json: {
    project: { id: 'upload-test', config: { stage: 'script' } },
  } }))
  await page.route('**/upload-test/script', route => route.fulfill({ json: { raw_text: '', characters: [], episodes: [] } }))
  await page.goto('/comic/upload-test')
  await page.getByRole('button', { name: '粘贴或上传剧本' }).click()
  const upload = page.getByRole('button', { name: '上传文件', exact: true })
  const chooser = page.waitForEvent('filechooser')
  await upload.press('Enter')
  await (await chooser).setFiles({ name: '短剧本.txt', mimeType: 'text/plain', buffer: Buffer.from('第一幕') })
  const input = page.getByPlaceholder(/把小说或剧本原文粘贴到这里/)
  const analyze = page.getByRole('button', { name: '开始分析', exact: true })
  await expect(input).toHaveValue('第一幕')
  await expect(analyze).toBeEnabled()
  await expect(page.getByText(/原文只有.*字/)).toHaveCount(0)
  const limit = '字'.repeat(100000)
  await input.fill(limit + ' 多')
  await expect(page.getByText(/超出单次分析上限 1 字/)).toBeVisible()
  await expect(analyze).toBeDisabled()
  await input.fill(limit)
  await expect(analyze).toBeEnabled()
})

for (const analyzed of [false, true]) {
  test(`target episode count is validated before ${analyzed ? 'reanalysis' : 'initial analysis'}`, async ({ page }) => {
    const path = '**/projects/episode-limit'
    await page.route(path, route => route.fulfill({ json: { project: {
      id: 'episode-limit', config: { stage: 'script', episode_count: '8' },
    } } }))
    await page.route(path + '/script', route => route.fulfill({ json: {
      raw_text: '第一幕', characters: [], episodes: [], summary: analyzed ? { logline: '第一幕' } : {},
    } }))
    const submissions: Record<string, unknown>[] = []
    let release!: () => void
    const hold = new Promise<void>(resolve => { release = resolve })
    await page.route(path + '/analyze', async route => {
      submissions.push(route.request().postDataJSON())
      if (submissions.length === 1) {
        await hold
        return route.fulfill({ status: 409, json: { detail: '模型服务暂时繁忙' } })
      }
      return route.fulfill({ json: { task: { id: 'analysis' } } })
    })
    await page.goto('/comic/episode-limit')
    if (analyzed) await page.getByRole('button', { name: '故事设定', exact: true }).click()
    const count = page.getByRole('spinbutton', { name: '目标集数' })
    const analyze = page.getByRole('button', { name: analyzed ? '重新分析' : '开始分析', exact: true })
    await expect(count).toHaveValue('8')
    for (const invalid of ['0', '201', '2.5']) {
      await count.fill(invalid)
      await expect(analyze).toBeDisabled()
      await expect(count).toHaveAccessibleDescription(/1.*200/)
    }
    await count.fill('')
    await count.press('-')
    await expect(analyze).toBeDisabled()
    await count.press('Backspace')
    await expect(analyze).toBeEnabled()
    await count.fill('1')
    await expect(analyze).toBeEnabled()
    await count.fill(analyzed ? '' : '200')
    await expect(count).not.toHaveAttribute('aria-invalid', 'true')
    async function submit() {
      await analyze.click()
      if (analyzed) await page.getByRole('dialog').getByRole('button', { name: '重新分析', exact: true }).click()
    }
    await submit()
    await expect.poll(() => submissions.length).toBe(1)
    try {
      await expect(page.getByRole('button', { name: '正在提交分析…', exact: true })).toBeDisabled()
      await expect(count).toBeDisabled()
    } finally {
      release()
    }
    await expect(analyze).toBeEnabled()
    await expect(count).toHaveValue(analyzed ? '' : '200')
    await submit()
    await expect.poll(() => submissions.length).toBe(2)
    expect(submissions[1]).toEqual(submissions[0])
    if (analyzed) expect(submissions[1]).not.toHaveProperty('episode_count')
    else expect(submissions[1].episode_count).toBe(200)
  })
}

test('edits wait for a slow AI draft write and survive reload', async ({ page }) => {
  const writes: string[] = []
  let saved: string | undefined
  let release!: () => void
  const hold = new Promise<void>(resolve => { release = resolve })
  const path = '**/projects/slow-ai'
  await page.route(path, async route => {
    const draft = route.request().postDataJSON()?.config?.story_draft
    if (typeof draft === 'string') {
      writes.push(draft)
      if (writes.length === 1) await hold
      saved = draft
    }
    return route.fulfill({ json: { project: {
      id: 'slow-ai', config: { stage: 'script', seed_kind: 'ai', seed_text: '下雨了', story_draft: saved },
    } } })
  })
  await page.route(path + '/script', route => route.fulfill({ json: { raw_text: '', characters: [], episodes: [] } }))
  await page.route(path + '/ideate/stream', route => route.fulfill({
    contentType: 'text/event-stream', body: 'data: {"type":"done","content":"雨后的街道"}\n\n',
  }))
  await page.goto('/comic/slow-ai')
  const input = page.getByPlaceholder(/把小说或剧本原文粘贴到这里/)
  await expect(input).toHaveValue('雨后的街道')
  await input.fill('雨后街道的尽头亮着一盏灯')
  // 跨过自动保存的 1.2 秒窗口，旧写入未返回时不能并发写新稿。
  await page.waitForTimeout(1500)
  expect(writes).toEqual(['雨后的街道'])
  release()
  await expect(page.getByText('草稿已自动保存', { exact: true })).toBeVisible()
  expect(writes).toEqual(['雨后的街道', '雨后街道的尽头亮着一盏灯'])
  await page.reload()
  await expect(input).toHaveValue('雨后街道的尽头亮着一盏灯')
})

test('returning to a project while its story saves reuses the pending draft', async ({ page }) => {
  const path = '**/projects/return-ai'
  let runs = 0
  let writes = 0
  let release!: () => void
  const hold = new Promise<void>(resolve => { release = resolve })
  await page.route(path, async route => {
    if (route.request().postDataJSON()?.config?.story_draft) {
      writes++
      await hold
    }
    return route.fulfill({ json: { project: {
      id: 'return-ai', config: { stage: 'script', seed_kind: 'ai', seed_text: '一场雨' },
    } } })
  })
  await page.route(path + '/script', route => route.fulfill({ json: { raw_text: '', characters: [], episodes: [] } }))
  await page.route(path + '/ideate/stream', route => {
    runs++
    return route.fulfill({ contentType: 'text/event-stream', body: 'data: {"type":"done","content":"门外的雨声"}\n\n' })
  })
  await page.goto('/comic/return-ai')
  const input = page.getByPlaceholder(/把小说或剧本原文粘贴到这里/)
  await expect(input).toHaveValue('门外的雨声')
  await page.getByTitle('返回剧本项目').click()
  await expect(page).toHaveURL(/\/projects$/)
  await expect(page.getByRole('button', { name: '开始创作' })).toBeVisible()
  await page.goBack()
  await expect(input).toHaveValue('门外的雨声')
  release()
  await expect(page.getByText('草稿已自动保存', { exact: true })).toBeVisible()
  expect(runs).toBe(1)
  expect(writes).toBe(1)
})

test('leaving the workspace before the autosave delay writes the latest edit once', async ({ page }) => {
  const path = '**/projects/quick-exit'
  const writes: string[] = []
  await page.route(path, route => {
    const draft = route.request().postDataJSON()?.config?.story_draft
    if (typeof draft === 'string') writes.push(draft)
    return route.fulfill({ json: { project: {
      id: 'quick-exit', config: { stage: 'script', story_draft: writes.at(-1) ?? '第一幕' },
    } } })
  })
  await page.route(path + '/script', route => route.fulfill({ json: { raw_text: '', characters: [], episodes: [] } }))
  await page.goto('/comic/quick-exit')
  const input = page.getByPlaceholder(/把小说或剧本原文粘贴到这里/)
  await input.fill('刚改的开场')
  await page.getByTitle('返回剧本项目').click()
  await expect(page.getByRole('button', { name: '开始创作' })).toBeVisible()
  await expect.poll(() => writes, { timeout: 2500 }).toEqual(['刚改的开场'])
  await page.goBack()
  await expect(input).toHaveValue('刚改的开场')
})

test('a failed background draft can be recovered and retried after leaving the workspace', async ({ page }) => {
  const path = '**/projects/failed-exit'
  const writes: string[] = []
  let saved = '第一稿'
  let release!: () => void
  const hold = new Promise<void>(resolve => { release = resolve })
  await page.route(path, async route => {
    const draft = route.request().postDataJSON()?.config?.story_draft
    if (typeof draft === 'string') {
      writes.push(draft)
      if (writes.length === 1) {
        await hold
        return route.fulfill({ status: 409, json: { detail: '保存失败' } })
      }
      saved = draft
    }
    return route.fulfill({ json: { project: { id: 'failed-exit', config: { stage: 'script', story_draft: saved } } } })
  })
  await page.route(path + '/script', route => route.fulfill({ json: { raw_text: '', characters: [], episodes: [] } }))
  await page.goto('/comic/failed-exit')
  const input = page.getByPlaceholder(/把小说或剧本原文粘贴到这里/)
  await input.fill('离开前写完的对白')
  await page.getByTitle('返回剧本项目').click()
  await expect(page).toHaveURL(/\/projects$/)
  await expect.poll(() => writes).toEqual(['离开前写完的对白'])
  release()
  await expect(page.getByText(/离开前的编辑未能保存/)).toBeVisible()
  await page.goBack()
  await expect(input).toHaveValue('离开前写完的对白', { timeout: 3500 })
  await page.getByRole('button', { name: '重试保存' }).click()
  await expect(page.getByText('草稿已自动保存', { exact: true })).toBeVisible()
  await page.reload()
  await expect(input).toHaveValue('离开前写完的对白')
  expect(writes).toEqual(['离开前写完的对白', '离开前写完的对白'])
})

test('adopting a partial story keeps its backup until the draft is saved', async ({ page }) => {
  const path = '**/projects/adopt'
  const updates: Record<string, unknown>[] = []
  let deletes = 0
  await page.route(path, route => {
    const config = route.request().postDataJSON()?.config
    if (config?.story_draft) {
      updates.push(config)
      if (updates.length === 1) return route.fulfill({ status: 409, json: { detail: '模拟失败' } })
    }
    return route.fulfill({ json: { project: { id: 'adopt', config: {
      stage: 'script', story_draft_partial: { status: 'stopped', text: '写到雨停', idea: '初春的雨' },
    } } } })
  })
  await page.route(path + '/script', route => route.fulfill({ json: { raw_text: '', characters: [], episodes: [] } }))
  await page.route(path + '/ideate/partial', route => {
    deletes++
    return route.fulfill({ json: { ok: true } })
  })
  await page.goto('/comic/adopt')
  await page.getByRole('button', { name: '填进原文框', exact: true }).click()
  const retry = page.getByRole('button', { name: '重试保存' })
  await expect(retry).toBeVisible()
  expect(deletes).toBe(0)
  await retry.click()
  await expect(page.getByText('草稿已自动保存', { exact: true })).toBeVisible()
  expect(updates).toHaveLength(2)
  expect(updates[1]).toMatchObject({ story_draft: '写到雨停', story_draft_partial: null })
  expect(deletes).toBe(0)
})

test('reverting a draft during autosave persists the final text after reload', async ({ page }) => {
  const initial = '第一幕'
  let saved = initial
  const writes: string[] = []
  let release!: () => void
  const hold = new Promise<void>(resolve => { release = resolve })
  await page.route('**/projects/autosave', async route => {
    const draft = route.request().postDataJSON()?.config?.story_draft
    if (typeof draft === 'string') {
      writes.push(draft)
      if (writes.length === 1) await hold
      saved = draft
    }
    return route.fulfill({ json: { project: { id: 'autosave', config: { stage: 'script', story_draft: saved } } } })
  })
  await page.route('**/autosave/script', route => route.fulfill({ json: { raw_text: '', characters: [], episodes: [] } }))
  await page.goto('/comic/autosave')
  const input = page.getByPlaceholder(/把小说或剧本原文粘贴到这里/)
  await expect(input).toHaveValue(initial)
  await input.fill('第二幕')
  await expect.poll(() => writes).toEqual(['第二幕'])
  await input.fill(initial)
  await input.blur()
  release()
  await expect.poll(() => writes).toEqual(['第二幕', initial])
  await expect(page.getByText('草稿已自动保存', { exact: true })).toBeVisible()
  await page.reload()
  await expect(input).toHaveValue(initial)
})

test('clearing a restored draft keeps the editor open and lets an empty save be retried', async ({ page }) => {
  let saved = '已有草稿'
  const writes: string[] = []
  await page.route('**/projects/retry-draft', async route => {
    const draft = route.request().postDataJSON()?.config?.story_draft
    if (typeof draft === 'string') {
      writes.push(draft)
      if (writes.length === 1) return route.fulfill({ status: 409, json: { detail: '保存失败' } })
      saved = draft
    }
    return route.fulfill({ json: { project: { id: 'retry-draft', config: { stage: 'script', story_draft: saved } } } })
  })
  await page.route('**/retry-draft/script', route => route.fulfill({ json: { raw_text: '', characters: [], episodes: [] } }))
  await page.goto('/comic/retry-draft')
  const input = page.getByPlaceholder(/把小说或剧本原文粘贴到这里/)
  await expect(input).toHaveValue(saved)
  await input.fill('')
  await expect(input).toBeFocused()
  const retry = page.getByRole('button', { name: '重试保存' })
  await expect(retry).toBeVisible()
  await retry.click()
  await expect(page.getByText('草稿已自动保存', { exact: true })).toBeVisible()
  expect(writes).toEqual(['', ''])
  await expect(page.getByRole('button', { name: '开始分析', exact: true })).toBeDisabled()
  await page.reload()
  await page.getByRole('button', { name: '粘贴或上传剧本' }).click()
  await expect(input).toHaveValue('')
})

test('a slow script import preserves newer file selections and manual edits', async ({ page }) => {
  await page.route('**/projects/import-test', route => route.fulfill({ json: {
    project: { id: 'import-test', config: { stage: 'script' } },
  } }))
  await page.route('**/import-test/script', route => route.fulfill({ json: { raw_text: '', characters: [], episodes: [] } }))
  await page.goto('/comic/import-test')
  await page.getByRole('button', { name: '粘贴或上传剧本' }).click()
  const input = page.getByPlaceholder(/把小说或剧本原文粘贴到这里/)
  async function drop(text: string, delayed: boolean) {
    await input.evaluate((el, args) => {
      const file = new File([args.text], '剧本.txt')
      if (args.delayed) {
        file.arrayBuffer = async () => {
          await new Promise(resolve => window.addEventListener('finish-import', resolve, { once: true }))
          return new TextEncoder().encode(args.text).buffer
        }
      }
      const transfer = new DataTransfer()
      transfer.items.add(file)
      el.dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer: transfer }))
    }, { text, delayed })
  }
  async function finish() {
    await page.evaluate(async () => {
      window.dispatchEvent(new Event('finish-import'))
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    })
  }
  await drop('较慢的第一份', true)
  await drop('最后选的文件', false)
  await expect(input).toHaveValue('最后选的文件')
  await finish()
  await expect(input).toHaveValue('最后选的文件')
  await drop('较慢的第三份', true)
  await page.getByRole('button', { name: '替换', exact: true }).click()
  await input.fill('最后选的文件，手动补一句')
  await finish()
  await expect(input).toHaveValue('最后选的文件，手动补一句')
})

test('a pending continuation file can be replaced or edited without losing the latest source', async ({ page }) => {
  const id = 'continuation-files'
  const path = '**/projects/' + id
  const episode = { id: 'ep1', project_id: id, index: 1, title: '旧集', script_text: '旧稿' }
  await page.route(path, route => route.fulfill({ json: { project: { id, config: { stage: 'script' } } } }))
  await page.route(path + '/script', route => route.fulfill({ json: { raw_text: '旧稿', episodes: [episode], characters: [], summary: { logline: '旧稿' } } }))
  await page.addInitScript(() => {
    const read = File.prototype.arrayBuffer
    File.prototype.arrayBuffer = async function () {
      if (this.name === '慢.txt') {
        await new Promise(resolve => window.addEventListener('finish-read', resolve, { once: true }))
        return new TextEncoder().encode('先选的慢文件').buffer
      }
      return read.call(this)
    }
  })
  await page.goto('/comic/' + id)
  await page.getByRole('button', { name: '故事设定', exact: true }).click()
  await page.getByRole('button', { name: '继续导入下一部分' }).click()
  const dialog = page.getByRole('dialog', { name: '继续导入下一部分' })
  const source = dialog.getByLabel('下一部分的内容')
  const choose = (name: string, content: string) => dialog.locator('input[type=file]').setInputFiles({
    name, mimeType: 'text/plain', buffer: Buffer.from(content),
  })
  const finishRead = () => page.evaluate(async () => {
    window.dispatchEvent(new Event('finish-read'))
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  })
  await choose('慢.txt', '旧文件')
  await expect(source).toBeEditable({ timeout: 3000 })
  await expect(dialog.getByRole('button', { name: '解析成分集' })).toBeDisabled()
  const chooser = page.waitForEvent('filechooser')
  await dialog.getByRole('button', { name: '改选文件' }).press('Enter')
  await (await chooser).setFiles({ name: '新.txt', mimeType: 'text/plain', buffer: Buffer.from('新选的章节') })
  await expect(source).toHaveValue('新选的章节')
  await finishRead()
  await expect(source).toHaveValue('新选的章节')
  await choose('慢.txt', '旧文件')
  await page.getByRole('button', { name: '替换', exact: true }).click()
  await source.fill('改用手写的章节')
  await expect(dialog.getByRole('button', { name: '解析成分集' })).toBeEnabled()
  await finishRead()
  await expect(source).toHaveValue('改用手写的章节')
  await choose('空.txt', '')
  await page.getByRole('button', { name: '替换', exact: true }).click()
  await expect(dialog.getByRole('alert')).toContainText('这个文件是空的')
  await expect(source).toHaveValue('改用手写的章节')
  await source.fill('继续补写的章节')
  await expect(dialog.getByRole('alert')).toHaveCount(0)
  await source.fill('')
  await choose('慢.txt', '旧文件')
  await dialog.getByRole('button', { name: '取消', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  await finishRead()
  await expect(page.getByText(/已读入 慢\.txt/)).toHaveCount(0)
})

test('incomplete continuation episodes link to the first missing field after renumbering', async ({ page }) => {
  const id = 'incomplete-preview'
  await page.setViewportSize({ width: 1280, height: 650 })
  const path = '**/projects/' + id
  const episode = { project_id: id, id: 'ep1', index: 1, title: '旧集', script_text: '旧稿' }
  const drafts = ['序幕', '车站', '来信', '重逢'].map(title => ({ title, script_text: title + '的正文' }))
  await page.route(path, route => route.fulfill({ json: { project: { id, config: { stage: 'script' } } } }))
  await page.route(path + '/script', route => route.fulfill({ json: {
    raw_text: '旧稿', episodes: [episode], characters: [], summary: { logline: '旧稿' },
  } }))
  await page.route(path + '/episodes/parse', route => route.fulfill({ json: { episodes: drafts } }))
  await page.goto('/comic/' + id)
  await page.getByRole('button', { name: '故事设定', exact: true }).click()
  await page.getByRole('button', { name: '继续导入下一部分' }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('下一部分的内容').fill('故事的下一章')
  await dialog.getByRole('button', { name: '解析成分集' }).click()
  await dialog.getByLabel('第 4 集标题').fill('　')
  await dialog.getByRole('textbox', { name: '第 3 集 · 车站' }).fill(' \n')
  await expect(dialog.getByRole('button', { name: '追加 4 集' })).toBeDisabled()
  await dialog.getByRole('button', { name: '移出本次导入' }).first().click()
  const body = dialog.getByRole('textbox', { name: '第 2 集 · 车站' })
  const title = dialog.getByLabel('第 3 集标题')
  await dialog.getByRole('button', { name: '补填第 2 集正文' }).press('Enter', { timeout: 3000 })
  await expect(body).toBeFocused()
  await expect(body).toBeInViewport()
  await expect(body).toHaveAttribute('aria-invalid', 'true')
  await body.fill('最后一班车开走了。')
  await expect(dialog.getByRole('button', { name: '追加 3 集' })).toBeDisabled()
  await dialog.getByRole('button', { name: '补填第 3 集标题' }).click()
  await expect(title).toBeFocused()
  await title.fill('来信')
  await expect(dialog.getByRole('button', { name: /补填第/ })).toHaveCount(0)
  await expect(dialog.locator('[aria-invalid="true"]')).toHaveCount(0)
  await expect(dialog.getByRole('button', { name: '追加 3 集' })).toBeEnabled()
})

test('reviewing continuation source preserves the edited preview until a new parse succeeds', async ({ page }) => {
  const projectId = 'review-source'
  const path = '**/projects/' + projectId
  const episode = { id: 'ep1', index: 1, project_id: projectId, title: '旧集', script_text: '旧稿' }
  await page.route(path, route => route.fulfill({ json: { project: { id: projectId, config: { stage: 'script' } } } }))
  await page.route(path + '/script', route => route.fulfill({ json: {
    raw_text: '旧稿', episodes: [episode], characters: [], summary: { logline: '旧稿' },
  } }))
  const requests: string[] = []
  await page.route(path + '/episodes/parse', route => {
    const text = route.request().postDataJSON().text
    requests.push(text)
    if (requests.length === 2) return route.fulfill({ status: 400, json: { detail: '解析失败' } })
    return route.fulfill({ json: {
      episodes: [{ title: '雨夜', script_text: text }, { title: '回家', script_text: '回到灯下。' }],
      new_assets: [{ kind: 'prop', name: '雨伞', description: '' }],
    } })
  })
  await page.goto('/comic/' + projectId)
  await page.getByRole('button', { name: '故事设定', exact: true }).click()
  await page.getByRole('button', { name: '继续导入下一部分' }).click()
  const dialog = page.getByRole('dialog')
  const source = dialog.getByLabel('下一部分的内容')
  const original = '天黑了，她在雨里等。'
  await source.fill(original)
  await dialog.getByRole('button', { name: '解析成分集', exact: true }).click()
  const title = dialog.getByLabel('第 2 集标题')
  await title.fill('等人')
  await dialog.getByRole('textbox', { name: '第 2 集 · 等人' }).fill('她把伞收了起来。')
  await dialog.getByRole('button', { name: '移出本次导入' }).last().click()
  await dialog.getByRole('checkbox', { name: /雨伞/ }).uncheck()
  const back = dialog.getByRole('button', { name: '返回原文' })
  const resume = dialog.getByRole('button', { name: '返回分集预览' })
  await back.click()
  await expect(source).toHaveValue(original)
  await resume.click({ timeout: 5000 })
  await expect(title).toHaveValue('等人')
  await expect(dialog.getByRole('textbox', { name: '第 2 集 · 等人' })).toHaveValue('她把伞收了起来。')
  await expect(dialog.getByLabel('第 3 集标题')).toHaveCount(0)
  await expect(dialog.getByRole('checkbox', { name: /雨伞/ })).not.toBeChecked()
  expect(requests).toEqual([original])

  await back.click()
  const revised = original + '一辆车停了下来。'
  await source.fill(revised)
  await expect(resume).toHaveCount(0)
  await dialog.getByRole('button', { name: '重新解析', exact: true }).click()
  await expect(dialog.getByRole('alert')).toBeVisible()
  await dialog.getByRole('button', { name: '查看上次预览' }).click({ timeout: 5000 })
  await dialog.getByRole('button', { name: '撤销移除' }).click()
  await expect(dialog.getByLabel('第 3 集标题')).toHaveValue('回家')
  await expect(dialog.getByRole('textbox', { name: '第 3 集 · 回家' })).toHaveValue('回到灯下。')
  await dialog.getByRole('button', { name: '移出本次导入' }).last().click()
  await expect(title).toHaveValue('等人')
  await expect(dialog.getByRole('textbox', { name: '第 2 集 · 等人' })).toHaveValue('她把伞收了起来。')
  await dialog.getByRole('button', { name: '追加 1 集', exact: true }).click()
  await page.getByRole('dialog', { name: '采用上次预览追加？' }).getByRole('button', { name: '取消', exact: true }).click()
  await back.click()
  await expect(source).toHaveValue(revised)
  expect(requests).toEqual([original, revised])
  await dialog.getByRole('button', { name: '重新解析', exact: true }).click()
  await expect(dialog.getByRole('textbox', { name: '第 2 集 · 雨夜' })).toHaveValue(revised)
  await expect(dialog.getByLabel('第 3 集标题')).toBeVisible()
  await expect(dialog.getByRole('button', { name: '撤销移除' })).toHaveCount(0)
  expect(requests).toEqual([original, revised, revised])
})

test('reopening a partial import only offers to skip chapters that were saved in full', async ({ page }) => {
  const id = 'partial-import'
  const path = '**/projects/' + id
  let config = { stage: 'script' }
  const episodes = [{ project_id: id, id: 'ep1', index: 1, title: '旧集', script_text: '旧稿' }]
  await page.route(path, route => {
    if (route.request().method() === 'PATCH') config = { ...config, ...route.request().postDataJSON().config }
    return route.fulfill({ json: { project: { id, config } } })
  })
  await page.route(path + '/script', route => route.fulfill({ json: {
    raw_text: '旧稿', episodes, characters: [], summary: { logline: '旧稿' },
  } }))
  const drafts = [
    { title: '旧信', script_text: '旧城拆迁前夕，她从阁楼的地板下面翻出一封退回的信件。' },
    { title: '车站', script_text: '末班列车驶过山口，她独自站在月台等人，直到看见远处的灯火。' },
    { title: '渡口', script_text: '渡船缓缓离岸，码头上最后一盏灯也熄灭了。她攥着船票，仍然没有回头。' },
    { title: '船舱', script_text: '有人从舱底递出一封信。' },
  ]
  const chapters = ['第一章 旧信\n' + drafts[0].script_text, '第二章 车站\n' + drafts[1].script_text,
    '第三章 渡口\n' + drafts[2].script_text + '\n' + drafts[3].script_text]
  const next = '第四章 日出\n汽笛响过，她第一次看清了海岸线。'
  await page.route(path + '/episodes/parse', route => route.fulfill({ json: { episodes: drafts } }))
  await page.route(path + '/episodes/append', route => {
    const kept = route.request().postDataJSON().episodes as typeof drafts
    const added = kept.map((draft, offset) => ({
      ...draft, project_id: id, id: 'added' + offset, index: episodes.length + offset + 1,
    }))
    episodes.push(...added)
    return route.fulfill({ json: { episodes: added } })
  })
  await page.goto('/comic/' + id)
  await page.getByRole('button', { name: '故事设定', exact: true }).click()
  const open = page.getByRole('button', { name: '继续导入下一部分' })
  const dialog = page.getByRole('dialog')
  const source = dialog.getByLabel('下一部分的内容')
  await open.click()
  await source.fill(chapters.join('\n\n'))
  await dialog.getByRole('button', { name: '解析成分集' }).click()
  const remove = dialog.getByRole('button', { name: '移出本次导入' })
  await remove.first().click()
  await remove.last().click()
  const recorded = page.waitForResponse(response => response.url().endsWith('/projects/' + id) && response.request().method() === 'PATCH')
  await dialog.getByRole('button', { name: '追加 2 集' }).click()
  await recorded
  await expect(dialog).toHaveCount(0)
  await open.click()
  await expect(dialog.getByText(/上次导入/)).toBeVisible()
  const skip = dialog.getByRole('button', { name: '去掉这 1 章' })
  await source.fill(chapters[0] + '\n\n' + next)
  await expect(dialog.getByRole('alert')).toHaveCount(0)
  await source.fill(chapters[1] + '\n\n' + next)
  await skip.click()
  await expect(source).toHaveValue(next)
  const remaining = chapters[2] + '\n\n' + next
  await source.fill(remaining)
  await expect(skip).toHaveCount(0)
  const parsed = page.waitForRequest(path + '/episodes/parse')
  await dialog.getByRole('button', { name: '解析成分集' }).click()
  expect((await parsed).postDataJSON().text).toBe(remaining)
})

test('splitting an edited continuation preserves queued chapters through an append retry', async ({ page }) => {
  const projectId = 'continuation-queue'
  const path = '**/projects/' + projectId
  const episodes = [{ project_id: projectId, id: 'ep1', index: 1, title: '第一集', script_text: '旧稿' }]
  const parts: { label: string; from: number; to: number }[] = []
  let historyPatches = 0
  await page.route(path, route => {
    if (route.request().method() === 'PATCH' && route.request().postDataJSON().config?.import_parts) historyPatches++
    return route.fulfill({ json: { project: { id: projectId, config: { stage: 'script', import_parts: parts } } } })
  })
  await page.route(path + '/script', route => route.fulfill({ json: { raw_text: '旧稿', episodes, characters: [], summary: { logline: '旧稿' } } }))
  await page.route(path + '/episodes', route => route.fulfill({ json: { items: episodes } }))
  const parsed: string[] = []
  await page.route(path + '/episodes/parse', route => {
    parsed.push(route.request().postDataJSON().text)
    return route.fulfill({ json: { episodes: [{ title: '追踪', script_text: '追踪的分集正文' }] } })
  })
  let attempts = 0
  await page.route(path + '/episodes/append', route => {
    if (++attempts === 1) return route.fulfill({ status: 400, json: { detail: '追加失败' } })
    const index = episodes.length + 1
    const body = route.request().postDataJSON()
    const added = { ...body.episodes[0], project_id: projectId, id: 'ep' + index, index }
    episodes.push(added)
    parts.push({ ...body.import_part, at: new Date().toISOString(), from: index, to: index })
    return route.fulfill({ json: { episodes: [added], import_parts: parts } })
  })
  await page.goto('/comic/' + projectId)
  await page.getByRole('button', { name: '故事设定', exact: true }).click()
  await page.getByRole('button', { name: '继续导入下一部分' }).click()
  const dialog = page.getByRole('dialog')
  const source = dialog.getByLabel('下一部分的内容')
  const first = '第二章 风起\n' + '雨'.repeat(8000)
  const remaining = Array.from({ length: 17 }, (_, i) => `第${i + 3}章 灯火\n${'灯'.repeat(11500)}\n章末${i + 3}`)
  const original = [first, ...remaining].join('\n\n')
  await source.focus()
  await page.keyboard.insertText(original)
  expect((await source.inputValue()).length).toBe(original.length)
  expect((await source.inputValue()).endsWith('章末19')).toBe(true)
  const split = dialog.getByRole('button', { name: /按章节自动切分/ })
  await split.click()
  await expect(source).toHaveValue(first)
  const edited = first + '雪'.repeat(5000)
  await source.fill('')
  await dialog.getByRole('button', { name: '取消', exact: true }).click()
  const discard = page.getByRole('dialog', { name: '放弃还没导入的内容？' })
  await expect(discard).toBeVisible()
  await discard.getByRole('button', { name: '取消', exact: true }).click()
  await dialog.locator('input[type=file]').setInputFiles({
    name: '补写章节.txt', mimeType: 'text/plain', buffer: Buffer.from(edited),
  })
  await expect(source).toHaveValue(edited)
  await split.click()
  await expect(dialog.getByText(/第 1\/19 段/)).toBeVisible()

  const parse = dialog.getByRole('button', { name: '解析成分集', exact: true })
  const append = dialog.getByRole('button', { name: /追加 1 集/ })
  await parse.click()
  await dialog.getByLabel('第 2 集标题').fill('修改后的标题')
  await append.click()
  await expect(dialog.getByRole('alert')).toBeVisible()
  await expect(dialog.getByLabel('第 2 集标题')).toHaveValue('修改后的标题')
  await dialog.getByRole('button', { name: '返回原文' }).click()
  await source.fill('还没解析的新版。'.repeat(2400))
  await split.click()
  await dialog.getByRole('button', { name: '查看上次预览' }).click()
  await expect(page.getByRole('dialog', { name: '上次分集预览' })).toBeVisible()
  await append.click()
  await page.getByRole('button', { name: '采用上次预览', exact: true }).click()
  await parse.click()
  await append.click()
  for (const chapter of remaining) {
    await expect(source).toHaveValue(chapter)
    await parse.click()
    await append.click()
  }
  await expect(dialog).toHaveCount(0)
  expect(parsed.slice(0, 2).join('')).toBe(edited)
  expect(parsed.slice(2)).toEqual(remaining)
  expect(episodes).toHaveLength(20)
  expect(episodes[1].title).toBe('修改后的标题')
  expect(parts).toHaveLength(19)
  expect(parts.at(-1)).toMatchObject({ label: '第19章 灯火', from: 20, to: 20 })
  expect(historyPatches).toBe(0)
  await page.reload()
  await page.getByRole('button', { name: '故事设定', exact: true }).click()
  await page.getByRole('button', { name: '继续导入下一部分' }).click()
  await expect(dialog.getByText(/上次导入：第19章 灯火（第 20 集）/)).toBeVisible()
})

test('saves edits in order when switching assets while a write is pending', async ({ page }) => {
  const assets = ['甲', '乙'].map((name, i) => ({ id: 'a' + i, name, kind: 'character', status: 'pending', description: '' }))
  const writes: string[] = []
  let saved = ''
  let release!: () => void
  const hold = new Promise<void>(resolve => { release = resolve })
  await page.route('**/projects/editor', route => route.fulfill({ json: { project: { id: 'editor', config: { stage: 'assets' } } } }))
  await page.route('**/editor/script', route => route.fulfill({ json: { characters: [], episodes: [], raw_text: '' } }))
  await page.route('**/editor/assets', route => route.fulfill({ json: { items: assets } }))
  await page.route('**/image-prompt', route => route.fulfill({ json: { prompt: saved } }))
  await page.route('**/editor/assets/a0', async route => {
    const text = route.request().postDataJSON().image_prompt_override
    writes.push(text)
    if (writes.length === 1) await hold
    saved = text
    await route.fulfill({ json: { asset: assets[0] } })
  })
  await page.goto('/comic/editor')
  const editor = page.locator('textarea.sh-side-prompt')
  await editor.fill('第一版')
  await editor.blur()
  await expect.poll(() => writes.length).toBe(1)
  await editor.fill('最终版')
  await page.locator('[data-asset-id="a1"]').click()
  await page.locator('[data-asset-id="a0"]').click()
  release()
  await expect(editor).toHaveValue('最终版')
  expect(writes).toEqual(['第一版', '最终版'])
})

test('a canvas round trip keeps failed asset edits open and waits for the retry before returning', async ({ page }) => {
  const asset = { id: 'hero', name: '阿禾', kind: 'character', status: 'pending', description: '' }
  const writes: string[] = []
  let release!: () => void
  const hold = new Promise<void>(resolve => { release = resolve })
  await page.route('**/projects/film', route => route.fulfill({ json: { project: { id: 'film', config: { stage: 'assets' } } } }))
  await page.route('**/film/script', route => route.fulfill({ json: { characters: [], episodes: [], raw_text: '' } }))
  await page.route('**/film/assets', route => route.fulfill({ json: { items: [asset] } }))
  await page.route('**/image-prompt', route => route.fulfill({ json: { prompt: '蓝色外套' } }))
  await page.route('**/film/assets/hero', async route => {
    writes.push(route.request().postDataJSON().image_prompt_override)
    if (writes.length === 1) return route.fulfill({ status: 422, json: { detail: '写入失败' } })
    await hold
    await route.fulfill({ json: { asset } })
  })
  await page.goto('/comic/film?step=assets&from=canvas')
  const editor = page.locator('textarea.sh-side-prompt')
  await expect(editor).toHaveValue('蓝色外套')
  const back = page.locator('.sh-ws-back')
  await expect(back).toContainText('回到画布')
  await editor.fill('带银扣的蓝色外套')
  await back.click()
  await expect(page.locator('.sh-side-save.err')).toBeVisible()
  await expect(editor).toHaveValue('带银扣的蓝色外套')
  await back.click()
  await expect.poll(() => writes.length).toBe(2)
  await expect(page).toHaveURL(/\/comic\/film/)
  await expect(back).toBeDisabled()
  release()
  await expect(page).toHaveURL(/\/projects\/film\/canvas$/)
  expect(writes).toEqual(['带银扣的蓝色外套', '带银扣的蓝色外套'])
  await page.goto('/comic/film')
  await expect(back).toContainText('剧本项目')
})

test('asset prompts can return to the description template without a charge or a hidden override', async ({ page }) => {
  const asset = { id: 'hero', name: '阿禾', kind: 'character', status: 'pending', description: '深蓝外套',
    prompt: '定制服装', prompt_customized: true }
  const writes: string[] = []
  let submits = 0
  await page.route('**/projects/film', route => route.fulfill({ json: { project: { id: 'film', config: { stage: 'assets' } } } }))
  await page.route('**/film/script', route => route.fulfill({ json: { characters: [], episodes: [], raw_text: '' } }))
  await page.route('**/film/assets', route => route.fulfill({ json: { items: [asset] } }))
  await page.route('**/image-prompt', route => route.fulfill({ json: { prompt: asset.prompt } }))
  await page.route('**/film/assets/hero', route => {
    writes.push(route.request().postDataJSON().image_prompt_override)
    asset.prompt = '自动提示词 · 深蓝外套'
    asset.prompt_customized = false
    return route.fulfill({ json: { asset } })
  })
  await page.route('**/film/assets/hero/generate*', route => {
    submits++
    return route.fulfill({ status: 422, json: { detail: '只检查提交参数' } })
  })
  await page.goto('/comic/film')
  const editor = page.locator('textarea.sh-side-prompt')
  await expect(editor).toHaveValue('定制服装')
  const reset = page.getByRole('button', { name: '恢复自动提示词' })
  await reset.click()
  await page.locator('.sf-ask').getByRole('button', { name: '取消', exact: true }).click()
  expect(writes).toHaveLength(0)
  await reset.click()
  await page.locator('.sf-ask').getByRole('button', { name: '恢复自动', exact: true }).click()
  await expect(editor).toHaveValue('自动提示词 · 深蓝外套')
  await expect(reset).toHaveCount(0)
  expect(submits).toBe(0)
  await page.locator('.sh-side-gen').click()
  await expect.poll(() => submits).toBe(1)
  expect(writes).toEqual([''])
})
