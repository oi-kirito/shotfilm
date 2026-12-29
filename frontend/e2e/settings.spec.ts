import { expect, test } from '@playwright/test'
import { enterDemoWorkspace } from './auth'

test('adds multiple cloud machines using only ComfyUI addresses', async ({ page }) => {
  const instances: Array<{ id: string; name: string; base_url: string; scope: string }> = []
  const scans: string[] = []
  await page.route('**/api/v1/**', async (route) => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    if (path.endsWith('/auth/me')) {
      return route.fulfill({ json: { user: { id: 'ui-test', role: 'admin', credits: 100 } } })
    }
    if (path.endsWith('/comfy/instances')) {
      if (request.method() === 'POST') {
        const instance = {
          ...request.postDataJSON(),
          id: `cloud-${instances.length + 1}`,
          status: 'online',
          queue_length: 0,
        }
        instances.push(instance)
        return route.fulfill({ json: { instance } })
      }
      return route.fulfill({ json: { items: instances } })
    }
    if (path.endsWith('/comfy/workflows/discover')) {
      const id = new URL(request.url()).searchParams.get('instance_id')!
      scans.push(id)
      return route.fulfill({ json: { items: [
        { name: id, path: 'workflows/' + '子目录/'.repeat(25) + id + '.json', importable: true, output_type: 'video' },
      ] } })
    }
    return route.fulfill({ json: { items: [], entries: [], models: [], routes: [] } })
  })
  await page.goto('/settings')
  for (const host of ['cloud-a.example.com', 'cloud-b.example.com']) {
    if (instances.length) await page.getByRole('button', { name: '再添加一台' }).click()
    const form = page.locator('.sh-comfy-address')
    await expect(form.getByRole('textbox')).toHaveCount(1)
    await form.getByLabel('新机器地址').fill(instances.length ? host : `https://${host}/`)
    await form.getByRole('button', { name: '连接', exact: true }).click()
    await expect(page.locator('.sh-set-machine').filter({ hasText: host })).toBeVisible()
    const scan = page.locator('.sf-comfy-form')
    await expect(scan.getByText(instances.at(-1)!.id, { exact: true })).toBeVisible()
    await expect(scan).toHaveCSS('background-color', 'rgb(18, 18, 22)')
    await expect(scan.getByRole('combobox')).toHaveCSS('color-scheme', 'dark')
    expect(await scan.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
  }
  expect(scans).toEqual(['cloud-1', 'cloud-2'])
  expect(instances.map(({ name, scope, base_url }) => ({ name, scope, base_url }))).toEqual([
    { name: 'cloud-a.example.com', scope: 'remote', base_url: 'https://cloud-a.example.com' },
    { name: 'cloud-b.example.com', scope: 'remote', base_url: 'https://cloud-b.example.com' },
  ])
})

test('settings dialog exposes model services and shows the test action with a visible icon', async ({ page }) => {
  await enterDemoWorkspace(page)

  await page.getByRole('banner').getByRole('button', { name: /模型服务/ }).click()
  await expect(page.getByRole('heading', { name: '模型服务', exact: true })).toBeVisible()
  await expect(page.getByText('开放 API Key')).toHaveCount(0)
  await expect(page.getByText('桌面更新')).toHaveCount(0)

  const providers = page.getByRole('navigation', { name: '模型服务' })
  await expect(providers.getByRole('button', { name: /ComfyUI/ })).toBeVisible()
  await expect(page.getByRole('tab', { name: '服务与模型' })).toHaveAttribute('aria-selected', 'true')

  const key = `e2e-${Date.now()}`
  const token = await page.evaluate(() => localStorage.getItem('sf_token') || '')
  const created = await page.evaluate(
    async ({ providerKey, authToken }) => {
      const response = await fetch('/api/v1/models/providers', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${authToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          key: providerKey,
          name: '设置验收渠道',
          base_url: 'https://example.com/v1',
          protocol: 'openai',
          enabled: true,
          sort_order: 999,
          api_key: 'e2e-placeholder',
        }),
      })
      return response.ok
    },
    { providerKey: key, authToken: token },
  )
  expect(created).toBe(true)
  try {
    await page.goto('/settings')
    await providers.getByRole('button', { name: /设置验收渠道/ }).click()
    const action = page.locator('.sh-set-vdetail').getByRole('button', { name: '测试连接', exact: true })
    await expect(action).toBeVisible()
    const styles = await action.evaluate((element) => {
      const button = getComputedStyle(element)
      const icon = element.querySelector('svg')
      return {
        background: button.backgroundColor,
        border: button.borderColor,
        color: button.color,
        iconWidth: icon?.getBoundingClientRect().width || 0,
      }
    })

    expect(styles.background).not.toBe(styles.color)
    expect(styles.border).not.toBe('rgb(0, 0, 0)')
    expect(styles.color).not.toBe('rgb(0, 0, 0)')
    expect(styles.iconWidth).toBeGreaterThan(8)

    await page.screenshot({
      path: 'test-results/settings-actions-1536x1024.png',
      fullPage: true,
    })
  } finally {
    await page.evaluate(
      async ({ providerKey, authToken }) => {
        await fetch(`/api/v1/models/providers/${providerKey}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${authToken}` },
        })
      },
      { providerKey: key, authToken: token },
    )
  }
})
