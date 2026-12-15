import { expect, test } from '@playwright/test'
import { enterDemoWorkspace } from './auth'

test('sidebar can be hidden, restored and remembers the choice', async ({ page }) => {
  await enterDemoWorkspace(page)

  const sidebar = page.locator('.sf-side')
  await expect(sidebar).toBeVisible()
  await expect(sidebar).not.toHaveClass(/collapsed/)
  const userName = page.locator('.sf-userchip-name')
  const accountName = page.locator('.sf-userchip-sub')
  expect(await userName.innerText()).not.toBe(await accountName.innerText())

  await page.getByRole('button', { name: '隐藏菜单' }).click()
  await expect(sidebar).toHaveClass(/collapsed/)
  await expect.poll(async () => (await sidebar.boundingBox())?.width || 0).toBeLessThanOrEqual(60)

  await page.reload()
  await expect(sidebar).toHaveClass(/collapsed/)
  await expect(page.getByRole('button', { name: '展开菜单' })).toBeVisible()

  await page.getByRole('button', { name: '展开菜单' }).click()
  await expect(sidebar).not.toHaveClass(/collapsed/)
  await expect.poll(async () => (await sidebar.boundingBox())?.width || 0).toBeGreaterThan(100)
})

test('narrow layout keeps navigation available without a collapsed rail', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await enterDemoWorkspace(page)

  await expect(page.getByRole('button', { name: '隐藏菜单' })).toBeHidden()
  await expect(page.getByRole('link', { name: '项目' })).toBeVisible()
  await expect(page.getByRole('link', { name: '素材库' })).toBeVisible()
  const sidebar = page.locator('.sf-side')
  await expect.poll(async () => (await sidebar.boundingBox())?.width || 0).toBeGreaterThan(380)
})

test('desktop update notice stays out of the way until an update exists', async ({ page }) => {
  await page.addInitScript(() => {
    let listener: ((state: unknown) => void) | null = null
    let current: Record<string, unknown> = {
      status: 'available',
      version: '0.1.3',
    }
    const emit = () => listener?.(current)
    ;(window as any).shotfilmDesktop = {
      getServerAddress: async () => window.location.origin,
      setServerAddress: async () => {},
      setSession: () => {},
      getVersion: async () => '0.1.2',
      getUpdateConfig: async () => ({
        currentVersion: '0.1.2',
        feedUrl: 'https://updates.example.com/stable/',
        enabled: true,
        packaged: true,
      }),
      setUpdateFeedUrl: async () => ({}),
      getUpdateState: async () => current,
      checkForUpdates: async () => ({ status: 'requested' }),
      downloadUpdate: async () => {
        current = { status: 'downloading', version: '0.1.3', percent: 58 }
        emit()
      },
      installUpdate: async () => true,
      onUpdateEvent: (next: (state: unknown) => void) => {
        listener = next
        return () => {
          listener = null
        }
      },
      onComfyLog: () => () => {},
    }
  })
  await enterDemoWorkspace(page)

  const notice = page.locator('.sf-update-notice')
  await expect(notice).toHaveAccessibleName('发现新版本 0.1.3')
  await expect(notice).toBeVisible()
  const sidebar = page.locator('.sf-side')
  const noticeBox = await notice.boundingBox()
  const userBox = await page.locator('.sf-userchip').boundingBox()
  expect(noticeBox && userBox && noticeBox.y < userBox.y).toBe(true)

  await notice.click()
  await expect(page.getByRole('button', { name: '正在下载 58%' })).toBeVisible()
  await page.screenshot({
    path: 'test-results/desktop-update-notice-1536x1024.png',
    fullPage: true,
  })

  await page.getByRole('button', { name: '隐藏菜单' }).click()
  await expect(sidebar).toHaveClass(/collapsed/)
  await expect(page.locator('.sf-update-notice-text')).toBeHidden()
  await expect.poll(async () => (await notice.boundingBox())?.width || 0).toBeLessThanOrEqual(36)
})
