import { expect, test, type APIRequestContext } from '@playwright/test'
import { enterDemoWorkspace } from './auth'

type ProviderSnapshot = {
  key: string
  name: string
  base_url: string
  protocol: string
  enabled: boolean
  mock_mode: string
}

let providerSnapshots: ProviderSnapshot[] = []

async function adminHeaders(request: APIRequestContext) {
  const response = await request.post('/api/v1/auth/login', {
    data: {
      email: process.env.SHOTFILM_E2E_USER || 'admin',
      password: process.env.SHOTFILM_E2E_PASSWORD || '',
    },
  })
  expect(response.ok()).toBe(true)
  const login = (await response.json()) as { access_token: string }
  return { Authorization: `Bearer ${login.access_token}` }
}

test.beforeAll(async ({ request }) => {
  const headers = await adminHeaders(request)
  const response = await request.get('/api/v1/admin/models', { headers })
  expect(response.ok()).toBe(true)
  const models = (await response.json()) as { providers: ProviderSnapshot[] }
  providerSnapshots = models.providers.filter((provider) => provider.enabled)

  for (const provider of providerSnapshots) {
    const updated = await request.post('/api/v1/admin/models/providers', {
      headers,
      data: {
        key: provider.key,
        name: provider.name,
        base_url: provider.base_url,
        protocol: provider.protocol,
        enabled: provider.enabled,
        mock_mode: 'on',
      },
    })
    expect(updated.ok()).toBe(true)
  }
})

test.afterAll(async ({ request }) => {
  if (!providerSnapshots.length) return
  const headers = await adminHeaders(request)
  for (const provider of providerSnapshots) {
    const restored = await request.post('/api/v1/admin/models/providers', {
      headers,
      data: {
        key: provider.key,
        name: provider.name,
        base_url: provider.base_url,
        protocol: provider.protocol,
        enabled: provider.enabled,
        mock_mode: provider.mock_mode,
      },
    })
    expect(restored.ok()).toBe(true)
  }
})

test('canvas run animates, exposes connections and shares results with workspace', async ({
  page,
}) => {
  test.setTimeout(300_000)
  const pageErrors: string[] = []
  page.on('pageerror', (error) => pageErrors.push(error.message))

  await enterDemoWorkspace(page)

  await expect(page.getByRole('heading', { name: '项目' })).toBeVisible()
  await page.getByRole('button', { name: '新建项目' }).first().click()
  await page.getByPlaceholder('例：雨夜镇魂').fill(`画布生成验收 ${Date.now()}`)
  await page.getByRole('button', { name: '创建画布' }).click()
  await expect(page).toHaveURL(/\/projects\/.+\/canvas/)

  const projectId = page.url().match(/\/projects\/([^/]+)\/canvas/)?.[1] || ''
  expect(projectId).not.toBe('')

  const promptNode = page.locator('.beef-canvas-node').filter({ hasText: '提示词' }).first()
  await promptNode.click()
  await page
    .getByLabel('提示词内容')
    .fill('雨夜老街，女孩撑伞回头，电影感侧逆光，35mm 胶片质感')
  await page.getByLabel('提示词内容').press('Tab')
  await expect(page.getByLabel('提示词内容')).toHaveText(/雨夜老街/)
  await page.waitForTimeout(800)

  const imageCard = page.locator('.sf-node-card.sf-node-image_generation').first()
  await imageCard.locator('.sf-node-title').click({ force: true })
  await imageCard.getByRole('button', { name: '生成图片' }).click()

  await page
    .getByRole('complementary', { name: '画布节点导航' })
    .getByRole('button', { name: /图像生成/ })
    .click()
  await expect(imageCard).toHaveClass(/selected/)
  const connections = imageCard.locator('.sf-node-connections')
  await expect(connections).toBeVisible()
  await expect(connections.getByRole('button', { name: /提示词/ })).toBeVisible()
  await expect(connections.getByRole('button', { name: /视频生成/ })).toBeVisible()
  await connections.getByRole('button', { name: /提示词/ }).click()
  await expect(page.getByLabel('提示词内容')).toBeVisible()

  const imagePreview = imageCard.locator('.sf-node-preview img')
  await expect(imagePreview).toBeVisible({ timeout: 180_000 })
  await page
    .getByRole('complementary', { name: '画布节点导航' })
    .getByRole('button', { name: /图像生成/ })
    .click()
  await expect(imageCard.getByLabel('图像提示词')).toHaveValue(/雨夜老街/)

  const videoCard = page.locator('.sf-node-card.sf-node-video_generation').first()
  await page
    .getByRole('complementary', { name: '画布节点导航' })
    .getByRole('button', { name: /视频生成/ })
    .click()
  await videoCard.getByRole('button', { name: '生成视频' }).click()
  const video = videoCard.locator('.sf-node-preview video')
  await expect(video).toBeVisible({ timeout: 180_000 })
  await page
    .getByRole('complementary', { name: '画布节点导航' })
    .getByRole('button', { name: /视频生成/ })
    .click()
  await expect(videoCard.getByLabel('视频提示词')).toBeVisible()
  await expect
    .poll(async () => video.evaluate((element) => element.readyState), { timeout: 15_000 })
    .toBeGreaterThan(1)
  await video.evaluate(async (element) => {
    element.pause()
    if (element.readyState < 2) {
      await new Promise<void>((resolve) => {
        element.addEventListener('loadeddata', () => resolve(), { once: true })
      })
    }
    if (Math.abs(element.currentTime - 0.1) > 0.01) {
      await new Promise<void>((resolve) => {
        element.addEventListener('seeked', () => resolve(), { once: true })
        element.currentTime = 0.1
      })
    }
  })
  const frameUpload = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname === '/api/v1/assets/upload',
  )
  await videoCard.locator('.sf-node-preview').hover()
  await videoCard.getByRole('button', { name: '截帧' }).click()
  expect((await frameUpload).ok()).toBe(true)
  const frameCard = page
    .locator('.sf-node-card.sf-node-image_generation')
    .filter({ hasText: /^截帧/ })
  await expect(frameCard).toHaveCount(1)
  const videoNodeId = await videoCard.getAttribute('data-node-id')
  const frameNodeId = await frameCard.getAttribute('data-node-id')
  expect(videoNodeId).toBeTruthy()
  expect(frameNodeId).toBeTruthy()
  await expect(
    page.locator(
      `.beef-canvas-edge-group[data-source-id="${videoNodeId}"][data-target-id="${frameNodeId}"]`,
    ),
  ).toBeVisible()
  await page.screenshot({
    path: 'test-results/canvas-media-dark-1536x1024.png',
    fullPage: true,
  })

  await page.getByRole('tab', { name: '成片工作台' }).click()
  await expect(page).toHaveURL(/\/comic\/.+/)
  await page.getByLabel('项目工具').click()
  const resultsButton = page.getByRole('button', { name: /画布结果\s*[1-9]/ })
  await expect(resultsButton).toBeVisible()
  await resultsButton.click()
  await expect(page.getByRole('heading', { name: '画布生成结果' })).toBeVisible()
  expect(await page.locator('.sf-canvas-result').count()).toBeGreaterThanOrEqual(2)

  expect(pageErrors).toEqual([])
  await page.screenshot({
    path: 'test-results/canvas-run-workspace-1536x1024.png',
    fullPage: true,
  })

  const token = await page.evaluate(() => localStorage.getItem('sf_token') || '')
  await page.evaluate(
    async ({ id, authToken }) => {
      await fetch(`/api/v1/projects/${id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${authToken}` },
      })
    },
    { id: projectId, authToken: token },
  )
})
