// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { ApiError, api, get, patch, post } from '../lib/api'
import { useAsk } from '../lib/store'
import type { Episode } from '../lib/types'
import EpisodeContinuationModal from './EpisodeContinuationModal'

vi.mock('../lib/api', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/api')>(), api: vi.fn(), get: vi.fn(), post: vi.fn(), patch: vi.fn(async () => ({})),
}))
const toast = vi.hoisted(() => ({ ok: vi.fn(), warn: vi.fn() }))
vi.mock('../lib/store', () => ({ useAsk: vi.fn(), useToast: () => toast }))

const last: Episode = {
  id: 'ep3', index: 3, project_id: 'p', title: '旧集', synopsis: null,
  script_text: '旧正文', status: 'pending', created_at: null,
}

function open(config = {}, script = Promise.resolve({ raw_text: '', episodes: [last] })) {
  vi.mocked(get).mockResolvedValueOnce({ project: { config } }).mockReturnValueOnce(script)
  const confirm = vi.fn().mockResolvedValue(true)
  vi.mocked(useAsk).mockReturnValue({ confirm, prompt: vi.fn(), choose: vi.fn() })
  const callbacks = { onClose: vi.fn(), onAdded: vi.fn(), onEpisodesRefreshed: vi.fn() }
  render(<EpisodeContinuationModal projectId="p" lastEpisode={last} {...callbacks} />)
  return { ...callbacks, confirm }
}

function fill(label: string | RegExp, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } })
}

afterEach(() => {
  cleanup()
  vi.resetAllMocks()
})

it('parses pasted material into several editable scripts before saving', async () => {
  const { confirm, onClose } = open()
  const text = '第4集 旧案\n继续调查\n第5集 信封\n发现证据'
  /* 解析走 api(...)（带 signal，可停止）；追加走 post */
  vi.mocked(api).mockResolvedValueOnce({ episodes: [
    { title: '旧案', script_text: '继续调查' }, { title: '信封', script_text: '发现证据' },
  ] })
  fill('下一部分的内容', text)
  fireEvent.click(screen.getByRole('button', { name: '解析成分集' }))
  await screen.findByLabelText('第 4 集 · 旧案')
  fill('第 5 集 · 信封', '我修改的正文')
  expect(screen.getByRole('button', { name: '追加 2 集' })).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: '取消' }))
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce())
  expect(confirm).toHaveBeenCalledOnce()
  expect(api).toHaveBeenCalledOnce()
  expect(vi.mocked(api).mock.calls[0][0]).toBe('/projects/p/episodes/parse')
  expect(vi.mocked(api).mock.calls[0][1]).toMatchObject({ method: 'POST', body: { text } })
})

it('retains the paste after parse failure and edited scripts after a stale save', async () => {
  const { onAdded } = open()
  const fourth = { ...last, id: 'ep4', index: 4 }
  const fifth = { ...last, id: 'ep5', index: 5 }
  vi.mocked(api).mockRejectedValueOnce(new ApiError(502, '解析失败'))
    .mockResolvedValueOnce({ episodes: [{ title: '新线索', script_text: '剧本正文' }] })
  vi.mocked(post).mockRejectedValueOnce(new ApiError(409, '分集变化'))
    .mockResolvedValueOnce({ episodes: [fifth], import_parts: [] })
  vi.mocked(get).mockResolvedValueOnce({ items: [last, fourth] })
  fill('下一部分的内容', '继续调查')
  fireEvent.click(screen.getByRole('button', { name: '解析成分集' }))
  expect((await screen.findByRole('alert')).textContent).toContain('解析失败')
  expect(screen.getByDisplayValue('继续调查')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: '解析成分集' }))
  await screen.findByLabelText('第 4 集 · 新线索')
  fill('第 4 集 · 新线索', '手写正文')
  fireEvent.click(screen.getByRole('button', { name: '追加 1 集' }))
  await screen.findByLabelText('第 5 集 · 新线索')
  expect(screen.getByText(/共 2 集/)).toBeTruthy()
  expect(screen.getByDisplayValue('手写正文')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: '追加 1 集' }))
  await waitFor(() => expect(onAdded).toHaveBeenCalledWith([fifth]))
  expect(post).toHaveBeenLastCalledWith('/projects/p/episodes/append', {
    episodes: [{ title: '新线索', script_text: '手写正文' }], last_episode_id: 'ep4',
    import_part: { chars: 4, head: '继续调查', label: '继续调查', chapters: [] },
  })
})

it('restores removed episodes in order while retaining edits made before and after removal', async () => {
  const { onAdded } = open()
  const originals = ['雨夜', '车站', '来信', '重逢'].map(title => ({ title, script_text: title + '的正文' }))
  vi.mocked(api).mockResolvedValueOnce({ episodes: originals })
  vi.mocked(post).mockResolvedValueOnce({ episodes: [{ ...last, index: 4, id: 'ep4' }], import_parts: [] })
  fill('下一部分的内容', '后续章节')
  fireEvent.click(screen.getByRole('button', { name: '解析成分集' }))
  await screen.findByLabelText('第 5 集标题')
  fill('第 5 集标题', '离站')
  fill('第 5 集 · 离站', '末班车已经开走。')
  const remove = (offset: number) => fireEvent.click(screen.getAllByRole('button', { name: '移出本次导入' })[offset])
  const undo = () => fireEvent.click(screen.getByRole('button', { name: '撤销移除' }))
  remove(1)
  remove(2)
  fill('第 4 集 · 雨夜', '雨停了。')
  undo()
  expect(screen.getByLabelText('第 6 集 · 重逢')).toBeTruthy()
  undo()
  expect(screen.getByDisplayValue('末班车已经开走。')).toBeTruthy()
  expect(screen.queryByRole('button', { name: '撤销移除' })).toBeNull()
  remove(2)
  fireEvent.click(screen.getByRole('button', { name: '追加 3 集' }))
  await waitFor(() => expect(onAdded).toHaveBeenCalledOnce())
  expect(post).toHaveBeenCalledWith('/projects/p/episodes/append', {
    last_episode_id: last.id,
    episodes: [{ title: '雨夜', script_text: '雨停了。' }, { title: '离站', script_text: '末班车已经开走。' }, originals[3]],
    import_part: { chars: '雨停了。末班车已经开走。重逢的正文'.length, head: '', label: '雨夜', chapters: [] },
  })
  expect(api).toHaveBeenCalledOnce()
})

it('warns when a legacy server saves episodes but cannot save the import history', async () => {
  const { onAdded } = open()
  const episode = { ...last, index: 4, id: 'ep4' }
  vi.mocked(api).mockResolvedValueOnce({ episodes: [episode] })
  vi.mocked(post).mockResolvedValueOnce({ episodes: [episode] })
  vi.mocked(get).mockResolvedValueOnce({ project: { config: { import_parts: [{ label: '已有记录' }] } } })
  vi.mocked(patch).mockRejectedValueOnce(new ApiError(503, '保存失败'))
  fill('下一部分的内容', '第四章 雪夜')
  fireEvent.click(screen.getByRole('button', { name: '解析成分集' }))
  fireEvent.click(await screen.findByRole('button', { name: '追加 1 集' }))
  await waitFor(() => expect(onAdded).toHaveBeenCalledWith([episode]))
  expect(patch).toHaveBeenCalledWith('/projects/p', { config: { import_parts: [
    { label: '已有记录' }, expect.objectContaining({ from: 4, to: 4, label: '第四章 雪夜' }),
  ] } })
  expect(post).toHaveBeenCalledOnce()
  expect(toast.warn).toHaveBeenCalledWith(expect.stringMatching(/已追加 1 集.*导入进度/))
})

it('keeps newly saved episodes when the opening snapshot arrives after a failed list refresh', async () => {
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  open({}, pending.then(() => ({ raw_text: '旧稿', episodes: [last] })))
  vi.mocked(get).mockRejectedValueOnce(new ApiError(503, '刷新失败'))
  const script = '等到末班车驶过了山口，她才从长椅上站起来。'
  const added = { ...last, id: 'ep4', index: 4, title: '车站', script_text: script }
  vi.mocked(api).mockResolvedValueOnce({ episodes: [added] })
  vi.mocked(post).mockResolvedValueOnce({ episodes: [added], import_parts: [{ label: '车站', from: 4, to: 4 }] })
  fill('下一部分的内容', '第一章 车站\n' + '雨'.repeat(7000) + '\n第二章 清晨\n' + '灯'.repeat(7000))
  fireEvent.click(screen.getByRole('button', { name: /按章节自动切分/ }))
  fireEvent.click(screen.getByRole('button', { name: '解析成分集' }))
  fireEvent.click(await screen.findByRole('button', { name: '追加 1 集，继续下一段' }))
  await screen.findByLabelText('下一部分的内容')
  await act(async () => release())
  expect(screen.getByText(/共 2 集.*上次导入：车站/)).toBeTruthy()
  fill('下一部分的内容', script)
  expect(screen.getByRole('alert').textContent).toContain('已经出现在已导入的剧本里')
})

it('p12: editing keeps the text and shows the cost note', async () => {
  open()
  fill('下一部分的内容', '第一段内容')
  fill('下一部分的内容', '第一段内容，改了一个字')
  expect(screen.getByDisplayValue('第一段内容，改了一个字')).toBeTruthy()
  expect(screen.getByText(/解析成分集」会调用一次文本模型/)).toBeTruthy()
})

it('lets the user keep the complete source when an old import record flags the first chapter', async () => {
  const chapter = '第三章 雨夜\n她在月台上一直等到灯灭，才发现手里的车票已经过期。'
  const source = chapter + '\n\n第四章 天明\n远处传来第一班火车的声音。'
  const { confirm } = open({ import_parts: [{
    head: '', chapters: ['她在月台上一直等到灯灭才发现手里的车票已经过期'], from: 2, to: 3, label: '雨夜',
  }] })
  confirm.mockResolvedValueOnce(false)
  fill('下一部分的内容', source)
  const parse = await screen.findByRole('button', { name: '按完整原文解析' })
  fireEvent.click(parse)
  await waitFor(() => expect(confirm).toHaveBeenCalledOnce())
  expect(api).not.toHaveBeenCalled()
  expect((screen.getByLabelText('下一部分的内容') as HTMLTextAreaElement).value).toBe(source)
  vi.mocked(api).mockResolvedValueOnce({ episodes: [{ title: '雨夜', script_text: source }] })
  fireEvent.click(parse)
  await screen.findByLabelText('第 4 集标题')
  expect(api).toHaveBeenCalledOnce()
  expect(vi.mocked(api).mock.calls[0][1]?.body).toEqual({ text: source })
})
