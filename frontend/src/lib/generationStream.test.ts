// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  JsonArrayItems, ThinkFilter, applyStep, comfyProgressView, comfySegmentLabel, friendlyComfyStage,
  analysisPreview, parseSseBuffer, partialStringValue, stepsForTask, streamPost, stripThinking, subscribeTaskLive,
} from './generationStream'
import type { Task } from './types'

afterEach(() => {
  vi.restoreAllMocks()
})

describe('思考内容不显示', () => {
  it('标签被切成两段也能滤掉', () => {
    const f = new ThinkFilter()
    const out = ['<thi', 'nk>先想想', '</thi', 'nk>\n第一镜', '：林川<', '进门'].map((p) => f.feed(p)).join('') + f.flush()
    expect(out).toBe('第一镜：林川<进门')
  })
  it('没闭合的思考到最后也不放出', () => {
    expect(stripThinking('正文<think>想一半')).toBe('正文')
    expect(stripThinking('<think>a</think>\nB')).toBe('B')
  })
})

describe('剧本分析实时预览', () => {
  it('半截角色、场景、道具和分集只展示可读字段，补齐后不重复', () => {
    const start = '{"title":"夜班","summary":{"one_sentence_story":"等一班车。"},"characters":[{"name":"程一","bio":"等车'
    expect(analysisPreview(start, 'analyze').items.at(-1)).toEqual({ title: '角色 · 程一', body: '等车' })
    const rest = '的人","aliases":["司机"]}],"scenes":[{"name":"站台"}],"props":[{"name":"车票"}],"episodes":[{"index":2,"title":"路口","synopsis":"灯灭'
    const preview = analysisPreview(start + rest, 'analyze')
    expect(preview.items.map(row => row.title)).toEqual(['夜班', '角色 · 程一', '场景 · 站台', '道具 · 车票', '第 2 集 · 路口'])
    expect(preview.items[0].body).toContain('等一班车。')
    expect(preview.items.at(-1)?.body).toBe('灯灭')
    expect(preview.text).toBe('')
  })
  it('逐集正文解码换行、引号和分段转义，绝不把 JSON 或未知字段直接放进预览', () => {
    const raw = '{"script":"甲：\\"走\\"\\n\\u4e'
    expect(analysisPreview(raw, 'script').text).toBe('甲："走"\n')
    expect(analysisPreview(raw + '59"}', 'script').text).toBe('甲："走"\n乙')
    expect(analysisPreview('{"source":"原文定位","reasoning":"隐藏"}', 'analyze')).toEqual({ text: '', items: [] })
    expect(analysisPreview('["中途的 JSON', '').text).toBe('')
    expect(analysisPreview('车停在桥上。', 'read').text).toBe('车停在桥上。')
  })
})

describe('半截 JSON 逐条出卡片', () => {
  it('写完一条出一条，转义和字符串里的括号不影响', () => {
    const text = '{"shots":[{"body":"林川说\\"走\\"}"},{"body":"苏晚[抬头]"},{"body":"半'
    const items = new JsonArrayItems('shots')
    const got: unknown[] = []
    for (let i = 0; i < text.length; i += 5) got.push(...items.feed(text.slice(i, i + 5)))
    expect(got).toEqual([{ body: '林川说"走"}' }, { body: '苏晚[抬头]' }])
    expect(items.feed('截"}]}')).toEqual([{ body: '半截' }])
    expect(items.state).toBe('closed')
  })
  it('读出正在写的字段', () => {
    expect(partialStringValue('{"shots":[{"body":"一"},{"body":"林川\\n推门\\u8fdb', 'body')).toBe('林川\n推门进')
    expect(partialStringValue('{}', 'body')).toBeNull()
  })
})

describe('SSE 解析', () => {
  it('跨段的事件留到下一次，注释行忽略', () => {
    const first = parseSseBuffer('data: {"type":"delta","text":"你"}\n\n: keep-alive\n\ndata: {"type":"del')
    expect(first.events).toEqual([{ type: 'delta', text: '你' }])
    const second = parseSseBuffer(first.rest + 'ta","text":"好"}\n\n')
    expect(second.events).toEqual([{ type: 'delta', text: '好' }])
    expect(second.rest).toBe('')
  })

  it('streamPost 边收边回调，done 收尾；思考不进正文', async () => {
    const body = [
      { type: 'meta', session_id: 's1' },
      { type: 'step', key: 'write', label: '写故事', state: 'doing' },
      { type: 'thinking' },
      { type: 'delta', text: '<think>不显示</think>\n从前' },
      { type: 'delta', text: '有座山' },
      { type: 'done' },
    ].map((e) => `data: ${JSON.stringify(e)}\n\n`).join('')
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(body, { headers: { 'Content-Type': 'text/event-stream' } }))
    const deltas: string[] = []
    const steps: string[] = []
    let thinking = 0
    const out = await streamPost('/projects/p1/ideate/stream', { idea: '山' }, {
      onDelta: (t) => deltas.push(t),
      onStep: (s) => steps.push(`${s.key}:${s.state}`),
      onThinking: () => { thinking++ },
    })
    expect(deltas.join('')).toBe('从前有座山')
    expect(out).toEqual({ status: 'done', text: '从前有座山', error: null })
    expect(steps).toEqual(['write:doing'])
    expect(thinking).toBeGreaterThan(0)
  })

  it('用户停止：返回已写好的部分，不抛错', async () => {
    const ctrl = new AbortController()
    ctrl.abort()
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new DOMException('aborted', 'AbortError'))
    const out = await streamPost('/x', {}, {}, ctrl.signal)
    expect(out.status).toBe('stopped')
  })

  it('后台任务没有看板接口时返回 absent', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{"detail":"Not Found"}', { status: 404 }))
    await expect(subscribeTaskLive('t1', {})).resolves.toBe('absent')
  })
})

describe('步骤条', () => {
  it('按现在的 stage 文案推出步骤（不用改后端）', () => {
    const steps = stepsForTask({ task_type: 'generate_storyboard', stage: '正在拆镜 第 3/12 段 · 预计约 60 秒', status: 'running' })
    expect(steps?.map((s) => s.state)).toEqual(['done', 'doing', 'todo'])
    const official = stepsForTask({ task_type: 'generate_clip_prompt', stage: '正在按官方模式写英文提示词 1/2', status: 'running' })
    expect(official?.[0]).toMatchObject({ label: '写英文稿（官方模式）', state: 'doing' })
    const done = stepsForTask({ task_type: 'analyze_script', stage: '分析完成：3 集', status: 'succeeded' })
    expect(done?.every((s) => s.state === 'done')).toBe(true)
    expect(stepsForTask({ task_type: 'render_fragment', stage: '', status: 'running' })).toBeNull()
  })
  it('进入新的一步：前面进行中的记完成、没碰过的记跳过', () => {
    const steps = applyStep(
      [{ key: 'a', label: 'A', state: 'doing' }, { key: 'b', label: 'B', state: 'todo' }, { key: 'c', label: 'C', state: 'todo' }],
      { key: 'c' },
    )
    expect(steps.map((s) => s.state)).toEqual(['done', 'skipped', 'doing'])
  })
})

describe('出片四段进度', () => {
  it('两段采样叫低采样 / 高采样', () => {
    expect(comfySegmentLabel(0, 2)).toBe('低采样')
    expect(comfySegmentLabel(1, 2)).toBe('高采样')
    expect(friendlyComfyStage('第 2 段采样 5/8 步', 2)).toBe('高采样 5/8 步')
    expect(friendlyComfyStage('第 2 段采样 5/8 步', 3)).toBe('第 2 段采样 5/8 步')
  })
  it('高采样 5/8 步 + 预计还要约 2 分钟', () => {
    const task = {
      id: 'c1', domain: 'comfyui', task_type: 'generate', status: 'awaiting_poll', progress: 70,
      stage: '第 2 段采样 5/8 步', error: null, payload: {}, asset_ids: [],
      result: { progress_phase: { kind: 'sample', index: 1, count: 2, k: 5, n: 8 }, progress_eta_sec: 120, progress_eta_at: 1 },
      created_at: null, started_at: null, finished_at: null,
    } as Task
    const view = comfyProgressView(task, [task], 1_000_000)
    expect(view?.headline).toBe('高采样 5/8 步')
    expect(view?.eta).toBe('预计还要约 2 分钟')
    expect(view?.steps.map((s) => `${s.label}:${s.state}`)).toEqual(['准备:done', '低采样:done', '高采样:doing', '解码合成:todo'])
    expect(view?.steps[2].detail).toBe('5/8 步')
    expect(view?.percent).toBe(70)
  })
})
