import { describe, expect, it } from 'vitest'
import type { CanvasAgentAction } from './types'
import { buildProductionNodes } from './productionWorkflow'

const action: Extract<CanvasAgentAction, { type: 'create_workflow' }> = {
  type: 'create_workflow', name: '送信', image_prompt: '', video_prompt: '',
  params: { image_model: '__comfy_workflow__:qwen', video_model: '__comfy_workflow__:h3', connection_pool: 'remote' },
  production_assets: [
    { key: 'woman', kind: 'character', label: '女子', image_prompt: 'portrait' },
    { key: 'street', kind: 'scene', label: '老街', image_prompt: 'empty street' },
  ],
  shots: [1, 2].map((i) => ({ label: `镜${i}`, duration: 5, lyrics: '', image_prompt: `frame ${i}`, reference_keys: ['woman', 'street'], video_prompt: `H3 shot ${i}` })),
}
const workflows = [{ id: 'qwen', output_type: 'image' }, { id: 'h3', output_type: 'video' }]

describe('production workflow dependencies', () => {
  it.each([true, false, undefined])('carries the audio setting %s onto video shots only', (generate_audio) => {
    const nodes = buildProductionNodes({ ...action, params: { ...action.params, generate_audio } },
      'test', { x: 0, y: 0 }, workflows)
    for (const node of nodes) {
      expect(node.data.params?.generate_audio).toBe(node.type === 'video_generation' ? generate_audio : undefined)
    }
  })

  it('passes a tail frame only for an explicit continuation', () => {
    const [first, second] = action.shots!
    const nodes = buildProductionNodes({ ...action, shots: [first, { ...second, continuity_reference: true }] },
      'test', { x: 0, y: 0 }, workflows)
    expect(nodes.find((n) => n.id === 'frame-2-test')).toBeUndefined()
    expect(nodes.find((n) => n.id === 'video-2-test')?.data.production_inputs).toEqual([
      { source: 'asset-woman-test', role: 'reference' },
      { source: 'asset-street-test', role: 'reference' },
      { source: 'video-1-test', role: 'tail_frame' },
    ])
  })
  it('uses locked assets as direct video references without synthesizing shot frames', () => {
    const nodes = buildProductionNodes(action, 'test', { x: 0, y: 0 }, workflows)
    expect(nodes).toHaveLength(5)
    const videos = nodes.filter((n) => n.type === 'video_generation')
    expect(videos.map((n) => n.data.production_inputs)).toEqual([1, 2].map(() => [
      { source: 'asset-woman-test', role: 'reference' },
      { source: 'asset-street-test', role: 'reference' },
    ]))
    expect(nodes.filter((n) => n.type === 'image_generation').map((n) => n.id)).toEqual([
      'asset-woman-test', 'asset-street-test',
    ])
    expect(videos[1].data.workflow_id).toBe('h3')
    expect(videos[1].data.params?.reference_scope).toBe('direct')
    expect(nodes.at(-1)?.data.production_inputs).toEqual([{ source: 'video-1-test' }, { source: 'video-2-test' }])
    expect(nodes.filter((n) => n.type === 'image_generation').map((n) => n.data.workflow_id)).toEqual(['qwen', 'qwen'])
  })
  it('rejects broken references before creating a partial workflow', () => {
    expect(() => buildProductionNodes({ ...action, shots: [{ ...action.shots![0], reference_keys: ['missing'] }] }, 'test', { x: 0, y: 0 }, workflows)).toThrow('参考资产')
  })
  it('does not send an image workflow to the video executor', () => {
    expect(() => buildProductionNodes({ ...action, params: { ...action.params, video_model: '__comfy_workflow__:qwen' } }, 'test', { x: 0, y: 0 }, workflows)).toThrow('视频工作流不可用')
  })
})
