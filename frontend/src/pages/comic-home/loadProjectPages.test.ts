import { beforeEach, expect, it, vi } from 'vitest'
import { get } from '../../lib/api'
import type { Project } from '../../lib/types'
import { loadProjectPages } from './loadProjectPages'

vi.mock('../../lib/api', () => ({ get: vi.fn() }))

const fetchPage = vi.mocked(get)
const running = () => true
const rows = (start: number, count: number): Project[] =>
  Array.from({ length: count }, (_, i) => ({
    id: String(start + i), title: '项目' + (start + i), type: 'comic', status: 'active',
    prod_style: '3d', shot_tier: 15, description: null, cover_url: null, config: {},
    comic_card: null, created_at: null, updated_at: null,
  }))

beforeEach(() => {
  fetchPage.mockReset()
})

it('loads all projects in server order and keeps the original first request', async () => {
  fetchPage.mockResolvedValueOnce({ items: rows(0, 100), total: 203 })
    .mockResolvedValueOnce({ items: rows(100, 100), total: 203 })
    .mockResolvedValueOnce({ items: rows(200, 3), total: 203 })
  expect(await loadProjectPages([], running)).toEqual({ items: rows(0, 203), total: 203 })
  expect(fetchPage.mock.calls).toEqual([
    ['/projects', { limit: 100 }],
    ['/projects', { limit: 100, offset: 100 }],
    ['/projects', { limit: 100, offset: 200 }],
  ])
})

it('refreshes reordered first-page cards and reuses the complete tail without mutating the cache', async () => {
  const cached = rows(0, 110)
  const fresh = rows(0, 100).reverse()
  fresh[0].title = '新标题'
  fetchPage.mockResolvedValueOnce({ items: fresh, total: 110 })
  const result = await loadProjectPages(cached, running)
  expect(result).toEqual({ items: [...fresh, ...cached.slice(100)], total: 110 })
  expect(result.items[100]).toBe(cached[100])
  expect(cached).toEqual(rows(0, 110))
  expect(fetchPage).toHaveBeenCalledTimes(1)
})

it.each<[string, Project[]]>([
  ['incomplete cache', rows(0, 105)],
  ['deleted project', rows(0, 111)],
  ['changed page membership', rows(1, 110)],
  ['duplicate cache entry', [...rows(0, 109), ...rows(0, 1)]],
])('reloads the tail on %s', async (_, cached) => {
  fetchPage.mockResolvedValueOnce({ items: rows(0, 100), total: 110 })
    .mockResolvedValueOnce({ items: rows(100, 10), total: 110 })
  expect(await loadProjectPages(cached, running)).toEqual({ items: rows(0, 110), total: 110 })
  expect(fetchPage).toHaveBeenCalledTimes(2)
})

it.each([undefined, -1, Infinity, NaN, 1.5])('supports legacy or invalid total %s without requesting offsets', async total => {
  fetchPage.mockResolvedValueOnce({ items: rows(0, 100), count: 234, total })
  expect(await loadProjectPages(rows(0, 234), running)).toEqual({ items: rows(0, 100), total: 100 })
  expect(fetchPage).toHaveBeenCalledTimes(1)
})

it('advances by raw row counts even when concurrent edits move a project across pages', async () => {
  fetchPage.mockResolvedValueOnce({ items: rows(0, 100), total: 203 })
    .mockResolvedValueOnce({ items: rows(99, 100), total: 203 })
    .mockResolvedValueOnce({ items: rows(199, 3), total: 203 })
  expect(await loadProjectPages([], running)).toEqual({ items: rows(0, 202), total: 203 })
  expect(fetchPage).toHaveBeenLastCalledWith('/projects', { limit: 100, offset: 200 })
})

it.each([
  { kind: 'empty', items: [] },
  { kind: 'repeated', items: rows(0, 100) },
  { kind: 'invalid', items: [null, {}, { id: '' }] },
])('stops on a $kind page with no new IDs', async ({ items }) => {
  fetchPage.mockResolvedValueOnce({ items: rows(0, 100), total: 500 })
    .mockResolvedValueOnce({ items, total: 500 })
  expect(await loadProjectPages([], running)).toEqual({ items: rows(0, 100), total: 500 })
  expect(fetchPage).toHaveBeenCalledTimes(2)
})

it('stops at the initial range if new projects keep arriving', async () => {
  fetchPage.mockResolvedValueOnce({ items: rows(0, 100), total: 200 })
    .mockResolvedValueOnce({ items: rows(100, 100), total: 300 })
  expect(await loadProjectPages([], running)).toEqual({ items: rows(0, 200), total: 300 })
  expect(fetchPage).toHaveBeenCalledTimes(2)
})

it('propagates first-page errors but keeps earlier pages on a later failure', async () => {
  const offline = new Error('offline')
  fetchPage.mockRejectedValueOnce(offline)
  await expect(loadProjectPages([], running)).rejects.toBe(offline)
  fetchPage.mockResolvedValueOnce({ items: rows(0, 100), total: 240 })
    .mockResolvedValueOnce({ items: rows(100, 100), total: 240 })
    .mockRejectedValueOnce(offline)
  expect(await loadProjectPages([], running)).toEqual({ items: rows(0, 200), total: 240 })
})

it('does not request another page after being superseded', async () => {
  fetchPage.mockResolvedValueOnce({ items: rows(0, 100), total: 250 })
    .mockResolvedValueOnce({ items: rows(100, 100), total: 250 })
  const keepGoing = vi.fn().mockReturnValueOnce(true).mockReturnValue(false)
  expect(await loadProjectPages([], keepGoing)).toEqual({ items: rows(0, 200), total: 250 })
  expect(fetchPage).toHaveBeenCalledTimes(2)
})
