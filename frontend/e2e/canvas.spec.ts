import { expect, test, type Page } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { enterDemoWorkspace } from './auth'

type CanvasSavePayload = {
  nodes: Array<{
    id: string
    type?: string
    position?: { x: number; y: number }
    data?: {
      prompt?: string
      source_prompt?: string
      params?: Record<string, unknown>
      asset_id?: string
      asset_kind?: string
      width?: number
      height?: number
      group_member_ids?: string[]
      prompt_reference_layout_version?: number
      prompt_reference_layout?: Array<{ assetId: string; offset: number }>
    }
  }>
  edges: Array<{ source: string; target: string; role?: string }>
}

type MockCanvasNode = {
  id: string
  type: string
  position: { x: number; y: number }
  data: Record<string, unknown>
}

type MockCanvasAsset = {
  id: string
  type: 'image' | 'video' | 'audio'
  title: string
  url: string
  [key: string]: unknown
}

type MockProjectAsset = {
  id: string
  name: string
  asset_id: string | null
  [key: string]: unknown
}

const E2E_VIDEO_BASE64 =
  'AAAAIGZ0eXBpc29tAAACAGlzb21pc28yYXZjMW1wNDEAAAAIZnJlZQAABf9tZGF0AAACrgYF//+q3EXpvebZSLeWLNgg2SPu73gyNjQgLSBjb3JlIDE2NSByMzIyMyAwNDgwY2IwIC0gSC4yNjQvTVBFRy00IEFWQyBjb2RlYyAtIENvcHlsZWZ0IDIwMDMtMjAyNSAtIGh0dHA6Ly93d3cudmlkZW9sYW4ub3JnL3gyNjQuaHRtbCAtIG9wdGlvbnM6IGNhYmFjPTEgcmVmPTMgZGVibG9jaz0xOjA6MCBhbmFseXNlPTB4MzoweDExMyBtZT1oZXggc3VibWU9NyBwc3k9MSBwc3lfcmQ9MS4wMDowLjAwIG1peGVkX3JlZj0xIG1lX3JhbmdlPTE2IGNocm9tYV9tZT0xIHRyZWxsaXM9MSA4eDhkY3Q9MSBjcW09MCBkZWFkem9uZT0yMSwxMSBmYXN0X3Bza2lwPTEgY2hyb21hX3FwX29mZnNldD0tMiB0aHJlYWRzPTYgbG9va2FoZWFkX3RocmVhZHM9MSBzbGljZWRfdGhyZWFkcz0wIG5yPTAgZGVjaW1hdGU9MSBpbnRlcmxhY2VkPTAgYmx1cmF5X2NvbXBhdD0wIGNvbnN0cmFpbmVkX2ludHJhPTAgYmZyYW1lcz0zIGJfcHlyYW1pZD0yIGJfYWRhcHQ9MSBiX2JpYXM9MCBkaXJlY3Q9MSB3ZWlnaHRiPTEgb3Blbl9nb3A9MCB3ZWlnaHRwPTIga2V5aW50PTI1MCBrZXlpbnRfbWluPTI1IHNjZW5lY3V0PTQwIGludHJhX3JlZnJlc2g9MCByY19sb29rYWhlYWQ9NDAgcmM9Y3JmIG1idHJlZT0xIGNyZj0yMy4wIHFjb21wPTAuNjAgcXBtaW49MCBxcG1heD02OSBxcHN0ZXA9NCBpcF9yYXRpbz0xLjQwIGFxPTE6MS4wMACAAAAAP2WIhAA7//7jq/gUv/DnP4ThOxAHRjT88Ul2zyEzccr/4HfTVgACxhlvQpxkyVRtABLAAAEsDNhjCaqck8/GoQAAAAxBmiRsQ7/+qZYAATsAAAAJQZ5CeIX/AAF3AAAACQGeYXRCvwAB8wAAAAkBnmNqQr8AAfMAAAASQZpoSahBaJlMCHf//qmWAAE7AAAAC0GehkURLC//AAF3AAAACQGepXRCvwAB8wAAAAkBnqdqQr8AAfMAAAASQZqsSahBbJlMCHf//qmWAAE7AAAAC0GeykUVLC//AAF3AAAACQGe6XRCvwAB8wAAAAkBnutqQr8AAfMAAAASQZrwSahBbJlMCHf//qmWAAE7AAAAC0GfDkUVLC//AAF3AAAACQGfLXRCvwAB8wAAAAkBny9qQr8AAfMAAAASQZs0SahBbJlMCHf//qmWAAE7AAAAC0GfUkUVLC//AAF3AAAACQGfcXRCvwAB8wAAAAkBn3NqQr8AAfMAAAASQZt4SahBbJlMCHf//qmWAAE7AAAAC0GflkUVLC//AAF3AAAACQGftXRCvwAB8wAAAAkBn7dqQr8AAfMAAAASQZu8SahBbJlMCHf//qmWAAE7AAAAC0Gf2kUVLC//AAF3AAAACQGf+XRCvwAB8wAAAAkBn/tqQr8AAfMAAAASQZvgSahBbJlMCHf//qmWAAE7AAAAC0GeHkUVLC//AAF3AAAACQGePXRCvwAB8wAAAAkBnj9qQr8AAfMAAAASQZokSahBaJlMCHf//qmWAAE7AAAAC0GeQkUVLC//AAF3AAAACQGeYXRCvwAB8wAAAAkBnmNqQr8AAfMAAAASQZpoSahBbJlMCG///qeEAAJvAAAAC0GehkUVLC//AAF3AAAACQGepXRCvwAB8wAAAAkBnqdqQr8AAfMAAAASQZqsSahBbJlMCG///qeEAAJuAAAAC0GeykUVLC//AAF3AAAACQGe6XRCvwAB8wAAAAkBnutqQr8AAfMAAAASQZrwSahBbJlMCF///oywAAmZAAAAC0GfDkUVLC//AAF3AAAACQGfLXRCvwAB8wAAAAkBny9qQr8AAfMAAAASQZsxSahBbJlMCFf//jhAACTgAAAFk21vb3YAAABsbXZoZAAAAAAAAAAAAAAAAAAAA+gAAAfQAAEAAAEAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAIAAAS+dHJhawAAAFx0a2hkAAAAAwAAAAAAAAAAAAAAAQAAAAAAAAfQAAAAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAQAAAAAFAAAAAyAAAAAAAJGVkdHMAAAAcZWxzdAAAAAAAAAABAAAH0AAABAAAAQAAAAAENm1kaWEAAAAgbWRoZAAAAAAAAAAAAAAAAAAAMgAAAGQAVcQAAAAAAC1oZGxyAAAAAAAAAAB2aWRlAAAAAAAAAAAAAAAAVmlkZW9IYW5kbGVyAAAAA+FtaW5mAAAAFHZtaGQAAAABAAAAAAAAAAAAAAAkZGluZgAAABxkcmVmAAAAAAAAAAEAAAAMdXJsIAAAAAEAAAOhc3RibAAAAMFzdHNkAAAAAAAAAAEAAACxYXZjMQAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAFAAMgASAAAAEgAAAAAAAAAARRMYXZjNjMuMS4xMDIgbGlieDI2NAAAAAAAAAAAAAAAABj//wAAADdhdmNDAWQADf/hABpnZAANrNlBQb+XARAAAAMAEAAAAwMg8UKZYAEABmjr48siwP34+AAAAAAQcGFzcAAAAAEAAAABAAAAFGJ0cnQAAAAAAAAX3AAAAAAAAAAYc3R0cwAAAAAAAAABAAAAMgAAAgAAAAAUc3RzcwAAAAAAAAABAAAAAQAAAaBjdHRzAAAAAAAAADIAAAABAAAEAAAAAAEAAAoAAAAAAQAABAAAAAABAAAAAAAAAAEAAAIAAAAAAQAACgAAAAABAAAEAAAAAAEAAAAAAAAAAQAAAgAAAAABAAAKAAAAAAEAAAQAAAAAAQAAAAAAAAABAAACAAAAAAEAAAoAAAAAAQAABAAAAAABAAAAAAAAAAEAAAIAAAAAAQAACgAAAAABAAAEAAAAAAEAAAAAAAAAAQAAAgAAAAABAAAKAAAAAAEAAAQAAAAAAQAAAAAAAAABAAACAAAAAAEAAAoAAAAAAQAABAAAAAABAAAAAAAAAAEAAAIAAAAAAQAACgAAAAABAAAEAAAAAAEAAAAAAAAAAQAAAgAAAAABAAAKAAAAAAEAAAQAAAAAAQAAAAAAAAABAAACAAAAAAEAAAoAAAAAAQAABAAAAAABAAAAAAAAAAEAAAIAAAAAAQAACgAAAAABAAAEAAAAAAEAAAAAAAAAAQAAAgAAAAABAAAKAAAAAAEAAAQAAAAAAQAAAAAAAAABAAACAAAAAAEAAAQAAAAAHHN0c2MAAAAAAAAAAQAAAAEAAAAyAAAAAQAAANxzdHN6AAAAAAAAAAAAAAAyAAAC9QAAABAAAAANAAAADQAAAA0AAAAWAAAADwAAAA0AAAANAAAAFgAAAA8AAAANAAAADQAAABYAAAAPAAAADQAAAA0AAAAWAAAADwAAAA0AAAANAAAAFgAAAA8AAAANAAAADQAAABYAAAAPAAAADQAAAA0AAAAWAAAADwAAAA0AAAANAAAAFgAAAA8AAAANAAAADQAAABYAAAAPAAAADQAAAA0AAAAWAAAADwAAAA0AAAANAAAAFgAAAA8AAAANAAAADQAAABYAAAAUc3RjbwAAAAAAAAABAAAAMAAAAGF1ZHRhAAAAWW1ldGEAAAAAAAAAIWhkbHIAAAAAAAAAAG1kaXJhcHBsAAAAAAAAAAAAAAAALGlsc3QAAAAkqXRvbwAAABxkYXRhAAAAAQAAAABMYXZmNjMuMS4xMDI='

async function mockCanvasProject(
  page: Page,
  {
    id,
    nodes,
    edges = [],
    assets = [],
    projectAssets = [],
    config = {},
    preview,
  }: {
    id: string
    nodes: MockCanvasNode[]
    edges?: Array<{ id: string; source: string; target: string; role?: string; data?: Record<string, unknown> }>
    assets?: MockCanvasAsset[]
    projectAssets?: MockProjectAsset[]
    config?: Record<string, unknown>
    preview?: Record<string, unknown>
  },
) {
  let revision = 1
  let canvasNodes = nodes
  let canvasEdges = edges
  const mockAssets = [...assets]
  const previewRequests: Array<Record<string, unknown>> = []
  const runRequests: Array<Record<string, unknown>> = []

  await page.route(
    new RegExp(`/api/v1/(?:projects/${id}(?:/|$)|assets(?:/upload)?(?:\\?|$))|/e2e-workspace-result\\.mp4$`),
    async (route) => {
      const request = route.request()
      const url = new URL(request.url())
      const method = request.method()

      if (url.pathname.endsWith('/e2e-workspace-result.mp4')) {
        await route.fulfill({
          status: 200,
          contentType: 'video/mp4',
          headers: { 'Accept-Ranges': 'bytes' },
          body: Buffer.from(E2E_VIDEO_BASE64, 'base64'),
        })
        return
      }

      if (url.pathname === '/api/v1/assets') {
        await route.fulfill({ json: { items: mockAssets, count: mockAssets.length } })
        return
      }

      if (url.pathname === '/api/v1/assets/upload' && method === 'POST') {
        const body = request.postDataBuffer()?.toString('utf8') || ''
        const filename = body.match(/filename="([^"]+)"/)?.[1] || 'upload.bin'
        const extension = filename.toLowerCase().split('.').pop() || ''
        const type =
          extension === 'mp4' ? 'video' : extension === 'mp3' ? 'audio' : 'image'
        const url =
          type === 'video'
            ? '/e2e-workspace-result.mp4'
            : type === 'audio'
              ? 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQAAAAA='
              : '/comic-styles/cinematic-realism.webp'
        const asset: MockCanvasAsset = {
          id: `uploaded-${filename.replace(/[^a-z0-9]/gi, '-')}`,
          type,
          title: filename.replace(/\.[^.]+$/, ''),
          url,
          thumbnail_url: type === 'image' ? url : null,
          width: type === 'audio' ? null : 1280,
          height: type === 'audio' ? null : 720,
          duration_sec: type === 'image' ? null : 2,
          library_visible: false,
        }
        mockAssets.push(asset)
        await route.fulfill({ json: { asset } })
        return
      }

      if (url.pathname === `/api/v1/projects/${id}`) {
        await route.fulfill({
          json: {
            project: {
              id,
              title: '画布验收项目',
              description: null,
              type: 'lishi_gudai',
              prod_style: '3d',
              shot_tier: 10,
              status: 'active',
              config,
              cover_url: null,
              created_at: null,
              updated_at: null,
            },
          },
        })
        return
      }

      if (url.pathname === `/api/v1/projects/${id}/assets`) {
        await route.fulfill({ json: { items: projectAssets } })
        return
      }

      if (url.pathname === `/api/v1/projects/${id}/canvas/preview`) {
        const body = request.postDataJSON() as {
          target_node_id?: string
          all?: boolean
        }
        previewRequests.push(body)
        await route.fulfill({
          json: {
            preview:
              preview ||
              {
                target_node_id: body.target_node_id || canvasNodes[0]?.id,
                entries: canvasNodes.map((node) => ({
                  node_id: node.id,
                  node_type: node.type,
                  signature: `signature-${node.id}`,
                  action: 'run',
                  credits: 0,
                  estimated_seconds: 1,
                })),
                reuse_count: 0,
                rerun_count: canvasNodes.length,
                blocked_count: 0,
                estimated_seconds: canvasNodes.length,
                estimated_credits: 0,
                local_tasks: 0,
                cloud_tasks: canvasNodes.length,
                signatures: {},
              },
            revision,
          },
        })
        return
      }

      if (url.pathname === `/api/v1/projects/${id}/canvas/runs` && method === 'POST') {
        const body = request.postDataJSON() as { target_node_id?: string }
        runRequests.push(body)
        await route.fulfill({
          json: {
            run: {
              id: 'mock-canvas-run',
              project_id: id,
              canvas_revision: revision,
              target_node_id: body.target_node_id,
              mode: 'incremental',
              status: 'succeeded',
              summary: { reuse_count: 0, rerun_count: canvasNodes.length },
              credits_estimated: 0,
              credits_spent: 0,
              error: null,
              started_at: '2026-10-25T00:00:00Z',
              finished_at: '2026-10-25T00:00:01Z',
              created_at: '2026-10-25T00:00:00Z',
              nodes: canvasNodes.map((node) => ({
                id: `node-run-${node.id}`,
                node_id: node.id,
                node_type: node.type,
                status: 'succeeded',
                input_signature: `signature-${node.id}`,
                result_version: `result-${node.id}`,
                result: {},
                asset_ids: [],
                task_id: null,
                error: null,
                blocking_reason: null,
                credits_estimated: 0,
                credits_spent: 0,
                started_at: '2026-10-25T00:00:00Z',
                finished_at: '2026-10-25T00:00:01Z',
              })),
            },
          },
        })
        return
      }

      if (url.pathname === `/api/v1/projects/${id}/canvas` && method === 'PUT') {
        const body = request.postDataJSON() as {
          nodes: MockCanvasNode[]
          edges: Array<{ id: string; source: string; target: string }>
          viewport: Record<string, number>
        }
        // 正式接口会把已完成任务的运行结果补到保存后的画布中。
        canvasNodes = body.nodes.map(node => {
          const initial = nodes.find(item => item.id === node.id && item.type === node.type)?.data
          if (!initial?.run_state || node.data.run_state) return node
          return { ...node, data: { ...node.data, status: initial.status, run_state: initial.run_state } }
        })
        canvasEdges = body.edges
        revision += 1
        await route.fulfill({
          json: {
            canvas: {
              project: { id, title: '画布验收项目', description: null },
              nodes: canvasNodes,
              edges: canvasEdges,
              viewport: body.viewport,
              revision,
              graph_saved: true,
              updated_at: '2026-10-25T00:00:00Z',
            },
          },
        })
        return
      }

      if (url.pathname === `/api/v1/projects/${id}/canvas`) {
        await route.fulfill({
          json: {
            canvas: {
              project: { id, title: '画布验收项目', description: null },
              nodes: canvasNodes,
              edges: canvasEdges,
              viewport: { x: 20, y: 20, zoom: 0.9 },
              revision,
              graph_saved: true,
              updated_at: '2026-10-25T00:00:00Z',
            },
          },
        })
        return
      }

      await route.fallback()
    },
  )

  return { previewRequests, runRequests }
}

async function waitForCanvasSave(
  page: Page,
  accepts: (payload: CanvasSavePayload) => boolean = () => true,
) {
  const response = await page.waitForResponse((candidate) => {
    const url = new URL(candidate.url())
    if (
      candidate.request().method() === 'PUT' &&
      /\/api\/v1\/projects\/[^/]+\/canvas$/.test(url.pathname) &&
      candidate.ok()
    ) {
      return accepts(candidate.request().postDataJSON() as CanvasSavePayload)
    }
    return false
  })
  await expect(page.locator('.sf-canvas-save')).toContainText('已保存')
  return response
}

async function buildVideoWorkflow(page: Page) {
  const saved = waitForCanvasSave(page, graph => graph.nodes.length === 4 && graph.edges.length === 3)
  await page.getByRole('button', { name: '搭建视频工作流' }).click()
  await saved
}

test('canvas alignment snaps at different zooms and Ctrl preserves free placement', async ({ page }, testInfo) => {
  await page.route('**/api/v1/**', async (route) => {
    if (new URL(route.request().url()).pathname === '/api/v1/auth/me') {
      await route.fulfill({ json: { user: { id: 'ui-test', role: 'admin', credits: 100 } } })
    } else {
      await route.fulfill({ json: { items: [], count: 0, entries: [], models: [], routes: [] } })
    }
  })
  for (const zoom of [1, 0.5]) {
    const id = `e2e-canvas-alignment-${zoom}`
    await mockCanvasProject(page, {
      id,
      nodes: [
        { id: 'moving', type: 'image_generation', position: { x: 100, y: 100 },
          data: { label: '镜头一', preview_url: '/comic-styles/cinematic-realism.webp', params: { ratio: '16:9' } } },
        { id: 'anchor', type: 'image_generation', position: { x: 700, y: 450 },
          data: { label: '镜头二', preview_url: '/comic-styles/cinematic-realism.webp', params: { ratio: '16:9' } } },
      ],
    })
    await page.goto(`/projects/${id}/canvas`)
    const node = page.locator('[data-canvas-node-id="moving"]')
    await expect(node.locator('img')).toBeVisible()
    await expect.poll(() => node.locator('img').evaluate((image) => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)
    await page.getByRole('button', { name: '缩放与定位', exact: true }).click()
    await page.getByRole('button', { name: `${zoom * 100}%`, exact: true }).click()
    const box = (await node.boundingBox())!
    const start = { x: box.x + 60 * zoom, y: box.y + 60 * zoom }
    await page.mouse.move(start.x, start.y)
    await page.mouse.down()
    await page.mouse.move(start.x + 597 * zoom, start.y, { steps: 8 })
    const guide = page.locator('.beef-canvas-alignment [data-axis="x"]')
    await expect(guide).toHaveAttribute('visibility', 'visible')
    await expect(guide).toHaveAttribute('x1', '700')
    await page.screenshot({ path: testInfo.outputPath(`canvas-alignment-${zoom}.png`) })
    const saved = waitForCanvasSave(page, (payload) => payload.nodes.find((item) => item.id === 'moving')?.position?.x === 700)
    await page.mouse.up()
    await saved
    await expect(guide).toHaveAttribute('visibility', 'hidden')

    const snapped = (await node.boundingBox())!
    await page.keyboard.down('Control')
    await page.mouse.move(snapped.x + 60 * zoom, snapped.y + 60 * zoom)
    await page.mouse.down()
    await page.mouse.move(snapped.x + 57 * zoom, snapped.y + 60 * zoom, { steps: 4 })
    await expect(guide).toHaveAttribute('visibility', 'hidden')
    const freeSave = waitForCanvasSave(page, (payload) => Math.abs((payload.nodes.find((item) => item.id === 'moving')?.position?.x || 0) - 697) < 0.01)
    await page.mouse.up()
    await page.keyboard.up('Control')
    await freeSave
    const undoSave = waitForCanvasSave(page, (payload) => payload.nodes.find((item) => item.id === 'moving')?.position?.x === 700)
    await page.keyboard.press('Control+z')
    await undoSave
    const redoSave = waitForCanvasSave(page, (payload) => Math.abs((payload.nodes.find((item) => item.id === 'moving')?.position?.x || 0) - 697) < 0.01)
    await page.keyboard.press('Control+Shift+z')
    await redoSave
    await page.reload()
    await expect(page.locator('[data-canvas-node-id="moving"]')).toHaveAttribute('style', /translate3d\(697px, 100px, 0px\)/)
  }
})

test('selection tool box-selects, shift-toggles and moves nodes together', async ({ page }, testInfo) => {
  await page.route('**/api/v1/**', async (route) => {
    await route.fulfill({ json: new URL(route.request().url()).pathname.endsWith('/auth/me')
      ? { user: { id: 'ui-test', role: 'admin', credits: 100 } }
      : { items: [], count: 0, entries: [], models: [], routes: [] } })
  })
  const id = 'e2e-canvas-multi-selection'
  await mockCanvasProject(page, { id, nodes: ['first', 'second', 'third'].map((nodeId, index) => ({
    id: nodeId, type: 'image_generation', position: { x: 160 + index * 440, y: 120 },
    data: { label: `画面 ${index + 1}`, preview_url: '/comic-styles/cinematic-realism.webp', params: { ratio: '9:16' } },
  })), edges: [{ id: 'first-second', source: 'first', target: 'second', role: 'first_frame' }] })
  await page.goto(`/projects/${id}/canvas`)
  const first = page.locator('[data-canvas-node-id="first"]')
  const second = page.locator('[data-canvas-node-id="second"]')
  const third = page.locator('[data-canvas-node-id="third"]')
  await expect(first.locator('img')).toBeVisible()
  const world = page.locator('.beef-canvas-world')
  const viewport = await world.evaluate((element) => (element as HTMLElement).style.transform)
  const firstBox = (await first.boundingBox())!
  const secondBox = (await second.boundingBox())!
  await page.mouse.move(firstBox.x - 16, firstBox.y - 30)
  await page.mouse.down()
  await page.mouse.move(secondBox.x + secondBox.width + 16, secondBox.y + secondBox.height + 16, { steps: 8 })
  await expect(page.locator('.beef-canvas-selection')).toBeVisible()
  await page.mouse.up()
  await expect(page.locator('.beef-canvas-node.is-selected')).toHaveCount(2)
  const selectionTools = page.getByRole('toolbar', { name: '多选节点操作' })
  await expect(selectionTools.getByText('2 个节点', { exact: true })).toBeVisible()
  expect(await world.evaluate((element) => (element as HTMLElement).style.transform)).toBe(viewport)
  for (const count of [3, 2]) {
    await page.keyboard.down('Shift')
    await third.locator('.sf-node-preview').click({ position: { x: 40, y: 40 } })
    await page.keyboard.up('Shift')
    await expect(page.locator('.beef-canvas-node.is-selected')).toHaveCount(count)
  }
  await page.keyboard.down('Control')
  await page.mouse.move(firstBox.x + 70, firstBox.y + 70)
  await page.mouse.down()
  await page.mouse.move(firstBox.x + 110, firstBox.y + 100, { steps: 8 })
  await page.mouse.up()
  await page.keyboard.up('Control')
  await expect.poll(async () => (await first.boundingBox())!.x - firstBox.x).toBeCloseTo(40, 0)
  expect((await second.boundingBox())!.x - secondBox.x).toBeCloseTo(40, 0)
  expect((await second.boundingBox())!.y - secondBox.y).toBeCloseTo(30, 0)
  await expect(page.locator('.beef-canvas-node.is-selected')).toHaveCount(2)
  await page.screenshot({ path: testInfo.outputPath('multi-selection.png') })
  await page.keyboard.press('Control+z')
  await expect.poll(async () => (await first.boundingBox())!.x).toBeCloseTo(firstBox.x, 0)
  await expect.poll(async () => (await second.boundingBox())!.x).toBeCloseTo(secondBox.x, 0)
  await page.keyboard.press('Control+a')
  await expect(page.locator('.beef-canvas-node.is-selected')).toHaveCount(3)
  await page.keyboard.press('Escape')
  await expect(page.locator('.beef-canvas-node.is-selected')).toHaveCount(0)
  expect(await world.evaluate((element) => (element as HTMLElement).style.transform)).toBe(viewport)

  await first.locator('.sf-node-preview').click({ modifiers: ['Shift'] })
  await second.locator('.sf-node-preview').click({ modifiers: ['Shift'] })
  await first.locator('.sf-node-preview').click({ button: 'right' })
  const grouped = waitForCanvasSave(page, (graph) => graph.nodes.some((node) =>
    node.type === 'group' && node.data?.group_member_ids?.length === 2,
  ))
  await page.getByRole('menuitem', { name: '编组', exact: true }).click()
  const graph = (await grouped).request().postDataJSON() as CanvasSavePayload
  const savedGroup = graph.nodes.find((node) => node.type === 'group')!
  expect(savedGroup.data?.group_member_ids).toEqual(['first', 'second'])
  expect(graph.edges).toEqual([expect.objectContaining({ source: 'first', target: 'second' })])
  await page.reload()

  const group = page.locator(`[data-canvas-node-id="${savedGroup.id}"]`)
  await expect(group).toBeVisible()
  const groupBox = (await group.boundingBox())!
  const beforeFirst = (await first.boundingBox())!
  const beforeSecond = (await second.boundingBox())!
  const frame = (await group.locator('.sf-node-card').boundingBox())!
  expect(frame.x).toBeLessThan(beforeFirst.x)
  expect(frame.x + frame.width).toBeGreaterThan(beforeSecond.x + beforeSecond.width)
  const moved = waitForCanvasSave(page, (payload) => payload.nodes.some((node) =>
    node.id === 'first' && node.position?.x !== graph.nodes.find((item) => item.id === 'first')?.position?.x,
  ))
  await page.keyboard.down('Control')
  await page.mouse.move(groupBox.x + 10, groupBox.y + 10)
  await page.mouse.down()
  await page.mouse.move(groupBox.x + 55, groupBox.y + 40, { steps: 8 })
  await page.mouse.up()
  await page.keyboard.up('Control')
  await moved
  await expect.poll(async () => (await first.boundingBox())!.x - beforeFirst.x).toBeCloseTo(45, 0)
  expect((await second.boundingBox())!.x - beforeSecond.x).toBeCloseTo(45, 0)
  await page.screenshot({ path: testInfo.outputPath('canvas-group.png') })

  await group.click({ button: 'right', position: { x: 10, y: 10 } })
  await page.getByRole('menuitem', { name: '解除编组' }).click()
  await expect(group).toHaveCount(0)
  await expect(first).toBeVisible()
  await expect(second).toBeVisible()
  await selectionTools.getByRole('button', { name: '编组' }).click()
  await expect(page.locator('[data-node-kind="group"]')).toHaveCount(1)
})

test('canvas edge highlights flow on hover and selection and respect reduced motion', async ({ page }) => {
  await page.route('**/api/v1/**', (route) => route.fulfill({ json:
    new URL(route.request().url()).pathname.endsWith('/auth/me')
      ? { user: { id: 'ui-test', role: 'admin', credits: 100 } }
      : { items: [], count: 0, entries: [], models: [], routes: [] },
  }))
  const id = 'e2e-canvas-edge-flow'
  await mockCanvasProject(page, {
    id,
    nodes: [
      { id: 'first', type: 'image_generation', position: { x: 120, y: 140 }, data: { params: { ratio: '16:9' } } },
      { id: 'second', type: 'video_generation', position: { x: 790, y: 200 }, data: { params: { ratio: '16:9' } } },
      { id: 'third', type: 'video_generation', position: { x: 790, y: 480 }, data: { status: 'running', params: { ratio: '16:9' } } },
    ],
    edges: [
      { id: 'first-second', source: 'first', target: 'second', role: 'first_frame' },
      { id: 'first-third', source: 'first', target: 'third', role: 'first_frame' },
    ],
  })
  await page.goto(`/projects/${id}/canvas`)
  const edge = page.locator('[data-edge-id="first-second"]')
  const pulse = edge.locator('.beef-canvas-edge-pulse')
  const livePulse = page.locator('[data-edge-id="first-third"] .beef-canvas-edge-pulse')
  await expect(pulse).toHaveCSS('display', 'none')
  await expect(livePulse).toHaveCSS('animation-name', 'sf-canvas-edge-pulse')
  const point = await edge.locator('.beef-canvas-edge-hit').evaluate((element) => {
    const path = element as SVGPathElement
    const middle = path.getPointAtLength(path.getTotalLength() / 2).matrixTransform(path.getScreenCTM()!)
    return { x: middle.x, y: middle.y }
  })
  await page.mouse.move(point.x, point.y)
  await expect(pulse).toHaveCSS('animation-name', 'sf-canvas-edge-pulse')
  const offset = await pulse.evaluate((element) => getComputedStyle(element).strokeDashoffset)
  await expect.poll(() => pulse.evaluate((element) => getComputedStyle(element).strokeDashoffset)).not.toBe(offset)
  await page.mouse.click(point.x, point.y)
  await page.mouse.move(10, 10)
  await expect(edge).toHaveClass(/is-selected/)
  await expect(pulse).toHaveCSS('animation-name', 'sf-canvas-edge-pulse')
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await expect(pulse).toHaveCSS('display', 'none')
  await expect(livePulse).toHaveCSS('display', 'none')
  await expect(edge.locator('.beef-canvas-edge-path')).toHaveCSS('stroke', 'rgb(139, 107, 255)')
})

test('canvas creation tools pan safely and add nodes without overlap', async ({ page }, testInfo) => {
  await page.route('**/api/v1/**', async (route) => {
    await route.fulfill({ json: new URL(route.request().url()).pathname.endsWith('/auth/me')
      ? { user: { id: 'ui-test', role: 'admin', credits: 100 } }
      : { items: [], count: 0, entries: [], models: [], routes: [] } })
  })
  const id = 'e2e-canvas-workspace-redesign'
  await mockCanvasProject(page, { id, nodes: [
    { id: 'image', type: 'image_generation', position: { x: 160, y: 180 },
      data: { label: '雨夜街道 · 首帧', preview_url: '/comic-styles/cinematic-realism.webp', params: { ratio: '16:9' } } },
    { id: 'video', type: 'video_generation', position: { x: 760, y: 180 },
      data: { label: '镜头 01 · 回头', prompt: '女子撑伞回头，镜头缓慢推进', params: { ratio: '16:9', duration: 5 } } },
  ], edges: [{ id: 'first-frame', source: 'image', target: 'video', data: { role: 'first_frame' } }] })
  await page.goto(`/projects/${id}/canvas?node=image`)
  const image = page.locator('[data-canvas-node-id="image"]')
  await expect(image).toHaveClass(/is-selected/)
  const world = page.locator('.beef-canvas-world')
  const position = await image.evaluate((element) => (element as HTMLElement).style.transform)
  const viewport = await world.evaluate((element) => (element as HTMLElement).style.transform)
  const toolbar = page.getByRole('toolbar', { name: '创作工具' })
  await page.screenshot({ path: testInfo.outputPath('canvas-selected.png') })
  await toolbar.getByRole('button', { name: '平移工具' }).click()
  const box = (await image.boundingBox())!
  await page.mouse.move(box.x + 100, box.y + 80)
  await page.mouse.down()
  await page.mouse.move(box.x + 180, box.y + 120, { steps: 8 })
  await page.mouse.up()
  await expect.poll(() => world.evaluate((element) => (element as HTMLElement).style.transform)).not.toBe(viewport)
  expect(await image.evaluate((element) => (element as HTMLElement).style.transform)).toBe(position)
  await expect(image).toHaveClass(/is-selected/)
  await page.keyboard.press('v')
  await expect(toolbar.getByRole('button', { name: '选择工具' })).toHaveAttribute('aria-pressed', 'true')
  await toolbar.getByRole('button', { name: '添加节点', exact: true }).click()
  const menu = page.getByRole('dialog', { name: '添加节点', exact: true })
  const saved = waitForCanvasSave(page, ({ nodes }) =>
    nodes.length === 3 && nodes.some((node) => node.id !== 'image' && node.type === 'image_generation'))
  await menu.getByRole('option', { name: '图像', exact: true }).click()
  await expect(menu).toHaveCount(0)
  await saved
  await expect(page.locator('[data-canvas-node-id]')).toHaveCount(3)
  const cards = await page.locator('[data-canvas-node-id]').evaluateAll((elements) => elements.map((element) => {
    const rect = element.getBoundingClientRect()
    return { x: rect.x, y: rect.y, right: rect.right, bottom: rect.bottom }
  }))
  const added = cards[2]
  const placeholders = page.locator('.sf-node-card:is(.sf-node-image_generation, .sf-node-video_generation) .sf-node-placeholder')
  await expect(placeholders).toHaveCount(2)
  await expect(placeholders.filter({ hasText: /生成画面|生成视频|720p|2K/ })).toHaveCount(0)
  for (const original of cards.slice(0, 2)) {
    expect(added.x >= original.right || added.right <= original.x || added.y >= original.bottom || added.bottom <= original.y).toBe(true)
  }
  await page.keyboard.press('h')
  await expect(toolbar.getByRole('button', { name: '平移工具' })).toHaveAttribute('aria-pressed', 'true')
  await page.keyboard.press('v')

  await page.getByRole('button', { name: '缩放与定位', exact: true }).click()
  await page.getByRole('button', { name: '适应全部', exact: true }).click()
  const promptBox = await page.locator('.sf-node-composer').boundingBox()
  expect(promptBox!.width).toBeCloseTo(560, 0)
  await expect.poll(async () => {
    const editor = (await page.locator('.sf-node-composer').boundingBox())!
    const preview = (await page.locator('.beef-canvas-node.is-selected .sf-node-placeholder').boundingBox())!
    const canvas = (await page.locator('.beef-canvas').boundingBox())!
    const centeredLeft = preview.x + (preview.width - editor.width) / 2
    const expectedLeft = Math.max(canvas.x + 16, Math.min(centeredLeft, canvas.x + canvas.width - editor.width - 16))
    return Math.abs(editor.x - expectedLeft)
  }).toBeLessThan(1)
  const stage = (await page.locator('.sf-graph-stage').boundingBox())!
  const viewTools = (await page.getByLabel('画布工具', { exact: true }).boundingBox())!
  expect(viewTools.x - stage.x).toBeLessThan(24)
  await page.screenshot({ path: testInfo.outputPath('canvas-desktop.png') })
  /* 画布里的「与 AI 对话」按钮已去掉，全站只留顶栏「AI 助手」一个入口 */
  await expect(page.getByRole('button', { name: '与 AI 对话', exact: true })).toHaveCount(0)
  const chat = page.getByRole('button', { name: 'AI 助手', exact: true })
  await chat.click()
  await expect(page.getByRole('complementary', { name: 'AI 助手' })).toBeVisible()
  await expect(chat).toHaveAttribute('aria-pressed', 'true')
  await page.screenshot({ path: testInfo.outputPath('canvas-agent.png') })
  await page.getByRole('button', { name: '关闭 AI 助手', exact: true }).click()
  await page.setViewportSize({ width: 390, height: 844 })
  await expect(toolbar.getByRole('button', { name: '添加节点' })).toBeVisible()
  await expect(page.getByRole('complementary', { name: '画布节点导航' })).toHaveCount(0)
  await page.getByRole('button', { name: '缩放与定位', exact: true }).click()
  await page.getByRole('button', { name: '定位选中节点', exact: true }).click()
  const mobileEditor = (await page.locator('.sf-node-composer').boundingBox())!
  expect(mobileEditor.x).toBeGreaterThanOrEqual(0)
  expect(mobileEditor.x + mobileEditor.width).toBeLessThanOrEqual(390)
  await expect.poll(async () => (await page.locator('.sf-node-composer').boundingBox())!.x).toBeGreaterThanOrEqual(0)
  await expect.poll(async () => {
    const editor = (await page.locator('.sf-node-composer').boundingBox())!
    return editor.x + editor.width
  }).toBeLessThanOrEqual(390)
  await expect.poll(async () => {
    const editor = (await page.locator('.sf-node-composer').boundingBox())!
    const tools = (await page.locator('.sf-canvas-tools').boundingBox())!
    return tools.y - editor.y - editor.height
  }).toBeGreaterThanOrEqual(0)
  const toolsBox = (await toolbar.boundingBox())!
  expect(toolsBox.x).toBeGreaterThanOrEqual(0)
  expect(toolsBox.x + toolsBox.width).toBeLessThanOrEqual(390)
  await page.screenshot({ path: testInfo.outputPath('canvas-mobile.png') })
})

test.describe('mobile canvas', () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } })

  test('touch multi-selection moves together and restores interrupted drags', async ({ page }) => {
    page.setDefaultTimeout(10_000)
    await page.route('**/api/v1/**', (route) => route.fulfill({ json:
      new URL(route.request().url()).pathname.endsWith('/auth/me')
        ? { user: { id: 'ui-test', role: 'admin', credits: 100 } }
        : { items: [], count: 0, entries: [], models: [], routes: [] },
    }))
    const id = 'e2e-mobile-canvas-selection'
    await mockCanvasProject(page, { id, nodes: [
      { id: 'image', type: 'image_generation', position: { x: 60, y: 120 }, data: { label: '首帧' } },
      { id: 'video', type: 'video_generation', position: { x: 600, y: 120 }, data: { label: '视频结果' } },
    ], edges: [{ id: 'reference', source: 'image', target: 'video' }] })
    await page.goto(`/projects/${id}/canvas`)
    const rail = page.getByRole('complementary', { name: '画布节点导航' })
    const openNodes = page.getByRole('button', { name: '展开节点栏' })
    const node = page.locator('[data-canvas-node-id="image"]')
    const video = page.locator('[data-canvas-node-id="video"]')
    await openNodes.tap()
    await rail.getByRole('button', { name: '多选' }).tap()
    await rail.getByRole('button', { name: /首帧/ }).tap()
    await rail.getByRole('button', { name: '清空选择' }).tap()
    await expect(rail.getByRole('status')).toHaveText('已选择 0 个节点')
    await rail.getByRole('button', { name: /首帧/ }).tap()
    await rail.getByRole('button', { name: /视频结果/ }).tap()
    await expect(rail.getByRole('status')).toHaveText('已选择 2 个节点')
    await expect(rail.getByRole('button', { pressed: true })).toHaveCount(2)
    await rail.getByRole('button', { name: '完成' }).tap()
    await expect(rail).toHaveCount(0)
    await expect(node).toHaveClass(/is-selected/)
    await expect(video).toHaveClass(/is-selected/)

    const zoom = page.getByRole('button', { name: '缩放与定位' })
    await zoom.tap()
    await page.getByRole('button', { name: '定位选中节点' }).tap()
    await expect(node).toBeInViewport({ ratio: 0.99 })
    await expect(video).toBeInViewport({ ratio: 0.99 })

    const positions = () => page.locator('[data-canvas-node-id="image"],[data-canvas-node-id="video"]')
      .evaluateAll((elements) => elements.map((element) => (element as HTMLElement).style.transform))
    const initial = await positions()
    const edge = page.locator('[data-edge-id="reference"] .beef-canvas-edge-path')
    const initialPath = await edge.getAttribute('d')
    const touch = await page.context().newCDPSession(page)
    const drag = async () => {
      const box = (await node.locator('.sf-node-placeholder').boundingBox())!
      const start = { x: box.x + box.width / 2, y: box.y + box.height / 2, id: 0 }
      const moved = { ...start, y: start.y + 40 }
      await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [start] })
      await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [moved] })
      return moved
    }

    await drag()
    await expect(node).toHaveClass(/is-dragging/)
    await expect(video).toHaveClass(/is-dragging/)
    const pulse = page.locator('[data-edge-id="reference"] .beef-canvas-edge-pulse')
    await expect(edge).not.toHaveAttribute('d', initialPath!)
    await expect(pulse).toHaveAttribute('d', (await edge.getAttribute('d'))!)
    await touch.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] })
    await expect.poll(positions).toEqual(initial)
    await expect(edge).toHaveAttribute('d', initialPath!)
    await expect(video).toHaveClass(/is-selected/)

    const finger = await drag()
    await expect(node).toHaveClass(/is-dragging/)
    const second = { x: finger.x + 80, y: finger.y, id: 1 }
    await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [finger, second] })
    await expect.poll(positions).toEqual(initial)
    await expect(edge).toHaveAttribute('d', initialPath!)
    const scale = await zoom.innerText()
    await touch.send('Input.dispatchTouchEvent', {
      type: 'touchMove', touchPoints: [finger, { ...second, x: second.x + 55 }],
    })
    await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    await expect(zoom).not.toHaveText(scale)
    await expect.poll(positions).toEqual(initial)
    await expect(video).toHaveClass(/is-selected/)

    await drag()
    await expect(video).toHaveClass(/is-dragging/)
    const moved = await positions()
    const saved = waitForCanvasSave(page, ({ nodes }) => {
      const first = nodes.find((item) => item.id === 'image')?.position
      const second = nodes.find((item) => item.id === 'video')?.position
      return Boolean(first && second && first.y > 120 && Math.abs(second.x - first.x - 540) < 0.001 && second.y === first.y)
    })
    await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    await expect(video).not.toHaveClass(/is-dragging/)
    await expect.poll(positions).toEqual(moved)
    await saved
    await touch.detach()
  })

  test('touch toolbar, node drawer and editors fit a short viewport', async ({ page }, testInfo) => {
    page.setDefaultTimeout(10_000)
    await page.route('**/api/v1/**', (route) => route.fulfill({ json:
      new URL(route.request().url()).pathname.endsWith('/auth/me')
        ? { user: { id: 'ui-test', role: 'admin', credits: 100 } }
        : { items: [], count: 0, entries: [], models: [], routes: [] },
    }))
    const id = 'e2e-mobile-canvas-tools'
    await page.route('**/api/v1/models/available*', route => route.fulfill({ json: { models: [{
      model_str: 'local:test', name: '本机视频', provider: 'local', provider_key: 'local',
      is_default: true, is_winner: true, specs: {}, capabilities: {},
    }] } }))
    await mockCanvasProject(page, { id, nodes: [{ id: 'video', type: 'video_generation',
      position: { x: 60, y: 120 }, data: { label: '第一段视频', prompt: '缓慢推镜', params: { ratio: '16:9' } } }] })
    await page.goto(`/projects/${id}/canvas`)
    const rail = page.getByRole('complementary', { name: '画布节点导航' })
    const openNodes = page.getByRole('button', { name: '展开节点栏' })
    await openNodes.tap()
    await expect(rail).toBeVisible()
    await page.getByRole('button', { name: '关闭节点列表' }).tap({ position: { x: 375, y: 200 } })
    await expect(rail).toHaveCount(0)
    await openNodes.tap()
    await rail.getByRole('button', { name: /第一段视频/ }).tap()
    await expect(rail).toHaveCount(0)
    const video = page.locator('[data-canvas-node-id="video"]')
    await expect(video).toHaveClass(/is-selected/)

    const world = page.locator('.beef-canvas-world')
    const beforePan = await world.evaluate((element) => (element as HTMLElement).style.transform)
    const nodePosition = await video.evaluate((element) => (element as HTMLElement).style.transform)
    await page.getByRole('button', { name: '平移工具' }).tap()
    const box = (await video.locator('.sf-node-placeholder').boundingBox())!
    const touch = await page.context().newCDPSession(page)
    await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: box.x + 80, y: box.y + 70 }] })
    await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: box.x + 130, y: box.y + 100 }] })
    await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    await touch.detach()
    await expect.poll(() => world.evaluate((element) => (element as HTMLElement).style.transform)).not.toBe(beforePan)
    expect(await video.evaluate((element) => (element as HTMLElement).style.transform)).toBe(nodePosition)
    await expect(video).toHaveClass(/is-selected/)
    await page.getByRole('button', { name: '选择工具' }).tap()

    await page.getByRole('button', { name: '所选节点操作' }).tap()
    await expect(page.getByRole('menu').getByRole('menuitem', { name: /删除/ })).toBeVisible()
    await page.keyboard.press('Escape')
    await video.getByRole('button', { name: '放大提示词编辑' }).tap()
    const editor = video.locator('.sf-node-composer.is-text-expanded')
    await expect(editor).toBeVisible()
    const prompt = editor.getByRole('textbox', { name: '视频提示词' })
    await prompt.focus()
    await page.setViewportSize({ width: 390, height: 490 })
    await expect(prompt).toHaveCSS('font-size', '16px')
    await expect(editor).toBeInViewport({ ratio: 0.99 })
    const send = editor.getByRole('button', { name: '生成视频' })
    await expect(send).toBeInViewport({ ratio: 0.99 })
    await send.tap({ trial: true })
    await page.screenshot({ path: testInfo.outputPath('mobile-editor-short.png') })
    await editor.getByRole('button', { name: '收起提示词' }).tap()
    await expect(editor).toHaveCount(0)

    await page.getByRole('button', { name: '添加节点', exact: true }).tap()
    const menu = page.getByRole('dialog', { name: '添加节点' })
    await menu.getByRole('combobox').fill('音频')
    await menu.getByRole('option', { name: '音频', exact: true }).tap()
    await expect(page.locator('[data-canvas-node-id^="audio-"]')).toHaveCount(1)
    await page.getByRole('button', { name: 'AI 助手', exact: true }).tap()
    const agent = page.getByRole('complementary', { name: 'AI 助手' })
    await expect(agent.getByRole('textbox')).toBeVisible()
    await expect(agent.getByRole('button', { name: '发送给 AI 助手' })).toHaveCSS('height', '42px')
    await expect(agent.getByRole('button', { name: '生成一组分镜' })).toBeInViewport()
    await page.screenshot({ path: testInfo.outputPath('mobile-agent-short.png') })
  })
})

test('space and middle-button pan across nodes without moving or deselecting them', async ({ page }) => {
  await page.route('**/api/v1/**', async (route) => {
    if (new URL(route.request().url()).pathname === '/api/v1/auth/me') {
      await route.fulfill({ json: { user: { id: 'ui-test', role: 'admin', credits: 100 } } })
    } else {
      await route.fulfill({ json: { items: [], count: 0, entries: [], models: [], routes: [] } })
    }
  })
  const id = 'e2e-canvas-hand-pan'
  await mockCanvasProject(page, { id, nodes: [
    { id: 'image', type: 'image_generation', position: { x: 150, y: 100 },
      data: { label: '镜头一', preview_url: '/comic-styles/cinematic-realism.webp', params: { ratio: '16:9' } } },
    { id: 'prompt', type: 'prompt', position: { x: 760, y: 100 },
      data: { label: '提示词', prompt: '清晨的街道' } },
  ] })
  await page.goto(`/projects/${id}/canvas?node=image`)
  const node = page.locator('[data-canvas-node-id="image"]')
  await expect(node).toHaveClass(/is-selected/)
  const world = page.locator('.beef-canvas-world')
  const canvas = page.locator('.beef-canvas')
  const position = await node.evaluate((element) => (element as HTMLElement).style.transform)
  for (const mode of ['space', 'middle'] as const) {
    const before = await world.evaluate((element) => (element as HTMLElement).style.transform)
    const box = (await node.boundingBox())!
    await page.mouse.move(box.x + 40, box.y + 40)
    if (mode === 'space') {
      await page.keyboard.down('Space')
      await expect(canvas).toHaveClass(/is-pan-ready/)
      expect(await node.locator('.sf-node-preview').evaluate((element) => getComputedStyle(element).cursor)).toBe('grab')
    }
    await page.mouse.down({ button: mode === 'middle' ? 'middle' : 'left' })
    await page.mouse.move(box.x + 90, box.y + 70, { steps: 6 })
    await expect(canvas).toHaveClass(/is-panning/)
    expect(await node.locator('.sf-node-preview').evaluate((element) => getComputedStyle(element).cursor)).toBe('grabbing')
    await page.mouse.up({ button: mode === 'middle' ? 'middle' : 'left' })
    if (mode === 'space') await page.keyboard.up('Space')
    await expect(canvas).not.toHaveClass(/is-pan-ready|is-panning/)
    expect(await world.evaluate((element) => (element as HTMLElement).style.transform)).not.toBe(before)
    expect(await node.evaluate((element) => (element as HTMLElement).style.transform)).toBe(position)
    await expect(node).toHaveClass(/is-selected/)
  }
  await page.keyboard.down('Space')
  await expect(canvas).toHaveClass(/is-pan-ready/)
  await page.evaluate(() => window.dispatchEvent(new Event('blur')))
  await expect(canvas).not.toHaveClass(/is-pan-ready|is-panning/)
  await page.keyboard.up('Space')
  // A temporary hand must not steal spaces from the prompt editor.
  await page.getByRole('button', { name: '缩放与定位', exact: true }).click()
  await page.getByRole('button', { name: '适应全部', exact: true }).click()
  const prompt = page.getByLabel('提示词内容', { exact: true })
  await expect(prompt).not.toBeEditable()
  await page.locator('[data-canvas-node-id="prompt"] .sf-node-prompt-wrap').dblclick()
  await expect(prompt).toBeEditable()
  await prompt.press('End')
  await prompt.press('Space')
  await prompt.press('x')
  await expect(canvas).not.toHaveClass(/is-pan-ready/)
  await expect(prompt).toHaveValue('清晨的街道 x')
})

test('agent preserves edits made while waiting for its reply', async ({ page }) => {
  await page.route('**/api/v1/**', async (route) => {
    await route.fulfill({ json: new URL(route.request().url()).pathname.endsWith('/auth/me')
      ? { user: { id: 'ui-test', role: 'admin', credits: 100 } }
      : { items: [], count: 0, entries: [], models: [], routes: [] } })
  })
  const id = 'e2e-agent-concurrent-edit'
  await mockCanvasProject(page, { id, nodes: [{ id: 'image', type: 'image_generation',
    position: { x: 200, y: 100 }, data: { prompt: '原始提示词', params: { ratio: '16:9' } } }] })
  let releaseReply!: () => void
  const replyGate = new Promise<void>((resolve) => { releaseReply = resolve })
  await page.route(`**/projects/${id}/canvas/assistant`, async (route) => {
    await replyGate
    await route.fulfill({ json: { reply: '已删除', actions: [{ type: 'delete_nodes', node_ids: ['image'] }] } })
  })
  await page.goto(`/projects/${id}/canvas?node=image`)
  await page.getByRole('button', { name: 'AI 助手', exact: true }).click()
  const input = page.getByLabel('给 AI 助手发消息')
  await input.fill('删除当前节点')
  await page.getByRole('button', { name: '发送给 AI 助手' }).click()
  await expect(page.getByRole('button', { name: '发送给 AI 助手' })).toBeDisabled()
  await page.getByLabel('图像提示词', { exact: true }).fill('等待时手动修改的提示词')
  releaseReply()
  await expect(page.getByText(/等待回复期间画布已有更新/)).toBeVisible()
  await expect(page.locator('[data-canvas-node-id="image"]')).toBeVisible()
  await expect(input).toHaveValue('删除当前节点')
})

test('agent keeps unsent drafts separate by project and clears a sent draft', async ({ page }) => {
  await enterDemoWorkspace(page)
  const first = 'e2e-agent-draft-first'
  const second = 'e2e-agent-draft-second'
  for (const id of [first, second]) await mockCanvasProject(page, { id, nodes: [] })
  await page.route(`**/projects/${first}/canvas/assistant`, (route) =>
    route.fulfill({ json: { reply: '收到草稿内容', actions: [] } }),
  )
  const agent = page.getByRole('complementary', { name: 'AI 助手' })
  const input = agent.getByRole('textbox')
  async function openAgent(id: string) {
    await page.goto(`/projects/${id}/canvas`)
    await page.getByRole('button', { name: 'AI 助手', exact: true }).click()
  }

  await openAgent(first)
  await input.fill('第一份草稿\n保留换行')
  await openAgent(second)
  await expect(input).toHaveValue('')
  await input.fill('第二份草稿')
  await openAgent(first)
  await expect(input).toHaveValue('第一份草稿\n保留换行')
  await agent.getByRole('button', { name: '发送给 AI 助手' }).click()
  await expect(agent.getByText('收到草稿内容')).toBeVisible()
  await openAgent(first)
  await expect(input).toHaveValue('')
  await openAgent(second)
  await expect(input).toHaveValue('第二份草稿')
})

test('agent sends the visible node reference and can clear it without deselecting', async ({ page }) => {
  await page.route('**/api/v1/**', route => route.fulfill({ json:
    new URL(route.request().url()).pathname.endsWith('/auth/me')
      ? { user: { id: 'ui-test', role: 'admin', credits: 100 } }
      : { items: [], count: 0, entries: [], models: [], routes: [] } }))
  const id = 'e2e-agent-node-reference'
  await mockCanvasProject(page, { id, nodes: [
    { id: 'first', type: 'image_generation', position: { x: 180, y: 100 }, data: { label: '第一张参考图' } },
    { id: 'second', type: 'image_generation', position: { x: 720, y: 100 }, data: { label: '第二张参考图' } },
  ] })
  const references: string[][] = []
  await page.route(`**/projects/${id}/canvas/assistant`, async (route) => {
    references.push(route.request().postDataJSON().selected_node_ids)
    await route.fulfill({ json: { reply: `检查完成 ${references.length}`, actions: [], skills_used: ['分镜'] } })
  })
  await page.goto(`/projects/${id}/canvas?node=first`)
  await page.getByRole('button', { name: 'AI 助手', exact: true }).click()
  const agent = page.getByRole('complementary', { name: 'AI 助手' })
  async function sendCheck(round: number) {
    await agent.getByRole('textbox').fill('检查画面')
    await agent.getByRole('button', { name: '发送给 AI 助手' }).click()
    await expect(agent.getByText(`检查完成 ${round}`)).toBeVisible()
  }

  await expect(agent.locator('.sf-agent-reference')).toContainText('第一张参考图')
  await sendCheck(1)
  await expect(agent.locator('.sf-agent-skills-used')).toHaveText('技能 · 分镜')
  await agent.getByRole('button', { name: '移除节点引用' }).click()
  await expect(agent.locator('.sf-agent-reference')).toContainText('当前画布')
  await expect(page.locator('[data-canvas-node-id="first"]')).toHaveClass(/is-selected/)
  await sendCheck(2)
  await agent.getByRole('button', { name: '引用所选节点' }).click()
  await expect(agent.locator('.sf-agent-reference')).toContainText('第一张参考图')
  await agent.getByRole('button', { name: '移除节点引用' }).click()
  await page.getByRole('complementary', { name: '画布节点导航' }).getByRole('button', { name: /第二张参考图/ }).click()
  await expect(agent.locator('.sf-agent-reference')).toContainText('第二张参考图')
  await sendCheck(3)
  expect(references).toEqual([['first'], [], ['second']])
})

test('agent can stop waiting and send a new request while the old reply is delayed', async ({ page }) => {
  await enterDemoWorkspace(page)
  const id = 'e2e-agent-stop-waiting'
  await mockCanvasProject(page, { id, nodes: [{ id: 'image', type: 'image_generation',
    position: { x: 200, y: 100 }, data: { label: '待保留的节点' } }] })
  let releaseReply!: () => void
  const replyGate = new Promise<void>((resolve) => { releaseReply = resolve })
  await page.route(`**/projects/${id}/canvas/assistant`, async (route) => {
    if (route.request().postDataJSON().message === '删除画面') {
      await replyGate
      await route.fulfill({ json: { reply: '旧回复', actions: [{ type: 'delete_nodes', node_ids: ['image'] }] } }).catch(() => {})
    } else {
      await route.fulfill({ json: { reply: '新回复已完成', actions: [] } })
    }
  })
  await page.goto(`/projects/${id}/canvas`)
  await page.getByRole('button', { name: 'AI 助手', exact: true }).click()
  const agent = page.getByRole('complementary', { name: 'AI 助手' })
  const input = agent.getByRole('textbox')
  const send = agent.getByRole('button', { name: '发送给 AI 助手' })
  await input.fill('删除画面')
  const requested = page.waitForRequest(`**/projects/${id}/canvas/assistant`)
  await send.click()
  const firstRequest = await requested
  const aborted = page.waitForEvent('requestfailed', (request) => request === firstRequest)
  await agent.getByRole('button', { name: '停止等待' }).click()
  await aborted
  await expect(agent.getByText('已停止等待回复。')).toBeVisible()
  await expect(input).toHaveValue('删除画面')

  await input.fill('检查画面')
  await send.click()
  await expect(agent.getByText('新回复已完成')).toBeVisible()
  releaseReply()
  await expect(agent.getByText('旧回复')).toHaveCount(0)
  await expect(page.locator('[data-canvas-node-id="image"]')).toBeVisible()
})

test('agent reports a partial result and protects later edits from round undo', async ({ page }) => {
  await enterDemoWorkspace(page)
  const id = 'e2e-agent-partial-result'
  await mockCanvasProject(page, { id, nodes: [{ id: 'image', type: 'image_generation',
    position: { x: 200, y: 100 }, data: { prompt: '原始提示词', params: { ratio: '16:9' } } }] })
  await page.route(`**/projects/${id}/canvas/assistant`, (route) => route.fulfill({ json: {
    reply: '已生成',
    actions: [
      { type: 'add_node', node_type: 'prompt', data: { label: '新的提示词节点' } },
      { type: 'generate', target_node_id: 'missing' },
    ],
  } }))
  await page.goto(`/projects/${id}/canvas?node=image`)
  await page.getByRole('button', { name: 'AI 助手', exact: true }).click()
  const agent = page.getByRole('complementary', { name: 'AI 助手' })
  const input = agent.getByRole('textbox')
  await input.fill('添加提示词节点并生成')
  await agent.getByRole('button', { name: '发送给 AI 助手' }).click()
  await expect(agent.getByText(/画布修改已保留.*没有找到可生成的节点/)).toBeVisible()
  await expect(input).toHaveValue('')
  await expect(agent.getByRole('button', { name: '在画布上查看' })).toBeVisible()

  await page.getByRole('button', { name: /图像生成/ }).filter({ hasText: '图像生成' }).first().click()
  const prompt = page.locator('[data-canvas-node-id="image"]').getByLabel('图像提示词', { exact: true })
  await prompt.fill('Agent 执行后的手动修改')
  await agent.getByRole('button', { name: '撤销这一轮' }).click()
  await expect(page.getByText('画布已有后续编辑，无法单独撤销这一轮')).toBeVisible()
  await expect(page.locator('[data-canvas-node-id^="prompt-"]')).toHaveCount(1)
})

test('node rail combines search terms and locates results with the keyboard', async ({ page }) => {
  await enterDemoWorkspace(page)
  const id = 'e2e-canvas-rail-search'
  await mockCanvasProject(page, { id, nodes: [
    { id: 'image', type: 'image_generation', position: { x: 80, y: 80 },
      data: { label: '雨夜街道', prompt: '电影感的霓虹灯' } },
    { id: 'video', type: 'video_generation', position: { x: 600, y: 80 },
      data: { label: '雨夜追车', prompt: '手持镜头' } },
  ] })
  await page.goto(`/projects/${id}/canvas`)
  const rail = page.getByRole('complementary', { name: '画布节点导航' })
  const search = rail.getByRole('textbox', { name: '搜索画布节点' })
  await search.fill('霓虹灯   雨夜')
  await expect(rail.getByText('1 / 2 个节点')).toBeVisible()
  await expect(rail.getByRole('button', { name: /雨夜追车/ })).toHaveCount(0)
  await search.press('ArrowDown')
  const result = rail.getByRole('button', { name: /雨夜街道/ })
  await expect(result).toBeFocused()
  await result.press('Enter')
  await expect(page.locator('[data-canvas-node-id="image"]')).toHaveClass(/is-selected/)

  await search.fill('雨夜 手持')
  await search.press('Enter')
  await expect(page.locator('[data-canvas-node-id="video"]')).toHaveClass(/is-selected/)
  await search.press('Escape')
  await expect(search).toHaveValue('')
  await expect(rail.getByText('2 个节点', { exact: true })).toBeVisible()
  await search.fill('没有这一项')
  await expect(rail.getByText('没有匹配的节点')).toBeVisible()
  await rail.getByRole('button', { name: '清除节点搜索' }).click()
  await expect(search).toBeFocused()
  await expect(search).toHaveValue('')
})

test('H3 prompt language switches without replacing the Chinese storyboard', async ({ page }) => {
  const source = '△ 林铮按下刹车。\n林铮：等等，别动！'
  const english = 'integrated_multimodal_description: [Shot 1] Lin brakes.'
  await page.route('**/api/v1/**', async (route) => {
    const path = new URL(route.request().url()).pathname
    if (path.endsWith('/auth/me')) {
      return route.fulfill({ json: { user: { id: 'ui-test', role: 'admin', credits: 100 } } })
    }
    if (path.endsWith('/comfy/workflows')) {
      return route.fulfill({ json: { items: [
        { id: 'h3', name: 'U24', output_type: 'video', prompt_profile: 'h3' },
      ] } })
    }
    if (path.endsWith('/generations/prompt')) {
      expect(route.request().postDataJSON()).toMatchObject({ text: source, workflow_id: 'h3' })
      return route.fulfill({ json: { prompt: english, source_prompt: source } })
    }
    return route.fulfill({ json: { items: [], count: 0, entries: [], models: [], routes: [] } })
  })
  const id = 'e2e-h3-prompt-language'
  await mockCanvasProject(page, { id, nodes: [
    { id: 'video', type: 'video_generation', position: { x: 120, y: 100 },
      data: { execution_engine: 'shotfilm', prompt: source } },
  ] })
  await page.goto(`/projects/${id}/canvas?node=video`)
  const composer = page.locator('.sf-node-composer')
  const original = composer.getByLabel('视频提示词', { exact: true })
  await expect(original).toHaveValue(source)
  await expect(composer.getByRole('button', { name: 'English', exact: true })).toHaveCount(0)
  await composer.getByRole('button', { name: /^选择模型/ }).click()
  await page.getByRole('menuitem', { name: /ComfyUI 工作流/ }).click()
  await page.getByRole('option', { name: /U24/ }).click()
  await composer.getByRole('button', { name: 'English', exact: true }).click()
  await composer.getByRole('button', { name: '生成英文预览' }).click()
  await expect(composer.getByLabel('英文提示词预览')).toHaveValue(english)
  await composer.getByRole('button', { name: '中文', exact: true }).click()
  await expect(original).toHaveValue(source)
})

test('optimizing a workflow separates overlapping portrait and landscape cards', async ({ page }) => {
  await page.route('**/api/v1/**', async (route) => {
    const auth = new URL(route.request().url()).pathname.endsWith('/auth/me')
    await route.fulfill({ json: auth
      ? { user: { id: 'ui-test', role: 'admin', credits: 100 } }
      : { items: [], count: 0, entries: [], models: [], routes: [] } })
  })
  const id = 'e2e-mixed-aspect-layout'
  await mockCanvasProject(page, {
    id,
    nodes: [
      { id: 'portrait', type: 'image_generation', position: { x: 100, y: 100 }, data: { params: { ratio: '9:16' } } },
      { id: 'landscape', type: 'image_generation', position: { x: 100, y: 350 }, data: { params: { ratio: '16:9' } } },
      { id: 'video', type: 'video_generation', position: { x: 430, y: 350 }, data: { params: { ratio: '16:9' } } },
    ],
    edges: [{ id: 'first-frame', source: 'landscape', target: 'video', data: { role: 'first_frame' } }],
  })
  await page.goto(`/projects/${id}/canvas`)
  const node = (id: string) => page.locator(`[data-canvas-node-id="${id}"]`)
  const saved = waitForCanvasSave(page, (payload) =>
    payload.nodes.some((item) => item.id === 'landscape' && (item.position?.y ?? 0) > 600),
  )
  await node('portrait').locator('.sf-node-placeholder').click({ button: 'right', position: { x: 30, y: 40 } })
  await page.getByRole('menuitem', { name: '优化工作流布局' }).click()
  await saved
  await page.reload()
  await expect(node('video')).toBeVisible()
  const portrait = (await node('portrait').boundingBox())!
  const landscape = (await node('landscape').boundingBox())!
  const video = (await node('video').boundingBox())!
  expect(landscape.y).toBeGreaterThan(portrait.y + portrait.height)
  expect(video.x).toBeGreaterThan(landscape.x + landscape.width)
  await expect(page.locator('[data-source-id="landscape"][data-target-id="video"]')).toHaveCount(1)
})

test('clicking edge nodes keeps the viewport fixed and opens a compact editor below', async ({ page }, testInfo) => {
  page.setDefaultTimeout(10_000)
  await page.route('**/api/v1/**', async (route) => {
    if (new URL(route.request().url()).pathname === '/api/v1/auth/me') {
      await route.fulfill({ json: { user: { id: 'ui-test', role: 'admin', credits: 100 } } })
    } else {
      await route.fulfill({ json: { items: [], count: 0, entries: [], models: [], routes: [] } })
    }
  })
  const id = 'e2e-stable-node-selection'
  await mockCanvasProject(page, { id, nodes: [
    { id: 'bottom', type: 'image_generation', position: { x: 40, y: 460 },
      data: { label: '底部画面', preview_url: '/comic-styles/cinematic-realism.webp', prompt: '清晨的街道，镜头向前推进。\n'.repeat(30), params: { ratio: '16:9' } } },
    { id: 'right', type: 'image_generation', position: { x: 1000, y: 100 },
      data: { label: '右侧画面', preview_url: '/comic-styles/cinematic-realism.webp', params: { ratio: '16:9' } } },
  ] })
  await page.goto(`/projects/${id}/canvas`)
  const canvas = page.locator('.beef-canvas')
  await expect(canvas).toBeVisible()
  const world = page.locator('.beef-canvas-world')
  const viewport = await world.evaluate((element) => (element as HTMLElement).style.transform)
  for (const nodeId of ['bottom', 'right', 'bottom']) {
    const node = page.locator(`[data-canvas-node-id="${nodeId}"]`)
    const before = await node.boundingBox()
    const position = await node.evaluate((element) => (element as HTMLElement).style.transform)
    await node.locator('.sf-node-preview').click({ position: { x: 60, y: 40 } })
    await expect(node).toHaveClass(/is-selected/)
    const composer = node.locator('.sf-node-composer')
    await expect(composer).toBeVisible()
    const preview = (await node.locator('.sf-node-preview').boundingBox())!
    const editor = (await composer.boundingBox())!
    expect(editor.y).toBeGreaterThanOrEqual(preview.y + preview.height)
    if (nodeId === 'bottom') {
      const prompt = composer.getByLabel('图像提示词')
      expect(await prompt.evaluate((element) => element.clientHeight)).toBeLessThanOrEqual(110)
      await prompt.focus()
      await expect(prompt).toHaveCSS('overflow-y', 'auto')
      await prompt.hover()
      await page.mouse.wheel(0, 160)
      await expect.poll(() => prompt.evaluate((element) => element.scrollTop)).toBeGreaterThan(0)
      // 聚焦后的展开动画不能把正在滚动的编辑器甩到预览另一侧。
      await prompt.evaluate(element => Promise.all(element.getAnimations().map(a => a.finished.catch(() => {}))))
      await expect.poll(async () => (await composer.boundingBox())!.y).toBeGreaterThanOrEqual(preview.y + preview.height)
      expect(await prompt.evaluate(el => el.matches(':hover'))).toBe(true)
    }
    await page.screenshot({ path: testInfo.outputPath(`selection-${nodeId}.png`) })
    expect(await world.evaluate((element) => (element as HTMLElement).style.transform)).toBe(viewport)
    expect(await node.evaluate((element) => (element as HTMLElement).style.transform)).toBe(position)
    const after = (await node.boundingBox())!
    expect(after.x).toBeCloseTo(before!.x, 0)
    expect(after.y).toBeCloseTo(before!.y, 0)
    await expect.poll(async () => {
      const editor = (await composer.boundingBox())!
      const bounds = (await canvas.boundingBox())!
      return editor.x >= bounds.x && editor.y >= bounds.y &&
        editor.x + editor.width <= bounds.x + bounds.width &&
        editor.y + editor.height <= bounds.y + bounds.height
    }).toBe(true)
  }
  await page.getByRole('button', { name: '缩放与定位', exact: true }).click()
  await page.getByRole('button', { name: '定位选中节点' }).click()
  await expect.poll(() => world.evaluate((element) => (element as HTMLElement).style.transform)).not.toBe(viewport)
})

for (const initiallySelected of [false, true]) {
  test(`node context menu never opens an inline editor ${initiallySelected ? 'with' : 'without'} a prior selection`, async ({ page }, testInfo) => {
    page.setDefaultTimeout(10_000)
    await page.route('**/api/v1/**', async (route) => {
      if (new URL(route.request().url()).pathname === '/api/v1/auth/me') {
        await route.fulfill({ json: { user: { id: 'ui-test', role: 'admin', credits: 100 } } })
      } else {
        await route.fulfill({ json: { items: [], count: 0, entries: [], models: [], routes: [] } })
      }
    })
    const id = `e2e-context-editor-${initiallySelected}`
    await mockCanvasProject(page, { id, nodes: [
      { id: 'first', type: 'image_generation', position: { x: 80, y: 100 }, data: { label: '第一个画面', prompt: '第一个提示词' } },
      { id: 'second', type: 'image_generation', position: { x: 650, y: 100 }, data: { label: '第二个画面', prompt: '第二个提示词' } },
    ] })
    await page.goto(`/projects/${id}/canvas${initiallySelected ? '?node=first' : ''}`)
    const first = page.locator('[data-canvas-node-id="first"]')
    const second = page.locator('[data-canvas-node-id="second"]')
    await expect(second).toBeVisible()
    if (initiallySelected) await expect(first.locator('.sf-node-composer')).toBeVisible()
    const world = page.locator('.beef-canvas-world')
    const viewport = await world.evaluate((element) => (element as HTMLElement).style.transform)
    await second.locator('.sf-node-placeholder').click({ button: 'right' })
    const menu = page.getByRole('menu', { name: '节点操作' })
    await expect(menu).toBeVisible()
    await expect(page.locator('.sf-node-composer')).toHaveCount(0)
    expect(await world.evaluate((element) => (element as HTMLElement).style.transform)).toBe(viewport)
    await expect(second).not.toHaveClass(/is-selected/)
    await page.screenshot({ path: testInfo.outputPath('context-menu-only.png') })
    await page.keyboard.press('Escape')
    await expect(menu).toHaveCount(0)
    if (initiallySelected) {
      await expect(first).toHaveClass(/is-selected/)
      await expect(first.locator('.sf-node-composer')).toBeVisible()
      await first.locator('.sf-node-placeholder').click({ button: 'right' })
      await expect(menu).toBeVisible()
      await expect(page.locator('.sf-node-composer')).toHaveCount(0)
      await page.keyboard.press('Escape')
      await expect(first.locator('.sf-node-composer')).toBeVisible()
    }
    await second.locator('.sf-node-placeholder').click({ button: 'right' })
    if (initiallySelected) {
      await page.keyboard.press('Control+Backspace')
      await expect(page.locator('.sf-ask')).toContainText('删除「第二个画面」')
      await page.locator('.sf-ask').getByRole('button', { name: '取消', exact: true }).click()
      await expect(page.locator('[data-canvas-node-id]')).toHaveCount(2)
      await page.keyboard.press('Control+c')
    }
    else await menu.getByRole('menuitem', { name: '复制节点' }).click()
    const saved = waitForCanvasSave(page, (payload) => payload.nodes.some((node) => node.data?.prompt === '第二个提示词' && node.id !== 'second'))
    await page.keyboard.press('Control+v')
    await saved
    await expect(page.locator('[data-canvas-node-id]')).toHaveCount(3)
    await expect(page.locator('.beef-canvas-node.is-selected')).toContainText('第二个画面 副本')
  })
}

test('late asset saves preserve a newer name and voice text while editing the same character', async ({ page }) => {
  const id = 'e2e-character-edits'
  const asset = { id: 'rain', name: '小雨', asset_id: null, kind: 'character', status: 'pending',
    description: '蓝外衣', prompt: '蓝外衣', audio_text: '我是小雨。' }
  await page.route('**/api/v1/**', route => route.fulfill({ json:
    new URL(route.request().url()).pathname.endsWith('/auth/me')
      ? { user: { id: 'ui-test', role: 'admin', credits: 100 } }
      : { items: [], count: 0, entries: [], models: [], routes: [] } }))
  await mockCanvasProject(page, { id, nodes: [{
    id: 'asset:rain', type: 'project_asset', position: { x: 80, y: 100 }, data: { project_asset_id: 'rain' },
  }], projectAssets: [asset] })
  const writes: Record<string, string>[] = []
  let release!: () => void
  const slow = new Promise<void>(done => { release = done })
  let resume!: () => void
  const hold = new Promise<void>(done => { resume = done })
  await page.route('**/projects/' + id + '/assets/rain', async route => {
    const changes = route.request().postDataJSON()
    writes.push(changes)
    if (writes.length === 1) await slow
    if (writes.length === 2) await hold
    Object.assign(asset, changes)
    await route.fulfill({ json: { asset } })
  })
  try {
    await page.goto('/projects/' + id + '/canvas?node=asset:rain')
    const open = page.getByRole('button', { name: '编辑素材详情' })
    await open.click()
    const dialog = page.getByRole('dialog', { name: /编辑器$/ })
    const name = dialog.getByRole('textbox', { name: '素材名称' })
    const voice = dialog.getByRole('textbox', { name: '素材配音文案' })
    await name.fill('小雨姐姐')
    await name.blur()
    await expect.poll(() => writes.length).toBe(1)
    await name.fill('林小雨')
    await voice.fill('火车到站了。')
    release()
    await expect.poll(() => writes.length).toBe(2)
    await expect(name).toHaveValue('林小雨', { timeout: 1000 })
    await expect(voice).toHaveValue('火车到站了。')
    resume()
    await dialog.getByRole('button', { name: '完成编辑' }).click()
    await expect(dialog).toHaveCount(0)
    await expect.poll(() => asset.name).toBe('林小雨')
    await page.reload()
    await expect(open).toBeVisible()
    await expect(page.getByText('发现未保存的画布')).toHaveCount(0)
    await open.click()
    await expect(name).toHaveValue('林小雨')
    await expect(voice).toHaveValue('火车到站了。')
    await page.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)
    expect(writes).toEqual([{ name: '小雨姐姐' }, { name: '林小雨', audio_text: '火车到站了。' }])
  } finally {
    release()
    resume()
  }
})

test('expanded project asset keeps its fields dark on desktop and mobile', async ({ page }, testInfo) => {
  page.setDefaultTimeout(10_000)
  await page.route('**/api/v1/**', (route) => route.fulfill({ json:
    new URL(route.request().url()).pathname.endsWith('/auth/me')
      ? { user: { id: 'ui-test', role: 'admin', credits: 100 } }
      : { items: [], count: 0, entries: [], models: [], routes: [] },
  }))
  const projectId = 'e2e-expanded-asset-theme'
  const assetId = 'character-linmo'
  await mockCanvasProject(page, {
    id: projectId, nodes: [{ id: `asset:${assetId}`, type: 'project_asset', position: { x: 220, y: 160 },
      data: { project_asset_id: assetId } }],
    projectAssets: [{ id: assetId, name: '林默', asset_id: 'character-image', kind: 'character',
      status: 'ready', image_url: '/comic-styles/cinematic-realism.webp',
      description: '深灰衣服，面容疲惫。', prompt: '保持造型和光线一致。\n'.repeat(35), audio_text: '我是林默。' }],
    assets: [{ id: 'character-image', type: 'image', title: '林默', url: '/comic-styles/cinematic-realism.webp' }],
  })
  await page.goto(`/projects/${projectId}/canvas?node=asset:${assetId}`)
  const node = page.locator(`[data-canvas-node-id="asset:${assetId}"]`)
  await node.getByRole('button', { name: '编辑素材详情', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '林默编辑器' })
  for (const width of [1536, 390]) {
    await page.setViewportSize({ width, height: 900 })
    for (const name of ['素材名称', '素材描述', '素材提示词', '素材配音文案']) {
      const field = dialog.getByRole('textbox', { name, exact: true })
      for (const focused of [false, true]) {
        if (focused) await field.focus()
        else await dialog.locator('header b').click()
        const colors = await field.evaluate((element) => {
          const style = getComputedStyle(element)
          const channels = (color: string) => color.match(/\d+/g)!.slice(0, 3).map(Number)
          return { lightestBackground: Math.max(...channels(style.backgroundColor)), darkestText: Math.min(...channels(style.color)) }
        })
        expect(colors.lightestBackground, `${name} focus=${focused}`).toBeLessThan(64)
        expect(colors.darkestText).toBeGreaterThan(200)
      }
    }
    const prompt = dialog.getByRole('textbox', { name: '素材提示词', exact: true })
    expect(await prompt.evaluate((element) => (element as HTMLElement).offsetHeight)).toBeGreaterThanOrEqual(160)
    await expect(dialog.getByRole('button', { name: '替换图片' })).toBeVisible()
    await page.screenshot({ path: testInfo.outputPath(`asset-editor-${width}.png`) })
  }
})

for (const withReference of [false, true]) {
  test(`expanded prompt stays readable and dark ${withReference ? 'with' : 'without'} references`, async ({ page }, testInfo) => {
    page.setDefaultTimeout(10_000)
    await page.route('**/api/v1/**', async (route) => {
      if (new URL(route.request().url()).pathname === '/api/v1/auth/me') {
        await route.fulfill({ json: { user: { id: 'ui-test', role: 'admin', credits: 100 } } })
      } else {
        await route.fulfill({ json: { items: [], count: 0, entries: [], models: [], routes: [] } })
      }
    })
    const id = `e2e-expanded-prompt-dark-${withReference}`
    const originalPrompt = '夜晚书房，陈舟坐在木桌旁，将信纸装进棕色纸信封。烛光照亮面部，保持镜头和人物动作连续。\n'.repeat(30).trim()
    await mockCanvasProject(page, { id,
      assets: withReference ? [{ id: 'reference', type: 'image', title: '角色参考', url: '/comic-styles/cinematic-realism.webp' }] : [],
      nodes: [
        { id: 'video', type: 'video_generation', position: { x: 200, y: 100 },
          data: { label: '夜晚书房信封', prompt: originalPrompt } },
        ...(withReference ? [{ id: 'reference', type: 'project_asset', position: { x: -400, y: 100 },
          data: { label: '角色参考', asset_id: 'reference', asset_kind: 'image' } }] : []),
      ],
      edges: withReference ? [{ id: 'ref-edge', source: 'reference', target: 'video', data: { role: 'reference' } }] : [],
    })
    await page.goto(`/projects/${id}/canvas?node=video`)
    const node = page.locator('[data-canvas-node-id="video"]')
    await node.getByRole('button', { name: '放大提示词编辑' }).click()
    await node.getByRole('button', { name: '完整编辑', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: '夜晚书房信封编辑器' })
    const input = dialog.getByRole('textbox', { name: '视频提示词' })
    await expect(input).toBeVisible()
    expect(await input.evaluate((element) => element.tagName)).toBe(withReference ? 'DIV' : 'TEXTAREA')
    const inspect = () => input.evaluate((element) => {
      const style = getComputedStyle(element)
      const rgb = (value: string) => (value.match(/[\d.]+/g) || []).map(Number)
      let background = [255, 255, 255]
      for (let parent: Element | null = element; parent; parent = parent.parentElement) {
        const color = rgb(getComputedStyle(parent).backgroundColor)
        if (color.length === 3 || color[3] === 1) { background = color; break }
      }
      const luminance = (color: number[]) => color.slice(0, 3).map((channel) => {
        const value = channel / 255
        return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
      }).reduce((total, channel, index) => total + channel * [0.2126, 0.7152, 0.0722][index], 0)
      const foregroundLuminance = luminance(rgb(style.color))
      const backgroundLuminance = luminance(background)
      return { background: style.backgroundColor, contrast: (Math.max(foregroundLuminance, backgroundLuminance) + 0.05) /
        (Math.min(foregroundLuminance, backgroundLuminance) + 0.05), fontSize: parseFloat(style.fontSize),
        dark: Math.max(...background.slice(0, 3)) < 64 }
    })
    for (const size of [{ width: 1536, height: 1024 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(size)
      await dialog.locator('header b').click()
      await expect(input).not.toBeFocused()
      await page.screenshot({ path: testInfo.outputPath(`prompt-unfocused-${size.width}.png`) })
      const before = await inspect()
      expect(before.contrast).toBeGreaterThanOrEqual(7)
      expect(before.dark).toBe(true)
      expect(before.fontSize).toBeGreaterThanOrEqual(13)
      const editorLayout = await input.evaluate((element) => {
        const body = element.closest('.sf-node-expand-body')!
        return { inputHeight: element.getBoundingClientRect().height,
          bodyHeight: body.getBoundingClientRect().height,
          bottomGap: body.getBoundingClientRect().bottom - element.getBoundingClientRect().bottom }
      })
      expect(editorLayout.inputHeight / editorLayout.bodyHeight).toBeGreaterThan(0.65)
      expect(editorLayout.bottomGap).toBeLessThanOrEqual(20)
      await input.click()
      await expect(input).toBeFocused()
      const focused = await inspect()
      expect(focused.background).toBe(before.background)
      expect(focused.dark).toBe(true)
      expect(focused.contrast).toBeGreaterThanOrEqual(7)
      await page.screenshot({ path: testInfo.outputPath(`prompt-focused-${size.width}.png`) })
    }
    const changed = '夜晚书房，信封已封好，陈舟抬头看向窗外。'
    const saved = waitForCanvasSave(page, (payload) => payload.nodes.find((item) => item.id === 'video')?.data?.prompt === changed)
    await input.fill(changed)
    await dialog.locator('header b').click()
    await saved
    await dialog.getByRole('button', { name: '缩小编辑器', exact: true }).click()
    await expect(dialog).toHaveCount(0)
    await page.reload()
    await node.getByRole('button', { name: '放大提示词编辑' }).click()
    await node.getByRole('button', { name: '完整编辑', exact: true }).click()
    if (withReference) await expect(input).toHaveText(changed)
    else await expect(input).toHaveValue(changed)
  })
}

test('OpenJutsu canvas exposes source and character inputs without misleading generation prompts', async ({ page }, testInfo) => {
  page.setDefaultTimeout(10_000)
  await page.route('**/api/v1/**', async (route) => {
    const path = new URL(route.request().url()).pathname
    if (path === '/api/v1/auth/me') {
      await route.fulfill({ json: { user: { id: 'ui-test', role: 'admin', credits: 100 } } })
    } else if (path === '/api/v1/comfy/workflows') {
      await route.fulfill({ json: { items: [{ id: 'openjutsu', name: 'OpenJutsu Single',
        output_type: 'video', operation: 'character_swap', field_map: {
          source_video: { path: '5.inputs.video' }, reference_images: { paths: ['2.inputs.image'] },
        } }] } })
    } else {
      await route.fulfill({ json: { items: [], count: 0, entries: [], models: [], routes: [] } })
    }
  })
  const id = 'e2e-openjutsu-canvas'
  const { runRequests } = await mockCanvasProject(page, { id,
    assets: [
      { id: 'source-asset', type: 'video', title: '原视频', url: '/e2e-workspace-result.mp4' },
      { id: 'character-asset', type: 'image', title: '目标角色', url: '/comic-styles/cinematic-realism.webp' },
    ],
    nodes: [
      { id: 'source', type: 'project_asset', position: { x: 0, y: 50 },
        data: { label: '原视频', asset_id: 'source-asset', asset_kind: 'video' } },
      { id: 'character', type: 'project_asset', position: { x: 0, y: 420 },
        data: { label: '目标角色', asset_id: 'character-asset', asset_kind: 'image' } },
      { id: 'swap', type: 'video_generation', position: { x: 600, y: 100 },
        data: { label: '角色替换', execution_engine: 'comfyui', workflow_id: 'openjutsu',
          connection_pool: 'remote', params: { swap_resolution: '480p', ratio: '16:9' } } },
    ],
    edges: [
      { id: 'source-edge', source: 'source', target: 'swap', data: { role: 'source_video' } },
      { id: 'character-edge', source: 'character', target: 'swap', data: { role: 'reference' } },
    ],
  })
  await page.route('**/e2e-workspace-result.mp4', (route) => route.fulfill({
    contentType: 'video/mp4', body: Buffer.from(E2E_VIDEO_BASE64, 'base64'),
  }))
  await page.goto(`/projects/${id}/canvas?node=swap`)
  const node = page.locator('[data-canvas-node-id="swap"]')
  await expect(node.getByRole('button', { name: '替换源视频', exact: true })).toBeVisible()
  await expect(node.getByRole('button', { name: '上传目标角色图' })).toBeVisible()
  await expect(node.getByRole('textbox', { name: '视频提示词' })).toHaveCount(0)
  await expect(node.getByRole('button', { name: 'AI 优化提示词' })).toHaveCount(0)
  await expect(node.getByRole('button', { name: '插入项目图片引用' })).toHaveCount(0)
  await expect(node.getByRole('button', { name: /视频时长/ })).toHaveCount(0)
  await expect(node.getByRole('button', { name: '替换角色', exact: true })).toBeVisible()
  await expect(node.getByRole('button', { name: /选择模型.*OpenJutsu/ })).toContainText('OpenJutsu')
  for (const size of [{ width: 1536, height: 1024 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(size)
    await page.getByRole('button', { name: '缩放与定位', exact: true }).click()
    await page.getByRole('button', { name: '定位选中节点' }).click()
    await expect(node.getByRole('button', { name: '替换角色', exact: true })).toBeInViewport()
    await page.screenshot({ path: testInfo.outputPath(`openjutsu-${size.width}.png`) })
  }
  await node.getByRole('button', { name: '替换角色', exact: true }).click()
  await expect.poll(() => runRequests.length).toBe(1)
})

test('canvas waits for the workflow catalog before inferring an untyped legacy edge', async ({ page }) => {
  page.setDefaultTimeout(10_000)
  let releaseCatalog!: () => void
  let failCatalog = false
  const catalogReady = new Promise<void>((resolve) => { releaseCatalog = resolve })
  await page.route('**/api/v1/**', async (route) => {
    const path = new URL(route.request().url()).pathname
    if (path === '/api/v1/auth/me') {
      await route.fulfill({ json: { user: { id: 'ui-test', role: 'admin', credits: 100 } } })
    } else {
      if (path === '/api/v1/comfy/workflows') {
        if (failCatalog) {
          await route.fulfill({ status: 503, json: { detail: 'Catalog unavailable' } })
          return
        }
        await catalogReady
      }
      await route.fulfill({ json: { items: [], count: 0, entries: [], models: [], routes: [] } })
    }
  })
  const id = 'e2e-canvas-catalog-initialization'
  await mockCanvasProject(page, { id, nodes: [
    { id: 'image', type: 'image_generation', position: { x: 150, y: 100 },
      data: { label: '镜头一', preview_url: '/comic-styles/cinematic-realism.webp', params: { ratio: '16:9' } } },
    { id: 'video', type: 'video_generation', position: { x: 620, y: 100 },
      data: { label: '视频', execution_engine: 'comfyui', workflow_id: 'legacy' } },
  ], edges: [{ id: 'image-video', source: 'image', target: 'video' }] })
  const graphLoaded = page.waitForResponse((response) =>
    new URL(response.url()).pathname === `/api/v1/projects/${id}/canvas`,
  )
  await page.goto(`/projects/${id}/canvas`)
  await graphLoaded
  await page.evaluate(() => new Promise<void>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
  ))
  await expect(page.locator('.beef-canvas')).toHaveCount(0)
  releaseCatalog()
  await expect(page.locator('.beef-canvas')).toBeVisible()
  await expect(page.locator('[data-canvas-node-id="image"]')).toBeVisible()
  failCatalog = true
  await page.reload()
  await expect(page.locator('[data-canvas-node-id="image"]')).toBeVisible()
})

test('canvas node menu searches by keyboard and stays inside desktop and narrow canvases', async ({ page }, testInfo) => {
  page.setDefaultTimeout(10_000)
  await page.route('**/api/v1/**', async (route) => {
    if (new URL(route.request().url()).pathname === '/api/v1/auth/me') {
      await route.fulfill({ json: { user: { id: 'ui-test', role: 'admin', credits: 100 } } })
    } else {
      await route.fulfill({ json: { items: [], count: 0, entries: [], models: [], routes: [] } })
    }
  })
  const id = 'e2e-canvas-node-search'
  await mockCanvasProject(page, { id, nodes: [
    { id: 'image', type: 'image_generation', position: { x: 150, y: 100 },
      data: { label: '镜头一', preview_url: '/comic-styles/cinematic-realism.webp', params: { ratio: '16:9' } } },
  ] })
  await page.goto(`/projects/${id}/canvas`)
  const canvas = page.locator('.beef-canvas')
  await expect(canvas).toBeVisible()
  const stage = await canvas.evaluate((element) => ({ width: element.clientWidth, height: element.clientHeight }))
  await canvas.dblclick({ position: { x: stage.width - 24, y: stage.height - 120 } })
  const menu = page.getByRole('dialog', { name: '添加节点', exact: true })
  const search = menu.getByRole('combobox', { name: '搜索节点类型' })
  await expect(search).toBeFocused()
  await search.fill(' VIDEO ')
  await expect(menu.getByRole('option')).toHaveCount(1)
  const video = menu.getByRole('option', { name: '视频', exact: true })
  await expect(video).toBeVisible()
  for (const size of [{ width: 1536, height: 1024 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(size)
    await expect.poll(async () => {
      const bounds = await menu.boundingBox()
      const parent = await canvas.boundingBox()
      if (!bounds || !parent) return false
      return bounds.x >= parent.x && bounds.y >= parent.y &&
        bounds.x + bounds.width <= parent.x + parent.width &&
        bounds.y + bounds.height <= parent.y + parent.height
    }).toBe(true)
    await page.screenshot({ path: testInfo.outputPath(`canvas-node-search-${size.width}.png`) })
  }
  await search.fill('not-a-node')
  await expect(menu.getByRole('status')).toHaveText('没有匹配的节点')
  await search.press('Enter')
  await expect(page.locator('[data-canvas-node-id]')).toHaveCount(1)
  await search.fill('视频')
  await expect(video).toHaveAttribute('aria-selected', 'true')
  await search.press('ArrowUp')
  await expect(menu.getByRole('option').last()).toHaveAttribute('aria-selected', 'true')
  await search.press('ArrowDown')
  await expect(video).toHaveAttribute('aria-selected', 'true')
  const saved = waitForCanvasSave(page, (payload) => payload.nodes.some((node) => node.type === 'video_generation'))
  await search.press('Enter')
  await expect(menu).toHaveCount(0)
  await saved
  await expect(page.locator('[data-canvas-node-id]')).toHaveCount(2)
})

test('dragging a connection offers compatible nodes and saves upstream and downstream edges', async ({ page }, testInfo) => {
  page.setDefaultTimeout(10_000)
  await page.route('**/api/v1/**', async (route) => {
    if (new URL(route.request().url()).pathname === '/api/v1/auth/me') {
      await route.fulfill({ json: { user: { id: 'ui-test', role: 'admin', credits: 100 } } })
    } else {
      await route.fulfill({ json: { items: [], count: 0, entries: [], models: [], routes: [] } })
    }
  })
  const id = 'e2e-canvas-contextual-creation'
  await mockCanvasProject(page, { id, nodes: [
    { id: 'audio', type: 'audio_generation', position: { x: 100, y: 100 },
      data: { label: '配乐', prompt: '', params: { duration: 30 } } },
    { id: 'output', type: 'output', position: { x: 760, y: 100 },
      data: { label: '成片输出' } },
  ] })
  await page.goto(`/projects/${id}/canvas?node=audio`)
  await expect(page.locator('[data-canvas-node-id="audio"]')).toHaveClass(/is-selected/)
  await expect(page.locator('.beef-canvas')).toBeVisible()
  const stage = await page.locator('.beef-canvas').evaluate((element) => element.getBoundingClientRect().toJSON() as {
    x: number; y: number; width: number; height: number
  })
  const dragPort = async (
    nodeId: string, direction: 'input' | 'output', x: number, y = stage.height - 160,
  ) => {
    const port = page.locator(`[data-canvas-node-id="${nodeId}"] .beef-node-port-${direction}`)
    await page.locator(`[data-canvas-node-id="${nodeId}"] .beef-node-port-zone-${direction}`).hover()
    await expect(port).toHaveCSS('pointer-events', 'auto')
    const start = (await port.boundingBox())!
    await page.mouse.move(start.x + start.width / 2, start.y + start.height / 2)
    await page.mouse.down()
    await page.mouse.move(stage.x + x, stage.y + y, { steps: 10 })
    await page.mouse.up()
  }
  await dragPort('audio', 'output', 550)
  let menu = page.getByRole('dialog', { name: '添加下游节点' })
  await expect(menu.getByRole('option')).toHaveCount(1)
  await expect(menu.getByRole('option', { name: '视频', exact: true })).toBeVisible()
  await menu.getByRole('combobox').press('Escape')
  await expect(menu).toHaveCount(0)
  await expect(page.locator('[data-canvas-node-id="audio"]')).toHaveClass(/is-selected/)
  await expect(page.locator('[data-canvas-node-id]')).toHaveCount(2)

  await dragPort('audio', 'output', 550)
  menu = page.getByRole('dialog', { name: '添加下游节点' })
  await page.screenshot({ path: testInfo.outputPath('canvas-downstream-menu.png') })
  const downstreamSaved = waitForCanvasSave(page, (payload) => payload.edges.some((edge) => edge.source === 'audio' && edge.target.startsWith('video-')))
  await menu.getByRole('combobox').press('Enter')
  await downstreamSaved
  await expect(page.locator('[data-canvas-node-id]')).toHaveCount(3)
  await page.getByRole('button', { name: '适应画布', exact: true }).click()
  await expect(page.locator('[data-canvas-node-id="output"]')).toBeInViewport()
  const output = (await page.locator('[data-canvas-node-id="output"]').boundingBox())!
  await dragPort('output', 'input', output.x - stage.x + 50, output.y - stage.y - 70)
  menu = page.getByRole('dialog', { name: '添加上游节点' })
  await expect(menu.getByRole('option')).toHaveCount(2)
  await expect(menu.getByRole('option', { name: '图像', exact: true })).toBeVisible()
  await expect(menu.getByRole('option', { name: '视频', exact: true })).toBeVisible()
  await expect(menu.getByRole('option', { name: '导入本地素材' })).toHaveCount(0)
  await page.screenshot({ path: testInfo.outputPath('canvas-upstream-menu.png') })
  const upstreamSaved = waitForCanvasSave(page, (payload) => payload.edges.some((edge) => edge.source.startsWith('image-') && edge.target === 'output'))
  await menu.getByRole('option', { name: '图像', exact: true }).click()
  await upstreamSaved
  await expect(page.locator('[data-canvas-node-id]')).toHaveCount(4)
  const overlaps = await page.locator('[data-canvas-node-id]').evaluateAll((elements) =>
    elements.some((element, index) => {
      const box = element.getBoundingClientRect()
      return elements.slice(index + 1).some((other) => {
        const bounds = other.getBoundingClientRect()
        return box.left < bounds.right && box.right > bounds.left &&
          box.top < bounds.bottom && box.bottom > bounds.top
      })
    }),
  )
  expect(overlaps).toBe(false)
  await page.reload()
  await expect(page.locator('[data-canvas-node-id]')).toHaveCount(4)
  await expect(page.locator('[data-source-id="audio"]')).toHaveCount(1)
  await expect(page.locator('[data-target-id="output"]')).toHaveCount(1)
})

test('canvas detail controls keep ports stable and carry workspace selection', async ({ page }, testInfo) => {
  page.setDefaultTimeout(10_000)
  await page.route('**/api/v1/**', async (route) => {
    const path = new URL(route.request().url()).pathname
    if (path === '/api/v1/auth/me') {
      await route.fulfill({ json: { user: { id: 'ui-test', email: 'admin', nickname: '测试', role: 'admin', credits: 100 } } })
      return
    }
    await route.fulfill({ json: { items: [], count: 0, entries: [], models: [], routes: [] } })
  })
  const projectId = 'e2e-canvas-detail-controls'
  const nodeId = 'workspace-video:clip:detail-clip'
  await mockCanvasProject(page, {
    id: projectId,
    config: { stage: 'video' },
    nodes: [{
      id: nodeId, type: 'video_generation', position: { x: 200, y: 100 },
      data: {
        label: '第2集 · 证据交接', prompt: '同一人物与道具连续。',
        video_url: '/e2e-workspace-result.mp4',
        poster_url: '/comic-styles/cinematic-realism.webp',
        params: { ratio: '16:9', duration: 8 }, status: 'succeeded',
        workspace_id: 'detail-clip', workspace_source: 'clip',
        workspace_episode_id: 'episode-2', workspace_fragment_ids: ['fragment-12'],
      },
    }],
  })
  await page.route('**/e2e-workspace-result.mp4', (route) => route.fulfill({
    status: 200, contentType: 'video/mp4', body: Buffer.from(E2E_VIDEO_BASE64, 'base64'),
  }))
  const episode = { id: 'episode-2', project_id: projectId, index: 2, title: '证据', status: 'ready', script_text: '' }
  await page.route(`**/api/v1/projects/${projectId}/script*`, (route) => route.fulfill({
    json: { raw_text: '', characters: [], episodes: [
      { ...episode, id: 'episode-1', index: 1, title: '前情' }, episode,
    ] },
  }))
  const makeFragment = (id: string, index: number) => ({
    id, index, project_id: projectId, episode_id: episode.id, clip_index: index,
    shot_no: String(index), duration_sec: 8, speech_seconds: 0, speech_over: false,
    prompt: '同一人物与道具连续。', video_prompt: '同一人物与道具连续。',
    status: 'ready', video_url: '/e2e-workspace-result.mp4',
    first_frame_url: null, last_frame_url: null, first_frame_origin: 'none',
    audio_status: 'pending', ref_image_urls: [], ref_video_urls: [], ref_audio_urls: [],
  })
  const fragment12 = makeFragment('fragment-12', 2)
  const clip = {
    id: 'detail-clip', index: 2, project_id: projectId, episode_id: episode.id,
    title: '证据交接', duration_sec: 8, prompt: fragment12.prompt,
    source_segment_ids: [fragment12.id], shots: [], base_settings: {},
    atmosphere_and_image_quality: {}, referenced_asset_ids: [],
    video_url: fragment12.video_url, video_status: 'ready', version: 1, status: 'ready',
  }
  let holdNextSave = false
  let releaseSave: (() => void) | undefined
  const promptSaves: Array<{ prompt: string; expected_version?: number }> = []
  await page.route(`**/api/v1/projects/${projectId}/clips/detail-clip`, async (route) => {
    if (route.request().method() === 'PATCH') {
      const body = route.request().postDataJSON()
      promptSaves.push(body)
      if (holdNextSave) {
        holdNextSave = false
        await new Promise<void>((resolve) => { releaseSave = resolve })
      }
      clip.prompt = body.prompt
      clip.version += 1
      clip.video_status = 'stale'
    }
    await route.fulfill({ json: { clip } })
  })
  await page.route(`**/api/v1/projects/${projectId}/canvas`, async (route) => {
    if (route.request().method() !== 'GET') return route.fallback()
    await route.fulfill({ json: { canvas: {
      nodes: [{
        id: nodeId, type: 'video_generation', position: { x: 200, y: 100 },
        data: {
          label: '第2集 · 证据交接', prompt: clip.prompt, source_prompt: clip.prompt,
          video_url: clip.video_url, poster_url: '/comic-styles/cinematic-realism.webp',
          params: { ratio: '16:9', duration: 8 }, status: 'succeeded',
          workspace_id: clip.id, workspace_source: 'clip', workspace_video_status: clip.video_status,
          workspace_episode_id: clip.episode_id, workspace_fragment_ids: clip.source_segment_ids,
        },
      }],
      edges: [], viewport: { x: 20, y: 20, zoom: 0.9 }, revision: 1, graph_saved: true,
    } } })
  })
  await page.route(`**/api/v1/projects/${projectId}/episodes/episode-2/fragments`, (route) => route.fulfill({
    json: { episode, items: [makeFragment('fragment-11', 1), fragment12], clips: [clip] },
  }))
  await page.goto(`/projects/${projectId}/canvas?node=${encodeURIComponent(nodeId)}`)
  const node = page.locator(`[data-canvas-node-id="${nodeId}"]`)
  await expect(node).toHaveClass(/is-selected/)
  await page.waitForTimeout(400)
  const port = node.getByRole('button', { name: '从此节点连线' })
  const zone = node.locator('.beef-node-port-zone-output')
  const bounds = await zone.boundingBox()
  expect(bounds).not.toBeNull()
  await page.mouse.move(bounds!.x + bounds!.width / 2, bounds!.y + bounds!.height / 2)
  const initial = await port.evaluate((element) => (element as HTMLElement).style.cssText)
  await page.mouse.move(bounds!.x + bounds!.width / 2 + 5, bounds!.y + bounds!.height / 2 + 5)
  expect(await port.evaluate((element) => (element as HTMLElement).style.cssText)).toBe(initial)

  const zoom = page.getByRole('button', { name: '缩放与定位', exact: true })
  await zoom.click()
  await page.getByRole('button', { name: '50%', exact: true }).click()
  await expect(zoom).toHaveText('50%')
  await zoom.click()
  await page.getByRole('button', { name: '定位选中节点' }).click()
  const focusRect = await node.boundingBox()
  const canvasRect = await page.locator('.beef-canvas').boundingBox()
  expect(focusRect!.x).toBeGreaterThanOrEqual(canvasRect!.x)
  expect(focusRect!.x + focusRect!.width).toBeLessThanOrEqual(canvasRect!.x + canvasRect!.width + 1)
  await page.getByRole('button', { name: '画布概览', exact: true }).click()
  await expect(page.locator('.beef-canvas-minimap rect.is-selected')).toHaveCount(1)

  for (const size of [{ width: 1536, height: 960 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(size)
    await page.waitForTimeout(250)
    await page.screenshot({ path: testInfo.outputPath(`canvas-toolbar-${size.width}.png`) })
    await zoom.click()
    const menu = page.getByRole('group', { name: '缩放选项' })
    const rect = await menu.boundingBox()
    expect(rect!.x).toBeGreaterThanOrEqual(0)
    expect(rect!.x + rect!.width).toBeLessThanOrEqual(size.width)
    expect(rect!.y).toBeGreaterThanOrEqual(0)
    await page.screenshot({ path: testInfo.outputPath(`canvas-details-${size.width}.png`) })
    await page.keyboard.press('Escape')
    await expect(menu).toHaveCount(0)
  }
  await page.setViewportSize({ width: 1536, height: 960 })
  const inlinePrompt = node.getByRole('textbox', { name: '视频提示词' })
  await expect(inlinePrompt).toBeEditable()
  await inlinePrompt.fill('画布修改：过肩切反打，视线连续。')
  await expect.poll(() => promptSaves.length).toBe(1)
  await expect(page.getByRole('dialog', { name: '编辑分镜提示词' })).toHaveCount(0)
  await expect(node.getByRole('button', { name: '重新生成视频', exact: true })).toBeVisible()
  for (const size of [{ width: 1536, height: 960 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(size)
    await zoom.click()
    await page.getByRole('button', { name: '定位选中节点' }).click()
    await expect(inlinePrompt).toBeInViewport()
    await page.screenshot({ path: testInfo.outputPath(`linked-prompt-${size.width}.png`) })
  }
  await page.setViewportSize({ width: 1536, height: 960 })
  expect(promptSaves).toEqual([{ prompt: '画布修改：过肩切反打，视线连续。', expected_version: 1 }])
  expect(clip.video_url).toBe('/e2e-workspace-result.mp4')
  await page.getByRole('button', { name: '剧本工作台', exact: true }).click()
  await expect(page).toHaveURL(new RegExp(`/comic/${projectId}\\?episode=episode-2&fragment=fragment-12`))
  await expect(page.getByRole('button', { name: '第 2 集 · 证据' })).toBeVisible()
  await expect(page.locator('.sh-tl-picked')).toHaveText('片段 02')
  await expect(page.getByRole('textbox', { name: '视频提示词' })).toHaveText(clip.prompt)
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 844 })
    const title = page.locator('.sh-ws-back')
    await expect(title).toBeVisible()
    const tabs = page.locator('.sh-ws-steps')
    await expect(tabs).toBeInViewport({ ratio: 0.99 })
    const titleBox = (await title.boundingBox())!
    const tabsBox = (await tabs.boundingBox())!
    expect(titleBox.x + titleBox.width).toBeLessThan(tabsBox.x)
    expect(Math.abs(titleBox.y - tabsBox.y)).toBeLessThanOrEqual(2)
    expect(tabsBox.x + tabsBox.width).toBeLessThanOrEqual(width - 8)

    const more = page.getByRole('button', { name: '片段管理' })
    await more.click()
    const menu = page.getByRole('listbox', { name: '片段管理' })
    await expect(menu).toBeVisible()
    const bounds = (await menu.boundingBox())!
    const trigger = (await more.boundingBox())!
    expect(bounds.x).toBeGreaterThanOrEqual(8)
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(width - 8)
    expect(bounds.y).toBeGreaterThanOrEqual(trigger.y + trigger.height)
    await expect(menu.getByRole('option', { name: '按剧本重拆本集' })).toBeInViewport({ ratio: 0.99 })
    await more.click()
    await expect(menu).toBeHidden()
  }
  await page.setViewportSize({ width: 1536, height: 960 })
  holdNextSave = true
  await page.getByRole('textbox', { name: '视频提示词' }).fill('工作台修改：停在证据特写。')
  await page.getByRole('button', { name: '加入画布' }).click()
  await page.getByRole('option', { name: '在画布中打开当前片段' }).click()
  await expect.poll(() => promptSaves.length).toBe(2)
  expect(page.url()).toContain(`/comic/${projectId}`)
  releaseSave?.()
  await expect(page).toHaveURL(new RegExp(`/projects/${projectId}/canvas\\?node=${encodeURIComponent(nodeId)}`))
  await expect(page.locator(`[data-canvas-node-id="${nodeId}"]`)).toHaveClass(/is-selected/)
  await expect(page.locator(`[data-canvas-node-id="${nodeId}"]`).getByRole('textbox', { name: '视频提示词' })).toHaveText('工作台修改：停在证据特写。')
  const renders: Record<string, unknown>[] = []
  await page.route(`**/api/v1/projects/${projectId}/episodes/episode-2/render`, async (route) => {
    expect(clip.prompt).toBe('立即生成的新稿')
    renders.push(route.request().postDataJSON())
    await route.fulfill({ status: 422, json: { detail: '模拟测试：不调用付费模型' } })
  })
  await node.getByRole('textbox', { name: '视频提示词' }).fill('立即生成的新稿')
  await node.getByRole('button', { name: '重新生成视频', exact: true }).click()
  await page.getByRole('button', { name: '重新生成', exact: true }).click()
  await expect.poll(() => renders.length).toBe(1)
  expect(renders[0]).toMatchObject({ fragment_ids: ['fragment-12'], ratio: '16:9', mode: 'video' })
  expect(promptSaves.at(-1)).toEqual({ prompt: '立即生成的新稿', expected_version: 3 })

  const mentionAssets = Array.from({ length: 8 }, (_, index) => ({
    id: `mention-${index}`, name: `角色${index + 1}`, kind: 'character',
    status: 'ready', image_url: '/comic-styles/cinematic-realism.webp',
    episode_indexes: [2], ref_urls: [],
  }))
  const mentionToken = '角色1[creative-asset:mention-0]'
  clip.prompt = `${mentionToken}在场。\n${'镜头内容\n'.repeat(40)}### 【分镜时间轴】`
  await page.route(`**/api/v1/projects/${projectId}/assets*`, (route) =>
    route.fulfill({ json: { items: mentionAssets } }))
  await page.goto(`/comic/${projectId}?episode=episode-2&fragment=fragment-12`)
  const workbenchEditor = page.getByRole('textbox', { name: '视频提示词' })
  await expect(workbenchEditor).toContainText('【分镜时间轴】')
  await workbenchEditor.click()
  await page.keyboard.press('Control+End')
  await page.keyboard.type('@')
  await expect(page.locator('.sf-atitem')).toHaveCount(8)
  const menuBounds = await page.locator('.sf-atlist').boundingBox()
  const promptBounds = await page.locator('.sf-prompt-box.is-editing').boundingBox()
  expect(menuBounds!.y + menuBounds!.height).toBeLessThanOrEqual(promptBounds!.y + promptBounds!.height)
  await page.screenshot({ path: testInfo.outputPath('workbench-asset-mention.png') })
  await page.keyboard.press('Enter')
  await expect(workbenchEditor.locator('[data-asset-id="mention-0"]')).toHaveCount(2)
  await workbenchEditor.blur()
  await expect.poll(() => promptSaves.at(-1)?.prompt.match(/creative-asset:mention-0/g)?.length).toBe(2)
})

test('canvas prompt edits stay inline and empty audio stays dark without duplicate actions', async ({ page }, testInfo) => {
  page.setDefaultTimeout(10_000)
  await page.route('**/api/v1/**', async (route) => {
    if (new URL(route.request().url()).pathname === '/api/v1/auth/me') {
      await route.fulfill({ json: { user: { id: 'ui-test', email: 'admin', nickname: '测试', role: 'admin', credits: 100 } } })
    } else {
      await route.fulfill({ json: { items: [], count: 0, entries: [], models: [], routes: [] } })
    }
  })
  const projectId = 'e2e-dark-inline-prompt'
  await page.route('**/api/v1/models/available*', route => route.fulfill({ json: { models: [{
    model_str: 'local:image', name: '本机图片', provider: 'local', provider_key: 'local',
    is_default: true, is_winner: true, specs: {}, capabilities: {},
  }] } }))
  const emptyScene = {
    id: 'empty-scene', name: '古老书房', asset_id: null, kind: 'scene',
    description: '木窗与书架', prompt: '', status: 'pending', image_url: null, sort_order: 0,
  }
  const { runRequests } = await mockCanvasProject(page, {
    id: projectId,
    projectAssets: [emptyScene],
    nodes: [
      { id: 'text', type: 'prompt', position: { x: 180, y: 140 },
        data: { label: '提示词', prompt: '暴雨庭院，视线连续。', source_prompt: '暴雨庭院，视线连续。' } },
      { id: 'music', type: 'audio_generation', position: { x: 620, y: 140 },
        data: { label: '音频生成', prompt: '', params: { duration: 30, instrumental: false } } },
      { id: 'output', type: 'output', position: { x: 1100, y: 140 },
        data: { label: '成片输出', params: { ratio: '16:9' } } },
    ],
  })
  await page.goto(`/projects/${projectId}/canvas`)
  const text = page.locator('[data-canvas-node-id="text"]')
  const input = text.getByRole('textbox', { name: '提示词内容' })
  await expect(input).toHaveValue('暴雨庭院，视线连续。')
  await expect(page.getByRole('button', { name: '缩放与定位', exact: true })).not.toHaveText('90%')
  const measureText = () => text.locator('.sf-node-card').evaluate((element) => {
    const rect = element.getBoundingClientRect()
    return { width: rect.width, height: rect.height }
  })
  await expect.poll(async () => (await measureText()).width).toBeGreaterThan(100)
  const before = await measureText()
  await text.locator('.sf-node-editor').dblclick()
  await expect(input).toBeEditable()
  const saved = waitForCanvasSave(page, (payload) =>
    payload.nodes.some((node) => node.id === 'text' && node.data?.prompt === '暴雨庭院，保持左到右运动，过肩反打。'),
  )
  await input.fill('暴雨庭院，保持左到右运动，过肩反打。')
  await page.waitForTimeout(350)
  const after = await measureText()
  expect(Math.abs(after.width - before.width)).toBeLessThan(1)
  expect(Math.abs(after.height - before.height)).toBeLessThan(1)
  await expect(page.locator('.sf-node-expand-layer')).toHaveCount(0)
  await page.screenshot({ path: testInfo.outputPath('text-inline-selected.png') })
  await input.blur()
  await saved
  const audio = page.locator('[data-canvas-node-id="music"]')
  await audio.locator('.sf-node-placeholder').click()
  const configureAudio = audio.getByRole('button', { name: '配置音频模型', exact: true })
  await expect(configureAudio).toBeVisible()
  await expect(audio.getByRole('button', { name: '生成音频', exact: true })).toHaveCount(0)
  await expect(page.locator('.sf-generation-dock')).toHaveCount(0)
  const darkSurfaces = await page.locator(
    '[data-canvas-node-id="text"] .sf-node-card, [data-canvas-node-id="text"] textarea, [data-canvas-node-id="music"] .sf-node-placeholder, .sf-node-project_asset .sf-node-placeholder',
  ).evaluateAll((elements) => elements.map((element) => {
    while (element.parentElement && getComputedStyle(element).backgroundColor === 'rgba(0, 0, 0, 0)') {
      element = element.parentElement
    }
    return getComputedStyle(element).backgroundColor
  }))
  expect(darkSurfaces).toHaveLength(4)
  for (const color of darkSurfaces) {
    const channels = color.match(/[\d.]+/g)!.map(Number)
    expect(Math.max(...channels.slice(0, 3)), color).toBeLessThan(100)
    expect(channels[3] ?? 1, color).toBeGreaterThan(0)
  }
  expect(runRequests).toHaveLength(0)
  for (const size of [{ width: 1536, height: 960 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(size)
    await page.getByRole('button', { name: '缩放与定位', exact: true }).click()
    await page.getByRole('button', { name: '定位选中节点' }).click()
    await expect(configureAudio).toBeInViewport()
    await page.screenshot({ path: testInfo.outputPath(`dark-inline-${size.width}.png`) })
  }
  await page.setViewportSize({ width: 1536, height: 960 })
  await page.locator('[data-canvas-node-id="output"] .sf-node-placeholder').click()
  await expect(page.locator('.sf-generation-dock')).toBeVisible()
  await page.reload()
  await expect(input).toHaveValue('暴雨庭院，保持左到右运动，过肩反打。')
  await text.locator('.sf-node-editor').click()
  await page.getByRole('button', { name: '缩放与定位', exact: true }).click()
  await page.getByRole('button', { name: '50%', exact: true }).click()
  const handle = text.getByRole('button', { name: '调整文本节点大小' })
  await expect(handle).toBeVisible()
  const originalPosition = await text.evaluate((element) => (element as HTMLElement).style.transform)
  const handleBox = await handle.boundingBox()
  expect(handleBox).not.toBeNull()
  expect(handleBox!.width).toBeGreaterThanOrEqual(28)
  expect(handleBox!.height).toBeGreaterThanOrEqual(28)
  const resizeSaved = waitForCanvasSave(page, (payload) =>
    payload.nodes.some((node) => node.id === 'text' && (node.data?.width || 0) > 380 && (node.data?.height || 0) > 290),
  )
  await page.mouse.move(handleBox!.x + handleBox!.width / 2, handleBox!.y + handleBox!.height / 2)
  await page.mouse.down()
  await page.mouse.move(handleBox!.x + handleBox!.width / 2 + 80, handleBox!.y + handleBox!.height / 2 + 60, { steps: 8 })
  await page.mouse.up()
  await resizeSaved
  expect(await text.evaluate((element) => (element as HTMLElement).style.transform)).toBe(originalPosition)
  const resized = await text.locator('.sf-node-card').evaluate((element) => ({
    width: (element as HTMLElement).offsetWidth, height: (element as HTMLElement).offsetHeight,
  }))
  expect(resized.width).toBeGreaterThanOrEqual(390)
  expect(resized.height).toBeGreaterThanOrEqual(300)
  await page.reload()
  await expect.poll(() => text.locator('.sf-node-card').evaluate((element) => ({
    width: (element as HTMLElement).offsetWidth, height: (element as HTMLElement).offsetHeight,
  }))).toEqual(resized)
  await expect(input).toHaveValue('暴雨庭院，保持左到右运动，过肩反打。')
  await text.locator('.sf-node-editor').click()
  await handle.focus()
  await page.keyboard.press('ArrowRight')
  await expect.poll(() => text.locator('.sf-node-card').evaluate((element) => (element as HTMLElement).offsetWidth)).toBe(resized.width + 20)
  await text.getByRole('button', { name: '编辑正文' }).click()
  await expect(input).toHaveValue('暴雨庭院，保持左到右运动，过肩反打。')
  await page.screenshot({ path: testInfo.outputPath('text-manual-resize.png') })
  const actions = text.locator('.sf-prompt-node-actions')
  const actionCenters = await actions.evaluate((element) => Array.from(element.children)
    .map((child) => child.getBoundingClientRect())
    .filter((box) => box.height)
    .map((box) => box.top + box.height / 2))
  expect(actionCenters.length).toBeGreaterThanOrEqual(2)
  expect(Math.max(...actionCenters) - Math.min(...actionCenters)).toBeLessThanOrEqual(1)

  let releaseAssetSave: (() => void) | undefined
  let assetSaved = false
  let assetGenerations = 0
  await page.route(`**/api/v1/projects/${projectId}/assets/empty-scene`, async (route) => {
    const body = route.request().postDataJSON()
    await new Promise<void>((resolve) => { releaseAssetSave = resolve })
    Object.assign(emptyScene, body)
    assetSaved = true
    await route.fulfill({ json: { asset: emptyScene } })
  })
  await page.route(`**/api/v1/projects/${projectId}/assets/empty-scene/generate?*`, async (route) => {
    expect(assetSaved).toBe(true)
    expect(emptyScene.prompt).toBe('烛光书房，保持窗户位置')
    assetGenerations += 1
    await route.fulfill({ status: 422, json: { detail: '模拟测试：不调用付费模型' } })
  })
  const scene = page.locator('[data-canvas-node-id="asset:empty-scene"]')
  await scene.locator('.sf-node-placeholder').click()
  await scene.getByRole('textbox', { name: '素材提示词' }).fill('烛光书房，保持窗户位置')
  await expect.poll(() => Boolean(releaseAssetSave)).toBe(true)
  await scene.getByRole('button', { name: '生成图片', exact: true }).click()
  expect(assetGenerations).toBe(0)
  releaseAssetSave?.()
  await expect.poll(() => assetGenerations).toBe(1)
  expect(await page.locator('.beef-canvas').evaluate((element) => element.scrollLeft)).toBe(0)
  await expect.poll(async () => {
    const rect = await scene.locator('.sf-node-composer').boundingBox()
    const bounds = await page.locator('.beef-canvas').boundingBox()
    return rect!.x - bounds!.x
  }).toBeGreaterThanOrEqual(0)
  await page.screenshot({ path: testInfo.outputPath('linked-asset-editor.png') })
})

test('selecting a node at the bottom keeps its editor below until explicitly locating it', async ({
  page,
}) => {
  page.setDefaultTimeout(10_000)
  await page.route('**/api/v1/**', async (route) => {
    if (new URL(route.request().url()).pathname === '/api/v1/auth/me') {
      await route.fulfill({ json: { user: { id: 'ui-test', role: 'admin', credits: 100 } } })
    } else {
      await route.fulfill({ json: { items: [], count: 0, entries: [], models: [], routes: [] } })
    }
  })
  const projectId = 'e2e-bottom-composer'
  const asset: MockCanvasAsset = {
    id: 'bottom-image',
    type: 'image',
    title: '底部画面',
    url: '/comic-styles/cinematic-realism.webp',
    thumbnail_url: '/comic-styles/cinematic-realism.webp',
    source_prompt: '底部节点提示词',
    library_visible: false,
  }
  await mockCanvasProject(page, {
    id: projectId,
    assets: [asset],
    nodes: [
      {
        id: 'bottom-image-node',
        type: 'image_generation',
        position: { x: 360, y: 820 },
        data: {
          label: '底部画面',
          prompt: '底部节点提示词',
          source_prompt: '底部节点提示词',
          params: { ratio: '16:9', size: '2K' },
          status: 'succeeded',
          run_state: {
            status: 'succeeded',
            asset_ids: [asset.id],
            result_version: 'result-v1',
          },
        },
      },
    ],
  })

  await page.goto(`/projects/${projectId}/canvas`)
  const card = page.locator('.sf-node-card.sf-node-image_generation')
  const preview = card.locator('.sf-node-preview')
  await expect(preview).toBeVisible()
  const world = page.locator('.beef-canvas-world')
  const viewport = await world.evaluate((element) => (element as HTMLElement).style.transform)
  const zoom = page.getByRole('button', { name: '缩放与定位', exact: true })
  const initialZoom = await zoom.innerText()
  await preview.click({ position: { x: 40, y: 40 } })
  const composer = card.locator('.sf-node-composer')
  await expect(composer).toBeVisible()
  expect(await world.evaluate((element) => (element as HTMLElement).style.transform)).toBe(viewport)
  const nodeRect = (await preview.boundingBox())!
  const editorRect = (await composer.boundingBox())!
  expect(editorRect.y >= nodeRect.y + nodeRect.height - 1 ||
    editorRect.y + editorRect.height <= nodeRect.y + 1).toBe(true)
  const editorClearance = async () => {
    const tools = await page.locator('.sf-canvas-tools').boundingBox()
    const editor = await composer.boundingBox()
    return tools && editor ? tools.y - (editor.y + editor.height) : Number.NEGATIVE_INFINITY
  }
  const locate = page.getByRole('button', { name: '定位选中节点' })
  await zoom.click()
  await locate.click()
  await expect.poll(editorClearance).toBeGreaterThanOrEqual(0)
  await expect(zoom).toHaveText(initialZoom)

  await zoom.click()
  await page.getByRole('button', { name: '200%', exact: true }).click()
  await expect(zoom).toHaveText('200%')
  await zoom.click()
  await locate.click()
  await expect.poll(editorClearance).toBeGreaterThanOrEqual(0)
})

test('generated media keeps one inline editor and can regenerate in place', async ({
  page,
}) => {
  await enterDemoWorkspace(page)
  const projectId = 'e2e-media-editor'
  const asset: MockCanvasAsset = {
    id: 'generated-image',
    type: 'image',
    title: '已生成画面',
    url: '/comic-styles/cinematic-realism.webp',
    thumbnail_url: '/comic-styles/cinematic-realism.webp',
    source_prompt: '雨夜老街，人物撑伞回头',
    library_visible: false,
  }
  const { previewRequests, runRequests } = await mockCanvasProject(page, {
    id: projectId,
    assets: [asset],
    nodes: [
      {
        id: 'image-result',
        type: 'image_generation',
        position: { x: 320, y: 180 },
        data: {
          label: '图像生成',
          prompt: '雨夜老街，人物撑伞回头',
          source_prompt: '雨夜老街，人物撑伞回头',
          params: { ratio: '16:9', size: '2K' },
          status: 'succeeded',
          run_state: {
            status: 'succeeded',
            asset_ids: [asset.id],
            result_version: 'result-v1',
          },
        },
      },
    ],
  })

  await page.goto(`/projects/${projectId}/canvas`)
  const imageCard = page.locator('.sf-node-card.sf-node-image_generation').first()
  await expect(imageCard.locator('.sf-node-preview img')).toBeVisible()
  await expect(imageCard.locator('.sf-node-foot')).toHaveCount(0)
  await page.screenshot({
    path: 'test-results/canvas-node-no-empty-footer.png',
    fullPage: true,
  })
  await imageCard.click({ position: { x: 36, y: 36 } })

  const composer = imageCard.locator('.sf-node-composer')
  await expect(composer).toHaveCount(1)
  await expect(composer).toBeVisible()
  await expect(imageCard.locator('.sf-node-foot')).toHaveCount(0)
  await imageCard.getByRole('button', { name: '更多操作' }).click()
  await expect(page.getByRole('menuitem', { name: /^删除/ })).toBeEnabled()
  await page.keyboard.press('Escape')
  await expect(imageCard.locator('.sf-node-editor')).toHaveCount(0)
  await expect(composer.getByLabel('图像提示词')).toHaveValue('雨夜老街，人物撑伞回头')
  const ratioBox = await composer.getByRole('button', { name: /画面比例/ }).boundingBox()
  const sendBox = await composer.getByRole('button', { name: '生成图片' }).boundingBox()
  const composerBox = await composer.boundingBox()
  expect(ratioBox).not.toBeNull()
  expect(sendBox).not.toBeNull()
  expect(composerBox).not.toBeNull()
  expect(composerBox!.width).toBeCloseTo(560, 0)
  expect((ratioBox?.x || 0) + (ratioBox?.width || 0)).toBeLessThanOrEqual(sendBox?.x || 0)
  expect((sendBox?.x || 0) + (sendBox?.width || 0)).toBeLessThanOrEqual(
    (composerBox?.x || 0) + (composerBox?.width || 0),
  )

  const layout = await imageCard.evaluate((card) => {
    const media = card.querySelector<HTMLElement>('.sf-node-preview, .sf-node-placeholder')
    const editor = card.querySelector<HTMLElement>('.sf-node-composer')
    if (!media || !editor) return null
    const mediaBox = media.getBoundingClientRect()
    const editorBox = editor.getBoundingClientRect()
    const unexpectedSurfaces = [...card.children]
      .filter((element): element is HTMLElement => element instanceof HTMLElement)
      .filter((element) => {
        const box = element.getBoundingClientRect()
        const style = getComputedStyle(element)
        return (
          box.height >= 28 &&
          style.backgroundColor !== 'rgba(0, 0, 0, 0)' &&
          !element.matches('.sf-node-preview, .sf-node-placeholder, .sf-node-composer, .cv-tb')
        )
      })
      .map((element) => element.className)
    return {
      gap: Math.max(editorBox.top - mediaBox.bottom, mediaBox.top - editorBox.bottom),
      unexpectedSurfaces,
    }
  })
  expect(layout).not.toBeNull()
  expect(layout?.gap || 0).toBeGreaterThanOrEqual(-1)
  expect(layout?.gap || 0).toBeLessThanOrEqual(16)
  expect(layout?.unexpectedSurfaces).toEqual([])

  const nextPrompt = '同一构图重新生成，改为清晨侧光'
  await composer.getByLabel('图像提示词').fill(nextPrompt)
  await page.route('**/api/v1/generations/prompt', async (route) => {
    await route.fulfill({
      json: {
        prompt: `${nextPrompt}，电影感构图，浅景深`,
        source_prompt: nextPrompt,
        mock: false,
      },
    })
  })
  const optimizeRequest = page.waitForRequest((request) => {
    return (
      request.method() === 'POST' &&
      new URL(request.url()).pathname === '/api/v1/generations/prompt'
    )
  })
  await composer.getByRole('button', { name: 'AI 优化' }).click()
  const optimizeBody = (await optimizeRequest).postDataJSON() as {
    text?: string
    source_prompt?: string
  }
  expect(optimizeBody).toMatchObject({
    text: nextPrompt,
    source_prompt: nextPrompt,
  })
  await composer.getByRole('button', { name: '采用' }).click()
  await expect(composer.getByRole('button', { name: '恢复原文' })).toBeVisible()
  await composer.getByRole('button', { name: '恢复原文' }).click()
  await expect(composer.getByLabel('图像提示词')).toHaveText(nextPrompt)

  await composer.getByRole('button', { name: '生成图片' }).click()
  const confirm = page.getByRole('dialog', { name: '重新生成图像？' })
  await confirm.getByRole('button', { name: '重新生成', exact: true }).click()
  await expect.poll(() => runRequests.length).toBe(1)
  await expect(composer.getByRole('button', { name: '生成图片' })).toBeVisible()
  await expect(page.locator('.sf-generation-dock')).toHaveCount(0)
  expect(previewRequests).toHaveLength(1)
  expect(previewRequests[0]).toMatchObject({
    target_node_id: 'image-result',
    all: false,
  })
  expect(runRequests).toHaveLength(1)
  expect(runRequests[0]).toMatchObject({
    target_node_id: 'image-result',
    all: false,
  })
})

test('audio generation uses the canvas waveform player', async ({ page }) => {
  await enterDemoWorkspace(page)
  const projectId = 'e2e-audio-player'
  const audioAsset: MockCanvasAsset = {
    id: 'audio-result-asset',
    type: 'audio',
    title: '主题曲',
    url: '/voice_samples/female_warm.mp3',
    duration_sec: 20,
    library_visible: false,
  }
  await mockCanvasProject(page, {
    id: projectId,
    assets: [audioAsset],
    nodes: [
      {
        id: 'audio-result',
        type: 'audio_generation',
        position: { x: 320, y: 180 },
        data: {
          label: '主题曲',
          prompt: '清冷女声，古风编曲，含人声',
          params: { duration: 30, instrumental: false },
          status: 'succeeded',
          run_state: {
            status: 'succeeded',
            asset_ids: [audioAsset.id],
            result_version: 'audio-result-v1',
          },
        },
      },
    ],
  })

  await page.goto(`/projects/${projectId}/canvas`)
  const audioCard = page.locator('.sf-node-card.sf-node-audio_generation')
  const audio = audioCard.locator('.sf-node-audio')
  const wave = audio.locator('.sf-node-audio-wave')
  await expect(audioCard).toBeVisible()
  await expect(wave).toBeVisible()
  await expect(audio.locator('audio')).not.toHaveAttribute('controls', '')
  await expect(wave.locator('.sf-node-audio-bars:not(.is-progress) i')).toHaveCount(56)

  const cardBox = await audioCard.boundingBox()
  expect(cardBox?.width || 0).toBeGreaterThan(300)
  await expect
    .poll(() => audio.locator('.sf-node-audio-controls > span').last().innerText())
    .not.toBe('0:00')

  await audio.getByRole('button', { name: '播放音频' }).click()
  const audioComposer = audioCard.locator('.sf-node-composer')
  await expect(audioComposer).toBeVisible()
  await expect(audioComposer.getByRole('button', { name: /^选择模型/ })).toBeVisible()
  await audioComposer.getByRole('button', { name: /生成参数/ }).click()
  const audioSettings = page.getByRole('dialog', { name: '生成参数面板' })
  await expect(audioSettings).toBeVisible()
  await expect(audioSettings.getByRole('button', { name: /^选择模型/ })).toHaveCount(0)
  const lyrics = audioSettings.getByPlaceholder('留空则由 ACE Music 根据提示词生成')
  await expect(lyrics).toBeVisible()
  const lyricsBox = await lyrics.boundingBox()
  expect(lyricsBox?.height || 0).toBeGreaterThanOrEqual(70)
  await audioSettings.getByRole('button', { name: '关闭生成参数' }).click()

  await expect(audio).toHaveAttribute('data-audio-playing', 'true')
  await expect
    .poll(() => audio.locator('.sf-node-audio-controls > span').first().innerText())
    .not.toBe('0:00')
  await audio.getByRole('button', { name: '暂停音频' }).click()
  await expect(audio).toHaveAttribute('data-audio-playing', 'false')

  const waveBox = await wave.boundingBox()
  expect(waveBox).not.toBeNull()
  await page.mouse.click(
    (waveBox?.x || 0) + (waveBox?.width || 0) * 0.7,
    (waveBox?.y || 0) + (waveBox?.height || 0) / 2,
  )
  await expect
    .poll(() => wave.getAttribute('aria-valuenow'))
    .not.toBe('0')
})

test('prompt typing stays focused through autosave cycles', async ({ page }) => {
  await enterDemoWorkspace(page)
  const projectId = 'e2e-prompt-typing'
  const imageNode: MockCanvasNode = {
    id: 'image-typing',
    type: 'image_generation',
    position: { x: 160, y: 120 },
    data: {
      label: '图像生成',
      prompt: '',
      source_prompt: '',
      params: { ratio: '9:16', size: '2K' },
    },
  }
  const backgroundNodes: MockCanvasNode[] = Array.from({ length: 16 }, (_, index) => ({
    id: `prompt-background-${index}`,
    type: 'prompt',
    position: { x: 2400 + index * 300, y: 120 },
    data: {
      label: `提示词 ${index + 1}`,
      prompt: `背景提示词 ${index + 1}`,
      source_prompt: `背景提示词 ${index + 1}`,
      params: {},
    },
  }))
  await mockCanvasProject(page, {
    id: projectId,
    nodes: [imageNode, ...backgroundNodes],
  })

  await page.goto(`/projects/${projectId}/canvas`)
  const imageCard = page.locator('.sf-node-card.sf-node-image_generation').first()
  await imageCard.click({ position: { x: 36, y: 36 } })
  const prompt = imageCard.getByLabel('图像提示词')
  await expect(prompt).toBeVisible()

  await page.evaluate(() => {
    const target = document.querySelector('.sf-canvas-save')
    if (!target) return
    const labels: string[] = [target.textContent?.trim() || '']
    ;(window as unknown as { __canvasSaveLabels: string[] }).__canvasSaveLabels = labels
    new MutationObserver(() => {
      const next = target.textContent?.trim() || ''
      if (labels.at(-1) !== next) labels.push(next)
    }).observe(target, { childList: true, subtree: true, characterData: true })
  })

  const nextPrompt = '连续输入保持焦点'
  const saved = waitForCanvasSave(page, (payload) =>
    payload.nodes.some((node) => node.data?.prompt === nextPrompt),
  )
  await prompt.click()
  await prompt.pressSequentially(nextPrompt, { delay: 1_100 })
  await saved

  await expect(prompt).toBeFocused()
  await expect(prompt).toHaveValue(nextPrompt)
  await expect(page.locator('.sf-canvas-save')).toHaveText('已保存')
  const saveLabels = await page.evaluate(
    () => (window as unknown as { __canvasSaveLabels: string[] }).__canvasSaveLabels,
  )
  expect(saveLabels.at(-1)).toBe('已保存')
  expect(saveLabels.every(text => text === '正在保存…' || text === '已保存')).toBe(true)
})

test('select all stays inside editable text and never selects the canvas', async ({
  page,
}) => {
  await enterDemoWorkspace(page)
  const projectId = 'e2e-select-all'
  await mockCanvasProject(page, {
    id: projectId,
    nodes: [
      {
        id: 'prompt-select-all',
        type: 'prompt',
        position: { x: 180, y: 140 },
        data: {
          label: '提示词',
          prompt: '只允许在编辑框内全选',
          source_prompt: '只允许在编辑框内全选',
        },
      },
    ],
  })

  await page.goto(`/projects/${projectId}/canvas`)
  const promptCard = page.locator('.sf-node-card.sf-node-prompt')
  await promptCard.click({ position: { x: 36, y: 36 } })
  await page.keyboard.press('Control+A')
  expect(await page.evaluate(() => window.getSelection()?.toString() || '')).toBe('')

  const prompt = promptCard.getByLabel('提示词内容')
  await promptCard.getByRole('button', { name: '编辑正文' }).click()
  await expect(prompt).toBeFocused()
  await page.keyboard.press('Control+A')
  expect(
    await prompt.evaluate((element) => {
      const textarea = element as HTMLTextAreaElement
      return [textarea.selectionStart, textarea.selectionEnd]
    }),
  ).toEqual([0, '只允许在编辑框内全选'.length])
})

test('canvas agent rearranges, optimizes prompts and undoes one round', async ({ page }) => {
  await enterDemoWorkspace(page)
  const projectId = 'e2e-canvas-agent'
  const optimizedPrompt = '雨夜霓虹灯下，女主角撑伞回头，电影感侧逆光，浅景深'
  const { previewRequests, runRequests } = await mockCanvasProject(page, {
    id: projectId,
    nodes: [
      {
        id: 'prompt-1',
        type: 'prompt',
        position: { x: 840, y: 690 },
        data: {
          label: '提示词',
          prompt: '雨夜街道',
          source_prompt: '雨夜街道',
          params: {},
        },
      },
      {
        id: 'image-1',
        type: 'image_generation',
        position: { x: 360, y: 80 },
        data: {
          label: '图像生成',
          prompt: '雨夜街道',
          source_prompt: '雨夜街道',
          params: { ratio: '9:16', size: '2K' },
        },
      },
      {
        id: 'video-1',
        type: 'video_generation',
        position: { x: 1120, y: 520 },
        data: {
          label: '视频生成',
          params: { ratio: '9:16', duration: 5 },
        },
      },
      {
        id: 'output-1',
        type: 'output',
        position: { x: 1480, y: 900 },
        data: { label: '输出' },
      },
    ],
    edges: [
      { id: 'e-prompt-image', source: 'prompt-1', target: 'image-1' },
      { id: 'e-image-video', source: 'image-1', target: 'video-1' },
      { id: 'e-video-output', source: 'video-1', target: 'output-1' },
    ],
  })
  expect(previewRequests).toHaveLength(0)
  expect(runRequests).toHaveLength(0)

  await page.route('**/api/v1/projects/e2e-canvas-agent/canvas/assistant', async (route) => {
    const body = route.request().postDataJSON() as { message?: string }
    const wantsGeneration = body.message === '生成'
    await route.fulfill({
      json: {
        reply: wantsGeneration
          ? '已准备当前画布的增量生成摘要，确认后再执行。'
          : '已整理布局，并优化当前提示词。',
        actions: wantsGeneration
          ? [{ type: 'generate', target_node_id: 'output-1' }]
          : [
              { type: 'layout', mode: 'compact' },
              { type: 'optimize_prompts', node_ids: ['prompt-1'] },
            ],
        mock: true,
        revision: 1,
      },
    })
  })
  await page.route('**/api/v1/generations/prompt', async (route) => {
    await route.fulfill({
      json: {
        prompt: optimizedPrompt,
        source_prompt: '雨夜街道',
        mock: false,
      },
    })
  })

  await page.goto(`/projects/${projectId}/canvas`)
  await page.getByRole('button', { name: 'AI 助手', exact: true }).click()
  const agent = page.getByRole('complementary', { name: 'AI 助手' })
  await expect(agent).toBeVisible()
  await agent.getByLabel('给 AI 助手发消息').fill('整理画布并优化提示词')

  const savedPromise = waitForCanvasSave(
    page,
    (payload) =>
      payload.nodes.find((node) => node.id === 'prompt-1')?.data?.prompt === optimizedPrompt,
  )
  await agent.getByRole('button', { name: '发送给 AI 助手' }).click()
  const saved = await savedPromise
  const savedPayload = saved.request().postDataJSON() as CanvasSavePayload
  const promptNode = savedPayload.nodes.find((node) => node.id === 'prompt-1')
  const imageNode = savedPayload.nodes.find((node) => node.id === 'image-1')
  const videoNode = savedPayload.nodes.find((node) => node.id === 'video-1')
  const outputNode = savedPayload.nodes.find((node) => node.id === 'output-1')

  expect(promptNode?.position).toEqual({ x: 80, y: 100 })
  expect(imageNode?.position).toEqual({ x: 480, y: 100 })
  expect(videoNode?.position).toEqual({ x: 860, y: 100 })
  expect(outputNode?.position).toEqual({ x: 1240, y: 100 })
  await expect(agent.getByText('已整理布局，并优化当前提示词。')).toBeVisible()
  await expect(agent.getByRole('button', { name: '在画布上查看' })).toBeVisible()
  await page.screenshot({
    path: 'test-results/canvas-agent-1536x1024.png',
    fullPage: true,
  })
  await page.setViewportSize({ width: 760, height: 1024 })
  await expect(agent).toBeVisible()
  const narrowAgentBox = await agent.boundingBox()
  expect(narrowAgentBox).not.toBeNull()
  expect(narrowAgentBox?.x || 0).toBeGreaterThanOrEqual(0)
  expect((narrowAgentBox?.x || 0) + (narrowAgentBox?.width || 0)).toBeLessThanOrEqual(760)
  await page.screenshot({
    path: 'test-results/canvas-agent-760x1024.png',
    fullPage: true,
  })
  await page.setViewportSize({ width: 1536, height: 1024 })

  const undoPromise = waitForCanvasSave(
    page,
    (payload) =>
      payload.nodes.find((node) => node.id === 'prompt-1')?.data?.prompt === '雨夜街道' &&
      payload.nodes.find((node) => node.id === 'prompt-1')?.position?.x === 840,
  )
  await agent.getByRole('button', { name: '撤销这一轮' }).click()
  const undone = await undoPromise
  const undonePayload = undone.request().postDataJSON() as CanvasSavePayload
  expect(undonePayload.nodes.find((node) => node.id === 'prompt-1')?.position).toEqual({
    x: 840,
    y: 690,
  })
  await expect(agent.getByRole('button', { name: '已撤销' })).toBeDisabled()

  const previewPromise = page.waitForResponse((response) => {
    const url = new URL(response.url())
    return (
      response.request().method() === 'POST' &&
      url.pathname.endsWith('/canvas/preview')
    )
  })
  const runPromise = page.waitForResponse((response) => {
    const url = new URL(response.url())
    return (
      response.request().method() === 'POST' &&
      url.pathname.endsWith('/canvas/runs')
    )
  })
  await agent.getByLabel('给 AI 助手发消息').fill('生成')
  await agent.getByRole('button', { name: '发送给 AI 助手' }).click()
  await previewPromise
  await runPromise
  expect(previewRequests).toHaveLength(1)
  expect(previewRequests[0]).toMatchObject({
    target_node_id: 'output-1',
    all: false,
  })
  expect(runRequests).toHaveLength(1)
  await expect(page.locator('.sf-generation-dock.summary-open')).toHaveCount(0)
})

test('canvas agent replaces a selected video with a 6 + 6 second chain', async ({
  page,
}) => {
  await enterDemoWorkspace(page)
  const projectId = 'e2e-canvas-agent-duration-split'
  const { previewRequests, runRequests } = await mockCanvasProject(page, {
    id: projectId,
    nodes: [
      {
        id: 'prompt-1',
        type: 'prompt',
        position: { x: 80, y: 120 },
        data: {
          label: '提示词',
          prompt: '少年剑客在风雪长城上拔剑',
          source_prompt: '少年剑客在风雪长城上拔剑',
        },
      },
      {
        id: 'image-1',
        type: 'image_generation',
        position: { x: 420, y: 120 },
        data: {
          label: '图像生成',
          params: { ratio: '9:16', size: '4K' },
        },
      },
      {
        id: 'video-1',
        type: 'video_generation',
        position: { x: 760, y: 120 },
        data: {
          label: '旧视频',
          prompt: '在 10 秒内完成拔剑动作',
          params: { duration: 12, ratio: '9:16' },
        },
      },
      {
        id: 'output-1',
        type: 'output',
        position: { x: 1100, y: 120 },
        data: { label: '输出' },
      },
    ],
    edges: [
      { id: 'e-prompt-image', source: 'prompt-1', target: 'image-1' },
      { id: 'e-image-video', source: 'image-1', target: 'video-1' },
      { id: 'e-video-output', source: 'video-1', target: 'output-1' },
    ],
  })
  let selectedNodeIds: string[] = []
  await page.route(
    '**/api/v1/projects/e2e-canvas-agent-duration-split/canvas/assistant',
    async (route) => {
      const body = route.request().postDataJSON() as {
        selected_node_ids?: string[]
      }
      selectedNodeIds = body.selected_node_ids || []
      await route.fulfill({
        json: {
          reply: '已将视频拆成 2 段，共 12 秒，9:16，4K，1080p。',
          actions: [
            {
              type: 'replace_video_node',
              node_id: 'video-1',
              name: '雪中拔剑',
              shots: [
                {
                  label: '第 1 段',
                  duration: 6,
                  lyrics: '',
                  video_prompt: '第 1/2 段，时长 6 秒，少年拔剑起势',
                },
                {
                  label: '第 2 段',
                  duration: 6,
                  lyrics: '',
                  video_prompt: '第 2/2 段，时长 6 秒，少年挥剑向前',
                },
              ],
              params: {
                ratio: '9:16',
                size: '4K',
                resolution: '1080p',
                duration: 6,
              },
            },
          ],
          mock: true,
          revision: 1,
        },
      })
    },
  )

  await page.goto(`/projects/${projectId}/canvas`)
  const videoNode = page.locator('.sf-node-card.sf-node-video_generation').first()
  await videoNode.click({ position: { x: 36, y: 36 } })
  await page.getByRole('button', { name: 'AI 助手', exact: true }).click()
  const agent = page.getByRole('complementary', { name: 'AI 助手' })
  await agent.getByLabel('给 AI 助手发消息').fill('改成 9:16，4K，1080p，12 秒')
  const savedPromise = waitForCanvasSave(page, (payload) => {
    return payload.nodes.filter((node) => node.type === 'video_generation').length === 2
  })
  await agent.getByRole('button', { name: '发送给 AI 助手' }).click()
  const saved = await savedPromise
  const payload = saved.request().postDataJSON() as CanvasSavePayload
  const videos = payload.nodes.filter(
    (node) => node.type === 'video_generation',
  )

  expect(selectedNodeIds).toEqual(['video-1'])
  expect(videos[0].id).toBe('video-1')
  expect(videos[1].id).toMatch(/^video-2-/)
  expect(videos.map((node) => node.data?.params?.duration)).toEqual([6, 6])
  expect(videos[0].data?.params).toMatchObject({
    ratio: '9:16',
    size: '4K',
    resolution: '1080p',
  })
  expect(videos[0].data?.prompt).not.toContain('10 秒内')
  expect(payload.edges.map((edge) => `${edge.source}->${edge.target}`)).toEqual(
    expect.arrayContaining([
      'image-1->video-1',
      `video-1->${videos[1].id}`,
      `${videos[1].id}->output-1`,
    ]),
  )
  await expect(agent.getByText('已将视频拆成 2 段，共 12 秒，9:16，4K，1080p。')).toBeVisible()
  expect(previewRequests).toHaveLength(0)
  expect(runRequests).toHaveLength(0)
})

test('canvas agent cancels the active generation run', async ({ page }) => {
  await enterDemoWorkspace(page)
  const projectId = 'e2e-canvas-agent-cancel'
  await mockCanvasProject(page, {
    id: projectId,
    nodes: [
      {
        id: 'prompt-1',
        type: 'prompt',
        position: { x: 80, y: 120 },
        data: { label: '提示词', prompt: '风雪长城上的金毛剑客' },
      },
      {
        id: 'image-1',
        type: 'image_generation',
        position: { x: 420, y: 120 },
        data: { label: '图像生成' },
      },
      {
        id: 'video-1',
        type: 'video_generation',
        position: { x: 760, y: 120 },
        data: {
          label: '第 1 段',
          status: 'running',
          run_state: {
            run_id: 'run-active',
            status: 'running',
            task_id: 'task-active',
          },
        },
      },
      {
        id: 'output-1',
        type: 'output',
        position: { x: 1100, y: 120 },
        data: { label: '输出' },
      },
    ],
    edges: [
      { id: 'e-prompt-image', source: 'prompt-1', target: 'image-1' },
      { id: 'e-image-video', source: 'image-1', target: 'video-1' },
      { id: 'e-video-output', source: 'video-1', target: 'output-1' },
    ],
  })
  await page.route(
    '**/api/v1/projects/e2e-canvas-agent-cancel/canvas/runs/run-active/cancel',
    async (route) => {
      await route.fulfill({
        json: {
          run: {
            id: 'run-active',
            project_id: projectId,
            canvas_revision: 1,
            target_node_id: 'output-1',
            mode: 'incremental',
            status: 'canceled',
            summary: {},
            credits_estimated: 0,
            credits_spent: 0,
            error: null,
            started_at: null,
            finished_at: null,
            created_at: null,
          },
        },
      })
    },
  )
  await page.route(
    '**/api/v1/projects/e2e-canvas-agent-cancel/canvas/assistant',
    async (route) => {
      await route.fulfill({
        json: {
          reply: '已取消 1 个进行中的生成任务。',
          actions: [{ type: 'cancel_runs', run_ids: ['run-active'] }],
          mock: true,
          revision: 1,
        },
      })
    },
  )

  await page.goto(`/projects/${projectId}/canvas`)
  await page.getByRole('button', { name: 'AI 助手', exact: true }).click()
  const agent = page.getByRole('complementary', { name: 'AI 助手' })
  await agent.getByLabel('给 AI 助手发消息').fill('前面的取消')
  const canceled = page.waitForResponse((response) =>
    response.url().endsWith('/canvas/runs/run-active/cancel') && response.ok(),
  )
  await agent.getByRole('button', { name: '发送给 AI 助手' }).click()
  await canceled

  await expect(agent.getByText('已取消 1 个进行中的生成任务。')).toBeVisible()
  await expect(agent.getByRole('button', { name: '撤销这一轮' })).toHaveCount(0)
  await expect(page.locator('.sf-node-card.sf-node-video_generation')).toContainText(
    '已取消',
  )
})

test('workspace video result is visible and connected on the project canvas', async ({
  page,
}) => {
  await enterDemoWorkspace(page)
  const projectId = 'e2e-workspace-video'
  const video: MockCanvasAsset = {
    id: 'workspace-video',
    type: 'video',
    title: '工作台片段 1',
    url: '/e2e-workspace-result.mp4',
    thumbnail_url: '/comic-styles/cinematic-realism.webp',
    source_prompt: '第一集第一个片段',
    library_visible: false,
  }
  await mockCanvasProject(page, {
    id: projectId,
    assets: [video],
    nodes: [
      {
        id: 'video-workspace-result',
        type: 'video_generation',
        position: { x: 360, y: 180 },
        data: {
          label: '工作台片段 1',
          prompt: '第一集第一个片段',
          params: { ratio: '16:9', duration: 5, resolution: '720p' },
          status: 'succeeded',
          run_state: {
            status: 'succeeded',
            asset_ids: [video.id],
            result_version: 'workspace-result-v1',
          },
        },
      },
      {
        id: 'output-workspace-result',
        type: 'output',
        position: { x: 760, y: 180 },
        data: {
          label: '成片输出',
          status: 'succeeded',
          run_state: {
            status: 'succeeded',
            asset_ids: [video.id],
            result_version: 'workspace-result-v1',
          },
        },
      },
    ],
    edges: [
      {
        id: 'edge-workspace-video-output',
        source: 'video-workspace-result',
        target: 'output-workspace-result',
      },
    ],
  })
  await page.route(`**/api/v1/projects/${projectId}/canvas/frame`, async (route) => {
    await route.fulfill({
      json: { url: '/comic-styles/cinematic-realism.webp' },
    })
  })

  await page.goto(`/projects/${projectId}/canvas`)
  const videoNode = page
    .locator('.sf-node-card.sf-node-video_generation')
    .filter({ hasText: '工作台片段 1' })
  const outputNode = page.locator('.sf-node-card.sf-node-output')
  const videoPlayer = videoNode.locator('video')
  await expect(videoNode).toBeVisible()
  await expect(videoPlayer).toBeVisible()
  await expect(videoPlayer).toHaveAttribute('src', /e2e-workspace-result\.mp4$/)
  expect(await videoPlayer.evaluate((element: HTMLVideoElement) => element.muted)).toBe(false)
  await expect(videoNode.locator('.sf-node-preview')).toBeVisible()
  await videoNode.click({ position: { x: 36, y: 36 } })
  await videoNode.locator('.sf-node-preview').hover()
  const videoControls = videoNode.locator('.sf-node-video-time')
  const videoToggle = videoControls.getByRole('button', { name: /视频/ })
  await expect(videoToggle).toBeVisible()
  const previewBox = await videoNode.locator('.sf-node-preview').boundingBox()
  const toggleBox = await videoToggle.boundingBox()
  expect(previewBox).not.toBeNull()
  expect(toggleBox).not.toBeNull()
  expect((toggleBox?.x || 0) - (previewBox?.x || 0)).toBeLessThan(24)
  expect((toggleBox?.y || 0) - (previewBox?.y || 0)).toBeGreaterThan(
    (previewBox?.height || 0) / 2,
  )
  await expect(videoToggle).toHaveAttribute('aria-label', /播放视频|暂停视频/)
  const volumeControl = videoNode.locator('.sf-node-volume-control')
  const volumeRange = videoNode.getByLabel('视频音量')
  await volumeControl.hover()
  await expect(volumeRange).toBeVisible()
  const volumeBox = await volumeRange.boundingBox()
  const volumeIconBox = await volumeControl.getByRole('button').boundingBox()
  expect(volumeBox).not.toBeNull()
  expect(volumeIconBox).not.toBeNull()
  expect(volumeBox!.width).toBeGreaterThan(volumeBox!.height)
  expect(volumeBox!.x).toBeGreaterThanOrEqual(volumeIconBox!.x + volumeIconBox!.width)
  await videoNode.getByRole('button', { name: '静音' }).click()
  expect(await videoPlayer.evaluate((element: HTMLVideoElement) => element.muted)).toBe(true)
  await volumeRange.press('Home')
  for (let step = 0; step < 7; step++) await volumeRange.press('ArrowRight')
  expect(await videoPlayer.evaluate((element: HTMLVideoElement) => element.volume)).toBeCloseTo(0.35, 2)
  expect(await videoPlayer.evaluate((element: HTMLVideoElement) => element.muted)).toBe(false)

  const frameRequest = page.waitForRequest(
    (request) =>
      request.method() === 'POST' &&
      new URL(request.url()).pathname ===
        `/api/v1/projects/${projectId}/canvas/frame`,
  )
  const frameUpload = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      new URL(response.url()).pathname === '/api/v1/assets/upload',
  )
  await videoNode.locator('.sf-node-preview').hover()
  await videoNode.getByRole('button', { name: '截帧' }).click()
  const frameBody = (await frameRequest).postDataJSON() as {
    url?: string
    time_sec?: number
  }
  expect(frameBody.url).toBe('/e2e-workspace-result.mp4')
  expect(frameBody.time_sec).toBeGreaterThanOrEqual(0)
  expect((await frameUpload).ok()).toBe(true)
  await expect(videoNode.getByRole('button', { name: '放大视频' })).toHaveCount(0)
  const frameSave = await waitForCanvasSave(
    page,
    (payload) =>
      payload.nodes.some((node) => node.type === 'image_generation') &&
      payload.edges.some((edge) => edge.source === 'video-workspace-result'),
  )
  const savedCanvas = frameSave.request().postDataJSON() as CanvasSavePayload
  const savedFrameNode = savedCanvas.nodes.find(
    (node) => node.type === 'image_generation',
  )
  expect(savedFrameNode).toBeTruthy()
  expect(
    savedCanvas.edges.some(
      (edge) =>
        edge.source === 'video-workspace-result' &&
        edge.target === savedFrameNode?.id,
    ),
  ).toBe(true)
  const frameNode = page.locator('[data-canvas-node-id="' + savedFrameNode!.id + '"]')
  await expect(frameNode).toBeVisible()
  await expect(frameNode.locator('.beef-node-caption')).toHaveText(/截帧 \d+:\d{2}\.\d{2}$/)
  await page.reload()
  await expect(frameNode.locator('.beef-node-caption')).toHaveText(/截帧 \d+:\d{2}\.\d{2}$/)
  await frameNode.locator('.sf-node-card').click({ position: { x: 36, y: 36 } })
  await expect(frameNode.getByRole('button', { name: '放大参考视频 工作台片段 1' })).toBeVisible()
  await expect(outputNode.locator('video')).toHaveAttribute(
    'src',
    /e2e-workspace-result\.mp4$/,
  )
})

test('a captured frame can start the next video shot', async ({ page }) => {
  await enterDemoWorkspace(page)
  const projectId = 'e2e-canvas-next-shot'
  const frameUrl = '/comic-styles/cinematic-realism.webp'
  await mockCanvasProject(page, {
    id: projectId,
    assets: [{ id: 'previous-video', type: 'video', title: '上一镜', url: '/e2e-workspace-result.mp4' }],
    nodes: [{
      id: 'previous-shot',
      type: 'video_generation',
      position: { x: 200, y: 180 },
      data: {
        label: '上一镜',
        status: 'succeeded',
        run_state: { status: 'succeeded', asset_ids: ['previous-video'] },
      },
    }],
  })
  await page.route(`**/api/v1/projects/${projectId}/canvas/frame`, (route) =>
    route.fulfill({ json: { url: frameUrl } }),
  )

  await page.goto(`/projects/${projectId}/canvas`)
  const previousShot = page.locator('.sf-node-card[data-node-id="previous-shot"]')
  await previousShot.locator('.sf-node-preview').hover()
  const captured = waitForCanvasSave(page, payload => payload.edges.some(edge => edge.source === 'previous-shot'))
  await previousShot.getByRole('button', { name: '截帧', exact: true }).click()
  const frameCard = page.locator('.sf-node-card.sf-node-image_generation')
  const frameId = await frameCard.getAttribute('data-node-id')
  expect(frameId).toBeTruthy()
  await captured
  await page.reload()
  await expect(frameCard).toBeVisible()
  await frameCard.hover()
  const saved = waitForCanvasSave(page, (payload) =>
    payload.edges.some((edge) => edge.source === frameId && edge.role === 'first_frame'),
  )
  await frameCard.getByRole('button', { name: '用作下一镜首帧' }).click()

  const graph = (await saved).request().postDataJSON() as CanvasSavePayload
  const nextShotId = graph.edges.find((edge) => edge.source === frameId)?.target
  expect(graph.nodes.find((node) => node.id === nextShotId)).toMatchObject({
    type: 'video_generation',
    data: { params: { ratio: '16:9' } },
  })
  const nextShot = page.locator(`.sf-node-card[data-node-id="${nextShotId}"]`)
  await expect(nextShot).toHaveAttribute('data-node-selected', 'true')
  await expect(nextShot.getByLabel('视频提示词')).toBeVisible()
  await page.reload()
  await expect(page.locator(
    `.beef-canvas-edge-group[data-source-id="${frameId}"][data-target-id="${nextShotId}"]`,
  )).toBeVisible()
})

test('selecting a second video node does not move the first node or canvas', async ({
  page,
}) => {
  page.setDefaultTimeout(10_000)
  await enterDemoWorkspace(page)
  const projectId = 'e2e-canvas-stable-selection'
  const videoOne: MockCanvasAsset = {
    id: 'video-one',
    type: 'video',
    title: '第一条视频',
    url: '/e2e-workspace-result.mp4',
    library_visible: false,
  }
  const videoTwo: MockCanvasAsset = {
    id: 'video-two',
    type: 'video',
    title: '第二条视频',
    url: '/e2e-workspace-result.mp4',
    library_visible: false,
  }
  await mockCanvasProject(page, {
    id: projectId,
    assets: [videoOne, videoTwo],
    nodes: [
      {
        id: 'video-1',
        type: 'video_generation',
        position: { x: 80, y: 80 },
        data: {
          label: '第一条视频',
          prompt: '第一条视频提示词',
          params: { ratio: '9:16', duration: 5, resolution: '720p' },
          status: 'succeeded',
          run_state: {
            status: 'succeeded',
            asset_ids: [videoOne.id],
            result_version: 'video-one-v1',
          },
        },
      },
      {
        id: 'video-2',
        type: 'video_generation',
        position: { x: 620, y: 80 },
        data: {
          label: '第二条视频',
          prompt: '第二条视频提示词',
          params: { ratio: '9:16', duration: 5, resolution: '720p' },
          status: 'succeeded',
          run_state: {
            status: 'succeeded',
            asset_ids: [videoTwo.id],
            result_version: 'video-two-v1',
          },
        },
      },
    ],
    edges: [{ id: 'edge-video-1-2', source: 'video-1', target: 'video-2' }],
  })

  await page.goto(`/projects/${projectId}/canvas`)
  const firstNode = page.locator('[data-canvas-node-id="video-1"]')
  const secondNode = page.locator('[data-canvas-node-id="video-2"]')
  const firstVideo = firstNode.locator('.sf-node-preview video')
  await expect(firstNode).toBeVisible()
  await expect(secondNode).toBeVisible()
  await expect(page.locator('[data-edge-id="edge-video-1-2"] .beef-canvas-edge-label')).toHaveText('尾帧接续')
  await expect(firstVideo).toHaveAttribute('src', /e2e-workspace-result\.mp4$/)

  const viewport = page.locator('.beef-canvas-world')
  const viewportBefore = await viewport.evaluate((element) => element.style.transform)
  const firstBoxBefore = await firstNode.boundingBox()
  const firstSourceBefore = await firstVideo.getAttribute('src')

  await secondNode.locator('.sf-node-preview').click({ position: { x: 40, y: 40 } })
  await expect(secondNode.getByLabel('视频提示词')).toContainText('第二条视频提示词')

  await expect
    .poll(() => viewport.evaluate((element) => element.style.transform))
    .toBe(viewportBefore)
  const firstBoxAfter = await firstNode.boundingBox()
  expect(firstBoxAfter?.x).toBeCloseTo(firstBoxBefore?.x || 0, 0)
  expect(firstBoxAfter?.y).toBeCloseTo(firstBoxBefore?.y || 0, 0)
  await expect(firstVideo).toHaveAttribute('src', firstSourceBefore || '')

  const secondBoxBeforeDrag = await secondNode.boundingBox()
  const secondVideoBox = await secondNode.locator('.sf-node-preview video').boundingBox()
  expect(secondBoxBeforeDrag).not.toBeNull()
  expect(secondVideoBox).not.toBeNull()
  await page.mouse.move(
    (secondVideoBox?.x || 0) + (secondVideoBox?.width || 0) / 2,
    (secondVideoBox?.y || 0) + (secondVideoBox?.height || 0) / 2,
  )
  await page.mouse.down()
  await page.mouse.move(
    (secondVideoBox?.x || 0) + (secondVideoBox?.width || 0) / 2 + 56,
    (secondVideoBox?.y || 0) + (secondVideoBox?.height || 0) / 2 + 32,
    { steps: 10 },
  )
  await page.mouse.up()
  await expect
    .poll(async () => (await secondNode.boundingBox())?.x || 0)
    .toBeGreaterThan((secondBoxBeforeDrag?.x || 0) + 24)
  const firstBoxAfterDrag = await firstNode.boundingBox()
  expect(firstBoxAfterDrag?.x).toBeCloseTo(firstBoxBefore?.x || 0, 0)
  expect(firstBoxAfterDrag?.y).toBeCloseTo(firstBoxBefore?.y || 0, 0)
})

test('new project opens a blank canvas with quick node actions', async ({ page }) => {
  const pageErrors: string[] = []
  page.on('pageerror', (error) => pageErrors.push(error.message))
  await enterDemoWorkspace(page)

  await expect(page.getByRole('heading', { name: '项目' })).toBeVisible()
  await page.getByRole('button', { name: '新建空白画布' }).click()

  await expect(page).toHaveURL(/\/projects\/.+\/canvas/)
  const quickActions = page.getByLabel('新建画布快捷入口')
  await expect(quickActions).toBeVisible()
  await expect(quickActions.getByText(/双击空白处创建节点/)).toBeVisible()
  await expect(quickActions.getByRole('button')).toHaveCount(7)
  for (const name of ['搭建视频工作流', '导入文件', '图片生成', '视频生成', '音频生成', '剧本生成', '剧本工坊']) {
    await expect(quickActions.getByRole('button', { name })).toBeVisible()
  }

  const flowNodes = page.locator('.beef-canvas-node')
  await expect(flowNodes).toHaveCount(0)
  const firstSave = waitForCanvasSave(
    page,
    (payload) => payload.nodes.filter((node) => node.type === 'image_generation').length === 1,
  )
  await quickActions.getByRole('button', { name: '图片生成' }).click()
  await expect(flowNodes).toHaveCount(1)
  await expect(page.locator('.sf-node-image_generation')).toBeVisible()
  await expect(page.locator('.sf-canvas-empty')).toHaveCount(0)

  await firstSave
  await expect(page.locator('.sf-canvas-save')).toHaveText('已保存')
  await page.reload()
  await expect(page.locator('.beef-canvas-node')).toHaveCount(1)
  await expect(page.locator('.sf-node-image_generation')).toBeVisible()
  expect(pageErrors).toEqual([])
})

test('inline canvas editing, workspace switch and narrow layout', async ({ page }) => {
  const pageErrors: string[] = []
  page.on('pageerror', (error) => pageErrors.push(error.message))
  await enterDemoWorkspace(page)

  await expect(page.getByRole('heading', { name: '项目' })).toBeVisible()
  await page.getByRole('button', { name: '新建空白画布' }).click()

  await expect(page).toHaveURL(/\/projects\/.+\/canvas/)
  const projectId = page.url().match(/\/projects\/([^/]+)\/canvas/)?.[1] || ''
  expect(projectId).not.toBe('')
  await expect(page.getByRole('button', { name: '添加节点' }).first()).toBeVisible()

  const stage = page.locator('.sf-graph-stage')
  await buildVideoWorkflow(page)
  const flowNodes = page.locator('.beef-canvas-node')
  const flowEdges = page.locator('.beef-canvas-edge-group')
  const dock = page.locator('.sf-generation-dock')

  await expect(flowNodes).toHaveCount(4)
  await expect(flowEdges).toHaveCount(3)
  const handleAlignment = await flowNodes.evaluateAll((nodes) =>
    nodes.flatMap((node) => {
      const card = node.querySelector('.sf-node-card')
      if (!card) return []
      const cardBox = card.getBoundingClientRect()
      const cardCenter = cardBox.top + cardBox.height / 2
      return [...node.querySelectorAll('.beef-node-port')].map((handle) => {
        const handleBox = handle.getBoundingClientRect()
        const marker = handle.querySelector('i')!
        const markerStyle = getComputedStyle(marker)
        return {
          node: node.getAttribute('data-node-id') || '',
          offset:
            handleBox.top +
            handleBox.height / 2 -
            cardCenter,
          markerContent: getComputedStyle(marker, '::after').content,
          markerWidth: markerStyle.width,
          markerHeight: markerStyle.height,
          markerAlign: getComputedStyle(marker, '::after').placeItems,
        }
      })
    }),
  )
  expect(handleAlignment.length).toBe(6)
  for (const handle of handleAlignment) {
    expect(Math.abs(handle.offset), `${handle.node} handle is not vertically centered`).toBeLessThan(2)
    expect(handle.markerContent).toContain('+')
    expect(handle.markerWidth).toBe('20px')
    expect(handle.markerHeight).toBe('20px')
    expect(handle.markerAlign).toBe('center')
  }
  await expect(page.locator('.sf-inspector')).toHaveCount(0)
  await expect(flowNodes.locator('.sf-node-prompt')).toBeVisible()
  await expect(flowNodes.locator('.sf-node-image_generation')).toBeVisible()
  await expect(flowNodes.locator('.sf-node-video_generation')).toBeVisible()
  await expect(dock).toHaveCount(0)

  await expect(page.locator('.sf-side')).toHaveCount(0)

  const stageBox = await stage.boundingBox()
  const outputBox = await flowNodes.filter({ hasText: '成片输出' }).boundingBox()
  expect(stageBox).not.toBeNull()
  expect(outputBox).not.toBeNull()
  expect(outputBox?.x || 0).toBeGreaterThanOrEqual(stageBox?.x || 0)
  expect((outputBox?.x || 0) + (outputBox?.width || 0)).toBeLessThanOrEqual(
    (stageBox?.x || 0) + (stageBox?.width || 0),
  )

  const viewport = page.locator('.beef-canvas-world')
  const viewportBefore = await viewport.evaluate((element) => (element as HTMLElement).style.transform)
  const panStartX = (stageBox?.x || 0) + (stageBox?.width || 0) - 80
  const panStartY = (stageBox?.y || 0) + 80
  await page.keyboard.down('Space')
  await page.mouse.move(panStartX, panStartY)
  await page.mouse.down()
  await page.mouse.move(panStartX + 64, panStartY + 36, { steps: 8 })
  await page.mouse.up()
  await page.keyboard.up('Space')
  await expect
    .poll(() => viewport.evaluate((element) => (element as HTMLElement).style.transform))
    .not.toBe(viewportBefore)
  await page.keyboard.press('f')
  await page.waitForTimeout(320)

  const imageNode = flowNodes.filter({ has: page.locator('.sf-node-image_generation') })
  const imageNodeBefore = await imageNode.boundingBox()
  const imageBodyBefore = await imageNode.locator('.sf-node-placeholder').boundingBox()
  expect(imageNodeBefore).not.toBeNull()
  expect(imageBodyBefore).not.toBeNull()
  const imageComposer = imageNode.locator('.sf-node-composer')
  await page.mouse.move(
    (imageBodyBefore?.x || 0) + (imageBodyBefore?.width || 0) / 2,
    (imageBodyBefore?.y || 0) + (imageBodyBefore?.height || 0) / 2,
  )
  await page.mouse.down()
  await page.mouse.move(
    (imageBodyBefore?.x || 0) + (imageBodyBefore?.width || 0) / 2 + 24,
    (imageBodyBefore?.y || 0) + (imageBodyBefore?.height || 0) / 2 + 15,
  )
  await expect(imageComposer).not.toBeVisible()
  await page.mouse.move(
    (imageBodyBefore?.x || 0) + (imageBodyBefore?.width || 0) / 2 + 48,
    (imageBodyBefore?.y || 0) + (imageBodyBefore?.height || 0) / 2 + 30,
    { steps: 8 },
  )
  await page.mouse.up()
  await expect(imageComposer).toBeVisible()
  expect(
    await imageComposer.evaluate((element) => {
      const parent = element.parentElement
      return (
        parent?.classList.contains('sf-node-card') &&
        getComputedStyle(element).position === 'absolute' &&
        element.getBoundingClientRect().width > (parent?.getBoundingClientRect().width || 0)
      )
    }),
  ).toBe(true)
  await expect
    .poll(async () => (await imageNode.boundingBox())?.x || 0)
    .toBeGreaterThan((imageNodeBefore?.x || 0) + 20)

  const promptNode = flowNodes.filter({ has: page.locator('.sf-node-prompt') })
  const promptBoxBefore = await promptNode.boundingBox()
  expect(promptBoxBefore).not.toBeNull()
  await page.mouse.move((promptBoxBefore?.x || 0) + 70, (promptBoxBefore?.y || 0) + 20)
  await page.mouse.down()
  await page.mouse.move(
    (promptBoxBefore?.x || 0) + 130,
    (promptBoxBefore?.y || 0) + 44,
    { steps: 8 },
  )
  await page.mouse.up()
  await expect
    .poll(async () => (await promptNode.boundingBox())?.x || 0)
    .toBeGreaterThan((promptBoxBefore?.x || 0) + 35)

  const undoButton = page.getByRole('button', { name: '撤销' })
  const redoButton = page.getByRole('button', { name: '重做' })
  await expect(undoButton).toBeEnabled()
  await undoButton.click()
  await expect
    .poll(async () => (await promptNode.boundingBox())?.x || 0)
    .toBeLessThan((promptBoxBefore?.x || 0) + 8)
  await expect(redoButton).toBeEnabled()
  await redoButton.click()
  await expect
    .poll(async () => (await promptNode.boundingBox())?.x || 0)
    .toBeGreaterThan((promptBoxBefore?.x || 0) + 35)

  await promptNode.getByRole('button', { name: '自己编写内容' }).click()
  const prompt = page.getByLabel('提示词内容')
  await expect(prompt).toBeVisible()
  await expect(page.locator('.sf-inspector')).toHaveCount(0)
  const stageWhileEditingBox = await stage.boundingBox()
  expect(Math.abs((stageWhileEditingBox?.width || 0) - (stageBox?.width || 0))).toBeLessThan(2)

  const rawPrompt = '雨夜老街，女孩撑伞回头，电影感侧逆光'
  const promptSave = waitForCanvasSave(page, (payload) =>
    payload.nodes.some((node) => node.data?.prompt === rawPrompt),
  )
  await prompt.fill(rawPrompt)
  await promptSave
  await page.getByRole('button', { name: 'AI 优化' }).click()

  const candidate = page.getByLabel('优化后的提示词')
  await expect(candidate).toBeVisible()
  await expect(candidate).not.toHaveValue(rawPrompt)
  const firstCandidate = await candidate.inputValue()
  expect(firstCandidate.split('电影感构图').length - 1).toBeLessThanOrEqual(1)

  await page.getByRole('button', { name: '取消', exact: true }).click()
  await page.getByRole('button', { name: 'AI 优化' }).click()
  await expect(candidate).not.toHaveValue(rawPrompt)
  const secondCandidate = await candidate.inputValue()
  expect(secondCandidate.trim().length).toBeGreaterThan(rawPrompt.length)
  const adoptSave = waitForCanvasSave(page, (payload) =>
    payload.nodes.some(
      (node) =>
        node.data?.prompt === secondCandidate && node.data?.source_prompt === rawPrompt,
    ),
  )
  await page.getByRole('button', { name: '采用', exact: true }).click()
  await adoptSave
  await expect(prompt).toHaveValue(secondCandidate)
  await expect(page.getByRole('button', { name: '恢复原文' })).toBeVisible()

  const restoreSave = waitForCanvasSave(page, (payload) =>
    payload.nodes.some((node) => node.data?.prompt === rawPrompt),
  )
  await page.getByRole('button', { name: '恢复原文' }).click()
  await restoreSave
  await expect(prompt).toHaveValue(rawPrompt)
  await page.getByRole('button', { name: 'AI 优化' }).click()
  await expect(candidate).not.toHaveValue(rawPrompt)
  const finalCandidate = await candidate.inputValue()
  const finalAdoptSave = waitForCanvasSave(page, (payload) =>
    payload.nodes.some(
      (node) =>
        node.data?.prompt === finalCandidate && node.data?.source_prompt === rawPrompt,
    ),
  )
  await page.getByRole('button', { name: '采用', exact: true }).click()
  await finalAdoptSave

  await page.screenshot({ path: 'test-results/canvas-inline-edit-1536x1024.png', fullPage: true })
  await page.reload()
  await expect(flowNodes).toHaveCount(4)
  await promptNode.click()
  await expect(prompt).toHaveValue(finalCandidate)

  let cleanSwitchWrites = 0
  const countCanvasWrite = (request: { method(): string; url(): string }) => {
    const url = new URL(request.url())
    if (request.method() === 'PUT' && /\/api\/v1\/projects\/[^/]+\/canvas$/.test(url.pathname)) {
      cleanSwitchWrites += 1
    }
  }
  page.on('request', countCanvasWrite)
  const switchStartedAt = Date.now()
  await page.getByRole('button', { name: '剧本工作台', exact: true }).click()
  await expect(page).toHaveURL(/\/comic\/.+/)
  expect(Date.now() - switchStartedAt).toBeLessThan(3_000)
  await expect(page.getByRole('button', { name: '回到画布', exact: true })).toBeVisible()
  await expect(page.locator('.sh-ws-step.on')).toHaveCount(1)
  await expect(page.locator('.sh-ws-step.on')).toContainText('故事设定')
  await expect(page.locator('.sh-ws-step')).toHaveCount(3)
  await expect(page.getByText('这个项目还没有剧本')).toBeVisible()
  page.off('request', countCanvasWrite)
  expect(cleanSwitchWrites).toBe(0)
  await page.getByRole('button', { name: '回到画布', exact: true }).click()
  await expect(page).toHaveURL(/\/projects\/.+\/canvas/)
  await expect(flowNodes).toHaveCount(4)

  const refreshedStageBox = await stage.boundingBox()
  await stage.dblclick({
    position: {
      x: Math.floor((refreshedStageBox?.width || 600) - 80),
      y: 60,
    },
  })
  await expect(page.locator('.sf-canvas-add-menu')).toBeVisible()
  const addedProjectAsset = page.waitForResponse((response) => {
    const url = new URL(response.url())
    return (
      response.request().method() === 'POST' &&
      url.pathname.endsWith(`/api/v1/projects/${projectId}/assets`) &&
      response.ok()
    )
  })
  const addMenu = page.getByRole('dialog', { name: '添加节点' })
  await addMenu.getByRole('option', { name: '功能节点' }).click()
  await addMenu.getByRole('option', { name: /项目素材/ }).click()
  await expect(flowNodes).toHaveCount(5)
  await expect(page.locator('.sf-inspector')).toHaveCount(0)
  await addedProjectAsset
  await expect(page.getByText('新素材 1', { exact: true }).first()).toBeVisible()

  await stage.click({ position: { x: 760, y: 80 } })
  await promptNode.locator('.sf-node-card').click({ button: 'right' })
  await page.keyboard.press('Control+d')
  await expect(flowNodes).toHaveCount(6)
  await expect(flowNodes.filter({ has: page.locator('.sf-node-prompt') }).filter({ hasText: '镜头 01 · 画面 副本' })).toHaveClass(/is-selected/)
  await page.keyboard.press('Delete')
  const deleteDialog = page.locator('.sf-ask')
  await expect(deleteDialog).toBeVisible()
  await deleteDialog.getByRole('button', { name: '删除' }).click()
  await expect(flowNodes).toHaveCount(5)

  await page.keyboard.press('Escape')
  const zoomValue = page.locator('.sf-canvas-zoom-value')
  const initialZoom = await zoomValue.innerText()
  await zoomValue.click()
  await page.getByRole('button', { name: initialZoom === '75%' ? '100%' : '75%', exact: true }).click()
  await expect(zoomValue).not.toHaveText(initialZoom)
  await page.getByRole('button', { name: '画布概览' }).click()
  await expect(page.locator('.beef-canvas-minimap')).toBeVisible()
  await page.getByRole('button', { name: '画布概览' }).click()
  await expect(page.locator('.beef-canvas-minimap')).not.toBeVisible()
  await page.keyboard.press('f')

  const assetNode = flowNodes.filter({ has: page.locator('.sf-node-project_asset') })
  const outputNode = flowNodes.filter({ has: page.locator('.sf-node-output') })
  const assetId = await assetNode.getAttribute('data-node-id')
  const imageId = await imageNode.getAttribute('data-node-id')
  const dragAsset = async (target: typeof imageNode) => {
    await assetNode.locator('.beef-node-port-zone-output').hover()
    await assetNode.locator('.beef-node-port-output').dragTo(target.locator('.sf-node-card'))
  }
  await expect(flowEdges).toHaveCount(3)
  await dragAsset(outputNode)
  await expect(flowEdges).toHaveCount(3)
  await expect(page.getByText('不能直接连接到')).toBeVisible()

  const hasAssetImageEdge = (payload: CanvasSavePayload) =>
    payload.edges.some((edge) => edge.source === assetId && edge.target === imageId)
  const connectSave = waitForCanvasSave(page, hasAssetImageEdge)
  await dragAsset(imageNode)
  await expect(flowEdges).toHaveCount(4)
  await connectSave

  const edgeDeleteSave = waitForCanvasSave(
    page,
    (payload) => payload.edges.length === 3 && !hasAssetImageEdge(payload),
  )
  const edgeClickPoint = await page.locator('.beef-canvas-edge-path').last().evaluate((path) => {
    const svgPath = path as SVGPathElement
    const matrix = svgPath.getScreenCTM()
    if (!matrix) return null
    const edgeId = svgPath.closest('.beef-canvas-edge-group')?.getAttribute('data-edge-id')
    const length = svgPath.getTotalLength()
    for (let index = 1; index < 32; index += 1) {
      const point = svgPath.getPointAtLength((length * index) / 32)
      const screenPoint = new DOMPoint(point.x, point.y).matrixTransform(matrix)
      const hit = document.elementFromPoint(screenPoint.x, screenPoint.y)
      if (hit?.closest('.beef-canvas-edge-group')?.getAttribute('data-edge-id') === edgeId) {
        return { x: screenPoint.x, y: screenPoint.y }
      }
    }
    return null
  })
  expect(edgeClickPoint).not.toBeNull()
  await page.mouse.click(edgeClickPoint!.x, edgeClickPoint!.y)
  await expect(page.locator('.beef-canvas-edge-group.is-selected')).toHaveCount(1)
  await page.keyboard.press('Delete')
  await expect(flowEdges).toHaveCount(3)
  await edgeDeleteSave

  await imageNode.click()
  await expect(page.getByLabel('图像提示词')).toBeVisible()
  const imageNodeWidth = await imageNode.evaluate((element) =>
    Number.parseFloat(window.getComputedStyle(element).width),
  )
  expect(Math.round(imageNodeWidth)).toBe(300)
  const centeredImageBox = await imageNode.locator('.sf-node-card').boundingBox()
  const centeredMediaBox = await imageNode.locator('.sf-node-placeholder').boundingBox()
  const targetHandleBox = await imageNode.locator('.beef-node-port-input').boundingBox()
  const sourceHandleBox = await imageNode.locator('.beef-node-port-output').boundingBox()
  expect(centeredImageBox).not.toBeNull()
  expect(centeredMediaBox).not.toBeNull()
  expect(targetHandleBox).not.toBeNull()
  expect(sourceHandleBox).not.toBeNull()
  const centeredMediaY = (centeredMediaBox?.y || 0) + (centeredMediaBox?.height || 0) / 2
  expect(Math.abs((targetHandleBox?.y || 0) + (targetHandleBox?.height || 0) / 2 - centeredMediaY)).toBeLessThan(2)
  expect(Math.abs((sourceHandleBox?.y || 0) + (sourceHandleBox?.height || 0) / 2 - centeredMediaY)).toBeLessThan(2)
  expect((targetHandleBox?.x || 0) + (targetHandleBox?.width || 0)).toBeLessThanOrEqual(
    centeredImageBox?.x || 0,
  )
  expect(sourceHandleBox?.x || 0).toBeGreaterThanOrEqual(
    (centeredImageBox?.x || 0) + (centeredImageBox?.width || 0),
  )
  const imageMediaRatio = await imageNode
    .locator('.sf-node-preview, .sf-node-placeholder')
    .first()
    .evaluate((element) => {
      const box = element.getBoundingClientRect()
      return box.width / box.height
    })
  expect(imageMediaRatio).toBeCloseTo(9 / 16, 2)
  await page.screenshot({
    path: 'test-results/canvas-image-settings-1536x1024.png',
    fullPage: true,
  })

  await imageNode.getByRole('button', { name: '放大提示词编辑' }).click()
  await imageNode.getByRole('button', { name: '完整编辑' }).click()
  const expandedEditor = page.getByRole('dialog', { name: '镜头 01 · 首帧编辑器' })
  await expect(expandedEditor).toBeVisible()
  const expandedPrompt = expandedEditor.getByLabel('图像提示词')
  await expect(expandedPrompt).toBeVisible()
  const expandedOptimize = expandedEditor.getByRole('button', { name: /AI 优化/ })
  await expect(expandedOptimize).toBeVisible()
  const expandedFooter = expandedEditor.locator('.sf-node-expand-foot')
  const expandedSize = expandedFooter.getByRole('button', { name: /画面比例/ })
  const finishEdit = expandedFooter.getByRole('button', { name: '完成编辑' })
  await finishEdit.click({ trial: true })
  const expandFootBox = (await expandedFooter.boundingBox())!
  const expandSizeBox = (await expandedSize.boundingBox())!
  const expandDoneBox = (await finishEdit.boundingBox())!
  const expandOptimizeBox = (await expandedOptimize.boundingBox())!
  expect(expandSizeBox.x + expandSizeBox.width).toBeLessThanOrEqual(expandDoneBox.x + 1)
  expect(expandDoneBox.x + expandDoneBox.width).toBeLessThanOrEqual(expandFootBox.x + expandFootBox.width + 1)
  expect(expandOptimizeBox.y + expandOptimizeBox.height).toBeLessThanOrEqual(expandFootBox.y)
  const expandedPromptValue = '放大编辑器修改画面，保持同一构图，电影感侧逆光'
  await expandedPrompt.fill(expandedPromptValue)
  await expandedOptimize.click()
  const expandedCandidate = expandedEditor.getByLabel('优化后的提示词')
  await expect(expandedCandidate).toBeVisible()
  await expect(expandedCandidate).not.toHaveValue('')
  await expandedEditor.getByRole('button', { name: '取消', exact: true }).click()
  await page.waitForTimeout(250)
  await page.screenshot({
    path: 'test-results/canvas-expanded-editor-1536x1024.png',
    fullPage: true,
  })
  await finishEdit.click()
  await expect(expandedEditor).not.toBeVisible()
  await expect(imageNode.getByLabel('图像提示词')).toHaveText(expandedPromptValue)

  await page.reload()
  await expect(flowNodes).toHaveCount(5)

  await expect(dock).toHaveCount(0)
  await page.screenshot({ path: 'test-results/canvas-1536x1024.png', fullPage: true })

  await page.keyboard.press('Escape')
  await page.setViewportSize({ width: 390, height: 844 })
  const workbench = page.locator('.sf-workbench')
  const mobileStage = page.locator('.sf-graph-stage')
  await expect(page.locator('.sh-header')).toBeVisible()
  await expect(workbench).toBeVisible()
  await expect(mobileStage).toBeVisible()
  await expect(dock).toHaveCount(0)
  await expect(page.locator('.sf-inspector')).toHaveCount(0)
  await expect(page.getByRole('button', { name: '添加节点' }).first()).toBeVisible()

  const workbenchBox = await workbench.boundingBox()
  const mobileStageBox = await mobileStage.boundingBox()
  const mobileTitleBox = await page.locator('.sh-header').boundingBox()
  const mobileActionsBox = await page.getByRole('button', { name: '添加节点', exact: true }).boundingBox()
  expect(workbenchBox?.height || 0).toBeGreaterThan(500)
  expect(mobileStageBox?.height || 0).toBeGreaterThan(300)
  expect((mobileTitleBox?.y || 0) + (mobileTitleBox?.height || 0)).toBeLessThanOrEqual(
    mobileActionsBox?.y || 0,
  )
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
  ).toBe(true)
  expect(pageErrors).toEqual([])
  await page.screenshot({ path: 'test-results/canvas-390x844.png', fullPage: true })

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

test('video node previews image references and @ mention connects a project asset', async ({
  page,
}) => {
  await enterDemoWorkspace(page)
  await page.getByRole('button', { name: '新建空白画布' }).click()
  await expect(page).toHaveURL(/\/projects\/.+\/canvas/)
  await buildVideoWorkflow(page)

  const projectId = page.url().match(/\/projects\/([^/]+)\/canvas/)?.[1] || ''
  expect(projectId).not.toBe('')
  const token = await page.evaluate(() => localStorage.getItem('sf_token') || '')
  const upload = await page.request.post('/api/v1/assets/upload', {
    headers: { Authorization: `Bearer ${token}` },
    multipart: {
      project_id: projectId,
      file: {
        name: 'reference.webp',
        mimeType: 'image/webp',
        buffer: readFileSync('public/comic-styles/cinematic-realism.webp'),
      },
    },
  })
  expect(upload.ok()).toBe(true)
  const asset = (await upload.json()).asset as { id: string; title: string }

  await page.reload()
  const videoNode = page.locator('.sf-node-card.sf-node-video_generation').first()
  const flowEdges = page.locator('.beef-canvas-edge-hit')
  await page.getByRole('button', { name: '适应画布' }).click()
  await videoNode.click({ position: { x: 36, y: 36 } })
  const videoPrompt = page.getByLabel('视频提示词')
  await expect(videoPrompt).toBeVisible()
  await videoPrompt.fill('镜头缓慢推进，人物回头）@')
  const mentionMenu = page.getByRole('listbox', { name: '插入项目图片' })
  await expect(mentionMenu).toBeVisible()
  await expect(mentionMenu).toContainText(asset.title)
  const mentionBox = await mentionMenu.boundingBox()
  const promptMenuAnchorBox = await videoPrompt.boundingBox()
  expect((mentionBox?.y || 0) + (mentionBox?.height || 0)).toBeLessThanOrEqual(
    promptMenuAnchorBox?.y || 0,
  )
  await expect
    .poll(() =>
      mentionMenu.getByRole('option').first().evaluate((element) => getComputedStyle(element).color),
    )
    .toBe('rgb(225, 228, 232)')

  const referenceSave = waitForCanvasSave(page, (payload) => payload.edges.length === 4)
  await mentionMenu.getByRole('option').first().click()
  await expect(videoPrompt).not.toContainText(
    new RegExp(`@${asset.title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`),
  )
  await expect(videoPrompt).toContainText('镜头缓慢推进，人物回头）')
  await expect(page.locator('.sf-node-card')).toHaveCount(5)
  const referenceResponse = await referenceSave
  const referencePayload = referenceResponse.request().postDataJSON() as CanvasSavePayload
  expect(referencePayload.edges).toHaveLength(4)
  await expect(flowEdges).toHaveCount(4)
  const inlineReference = videoPrompt.locator('.sf-node-inline-reference')
  const referenceTray = videoNode.getByLabel('已连接参考素材')
  await expect(referenceTray).toHaveCount(1)
  await expect(referenceTray.locator('.sf-node-reference-chip')).toHaveCount(1)
  await expect(inlineReference).toHaveCount(1)
  await expect(inlineReference.locator('img')).toHaveCount(1)
  const referencePreview = referenceTray.getByRole('button', { name: /放大参考图/ })
  await expect(referencePreview.locator('img')).toBeVisible()
  await expect
    .poll(() => referencePreview.locator('img').evaluate((image: HTMLImageElement) => image.naturalWidth))
    .toBeGreaterThan(0)
  await referencePreview.click()
  const referenceLightbox = page.locator('.sf-lightbox')
  await expect(referenceLightbox).toBeVisible()
  await expect(referenceLightbox.locator('img')).toBeVisible()
  await expect
    .poll(() => referenceLightbox.locator('img').evaluate((image: HTMLImageElement) => image.naturalWidth))
    .toBeGreaterThan(0)
  await referenceLightbox.getByRole('button', { name: '关闭预览' }).click()
  await expect(referenceLightbox).not.toBeVisible()
  await expect(
    page
      .locator('.sf-node-card.sf-node-image_generation')
      .first()
      .locator('.sf-node-inline-reference'),
  ).toHaveCount(0)
  const promptBox = await videoPrompt.boundingBox()
  const referenceBox = await inlineReference.boundingBox()
  expect(referenceBox?.y || 0).toBeGreaterThanOrEqual(promptBox?.y || 0)
  expect((referenceBox?.y || 0) + (referenceBox?.height || 0)).toBeLessThanOrEqual(
    (promptBox?.y || 0) + (promptBox?.height || 0),
  )

  await videoPrompt.press('End')
  await videoPrompt.pressSequentially('，再次@')
  await expect(mentionMenu).toBeVisible()
  const duplicateReferenceSave = waitForCanvasSave(page, (payload) =>
    payload.nodes.some(
      (node) => node.data?.prompt_reference_layout?.length === 2,
    ),
  )
  await videoPrompt.press('ArrowUp')
  await videoPrompt.press('Enter')
  await duplicateReferenceSave
  await expect(inlineReference).toHaveCount(2)
  await expect(flowEdges).toHaveCount(4)
  await expect(referenceTray.locator('.sf-node-reference-chip')).toHaveCount(1)

  await page.reload()
  await expect(videoNode).toBeVisible()
  await page.getByRole('button', { name: '适应画布' }).click()
  const newRefNode = page.locator('[data-canvas-node-id^="asset-"]').first()
  await expect(newRefNode).toBeVisible()
  await expect.poll(async () => {
    const ref = (await newRefNode.boundingBox())!
    const shot = (await videoNode.boundingBox())!
    return ref.x + ref.width < shot.x || shot.x + shot.width < ref.x
      || ref.y + ref.height < shot.y || shot.y + shot.height < ref.y
  }).toBe(true)
  await videoNode.click({ position: { x: 60, y: 45 } })
  await expect(videoPrompt).toBeVisible()
  await expect(inlineReference).toHaveCount(2)

  await videoNode.getByRole('button', { name: '放大提示词编辑' }).click()
  await videoNode.getByRole('button', { name: '完整编辑' }).click()
  const expandedEditor = page.getByRole('dialog', { name: '镜头 01 · 视频编辑器' })
  await expect(expandedEditor).toBeVisible()
  await expect(
    expandedEditor.locator('.sf-node-expand-prompt-shell .sf-node-inline-reference'),
  ).toHaveCount(2)
  await expect(expandedEditor.getByLabel('视频提示词')).toContainText(
    '镜头缓慢推进，人物回头）',
  )
  await expandedEditor.getByRole('button', { name: '完成' }).click()
  await expect(expandedEditor).not.toBeVisible()
  await page.screenshot({
    path: 'test-results/canvas-image-reference-1536x1024.png',
    fullPage: true,
  })

  const removeDuplicateSave = waitForCanvasSave(
    page,
    (payload) =>
      payload.edges.length === 4 &&
      payload.nodes.some(
        (node) => node.data?.prompt_reference_layout?.length === 1,
      ),
  )
  await videoNode.getByRole('button', { name: /删除引用/ }).first().click()
  await removeDuplicateSave
  await expect(flowEdges).toHaveCount(4)
  await expect(inlineReference).toHaveCount(1)
  await expect(referenceTray.locator('.sf-node-reference-chip')).toHaveCount(1)

  const removeInlineSave = waitForCanvasSave(
    page,
    (payload) =>
      payload.edges.length === 4 &&
      payload.nodes.some(
        (node) => node.data?.prompt_reference_layout?.length === 0,
      ),
  )
  await videoPrompt.focus()
  await videoPrompt.press('End')
  await videoPrompt.press('Backspace')
  await removeInlineSave
  await expect(flowEdges).toHaveCount(4)
  await expect(videoNode.locator('.sf-node-inline-reference')).toHaveCount(0)
  await expect(referenceTray.locator('.sf-node-reference-chip')).toHaveCount(1)
  await expect(videoPrompt).toContainText('镜头缓慢推进，人物回头），再次')

  const removeReferenceSave = waitForCanvasSave(
    page,
    (payload) => payload.edges.length === 3,
  )
  await referenceTray.locator('.sf-node-reference-chip').hover()
  await referenceTray
    .getByRole('button', { name: /移除引用素材/ })
    .click()
  await removeReferenceSave
  await expect(flowEdges).toHaveCount(3)
  await expect(videoNode.locator('.sf-node-inline-reference')).toHaveCount(0)
  await expect(referenceTray).toHaveCount(0)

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

test('workbench asset tokens render as inline images without exposing ids', async ({
  page,
}) => {
  await enterDemoWorkspace(page)
  const projectId = 'e2e-inline-asset-token'
  const projectAssetId = 'c7b216aa-2e95-46cb-b703-1bb940924093'
  const generatedAssetId = 'generated-linmo'
  const asset: MockCanvasAsset = {
    id: generatedAssetId,
    type: 'image',
    title: '林默',
    url: '/comic-styles/cinematic-realism.webp',
    thumbnail_url: '/comic-styles/cinematic-realism.webp',
    source_params: {},
    library_visible: false,
  }
  await mockCanvasProject(page, {
    id: projectId,
    assets: [asset],
    projectAssets: [
      {
        id: projectAssetId,
        name: '林默',
        asset_id: generatedAssetId,
      },
    ],
    nodes: [
      {
        id: 'video-token',
        type: 'video_generation',
        position: { x: 360, y: 260 },
        data: {
          label: '林默登场',
          prompt: `由林默[creative-asset:${projectAssetId}]登场，镜头缓慢推进。`,
          source_prompt: `由林默[creative-asset:${projectAssetId}]登场，镜头缓慢推进。`,
          params: { ratio: '9:16', resolution: '720p', duration: 4 },
        },
      },
    ],
  })

  await page.goto(`/projects/${projectId}/canvas`)
  const videoNode = page.locator('.sf-node-card.sf-node-video_generation').first()
  await expect(videoNode).toBeVisible()
  await videoNode.click({ position: { x: 36, y: 36 } })
  const prompt = page.getByLabel('视频提示词')
  await expect(prompt).toBeVisible()
  const promptText = await prompt.evaluate((element) => {
    const clone = element.cloneNode(true) as HTMLElement
    clone.querySelectorAll('[data-prompt-reference="true"], [data-prompt-caret]').forEach((item) => item.remove())
    return clone.textContent
  })
  expect(promptText).toBe('由登场，镜头缓慢推进。')
  await expect(prompt).not.toContainText('creative-asset')
  await expect(prompt).not.toContainText(projectAssetId)
  const inlineReference = prompt.locator('.sf-node-inline-reference')
  await expect(inlineReference.locator('img')).toHaveCount(1)
  await expect
    .poll(() => inlineReference.locator('img').evaluate((image: HTMLImageElement) => image.naturalWidth))
    .toBeGreaterThan(0)
})

test('@ mention supports keyboard selection and keeps typing after the reference', async ({
  page,
}) => {
  await enterDemoWorkspace(page)
  await page.getByRole('button', { name: '新建空白画布' }).click()
  await expect(page).toHaveURL(/\/projects\/.+\/canvas/)
  await buildVideoWorkflow(page)

  const projectId = page.url().match(/\/projects\/([^/]+)\/canvas/)?.[1] || ''
  expect(projectId).not.toBe('')
  const token = await page.evaluate(() => localStorage.getItem('sf_token') || '')
  const headers = { Authorization: `Bearer ${token}` }
  const query = `mention-${Date.now()}`
  const uploadAsset = async (suffix: string) => {
    const upload = await page.request.post('/api/v1/assets/upload', {
      headers,
      multipart: {
        project_id: projectId,
        file: {
          name: `${query}-${suffix}.webp`,
          mimeType: 'image/webp',
          buffer: readFileSync('public/comic-styles/cinematic-realism.webp'),
        },
      },
    })
    expect(upload.ok()).toBe(true)
    return (await upload.json()).asset as { id: string; title: string }
  }
  const firstAsset = await uploadAsset('a')
  const secondAsset = await uploadAsset('b')

  await page.reload()
  const videoNode = page.locator('.sf-node-card.sf-node-video_generation').first()
  await page.getByRole('button', { name: '适应画布' }).click()
  await videoNode.click({ position: { x: 36, y: 36 } })
  const videoPrompt = page.getByLabel('视频提示词')
  await expect(videoPrompt).toBeVisible()
  await videoPrompt.fill(`前文@${query}`)

  const mentionMenu = page.getByRole('listbox', { name: '插入项目图片' })
  const options = mentionMenu.getByRole('option')
  await expect(mentionMenu).toBeVisible()
  await expect(options).toHaveCount(2)
  await expect(options).toContainText([firstAsset.title, secondAsset.title])
  await expect(options.first()).toHaveAttribute('aria-selected', 'true')

  await videoPrompt.press('ArrowDown')
  await expect(options.nth(1)).toHaveAttribute('aria-selected', 'true')
  await videoPrompt.press('ArrowUp')
  await expect(options.first()).toHaveAttribute('aria-selected', 'true')
  await videoPrompt.press('ArrowDown')

  const referenceSave = waitForCanvasSave(
    page,
    (payload) =>
      payload.edges.length === 4 &&
      payload.nodes.some(
        (node) => node.data?.prompt_reference_layout?.length === 1,
      ),
  )
  await videoPrompt.press('Enter')
  await referenceSave
  await expect(videoPrompt.locator('.sf-node-inline-reference')).toHaveCount(1)
  await expect(videoPrompt).toBeFocused()
  await videoPrompt.pressSequentially('，选中后继续输入')
  await expect
    .poll(() =>
      videoPrompt.evaluate((element) => {
        const parts: string[] = []
        const visit = (node: Node) => {
          if (node.nodeType === Node.TEXT_NODE) {
            parts.push(node.textContent || '')
            return
          }
          if (!(node instanceof HTMLElement)) return
          if (node.dataset.promptReference === 'true') {
            parts.push('[引用图]')
            return
          }
          Array.from(node.childNodes).forEach(visit)
        }
        visit(element)
        return parts.join('').replace(/\u200b/g, '')
      }),
    )
    .toBe('前文[引用图]，选中后继续输入')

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

test('inserting different assets keeps every later reference and text aligned', async ({
  page,
}) => {
  await enterDemoWorkspace(page)
  const projectId = 'e2e-multiple-inline-references'
  const firstAsset: MockCanvasAsset = {
    id: 'multiple-reference-first',
    type: 'image',
    title: '第一个参考资产',
    url: '/comic-styles/cinematic-realism.webp?reference=first',
    thumbnail_url: '/comic-styles/cinematic-realism.webp?reference=first',
    library_visible: false,
  }
  const secondAsset: MockCanvasAsset = {
    id: 'multiple-reference-second',
    type: 'image',
    title: '第二个参考资产',
    url: '/comic-styles/cinematic-realism.webp?reference=second',
    thumbnail_url: '/comic-styles/cinematic-realism.webp?reference=second',
    library_visible: false,
  }
  await mockCanvasProject(page, {
    id: projectId,
    assets: [firstAsset, secondAsset],
    nodes: [
      {
        id: 'video-multiple-references',
        type: 'video_generation',
        position: { x: 260, y: 180 },
        data: {
          label: '多个资产位置验收',
          prompt: '前文后文',
          source_prompt: '前文后文',
          params: { duration: 5, ratio: '16:9', resolution: '720p' },
        },
      },
    ],
  })

  await page.goto(`/projects/${projectId}/canvas`)
  const videoNode = page.locator('.sf-node-card.sf-node-video_generation').first()
  await page.getByRole('button', { name: '适应画布' }).click()
  await videoNode.click({ position: { x: 36, y: 36 } })

  const prompt = page.getByLabel('视频提示词')
  await expect(prompt).toBeVisible()
  await prompt.fill('前文后文')
  await prompt.press('Control+Home')
  await prompt.press('ArrowRight')
  await prompt.press('ArrowRight')

  const mentionMenu = page.getByRole('listbox', { name: '插入项目图片' })
  await prompt.pressSequentially('@')
  await expect(mentionMenu).toBeVisible()
  await mentionMenu
    .getByRole('option', { name: new RegExp(firstAsset.title) })
    .click()
  await expect(prompt.locator('.sf-node-inline-reference')).toHaveCount(1)

  await prompt.pressSequentially('中间@')
  await expect(mentionMenu).toBeVisible()
  await mentionMenu
    .getByRole('option', { name: new RegExp(secondAsset.title) })
    .click()
  await prompt.pressSequentially('，再续写')

  const expectedText = '前文中间，再续写后文'
  const savedAfterInsert = waitForCanvasSave(page, (payload) => {
    const node = payload.nodes.find(
      (item) => item.id === 'video-multiple-references',
    )
    const layout = node?.data?.prompt_reference_layout
    return (
      node?.data?.prompt === expectedText &&
      layout?.length === 2 &&
      layout[0]?.assetId === firstAsset.id &&
      layout[0]?.offset === 2 &&
      layout[1]?.assetId === secondAsset.id &&
      layout[1]?.offset === 4
    )
  })
  await savedAfterInsert

  await expect
    .poll(() =>
      prompt.evaluate((element) => {
        const parts: string[] = []
        const visit = (node: Node) => {
          if (node.nodeType === Node.TEXT_NODE) {
            parts.push(node.textContent || '')
            return
          }
          if (!(node instanceof HTMLElement)) return
          if (node.dataset.promptReference === 'true') {
            const assetId = node.dataset.assetId
            parts.push(assetId === 'multiple-reference-first' ? '[一]' : '[二]')
            return
          }
          Array.from(node.childNodes).forEach(visit)
        }
        visit(element)
        return parts.join('').replace(/\u200b/g, '')
      }),
    )
    .toBe('前文[一]中间[二]，再续写后文')

  await prompt.press('Control+Home')
  await prompt.pressSequentially('开头')
  const shiftedExpectedText = `开头${expectedText}`
  const shiftedSave = waitForCanvasSave(page, (payload) => {
    const node = payload.nodes.find(
      (item) => item.id === 'video-multiple-references',
    )
    const layout = node?.data?.prompt_reference_layout
    return (
      node?.data?.prompt === shiftedExpectedText &&
      layout?.length === 2 &&
      layout[0]?.offset === 4 &&
      layout[1]?.offset === 6
    )
  })
  await shiftedSave

  await expect
    .poll(() =>
      prompt.evaluate((element) => {
        const parts: string[] = []
        const visit = (node: Node) => {
          if (node.nodeType === Node.TEXT_NODE) {
            parts.push(node.textContent || '')
            return
          }
          if (!(node instanceof HTMLElement)) return
          if (node.dataset.promptReference === 'true') {
            parts.push(
              node.dataset.assetId === 'multiple-reference-first'
                ? '[一]'
                : '[二]',
            )
            return
          }
          Array.from(node.childNodes).forEach(visit)
        }
        visit(element)
        return parts.join('').replace(/\u200b/g, '')
      }),
    )
    .toBe('开头前文[一]中间[二]，再续写后文')

  const inlineReferences = prompt.locator('.sf-node-inline-reference')
  const firstBox = await inlineReferences.nth(0).boundingBox()
  const secondBox = await inlineReferences.nth(1).boundingBox()
  expect(firstBox).not.toBeNull()
  expect(secondBox).not.toBeNull()
  expect(
    Math.abs((firstBox?.y || 0) - (secondBox?.y || 0)),
  ).toBeLessThanOrEqual(1)
})

test('one-click @ inserts a connected frame at the caret and keeps its edge role', async ({ page }) => {
  await enterDemoWorkspace(page)
  const projectId = 'e2e-connected-reference-mention'
  const asset = {
    id: 'connected-frame', type: 'image' as const, title: 'last_1.jpg',
    url: '/comic-styles/cinematic-realism.webp',
  }
  await mockCanvasProject(page, {
    id: projectId,
    assets: [asset],
    nodes: [
      { id: 'frame', type: 'image_generation', position: { x: 180, y: 180 }, data: { asset_id: asset.id, asset_url: asset.url } },
      { id: 'shot', type: 'video_generation', position: { x: 580, y: 180 }, data: { label: '引用位置验收' } },
    ],
    edges: [{ id: 'first-frame', source: 'frame', target: 'shot', role: 'first_frame' }],
  })

  await page.goto(`/projects/${projectId}/canvas`)
  await page.getByRole('complementary', { name: '画布节点导航' })
    .getByRole('button', { name: /引用位置验收/ }).click()
  const prompt = page.getByLabel('视频提示词')
  await expect(prompt).toHaveAttribute('data-empty', 'true')
  await prompt.pressSequentially('前文后文')
  await expect(prompt).toHaveAttribute('data-empty', 'false')
  await prompt.press('Control+Home')
  await prompt.press('ArrowRight')
  await prompt.press('ArrowRight')

  const saved = waitForCanvasSave(page, (payload) => {
    const data = payload.nodes.find((node) => node.id === 'shot')?.data
    return data?.prompt === '前文继续后文' && data.prompt_reference_layout?.[0]?.offset === 2
  })
  const quickMention = page.getByRole('button', { name: '引用素材 last_1.jpg 到提示词' })
  await quickMention.click()
  await expect(prompt.locator('.sf-node-inline-reference')).toHaveCount(1)
  await expect(prompt.locator('.sf-node-inline-reference-name')).toHaveText('last_1.jpg')
  await expect(prompt.locator('.sf-node-inline-reference-name')).toBeVisible()
  await expect(page.getByRole('listbox', { name: '插入项目图片' })).toHaveCount(0)
  await prompt.pressSequentially('继续')
  const graph = (await saved).request().postDataJSON() as CanvasSavePayload
  expect(graph.edges).toEqual([expect.objectContaining({ source: 'frame', target: 'shot', role: 'first_frame' })])
  expect(graph.nodes.find((node) => node.id === 'shot')?.data?.prompt_reference_layout)
    .toEqual([{ assetId: asset.id, offset: 2 }])

  await prompt.press('Control+End')
  await quickMention.click()
  await expect(prompt.locator('.sf-node-inline-reference')).toHaveCount(2)
  await prompt.press('Backspace')
  await expect(prompt.locator('.sf-node-inline-reference')).toHaveCount(1)
  await prompt.press('Control+Home')
  await prompt.press('ArrowRight')
  await prompt.press('ArrowRight')
  const deleted = waitForCanvasSave(page, (payload) => {
    const data = payload.nodes.find((node) => node.id === 'shot')?.data
    return data?.prompt === '前文继续后文' && data.prompt_reference_layout?.length === 0
  })
  await prompt.press('Delete')
  await expect(prompt.locator('.sf-node-inline-reference')).toHaveCount(0)
  expect(((await deleted).request().postDataJSON() as CanvasSavePayload).edges).toEqual(graph.edges)
  await expect(quickMention).toBeVisible()

  await page.getByRole('button', { name: '放大提示词编辑' }).click()
  await page.getByRole('button', { name: '完整编辑', exact: true }).click()
  const expanded = page.getByRole('dialog', { name: /引用位置验收/ })
  await expanded.getByRole('button', { name: '引用素材 last_1.jpg 到提示词' }).click()
  const expandedReference = expanded.locator('.sf-node-inline-reference')
  await expect(expandedReference).toHaveCount(1)
  await expandedReference.evaluate((element) => {
    const range = document.createRange()
    range.selectNode(element)
    const selection = window.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)
  })
  await page.keyboard.press('Delete')
  await expect(expandedReference).toHaveCount(0)
})

test('@ mention preserves text before and after an inline reference', async ({ page }) => {
  await enterDemoWorkspace(page)
  const projectId = 'e2e-mention-preserve'
  const asset: MockCanvasAsset = {
    id: 'mention-preserve-asset',
    type: 'image',
    title: '保留引用素材',
    url: '/comic-styles/cinematic-realism.webp',
    thumbnail_url: '/comic-styles/cinematic-realism.webp',
    library_visible: false,
  }
  await mockCanvasProject(page, {
    id: projectId,
    assets: [asset],
    nodes: [
      {
        id: 'video-mention-preserve',
        type: 'video_generation',
        position: { x: 260, y: 180 },
        data: {
          label: '引用位置验收',
          prompt: '  原有文案  保留空格',
          source_prompt: '  原有文案  保留空格',
          params: { duration: 5, ratio: '16:9', resolution: '720p' },
        },
      },
    ],
  })

  await page.goto(`/projects/${projectId}/canvas`)
  await page.getByRole('complementary', { name: '画布节点导航' })
    .getByRole('button', { name: /引用位置验收/ }).click()
  const prompt = page.getByLabel('视频提示词')
  await expect(prompt).toBeVisible()
  await prompt.press('Control+Home')
  await prompt.pressSequentially('@')
  const mentionMenu = page.getByRole('listbox', { name: '插入项目图片' })
  await expect(mentionMenu).toBeVisible()
  await mentionMenu.getByRole('option').first().click()
  await expect(prompt.locator('.sf-node-inline-reference')).toHaveCount(1)

  const expectedText = '素材前素材后  原有文案  保留空格，结尾'
  const exactSave = waitForCanvasSave(page, (payload) => {
    const node = payload.nodes.find((item) => item.id === 'video-mention-preserve')
    return (
      node?.data?.prompt === expectedText &&
      node?.data?.prompt_reference_layout?.[0]?.offset === 3
    )
  })

  await prompt.pressSequentially('素材后')
  await prompt.press('Control+Home')
  await prompt.pressSequentially('素材前')
  await prompt.press('Control+End')
  await prompt.pressSequentially('，结尾')
  await exactSave

  await expect
    .poll(() =>
      prompt.evaluate((element) => {
        const parts: string[] = []
        const visit = (node: Node) => {
          if (node.nodeType === Node.TEXT_NODE) {
            parts.push(node.textContent || '')
            return
          }
          if (!(node instanceof HTMLElement)) return
          if (node.dataset.promptReference === 'true') {
            parts.push('[引用图]')
            return
          }
          Array.from(node.childNodes).forEach(visit)
        }
        visit(element)
        return parts.join('').replace(/\u200b/g, '')
      }),
    )
    .toBe('素材前[引用图]素材后  原有文案  保留空格，结尾')
})

test('Chinese IME can continue typing after the last inline reference', async ({
  page,
}) => {
  await enterDemoWorkspace(page)
  const projectId = 'e2e-inline-reference-ime'
  const asset: MockCanvasAsset = {
    id: 'ime-inline-reference-asset',
    type: 'image',
    title: '中文输入引用素材',
    url: '/comic-styles/cinematic-realism.webp',
    thumbnail_url: '/comic-styles/cinematic-realism.webp',
    library_visible: false,
  }
  await mockCanvasProject(page, {
    id: projectId,
    assets: [asset],
    nodes: [
      {
        id: 'video-inline-reference-ime',
        type: 'video_generation',
        position: { x: 260, y: 180 },
        data: {
          label: '中文引用输入验收',
          prompt: '',
          source_prompt: '',
          params: { duration: 5, ratio: '16:9', resolution: '720p' },
        },
      },
    ],
  })

  await page.goto(`/projects/${projectId}/canvas`)
  await page.getByRole('complementary', { name: '画布节点导航' })
    .getByRole('button', { name: /中文引用输入验收/ }).click()
  const prompt = page.getByLabel('视频提示词')
  await expect(prompt).toBeVisible()
  await prompt.fill('@')
  const mentionMenu = page.getByRole('listbox', { name: '插入项目图片' })
  await expect(mentionMenu).toBeVisible()
  await mentionMenu.getByRole('option').first().click()
  await expect(prompt.locator('.sf-node-inline-reference')).toHaveCount(1)
  await expect(prompt).toBeFocused()
  await expect
    .poll(() =>
      prompt.evaluate((element) => {
        const selection = window.getSelection()
        if (!selection?.rangeCount) return false
        const node = selection.getRangeAt(0).startContainer
        const parent =
          node instanceof HTMLElement ? node : node.parentElement
        return Boolean(parent?.closest('[data-prompt-caret="true"]'))
      }),
    )
    .toBe(true)
  await expect(prompt).toBeFocused()
  await expect
    .poll(() =>
      prompt.evaluate((element) => {
        const selection = window.getSelection()
        if (!selection?.rangeCount) return false
        const node = selection.getRangeAt(0).startContainer
        const parent =
          node instanceof HTMLElement ? node : node.parentElement
        return Boolean(parent?.closest('[data-prompt-caret="true"]'))
      }),
    )
    .toBe(true)

  const compositionSave = waitForCanvasSave(page, (payload) => {
    const node = payload.nodes.find(
      (item) => item.id === 'video-inline-reference-ime',
    )
    return (
      node?.data?.prompt === '中文' &&
      node.data.prompt_reference_layout?.length === 1 &&
      node.data.prompt_reference_layout[0]?.assetId === asset.id
    )
  })
  await prompt.evaluate((element) => {
    const anchor = element.querySelector('[data-prompt-caret="true"]')
    const compositionText = anchor?.firstChild
    if (!(compositionText instanceof Text)) {
      throw new Error('missing prompt composition text node')
    }
    element.dispatchEvent(
      new CompositionEvent('compositionstart', { bubbles: true, data: '' }),
    )
    compositionText.data = 'zhongwen'
    element.dispatchEvent(
      new InputEvent('input', {
        bubbles: true,
        data: 'zhongwen',
        inputType: 'insertCompositionText',
        isComposing: true,
      }),
    )
    compositionText.data = '中文'
    element.dispatchEvent(
      new InputEvent('input', {
        bubbles: true,
        data: '中文',
        inputType: 'insertCompositionText',
        isComposing: true,
      }),
    )
    element.dispatchEvent(
      new CompositionEvent('compositionend', { bubbles: true, data: '中文' }),
    )
    element.dispatchEvent(
      new InputEvent('input', {
        bubbles: true,
        data: '中文',
        inputType: 'insertCompositionText',
        isComposing: false,
      }),
    )
  })
  await compositionSave

  await expect
    .poll(() =>
      prompt.evaluate((element) => {
        const parts: string[] = []
        const visit = (node: Node) => {
          if (node.nodeType === Node.TEXT_NODE) {
            parts.push(node.textContent || '')
            return
          }
          if (!(node instanceof HTMLElement)) return
          if (node.dataset.promptReference === 'true') {
            parts.push('[引用图]')
            return
          }
          Array.from(node.childNodes).forEach(visit)
        }
        visit(element)
        return parts.join('').replace(/\u200b/g, '')
      }),
    )
    .toBe('[引用图]中文')
  await expect(page.locator('.sf-node-reference-chip')).toHaveCount(1)
})

test('Chinese IME keeps an inline reference when composition replaces its DOM node', async ({
  page,
}) => {
  await enterDemoWorkspace(page)
  const projectId = 'e2e-inline-reference-ime-replace'
  const asset: MockCanvasAsset = {
    id: 'ime-replace-reference-asset',
    type: 'image',
    title: '输入法替换引用素材',
    url: '/comic-styles/cinematic-realism.webp',
    thumbnail_url: '/comic-styles/cinematic-realism.webp',
    library_visible: false,
  }
  const secondAsset: MockCanvasAsset = {
    ...asset,
    id: 'ime-replace-reference-asset-2',
    title: '输入法第二个引用素材',
    url: '/comic-styles/cinematic-realism.webp?reference=2',
    thumbnail_url: '/comic-styles/cinematic-realism.webp?reference=2',
  }
  const thirdAsset: MockCanvasAsset = {
    ...asset,
    id: 'ime-replace-reference-asset-3',
    title: '输入法第三个引用素材',
    url: '/comic-styles/cinematic-realism.webp?reference=3',
    thumbnail_url: '/comic-styles/cinematic-realism.webp?reference=3',
  }
  await mockCanvasProject(page, {
    id: projectId,
    assets: [asset, secondAsset, thirdAsset],
    nodes: [
      {
        id: 'video-inline-reference-ime-replace',
        type: 'video_generation',
        position: { x: 260, y: 180 },
        data: {
          label: '输入法替换引用验收',
          prompt: '前文',
          source_prompt: '前文',
          prompt_reference_layout_version: 2,
          prompt_reference_layout: [
            { assetId: asset.id, offset: 2 },
            { assetId: secondAsset.id, offset: 2 },
            { assetId: thirdAsset.id, offset: 2 },
          ],
          params: { duration: 5, ratio: '16:9', resolution: '720p' },
        },
      },
    ],
  })

  await page.goto(`/projects/${projectId}/canvas`)
  const videoNode = page.locator('.sf-node-card.sf-node-video_generation').first()
  await page.getByRole('complementary', { name: '画布节点导航' })
    .getByRole('button', { name: /输入法替换引用验收/ }).click()

  const prompt = page.getByLabel('视频提示词')
  await expect(prompt).toBeVisible()
  const inlineReference = prompt.locator('.sf-node-inline-reference')
  await expect(inlineReference).toHaveCount(3)
  await expect(prompt.locator('.sf-node-inline-reference-name')).toHaveText([
    asset.title, secondAsset.title, thirdAsset.title,
  ])
  await prompt.press('Control+End')

  const compositionSave = waitForCanvasSave(page, (payload) => {
    const node = payload.nodes.find(
      (item) => item.id === 'video-inline-reference-ime-replace',
    )
    return (
      node?.data?.prompt === '前文中文' &&
      node.data.prompt_reference_layout?.length === 3 &&
      node.data.prompt_reference_layout.every(
        (placement) => placement.offset === 2,
      ) &&
      node.data.prompt_reference_layout[0]?.assetId === asset.id &&
      node.data.prompt_reference_layout[0]?.offset === 2
    )
  })
  const cdp = await page.context().newCDPSession(page)
  await prompt.evaluate((element) => {
    element.focus()
    const anchor = element.querySelector('[data-prompt-caret="true"]')?.firstChild
    if (!(anchor instanceof Text)) throw new Error('prompt caret missing')
    const range = document.createRange()
    range.setStart(anchor, 0)
    range.collapse(true)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
  })
  await cdp.send('Input.imeSetComposition', {
    text: 'zhongwen',
    selectionStart: 8,
    selectionEnd: 8,
  })
  await cdp.send('Input.imeSetComposition', {
    text: '中文',
    selectionStart: 2,
    selectionEnd: 2,
    replacementStart: 0,
    replacementEnd: 8,
  })
  await cdp.send('Input.insertText', { text: '中文' })

  await expect
    .poll(() =>
      prompt.evaluate((element) => {
        const parts: string[] = []
        const visit = (node: Node) => {
          if (node.nodeType === Node.TEXT_NODE) {
            parts.push(node.textContent || '')
            return
          }
          if (!(node instanceof HTMLElement)) return
          if (node.dataset.promptReference === 'true') {
            parts.push('[引用图]')
            return
          }
          Array.from(node.childNodes).forEach(visit)
        }
        visit(element)
        return parts.join('').replace(/\u200b/g, '')
      }),
    )
    .toBe('前文[引用图][引用图][引用图]中文')
  await expect(inlineReference).toHaveCount(3)
  const referenceLayout = await inlineReference.first().evaluate((element) => {
    const open = element.querySelector<HTMLElement>(
      '.sf-node-inline-reference-open',
    )
    const media = open?.querySelector<HTMLElement>('img, video')
    const openStyle = open ? getComputedStyle(open) : null
    return {
      referenceWidth: element.getBoundingClientRect().width,
      referenceHeight: element.getBoundingClientRect().height,
      openWidth: open?.getBoundingClientRect().width ?? 0,
      openHeight: open?.getBoundingClientRect().height ?? 0,
      mediaWidth: media?.getBoundingClientRect().width ?? 0,
      mediaHeight: media?.getBoundingClientRect().height ?? 0,
      openDisplay: openStyle?.display,
      openPosition: openStyle?.position,
    }
  })
  expect(referenceLayout).toMatchObject({
    openWidth: expect.any(Number),
    openHeight: expect.any(Number),
    mediaWidth: expect.any(Number),
    mediaHeight: expect.any(Number),
    openDisplay: 'flex',
    openPosition: 'relative',
  })
  expect(referenceLayout.referenceWidth).toBeGreaterThan(10)
  expect(referenceLayout.referenceHeight).toBeGreaterThan(10)
  expect(referenceLayout.openWidth).toBeGreaterThan(10)
  expect(referenceLayout.openHeight).toBeGreaterThan(10)
  expect(referenceLayout.mediaWidth).toBeGreaterThan(10)
  expect(referenceLayout.mediaHeight).toBeGreaterThan(10)
  const referenceRows = await inlineReference.evaluateAll((elements) =>
    elements.map((element) => {
      const box = element.getBoundingClientRect()
      return { top: box.top, height: box.height }
    }),
  )
  expect(referenceRows.every((row) => row.height > 10)).toBe(true)
  await expect(videoNode.locator('.sf-node-reference-chip')).toHaveCount(3)
  await compositionSave

  const lastReference = inlineReference.last()
  await lastReference.hover()
  const referenceBox = await lastReference.boundingBox()
  if (!referenceBox) throw new Error('missing inline reference bounds')
  await page.mouse.click(
    referenceBox.x + referenceBox.width - 2,
    referenceBox.y + 2,
  )
  await expect(inlineReference).toHaveCount(2)
})

test('@ mention lists local assets beyond the first four project assets', async ({
  page,
}) => {
  await enterDemoWorkspace(page)
  const projectId = 'e2e-mention-local-assets'
  const projectAssets: MockProjectAsset[] = Array.from(
    { length: 6 },
    (_, index) => ({
      id: `project-asset-${index}`,
      name: `项目角色 ${index + 1}`,
      asset_id: null,
      image_url: '/comic-styles/cinematic-realism.webp',
      status: 'ready',
    }),
  )
  const localAsset: MockCanvasAsset = {
    id: 'local-mention-asset',
    type: 'image',
    title: 'first_13.jpg',
    url: '/comic-styles/cinematic-realism.webp?local=1',
    thumbnail_url: '/comic-styles/cinematic-realism.webp?local=1',
    created_at: '2026-10-29T11:46:57Z',
  }
  await mockCanvasProject(page, {
    id: projectId,
    projectAssets,
    assets: [localAsset],
    nodes: [
      {
        id: 'video-local-mention',
        type: 'video_generation',
        position: { x: 260, y: 180 },
        data: {
          label: '本地上传引用',
          prompt: '',
          params: { duration: 5, ratio: '16:9', resolution: '720p' },
        },
      },
    ],
  })

  await page.goto(`/projects/${projectId}/canvas`)
  await page.getByRole('button', { name: '适应画布' }).click()
  await page.getByRole('complementary', { name: '画布节点导航' })
    .getByRole('button', { name: /本地上传引用/ }).click()
  const prompt = page.getByLabel('视频提示词')
  await prompt.fill('@')

  const mentionMenu = page.getByRole('listbox', { name: '插入项目图片' })
  await expect(mentionMenu.getByRole('option')).toHaveCount(7)
  await expect(mentionMenu).toContainText('first_13.jpg')
  await expect(mentionMenu).toContainText('项目角色 6')
})

test('node generation works without an output connection', async ({ page }) => {
  await enterDemoWorkspace(page)
  await page.getByRole('button', { name: '新建空白画布' }).click()
  await expect(page).toHaveURL(/\/projects\/.+\/canvas/)
  await buildVideoWorkflow(page)

  const projectId = page.url().match(/\/projects\/([^/]+)\/canvas/)?.[1] || ''
  expect(projectId).not.toBe('')
  const token = await page.evaluate(() => localStorage.getItem('sf_token') || '')
  const headers = { Authorization: `Bearer ${token}` }
  const canvasResponse = await page.request.get(`/api/v1/projects/${projectId}/canvas`, {
    headers,
  })
  expect(canvasResponse.ok()).toBe(true)
  const canvas = (await canvasResponse.json()).canvas as {
    nodes: Array<{
      id: string
      type: string
      position: { x: number; y: number }
      data: Record<string, unknown>
    }>
    edges: Array<{ id: string; source: string; target: string }>
    viewport: Record<string, number>
    revision: number
  }
  const promptNode = canvas.nodes.find((node) => node.type === 'prompt')
  const imageNode = canvas.nodes.find((node) => node.type === 'image_generation')
  expect(promptNode).toBeTruthy()
  expect(imageNode).toBeTruthy()

  const saveResponse = await page.request.put(`/api/v1/projects/${projectId}/canvas`, {
    headers,
    data: {
      nodes: canvas.nodes,
      edges: canvas.edges.filter(
        (edge) => edge.source === promptNode?.id && edge.target === imageNode?.id,
      ),
      viewport: canvas.viewport,
      revision: canvas.revision,
    },
  })
  expect(saveResponse.ok()).toBe(true)
  await page.reload()

  const imageCard = page.locator('.sf-node-card.sf-node-image_generation').first()
  await imageCard.click({ position: { x: 36, y: 36 } })
  const prompt = page.getByLabel('图像提示词')
  await expect(prompt).toBeVisible()
  await prompt.fill('雨夜老街，人物撑伞回头，电影感侧逆光')

  const previewResponsePromise = page.waitForResponse((response) => {
    const url = new URL(response.url())
    return response.request().method() === 'POST' && url.pathname.endsWith('/canvas/preview')
  })
  const runResponsePromise = page.waitForResponse((response) => {
    const url = new URL(response.url())
    return (
      response.request().method() === 'POST' &&
      url.pathname.endsWith('/canvas/runs')
    )
  })
  await imageCard.getByRole('button', { name: '生成图片' }).click()
  const previewResponse = await previewResponsePromise
  expect(previewResponse.ok()).toBe(true)
  const preview = (await previewResponse.json()).preview as {
    target_node_id: string
    rerun_count: number
    entries: Array<{ node_id: string }>
  }
  expect(preview.target_node_id).toBe(imageNode?.id)
  expect(preview.rerun_count).toBe(1)
  expect(preview.entries.map((entry) => entry.node_id)).toEqual(
    expect.arrayContaining([promptNode?.id, imageNode?.id]),
  )
  expect((await runResponsePromise).ok()).toBe(true)
  const stopResponse = page.waitForResponse((response) =>
    response.request().method() === 'POST' &&
    /\/canvas\/runs\/[^/]+\/cancel$/.test(new URL(response.url()).pathname))
  await imageCard.getByRole('button', { name: '停止生成', exact: true }).click()
  expect((await stopResponse).ok()).toBe(true)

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

test('composer uploads reference media above the prompt without changing text', async ({
  page,
}) => {
  await enterDemoWorkspace(page)
  const projectId = 'e2e-composer-reference-upload'
  const originalPrompt = '原有镜头描述，上传素材后保持不变'
  await mockCanvasProject(page, {
    id: projectId,
    nodes: [
      {
        id: 'video-reference-upload',
        type: 'video_generation',
        position: { x: 320, y: 220 },
        data: {
          label: '素材上传验收',
          prompt: originalPrompt,
          source_prompt: originalPrompt,
          params: { duration: 5, ratio: '16:9', resolution: '720p' },
        },
      },
    ],
  })

  await page.goto(`/projects/${projectId}/canvas`)
  const videoNode = page.locator('.sf-node-card.sf-node-video_generation').first()
  await page.getByRole('button', { name: '适应画布' }).click()
  await videoNode.click({ position: { x: 36, y: 36 } })
  const composer = videoNode.locator('.sf-node-composer')
  const prompt = composer.getByLabel('视频提示词')
  await expect(prompt).toHaveValue(originalPrompt)

  const save = waitForCanvasSave(page, (payload) => {
    const uploadedNodes = payload.nodes.filter(
      (node) =>
        Boolean(node.data?.asset_id) &&
        ['image', 'audio'].includes(node.data?.asset_kind || ''),
    )
    const target = payload.nodes.find((node) => node.id === 'video-reference-upload')
    return (
      uploadedNodes.length === 2 &&
      target?.data?.prompt === originalPrompt &&
      payload.edges.filter((edge) => edge.target === 'video-reference-upload').length === 2
    )
  })

  await composer.getByLabel('选择参考素材文件').setInputFiles([
    {
      name: '人物参考.png',
      mimeType: 'image/png',
      buffer: readFileSync('public/comic-styles/cinematic-realism.webp'),
    },
    {
      name: '主题曲.mp3',
      mimeType: 'audio/mpeg',
      buffer: Buffer.from('ID3'),
    },
  ])
  await save

  await expect(composer.locator('.sf-node-reference-chip')).toHaveCount(2)
  await expect(composer.locator('.sf-node-reference-index')).toHaveText(['1', '2'])
  const referenceChips = composer.locator('.sf-node-reference-chip')
  await expect(referenceChips.nth(0).locator('img')).toBeVisible()
  await expect(referenceChips.nth(1).getByRole('button', { name: '音频参考素材 主题曲' })).toBeVisible()
  await expect(referenceChips.nth(1).getByText('2.0s')).toBeVisible()
  await expect
    .poll(() =>
      prompt.evaluate((element: HTMLElement) =>
        element instanceof HTMLTextAreaElement ? element.value : element.innerText.replace(/\u200b/g, ''),
      ),
    )
    .toBe(originalPrompt)
})

test('legacy group nodes are removed from the canvas', async ({ page }) => {
  await enterDemoWorkspace(page)
  const projectId = 'e2e-remove-legacy-group'
  await mockCanvasProject(page, {
    id: projectId,
    nodes: [
      {
        id: 'legacy-group',
        type: 'group',
        position: { x: 160, y: 120 },
        data: { label: '分组', width: 520, height: 320 },
      },
      {
        id: 'group-video',
        type: 'video_generation',
        position: { x: 260, y: 180 },
        data: {
          label: '保留视频节点',
          prompt: '保留这个节点',
          params: { duration: 5, ratio: '16:9', resolution: '720p' },
        },
      },
    ],
    edges: [{ id: 'group-edge', source: 'legacy-group', target: 'group-video' }],
  })

  const cleanup = waitForCanvasSave(
    page,
    (payload) =>
      payload.nodes.every((node) => node.type !== 'group') &&
      payload.edges.every((edge) => edge.source !== 'legacy-group'),
  )
  await page.goto(`/projects/${projectId}/canvas`)
  await cleanup

  await expect(page.locator('.sf-node-card.sf-node-group')).toHaveCount(0)
  await expect(page.locator('.sf-node-card.sf-node-video_generation')).toHaveCount(1)
})

test('generated project assets and voice appear on the canvas', async ({ page }) => {
  await enterDemoWorkspace(page)
  await page.getByRole('button', { name: '新建空白画布' }).click()
  await expect(page).toHaveURL(/\/projects\/.+\/canvas/)

  const projectId = page.url().match(/\/projects\/([^/]+)\/canvas/)?.[1] || ''
  expect(projectId).not.toBe('')
  const token = await page.evaluate(() => localStorage.getItem('sf_token') || '')
  const headers = { Authorization: `Bearer ${token}` }
  const assetName = `画布角色 ${Date.now()}`

  const created = await page.request.post(`/api/v1/projects/${projectId}/assets`, {
    headers,
    data: {
      kind: 'character',
      name: assetName,
      description: '用于验证画布同步项目资产和配音。',
      audio_text: '第一句测试台词。',
      voice_key: 'female_warm',
    },
  })
  expect(created.ok()).toBe(true)
  const assetId = ((await created.json()).asset as { id: string }).id
  const patched = await page.request.patch(
    `/api/v1/projects/${projectId}/assets/${assetId}`,
    {
      headers,
      data: {
        image_url: '/comic-styles/cinematic-realism.webp',
        audio_url: '/voice_samples/female_warm.mp3',
        audio_seconds: 3,
      },
    },
  )
  expect(patched.ok()).toBe(true)

  await page.reload()
  const assetNode = page.locator('.beef-canvas-node').filter({ hasText: assetName }).first()
  await expect(assetNode).toBeVisible()
  await expect(assetNode.locator('img')).toHaveCount(1)
  await expect(assetNode.locator('audio')).toHaveCount(1)
  await expect(assetNode.locator('audio')).toHaveAttribute(
    'src',
    /\/voice_samples\/female_warm\.mp3$/,
  )
  await expect(assetNode.locator('.sf-node-card > .sf-node-head')).toBeHidden()
  await page.screenshot({
    path: 'test-results/canvas-project-asset-clean-1536x1024.png',
    fullPage: true,
  })
  await assetNode.locator('.sf-node-preview').click()
  const assetComposer = assetNode.locator('.sf-node-composer')
  await expect(assetComposer).toBeVisible()
  await expect(assetComposer.getByLabel('素材提示词')).toBeVisible()
  const assetCardBox = await assetNode.locator('.sf-node-card').boundingBox()
  const assetComposerBox = await assetComposer.boundingBox()
  expect(assetCardBox).not.toBeNull()
  expect(assetComposerBox).not.toBeNull()
  expect(assetComposerBox?.width || 0).toBeGreaterThan(assetCardBox?.width || 0)

  const assetExpand = assetNode.getByRole('button', { name: '编辑素材详情' })
  await assetExpand.click()
  const assetEditor = page.getByRole('dialog', { name: `${assetName}编辑器` })
  await expect(assetEditor).toBeVisible()
  const assetDescription = page.getByLabel('素材描述')
  await expect(assetDescription).toBeVisible()
  const descriptionValue = '角色描述已从画布直接修改。'
  const descriptionSave = page.waitForResponse((response) => {
    const url = new URL(response.url())
    return (
      response.request().method() === 'PATCH' &&
      url.pathname.endsWith(`/api/v1/projects/${projectId}/assets/${assetId}`) &&
      response.ok()
    )
  })
  await assetDescription.fill(descriptionValue)
  await descriptionSave
  const assetPrompt = assetEditor.getByLabel('素材提示词')
  await expect(assetPrompt).toBeVisible()
  const persistedPrompt = '柯南角色设定图，正面半身与三视图，保持原有红色西装造型'
  const promptSave = page.waitForResponse((response) => {
    const url = new URL(response.url())
    return (
      response.request().method() === 'PATCH' &&
      url.pathname.endsWith(`/api/v1/projects/${projectId}/assets/${assetId}`) &&
      response.ok()
    )
  })
  await assetPrompt.fill(persistedPrompt)
  await promptSave

  await expect(assetPrompt).toHaveValue(persistedPrompt)
  await expect(assetEditor.getByLabel('素材描述')).toHaveValue(descriptionValue)
  await expect(assetEditor.locator('.sf-project-asset-media img')).toBeVisible()
  await expect(assetEditor.locator('.sf-project-asset-media audio')).toHaveCount(1)
  const replaceImageSave = page.waitForResponse((response) => {
    const url = new URL(response.url())
    if (
      response.request().method() !== 'PATCH' ||
      !url.pathname.endsWith(`/api/v1/projects/${projectId}/assets/${assetId}`) ||
      !response.ok()
    ) {
      return false
    }
    const body = response.request().postDataJSON() as { image_url?: string }
    return typeof body.image_url === 'string'
  })
  await assetEditor
    .getByLabel('替换素材图片文件')
    .setInputFiles('public/comic-styles/american-graphic-novel.webp')
  await replaceImageSave
  const replacedAssetImage = assetEditor.locator('.sf-project-asset-media img')
  await expect(replacedAssetImage).toHaveAttribute('src', /\/uploads\//)
  await expect
    .poll(() =>
      replacedAssetImage.evaluate(
        (image) => (image as HTMLImageElement).naturalWidth,
      ),
    )
    .toBeGreaterThan(0)
  await page.screenshot({
    path: 'test-results/canvas-project-asset-editor-1536x1024.png',
    fullPage: true,
  })
  await assetEditor.getByRole('button', { name: '完成编辑' }).click()
  await page.reload()
  const reloadedAssetNode = page.locator('.beef-canvas-node').filter({ hasText: assetName }).first()
  await expect(reloadedAssetNode.locator('img')).toBeVisible()
  await reloadedAssetNode.locator('.sf-node-preview').click()
  await expect(reloadedAssetNode.locator('.sf-node-composer')).toBeVisible()
  await expect(reloadedAssetNode.getByLabel('素材提示词')).toHaveValue(persistedPrompt)
  await reloadedAssetNode.getByRole('button', { name: '编辑素材详情' }).click()
  await expect(
    page.getByRole('dialog', { name: `${assetName}编辑器` }).getByLabel('素材提示词'),
  ).toHaveValue(persistedPrompt)
  await page.screenshot({
    path: 'test-results/canvas-project-assets-1536x1024.png',
    fullPage: true,
  })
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

test('project assets stay in sync between canvas and workspace', async ({ page }) => {
  await enterDemoWorkspace(page)
  await page.getByRole('button', { name: '新建空白画布' }).click()
  await expect(page).toHaveURL(/\/projects\/.+\/canvas/)
  const projectId = page.url().match(/\/projects\/([^/]+)\/canvas/)?.[1] || ''
  expect(projectId).not.toBe('')

  const token = await page.evaluate(() => localStorage.getItem('sf_token') || '')
  const headers = { Authorization: `Bearer ${token}` }
  await buildVideoWorkflow(page)
  const flowNodes = page.locator('.beef-canvas-node')
  await expect(flowNodes).toHaveCount(4)

  await page.getByRole('button', { name: '添加节点', exact: true }).click()
  const topMenu = page.getByRole('dialog', { name: '添加节点' })
  await expect(topMenu).toBeVisible()
  await expect(topMenu.getByRole('option')).toHaveCount(7)
  await topMenu.getByRole('option', { name: '功能节点' }).click()
  await expect(topMenu.getByRole('option', { name: /项目素材/ })).toBeVisible()
  const menuBox = await topMenu.boundingBox()
  expect(menuBox).not.toBeNull()
  const menuHit = await page.evaluate(
    ({ x, y }) => document.elementFromPoint(x, y)?.closest('.sf-canvas-add-menu') !== null,
    {
      x: (menuBox?.x || 0) + (menuBox?.width || 0) / 2,
      y: (menuBox?.y || 0) + (menuBox?.height || 0) / 2,
    },
  )
  expect(menuHit).toBe(true)
  await topMenu.getByRole('button', { name: '关闭节点菜单' }).click()

  const stage = page.locator('.sf-graph-stage')
  const stageBox = await stage.boundingBox()
  await stage.dblclick({
    position: {
      x: Math.floor((stageBox?.width || 600) - 80),
      y: 60,
    },
  })
  const addAssetResponse = page.waitForResponse((response) => {
    const url = new URL(response.url())
    return (
      response.request().method() === 'POST' &&
      url.pathname.endsWith(`/api/v1/projects/${projectId}/assets`) &&
      response.ok()
    )
  })
  await topMenu.getByRole('option', { name: '功能节点' }).click()
  await topMenu.getByRole('option', { name: /项目素材/ }).click()
  const createdAsset = (await (await addAssetResponse).json()).asset as {
    id: string
    name: string
  }
  expect(createdAsset.name).toBe('新素材 1')
  await expect(flowNodes).toHaveCount(5)

  const canvasName = '画布改名同步'
  const createdAssetNode = flowNodes.filter({ hasText: createdAsset.name }).first()
  await createdAssetNode.locator('.sf-node-placeholder').click()
  await createdAssetNode.getByRole('button', { name: '编辑素材详情' }).click()
  const createdAssetEditor = page.getByRole('dialog', {
    name: `${createdAsset.name}编辑器`,
  })
  const nameInput = createdAssetEditor.getByLabel('素材名称')
  await expect(nameInput).toHaveValue(createdAsset.name)
  const canvasPatch = page.waitForResponse((response) => {
    const url = new URL(response.url())
    return (
      response.request().method() === 'PATCH' &&
      url.pathname.endsWith(`/api/v1/projects/${projectId}/assets/${createdAsset.id}`) &&
      response.ok()
    )
  })
  await nameInput.fill(canvasName)
  await page.keyboard.press('Tab')
  await canvasPatch
  await page
    .getByRole('dialog', { name: `${canvasName}编辑器` })
    .getByRole('button', { name: '完成编辑' })
    .click()

  const afterCanvasEdit = await page.request.get(
    `/api/v1/projects/${projectId}/assets`,
    { headers },
  )
  expect(afterCanvasEdit.ok()).toBe(true)
  expect((await afterCanvasEdit.json()).items).toEqual(
    expect.arrayContaining([expect.objectContaining({ id: createdAsset.id, name: canvasName })]),
  )

  await page.getByRole('button', { name: '剧本工作台', exact: true }).click()
  await expect(page).toHaveURL(new RegExp(`/comic/${projectId}`))
  await page.getByRole('button', { name: /素材设定/ }).click()
  await page.getByRole('group', { name: '素材分类' }).getByRole('button', { name: /场景/ }).click()
  const workspaceAsset = page.locator(`.sh-acard[data-asset-id="${createdAsset.id}"]`)
  await expect(workspaceAsset).toContainText(canvasName)
  await workspaceAsset.click()

  const workspaceName = '工作台改名同步'
  await page.getByRole('button', { name: canvasName, exact: true }).click()
  const workspaceNameInput = page.getByRole('textbox', { name: '场景名称' })
  await workspaceNameInput.fill(workspaceName)
  const workspacePatch = page.waitForResponse((response) => {
    const url = new URL(response.url())
    return (
      response.request().method() === 'PATCH' &&
      url.pathname.endsWith(`/api/v1/projects/${projectId}/assets/${createdAsset.id}`) &&
      response.ok()
    )
  })
  await workspaceNameInput.press('Enter')
  await workspacePatch
  await expect(workspaceAsset).toContainText(workspaceName)

  await page.getByRole('button', { name: '回到画布', exact: true }).click()
  await expect(page).toHaveURL(new RegExp(`/projects/${projectId}/canvas`))
  await expect(flowNodes).toHaveCount(5)
  await expect(flowNodes.filter({ hasText: workspaceName })).toHaveCount(1)

  const promptNode = flowNodes.filter({ has: page.locator('.sf-node-prompt') }).first()
  await promptNode.locator('.sf-node-card').click({ button: 'right' })
  await page.keyboard.press('Delete')
  const promptDelete = page.locator('.sf-ask').getByRole('button', { name: '删除', exact: true })
  await expect(promptDelete).toBeVisible()
  await promptDelete.click()
  await expect(flowNodes).toHaveCount(4)
  const afterNodeDelete = await page.request.get(
    `/api/v1/projects/${projectId}/assets`,
    { headers },
  )
  expect((await afterNodeDelete.json()).items).toEqual(
    expect.arrayContaining([expect.objectContaining({ id: createdAsset.id })]),
  )

  const renamedAssetNode = flowNodes.filter({ hasText: workspaceName }).first()
  await page.getByRole('button', { name: '适应画布', exact: true }).click()
  await renamedAssetNode.locator('.sf-node-placeholder').click({ button: 'right' })
  const assetDeleteResponse = page.waitForResponse((response) => {
    const url = new URL(response.url())
    return (
      response.request().method() === 'DELETE' &&
      url.pathname.endsWith(`/api/v1/projects/${projectId}/assets/${createdAsset.id}`) &&
      response.ok()
    )
  })
  await page.keyboard.press('Delete')
  const assetDelete = page.locator('.sf-ask').getByRole('button', { name: '删除', exact: true })
  await expect(assetDelete).toBeVisible()
  await assetDelete.click()
  await assetDeleteResponse
  await expect(flowNodes).toHaveCount(3)
  const afterAssetDelete = await page.request.get(
    `/api/v1/projects/${projectId}/assets`,
    { headers },
  )
  expect((await afterAssetDelete.json()).items).toEqual([])

  await page.screenshot({
    path: 'test-results/canvas-workspace-source-sync-1536x1024.png',
    fullPage: true,
  })
  await page.request.delete(`/api/v1/projects/${projectId}`, { headers })
})

test('workspace asset changes appear on the canvas', async ({ page }) => {
  await enterDemoWorkspace(page)
  await page.getByRole('button', { name: '新建空白画布' }).click()
  await expect(page).toHaveURL(/\/projects\/.+\/canvas/)

  const projectId = page.url().match(/\/projects\/([^/]+)\/canvas/)?.[1] || ''
  const token = await page.evaluate(() => localStorage.getItem('sf_token') || '')
  const headers = { Authorization: `Bearer ${token}` }

  await buildVideoWorkflow(page)
  await page.getByRole('button', { name: '剧本工作台', exact: true }).click()
  await expect(page).toHaveURL(new RegExp(`/comic/${projectId}`))
  await page.getByRole('button', { name: /素材设定/ }).click()
  await page.getByRole('button', { name: '手动新建角色' }).click()

  const assetName = `工作台新素材 ${Date.now()}`
  const createAssetResponse = page.waitForResponse((response) => {
    const url = new URL(response.url())
    return (
      response.request().method() === 'POST' &&
      url.pathname.endsWith(`/api/v1/projects/${projectId}/assets`) &&
      response.ok()
    )
  })
  const addAssetModal = page.locator('.sf-modal')
  await addAssetModal.getByPlaceholder('例：女主角·林晚').fill(assetName)
  await addAssetModal.getByRole('button', { name: '添加', exact: true }).click()
  const createdAsset = (await (await createAssetResponse).json()).asset as { id: string }

  await page.getByRole('button', { name: '回到画布', exact: true }).click()
  await expect(page).toHaveURL(new RegExp(`/projects/${projectId}/canvas`))
  const flowNodes = page.locator('.beef-canvas-node')
  await expect(flowNodes).toHaveCount(5)
  await expect(flowNodes.filter({ hasText: assetName })).toHaveCount(1)

  await page.getByRole('button', { name: '剧本工作台', exact: true }).click()
  await expect(page).toHaveURL(new RegExp(`/comic/${projectId}`))
  await page.getByRole('button', { name: /素材设定/ }).click()
  const workspaceAsset = page.locator(`.sh-acard[data-asset-id="${createdAsset.id}"]`)
  await expect(workspaceAsset).toContainText(assetName)
  await expect(workspaceAsset).toBeVisible()
  const deleteAssetResponse = page.waitForResponse((response) => {
    const url = new URL(response.url())
    return (
      response.request().method() === 'DELETE' &&
      url.pathname.endsWith(`/api/v1/projects/${projectId}/assets/${createdAsset.id}`) &&
      response.ok()
    )
  })
  await workspaceAsset.click()
  await page.getByRole('button', { name: '更多操作', exact: true }).click()
  await page.getByRole('menuitem', { name: '删除角色' }).click()
  await page.locator('.sf-ask').getByRole('button', { name: '删除', exact: true }).click()
  await deleteAssetResponse

  await page.getByRole('button', { name: '回到画布', exact: true }).click()
  await expect(flowNodes).toHaveCount(4)
  await expect(flowNodes.filter({ hasText: assetName })).toHaveCount(0)

  const remainingAssets = await page.request.get(`/api/v1/projects/${projectId}/assets`, {
    headers,
  })
  expect((await remainingAssets.json()).items).toEqual([])
  await page.request.delete(`/api/v1/projects/${projectId}`, { headers })
})

test('local images, videos and audio import as persistent canvas nodes', async ({
  page,
}) => {
  await enterDemoWorkspace(page)
  const projectId = 'e2e-local-media-import'
  await mockCanvasProject(page, {
    id: projectId,
    nodes: [
      {
        id: 'prompt-1',
        type: 'prompt',
        position: { x: 40, y: 170 },
        data: { label: '提示词', prompt: '' },
      },
      {
        id: 'image-1',
        type: 'image_generation',
        position: { x: 420, y: 170 },
        data: { label: '图像生成', params: { ratio: '9:16', size: '2K' } },
      },
      {
        id: 'video-1',
        type: 'video_generation',
        position: { x: 800, y: 170 },
        data: { label: '视频生成', params: { duration: 5, ratio: '9:16' } },
      },
      {
        id: 'output-1',
        type: 'output',
        position: { x: 1180, y: 170 },
        data: { label: '成片输出' },
      },
    ],
  })

  await page.goto(`/projects/${projectId}/canvas`)
  const stage = page.locator('.sf-graph-stage')
  const stageBox = await stage.boundingBox()
  await stage.click({
    button: 'right',
    position: {
      x: Math.max(520, (stageBox?.width || 900) - 90),
      y: Math.max(420, (stageBox?.height || 700) - 90),
    },
  })
  const chooserPromise = page.waitForEvent('filechooser')
  await page.getByRole('menuitem', { name: '导入本地素材' }).click()
  const chooser = await chooserPromise
  await chooser.setFiles([
    {
      name: 'local-image.png',
      mimeType: 'image/png',
      buffer: Buffer.from('image'),
    },
    {
      name: 'local-video.mp4',
      mimeType: 'video/mp4',
      buffer: Buffer.from('video'),
    },
    {
      name: 'local-audio.mp3',
      mimeType: 'audio/mpeg',
      buffer: Buffer.from('audio'),
    },
  ])

  const importedCards = page.locator('.sf-node-card.sf-node-project_asset')
  await expect(importedCards).toHaveCount(3)
  await expect(
    importedCards.filter({ hasText: 'local-image' }).locator('.sf-node-preview img'),
  ).toBeVisible()
  await expect(
    importedCards.filter({ hasText: 'local-video' }).locator('.sf-node-preview video'),
  ).toBeVisible()
  await expect(
    importedCards.filter({ hasText: 'local-audio' }).locator('.sf-node-audio-wave'),
  ).toBeVisible()

  const saveResponse = await waitForCanvasSave(
    page,
    (payload) =>
      payload.nodes.filter((node) => Boolean(node.data?.asset_id)).length === 3,
  )
  const saved = saveResponse.request().postDataJSON() as CanvasSavePayload
  expect(
    saved.nodes
      .filter((node) => Boolean(node.data?.asset_id))
      .map((node) => node.data?.asset_kind)
      .sort(),
  ).toEqual(['audio', 'image', 'video'])

  await page.reload()
  await expect(page.locator('.sf-workbench')).toBeVisible()
  await expect(importedCards).toHaveCount(3)
  await expect(
    importedCards.filter({ hasText: 'local-image' }).locator('.sf-node-preview img'),
  ).toBeVisible()
  await expect(
    importedCards.filter({ hasText: 'local-video' }).locator('.sf-node-preview video'),
  ).toBeVisible()
  await expect(
    importedCards.filter({ hasText: 'local-audio' }).locator('.sf-node-audio-wave'),
  ).toBeVisible()
})
