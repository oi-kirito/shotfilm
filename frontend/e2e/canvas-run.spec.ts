import { expect, test } from '@playwright/test'
import { enterDemoWorkspace } from './auth'

test('canvas run shows upstream text, renders image and video, and shares the captured frame with the library', async ({ page }, testInfo) => {
  test.setTimeout(90_000)
  // 只使用隔离的模拟后端，运行测试时不改全局服务商配置。
  const health = await page.request.get('/api/v1/health')
  expect(health.ok()).toBe(true)
  expect(await health.json()).toMatchObject({ mock: true, has_ark_key: false })
  const errors: string[] = []
  page.on('pageerror', e => errors.push(e.message))
  await enterDemoWorkspace(page)
  const token = await page.evaluate(() => localStorage.getItem('sf_token') || '')
  const headers = { Authorization: 'Bearer ' + token }
  const models = await page.request.get('/api/v1/admin/models', { headers })
  expect(models.ok()).toBe(true)
  const { providers } = await models.json()
  for (const provider of providers) {
    if (provider.enabled) expect(['on', 'inherit']).toContain(provider.mock_mode)
  }
  await page.getByRole('button', { name: '新建空白画布' }).click()
  await expect(page).toHaveURL(/\/projects\/.+\/canvas/)
  const id = page.url().match(/\/projects\/([^/]+)\/canvas/)![1]
  const project = '/api/v1/projects/' + id
  const readGraph = async () => {
    const response = await page.request.get(project + '/canvas', { headers })
    expect(response.ok()).toBe(true)
    return (await response.json()).canvas as {
      nodes: Array<{ id: string; type: string; data: { prompt?: string; label: string; asset_id?: string } }>
      edges: Array<{ source: string; target: string }>
    }
  }

  try {
    await page.getByRole('button', { name: '搭建视频工作流' }).click()
    await page.getByRole('button', { name: '自己编写内容' }).click()
    const prompt = '雨夜老街，青年撑起雨伞走向车站。'
    await page.getByLabel('提示词内容').fill(prompt)
    await page.getByLabel('提示词内容').press('Tab')
    await expect.poll(async () => (await readGraph()).nodes.some(n => n.data.prompt === prompt)).toBe(true)
    const art = page.locator('.sf-node-image_generation').first()
    const motion = page.locator('.sf-node-video_generation').first()
    await art.click({ position: { x: 36, y: 36 } })
    await expect(art.getByRole('button', { name: /查看上游文本/ })).toContainText(prompt)
    await expect(art.getByText('请输入提示词')).toHaveCount(0)
    await expect(art.locator('.sf-node-connections')).toContainText(/上游.*画面.*下游.*视频/)
    await art.getByRole('button', { name: '生成图片', exact: true }).click()
    await expect(art.locator('.sf-node-preview img').first()).toBeVisible({ timeout: 30000 })
    await motion.click({ position: { x: 36, y: 36 } })
    await expect(motion.getByRole('button', { name: /查看上游文本/ })).toContainText(prompt)
    await motion.getByLabel('视频提示词', { exact: true }).fill('他撑起雨伞，缓步走进细雨。')
    await motion.getByRole('button', { name: '生成视频', exact: true }).click()

    const video = motion.locator('video').first()
    await expect(video).toBeVisible({ timeout: 30000 })
    await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.readyState)).toBeGreaterThanOrEqual(2)
    await motion.hover()
    await video.evaluate(async (v: HTMLVideoElement) => {
      v.pause()
      const time = Math.min(0.5, v.duration / 2)
      if (Math.abs(v.currentTime - time) < 0.01) return
      await new Promise<void>(resolve => {
        v.addEventListener('seeked', () => resolve(), { once: true })
        v.currentTime = time
      })
    })
    const captured = page.waitForResponse(r => r.url().endsWith(project + '/canvas/frame'))
    await motion.getByRole('button', { name: '截帧', exact: true }).click()
    expect((await captured).ok()).toBe(true)
    await expect.poll(async () => (await readGraph()).nodes.length).toBe(5)
    const graph = await readGraph()
    const frame = graph.nodes.find(n => n.data.label.startsWith('截帧 '))!
    const source = graph.nodes.find(n => n.type === 'video_generation')!
    expect(frame.data.asset_id).toBeTruthy()
    expect(graph.edges).toContainEqual(expect.objectContaining({ source: source.id, target: frame.id }))
    await expect(page.getByRole('button', { name: '用作下一镜首帧' })).toBeVisible()
    await page.screenshot({ path: testInfo.outputPath('canvas-result.png') })

    await page.goto('/assets?project_id=' + id)
    const cards = page.locator('.al-card[role="button"]')
    await expect(cards).toHaveCount(3)
    await expect(cards.filter({ hasText: frame.data.label })).toBeVisible()
    await expect(cards.filter({ hasText: '雨夜老街' })).toHaveCount(2)
    expect(errors).toEqual([])
    await page.screenshot({ path: testInfo.outputPath('library-results.png') })
  } finally {
    await page.request.delete(project, { headers })
  }
})
