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

  it('keeps workspace clips and unrelated node types out of the media composer', () => {
    const text = node('source', 'prompt', '开场')
    const clip = node('target', 'video_generation')
    clip.data.workspace_id = 'workspace'
    expect(sources([text, clip], [['source', 'target']])).toEqual([])
    expect(sources([text, node('target', 'prompt')], [['source', 'target']])).toEqual([])
  })
})
