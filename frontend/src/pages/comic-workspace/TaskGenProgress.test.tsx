// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { Task } from '../../lib/types'
import TaskGenProgress from './TaskGenProgress'

afterEach(() => { cleanup(); vi.restoreAllMocks() })

it('分析输出优先于滞后的排队状态，重试清掉废稿，停止就断开订阅', async () => {
  let send!: (event: object) => void
  const body = new ReadableStream({
    start(controller) {
      send = event => controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`))
    },
  })
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(body))
  const task = { id: 'test', task_type: 'analyze_script', status: 'pending' } as Task
  const props = { task, title: '剧本分析', fallbackStage: '分析中' }
  const view = render(<TaskGenProgress {...props} />)
  send({ type: 'snapshot', steps: [{ key: 'analyze', label: '人物与大纲', state: 'doing' }] })
  send({ type: 'delta', text: '<think>内部过程</think>{"characters":[{"name":"林川","bio":"第一稿' })
  await screen.findByText('第一稿')
  expect(view.container.textContent).not.toMatch(/排队中|内部过程|characters/)
  send({ type: 'attempt', label: '自动重试' })
  send({ type: 'delta', text: '{"characters":[{"name":"林川","bio":"新稿' })
  await screen.findByText('新稿')
  expect(screen.queryByText('第一稿')).toBeNull()
  view.rerender(<TaskGenProgress {...props} stopping />)
  expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(true)
  expect(screen.queryByText('新稿')).toBeNull()
})
