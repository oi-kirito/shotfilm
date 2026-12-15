import { expect, test } from '@playwright/test'

for (const scenario of ['reveal audio', 'keep matching tab', 'respect navigation']) {
  const switchView = scenario === 'respect navigation'
  const matching = scenario === 'keep matching tab'
  test(`upload from image tab - ${scenario}`, async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('sf_token', 'test'))
    const rows: { id: string; type: string; title: string }[] = []
    let release!: () => void
    const wait = new Promise<void>(resolve => { release = resolve })
    await page.route('**/api/v1/**', async route => {
      const url = new URL(route.request().url())
      if (url.pathname.endsWith('/assets/upload')) {
        await wait
        const asset = { id: 'sample', type: matching ? 'image' : 'audio', title: matching ? '角色图' : '样音' }
        rows.push(asset)
        return route.fulfill({ json: { asset } })
      }
      const visible = rows.filter(a => !url.searchParams.get('type') || a.type === url.searchParams.get('type'))
      const json = url.pathname.endsWith('/auth/me') ? { user: { id: 'tester' } } :
        url.pathname.endsWith('/assets/stats') ? { total: rows.length, by_type: {}, favorited: 0 } :
        url.pathname.endsWith('/assets') ? { items: visible, total: visible.length } : { items: [] }
      return route.fulfill({ json })
    })
    await page.goto('/assets?type=image')
    const started = page.waitForRequest('**/assets/upload')
    await page.locator('input[type=file]').setInputFiles([
      { name: matching ? 'portrait.JPG' : 'voice.WAV', mimeType: matching ? 'image/jpeg' : 'audio/wav', buffer: Buffer.from('sample') },
      { name: 'bad.bmp', mimeType: 'image/bmp', buffer: Buffer.from('skip') },
    ])
    await started
    if (switchView) await page.getByRole('tab', { name: /^视频/ }).click()
    release()
    await expect(page.getByText(/已上传 1 个，跳过 1 个不支持的文件/)).toBeVisible()
    await expect(page.getByRole('tab', { selected: true })).toHaveText(switchView ? /视频/ : matching ? /图片/ : /全部/)
    if (!switchView) await expect(page.getByRole('button', { name: matching ? '角色图' : '样音', exact: true })).toBeVisible()
    expect(rows).toHaveLength(1)
  })
}
