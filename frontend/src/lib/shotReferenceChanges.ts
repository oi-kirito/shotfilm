import type { CanvasGraphEdge, CanvasGraphNodeData } from './types'

export type VoiceInput = { source: string; actor: string }
type Shot = { id: string; label: string; scene: string; scene_time?: string; mode?: string; voice_inputs?: VoiceInput[] }
type Reference = { id: string; name: string; kind: string; url: string; library: boolean }
export type ReferenceChange = {
  name: string; kind: string; previous: string; previousUrl: string; currentUrl: string
  edge: string; from: string; to: string; canReuse: boolean
}
export type ReferenceSwap = Pick<ReferenceChange, 'name' | 'kind' | 'edge' | 'from' | 'to' | 'canReuse'> & { switchLight?: boolean }

/** 按合片顺序追踪同一场戏的上次用图。空镜不清空人物，明确换景或换时段才清空。 */
export function shotReferenceChanges(
  shots: Shot[], nodes: ReadonlyMap<string, { data: CanvasGraphNodeData }>, edges: CanvasGraphEdge[],
) {
  const incoming = new Map<string, CanvasGraphEdge[]>()
  for (const edge of edges) {
    if (!incoming.has(edge.target)) incoming.set(edge.target, [])
    incoming.get(edge.target)!.push(edge)
  }
  const changes = new Map<string, ReferenceChange[]>()
  const last = new Map<string, Reference & { label: string }>()
  const lastVoice = new Map<string, Reference & { label: string }>()
  let scene = ''
  let time = ''
  for (const shot of shots) {
    const location = shot.scene?.trim().replace(/^@/, '')
    const period = shot.scene_time?.trim()
    if (!location || location !== scene || (period && time && period !== time)) {
      last.clear()
      time = ''
    }
    scene = location
    if (!scene && !shot.voice_inputs?.length) continue
    if (period) time = period
    const inputs = incoming.get(shot.id) || []
    const unique = new Map<string, (Reference & { edge: string }) | null>()
    for (const edge of inputs) {
      const data = nodes.get(edge.source)?.data
      if (!data) continue
      if (edge.role === 'voice_reference') {
        // 只比较通过出片校验的具名音色。换景后同一个人仍应使用自己的音色。
        const actor = shot.voice_inputs?.find(v => v.source === edge.source && v.actor === edge.voice_actor)?.actor
        const url = String(data.audioUrl || data.audio_url || (data.asset_kind === 'audio' && data.asset_url) || '')
        if (actor && url) unique.set('voice/' + actor, {
          id: edge.source, edge: edge.id, name: actor, kind: 'voice', url,
          library: data.nodeType === 'project_asset' && data.asset_kind === 'audio' && Boolean(data.asset_id),
        })
        continue
      }
      if (!scene || (edge.role && edge.role !== 'reference')) continue
      const kind = String(data.production_role || data.asset_kind || '')
      const name = data.label?.trim().replace(/^(角色|场景|道具)\s*·\s*/, '').replace(/^@/, '')
      const url = String(data.previewUrl || data.asset_url || data.preview_url || '')
      if (!name || !url || !['character', 'scene', 'prop'].includes(kind)) continue
      const key = kind + '/' + name
      unique.set(key, unique.has(key) ? null : {
        id: edge.source, edge: edge.id, name, kind, url, library: data.nodeType === 'project_asset',
      })
    }
    for (const [key, ref] of unique) {
      if (!ref) {
        last.delete(key)
        continue
      }
      const history = ref.kind === 'voice' ? lastVoice : last
      const before = history.get(key)
      history.set(key, { ...ref, label: shot.label })
      if (!before || before.url === ref.url) continue
      const target = nodes.get(shot.id)?.data
      const layout = target?.prompt_reference_layout
      const canReuse = before.library && ref.library && !target?.workspace_id && shot.mode !== 'compiled'
        && (ref.kind === 'voice' || !(Array.isArray(layout) && layout.length)) && !incoming.has(before.id)
        && !inputs.some(edge => edge.source === before.id)
      if (!changes.has(shot.id)) changes.set(shot.id, [])
      changes.get(shot.id)!.push({
        name: ref.name, kind: ref.kind, previous: before.label, previousUrl: before.url, currentUrl: ref.url,
        edge: ref.edge, from: before.id, to: ref.id, canReuse,
      })
    }
  }
  return changes
}
