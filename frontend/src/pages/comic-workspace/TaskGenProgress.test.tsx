// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { Task } from '../../lib/types'
import TaskGenProgress from './TaskGenProgress'

afterEach(() => { cleanup(); vi.restoreAllMocks() })

it('切到分集时保留上一步，首段正文到达后立即切换，断线不清空已读内容', async () => {
  let controller!: ReadableStreamDefaultController
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(new ReadableStream({
    start(next) { controller = next },
  })))
  const send = (event: object) => controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(event) + '\n\n'))
  const task = { id: 'switch', task_type: 'analyze_script', status: 'running' } as Task
  const view = render(<TaskGenProgress task={task} title="剧本分析" fallbackStage="分析中" />)
  send({ type: 'snapshot', text: '{"title":"风铃"}', steps: [{ key: 'analyze', label: '人物与大纲', state: 'done' }] })
  send({ type: 'end', status: 'done' })
  controller.close()
  await screen.findByText('风铃')
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2), { timeout: 2000 })
  send({ type: 'snapshot', steps: [{ key: 'script', label: '分集正文', state: 'doing', detail: '第 1/1 集' }] })
  await screen.findByText(/上一步.*人物与大纲/)
  expect(screen.queryByText('风铃')).not.toBeNull()
  send({ type: 'delta', text: '{"script":"铃声响起' })
  await screen.findByText('铃声响起')
  expect(screen.queryByText('风铃')).toBeNull()
  controller.error(new TypeError('网络中断'))
  await screen.findByText(/正在重连/)
  expect(view.container.textContent).toContain('铃声响起')
  view.rerender(<TaskGenProgress task={{ ...task, id: 'different' }} title="剧本分析" fallbackStage="分析中" />)
  expect(view.container.textContent).not.toContain('铃声响起')
})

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
  send({ type: 'thinking', thinking: true })
  await screen.findByText('模型已接收')
  send({ type: 'delta', text: '<think>内部过程</think>{"characters":[{"name":"林川","bio":"第一稿' })
  await screen.findByText('第一稿')
  expect(screen.queryByText('模型已接收')).toBeNull()
  expect(view.container.textContent).not.toMatch(/排队中|内部过程|characters/)
  send({ type: 'attempt', label: '自动重试' })
  send({ type: 'delta', text: '{"characters":[{"name":"林川","bio":"新稿' })
  await screen.findByText('新稿')
  expect(screen.queryByText('第一稿')).toBeNull()
  view.rerender(<TaskGenProgress {...props} stopping />)
  expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(true)
  expect(screen.queryByText('新稿')).toBeNull()
})
