// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { CanvasAgentPanel } from './ProjectCanvas'

afterEach(cleanup)

it('keeps quick generation available after chatting and preserves the creative request', () => {
  const callbacks = { ...props(), input: '雨夜送信，5秒，无对白' }
  const view = render(<CanvasAgentPanel {...callbacks} />)
  fireEvent.click(screen.getByText('快捷生成'))
  fireEvent.click(screen.getByRole('button', { name: '单人表演' }))
  expect(callbacks.onInput).toHaveBeenCalledWith(expect.stringContaining('$快捷生成 $一键出片'))
  expect(callbacks.onInput).toHaveBeenCalledWith(expect.stringContaining(callbacks.input))
  expect(callbacks.onSend).not.toHaveBeenCalled()
  expect(screen.getByRole('button', { name: '人物设定' })).toBeTruthy()
  const firstDraft = callbacks.onInput.mock.calls[0][0]
  view.rerender(<CanvasAgentPanel {...callbacks} input={firstDraft} />)
  fireEvent.click(screen.getByRole('button', { name: '双人对白' }))
  const switchedDraft = callbacks.onInput.mock.calls[1][0]
  expect(switchedDraft).toContain(callbacks.input)
  expect(switchedDraft).not.toContain('按单人表演方案')
})

function props() {
  return {
    messages: [{ id: 'reply', role: 'assistant' as const, text: '已调整', undo: { before: '{}', after: '{}', inputRevision: 0 } }],
    input: '调整画布', busy: false, busyText: '', expanded: false,
    onInput: vi.fn(), onSend: vi.fn(), onView: vi.fn(), onUndo: vi.fn(),
    onToggleExpanded: vi.fn(), onClose: vi.fn(),
  }
}

it('lets Chinese composition and Shift+Enter finish without sending', () => {
  const callbacks = props()
  render(<CanvasAgentPanel {...callbacks} />)
  const input = screen.getByRole('textbox')
  fireEvent.compositionStart(input)
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(callbacks.onSend).not.toHaveBeenCalled()
  fireEvent.compositionEnd(input)
  fireEvent.keyDown(input, { key: 'Enter', shiftKey: true })
  expect(callbacks.onSend).not.toHaveBeenCalled()
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(callbacks.onSend).toHaveBeenCalledOnce()
})

it('blocks sends and undo while running but allows drafting', () => {
  const callbacks = props()
  render(<CanvasAgentPanel {...callbacks} busy />)
  fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' })
  fireEvent.click(screen.getByRole('button', { name: '撤销这一轮' }))
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '下一步' } })
  expect(callbacks.onSend).not.toHaveBeenCalled()
  expect(callbacks.onUndo).not.toHaveBeenCalled()
  expect(callbacks.onInput).toHaveBeenCalledWith('下一步')
})

it('preserves reading position until the user returns to the bottom', () => {
  const callbacks = props()
  const view = render(<CanvasAgentPanel {...callbacks} />)
  const list = view.container.querySelector('.sf-agent-messages') as HTMLDivElement
  Object.defineProperties(list, { scrollHeight: { value: 1000 }, clientHeight: { value: 200 } })
  list.scrollTop = 100
  fireEvent.scroll(list)
  view.rerender(<CanvasAgentPanel {...callbacks} busy />)
  expect(list.scrollTop).toBe(100)
  list.scrollTop = 800
  fireEvent.scroll(list)
  view.rerender(<CanvasAgentPanel {...callbacks} busy busyText="正在整理节点" />)
  expect(list.scrollTop).toBe(1000)
})

it('shows the live analysis in the assistant without keeping raw JSON in the conversation', async () => {
  const snapshot = {
    type: 'snapshot', steps: [{ key: 'script', label: '分集正文', state: 'doing' }],
    text: '{"script":"小禾把票递给程一。',
  }
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(`data: ${JSON.stringify(snapshot)}\n\n`))
  try {
    const callbacks = props()
    const view = render(<CanvasAgentPanel {...callbacks} busy analysisTaskId="script-task" />)
    await screen.findByText('小禾把票递给程一。')
    expect(view.container.textContent).not.toContain('"script"')
    view.rerender(<CanvasAgentPanel {...callbacks} />)
    expect(screen.queryByText('小禾把票递给程一。')).toBeNull()
  } finally {
    fetch.mockRestore()
  }
})
