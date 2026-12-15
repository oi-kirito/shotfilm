// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import GenerationProgress, { elapsedText } from './GenerationProgress'

afterEach(cleanup)

const steps = [
  { key: 'plan', label: '规划整集切点', state: 'done' as const },
  { key: 'split', label: '拆分镜', state: 'doing' as const, detail: '第 3/12 段' },
  { key: 'check', label: '校验保存', state: 'todo' as const },
]

it('生成中：显示步骤、正在写的文字和停止按钮', () => {
  const onStop = vi.fn()
  render(
    <GenerationProgress title="AI 正在拆分镜" status="running" steps={steps} text="第 1 镜：林川推门" percent={42}
      eta="预计还要约 2 分钟" startedAt={Date.now() - 65_000} onStop={onStop} />,
  )
  expect(screen.getByText('拆分镜')).toBeTruthy()
  expect(screen.getByText('第 3/12 段')).toBeTruthy()
  expect(screen.getByText(/第 1 镜：林川推门/)).toBeTruthy()
  expect(screen.getByText('预计还要约 2 分钟')).toBeTruthy()
  expect(screen.getByText(/已用 1 分 0[5-6] 秒/)).toBeTruthy()
  fireEvent.click(screen.getByText('停止'))
  expect(onStop).toHaveBeenCalledTimes(1)
})

it('思考中只显示「正在构思」，不显示思考内容', () => {
  render(<GenerationProgress status="running" thinking text="" />)
  expect(screen.getByText('正在构思…（思考过程不显示）')).toBeTruthy()
})

it('停止后保留已写部分，可以采用', () => {
  const onAdopt = vi.fn()
  render(<GenerationProgress status="stopped" text="从前有座山" onAdopt={onAdopt} adoptLabel="填进原文框" />)
  expect(screen.getByText('已停止，上面是停止前写好的部分（还没有保存）')).toBeTruthy()
  fireEvent.click(screen.getByText('填进原文框'))
  expect(onAdopt).toHaveBeenCalledWith('从前有座山')
  expect(screen.queryByText('停止')).toBeNull()
})

it('逐条出现的卡片；JSON 原文可以不显示', () => {
  render(
    <GenerationProgress status="running" hideText itemsTitle="已拆好的镜头"
      items={[{ title: '镜 1', body: '林川推门' }, { body: '苏晚抬头' }]} text='{"shots":[' />,
  )
  expect(screen.getByText('已拆好的镜头 · 2')).toBeTruthy()
  expect(screen.getByText('镜 1')).toBeTruthy()
  expect(screen.getByText('第 2 条')).toBeTruthy()
  expect(screen.queryByText(/"shots"/)).toBeNull()
})

it('出错时说明原因并能重试；没给进度时是不确定进度条', () => {
  const onRetry = vi.fn()
  const { rerender } = render(<GenerationProgress status="error" error="模型响应超时了" text="半段" onRetry={onRetry} />)
  expect(screen.getByText(/模型响应超时了；已写好的部分保留在上面/)).toBeTruthy()
  fireEvent.click(screen.getByText('重试'))
  expect(onRetry).toHaveBeenCalled()
  rerender(<GenerationProgress status="running" />)
  expect(document.querySelector('.sf-genp-bar.is-indeterminate')).toBeTruthy()
})

it('已用时间文案', () => {
  expect(elapsedText(5_000)).toBe('5 秒')
  expect(elapsedText(65_000)).toBe('1 分 05 秒')
  expect(elapsedText(3_720_000)).toBe('1 小时 02 分')
})
