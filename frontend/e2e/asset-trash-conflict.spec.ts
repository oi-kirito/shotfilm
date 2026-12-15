import { expect, test } from '@playwright/test'

test('undo a partial move to trash restores only files moved by this operation', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('sf_token', 'test'))
  const restored: string[] = []
  let moved = false
  await page.route('**/api/v1/**', route => {
    const path = new URL(route.request().url()).pathname
    if (path.endsWith('/batch-delete')) {
      moved = true
      return route.fulfill({ json: { deleted: 1, deleted_ids: ['a'] } })
    }
    if (path.endsWith('/restore')) restored.push(path.split('/').at(-2)!)
    const items = moved ? [] : ['a', 'b'].map(id => ({ id, title: id, type: 'image' }))
    const json = path.endsWith('/auth/me') ? { user: { id: 'test' } } :
      path.endsWith('/assets/stats') ? { total: items.length, favorited: 0, by_type: {} } :
      { items: path.endsWith('/assets') ? items : [] }
    return route.fulfill({ json })
  })
  await page.goto('/assets')
  await page.getByRole('button', { name: 'a', exact: true }).press('Control+a')
  await page.getByRole('toolbar').getByRole('button', { name: '删除', exact: true }).click()
  await page.getByRole('dialog').getByRole('button', { name: '移入回收站', exact: true }).click()
  await expect(page.getByText(/1 个素材状态已变化/)).toBeVisible()
  await page.getByRole('button', { name: '撤销', exact: true }).click()
  await expect.poll(() => restored).toEqual(['a'])
})

for (const timing of ['before delete completes', 'before undo']) {
  test(`switch project ${timing} keeps that project's rows and count`, async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('sf_token', 'test'))
    const projects = [{ id: 'a', title: '甲项目' }, { id: 'b', title: '乙项目' }]
    const rows = projects.map(p => ({ id: p.id, project_id: p.id, title: p.title + '素材', type: 'image' }))
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    let deleted = false
    await page.route('**/api/v1/**', async route => {
      const url = new URL(route.request().url())
      const path = url.pathname
      if (path.endsWith('/assets/a') && route.request().method() === 'DELETE') {
        await pending
        deleted = true
      }
      if (path.endsWith('/assets/a/restore')) deleted = false
      const items = rows.filter(row => row.project_id === url.searchParams.get('project_id') && !(row.id === 'a' && deleted))
      const json = path.endsWith('/auth/me') ? { user: { id: 'test' } } :
        path.endsWith('/assets/projects') ? { items: projects } :
        path.endsWith('/assets/stats') ? { total: items.length, by_type: {}, favorited: 0 } :
        { items, total: items.length }
      return route.fulfill({ json })
    })
    await page.goto('/assets?project_id=a')
    await page.getByRole('button', { name: '甲项目素材', exact: true }).hover()
    const started = page.waitForRequest(r => r.method() === 'DELETE')
    await page.getByRole('button', { name: '移入回收站', exact: true }).click()
    await started
    const undo = page.getByRole('button', { name: '撤销', exact: true })
    if (timing === 'before undo') {
      release()
      await expect(undo).toBeVisible()
    }
    await page.getByTitle('按来源项目筛选').click()
    await page.getByRole('option', { name: '乙项目' }).click()
    const item = page.getByRole('button', { name: '乙项目素材', exact: true })
    await expect(item).toBeVisible()
    if (timing === 'before delete completes') {
      release()
      await expect(undo).toBeVisible()
      await expect(page.getByText('乙项目 · 共 1 个', { exact: true })).toBeVisible()
    }
    const refresh = page.waitForRequest(r => new URL(r.url()).pathname.endsWith('/assets'))
    await undo.click()
    expect(new URL((await refresh).url()).searchParams.get('project_id')).toBe('b')
    expect(deleted).toBe(false)
    await expect(item).toBeVisible()
    await expect(page.getByText('乙项目 · 共 1 个', { exact: true })).toBeVisible()
  })
}
