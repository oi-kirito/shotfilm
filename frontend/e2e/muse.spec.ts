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
  await page.getByRole('button', { name: '新增渠道', exact: true }).click()
  const modal = page.locator('.sf-modal').filter({ has: page.getByRole('heading', { name: '新增渠道', exact: true }) })
  await modal.getByRole('button', { name: /火山方舟/ }).click()
  await page.getByRole('option', { name: 'Muse 网页桥接' }).click()
  await expect(modal.locator('input').nth(0)).toHaveValue('Muse')
  await expect(modal.locator('input').nth(1)).toHaveValue('muse')
  await expect(modal.locator('input').nth(2)).toHaveValue('http://127.0.0.1:18610/v1')
  await expect(modal.getByText('本机桥接密钥', { exact: true })).toBeVisible()
  await modal.getByPlaceholder('粘贴上游 API Key').fill('test-local-key')
  await page.screenshot({ path: 'test-results/muse-gateway-preset.png', fullPage: true })
  await modal.getByRole('button', { name: '创建渠道', exact: true }).click()
  await expect(modal).not.toBeVisible()
  expect(submissions).toHaveLength(1)
  expect(submissions[0]).toMatchObject({
    key: 'muse', base_url: 'http://127.0.0.1:18610/v1',
    protocol: 'muse2api', api_key: 'test-local-key',
  })
})
