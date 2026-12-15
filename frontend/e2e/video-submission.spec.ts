import { expect, test } from '@playwright/test'

for (const scenario of ['api', 'comfy', 'change project model', 'edit references']) {
  const comfy = scenario === 'comfy'
  const changeModel = scenario === 'change project model'
  const edit = scenario === 'edit references'
  const selected = comfy ? '__comfy_workflow__:studio' : 'demo:video'
  test(`video submission with a slow task list — ${scenario}`, async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('sf_token', 'ui-test'))
    const episode = { id: 'ep', project_id: 'film', index: 1, title: '开场' }
    const fragment = { id: 'f', project_id: 'film', episode_id: 'ep', index: 1, clip_index: 1, clip_id: 'c', duration_sec: 4 }
    const clip = { id: 'c', index: 1, source_segment_ids: ['f'], duration_sec: 4, prompt: '远处的灯亮了',
      shots: [], referenced_asset_ids: ['lamp'], version: 1 }
    const task = { id: 'job', domain: 'comic', task_type: 'render_fragment', status: 'queued', progress: 0,
      payload: { project_id: 'film', episode_id: 'ep', fragment_ids: ['f'], mode: 'video' } }
    const requests: Record<string, unknown>[] = []
    let release!: () => void
    const hold = new Promise<void>(resolve => { release = resolve })
    await page.route('**/api/v1/**', async route => {
      const url = new URL(route.request().url())
      const path = url.pathname
      if (path.endsWith('/clips/c') && route.request().method() === 'PATCH') {
        await new Promise(resolve => setTimeout(resolve, 400))
        return route.fulfill({ json: { clip: { ...clip, ...route.request().postDataJSON(), referenced_asset_ids: [] } } })
      }
      if (path.endsWith('/tasks/job/cancel')) {
        return route.fulfill({ status: 503, json: { detail: '停止服务暂时不可用' } })
      }
      if (path.endsWith('/render')) {
        requests.push(route.request().postDataJSON())
        return route.fulfill({ json: { task } })
      }
      if (path.endsWith('/tasks/active') && requests.length) {
        await hold
        return route.fulfill({ json: { items: [task] } })
      }
      if (path.endsWith('/comfy/workflows')) {
        if (scenario === 'api') await hold
        return route.fulfill({ json: { items: comfy ? [{ id: 'studio', name: '工作流', output_type: 'video', enabled: true }] : [] } })
      }
      if (path.endsWith('/models/available') && url.searchParams.get('scene') === 'video_generation') {
        if (comfy) await hold
        return route.fulfill({ json: { models: comfy ? [] : [
          { name: '视频模型', model_str: selected, provider_key: 'demo' },
          { name: '新模型', model_str: 'demo:new', provider_key: 'demo' },
          { name: '项目模型', model_str: 'project:default', provider_key: 'demo' },
        ] } })
      }
      const json = path.endsWith('/auth/me') ? { user: { id: 'tester', role: 'admin' } } :
        path.endsWith('/projects/film') ? { project: { id: 'film', title: '灯光', config: {
          stage: 'video', resolution: '1080p', video_model: 'project:default', episode_video_models: { ep: selected },
        } } } :
        path.endsWith('/script') ? { episodes: [episode], characters: [] } :
        path.endsWith('/assets') ? { items: [{ id: 'lamp', name: '灯', kind: 'prop', image_url: '/lamp.png' }] } :
        path.endsWith('/fragments') ? { episode, items: [fragment], clips: [clip] } : { items: [], models: [] }
      return route.fulfill({ json })
    })
    try {
      await page.goto(changeModel ? '/comic/film' : '/comic/film?episode=ep')
      if (changeModel) {
        await page.locator('.sh-sb-format .mp-trigger').click()
        await page.getByRole('menuitem', { name: 'demo' }).click()
        await page.getByRole('option', { name: /新模型/ }).click()
        await page.locator('.sh-sb-card').first().click()
      }
      if (edit) {
        const editor = page.getByRole('textbox', { name: '视频提示词' })
        await expect(editor).toContainText(clip.prompt)
        await editor.fill('空旷的街道')
      }
      await page.getByRole('button', { name: '生成视频', exact: true }).click()
      if (edit) {
        const confirm = page.getByRole('button', { name: '仍然生成' })
        await expect(confirm).toBeVisible({ timeout: 3000 })
        expect(requests).toHaveLength(0)
        await confirm.click()
      }
      await expect.poll(() => requests.length, { timeout: 2200 }).toBe(1)
      expect(requests[0]).toMatchObject({ model_str: changeModel ? 'demo:new' : selected, resolution: '1080p' })
      await expect(page.getByRole('button', { name: /停止出片/ }).first()).toBeVisible({ timeout: 2000 })
      if (scenario === 'api') {
        await page.getByRole('button', { name: /停止出片/ }).first().click()
        await page.getByRole('button', { name: '停止出片', exact: true }).click()
        await expect(page.getByText(/未能确认停止/)).toBeVisible({ timeout: 2500 })
      }
    } finally {
      release()
    }
  })
}
