import { expect, test } from '@playwright/test'

test('Muse gateway protocol prefills local address without an official API key', async ({ page }) => {
  page.setDefaultTimeout(10_000)
  const submissions: Record<string, unknown>[] = []
  await page.route('**/api/v1/**', async (route) => {
    const path = new URL(route.request().url()).pathname
    if (path === '/api/v1/auth/me') {
      await route.fulfill({ json: { user: {
        id: 'muse-ui-test', email: 'admin', nickname: 'Test',
        role: 'admin', is_admin: true, credits: 100,
      } } })
      return
    }
    if (path === '/api/v1/models/providers' && route.request().method() === 'POST') {
      submissions.push(route.request().postDataJSON())
      await route.fulfill({ json: { ok: true, key: 'muse', has_key: true } })
      return
    }
    await route.fulfill({ json: { items: [], models: [], routes: [] } })
  })
  await page.goto('/settings')
  await page.getByRole('button', { name: /Muse 网页桥接.*添加/ }).click()
  await expect(page.getByLabel('显示名称', { exact: true })).toHaveValue('Muse 网页桥接')
  await expect(page.getByLabel('渠道标识', { exact: true })).toHaveValue('muse')
  await expect(page.getByLabel('接口地址', { exact: true })).toHaveValue('http://127.0.0.1:18610/v1')
  await page.getByPlaceholder('桥接程序显示的密钥（没有可留空）').fill('test-local-key')
  await page.getByRole('button', { name: '添加并测试连接' }).click()
  await expect.poll(() => submissions).toHaveLength(1)
  expect(submissions[0]).toMatchObject({
    key: 'muse', base_url: 'http://127.0.0.1:18610/v1',
    protocol: 'muse2api', api_key: 'test-local-key',
  })
})
