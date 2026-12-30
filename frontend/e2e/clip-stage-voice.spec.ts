import { expect, test } from '@playwright/test'

test('clip shows its episode voice, manual override, and saved choice after reopening', async ({ page }) => {
  const episode = { id: 'e2', project_id: 'stage-voice', index: 2, title: '第二集', status: 'ready' }
  const looks = ['幼年', '少年', '成年', '青年', '学生', '制服', '正装', '晚年']
    .map((label, i) => ({ id: String(i), label, url: `/portrait-${i}.png` }))
  const plans = looks.map((look, i) => ({
    id: 'p' + i, label: look.label, from_episode: i + 1, look_id: look.id, voice_key: i ? 'male_young' : 'child',
  }))
  const asset = { id: 'lu', name: '陆云', kind: 'character', looks, look_plans: plans, voice_key: 'child',
    image_url: looks[0].url, audio_url: '/static/generated/voice_old.mp3', voice_ref_source: 'voice' }
  const fragment = { id: 'f', project_id: 'stage-voice', episode_id: 'e2', index: 1, clip_index: 1, clip_id: 'c', duration_sec: 4 }
  let manual: string | null = null
  await page.route('**/api/v1/**', route => {
    const path = new URL(route.request().url()).pathname
    if (path.endsWith('/clip-looks')) {
      const body = route.request().postDataJSON()
      expect(body.clip_ids).toEqual(['c'])
      manual = body.look_id
      return route.fulfill({ json: { updated: [1], changed: [1] } })
    }
    const clip = { id: 'c', index: 1, source_segment_ids: ['f'], duration_sec: 4, prompt: '陆云开口', shots: [],
      referenced_asset_ids: ['lu'], asset_looks: manual ? { lu: { look: manual } } : {}, version: 1 }
    const json = path.endsWith('/auth/me') ? { user: { id: 'tester', role: 'admin' } } :
      path.endsWith('/projects/stage-voice') ? { project: { id: 'stage-voice', title: '角色分集', config: { stage: 'video' } } } :
      path.endsWith('/script') ? { episodes: [episode], characters: [] } :
      path.endsWith('/voices') ? { items: [{ key: 'child', name: '童声', sample_url: '/voice_samples/child.mp3' },
        { key: 'male_young', name: '青年男声', sample_url: '/voice_samples/male_young.mp3' }] } :
      path.endsWith('/assets') ? { items: [asset] } :
      path.endsWith('/fragments') ? { episode, items: [fragment], clips: [clip] } : { items: [], models: [] }
    return route.fulfill({ json })
  })
  await page.goto('/comic/stage-voice?episode=e2')
  const picker = page.getByRole('button', { name: '陆云的片段形象' })
  await expect(page.getByText('声音 · 少年 · 青年男声')).toBeVisible()
  const thumb = page.locator('[data-peek-anchor="lu"]')
  await expect(thumb.locator('img')).toHaveAttribute('src', /portrait-1/)
  await thumb.click()
  const preview = page.getByRole('dialog', { name: '素材预览：陆云' })
  await expect(preview.getByRole('img', { name: '陆云' })).toHaveAttribute('src', /portrait-1/)
  const sample = page.waitForRequest(r => new URL(r.url()).pathname.endsWith('/voice_samples/male_young.mp3'))
  await preview.getByRole('button', { name: '试听声音：青年男声' }).click()
  await sample
  await page.keyboard.press('Escape')
  await picker.press('ArrowDown')
  const auto = page.getByRole('option', { name: '自动：少年' })
  await expect(auto).toBeFocused()
  await auto.press('End')
  const last = page.getByRole('option', { name: '晚年' })
  await expect(last).toBeFocused()
  await expect(last).toBeInViewport({ ratio: 0.98 })
  await last.press('Escape')
  await expect(picker).toBeFocused()
  await picker.press('Enter')
  await expect(auto).toBeFocused()
  await auto.press('ArrowDown')
  const current = page.getByRole('option', { name: '幼年（当前）' })
  await expect(current).toBeFocused()
  await current.press('Enter')
  await expect(page.getByText('声音 · 幼年 · 童声')).toBeVisible()
  await expect(picker).toBeFocused()
  await expect(thumb.locator('img')).toHaveAttribute('src', /portrait-0/)
  await expect(page.getByRole('button', { name: '试听声音：童声' })).toBeVisible()
  await page.reload()
  await expect(picker).toHaveText('幼年（当前）')
  await expect(page.getByText('声音 · 幼年 · 童声')).toBeVisible()
  await picker.click()
  await auto.click()
  await expect(page.getByText('声音 · 少年 · 青年男声')).toBeVisible()
})

test('changing the backup voice retries in place and preserves the uploaded recording', async ({ page }) => {
  const asset = { id: 'lu', name: '陆云', kind: 'character', status: 'ready', description: '少年',
    voice_key: 'child', voice_ref_source: 'upload', audio_url: '/uploads/actor.wav', audio_seconds: 8 }
  const writes: unknown[] = []
  await page.route('**/api/v1/**', route => {
    const path = new URL(route.request().url()).pathname
    if (path.endsWith('/assets/lu') && route.request().method() === 'PATCH') {
      writes.push(route.request().postDataJSON())
      if (writes.length === 1) return route.fulfill({ status: 500, json: { detail: '暂时无法保存' } })
      asset.voice_key = route.request().postDataJSON().voice_key
      return route.fulfill({ json: { asset } })
    }
    const json = path.endsWith('/auth/me') ? { user: { id: 'test' } } :
      path.endsWith('/projects/backup') ? { project: { id: 'backup', title: '角色声音', config: { stage: 'assets' } } } :
      path.endsWith('/script') ? { episodes: [], characters: [], summary: { logline: '测试' } } :
      path.endsWith('/image-prompt') ? { prompt: '' } :
      path.endsWith('/assets') ? { items: [asset] } :
      path.endsWith('/voices') ? { items: [{ key: 'child', name: '童声' }, { key: 'young', name: '青年男声' }] } :
      { items: [], models: [] }
    return route.fulfill({ json })
  })
  await page.goto('/comic/backup')
  await page.getByRole('button', { name: '♪ 声音参考' }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.locator('audio[controls]')).toHaveAttribute('src', /actor\.wav$/)
  await dialog.getByText('青年男声', { exact: true }).click()
  const confirm = dialog.getByRole('button', { name: '确认绑定' })
  await confirm.click()
  await expect(dialog.getByRole('button', { name: /青年男声/, pressed: true })).toBeVisible()
  await confirm.click()
  await expect(dialog).toHaveCount(0)
  await page.reload()
  await page.getByRole('button', { name: '♪ 声音参考' }).click()
  await expect(dialog.getByRole('button', { name: /青年男声/, pressed: true })).toBeVisible()
  await expect(dialog.locator('audio[controls]')).toHaveAttribute('src', /actor\.wav$/)
  expect(writes).toEqual([{ voice_key: 'young' }, { voice_key: 'young' }])
})
