import { expect, test } from '@playwright/test'

test('home opens the library without losing its draft and new canvas keeps pick order after a rejected asset', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('sf_token', 'ui-test'))
  const items = ['场景', '角色'].map((title, i) => ({ id: 'pic' + i, title, type: 'image', url: '/static/' + i + '.png' }))
  const writes: unknown[] = []
  await page.route('**/api/v1/**', route => {
    const req = route.request()
    const path = new URL(req.url()).pathname
    if (req.method() === 'POST' && path.endsWith('/projects')) {
      writes.push(req.postDataJSON())
      return route.fulfill({ status: 422, json: { detail: '有素材已移入回收站' } })
    }
    const json = path.endsWith('/auth/me') ? { user: { id: 'tester' } } :
      path.endsWith('/assets/stats') ? { total: 2, by_type: { image: 2 }, favorited: 0 } :
      path.endsWith('/assets') ? { items, total: 2 } : { items: [], models: [], entries: [], count: 0 }
    return route.fulfill({ json })
  })
  await page.goto('/projects')
  const draft = page.getByPlaceholder(/写下人物/)
  await draft.fill('一场未完的雨')
  const link = page.getByRole('link', { name: '素材库' })
  for (const width of [1366, 390, 375, 320]) {
    await page.setViewportSize({ width, height: 720 })
    await expect(link).toBeInViewport()
    const logo = await page.getByRole('link', { name: 'ShotFilm' }).boundingBox()
    expect((await link.boundingBox())!.x).toBeGreaterThan(logo!.x + logo!.width)
  }
  await link.click()
  await page.getByRole('link', { name: '我的项目' }).click()
  await expect(draft).toHaveValue('一场未完的雨')
  await link.click()
  const picks = page.locator('.al-check')
  await expect(picks).toHaveCount(2)
  await picks.last().click()
  await picks.first().click()
  const bar = page.getByRole('toolbar', { name: '批量操作' })
  const create = bar.getByRole('button', { name: '新建画布', exact: true })
  await create.click()
  await page.keyboard.press('Escape')
  await expect(bar).toContainText('已选 2 个')
  expect(writes).toEqual([])
  await create.click()
  await page.locator('.sf-ask-in').fill('车站告别')
  await page.locator('.sf-ask').getByRole('button', { name: '创建并打开' }).click()
  await expect(page.getByText('有素材已移入回收站')).toBeVisible()
  await expect(bar).toContainText('已选 2 个')
  await expect(create).toBeEnabled()
  expect(writes).toEqual([{ title: '车站告别', canvas_asset_ids: ['pic1', 'pic0'] }])
})

test('failed unfavorites stay selected and retry keeps its original action', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('sf_token', 'ui-test'))
  const items = ['甲图', '乙图'].map((title, i) => ({ id: 'a' + i, title, type: 'image', is_favorited: true }))
  const writes: string[] = []
  await page.route('**/api/v1/**', async route => {
    const req = route.request()
    const url = new URL(req.url())
    if (req.method() === 'PATCH') {
      const id = url.pathname.split('/').pop()!
      expect(req.postDataJSON().is_favorited).toBe(false)
      writes.push(id)
      if (id === 'a1' && writes.filter(x => x === id).length === 1)
        return route.fulfill({ status: 409, json: { detail: '模拟失败' } })
      items.find(a => a.id === id)!.is_favorited = false
      return route.fulfill({ json: { ok: true } })
    }
    const favorites = items.filter(a => a.is_favorited)
    const rows = url.searchParams.get('favorited') ? favorites : items
    const json = url.pathname.endsWith('/auth/me') ? { user: { id: 'tester' } } :
      url.pathname.endsWith('/assets/stats') ? { total: 2, by_type: { image: 2 }, favorited: favorites.length } :
      url.pathname.endsWith('/assets') ? { items: rows, total: rows.length } : { items: [] }
    return route.fulfill({ json })
  })
  await page.goto('/assets')
  await page.getByTitle('只看收藏的素材').click()
  const cards = page.locator('.al-card[role="button"]')
  await expect(cards).toHaveCount(2)
  await expect(page.locator('.al-grid')).not.toHaveClass(/refreshing/)
  await cards.first().focus()
  await cards.first().press('Control+a')
  const toolbar = page.getByRole('toolbar', { name: '批量操作' })
  await toolbar.getByRole('button', { name: '取消收藏', exact: true }).click()
  await expect(cards).toHaveCount(1)
  await expect(cards).toHaveAccessibleName('乙图')
  await expect(toolbar).toContainText('已选 1 个')
  await toolbar.getByRole('button', { name: '取消收藏', exact: true }).click()
  await expect(page.getByText('没有收藏的素材', { exact: true })).toBeVisible()
  expect(writes.sort()).toEqual(['a0', 'a1', 'a1'])
})

test('a slow library count cannot overwrite recycle bin counts or block its list', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('sf_token', 'ui-test'))
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  await page.route('**/api/v1/**', async route => {
    const url = new URL(route.request().url())
    const trash = url.searchParams.get('trashed') === 'true'
    if (url.pathname.endsWith('/assets/stats')) {
      if (!trash) await gate
      return route.fulfill({ json: { total: trash ? 3 : 22, by_type: {}, favorited: 0 } })
    }
    return route.fulfill({ json: url.pathname.endsWith('/auth/me') ? { user: { id: 'tester' } } :
      { items: url.pathname.endsWith('/assets') && !trash ? [{ id: 'pic', title: '已加载', type: 'image' }] : [] } })
  })
  await page.goto('/assets')
  await expect(page.locator('.al-card[role="button"]')).toHaveAccessibleName('已加载')
  await page.getByTitle('删除的素材会先放在回收站，可以恢复').click()
  const tab = page.getByRole('tab', { name: /全部/ })
  await expect(tab).toContainText('3')
  const response = page.waitForResponse(r => r.url().includes('/assets/stats') && !r.url().includes('trashed=true'))
  release()
  await response
  await expect(tab).toContainText('3')
})
