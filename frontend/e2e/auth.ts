import { expect, type Page } from '@playwright/test'

export async function enterDemoWorkspace(page: Page) {
  await page.goto('/')
  await page.locator('.sf-login, .sf-app').first().waitFor()

  if (await page.locator('.sf-login').isVisible().catch(() => false)) {
    await page
      .getByLabel('账号或邮箱')
      .fill(process.env.SHOTFILM_E2E_USER || 'admin')
    await page.getByLabel('密码', { exact: true }).fill(process.env.SHOTFILM_E2E_PASSWORD || '')
    await page.getByRole('button', { name: '登录', exact: true }).click()
  }

  await expect(page.locator('.sf-app')).toBeVisible()
}
