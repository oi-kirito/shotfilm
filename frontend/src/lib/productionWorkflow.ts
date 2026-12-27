import type { CanvasAgentAction, CanvasGraphNode, CanvasGraphNodeData } from './types'

type Action = Extract<CanvasAgentAction, { type: 'create_workflow' }>
type Workflow = { id: string; output_type: string }
type Input = { source: string; role: 'reference' | 'tail_frame' }

// An explicit reference list fixes picture numbering and prevents unrelated ancestor images leaking in.
export function buildProductionNodes(action: Action, suffix: string, start: { x: number; y: number }, workflows: Workflow[]): CanvasGraphNode[] {
  const assets = action.production_assets || []
  const shots = action.shots || []
  const byKey = new Map(assets.map((asset) => [asset.key, `asset-${asset.key}-${suffix}`]))
  if (!assets.length || byKey.size !== assets.length || !shots.length) throw Error('一键出片需要完整且不重复的角色、场景与分镜')
  for (const shot of shots) {
    if (!shot.reference_keys?.length || shot.reference_keys.length > 8 || shot.reference_keys.some((key) => !byKey.has(key))) {
      throw Error(`分镜「${shot.label}」缺少有效的参考资产`)
    }
  }
  const modelData = (type: 'image' | 'video'): Partial<CanvasGraphNodeData> => {
    const value = String(action.params[`${type}_model`] || action.params.model_str || '')
    const prefix = '__comfy_workflow__:'
    if (!value.startsWith(prefix)) return { model_str: value || undefined }
    const id = value.slice(prefix.length)
    if (!workflows.some((workflow) => workflow.id === id && workflow.output_type === type)) throw Error(`一键出片的${type === 'image' ? '图片' : '视频'}工作流不可用`)
    return { execution_engine: 'comfyui', workflow_id: id, connection_pool: action.params.connection_pool === 'remote' ? 'remote' : 'local' }
  }
  const imageModel = modelData('image')
  const videoModel = modelData('video')
  const ratio = String(action.params.ratio || '16:9')
  const imageParams = { ratio, size: action.params.size || '1K', reference_scope: 'direct' }
  const node = (id: string, type: CanvasGraphNode['type'], column: number, row: number, data: CanvasGraphNodeData): CanvasGraphNode => ({
    id, type, position: { x: start.x + column * 440, y: start.y + row * 420 }, data: { ...data, status: 'idle' },
  })
  const nodes: CanvasGraphNode[] = assets.map((asset, index) => node(byKey.get(asset.key)!, 'image_generation', 0, index, {
    label: `${asset.kind === 'character' ? '角色' : asset.kind === 'scene' ? '场景' : '道具'} · ${asset.label}`,
    prompt: asset.image_prompt, production_role: asset.kind, params: imageParams, ...imageModel,
  }))
  const videoIds: string[] = []
  shots.forEach((shot, index) => {
    const inputs: Input[] = shot.reference_keys!.map((key) => ({ source: byKey.get(key)!, role: 'reference' }))
    const videoId = `video-${index + 1}-${suffix}`
    const previousVideoId = videoIds.at(-1)
    const continuity = shot.continuity_reference === true && previousVideoId
    nodes.push(node(videoId, 'video_generation', 2, index, {
      label: shot.label, prompt: shot.video_prompt, source_prompt: shot.video_prompt,
      production_inputs: [...inputs, ...(continuity ? [{ source: previousVideoId, role: 'tail_frame' as const }] : [])], ...videoModel,
      params: { ...shot, image_prompt: undefined, reference_keys: undefined, video_prompt: undefined,
        ...(typeof action.params.generate_audio === 'boolean' ? { generate_audio: action.params.generate_audio } : {}),
        ratio, resolution: action.params.resolution || '720p', duration: shot.duration,
        reference_scope: 'direct', image_role: 'reference_image' },
    }))
    videoIds.push(videoId)
  })
  nodes.push(node(`output-${suffix}`, 'output', 3, 0, {
    label: `${action.name} · 成片`, production_inputs: videoIds.map((source) => ({ source })),
  }))
  return nodes
}
