import { expect, test } from '@playwright/test'

test('filters the asset inspector and batch selection, then returns from narrow detail', async ({ page }) => {
  const id = 'asset-filter-test'
  const assets = [
    { id: 'hero', name: '陆云', kind: 'character', aliases: ['小鬼头'], image_url: '/hero.png', status: 'ready' },
    { id: 'mentor', name: '怪人', kind: 'character', status: 'pending' },
    { id: 'room', name: '客栈', kind: 'scene', status: 'failed' },
  ].map(a => ({ description: '', prompt: '', image_prompt: '', ...a }))
  await page.addInitScript(() => localStorage.setItem('sf_token', 'ui-test'))
  let submitted: string[] = []
  await page.route('**/api/v1/**', route => {
    const path = new URL(route.request().url()).pathname
    if (path.endsWith('/assets/regenerate')) {
      submitted = route.request().postDataJSON().asset_ids
      return route.fulfill({ json: { task: { id: 'batch-test' } } })
    }
    const json = path.endsWith('/auth/me') ? { user: { id: 'ui-test', role: 'admin' } } :
      path.endsWith('/projects/' + id) ? { project: { id, title: '素材验收', config: { stage: 'assets' } } } :
      path.endsWith('/script') ? { summary: { logline: '测试' }, raw_text: '', characters: [], episodes: [] } :
      path.endsWith('/image-prompt') ? { prompt: '' } :
      { items: path.endsWith('/assets') ? assets : [], entries: [], models: [], routes: [] }
    return route.fulfill({ json })
  })
  await page.goto('/comic/' + id)
  const search = page.getByRole('searchbox', { name: '按素材名称或别名搜索' })
  await search.fill('小鬼头')
  await expect(page.locator('[data-asset-id]')).toHaveCount(1)
  await expect(page.locator('[data-asset-id="hero"]')).toBeVisible()
  await search.fill('')
  await page.getByRole('button', { name: /待生成\s*1/ }).click()
  await page.getByRole('button', { name: '全选', exact: true }).click()
  await expect(page.getByText('已选 1', { exact: true })).toBeVisible()
  await expect(page.locator('.sh-side-name')).toContainText('怪人')
  await page.getByRole('button', { name: '生成所选', exact: true }).click()
  await page.getByRole('button', { name: '开始生成', exact: true }).click()
  await expect.poll(() => submitted).toEqual(['mentor'])
  await page.getByRole('button', { name: /1 个素材出图失败/ }).click()
  await expect(page.locator('.sh-side-name')).toContainText('客栈')
  await expect(page.getByRole('button', { name: '全选', exact: true })).toBeVisible()
  await page.setViewportSize({ width: 670, height: 800 })
  await page.locator('[data-asset-id="room"]').click()
  await expect(page.locator('.sh-assets-left')).toBeHidden()
  await page.getByRole('button', { name: /返回场景列表/ }).click()
  await expect(page.locator('[data-asset-id="room"]')).toBeFocused()
})
