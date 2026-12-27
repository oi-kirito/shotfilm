// @vitest-environment jsdom
import type { Edge } from '@xyflow/react'
import { describe, expect, it } from 'vitest'
import { canvasTextSources, type FlowNode } from './ProjectCanvas'

function node(id: string, nodeType: FlowNode['data']['nodeType'], prompt = '', label = ''): FlowNode {
  return { id, type: 'canvasNode', position: { x: 0, y: 0 }, data: { nodeType, prompt, label } }
}

function sources(nodes: FlowNode[], links: [string, string][]) {
  const edges: Edge[] = links.map(([source, target]) => ({ id: source + target, source, target }))
  return canvasTextSources('target', new Map(nodes.map(n => [n.id, n])), edges)
}

describe('canvas media prompt sources', () => {
  it.each(['video_generation', 'audio_generation'] as const)('previews upstream text separately from %s edits', type => {
    const text = node('text', 'prompt', '  雨夜\n雷声  ', '开场')
    const target = node('target', type, '缓慢')
    const links: [string, string][] = [['text', 'target']]
    expect(sources([text, target], links)).toEqual([{ id: 'text', label: '开场', text: '雨夜\n雷声' }])
    text.data.prompt = '  '
    expect(sources([text, target], links)).toEqual([])
    expect(target.data.prompt).toBe('缓慢')
  })

  it('follows runtime parent order and deduplicates shared or repeated text across branches', () => {
    const nodes = [
      node('target', 'video_generation'),
      node('first', 'prompt', '同一段', '旧稿'),
      node('second', 'prompt', ' 同一段 ', '新稿'),
      node('image', 'image_generation', '只属于图像'),
      node('shared', 'prompt', '背景', '场景'),
    ]
    expect(sources(nodes, [
      ['first', 'target'], ['image', 'target'], ['shared', 'first'],
      ['second', 'image'], ['shared', 'second'],
    ])).toEqual([
      { id: 'second', label: '新稿', text: '同一段' },
      { id: 'shared', label: '场景', text: '背景' },
    ])
  })

  it('keeps this shot’s script and skips the scripts behind the previous video, audio and reference sheet', () => {
    const nodes = [
      node('target', 'video_generation'), node('prev', 'video_generation'),
      node('audio', 'audio_generation'), node('sheet', 'image_generation'),
      node('stale', 'prompt', '林老头：任务交给你。'), node('now', 'prompt', '乘客转身。'),
    ]
    const edges = ['prev', 'sheet', 'audio'].flatMap((source, i) => [
      { id: source, source: 'stale', target: source },
      { id: source + 'out', source, target: 'target', data: { role: ['tail_frame', 'reference', ''][i] } },
    ])
    expect(canvasTextSources('target', new Map(nodes.map(n => [n.id, n])), [
      ...edges, { id: 'text', source: 'now', target: 'target' },
    ])).toEqual([{ id: 'now', label: '提示词', text: '乘客转身。' }])
  })

  it('shows the supplied text on a connected image without copying it into the editable prompt', () => {
    const text = node('source', 'prompt', '老街下雨。', '画面')
    const image = node('target', 'image_generation')
    expect(sources([text, image], [['source', 'target']])).toEqual([
      { id: 'source', label: '画面', text: '老街下雨。' },
    ])
    expect(image.data.prompt).toBe('')
  })

  it('does not borrow old dialogue when using a captured frame for another image', () => {
    const frame = node('frame', 'image_generation')
    frame.data.asset_id = 'saved-frame'
    frame.data.params = { size: '原帧' }
    const nodes = [
      node('old', 'prompt', '上一镜的台词'), node('previous', 'video_generation'),
      frame, node('target', 'image_generation'), node('new', 'prompt', '站台空镜'),
    ]
    expect(sources(nodes, [
      ['old', 'previous'], ['previous', 'frame'], ['frame', 'target'], ['new', 'target'],
    ]).map(s => s.text)).toEqual(['站台空镜'])
  })

  it('keeps workspace clips and unrelated node types out of the media composer', () => {
    const text = node('source', 'prompt', '开场')
    const clip = node('target', 'video_generation')
    clip.data.workspace_id = 'workspace'
    expect(sources([text, clip], [['source', 'target']])).toEqual([])
    expect(sources([text, node('target', 'prompt')], [['source', 'target']])).toEqual([])
  })
})
