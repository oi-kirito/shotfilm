// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import type { Task } from '../lib/types'
import { ToastProvider } from '../lib/store'
import TaskCard from './TaskCard'

afterEach(cleanup)

it('does not present undecidable quality as a visual pass', () => {
  const task = {
    id: 't1', domain: 'comic', task_type: 'auto_episode', status: 'succeeded',
    progress: 100, stage: '已生成', error: null, payload: {}, asset_ids: [],
    result: { quality_reviews: {
      c1: { status: 'pending_review', label: '分镜 1', reason: '跨镜衔接待复核' },
      c2: { status: 'passed', label: '分镜 2' },
    } },
    created_at: null, started_at: null, finished_at: null,
  } as Task
  render(<ToastProvider><TaskCard task={task} /></ToastProvider>)
  expect(screen.getByText('1 项画面待复核')).toBeTruthy()
  expect(screen.getByText(/分镜 1：跨镜衔接待复核/)).toBeTruthy()
})

it('distinguishes the single-shot coordinator from its actual render worker', () => {
  const task = {
    id: 'coordinator', domain: 'comic', task_type: 'render_episode', status: 'awaiting_poll',
    progress: 10, stage: null, error: null, asset_ids: [], payload: { fragment_ids: ['f12'] },
    result: { render_children: { c12: 'worker' } },
    created_at: null, started_at: null, finished_at: null,
  } as Task
  render(<ToastProvider><TaskCard task={task}
    episodeLabel="第 2 集 · 第三口棺"
    shots={{ f12: { index: 12, title: '堂前呈状' } }}
  /></ToastProvider>)
  expect(screen.getByText('第 2 集 · 第 12 镜 · 调度')).toBeTruthy()
})
