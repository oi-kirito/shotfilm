import { expect, test } from '@playwright/test'
import { enterDemoWorkspace } from './auth'

test('canvas navigation can be hidden, restored and remembers the choice', async ({ page }) => {
  await enterDemoWorkspace(page)
  await page.getByRole('button', { name: '新建空白画布' }).click()
  const rail = page.getByRole('complementary', { name: '画布节点导航' })
  const toggle = page.getByRole('button', { name: '节点列表', exact: true })
  await expect(toggle).toBeVisible()
  if (!(await rail.isVisible())) await toggle.click()
  await expect(rail).toBeVisible()
  await page.getByRole('button', { name: '收起节点栏' }).click()
  await expect(rail).toBeHidden()
  await page.reload()
  await expect(toggle).toHaveAttribute('aria-pressed', 'false')
  await expect(rail).toBeHidden()
  await page.getByRole('button', { name: '展开节点栏' }).click()
  await expect(rail).toBeVisible()
  await expect.poll(async () => (await rail.boundingBox())?.width || 0).toBeGreaterThan(100)
  await page.reload()
  await expect(toggle).toHaveAttribute('aria-pressed', 'true')
  await expect(rail).toBeVisible()
})

test('narrow layout keeps the library and projects in reach', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await enterDemoWorkspace(page)
  const header = page.getByRole('banner')
  await header.getByRole('link', { name: '素材库', exact: true }).click()
  await expect(page.getByRole('heading', { name: '素材库' })).toBeVisible()
  await header.getByRole('link', { name: '我的项目' }).click()
  await expect(page.getByRole('heading', { name: '项目' })).toBeInViewport()
  expect(await header.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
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
  await expect.poll(async () => (await notice.boundingBox())?.width || 0).toBeLessThanOrEqual(40)
  const top = await page.getByRole('banner').boundingBox()
  expect((await notice.boundingBox())!.y).toBeGreaterThan(top!.y + top!.height)

  await notice.click()
  await expect(page.getByRole('button', { name: '正在下载 58%' })).toBeVisible()
  await page.screenshot({
    path: 'test-results/desktop-update-notice-1536x1024.png',
    fullPage: true,
  })

  await page.setViewportSize({ width: 390, height: 760 })
  await expect(notice).toBeInViewport()
  await expect(page.locator('.sf-update-notice-text')).toBeVisible()
  expect((await notice.boundingBox())!.width).toBeLessThanOrEqual(354)
})
