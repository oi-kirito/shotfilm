import type { FlowNode } from '../pages/ProjectCanvas'

/* 25% 以下隐藏未选中节点的标题，按 25% 时的 36px 留出行距。 */
export const CAPTION_SAFE_GAP = 36 / 0.25
export const WORKSHOP_GROUP_TOP = 112
const categories = [['character', '角色组'], ['scene', '场景组'], ['prop', '道具组']] as const

/** 素材横排，同集的成片和待生成片段按分组内的顺序排在下方。 */
export function layoutWorkshop(
  nodes: FlowNode[], projectId: string, sizeOf: (node: FlowNode) => { width: number; height: number },
) {
  const byId = new Map(nodes.map(n => [n.id, n]))
  const card = byId.get('script:card')
  const episodes = nodes.filter(n => n.data.nodeType === 'group' && (
    (n.id.startsWith('group:episode:') && (!n.data.workshop_project_id || n.data.workshop_project_id === projectId))
    || n.id.startsWith('workspace-video:group:episode:')
  ))
  const manual = new Set(nodes.filter(n => n.data.nodeType === 'group' && !n.id.startsWith('group:assets:') && !episodes.includes(n))
    .flatMap(n => n.data.group_member_ids || []))
  const assets = nodes.filter(n => n.data.nodeType === 'project_asset' && !n.data.asset_project_id && !manual.has(n.id))
  if (!assets.length) return null
  const pad = 28
  const head = WORKSHOP_GROUP_TOP
  const left = card ? card.position.x + sizeOf(card).width + 160 : Math.min(...assets.map(n => n.position.x)) - pad
  const top = (card ? card.position.y : Math.min(...assets.map(n => n.position.y))) - head
  const placed = new Map<string, FlowNode>()
  const groups: FlowNode[] = []
  let right = left
  let bottom = top

  function grid(group: FlowNode, members: FlowNode[], columns: number, x: number, y: number) {
    const sizes = members.map(sizeOf)
    const w = Math.ceil(Math.max(...sizes.map(s => s.width)))
    const h = Math.ceil(Math.max(...sizes.map(s => s.height)))
    const cols = Math.min(columns, members.length)
    const rows = Math.ceil(members.length / cols)
    const width = 2 * pad + cols * w + (cols - 1) * 64
    const height = head + pad + rows * h + (rows - 1) * CAPTION_SAFE_GAP
    members.forEach((node, i) => placed.set(node.id, { ...node, position: {
      x: x + pad + (i % cols) * (w + 64),
      y: y + head + Math.floor(i / cols) * (h + CAPTION_SAFE_GAP),
    } }))
    const frame = { ...group, position: { x, y }, data: { ...group.data, width, height } }
    groups.push(frame)
    placed.set(group.id, frame)
    right = Math.max(right, x + width)
    bottom = Math.max(bottom, y + height)
  }

  for (const [kind, label] of categories) {
    const members = assets.filter(n => n.data.asset_kind === kind)
    if (!members.length) continue
    const id = 'group:assets:' + kind
    const old = byId.get(id)
    const cols = kind === 'character' ? 2 : Math.min(4, Math.ceil(members.length / 3))
    grid({
      type: 'canvasNode', zIndex: 0, ...old, id, position: { x: 0, y: 0 },
      data: { nodeType: 'group', label, ...old?.data, group_member_ids: members.map(n => n.id) },
    }, members, cols, right + (groups.length ? 128 : 0), top)
  }
  if (!groups.length) return null
  const assetCount = placed.size - groups.length
  for (const group of episodes) {
    // 接口把工作台成片追加在普通节点后面，不能按 nodes 的顺序排，否则片段 01 会排到 07 后面。
    const members = (group.data.group_member_ids || []).map(key => byId.get(key))
      .filter((n): n is FlowNode => !!n && n.data.nodeType === 'video_generation' && !manual.has(n.id) && !placed.has(n.id))
    if (members.length) grid(group, members, 4, left, bottom + CAPTION_SAFE_GAP + 88)
  }

  // 不动手工节点和其他工坊。按上沿依次避让，避免移过一个节点后又碰到下一个。
  const others = nodes.filter(n => n !== card && !placed.has(n.id) && !n.id.startsWith('group:assets:'))
  let shift = 0
  for (const node of others.sort((a, b) => a.position.y - b.position.y)) {
    const { x, y } = node.position
    const size = sizeOf(node)
    if (x + size.width + 48 <= left || x >= right + 48) continue
    if (y < bottom + shift + CAPTION_SAFE_GAP && y + size.height + CAPTION_SAFE_GAP > top + shift) {
      shift = y + size.height + CAPTION_SAFE_GAP - top
    }
  }
  if (shift) for (const node of placed.values()) node.position.y += shift
  const next = nodes.filter(n => !n.id.startsWith('group:assets:') || placed.has(n.id)).map(n => placed.get(n.id) || n)
  next.push(...groups.filter(g => !byId.has(g.id)))
  return { nodes: next, assetCount, clipCount: placed.size - assetCount - groups.length,
    fitIds: [...(card ? [card.id] : []), ...groups.map(g => g.id)], others: others.length }
}
