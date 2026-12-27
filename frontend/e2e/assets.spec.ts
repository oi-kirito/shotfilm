import { expect, test } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { enterDemoWorkspace } from './auth'

test('asset counts include uploads and audio renders as playable media', async ({ page }) => {
  const pageErrors: string[] = []
  page.on('pageerror', (error) => pageErrors.push(error.message))
  await enterDemoWorkspace(page)

  const title = `E2E 音频验收 ${Date.now()}`
  const created = await page.evaluate(async (uploadTitle) => {
    const token = localStorage.getItem('sf_token') || ''
    const sampleRate = 8000
    const samples = 1600
    const buffer = new ArrayBuffer(44 + samples * 2)
    const view = new DataView(buffer)
    const ascii = (offset: number, value: string) => {
      for (let i = 0; i < value.length; i += 1) view.setUint8(offset + i, value.charCodeAt(i))
    }
    ascii(0, 'RIFF')
    view.setUint32(4, 36 + samples * 2, true)
    ascii(8, 'WAVE')
    ascii(12, 'fmt ')
    view.setUint32(16, 16, true)
    view.setUint16(20, 1, true)
    view.setUint16(22, 1, true)
    view.setUint32(24, sampleRate, true)
    view.setUint32(28, sampleRate * 2, true)
    view.setUint16(32, 2, true)
    view.setUint16(34, 16, true)
    ascii(36, 'data')
    view.setUint32(40, samples * 2, true)

    const form = new FormData()
    form.append('file', new File([buffer], 'e2e-audio.wav', { type: 'audio/wav' }))
    const upload = await fetch('/api/v1/assets/upload', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: form,
    })
    if (!upload.ok) throw new Error(`upload failed: ${upload.status}`)
    const asset = (await upload.json()).asset
    const patch = await fetch(`/api/v1/assets/${asset.id}`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ title: uploadTitle }),
    })
    if (!patch.ok) throw new Error(`patch failed: ${patch.status}`)
    return (await patch.json()).asset as { id: string; type: string }
  }, title)

  try {
    expect(created.type).toBe('audio')
    await page.getByRole('banner').getByRole('link', { name: '素材库', exact: true }).click()
    await expect(page.getByRole('heading', { name: '素材库' })).toBeVisible()

    const statsResponse = await page.request.get('/api/v1/assets/stats', {
      headers: { Authorization: `Bearer ${await page.evaluate(() => localStorage.getItem('sf_token') || '')}` },
    })
    expect(statsResponse.ok()).toBe(true)
    const stats = (await statsResponse.json()) as { total: number }
    expect(stats.total).toBeGreaterThan(0)

    const audioFilter = page.getByRole('tab', { name: /^音频\s*\d+$/ })
    await expect(audioFilter).toBeVisible()
    const count = Number((await audioFilter.innerText()).match(/\d+/)?.[0] || 0)
    expect(count).toBeGreaterThan(0)

    await audioFilter.click()
    const card = page.locator('.al-card').filter({ hasText: title })
    await expect(card).toBeVisible()
    const loaded = page.waitForResponse(r => new URL(r.url()).pathname.endsWith('.wav') && r.ok())
    await card.getByRole('button', { name: '试听', exact: true }).click()
    expect((await loaded).request().resourceType()).toBe('media')
    await page.screenshot({
      path: 'test-results/assets-audio-1536x1024.png',
      fullPage: true,
    })

    await card.locator('.al-body').click()
    const dialog = page.locator('.sf-modal')
    await expect(dialog.getByText(title, { exact: true }).first()).toBeVisible()
    await expect(dialog.locator('audio')).toBeVisible()
    await expect(dialog.locator('audio')).toHaveAttribute('src', /\.wav(?:\?|$)/)
    expect(pageErrors).toEqual([])
  } finally {
    await page.evaluate(
      async ({ id }) => {
        const token = localStorage.getItem('sf_token') || ''
        const headers = { Authorization: `Bearer ${token}` }
        await fetch(`/api/v1/assets/${id}`, { method: 'DELETE', headers })
        await fetch(`/api/v1/assets/${id}/purge`, { method: 'DELETE', headers })
      },
      { id: created.id },
    )
  }
})

test('project-attached uploads remain visible in the asset library', async ({ page }) => {
  await enterDemoWorkspace(page)
  const token = await page.evaluate(() => localStorage.getItem('sf_token') || '')
  const headers = { Authorization: `Bearer ${token}` }
  const title = `项目归档素材 ${Date.now()}`

  const projectResponse = await page.request.post('/api/v1/projects', {
    headers,
    data: {
      title: `素材库归档验收 ${Date.now()}`,
      type: 'lishi_gudai',
      prod_style: '3d',
      shot_tier: 10,
      config: { stage: 'script', aspect_ratio: '9:16', resolution: '720p' },
    },
  })
  expect(projectResponse.ok()).toBe(true)
  const projectId = ((await projectResponse.json()).project as { id: string }).id

  const upload = await page.request.post('/api/v1/assets/upload', {
    headers,
    multipart: {
      project_id: projectId,
      file: {
        name: 'project-library.webp',
        mimeType: 'image/webp',
        buffer: readFileSync('public/comic-styles/cinematic-realism.webp'),
      },
    },
  })
  expect(upload.ok()).toBe(true)
  const uploadedAsset = (await upload.json()).asset as {
    id: string
    library_visible: boolean
  }
  expect(uploadedAsset.library_visible).toBe(false)
  const assetId = uploadedAsset.id
  const patched = await page.request.patch(`/api/v1/assets/${assetId}`, {
    headers,
    data: { title },
  })
  expect(patched.ok()).toBe(true)
  const listResponse = await page.request.get('/api/v1/assets', {
    headers,
    params: { type: 'image', limit: 200, offset: 0 },
  })
  expect(listResponse.ok()).toBe(true)
  const list = (await listResponse.json()) as {
    items: Array<{ id: string; title: string }>
  }
  expect(list.items.some((item) => item.id === assetId && item.title === title)).toBe(true)

  try {
    await page.getByRole('banner').getByRole('link', { name: '素材库', exact: true }).click()
    await page.getByRole('tab', { name: /^图片\s*\d+$/ }).click()
    await expect(page.locator('.al-card').filter({ hasText: title })).toBeVisible()
  } finally {
    await page.request.delete(`/api/v1/assets/${assetId}`, { headers })
    await page.request.delete(`/api/v1/assets/${assetId}/purge`, { headers })
    await page.request.delete(`/api/v1/projects/${projectId}`, { headers })
  }
})
